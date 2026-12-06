// 密码库（KeePass 格式）。
// server 模式：KDBX 由本机 Node 服务解密（/api/vault/*），主密码只发给本机服务；
// browser 模式：kdbxweb + hash-wasm 在浏览器内加解密。
// 库文件放在共享配置同步组（appId=dir-struct-gen）的 /vault，会随该组同步到远端；
// 旧版本放在独立组（appId=zip-browser）的 /vault，启动时一次性迁移过来。
import { onConfigRepo } from './config-repo.js';
import { planVaultSync } from './vault-sync.js';

const BROWSER_MODE = typeof window !== 'undefined' && window.ZB_HOST?.vaultMode === 'browser';
const TOKEN = window.__LOCAL_TOKEN__;
const LEGACY_APP_ID = 'zip-browser';
const VAULT_KEY = '/vault';
const LOCAL_KEY = 'zip-browser:vault:v1';
const DIRTY_KEY = 'zip-browser:vault:dirty:v1';
// 缺省解压密码：与密码库无关，明文保存，继续留在旧的独立组 + localStorage（不上云）。
const DEF_KEY = '/defaultPassword';
const DEF_LOCAL = 'zip-browser:defaultpw:v1';

let repo = null;          // 共享同步组（manifest-sync 的 connect）
let legacyRepo = null;    // 旧独立组：只用于迁移旧 /vault 和读写缺省密码
let legacyPromise = null;
let vaultData = null;        // base64 字符串，null 表示还没有库
let sessionId = null;        // server 模式的会话
let db = null;               // browser 模式已解锁的 Kdbx 实例
let entries = [];
let autoLockTimer = null;
const unlockWaiters = new Set();
let stateCb = null;
let pickerResolve = null;    // openVaultForPassword / openVaultForEntryId 的回调
let pickerKind = 'password'; // 'password' 返回密码字符串；'entry' 返回条目 id（不暴露密码）
let pickerPrefill = null;    // 从网盘登记带过来的账号/URL，预填「新增账号」表单
let pickerFocusAdd = false;  // 从「新增」入口进来时直接聚焦新增表单
let vaultAddFlash = '';      // 新增成功后的提示（renderVault 重建 DOM 前写入）
let vaultEditingId = null;   // 正在编辑的条目 id；null = 新增模式
let vaultEditingPrefill = null;
let vaultSessionOnly = false; // ensureVaultSession 借用会话：解锁成功即关闭面板
let defaultPassword = null;  // 缺省解压密码（明文，本地）

function apiUrlOf(url) {
  return typeof window !== 'undefined' && window.ZB ? window.ZB.url(url) : String(url || '');
}

function authHeaders() {
  if (typeof window !== 'undefined' && window.ZB_HOST?.auth === 'bearer') {
    const token = localStorage.getItem('zb-token');
    return token ? { Authorization: `Bearer ${token}` } : {};
  }
  return { 'X-Local-Token': TOKEN };
}

function fpFor(abs) {
  try {
    return 'fp:' + btoa(unescape(encodeURIComponent(String(abs))));
  } catch {
    return 'fp:' + String(abs);
  }
}

function readLocal() {
  try { return localStorage.getItem(LOCAL_KEY); } catch { return null; }
}
function writeLocal(value) {
  try {
    if (value == null) localStorage.removeItem(LOCAL_KEY);
    else localStorage.setItem(LOCAL_KEY, value);
  } catch { /* 隐私模式：仍有内存态 */ }
}
function readDirty() {
  try { return localStorage.getItem(DIRTY_KEY) === '1'; } catch { return false; }
}
function writeDirty(value) {
  try {
    if (value) localStorage.setItem(DIRTY_KEY, '1');
    else localStorage.removeItem(DIRTY_KEY);
  } catch { /* 隐私模式：仍有内存态 */ }
}
function repoVault() {
  try {
    const value = repo?.getConfig?.(VAULT_KEY);
    return typeof value === 'string' && value ? value : null;
  } catch { return null; }
}
function legacyVault() {
  try {
    const value = legacyRepo?.getConfig?.(VAULT_KEY);
    return typeof value === 'string' && value ? value : null;
  } catch { return null; }
}
function ensureLegacyRepo() {
  if (legacyRepo) return Promise.resolve(legacyRepo);
  if (legacyPromise) return legacyPromise;
  const lib = typeof window !== 'undefined' ? window.ZenFSConfig : null;
  if (!lib || typeof lib.createConfigRepo !== 'function') return Promise.resolve(null);
  legacyPromise = Promise.resolve()
    .then(() => lib.createConfigRepo(LEGACY_APP_ID))
    .then((created) => { legacyRepo = created || null; return legacyRepo; })
    .catch(() => null);
  return legacyPromise;
}
function writeRepo(value) {
  if (!repo || typeof repo.setConfig !== 'function') return false;
  try {
    if (value == null) repo.removeConfig?.(VAULT_KEY);
    else repo.setConfig(VAULT_KEY, value);
    return true;
  } catch { return false; }
}
function persist() {
  writeLocal(vaultData);
  // 没连上共享组时先记脏，等 connect 后再补写，避免离线改动被远端旧副本盖掉。
  writeDirty(!writeRepo(vaultData));
}

async function callApi(path, body) {
  const resp = await fetch(apiUrlOf(path), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders(),
    },
    credentials: typeof window !== 'undefined' && window.ZB_HOST?.auth === 'bearer' ? 'same-origin' : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

// ---- browser 模式：kdbxweb + hash-wasm（按需加载，standalone 不付这份体积） ----

let kdbxLoading = null;
function loadScriptOnce(name) {
  if (!kdbxLoading) kdbxLoading = {};
  if (!kdbxLoading[name]) {
    kdbxLoading[name] = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = typeof window !== 'undefined' && window.ZB ? window.ZB.url(`/vendor/${name}`) : `vendor/${name}`;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error(`${name} 加载失败`));
      document.head.appendChild(script);
    });
  }
  return kdbxLoading[name];
}

async function ensureKdbx() {
  if (!window.kdbxweb) await loadScriptOnce('kdbxweb.js');
  if (!window.hashwasm) await loadScriptOnce('hash-wasm.js').catch(() => {});
  const lib = window.kdbxweb;
  if (!lib || typeof lib.Kdbx !== 'function') throw new Error('kdbxweb 未加载，无法读写密码库');
  return lib;
}

let argon2Ready = false;
function setupArgon2(lib) {
  if (argon2Ready) return;
  const hw = window.hashwasm;
  if (!hw) return; // KDBX3 不需要 argon2；KDBX4 缺 hash-wasm 会在保存时报错
  lib.CryptoEngine.setArgon2Impl((password, salt, memory, iterations, length, parallelism, type) => {
    const fns = { 0: hw.argon2d, 1: hw.argon2i, 2: hw.argon2id };
    const fn = fns[type] || hw.argon2id;
    return fn({
      password: new Uint8Array(password),
      salt: new Uint8Array(salt),
      parallelism,
      iterations,
      memorySize: memory,
      hashLength: length,
      outputType: 'binary',
    });
  });
  argon2Ready = true;
}

function bytesToBase64(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

function fieldText(entry, key) {
  const value = entry.fields.get(key);
  if (value == null) return '';
  return typeof value.getText === 'function' ? value.getText() : String(value);
}

function fieldPassword(entry) {
  const value = entry.fields.get('Password');
  if (value == null) return '';
  return typeof value.getText === 'function' ? value.getText() : String(value);
}

function entryId(entry) {
  const uuid = entry.uuid;
  if (!uuid) return Math.random().toString(36).slice(2);
  if (typeof uuid === 'string') return uuid;
  if (typeof uuid.toString === 'function') return uuid.toString();
  return Math.random().toString(36).slice(2);
}

function collectEntries() {
  entries = [];
  if (!db) return entries;
  for (const entry of db.groups[0].entries) {
    entries.push({
      id: entryId(entry),
      title: fieldText(entry, 'Title'),
      username: fieldText(entry, 'UserName'),
      url: fieldText(entry, 'URL'),
      notes: fieldText(entry, 'Notes'),
      ref: entry,
    });
  }
  return entries;
}

function credentialsFor(lib, master) {
  // kdbxweb 2.x 的构造函数接受 ProtectedValue；老版本示例里的 Credentials.createPassword 并不存在。
  return new lib.KdbxCredentials(lib.ProtectedValue.fromString(String(master)));
}

async function saveDb() {
  if (!db) throw new Error('密码库未解锁');
  const buffer = await db.save();
  vaultData = bytesToBase64(buffer);
  persist();
}

function snapshot() {
  return {
    hasVault: !!vaultData,
    locked: BROWSER_MODE ? !db : !sessionId,
    entries: entries.map((e) => ({ id: e.id, title: e.title, username: e.username, url: e.url, notes: e.notes || '' })),
  };
}
function resolveUnlockWaiters() {
  if (!(BROWSER_MODE ? db : sessionId)) return false;
  let consumed = false;
  for (const waiter of [...unlockWaiters]) {
    unlockWaiters.delete(waiter);
    clearTimeout(waiter.timer);
    waiter.resolve(getVaultSessionId());
    consumed = true;
  }
  return consumed;
}
function rejectUnlockWaiters(reason) {
  for (const waiter of [...unlockWaiters]) {
    unlockWaiters.delete(waiter);
    clearTimeout(waiter.timer);
    waiter.reject(new Error(reason));
  }
}
function notify() {
  if (stateCb) stateCb(snapshot());
  const consumed = resolveUnlockWaiters();
  // 发布等后台任务只是借用会话：解锁成功后直接关闭面板，不渲染整库内容。
  if (consumed && vaultSessionOnly) {
    vaultSessionOnly = false;
    closeVaultModal();
    return;
  }
  if (consumed) vaultSessionOnly = false;
  renderVault();
}

// 24 小时滑动锁：解锁和每次实际使用都会重置计时；切到后台不再提前锁定。
export const AUTO_LOCK_MS = 24 * 60 * 60 * 1000;
function startAutoLock() {
  stopAutoLock();
  autoLockTimer = setTimeout(() => lock(), AUTO_LOCK_MS);
}
function stopAutoLock() {
  if (autoLockTimer) { clearTimeout(autoLockTimer); autoLockTimer = null; }
}
/** 使用密码库（读密码 / 增改删条目）后调用，重置 24 小时计时。 */
export function touchVault() {
  if (BROWSER_MODE ? db : sessionId) startAutoLock();
}

// ---- 对外状态操作 ----

// 共享组 arrive / 断开时重新对齐；断连期间保留内存态和 localStorage，不写任何后端。
async function reconcileSharedRepo(next) {
  repo = next || null;
  if (!repo) return;
  const target = repo;
  await ensureLegacyRepo();
  if (repo !== target) return; // 等待旧组时又断开了：放弃这次写入
  const plan = planVaultSync({
    shared: repoVault(),
    local: vaultData,
    legacy: legacyVault(),
    dirty: readDirty(),
  });
  if (!plan.value) return;
  if (plan.value !== vaultData) {
    vaultData = plan.value;
    writeLocal(vaultData);
    if (sessionId || db) lock();
    else notify();
  }
  if (plan.writeShared) writeRepo(plan.value);
  if (plan.clearDirty) writeDirty(false);
  if (plan.removeLegacy) {
    try { legacyRepo?.removeConfig?.(VAULT_KEY); } catch { /* 旧组只读也无所谓 */ }
  }
}

export async function initVault(onState) {
  stateCb = onState;
  vaultData = readLocal();
  await ensureLegacyRepo();
  defaultPassword = readLocalDef();
  if (legacyRepo && !defaultPassword) {
    try {
      const r = legacyRepo.getConfig(DEF_KEY);
      if (typeof r === 'string') { defaultPassword = r; writeLocalDef(defaultPassword); }
    } catch { /* 没有就保持 null */ }
  }
  // 共享组可能晚于本模块 connect（见 config-repo.js 的时序说明）：订阅会立即回调一次，
  // 也会在后续 connect 时再次回调，因此这里不再自建 repo。
  onConfigRepo((next) => { void reconcileSharedRepo(next); });
  window.addEventListener('beforeunload', () => {
    if (BROWSER_MODE ? db : sessionId) lock();
  });
  notify();
  updateDefPwButton();
  return snapshot();
}

export async function createVault(master) {
  if (BROWSER_MODE) {
    const lib = await ensureKdbx();
    setupArgon2(lib);
    db = lib.Kdbx.create(credentialsFor(lib, master), 'zip-browser');
    entries = [];
    await saveDb();
    startAutoLock();
    notify();
    return true;
  }
  const res = await callApi('/api/vault/create', { master });
  vaultData = res.data;
  sessionId = res.sessionId;
  entries = res.entries || [];
  persist();
  startAutoLock();
  notify();
  return true;
}

export async function unlockVault(master) {
  if (!vaultData) throw new Error('还没有密码库');
  if (BROWSER_MODE) {
    const lib = await ensureKdbx();
    setupArgon2(lib);
    try {
      db = await lib.Kdbx.load(base64ToBytes(vaultData), credentialsFor(lib, master));
    } catch {
      db = null;
      entries = [];
      throw new Error('主密码不正确，或库文件已损坏');
    }
    collectEntries();
    startAutoLock();
    notify();
    return true;
  }
  const res = await callApi('/api/vault/unlock', { data: vaultData, master });
  sessionId = res.sessionId;
  entries = res.entries || [];
  startAutoLock();
  notify();
  return true;
}

export function lock() {
  if (!BROWSER_MODE && sessionId) {
    callApi('/api/vault/lock', { sessionId }).catch(() => {});
  }
  sessionId = null;
  db = null;
  entries = [];
  stopAutoLock();
  notify();
}

export async function refreshEntries() {
  touchVault();
  if (BROWSER_MODE) {
    if (!db) return entries;
    collectEntries();
    notify();
    return entries;
  }
  if (!sessionId) return entries;
  const res = await callApi('/api/vault/entries', { sessionId });
  entries = res.entries || [];
  notify();
  return entries;
}

export async function saveZipPassword(abs, name, password) {
  touchVault();
  if (BROWSER_MODE) {
    if (!db) return false;
    const lib = await ensureKdbx();
    setupArgon2(lib);
    const fingerprint = fpFor(abs);
    const hit = db.groups[0].entries.find((entry) => fieldText(entry, 'UserName') === fingerprint);
    const entry = hit || db.createEntry(db.groups[0]);
    entry.fields.set('Title', name);
    entry.fields.set('UserName', fingerprint);
    entry.fields.set('URL', abs);
    entry.fields.set('Password', lib.ProtectedValue.fromString(password));
    await saveDb();
    collectEntries();
    notify();
    return true;
  }
  if (!sessionId) return false;
  const res = await callApi('/api/vault/save', {
    sessionId,
    entry: { title: name, username: fpFor(abs), password, url: abs },
  });
  vaultData = res.data;
  persist();
  await refreshEntries();
  return true;
}

export function findPasswordByPath(abs) {
  const unlocked = BROWSER_MODE ? db : sessionId;
  if (!unlocked) return null;
  const fp = fpFor(abs);
  const hit = entries.find((e) => e.username === fp);
  return hit ? hit.id : null;
}

export async function getPassword(entryId) {
  touchVault();
  if (BROWSER_MODE) {
    const hit = entries.find((entry) => entry.id === entryId);
    if (!hit || !hit.ref) throw new Error('条目不存在');
    return fieldPassword(hit.ref);
  }
  const res = await callApi('/api/vault/password', { sessionId, entryId });
  return res.password;
}

// 手工新增账号条目。与 saveZipPassword（按 zip 路径指纹覆盖）不同，这里始终新建，
// 因为同一账号可能有多个凭据。返回新条目 id，供网盘登记直接引用。
export async function addVaultEntry(info) {
  const unlocked = BROWSER_MODE ? db : sessionId;
  if (!unlocked) throw new Error('密码库未解锁');
  touchVault();
  const entry = {
    title: String(info?.title || '').trim(),
    username: String(info?.username || '').trim(),
    url: String(info?.url || '').trim(),
    notes: String(info?.notes || '').trim(),
    password: String(info?.password || ''),
  };
  if (!entry.title && !entry.username) throw new Error('至少填写标题或账号');
  if (BROWSER_MODE) {
    const lib = await ensureKdbx();
    setupArgon2(lib);
    const created = db.createEntry(db.groups[0]);
    created.fields.set('Title', entry.title);
    created.fields.set('UserName', entry.username);
    created.fields.set('URL', entry.url);
    created.fields.set('Notes', entry.notes);
    created.fields.set('Password', lib.ProtectedValue.fromString(entry.password));
    await saveDb();
    collectEntries();
    notify();
    return entryId(created);
  }
  const res = await callApi('/api/vault/add', { sessionId, entry });
  vaultData = res.data;
  persist();
  await refreshEntries();
  return res.id;
}

// 编辑已有条目。密码留空表示保留原值（前端不回显密码）。
export async function updateVaultEntry(id, info) {
  const unlocked = BROWSER_MODE ? db : sessionId;
  if (!unlocked) throw new Error('密码库未解锁');
  touchVault();
  const entry = {
    title: String(info?.title || '').trim(),
    username: String(info?.username || '').trim(),
    url: String(info?.url || '').trim(),
    notes: String(info?.notes || '').trim(),
  };
  if (!entry.title && !entry.username) throw new Error('至少填写标题或账号');
  if (BROWSER_MODE) {
    const lib = await ensureKdbx();
    setupArgon2(lib);
    const hit = db.groups[0].entries.find((item) => entryId(item) === id);
    if (!hit) throw new Error('条目不存在');
    if (info?.password) hit.fields.set('Password', lib.ProtectedValue.fromString(String(info.password)));
    hit.fields.set('Title', entry.title);
    hit.fields.set('UserName', entry.username);
    hit.fields.set('URL', entry.url);
    hit.fields.set('Notes', entry.notes);
    await saveDb();
    collectEntries();
    notify();
    return id;
  }
  const res = await callApi('/api/vault/update', { sessionId, entryId: id, entry: { ...entry, password: info?.password || '' } });
  vaultData = res.data;
  persist();
  await refreshEntries();
  return id;
}

async function removeEntry(id) {
  if (!BROWSER_MODE || !db) return;
  touchVault();
  const index = db.groups[0].entries.findIndex((entry) => entryId(entry) === id);
  if (index < 0) return;
  db.groups[0].entries.splice(index, 1);
  await saveDb();
  collectEntries();
  notify();
}

// 打开密码库并让用户挑一个密码，挑选后调用 resolve(password)。
export function openVaultForPassword(resolve) {
  pickerResolve = resolve;
  pickerKind = 'password';
  showVaultModal(true);
}

// 打开密码库并让用户挑一个条目，挑选后调用 resolve(entryId)。
// 只返回条目 id 引用，不读取/暴露密码本身——用于网盘登记里记 KeePass 引用。
// prefill 来自网盘登记表单，直接预填「新增账号」表单，省去来回切换。
export function openVaultForEntryId(resolve, prefill = null, focusAdd = false) {
  pickerResolve = resolve;
  pickerKind = 'entry';
  showVaultModal(true, prefill, focusAdd);
}

// 单纯打开密码库面板（非挑选模式），用于顶栏「密码库」按钮。
export function openVault() {
  showVaultModal(false);
}

// 供缩略图封面等场景读取当前密码库会话 id（未解锁或浏览器模式返回 null）。
export function getVaultSessionId() {
  return BROWSER_MODE ? null : sessionId;
}

/**
 * 供 WebDAV 上传等服务端任务使用：已解锁则直接复用会话并续期；
 * 未解锁则弹出密码库面板等待用户解锁，取消返回错误。
 */
export function ensureVaultSession() {
  if (BROWSER_MODE) return Promise.reject(new Error('浏览器模式下无法提供密码库会话，请使用本机服务模式上传'));
  if (sessionId) { touchVault(); return Promise.resolve(sessionId); }
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, timer: null };
    waiter.timer = setTimeout(() => {
      unlockWaiters.delete(waiter);
      reject(new Error('等待密码库解锁超时'));
    }, 5 * 60 * 1000);
    unlockWaiters.add(waiter);
    vaultSessionOnly = true;
    openVault();
  });
}

// 供网盘登记编辑回填：按条目 id 反查标题（不含密码）。库未解锁时返回空数组。
export function getVaultEntries() {
  return entries.map((e) => ({ id: e.id, title: e.title, username: e.username, url: e.url }));
}

// ---- 缺省解压密码（独立于密码库） ----

function readLocalDef() {
  try { return localStorage.getItem(DEF_LOCAL); } catch { return null; }
}
function writeLocalDef(value) {
  try {
    if (value == null) localStorage.removeItem(DEF_LOCAL);
    else localStorage.setItem(DEF_LOCAL, value);
  } catch { /* 隐私模式 */ }
}
function writeRepoDef(value) {
  // 明文缺省密码不上云：继续只写旧独立组 + localStorage。
  if (!legacyRepo || typeof legacyRepo.setConfig !== 'function') return;
  try {
    if (value == null) legacyRepo.removeConfig?.(DEF_KEY);
    else legacyRepo.setConfig(DEF_KEY, value);
  } catch { /* 降级 localStorage */ }
}
function persistDef() {
  writeLocalDef(defaultPassword);
  writeRepoDef(defaultPassword);
}
export function getDefaultPassword() {
  return defaultPassword;
}
export async function setDefaultPassword(pw) {
  defaultPassword = pw || null;
  persistDef();
  updateDefPwButton();
  return true;
}
export async function clearDefaultPassword() {
  return setDefaultPassword(null);
}
export function openDefaultPasswordModal() {
  showDefPwModal();
}
function updateDefPwButton() {
  const btn = document.getElementById('defPwBtn');
  if (!btn) return;
  if (defaultPassword) {
    btn.textContent = '缺省密码✓';
    btn.title = '已设置缺省解压密码：打开不知道密码的加密压缩包时会先用它尝试';
  } else {
    btn.textContent = '缺省密码';
    btn.title = '设置缺省解压密码：打开不知道密码的加密压缩包时会先用它尝试';
  }
}

// ---- UI ----

let modalEl = null;
let bodyEl = null;
let titleEl = null;
let hintEl = null;
let pickerMode = false;

function ensureModal() {
  if (modalEl) return;
  modalEl = document.getElementById('vaultModal');
  bodyEl = document.getElementById('vaultBody');
  titleEl = document.getElementById('vaultTitle');
  hintEl = document.getElementById('vaultHint');
  document.getElementById('vaultClose').addEventListener('click', closeVaultModal);
  modalEl.addEventListener('click', (e) => { if (e.target === modalEl) closeVaultModal(); });
}

function showVaultModal(picker = false, prefill = null, focusAdd = false) {
  ensureModal();
  pickerMode = picker;
  pickerPrefill = prefill;
  pickerFocusAdd = focusAdd;
  vaultAddFlash = '';
  vaultEditingId = null;
  vaultEditingPrefill = null;
  modalEl.classList.remove('hidden');
  renderVault();
}
function closeVaultModal() {
  modalEl.classList.add('hidden');
  pickerMode = false;
  pickerPrefill = null;
  pickerFocusAdd = false;
  vaultAddFlash = '';
  vaultEditingId = null;
  vaultEditingPrefill = null;
  vaultSessionOnly = false;
  if (pickerResolve) { pickerResolve = null; }
  rejectUnlockWaiters('已取消密码库解锁');
}

// ---- 缺省密码弹窗 ----

let defPwModalEl = null;
function ensureDefPwModal() {
  if (defPwModalEl) return;
  defPwModalEl = document.getElementById('defPwModal');
  document.getElementById('defPwClose').addEventListener('click', closeDefPwModal);
  defPwModalEl.addEventListener('click', (e) => { if (e.target === defPwModalEl) closeDefPwModal(); });
  document.getElementById('defPwSave').addEventListener('click', async () => {
    const inp = document.getElementById('defPwInput');
    const err = document.getElementById('defPwError');
    const pw = inp.value;
    if (!pw) { err.textContent = '请输入密码，或点「清除」去掉缺省密码'; return; }
    await setDefaultPassword(pw);
    closeDefPwModal();
  });
  document.getElementById('defPwClear').addEventListener('click', async () => {
    await clearDefaultPassword();
    closeDefPwModal();
  });
  const show = document.getElementById('defPwShow');
  show.addEventListener('change', () => {
    document.getElementById('defPwInput').type = show.checked ? 'text' : 'password';
  });
}
function showDefPwModal() {
  ensureDefPwModal();
  updateDefPwButton();
  const inp = document.getElementById('defPwInput');
  inp.value = '';
  const show = document.getElementById('defPwShow');
  show.checked = false;
  inp.type = 'password';
  document.getElementById('defPwError').textContent = defaultPassword
    ? '当前已设置缺省密码（输入新值可覆盖，或点「清除」去掉）。'
    : '';
  defPwModalEl.classList.remove('hidden');
  inp.focus();
}
function closeDefPwModal() {
  defPwModalEl.classList.add('hidden');
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderVault() {
  if (!bodyEl) return;
  const st = snapshot();
  if (!st.hasVault) {
    titleEl.textContent = '创建密码库';
    hintEl.textContent = '设置一个主密码，以后所有 zip 密码和网盘账号引用都保存在这个 KeePass 格式的库里（存于共享同步配置组，会随后端同步；主密码不上传）。';
    bodyEl.innerHTML = `
      <input id="vaultMaster" type="password" placeholder="设置主密码" autocomplete="new-password">
      <input id="vaultConfirm" type="password" placeholder="再次输入主密码" autocomplete="new-password">
      <div id="vaultError" class="modal-error"></div>
      <div class="modal-actions inline">
        <button id="vaultCreate" type="button" class="primary">创建</button>
      </div>`;
    document.getElementById('vaultCreate').addEventListener('click', async () => {
      const m = document.getElementById('vaultMaster').value;
      const c = document.getElementById('vaultConfirm').value;
      const err = document.getElementById('vaultError');
      if (m.length < 4) { err.textContent = '主密码至少 4 位'; return; }
      if (m !== c) { err.textContent = '两次输入不一致'; return; }
      err.textContent = '正在创建…';
      try { await createVault(m); if (pickerMode) renderVault(); }
      catch (e) { err.textContent = e.message; }
    });
    return;
  }
  if (st.locked) {
    titleEl.textContent = '解锁密码库';
    hintEl.textContent = '输入主密码解锁。解锁后可以从库里挑选 zip 密码。';
    bodyEl.innerHTML = `
      <input id="vaultMaster" type="password" placeholder="主密码" autocomplete="off">
      <div id="vaultError" class="modal-error"></div>
      <div class="modal-actions inline">
        <button id="vaultUnlock" type="button" class="primary">解锁</button>
      </div>`;
    const inp = document.getElementById('vaultMaster');
    inp.focus();
    const doUnlock = async () => {
      const err = document.getElementById('vaultError');
      err.textContent = '正在解锁…';
      try { await unlockVault(inp.value); if (pickerMode) renderVault(); }
      catch (e) { err.textContent = e.message; }
    };
    document.getElementById('vaultUnlock').addEventListener('click', doUnlock);
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') doUnlock(); });
    return;
  }
  // 已解锁：列出条目，并允许直接新增账号（picker 模式下新增后自动回填引用）
  titleEl.textContent = pickerMode ? (pickerKind === 'entry' ? '从密码库选择条目' : '从密码库选择密码') : '密码库';
  hintEl.textContent = pickerMode
    ? (pickerKind === 'entry'
      ? '点击「使用」把该条目的引用记入网盘登记（只存引用，不读取密码）；没有现成条目就在下方直接新增。'
      : '点击「使用」把对应密码填入当前加密压缩包。')
    : `已解锁 · 共 ${st.entries.length} 条记录（主密码不会保存；24 小时内用过就保持解锁，每次使用重新计时）。`;
  const rows = st.entries.length
    ? st.entries.map((e) => `
      <div class="vault-entry">
        <div class="vault-entry-main">
          <span class="vault-entry-title">${esc(e.title || '(未命名)')}${e.username && !e.username.startsWith('fp:') ? ` · ${esc(e.username)}` : ''}</span>
          <span class="vault-entry-meta">${esc(e.url || '')}</span>
        </div>
        <div class="vault-entry-actions">
          ${pickerMode ? `<button type="button" class="vault-use" data-id="${esc(e.id)}">使用</button>` : ''}
          ${!pickerMode ? `<button type="button" class="vault-edit" data-id="${esc(e.id)}" title="编辑">编辑</button>` : ''}
          <button type="button" class="vault-del" data-id="${esc(e.id)}" title="删除">✕</button>
        </div>
      </div>`).join('')
    : '<div class="vault-empty">还没有任何记录。可在下方「新增账号」手工添加，解密 zip 成功后也会自动保存。</div>';
  const pref = vaultEditingPrefill || pickerPrefill || {};
  const editing = !!vaultEditingId;
  const flash = vaultAddFlash;
  vaultAddFlash = '';
  bodyEl.innerHTML = `
    <div class="vault-list">${rows}</div>
    <details class="vault-add" open>
      <summary>${editing ? '✎ 编辑账号条目' : '＋ 新增账号条目'}${pickerMode && pickerKind === 'entry' && !editing ? '（保存后自动引用）' : ''}</summary>
      <div class="vault-add-grid">
        <input id="vaultAddTitle" type="text" placeholder="标题（如：WebDav-2）" value="${esc(pref.title || '')}">
        <input id="vaultAddUser" type="text" placeholder="账号" value="${esc(pref.username || '')}">
        <input id="vaultAddUrl" type="text" placeholder="URL（可选）" value="${esc(pref.url || '')}">
        <input id="vaultAddPassword" type="password" placeholder="${editing ? '新密码（留空保留原密码）' : '密码'}" autocomplete="new-password">
        <input id="vaultAddNotes" type="text" placeholder="备注（可选）" value="${esc(pref.notes || '')}">
      </div>
      <div id="vaultAddError" class="modal-error">${esc(flash)}</div>
      <div class="modal-actions inline">
        <button id="vaultAddSave" type="button" class="primary">${editing ? '保存修改' : '保存到密码库'}</button>
        ${editing ? '<button id="vaultAddCancel" type="button">取消编辑</button>' : ''}
      </div>
    </details>
    <div class="modal-actions inline">
      <button id="vaultLock" type="button">锁定</button>
    </div>`;
  document.getElementById('vaultLock').addEventListener('click', () => lock());
  document.getElementById('vaultAddSave')?.addEventListener('click', async () => {
    const err = document.getElementById('vaultAddError');
    const value = (id) => document.getElementById(id)?.value || '';
    const title = value('vaultAddTitle').trim();
    const username = value('vaultAddUser').trim();
    const password = value('vaultAddPassword');
    if ((!title && !username) || (!editing && !password)) {
      err.textContent = editing ? '请至少填写标题或账号' : '请填写标题或账号，并填写密码';
      return;
    }
    err.textContent = '正在保存…';
    try {
      const payload = {
        title,
        username,
        password,
        url: value('vaultAddUrl'),
        notes: value('vaultAddNotes'),
      };
      const id = editing
        ? await updateVaultEntry(vaultEditingId, payload)
        : await addVaultEntry(payload);
      const resolve = pickerResolve;
      const kind = pickerKind;
      if (pickerMode && !editing) {
        // 新增后立即引用刚建的条目；entry 模式只回传 id，password 模式才读密码。
        const result = kind === 'entry' ? id : await getPassword(id);
        closeVaultModal();
        if (resolve) resolve(result);
      } else {
        vaultEditingId = null;
        vaultEditingPrefill = null;
        vaultAddFlash = editing ? `已更新「${title || username}」` : `已新增「${title || username}」`;
        renderVault();
      }
    } catch (e) {
      err.textContent = `保存失败：${e.message}`;
    }
  });
  document.getElementById('vaultAddCancel')?.addEventListener('click', () => {
    vaultEditingId = null;
    vaultEditingPrefill = null;
    renderVault();
  });
  bodyEl.querySelectorAll('.vault-use').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      const resolve = pickerResolve;
      const kind = pickerKind;
      try {
        // entry 模式只回传引用 id，绝不取密码；password 模式才解密具体密码。
        const value = kind === 'entry' ? id : await getPassword(id);
        closeVaultModal();
        if (resolve) resolve(value);
      } catch (e) { /* 忽略 */ }
    });
  });
  bodyEl.querySelectorAll('.vault-edit').forEach((btn) => {
    btn.addEventListener('click', () => {
      const hit = st.entries.find((e) => e.id === btn.dataset.id);
      if (!hit) return;
      vaultEditingId = hit.id;
      vaultEditingPrefill = { title: hit.title, username: hit.username, url: hit.url, notes: hit.notes };
      renderVault();
      document.getElementById('vaultAddTitle')?.focus();
    });
  });
  bodyEl.querySelectorAll('.vault-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        if (BROWSER_MODE) {
          await removeEntry(btn.dataset.id);
        } else {
          const res = await callApi('/api/vault/delete', { sessionId, entryId: btn.dataset.id });
          vaultData = res.data;
          persist();
          await refreshEntries();
        }
      } catch (e) { /* 忽略 */ }
    });
  });
  if (pickerFocusAdd) {
    pickerFocusAdd = false;
    document.getElementById('vaultAddTitle')?.focus();
  }
}

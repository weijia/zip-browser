// 清单生成的「选择集」持久化：纯函数部分可直接被 node:test 引入。
//   dirs   哪些目录进 struct 清单（含选项）
//   files  哪些目录的文件列表要上传 + 手工加入的散文件
//   copies 旧的网络副本引用：2026-12-13 起由 /copies/ 唯一承载，这里只剩空壳，不再读写。
// 草稿（dirs / files）按 data-model-v2 §10 D1-A 只存本机 localStorage，不进同步组；
// 历史上它们存在数据组的 /selection.json，由 adoptLegacyFile() 一次性搬回本机后删除。

import { hostRelativePath } from './manifest-export.js';
import { getConfigRepo, onConfigRepo } from './config-repo.js';

export const APP_ID = 'dir-struct-gen';
export const DIR_SELECTION_KEY = '/manifest-selection';
export const FILE_SELECTION_KEY = '/file-list-selection';
export const COPY_REFS_KEY = '/file-copy-refs';
export const LOCAL_DIR_KEY = 'zip-browser:manifest-selection:v1';
export const LOCAL_FILE_KEY = 'zip-browser:file-list-selection:v1';
export const LOCAL_COPY_KEY = 'zip-browser:file-copy-refs:v1';
/** 数据组 /selection.json 已搬到本机的标记：写过就不再搬，也以此确认可以删旧文件。 */
export const LOCALIZED_KEY = 'zip-browser:selection-localized:v1';

const MAX_DIRS = 300;
const MAX_FILES = 2000;
const MAX_COPY_FILES = 5000;
export const MAX_REFS_PER_FILE = 20;
export const MAX_REF_VALUE = 2048;
// url/path/other 是「内容在别处」；ufs 是「这份文件在 /ufs/ 某个 bundle 里有一份同名快照」。
const REF_KINDS = new Set(['url', 'path', 'other', 'ufs']);

export function emptyDirSelection() {
  return {
    v: 1, updatedAt: 0, dirs: [],
    options: { includeFiles: false, includeSize: true, includeMtime: true, includeHash: true, recursive: true },
  };
}

export function emptyFileSelection() {
  return { v: 1, updatedAt: 0, dirs: [], files: [] };
}

function cleanPath(value) {
  const text = String(value ?? '').trim();
  if (text.startsWith('zip:')) return text;
  // OpenList Go 宿主把本机盘符暴露成 /C/...；这类 POSIX 绝对路径必须原样保留，
  // 不能转成 C:\...，否则选择集会被清空、API 也会找不到存储。
  if (/^\/+/.test(text)) return text.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (!/^[A-Za-z]:[\\/]/i.test(text)) return '';
  // 盘符路径统一成单反斜杠：不同来源（浏览页 / 粘贴 / URL）可能带 / 或重复分隔符。
  return text.replace(/\//g, '\\').replace(/\\+/g, '\\');
}

/** ZIP 中央目录的 CRC-32 是 8 位十六进制；空、缺失或非数字都视为没有。 */
export function cleanCrc32(value) {
  if (value === null || value === undefined || value === '') return '';
  const text = String(value).trim().toLowerCase();
  if (/^[0-9a-f]{8}$/.test(text)) return text;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return '';
  return (num >>> 0).toString(16).padStart(8, '0');
}

function norm(value) {
  return selectionPathKey(value);
}

/** 统一 Windows 盘符与 Go 宿主的 /C/ 视图，供选择集精确匹配和父子覆盖判断。 */
export function selectionPathKey(value) {
  let key = cleanPath(value).toLowerCase().replace(/\\/g, '/').replace(/\/+/g, '/');
  key = key.replace(/^([a-z]):(?=\/)/, '/$1');
  return key.replace(/\/+$/, '');
}

function cleanDirList(raw) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const path = cleanPath(typeof item === 'string' ? item : item?.path);
    if (!path) continue;
    const key = norm(path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      path,
      recursive: typeof item === 'string' ? true : item.recursive !== false,
    });
    if (out.length >= MAX_DIRS) break;
  }
  return out;
}

function cleanFileList(raw) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const source = typeof item === 'string' ? { path: item } : item;
    const path = cleanPath(source?.path);
    if (!path) continue;
    const key = norm(path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      path,
      name: String(source?.name || path.split(/[\\/#]/).pop() || ''),
      size: Number(source?.size) || 0,
      sizeOnDisk: Number(source?.sizeOnDisk) || 0,
      mtime: Number(source?.mtime) || 0,
      archive: path.startsWith('zip:') || Boolean(source?.archive),
      crc32: cleanCrc32(source?.crc32),
    });
    if (out.length >= MAX_FILES) break;
  }
  return out;
}

export function sanitizeDirSelection(raw) {
  const base = emptyDirSelection();
  if (!raw || typeof raw !== 'object') return base;
  return {
    v: 1,
    updatedAt: Number(raw.updatedAt) || 0,
    dirs: cleanDirList(raw.dirs),
    options: {
      includeFiles: Boolean(raw.options?.includeFiles),
      includeSize: raw.options?.includeSize !== false,
      includeMtime: raw.options?.includeMtime !== false,
      includeHash: raw.options?.includeHash !== false,
      recursive: raw.options?.recursive !== false,
    },
  };
}

/**
 * 这次扫描要不要读文件内容算 hash。
 *
 * 默认算（缺省 `includeHash` 视为 true）；目录清单页上的「生成文件 hash」关掉后就一律不算，
 * 只登记目录树与体积。文件列表本身允许没有 hash（写文档时按有无字段拼），
 * 代价是分层「原版该退役」判不了、发布时会被标成待补 hash。
 * zip 内文件不算 hash：它们靠 CRC-32，本来就拿不到文件内容。
 */
export function wantsHashFor(dirSel, fileSel) {
  if (dirSel?.options?.includeHash === false) return false;
  if ((fileSel?.dirs || []).length > 0) return true;
  return (fileSel?.files || []).some((item) => {
    const path = typeof item === 'string' ? item : item?.path;
    if (!path) return false;
    return !String(path).startsWith('zip:') && !item?.archive;
  });
}

export function sanitizeFileSelection(raw) {
  const base = emptyFileSelection();
  if (!raw || typeof raw !== 'object') return base;
  return {
    v: 1,
    updatedAt: Number(raw.updatedAt) || 0,
    dirs: cleanDirList(raw.dirs),
    files: cleanFileList(raw.files),
  };
}

/**
 * 网络副本引用：只保存「链接 / 远端路径」这类预留位置，本程序从不上传文件内容。
 * key 用 host-relative 原样路径（可读性），查找一律大小写不敏感（Windows / 远端差异）。
 */
export function emptyCopyRefs() {
  return { v: 1, updatedAt: 0, refs: {} };
}

function relKey(value) {
  const text = String(value ?? '').trim();
  if (text.startsWith('zip:')) return text; // 包内文件伪路径
  return hostRelativePath(text) || '';
}

function newRefId() {
  return `cp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** 拒绝可执行 scheme 与本机绝对路径：网络副本不能是 javascript: 或 C:\… */
export function cleanCopyRef(raw) {
  const value = String(raw?.value ?? '').trim().slice(0, MAX_REF_VALUE);
  if (!value || /[\x00-\x1f]/.test(value)) return null;
  if (/^(javascript|data|vbscript|file):/i.test(value)) return null;
  if (/^[A-Za-z]:[\\/]/i.test(value)) return null;
  const kind = REF_KINDS.has(raw?.kind) ? raw.kind : (/^https?:\/\//i.test(value) ? 'url' : 'path');
  // UFS 快照引用只认 `/ufs/<年>/<bundle>.jsonl[/rel]`：别的写法解析不出 bundle，存了也没用。
  if (kind === 'ufs' && !/^\/?ufs\/.+\.jsonl(\/|$)/i.test(value)) return null;
  const sha = String(raw?.hash ?? '').trim().replace(/^sha256:/i, '').toLowerCase();
  const ref = {
    id: String(raw?.id || newRefId()).slice(0, 64),
    kind,
    value,
    label: String(raw?.label ?? '').trim().slice(0, 120),
    note: String(raw?.note ?? '').trim().slice(0, 500),
    addedAt: Number(raw?.addedAt) || Date.now(),
  };
  // UFS 节点当时算过 hash 才带；发布/核对时用来判断「同名是不是同一份内容」。
  if (kind === 'ufs' && /^[0-9a-f]{64}$/.test(sha)) ref.hash = `sha256:${sha}`;
  return ref;
}

export function sanitizeCopyRefs(raw) {
  const result = emptyCopyRefs();
  result.updatedAt = Number(raw?.updatedAt) || 0;
  const source = raw && typeof raw === 'object' ? raw.refs : null;
  if (!source || typeof source !== 'object') return result;
  const seen = new Map();
  let files = 0;
  for (const [key, list] of Object.entries(source)) {
    const rel = relKey(key);
    if (!rel || files >= MAX_COPY_FILES) continue;
    const lower = rel.toLowerCase();
    const target = seen.get(lower) || rel;
    const bucket = result.refs[target] || (result.refs[target] = []);
    for (const item of (Array.isArray(list) ? list : [])) {
      const clean = cleanCopyRef(item);
      if (!clean || bucket.some((ref) => ref.id === clean.id)) continue;
      bucket.push(clean);
      if (bucket.length >= MAX_REFS_PER_FILE) break;
    }
    if (bucket.length && !seen.has(lower)) { seen.set(lower, target); files += 1; }
  }
  for (const key of Object.keys(result.refs)) {
    if (!result.refs[key].length) delete result.refs[key];
  }
  return result;
}

function copyBucket(state, path) {
  const rel = relKey(path);
  if (!rel) return null;
  const key = Object.keys(state?.refs || {})
    .find((item) => item.toLowerCase() === rel.toLowerCase());
  return key ? { key, list: state.refs[key] || [] } : { key: rel, list: [] };
}

export function copyRefsFor(state, path) {
  const bucket = copyBucket(state, path);
  return bucket ? bucket.list.map((ref) => ({ ...ref })) : [];
}

export function addCopyRef(state, path, ref) {
  const bucket = copyBucket(state, path);
  if (!bucket) return state;
  const clean = cleanCopyRef({ ...ref, addedAt: ref?.addedAt || Date.now() });
  if (!clean) return state;
  return sanitizeCopyRefs({
    ...state,
    refs: { ...(state?.refs || {}), [bucket.key]: [...bucket.list, clean] },
  });
}

export function updateCopyRef(state, path, id, patch = {}) {
  const bucket = copyBucket(state, path);
  if (!bucket || !bucket.list.some((ref) => ref.id === id)) return state;
  const list = bucket.list.map((ref) => (ref.id === id
    ? cleanCopyRef({ ...ref, ...patch, id: ref.id, addedAt: ref.addedAt })
    : ref)).filter(Boolean);
  return sanitizeCopyRefs({ ...state, refs: { ...(state?.refs || {}), [bucket.key]: list } });
}

export function removeCopyRef(state, path, id) {
  const bucket = copyBucket(state, path);
  if (!bucket) return state;
  const list = bucket.list.filter((ref) => ref.id !== id);
  const refs = { ...(state?.refs || {}) };
  if (list.length) refs[bucket.key] = list;
  else delete refs[bucket.key];
  return sanitizeCopyRefs({ ...state, refs });
}

/** 供导出层合并：小写 host-relative → 引用数组。 */
export function copyRefsByRel(state) {
  const out = {};
  for (const [rel, list] of Object.entries(state?.refs || {})) {
    if (Array.isArray(list) && list.length) out[rel.toLowerCase()] = list.map((ref) => ({ ...ref }));
  }
  return out;
}

export function copyRefTotals(state) {
  const refs = state?.refs || {};
  return {
    files: Object.keys(refs).length,
    refs: Object.values(refs).reduce((sum, list) => sum + (Array.isArray(list) ? list.length : 0), 0),
  };
}

export function isDirSelected(selection, path) {
  const key = norm(path);
  return Boolean(key) && (selection?.dirs || []).some((item) => norm(item.path) === key);
}

export function isFileSelected(selection, path) {
  const key = norm(path);
  return Boolean(key) && (selection?.files || []).some((item) => norm(item.path) === key);
}

function withDir(selection, sanitize, path, recursive) {
  const clean = cleanPath(path);
  if (!clean || isDirSelected(selection, clean)) return selection;
  return sanitize({
    ...selection,
    dirs: [...(selection.dirs || []), { path: clean, recursive: recursive !== false }],
  });
}

export function addDirSelection(selection, path, recursive = true) {
  return withDir(selection, sanitizeDirSelection, path, recursive);
}

export function removeDirSelection(selection, path) {
  const key = norm(path);
  if (!key) return selection;
  return sanitizeDirSelection({
    ...selection,
    dirs: (selection.dirs || []).filter((item) => norm(item.path) !== key),
  });
}

export function addFileDirSelection(selection, path, recursive = true) {
  return withDir(selection, sanitizeFileSelection, path, recursive);
}

export function removeFileDirSelection(selection, path) {
  const key = norm(path);
  if (!key) return selection;
  return sanitizeFileSelection({
    ...selection,
    dirs: (selection.dirs || []).filter((item) => norm(item.path) !== key),
  });
}

export function addPickedFile(selection, item) {
  const path = cleanPath(item?.path);
  if (!path || isFileSelected(selection, path)) return selection;
  return sanitizeFileSelection({ ...selection, files: [...(selection.files || []), item] });
}

export function removePickedFile(selection, path) {
  const key = norm(path);
  if (!key) return selection;
  return sanitizeFileSelection({
    ...selection,
    files: (selection.files || []).filter((item) => norm(item.path) !== key),
  });
}

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, value),
    removeItem: (key) => map.delete(key),
  };
}

function newer(a, b) {
  if (!a) return b;
  if (!b) return a;
  return (b.updatedAt || 0) > (a.updatedAt || 0) ? b : a;
}

export const DATA_PATH = '/selection.json';

/**
 * 选择集的仓库。
 *
 * localOnly（生产）：草稿只读写本机 localStorage，副本段恒为空；
 *   历史上的数据组 /selection.json 用 adoptLegacyFile() 迁移一次，然后由调用方删除。
 * storage / repoFactory / readFs 这些旧参数只留给单测与迁移。
 */
export function createSelectionStore({ storage, repoFactory, readFs, flush, onChange, localOnly = false } = {}) {
  const globals = typeof window !== 'undefined' ? window : globalThis;
  const local = storage || globals.localStorage || memoryStorage();
  const fileMode = !localOnly && typeof readFs === 'function';
  const useShared = !localOnly && !fileMode && repoFactory === undefined;
  const factory = useShared ? null : repoFactory;
  const specs = {
    dirs: { config: DIR_SELECTION_KEY, local: LOCAL_DIR_KEY, empty: emptyDirSelection, clean: sanitizeDirSelection },
    files: { config: FILE_SELECTION_KEY, local: LOCAL_FILE_KEY, empty: emptyFileSelection, clean: sanitizeFileSelection },
    copies: { config: COPY_REFS_KEY, local: LOCAL_COPY_KEY, empty: emptyCopyRefs, clean: sanitizeCopyRefs },
  };
  let repo = null;
  let backend = fileMode ? 'data-group' : 'local';
  const state = { dirs: emptyDirSelection(), files: emptyFileSelection(), copies: emptyCopyRefs() };

  function readLocal(key, clean) {
    try { return clean(JSON.parse(local.getItem(key) || 'null')); } catch { return null; }
  }
  function readRepo(key, clean) {
    try { return clean(repo?.getConfig?.(key)); } catch { return null; }
  }
  function writeLocal(key, value) {
    try { local.setItem(key, JSON.stringify(value)); } catch { /* 隐私模式忽略 */ }
  }
  function removeLocal(key) {
    try { local.removeItem(key); } catch { /* 隐私模式忽略 */ }
  }
  function readMarker() {
    try { return Number(local.getItem(LOCALIZED_KEY)) || 0; } catch { return 0; }
  }
  function writeMarker() {
    try { local.setItem(LOCALIZED_KEY, String(Date.now())); } catch { /* 隐私模式忽略 */ }
  }
  function hasDrafts(value) {
    return Boolean((value?.dirs || []).length || (value?.files || []).length);
  }
  /** 清掉旧的本地副本镜像：副本现在只有 /copies/ 一个入口。 */
  function dropLegacyCopies() {
    state.copies = emptyCopyRefs();
    removeLocal(LOCAL_COPY_KEY);
  }
  function writeRepo(key, value) {
    try { repo?.setConfig?.(key, value); } catch { /* 降级由 localStorage 兜底 */ }
  }
  function stamp(value) {
    return { ...value, updatedAt: Date.now() };
  }
  function fileDoc() {
    return { v: 1, updatedAt: Date.now(), ...snapshot() };
  }
  async function readFileDoc() {
    const fp = readFs?.();
    if (!fp || typeof fp.readFile !== 'function') return null;
    try { return JSON.parse(await fp.readFile(DATA_PATH, 'utf8')); } catch { return null; }
  }
  async function writeFileDoc() {
    const fp = readFs?.();
    if (!fp || typeof fp.writeFile !== 'function') return false;
    try {
      await fp.writeFile(DATA_PATH, `${JSON.stringify(fileDoc(), null, 2)}\n`);
      if (typeof flush === 'function') await flush();
      return true;
    } catch { return false; }
  }

  /** 重新按 repo 合并三套选择集（connect 到达后调用），变化则通知。 */
  function reloadFromRepo() {
    let changed = false;
    for (const [which, spec] of Object.entries(specs)) {
      const fromRepo = readRepo(spec.config, spec.clean);
      const fromLocal = readLocal(spec.local, spec.clean);
      const chosen = newer(fromRepo, fromLocal);
      if (chosen && chosen.updatedAt !== state[which]?.updatedAt) {
        state[which] = chosen;
        writeLocal(spec.local, chosen);
        changed = true;
      }
    }
    if (changed && onChange) onChange('repo', snapshot());
  }

  /** 数据组文件变更后重读 /selection.json。 */
  async function reloadFromFile() {
    const doc = await readFileDoc();
    if (!doc) return snapshot();
    let changed = false;
    for (const [which, spec] of Object.entries(specs)) {
      const next = spec.clean(doc[which]);
      if (next && next.updatedAt !== state[which]?.updatedAt) {
        state[which] = next;
        changed = true;
      }
    }
    if (changed && onChange) onChange('file', snapshot());
    return snapshot();
  }

  /** 收到 connect 的 repo（或断开时的 null）：重合并并通知 UI。 */
  function attachRepo(next) {
    repo = next || null;
    backend = repo ? 'zenfs' : 'local';
    reloadFromRepo();
  }

  async function init() {
    if (localOnly) {
      // 草稿只在本机：不再读 /selection.json，也不碰配置仓；副本段一律清空。
      for (const which of ['dirs', 'files']) {
        const spec = specs[which];
        state[which] = readLocal(spec.local, spec.clean) || spec.empty();
      }
      dropLegacyCopies();
      backend = 'local';
      return snapshot();
    }
    if (fileMode) {
      const doc = await readFileDoc();
      for (const [which, spec] of Object.entries(specs)) {
        const next = doc ? spec.clean(doc[which]) : null;
        state[which] = next || spec.empty();
      }
      backend = readFs() ? 'data-group' : 'local';
      if (!doc && readFs()) await writeFileDoc();
      return snapshot();
    }
    if (useShared) {
      repo = getConfigRepo();
      backend = repo ? 'zenfs' : 'local';
      onConfigRepo(attachRepo);
    } else if (factory) {
      try { repo = await factory(); backend = 'zenfs'; } catch { repo = null; backend = 'local'; }
    }
    for (const [which, spec] of Object.entries(specs)) {
      const chosen = newer(readRepo(spec.config, spec.clean), readLocal(spec.local, spec.clean)) || spec.empty();
      state[which] = chosen;
      writeLocal(spec.local, chosen);
      if (!readRepo(spec.config, spec.clean)) writeRepo(spec.config, chosen);
    }
    return snapshot();
  }

  /**
   * 把数据组 /selection.json 里的草稿搬到本机（一次性）。
   *
   * 只在 localOnly 下有实际动作：
   *   - 已有迁移标记 / 数据组 fs 还没就绪 / 文件读不到 → consumed:false，调用方不动旧文件；
   *   - 本机已有草稿时以本机为准，不被远端覆盖；
   *   - 无论有没有搬到内容，只要确认文件读到了就写标记，调用方据此删旧文件。
   * 返回 { consumed, adopted, reason }。
   */
  async function adoptLegacyFile() {
    if (!localOnly) return { consumed: false, adopted: 0, reason: 'not-local-only' };
    if (readMarker()) return { consumed: false, adopted: 0, reason: 'already-localized' };
    const fp = typeof readFs === 'function' ? readFs() : null;
    if (!fp || typeof fp.readFile !== 'function') return { consumed: false, adopted: 0, reason: 'no-fs' };
    let doc = null;
    try { doc = JSON.parse(await fp.readFile(DATA_PATH, 'utf8')); } catch { doc = null; }
    if (!doc) return { consumed: false, adopted: 0, reason: 'no-file' };
    let adopted = 0;
    for (const which of ['dirs', 'files']) {
      const spec = specs[which];
      const fromFile = spec.clean(doc[which]);
      if (!hasDrafts(fromFile)) continue;
      const localNow = readLocal(spec.local, spec.clean);
      if (hasDrafts(localNow)) continue; // 本机草稿更新，保留本机
      state[which] = fromFile;
      writeLocal(spec.local, fromFile);
      adopted += 1;
    }
    dropLegacyCopies();
    writeMarker();
    if (adopted && onChange) onChange('adopted', snapshot());
    return { consumed: true, adopted, reason: 'adopted' };
  }

  function get(which) {
    return JSON.parse(JSON.stringify(state[which] || specs[which].empty()));
  }

  function set(which, value) {
    const spec = specs[which];
    if (!spec) return get(which);
    if (localOnly && which === 'copies') return get(which); // 副本只走 /copies/
    state[which] = stamp(spec.clean(value));
    if (localOnly) {
      writeLocal(spec.local, state[which]);
    } else if (fileMode) {
      void writeFileDoc();
    } else {
      writeLocal(spec.local, state[which]);
      writeRepo(spec.config, state[which]);
    }
    if (onChange) onChange(which, snapshot());
    return get(which);
  }

  function reloadLocal() {
    for (const which of ['dirs', 'files']) {
      const spec = specs[which];
      state[which] = readLocal(spec.local, spec.clean) || spec.empty();
    }
    dropLegacyCopies();
    return snapshot();
  }

  function snapshot() {
    return { dirs: get('dirs'), files: get('files'), copies: get('copies') };
  }

  return {
    init, get, set, snapshot, adoptLegacyFile,
    reload: localOnly ? async () => reloadLocal() : (fileMode ? reloadFromFile : async () => snapshot()),
    get backend() { return backend; },
    get localized() { return Boolean(readMarker()); },
  };
}

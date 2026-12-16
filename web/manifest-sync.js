// struct 目录清单 + file-list 文件列表 → zen-fs-config「app-data 数据组」的单向导出。
//
// 三通道（定稿）：
//   A 收藏增量（300ms 防抖）：只重建书签固定分片、file-tags 与统一主机索引，不扫盘、不碰 scan 分片。
//   B 手动「重新扫描并生成」：物理扫描 → 新增时间戳 scan 分片 + 全量重建 file-list 分片 + 统一索引。
//   C 网络副本引用变更：读远端已生成的 file-list 片，只 patch files[].copies，零扫盘。
// 主机索引只有一份 struct/<host>.json，mounts[].files 列全远端历史分片与本次分片。
// 同步组由 <sync-group-configurator> 配置；只有含远端后端的组才允许导出。

import {
  buildV2Export, hostRelativePath, sanitizeKey,
} from './manifest-export.js';
import {
  buildScanShards, buildHostIndex, renameBookmarkShards, collectRemoteShards,
  bookmarkShardBase,
} from './manifest-payload.js';
import {
  buildFileListDocs, fileListSignature, removedDoc, applyCopyRefs,
} from './file-list-export.js';
import { copyRefsByRel, copyRefTotals } from './manifest-selection.js';
import { publishConfigRepo } from './config-repo.js';
import { createHostInfoCache, HOSTINFO_TTL_MS } from './hostinfo-cache.js';

// 与 dir-struct-gen 共用同步组命名空间，两个生成器写同一个远端数据组。
const APP_ID = 'dir-struct-gen';
const LOCAL_BACKEND_TYPES = new Set(['InMemory', 'IndexedDB']);

function apiUrlOf(url) {
  return typeof window !== 'undefined' && window.ZB ? window.ZB.url(url) : String(url || '');
}

function authHeaders() {
  if (typeof window !== 'undefined' && window.ZB_HOST?.auth === 'bearer') {
    const token = localStorage.getItem('zb-token');
    return token ? { Authorization: `Bearer ${token}` } : {};
  }
  return { 'X-Local-Token': window.__LOCAL_TOKEN__ };
}
const REV_KEY = 'zip-browser:manifest-revision';
const KNOWN_KEY = 'zip-browser:manifest-volumes';
const LAST_KEY = 'zip-browser:manifest-last';
const SCAN_BASES_KEY = 'zip-browser:scan-shard-bases';
const FILE_LIST_PATHS_KEY = 'zip-browser:file-list-paths';
const DATA_GROUP_KEY = 'zip-browser:data-group-id';
// 上一次成功导出时「本地输入」的指纹。自动导出靠它跳过「什么都没变」的重导：
// syncNow 要读远端 file-tags（几千个文件的标签）再写分片，是重活；它和首屏读撞在
// 同一套 IndexedDB 上时，首屏的读会被拖成几十秒一跳（实测 20–70 秒的停摆）。
const EXPORT_FINGERPRINT_KEY = 'zip-browser:manifest-export-fingerprint';

const $ = (id) => document.getElementById(id);

/** 键序稳定的 JSON：只用来比「有没有变」，不参与任何内容的语义。 */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

/**
 * 清单导出输入的指纹：只看本地决定清单内容的三样（收藏/注释、选中文件、副本引用）。
 *
 * 用途只有一个——自动导出前比一次，没变就不导。远端状态不进来：导出是「把本地状态
 * 推上去」，远端变了不该触发一次推送。
 */
export function exportFingerprint({ snapshot = null, fileSelection = null, copyRefs = null } = {}) {
  const text = `${canonicalJson(snapshot)}\u0000${canonicalJson(fileSelection)}\u0000${canonicalJson(copyRefs)}`;
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${hash.toString(16)}:${text.length}`;
}

let appFs = null;
let prefix = null;
let activeGroupId = null;
let activeConnection = null;
// 纯本地 fallback：configurator 还没给连接时，仍用 IndexedDB 里的数据组读标签 / 清单。
// 它是与「远端连接」分开的一件事；库的 connect(appId) 不传 backendInfo 就是本地主后端。
let localGroupConnection = null;
let localGroupConnectPromise = null;
let blockReason = '尚未连接同步组';
let getSnapshot = () => null;
let getFileSelection = () => null;
let getCopyRefs = () => null;
let onStatus = null;
let configurator = null;
let timer = null;
let syncGroupsPoll = null;
let running = false;
let queued = false;
// 下一次自动导出的原因：'connect'（连接建立/变更）还是 'mutate'（本地真的改了东西）。
let pendingReason = null;
let connectRetry = null;
/** 上一次广播 zb:host-disks-change 时的「组 + 后端」签名，用来吞掉重复广播。 */
let lastBroadcastKey = '';

function readRaw(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function writeRaw(key, value) {
  try { localStorage.setItem(key, value); } catch { /* 隐私模式忽略 */ }
}
function readJson(key, fallback) {
  try { return JSON.parse(readRaw(key) || 'null') ?? fallback; } catch { return fallback; }
}

function pathFor(rel) {
  return prefix ? `/${prefix}/${rel}` : `/${rel}`;
}
function dirname(rel) {
  const parts = String(rel).split('/');
  parts.pop();
  return parts.join('/');
}

/**
 * 写进同步组之前用来判「有没有真的变」的键。
 *
 * 这些字段是「什么时候生成的」，每次打包都会变，但不说明结构变过：
 * 只要它们不同就重写文件，等于每轮同步都给数据组造一个新提交（struct/<host>.json
 * 的 generatedAt 是最典型的例子）。比较时先剔掉，只在结构真变了的时候才落盘。
 */
const VOLATILE_KEYS = new Set([
  'generatedAt', 'updatedAt', 'scannedAt', 'syncedAt', 'checkedAt',
  // 每次打包都 +1 的导出计数器（part.revision），只服务 UI 显示，不表示结构变过。
  // 留着它进签名，书签分片/扫描分片就会每轮「内容变了」→ 每轮一个提交。
  'revision',
]);

/** 递归剔掉易变时间戳并按键排序，得到只反映「内容」的签名。 */
function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (VOLATILE_KEYS.has(key)) continue;
      out[key] = stableValue(value[key]);
    }
    return out;
  }
  return value;
}

function writeSignature(json) {
  try { return JSON.stringify(stableValue(json)); } catch { return null; }
}

function report(text, ok = null, detail = '') {
  const el = $('syncStatus');
  if (el) {
    el.textContent = detail ? `${text} · ${detail}` : text;
    el.dataset.state = ok === true ? 'ok' : ok === false ? 'bad' : 'idle';
  }
  const btn = $('syncBtn');
  if (btn) btn.title = text;
  if (onStatus) onStatus({ text, ok, detail });
}

function remoteBackends(group) {
  const connected = typeof group?.listBackends === 'function' ? (group.listBackends() || []) : [];
  const declared = typeof group?.listDeclaredBackends === 'function' ? (group.listDeclaredBackends() || []) : [];
  return { connected, declared };
}

async function applyConnection(detail, { keepIfMissing = false } = {}) {
  const conn = detail || (configurator && typeof configurator.getConnection === 'function'
    ? configurator.getConnection() : null);
  activeConnection = conn || null;
  if (!conn) {
    // sync 事件只是刷新状态：没有新 detail 时不要凭一次空快照把已生效的数据组拆掉。
    if (keepIfMissing && appFs) return;
    // 纯本地数据组也是有效句柄；远端没连上不等于本地 IndexedDB 不能读。
    if (localGroupConnection && appFs) return;
    appFs = null; prefix = null; activeGroupId = null;
    // 无连接：撤回已发布的 repo，让 store 退回各自的 localStorage 镜像。
    publishConfigRepo(null);
    blockReason = '尚未连接同步组';
    report(blockReason);
    scheduleConnectRetry();
    return;
  }
  // 一次 connect 得到的 config repo（appId=dir-struct-gen）发布给三个 store 共用。
  // 无论是否配置远端后端，connect 都会给出可用 repo（未配远端时为纯本地库）。
  // 这一步先于 dataGroup 校验：即使没有数据组/没有远端后端，config repo 依然有效。
  publishConfigRepo(conn.repo || null);
  let group = null;
  if (conn.dataGroup?.fs) group = conn.dataGroup;
  if (!group && conn.repo && typeof conn.repo.listAppDataGroups === 'function') {
    const list = await conn.repo.listAppDataGroups().catch(() => []) || [];
    // 多个数据组时选择必须稳定：先用上次生效的组，再优先 default，最后按 id 排序。
    // 否则同一份数据两次打开页面可能落到不同组，读到的就是「文件不存在」。
    const ids = list.map((entry) => (typeof entry === 'string' ? entry : entry?.id)).filter(Boolean);
    const remembered = readRaw(DATA_GROUP_KEY);
    const rank = (id) => (id === remembered ? 0 : id === 'default' ? 1 : 2);
    const scored = [];
    for (const id of ids) {
      if (typeof conn.repo.getAppDataGroup !== 'function') continue;
      const candidate = await conn.repo.getAppDataGroup(id).catch(() => null);
      if (!candidate?.fs) continue;
      // 有已连接远端后端的组优先：本地专用组（例如刚建还没加后端）不能挡住可用组。
      scored.push({ id, group: candidate, remote: remoteBackends(candidate).connected.length > 0 });
    }
    scored.sort((a, b) => (Number(b.remote) - Number(a.remote)) || (rank(a.id) - rank(b.id)));
    if (scored.length) group = scored[0].group;
  }
  if (!group?.fs) {
    if (keepIfMissing && appFs) return;
    if (localGroupConnection && appFs) return;
    appFs = null; prefix = null; activeGroupId = null;
    blockReason = '未找到 app-data 数据同步组，请在下方配置并连接一个含远端后端的组';
    report(blockReason, false);
    scheduleConnectRetry();
    return;
  }
  const { connected, declared } = remoteBackends(group);
  const backends = connected.length ? connected : declared;
  const remotes = backends.filter((b) => b && !LOCAL_BACKEND_TYPES.has(b.type));
  // 数据组本身就是本地 CFS 库：即使远端后端还没连上，组内内容（标签、选择集、
  // 目录树）也已经可用。先发布 appFs 让首屏能读，不要等远端握手。
  // dataGroup.fs 是数据组的逻辑根：zen-fs-config 会把同一个相对路径分别映射到
  // 每个后端自己的根（Gitee 仓库根、RemoteStorage basePath 等）。因此这里只写
  // 组根下的 /struct、/file-list，不能再按后端 basePath 另算前缀。
  appFs = group.fs;
  prefix = '';
  activeGroupId = group.groupId || group.id || null;
  // 远端连接已接管：纯本地 fallback 的 repo 不再需要，释放它的 watcher。
  if (localGroupConnection && localGroupConnection.repo !== conn?.repo) {
    const stale = localGroupConnection;
    localGroupConnection = null;
    if (typeof stale.repo?.dispose === 'function') {
      setTimeout(() => { void stale.repo.dispose().catch(() => {}); }, 0);
    }
  }
  if (activeGroupId) writeRaw(DATA_GROUP_KEY, activeGroupId);
  blockReason = '';
  clearConnectRetry();
  if (!remotes.length) {
    // 纯本地组：读写与搜索照常，只是暂时不会同步到别的设备。
    report('已就绪：仅本地数据组（未连接远端后端，暂不跨设备同步）', true);
  } else {
    report(`已就绪：${[...new Set(remotes.map((b) => b.type))].join(' / ')} · 写入 /struct/…、/file-list/…`, true);
  }
  // 连接是异步晚于首屏渲染建立的：首屏 hd 视图可能在未连接时缓存了错误结果，
  // 就绪后通知虚拟挂载点重渲染一次，避免一直停留在「同步组未连接」提示。
  //
  // 只在「连上的组/后端真的变了」时广播：zen-fs-config 每完成一轮 sync 都会
  // 触发一次 'sync' 事件（心跳文件 struct/<host>.json 自己也会让内容变），
  // 于是 applyConnection 每十几秒重跑一次。无条件广播的话，等于把「同步完成」
  // 说成「主机磁盘变了」，整个页面跟着重读重画——它看起来就是一直在刷新。
  const broadcastKey = `${activeGroupId || ''}|${remotes.map((b) => b.id || b.type).sort().join(',')}`;
  const connectionChanged = broadcastKey !== lastBroadcastKey;
  if (connectionChanged) {
    lastBroadcastKey = broadcastKey;
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent('zb:host-disks-change'));
    }
  }
  // 只在「连接真的建立 / 换了组或后端」时补一次导出。
  // 每次 'sync' 事件都补导出会变成自我喂养：导出写 struct/<host>.json → 触发一轮同步
  // → 又来一个 sync 事件 → 再导出，于是数据组每十几秒多一个提交。启动首屏那一次仍然会导。
  if (remotes.length && connectionChanged) scheduleSync(0, 'connect');
}

/**
 * configurator 还没给出连接时的本地兜底。
 *
 * zen-fs-config 的 connectV2(appId) 不传 backendInfo 就是纯本地组：IndexedDB 是主后端，
 * 读写与远端是否在线无关。这里只取它返回的 AppRepo + 默认 DataGroup.fs，让主机页 /
 * 标签读取在首屏就能拿到句柄；后来 configurator 连上远端时，applyConnection 会改用它。
 */
async function connectLocalDataGroup() {
  if (appFs) return getConnectedFs();
  if (localGroupConnectPromise) return localGroupConnectPromise;
  // 分段计时（只记时间、不改流程）：首屏前这段黑箱到底耗在 connectV2 还是取组上。
  const bootMark = (name) => {
    try {
      performance.mark(name);
    } catch {
      /* 计时不可用时忽略 */
    }
  };
  localGroupConnectPromise = (async () => {
    // 全局 zen-fs-config 的旧 connect 在当前包里 preload 不兼容；UI 包导出的
    // connectV2 是同版本的可用入口，且返回官方 AppRepo 小接口。
    const api = globalThis.ZenFSConfigUI || (typeof window !== 'undefined' ? window.ZenFSConfigUI : null);
    if (!api || typeof api.connectV2 !== 'function') return null;
    let appRepo;
    bootMark('zb:boot:connect-call');
    try {
      // 旧命名 `.x.version` 侧车迁移不在连接路径上整树走：它逐目录 stat，
      // 而本地 StoreFS 的每次 stat 都是一个写事务，会在首屏窗口里抢提交通道。
      // 这里只要句柄，迁移由首屏画完后 startDeferredVersionMigration() 分片推进。
      // `.keep` / `.mtime` 残留巡检同理：dir-struct 本地库上每次启动都整树
      // readdir + 逐文件 stat（实测 760 个 inode、命中 0 条），纯给连接段加成本。
      // 本地库也用 path-keyed：配置组原来跑 StoreFS（inode 表），打开时要逐 key
      // 预热整库（760 次 get ≈ 1.0~1.7 s），而且目录树是内存索引，两个标签页
      // 各持一份、互不可见。path 库路径即 key，无预热、跨标签页靠事务串行化。
      // 新库首开为空，等于这台设备「没有本地缓存」，后端清单由远端重建。
      appRepo = await api.connectV2(APP_ID, {
        migrateVersionSidecars: false,
        scanLocalPlaceholders: false,
        localLayout: 'path',
      });
    } catch (err) {
      console.warn('[manifest-sync] 本地数据组连接失败：', err);
      return null;
    }
    bootMark('zb:boot:connect-v2');
    const group = await appRepo.getDefaultDataGroup().catch(() => null);
    bootMark('zb:boot:group');
    if (!group?.fs) return null;
    // 远端连接抢在前面：本地 fallback 不再覆盖它。
    if (appFs) return getConnectedFs();
    const conn = typeof api.getUiConnection === 'function'
      ? api.getUiConnection(appRepo)
      : { appId: APP_ID, repo: null, dataGroup: group };
    // 把迁移游标登记给 UI，等首屏画完再由空闲驱动跑（见 tier-dashboard）。
    try {
      api.scheduleVersionMigration?.(conn.repo || appRepo, { appId: APP_ID });
    } catch (err) {
      console.warn('[manifest-sync] 侧车迁移登记失败：', err);
    }
    appFs = group.fs;
    prefix = '';
    activeGroupId = group.id || group.groupId || 'default';
    activeConnection = conn;
    localGroupConnection = conn;
    blockReason = '';
    clearConnectRetry();
    publishConfigRepo(conn.repo || null);
    report('已就绪：本地数据组（IndexedDB，未连接远端）', true);
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      const event = typeof CustomEvent === 'function'
        ? new CustomEvent('zb:host-disks-change')
        : { type: 'zb:host-disks-change' };
      window.dispatchEvent(event);
    }
    return getConnectedFs();
  })().finally(() => { localGroupConnectPromise = null; });
  return localGroupConnectPromise;
}

function tagsByRelFrom(data) {
  const out = {};
  for (const [key, list] of Object.entries(data?.tags || {})) {
    const desc = data?.paths?.[key];
    if (!desc?.path || !Array.isArray(list)) continue;
    const rel = hostRelativePath(desc.path);
    if (rel) out[rel] = list;
  }
  return out;
}

function mergeVolumeDescriptors(bookmarkVolumes, scanVolumes, remoteShards) {
  const map = new Map();
  for (const item of [...(bookmarkVolumes || []), ...(scanVolumes || [])]) {
    const key = item.key || item.volumeId;
    if (!key) continue;
    const prev = map.get(key) || { key, drive: '', volumeId: null, letter: '' };
    map.set(key, {
      key,
      drive: item.drive || prev.drive,
      letter: item.letter || item.drive || prev.letter,
      volumeId: item.volumeId || prev.volumeId || key,
    });
  }
  for (const key of Object.keys(remoteShards || {})) {
    if (key && !map.has(key)) map.set(key, { key, drive: '', letter: '', volumeId: key });
  }
  return [...map.values()];
}

/**
 * 组装一次完整导出（纯函数，不写远端、不碰 DOM 状态）。
 * scan 为 null 时只做收藏增量：不生成 scan 分片与 file-list 分片。
 */
export function composeExport({
  scan = null, hostInfo = {}, snapshot = null, fileSelection = null,
  copyRefs = null, remoteNames = [], existing = {}, knownVolumes = [], cachedScanBases = [],
  now = Date.now(), revision = 1, autoTags = {},
} = {}) {
  const host = hostInfo.host || 'pc';
  const volumes = hostInfo.volumes || {};
  const data = snapshot || { tags: {}, paths: {}, bookmarks: [] };
  const bookmark = buildV2Export({
    data, host, volumes, now, revision, existing, knownVolumes, autoTags,
  });
  const bookmarkShards = renameBookmarkShards(
    bookmark.files.filter((file) => file.kind === 'shard'), host, volumes,
  );
  const tagFiles = bookmark.files.filter((file) => file.kind === 'tags').map((file) => ({ ...file }));
  const bookmarkBases = bookmarkShards.map((file) => ({ volumeKey: file.volumeKey, base: file.base }));
  // 没有书签的卷也要有固定分片基名，保证主机索引能挂上 bookmarks 通道。
  for (const volume of bookmark.knownVolumes || []) {
    if (!volume.key || bookmarkBases.some((item) => item.volumeKey === volume.key)) continue;
    bookmarkBases.push({ volumeKey: volume.key, base: bookmarkShardBase(host, volume.key) });
  }

  const scanned = scan
    ? buildScanShards({ scan, host, volumes, now, revision })
    : { files: [], volumes: [] };
  const scanShards = scanned.files.map((file) => ({ ...file }));

  const fileList = scan && fileSelection
    ? buildFileListDocs({
      selection: fileSelection, scan, host, volumes,
      tagsByRel: tagsByRelFrom(data), copiesByRel: copyRefsByRel(copyRefs), now, revision,
    })
    : { files: [], stats: {} };

  // 远端可能留有 dir-struct-gen 为「本机没有的卷」生成的历史分片，
  // 也要作为卷列进 descriptors，否则它们不会被写回 mounts.files 而变成孤儿。
  const remoteVolumeKeys = Object.fromEntries(
    [...new Set((remoteNames || [])
      .map((name) => /^(.+)\.\d{10,}\.json$/i.exec(String(name))?.[1])
      .filter(Boolean))].map((key) => [key, true]),
  );
  const descriptors = mergeVolumeDescriptors(bookmark.knownVolumes, scanned.volumes, remoteVolumeKeys);
  const remoteShards = collectRemoteShards(remoteNames, [
    ...descriptors,
    ...cachedScanBases.map((item) => ({ key: item.volumeKey })),
  ]);
  for (const item of cachedScanBases) {
    const list = remoteShards[item.volumeKey] || (remoteShards[item.volumeKey] = []);
    if (!list.includes(item.base)) list.push(item.base);
  }
  const hostIndex = buildHostIndex({
    host, volumes: descriptors, remoteShards, scanShards, bookmarkBases, now,
  });

  const files = [
    hostIndex,
    ...scanShards,
    ...bookmarkShards,
    ...tagFiles,
    ...fileList.files.map((file) => ({ ...file })),
  ];
  return {
    files,
    stats: {
      host: sanitizeKey(host),
      hostIndex: hostIndex.path,
      scanShardCount: scanShards.length,
      bookmarkShardCount: bookmarkShards.length,
      tagFileCount: tagFiles.length,
      fileListCount: fileList.files.length,
      fileListStats: fileList.stats,
      revision,
    },
    knownVolumes: bookmark.knownVolumes,
    bookmarkBases,
    scanShards,
    fileListPaths: fileList.files.map((file) => file.path),
  };
}

/**
 * 取「本次会进 struct 的目录」的自动标签，按 host-relative 归位。
 * 口径同 dir-struct-gen：标签只看目录的直接子项名；探测失败/超时就是没有标签。
 * 本机服务不在（或 POSIX 宿主）时返回空表，导出照旧、只是节点不带 tags。
 */
async function fetchAutoTagsByRel(snapshot) {
  if (typeof window !== 'undefined' && window.ZB?.posix) return {};
  const absDirs = new Set();
  for (const desc of Object.values(snapshot?.paths || {})) {
    if (desc && desc.kind === 'dir' && typeof desc.path === 'string' && desc.path) absDirs.add(desc.path);
  }
  for (const item of snapshot?.bookmarks || []) {
    if (item && item.kind === 'dir' && typeof item.path === 'string' && item.path) absDirs.add(item.path);
  }
  if (!absDirs.size) return {};
  const paths = [...absDirs].slice(0, 150); // 防止收藏很多目录时把导出拖慢
  let payload;
  try {
    const response = await fetch(apiUrlOf('/api/tags'), {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths }),
    });
    if (!response.ok) return {};
    payload = await response.json();
  } catch {
    return {};
  }
  const byRel = {};
  for (const [abs, tags] of Object.entries(payload?.tags || {})) {
    const rel = hostRelativePath(abs);
    if (rel && Array.isArray(tags) && tags.length) byRel[rel] = [...new Set(tags)];
  }
  return byRel;
}

async function listRemoteStruct(fp) {
  try {
    const names = await fp.readdir(pathFor('struct'));
    return Array.isArray(names) ? names.map(String) : [];
  } catch {
    return [];
  }
}

async function readExistingTags(fp, files) {
  const existing = {};
  await Promise.all(files.filter((file) => file.kind === 'tags').map(async (file) => {
    try {
      existing[file.path] = JSON.parse(await fp.readFile(pathFor(file.path), 'utf8'));
    } catch {
      existing[file.path] = null;
    }
  }));
  return existing;
}

/** 取消选择 / 目录改名后留下的 file-list 片：优先删，删不掉就写 removed 空片。 */
async function pruneFileListOrphans(fp, currentPaths, host, now) {
  const previous = readJson(FILE_LIST_PATHS_KEY, []);
  const current = new Set(currentPaths);
  const stale = (Array.isArray(previous) ? previous : []).filter((path) => !current.has(path));
  let removed = 0;
  for (const path of stale) {
    try {
      if (typeof fp.unlink === 'function') await fp.unlink(pathFor(path));
      else throw new Error('unlink unsupported');
    } catch {
      try {
        await fp.writeFile(pathFor(path), `${JSON.stringify(removedDoc('', host, now), null, 2)}\n`);
      } catch { /* 远端不可写：保留孤儿，由诊断面板提示 */ }
    }
    removed += 1;
  }
  if (currentPaths.length) writeRaw(FILE_LIST_PATHS_KEY, JSON.stringify([...current]));
  else writeRaw(FILE_LIST_PATHS_KEY, '[]');
  return removed;
}

async function writeExport(fp, composed, host, now) {
  const dirs = new Set();
  for (const file of composed.files) {
    const dir = dirname(file.path);
    if (dir) dirs.add(dir);
  }
  for (const dir of dirs) {
    try { await fp.mkdir(pathFor(dir), { recursive: true }); } catch { /* 隐式目录 / EEXIST */ }
  }
  let written = 0;
  for (const file of composed.files) {
    // 幂等：只要「内容」没变就不落盘。file-list 有自己更严格的签名口径（只认行与标志位），
    // 其余文件（主机索引 / 书签分片 / 标签文件）用剔掉 generatedAt 这类易变时间戳的签名。
    // 否则每轮导出都会重写它们，数据组就被自己刷出提交。
    const isFileList = file.kind === 'file-list' || file.kind === 'file-list-picked';
    const signature = isFileList ? fileListSignature(file.json) : writeSignature(file.json);
    if (signature !== null) {
      try {
        const previous = JSON.parse(await fp.readFile(pathFor(file.path), 'utf8'));
        const previousSignature = isFileList ? fileListSignature(previous) : writeSignature(previous);
        if (previousSignature === signature) continue;
      } catch { /* 不存在或不可读：直接写 */ }
    }
    await fp.writeFile(pathFor(file.path), `${JSON.stringify(file.json, null, 2)}\n`);
    written += 1;
  }
  const removed = composed.fileListPaths.length
    ? await pruneFileListOrphans(fp, composed.fileListPaths, host, now)
    : 0;
  return { written, removed };
}

// 本机卷身份的缓存：卷 ID 几乎不变，变的是它挂在哪个盘符上，所以短时间复用很安全。
// 约定见 hostinfo-cache.js：只缓存成功值，失败回退上次成功值并标 stale，并发共用在飞请求。
async function requestLocalHostInfo() {
  const response = await fetch(apiUrlOf('/api/hostinfo'), {
    headers: authHeaders(),
    credentials: typeof window !== 'undefined' && window.ZB_HOST?.auth === 'bearer' ? 'same-origin' : undefined,
  });
  if (!response.ok) throw new Error(`读取本机信息失败：HTTP ${response.status}`);
  return await response.json();
}

const hostInfoCache = createHostInfoCache({ load: requestLocalHostInfo, ttl: HOSTINFO_TTL_MS });

/**
 * 本机上报遥测的身份（uuid / device_name）。
 * 存在服务端 `server/data/local-identity.json`：本机专属、不进同步组。
 * uuid 必须与已有遥测里这条主机的 device_uuid 一致，否则 ufs-nodes/ 下会变成两台主机。
 */
export async function fetchLocalIdentity() {
  const response = await fetch(apiUrlOf('/api/local-identity'), { headers: authHeaders() });
  if (!response.ok) throw new Error(`读取本机身份失败：HTTP ${response.status}`);
  return await response.json();
}

export async function saveLocalIdentity({ uuid, name } = {}) {
  const response = await fetch(apiUrlOf('/api/local-identity'), {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ uuid, name }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.error || `保存本机身份失败：HTTP ${response.status}`);
  return body;
}

/** 取一份可直接写进 ufs-nodes/{uuid}_disks.json 的遥测文档（字段与 cpp-daemon reporter 一致）。 */
export async function fetchTelemetryPayload({ uuid, name } = {}) {
  const query = new URLSearchParams();
  if (uuid) query.set('uuid', uuid);
  if (name) query.set('name', name);
  const response = await fetch(apiUrlOf(`/api/hostinfo/telemetry?${query.toString()}`), { headers: authHeaders() });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.error || `生成遥测文档失败：HTTP ${response.status}`);
  return body;
}

/** 供调用方判断缓存新鲜度（面板上标「数据来自 X 分钟前」）。 */
export function hostInfoCacheState() {
  return hostInfoCache.state();
}

/** 测试与「强制刷新」用：清掉缓存，下次必然重新请求。 */
export function resetHostInfoCache() {
  hostInfoCache.reset();
}

/**
 * 读本机卷身份：`/api/hostinfo` →
 * { host, volumes: { C: '<.dir-struct-id 或卷序列号>' }, volumesAt, volumesStale, volumeErrors }。
 * 与清单导出用的是同一份数据；「主机磁盘」面板也用它把本机卷 ID 并入归并结果。
 *
 * force：跳过缓存（发布前、面板点刷新、以及「解析失败的盘符」重试时用）。
 * allowStale：请求失败时是否允许回退上次成功值。发布流程要 true（旧映射比空映射有用）；
 * 需要如实报错的界面（磁盘面板）传 false，让失败照常抛出、由调用方提示。
 */
export async function fetchLocalHostInfo({ force = false, ttl = HOSTINFO_TTL_MS, allowStale = true } = {}) {
  return hostInfoCache.get({ force, ttl, allowStale });
}

async function commonContext() {
  const fp = appFs?.promises || appFs;
  if (!fp || prefix === null) throw new Error(blockReason || '同步组未就绪');
  return { fp, hostInfo: await fetchLocalHostInfo() };
}

/**
 * 导出一次：withScan 传物理扫描结果时走 B 通道（扫描分片 + file-list），
 * 否则走 A 通道（仅收藏增量）。两阶段：先读远端 file-tags 做并集合并，再组装写入。
 */
export async function syncNow(withScan = null, { fileSelection = null, copyRefs = null } = {}) {
  const { fp, hostInfo } = await commonContext();
  const now = Date.now();
  const revision = (Number(readRaw(REV_KEY)) || 0) + 1;
  const knownVolumes = readJson(KNOWN_KEY, []);
  const cachedScanBases = readJson(SCAN_BASES_KEY, []);
  const remoteNames = await listRemoteStruct(fp);
  const snapshot = getSnapshot();
  const autoTags = await fetchAutoTagsByRel(snapshot);
  const args = {
    scan: withScan, hostInfo, snapshot, fileSelection,
    copyRefs: copyRefs === null ? getCopyRefs() : copyRefs,
    knownVolumes, cachedScanBases, remoteNames, now, revision, autoTags,
  };
  const probe = composeExport(args);
  const existing = await readExistingTags(fp, probe.files);
  const composed = composeExport({ ...args, existing });

  const { written, removed } = await writeExport(fp, composed, hostInfo.host || 'pc', now);
  writeRaw(REV_KEY, String(revision));
  writeRaw(KNOWN_KEY, JSON.stringify(composed.knownVolumes));
  writeRaw(LAST_KEY, JSON.stringify({ at: now, ...composed.stats, written, removed }));
  if (composed.scanShards.length) {
    const bases = [...cachedScanBases, ...composed.scanShards.map((file) => ({
      volumeKey: file.volumeKey, base: file.base,
    }))];
    writeRaw(SCAN_BASES_KEY, JSON.stringify(bases.slice(-200)));
  }
  return { ...composed.stats, written, removed };
}

/** 手动「重新扫描并生成」后的上传入口。 */
export function syncScanNow(scanResult, options = {}) {
  return syncNow(scanResult, options);
}

/**
 * C 通道：网络副本引用变更后，只 patch 已生成的 file-list 片。
 * 不扫盘、不重建 struct/、不写索引；片不存在或不可读时跳过，等下次 B 通道生成时合并。
 * 未连接同步组时静默返回原因，本地引用仍然保存在 zen-fs-config 中。
 */
export async function patchCopyRefs(copyRefs = getCopyRefs()) {
  if (!appFs || prefix === null) {
    return { patched: 0, skipped: 0, reason: blockReason || '同步组未就绪' };
  }
  const fp = appFs.promises || appFs;
  const byRel = copyRefsByRel(copyRefs);
  const paths = readJson(FILE_LIST_PATHS_KEY, []);
  let patched = 0;
  let skipped = 0;
  for (const relPath of (Array.isArray(paths) ? paths : [])) {
    let doc;
    try {
      doc = JSON.parse(await fp.readFile(pathFor(relPath), 'utf8'));
    } catch {
      skipped += 1;
      continue;
    }
    if (!doc || !Array.isArray(doc.files) || doc.removed) { skipped += 1; continue; }
    const before = JSON.stringify(doc);
    applyCopyRefs(doc, byRel);
    if (JSON.stringify(doc) === before) continue; // 引用未变，零写入
    try {
      await fp.writeFile(pathFor(relPath), `${JSON.stringify(doc, null, 2)}\n`);
      patched += 1;
    } catch {
      skipped += 1;
    }
  }
  return { patched, skipped, reason: '' };
}

async function runSync(manual) {
  if (running) { queued = manual || queued; return; }
  running = true;
  const reason = pendingReason || 'mutate';
  pendingReason = null;
  try {
    if (prefix === null) {
      if (manual) report(`清单导出不可用：${blockReason}`, false);
      return;
    }
    const fileSelection = getFileSelection();
    const copyRefs = getCopyRefs();
    const fingerprint = exportFingerprint({ snapshot: getSnapshot(), fileSelection, copyRefs });
    if (!manual) {
      // 自动导出先过两道闸，避免它和首屏读抢同一套 IndexedDB（实测会把首屏的读拖成
      // 20–70 秒一跳，整页从十几秒变成三分钟）：
      //   1) 连接建立这种「不是本地改动」的触发，十分钟内只导一次 —— 重载页面不重跑；
      //   2) 本地三样输入跟上次导出时一模一样，也不用重导。
      const skip = shouldSkipAutoExport({
        reason,
        lastExportAt: Number(readRaw(LAST_KEY) ? JSON.parse(readRaw(LAST_KEY)).at : 0) || 0,
        now: Date.now(),
      });
      if (skip) {
        report('刚导过、连接无变化，跳过清单导出', true, `原因 ${reason}`);
        return;
      }
      const lastFingerprint = readRaw(EXPORT_FINGERPRINT_KEY);
      if (lastFingerprint && lastFingerprint === fingerprint) {
        report('本地无变更，跳过清单导出', true, `指纹 ${fingerprint}`);
        return;
      }
    }
    if (manual) report('正在导出 v2 清单…');
    const stats = await syncNow(null, {
      fileSelection, copyRefs,
    });
    writeRaw(EXPORT_FINGERPRINT_KEY, fingerprint);
    const detail = `${stats.bookmarkShardCount} 书签分片 · ${stats.scanShardCount} 扫描分片 · ${stats.tagFileCount} 标签文件 · r${stats.revision}`;
    report(`已导出 v2 清单（${new Date().toLocaleTimeString()}）`, true, detail);
  } catch (err) {
    report(`导出失败：${err?.message || err}`, false);
  } finally {
    running = false;
    if (queued) { queued = false; scheduleSync(0); }
  }
}

/**
 * 自动导出该不该跳过。
 *
 * 只有「连接建立/变更」这种非本地改动才受时间窗限制：它每次重载都会触发一次，
 * 而导出本身要读远端几千个文件标签再写分片，和首屏读争同一套 IndexedDB。
 * 用户真的改了东西（mutate）时照常导，不受时间窗影响；手动导出也不受影响。
 */
export function shouldSkipAutoExport({ reason = 'mutate', lastExportAt = 0, now = Date.now(), windowMs = 600000 } = {}) {
  if (reason !== 'connect') return false;
  if (!lastExportAt) return false;
  const elapsed = now - lastExportAt;
  // 时间倒退（换了系统时钟）不算「刚导过」，宁可导一次。
  if (elapsed < 0) return false;
  return elapsed < windowMs;
}

export function scheduleSync(delay = 300, reason = 'mutate') {
  if (timer) clearTimeout(timer);
  pendingReason = reason;
  timer = setTimeout(() => { timer = null; void runSync(false); }, delay);
}

export function cancelScheduledSync() {
  if (timer) clearTimeout(timer);
  timer = null;
}

/**
 * 同步引擎当前是否在忙：正在跑一轮，或已经排了一轮还没开始。
 *
 * 导出给视图用：连上远端那一刻引擎会立刻跑一轮镜像/导出，它的大 JSON 处理
 * 会按住主线程好几秒（实测一帧 6.1 s 全在 gitee 客户端里）。这时候去重读事实，
 * 读到的既可能是半同步状态，单条 IndexedDB 请求也会被排到十几秒后——
 * ufs 那 116 份 bundle 从 0.2 s 变 10.8 s 就是这么来的。
 */
export function isSyncBusy() {
  return running === true || Boolean(timer);
}

/**
 * 等到同步引擎空闲再返回。超时也返回（`idle: false`），由调用方决定要不要继续。
 */
export function whenSyncIdle({ timeoutMs = 120000, stepMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => {
      if (!isSyncBusy()) {
        resolve({ idle: true, waitedMs: timeoutMs - Math.max(0, deadline - Date.now()) });
        return;
      }
      if (Date.now() >= deadline) {
        resolve({ idle: false, waitedMs: timeoutMs });
        return;
      }
      setTimeout(tick, stepMs);
    };
    tick();
  });
}

// 长任务观察器：只记「最近一次长任务什么时候结束」，用来判断主线程现在稳不稳。
// 同步引擎自己的那一轮不只是我们这边的导出：连上远端后 zen-fs-config 也会立刻
// 跑一轮镜像，它的大 JSON 处理在 gitee 客户端里按住主线程 6 秒（实测一帧 6.1 s）。
// 那段不在 `running` 里，只能用长任务来判断「现在去读会不会被堵住」。
let longTaskEndedAt = 0;
let longTaskObserver = null;
function ensureLongTaskObserver() {
  if (longTaskObserver || typeof PerformanceObserver !== 'function') return;
  try {
    longTaskObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const ended = entry.startTime + entry.duration;
        if (ended > longTaskEndedAt) longTaskEndedAt = ended;
      }
    });
    longTaskObserver.observe({ type: 'longtask', buffered: false });
  } catch {
    // 没有 longtask 类型（旧浏览器 / 非浏览器环境）：当作「一直很稳」，不额外加等待。
    longTaskObserver = null;
    longTaskEndedAt = -1;
  }
}

/**
 * 等到主线程安静 `calmMs` 之后返回。没有长任务的环境（含测试）立刻返回。
 */
export function whenMainThreadCalm({ calmMs = 1200, timeoutMs = 120000, stepMs = 200 } = {}) {
  ensureLongTaskObserver();
  if (longTaskEndedAt < 0) return Promise.resolve({ calm: true, waitedMs: 0 });
  const started = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      const sinceLast = performance.now() - longTaskEndedAt;
      const waitedMs = Date.now() - started;
      if (longTaskEndedAt === 0 || sinceLast >= calmMs) {
        resolve({ calm: true, waitedMs });
        return;
      }
      if (waitedMs >= timeoutMs) {
        resolve({ calm: false, waitedMs });
        return;
      }
      setTimeout(tick, stepMs);
    };
    tick();
  });
}

// 首屏 restore() 早于同步组连接：config repo 的 connected 事件先到，app-data 数据组
// 可能还在后台 bootstrap。早期 applyConnection 拿不到组会清空连接句柄，而组件
// 对延迟加载的组不一定补发 connected/sync。这里在未就绪时做有限次短间隔重试，
// 覆盖数据组实例化窗口；成功后由 clearConnectRetry 取消。
const CONNECT_RETRY_MAX = 40;
const CONNECT_RETRY_DELAY_MS = 800;
let connectRetryAttempts = 0;

function clearConnectRetry() {
  if (connectRetry) { clearTimeout(connectRetry); connectRetry = null; }
  connectRetryAttempts = 0;
}

function scheduleConnectRetry() {
  if (connectRetryAttempts >= CONNECT_RETRY_MAX) return;
  if (connectRetry) clearTimeout(connectRetry);
  connectRetry = setTimeout(() => {
    connectRetry = null;
    connectRetryAttempts += 1;
    void applyConnection();
  }, CONNECT_RETRY_DELAY_MS);
}

/**
 * 配置同步是异步的：组件首次 connect 时会先 loadDataGroups()，此时远端
 * `.config/app-data-groups/<appId>/` 可能还没拉下来，于是显示“暂无数据同步组”。
 * 配置同步完成后组件不会主动重读描述符；这里在弹窗打开期间轻量轮询，直到
 * 至少出现一个数据组（或用户关闭弹窗），避免必须刷新整个页面才能看到。
 */
async function refreshSyncGroupList() {
  const core = configurator && configurator.core;
  if (!core || typeof core.loadDataGroups !== 'function') return -1;
  // 新建/编辑表单占用中，重新渲染会清空输入；等表单关闭后再刷新。
  if (core.showForm || core.groupNameEdit) return -1;
  try {
    await core.loadDataGroups();
    if (typeof core.render === 'function') core.render();
    return Array.isArray(core.dataGroups) ? core.dataGroups.length : 0;
  } catch {
    return -1;
  }
}

function stopSyncGroupsPoll() {
  if (syncGroupsPoll) clearInterval(syncGroupsPoll);
  syncGroupsPoll = null;
}

function startSyncGroupsPoll() {
  stopSyncGroupsPoll();
  const tick = async () => {
    const modal = $('syncModal');
    if (!modal || modal.classList.contains('hidden')) {
      stopSyncGroupsPoll();
      return;
    }
    const count = await refreshSyncGroupList();
    if (count > 0) stopSyncGroupsPoll();
  };
  void tick();
  syncGroupsPoll = setInterval(() => { void tick(); }, 1500);
}

export function openSyncModal() {
  const modal = $('syncModal');
  if (modal) modal.classList.remove('hidden');
  startSyncGroupsPoll();
}

export function syncState() {
  return { ready: Boolean(appFs) && prefix !== null, reason: blockReason, prefix };
}

/**
 * 供网盘信息登记（drive-cache）复用同一个 configurator 连接读同步下来的清单。
 * 返回 dataGroup 的 promises fs（与清单导出共用 app_data 数据组，appId=dir-struct-gen）；
 * 同步组未就绪时返回 null，调用方据此提示用户先连接同步组。
 * 不新建 repo / 不新增 appId：读到的就是 configurator 已同步到本机的本地副本。
 */
export function getDataGroupFs() {
  if (!appFs || prefix === null) return null;
  return appFs.promises || appFs;
}

/**
 * 等数据组就绪后返回 fs；已就绪时同步返回。
 * 只等一次 zb:host-disks-change（连接成功时会派发），超时返回当前状态，
 * 避免各 store 为了一个尚不存在的连接各自轮询。
 */
export function waitForDataGroupFs(timeout = 8000) {
  const ready = getDataGroupFs();
  if (ready) return Promise.resolve(ready);
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      window.removeEventListener('zb:host-disks-change', done);
      resolve(getDataGroupFs());
    };
    const timer = setTimeout(done, timeout);
    window.addEventListener('zb:host-disks-change', done);
  });
}

/** 供诊断面板列出本工具缓存的扫描分片与 file-list 片。 */
export function syncDiagnostics() {
  return {
    appId: APP_ID,
    revision: Number(readRaw(REV_KEY)) || 0,
    last: readJson(LAST_KEY, null),
    scanBases: readJson(SCAN_BASES_KEY, []),
    fileListPaths: readJson(FILE_LIST_PATHS_KEY, []),
    knownVolumes: readJson(KNOWN_KEY, []),
    copyRefs: copyRefTotals(getCopyRefs()),
    state: syncState(),
  };
}

export function initManifestSync(options = {}) {
  getSnapshot = options.getSnapshot || getSnapshot;
  getFileSelection = options.getFileSelection || getFileSelection;
  getCopyRefs = options.getCopyRefs || getCopyRefs;
  onStatus = options.onStatus || null;

  $('syncBtn')?.addEventListener('click', openSyncModal);
  $('syncClose')?.addEventListener('click', () => {
    $('syncModal')?.classList.add('hidden');
    stopSyncGroupsPoll();
  });
  $('syncModal')?.addEventListener('click', (event) => {
    if (event.target?.id === 'syncModal') {
      $('syncModal').classList.add('hidden');
      stopSyncGroupsPoll();
    }
  });
  $('syncNowBtn')?.addEventListener('click', () => void runSync(true));

  const host = $('syncHost');
  if (!host) return { ok: false, reason: '未找到同步组容器' };
  if (typeof customElements === 'undefined' || !customElements.get('sync-group-configurator')) {
    report('同步组组件未加载（vendor/zen-fs-config-ui.js 缺失）', false);
    return { ok: false, reason: '组件未加载' };
  }
  configurator = document.createElement('sync-group-configurator');
  configurator.setAttribute('app-id', APP_ID);
  host.appendChild(configurator);
  configurator.addEventListener('connected', (event) => { void applyConnection(event.detail); });
  configurator.addEventListener('backend-added', () => { void applyConnection(); });
  configurator.addEventListener('data-group-created', () => { void applyConnection(); });
  // 时序兜底：config repo 的 connected 事件先到，此时 app-data 数据组可能还在后台
  // bootstrap（实例稍后才创建）。早期 applyConnection 拿不到组会清空连接句柄，
  // 而组就绪后组件只发 sync 事件、不再重发 connected，因此这里监听 sync 重新
  // 解析一次连接；成功分支会派发 zb:host-disks-change 让视图刷新。
  configurator.addEventListener('sync', () => { void applyConnection(undefined, { keepIfMissing: true }); });
  void applyConnection();
  // configurator 可能还在等用户选组；标签 / 清单读取不等它，先用本地 IndexedDB 组兜底。
  void connectLocalDataGroup();
  return { ok: true };
}

/**
 * 暴露当前已连接的同步组文件视图，供「清单卷导入」等读取侧复用同一连接。
 * 未连接返回 null；调用方据此给出「请先在同步面板连接」的提示。
 */
export function getConnectedFs() {
  const fp = appFs?.promises || appFs;
  if (!fp || prefix === null) return null;
  return { fp, pathFor, blockReason };
}

/**
 * 全部已加载数据组的文件视图（当前选中的排最前）。
 * 多个数据组并存时，写回与读取可能落在不同的组，读取侧在选中组缺文件时逐个兜底，
 * 比让用户手工排查「到底写到哪个组」可靠。
 */
export async function listDataGroupFs() {
  const out = [];
  const push = (id, fs) => {
    const fp = fs?.promises || fs;
    if (!fp) return;
    if (out.some((item) => item.fp === fp)) return;
    out.push({ id: id || '', fp, pathFor });
  };
  if (appFs && prefix !== null) push(activeGroupId, appFs);
  const repo = activeConnection?.repo;
  if (!repo || typeof repo.listAppDataGroups !== 'function') return out;
  const list = await repo.listAppDataGroups().catch(() => []) || [];
  const ids = list.map((entry) => (typeof entry === 'string' ? entry : entry?.id)).filter(Boolean);
  ids.sort((a, b) => (a === 'default' ? -1 : b === 'default' ? 1 : String(a).localeCompare(String(b))));
  for (const id of ids) {
    if (typeof repo.getAppDataGroup !== 'function') continue;
    const group = await repo.getAppDataGroup(id).catch(() => null);
    if (group?.fs) push(group.groupId || id, group.fs);
  }
  return out;
}

/** 当前选中的数据组 id（诊断/日志用）。 */
export function getActiveGroupId() { return activeGroupId; }

/**
 * 取当前已连接的数据组实例（AppDataGroup），供写回前清理该路径上的残留删除墓碑。
 * 未连接 / 组不可用时返回 null；调用方必须容错，墓碑清理失败不阻断写回。
 */
export async function getActiveDataGroup() {
  const repo = activeConnection?.repo;
  if (!repo || activeGroupId == null || typeof repo.getAppDataGroup !== 'function') return null;
  return repo.getAppDataGroup(activeGroupId).catch(() => null);
}

/**
 * 从当前已连接的同步组里提取第一个 RemoteStorage 后端的凭据（href/token）。
 * 供「主机磁盘监控」用同一账号直连 RS 账户根读 ufs-nodes/（数据组 fs 只挂载到
 * basePath，读不到账户根的 ufs-nodes）。返回 { href, token, basePath } 或 null。
 * 只读取已配置的连接，不新建 configurator、不发起 OAuth。
 */
export function getRsCredentials() {
  const conn = activeConnection || (configurator && typeof configurator.getConnection === 'function'
    ? configurator.getConnection() : null);
  if (!conn) return null;
  const groups = [];
  if (conn.dataGroup) groups.push(conn.dataGroup);
  // 配置组也能提供 listBackends（账户级凭据），一并扫描。
  const repo = conn.repo;
  if (repo && typeof repo.listBackends === 'function') {
    try {
      for (const d of repo.listBackends() || []) {
        groups.push({ listBackends: () => [d] });
      }
    } catch { /* ignore */ }
  }
  const scan = (g) => {
    if (!g || typeof g.listBackends !== 'function') return null;
    let list = [];
    try { list = g.listBackends() || []; } catch { return null; }
    for (const d of list) {
      if (!d || d.type !== 'RemoteStorage') continue;
      const o = d.options || {};
      const href = String(o.href || '').trim();
      const token = String(o.token || '').trim();
      if (href && token) return { href, token, basePath: o.basePath || '/' };
    }
    return null;
  };
  for (const g of groups) {
    const found = scan(g);
    if (found) return found;
  }
  return null;
}

/** M4：把用户填写的路径写成 folder-deepen/<volumeId>.json，与远端已有标记取并集。 */
export async function writeDeepenMarks(marks) {
  const { fp, hostInfo } = await commonContext();
  const host = hostInfo.host || 'pc';
  const volumes = hostInfo.volumes || {};
  const groups = new Map();
  for (const raw of Array.isArray(marks) ? marks : []) {
    const rel = hostRelativePath(raw) || String(raw || '').trim();
    if (!rel) continue;
    const drive = /^([A-Za-z]):/.exec(rel)?.[1]?.toUpperCase() || '';
    const volumeId = volumes[drive] || `${host}::${drive}:`;
    const key = sanitizeKey(volumeId);
    const list = groups.get(key) || [];
    if (!list.includes(rel)) list.push(rel);
    groups.set(key, list);
  }
  try { await fp.mkdir(pathFor('folder-deepen'), { recursive: true }); } catch { /* 隐式目录 */ }
  let written = 0;
  for (const [key, list] of groups) {
    const path = `folder-deepen/${key}.json`;
    let existing = [];
    try {
      const parsed = JSON.parse(await fp.readFile(pathFor(path), 'utf8'));
      if (Array.isArray(parsed?.marks)) existing = parsed.marks;
    } catch { /* 不存在则新建 */ }
    const merged = [...new Set([...existing, ...list])];
    await fp.writeFile(pathFor(path), `${JSON.stringify({ marks: merged }, null, 2)}\n`);
    written += 1;
  }
  return { written, marks: [...groups.values()].reduce((sum, list) => sum + list.length, 0) };
}

export function lastSyncStats() {
  return readJson(LAST_KEY, null);
}

// 「主机磁盘」页（路由 kind:'host-disks'）：概览把数据组记录的「主机 → 磁盘 → 卷 / 分区」摊平成一页看，
// 再加上登记过的网盘（它们没有本地盘符，是另一本账：drive-registry）。
//
// 概览 / 盘与卷两档只读；识别盘、改别名、写回数据组在同页的「识别与映射 / 遥测与写回」两档，
// 网盘信息在「网盘信息登记」弹窗里改；这边负责「一眼看清有哪些存储、还剩多少」。
// 纯函数，不做 IO、不碰 DOM，这样 Node 里能直接单测（IO 在 tier-dashboard 里）。

import { esc, formatBytes, when } from './tier-view.js';
import { recordedVolumesFromDoc, freePercentOf, freeBand, parseQuotaSize } from './tier-storage.js';
export { parseQuotaSize } from './tier-storage.js';
import { normalizeStorageMeta } from './storage-meta-store.js';
import { storageMetaKey, bindDisk, bindPartition, bindVolume, bindNetDrive } from './tags/bindings.js';
import { PUBLIC_TARGET_TAG } from './tags/constants.js';
import { VOLUME_DISK_MAP_PATH, normalizeVolumeDiskMap } from './volume-disk-map-store.js';

export const HOST_DISKS_PAGE_PATH = 'host-disks/host-disks.v2.json';
// 卷容量只有一个来源：主机上报（ufs-nodes/{uuid}_disks.json → logical_disks[].SizeGB）。
// struct 清单是目录树、copies 是文件字节、tier 配置是水位策略，三样都没有「这个卷多大」。
// 所以容量空着不是页面丢了数，而是这条链上从来没进来过——hover 上就把这句说出来，别让人去别处找。
export const VOLUME_SIZE_UNKNOWN_WHY = '容量只写在主机上报里（ufs-nodes 的 logical_disks）；这份记录里没有它的尺寸（struct 只有目录树、copies 只有文件字节）';
// 网盘登记清单的落点（drive-cache-store.js:REGISTRY_PATH），页面上要写清楚它不在 host-disks 里。
export const NET_DRIVE_REGISTRY_PATH = '/drive-registry.json';

/**
 * 折叠状态的存放处：每个块收没收起来，用户点过一次就记住，下次进来照上次的样子。
 * 存 localStorage（本机、按浏览器），不进数据组——这纯属看的人自己的习惯，没必要跨端同步。
 */
export const HOST_DISKS_FOLD_KEY = 'zb:host-disks-fold';
/** 缺省都是展开的：第一次进来先看全貌，收起是用户自己做的选择。 */
export const HOST_DISKS_FOLD_DEFAULT = {
  stats: false,
  storages: false,
  disks: false,
  hosts: false,
  netdrives: false,
  aliases: false,
  tree: false,
  files: false,
  notes: false,
};

/** 只认得出块名的布尔值，坏数据当没存过（不因为一条脏值把整页折光）。 */
export function readFoldState(raw) {
  const state = { ...HOST_DISKS_FOLD_DEFAULT };
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { return state; }
  }
  if (!parsed || typeof parsed !== 'object') return state;
  for (const [key, value] of Object.entries(parsed)) {
    if (key in state && typeof value === 'boolean') state[key] = value;
  }
  return state;
}

export function serializeFoldState(state) {
  const clean = readFoldState(state || {});
  return JSON.stringify(clean);
}

/**
 * 「定在最顶上」的存放处，跟折叠状态一样只存 localStorage（本机、按浏览器），不进数据组。
 *
 * 只记用户亲手钉的那一条；「因为所属磁盘被钉住所以也跟着上浮」是渲染时算出来的，
 * 不写进这里——否则取消磁盘的钉住后，那些卷会一个个留在顶上、还得挨个取消。
 */
export const HOST_DISKS_PIN_KEY = 'zb:host-disks-pin';
export const HOST_DISKS_PIN_KINDS = ['hosts', 'disks', 'volumes', 'partitions', 'nets'];
const PIN_PREFIX = { hosts: 'host:', disks: 'disk:', volumes: 'vol:', partitions: 'part:', nets: 'net:' };

/** 脏数据当没存过：只认字符串键，去空、去重、统一小写（身份比对不区分大小写）。 */
export function readPinState(raw) {
  const state = { hosts: [], disks: [], volumes: [], partitions: [], nets: [] };
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { return state; }
  }
  if (!parsed || typeof parsed !== 'object') return state;
  for (const kind of HOST_DISKS_PIN_KINDS) {
    const list = Array.isArray(parsed[kind]) ? parsed[kind] : [];
    const seen = new Set();
    for (const item of list) {
      if (typeof item !== 'string') continue;
      const key = lower(item);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      state[kind].push(key);
    }
  }
  return state;
}

export function serializePinState(state) {
  return JSON.stringify({ v: 1, ...readPinState(state || {}) });
}

/** 点一下：有就取消，没有就加上。返回新状态与点完之后是不是钉住的。 */
export function togglePin(state, key) {
  const current = readPinState(state);
  const id = lower(key);
  if (!id) return { state: current, pinned: false };
  const kind = HOST_DISKS_PIN_KINDS.find((name) => id.startsWith(PIN_PREFIX[name]));
  if (!kind) return { state: current, pinned: false };
  const has = current[kind].includes(id);
  current[kind] = has ? current[kind].filter((item) => item !== id) : [...current[kind], id];
  return { state: current, pinned: !has };
}

/** 主机没有标签绑定：用 hostId（没有就主机名）当身份。 */
function hostPinKey(host) {
  const id = String(host?.hostId || host?.hostname || '').trim();
  return id ? `host:${lower(id)}` : '';
}

/** 磁盘身份跟标签共用 bindDisk（SN 优先，退回盘 ID / 设备 ID）。 */
function diskPinKey(disk, hostname = '') {
  if (!disk) return '';
  const known = String(disk.metaKey || '').trim();
  if (known.startsWith('disk:')) return lower(known);
  if (!disk.serial && !disk.diskId && !disk.deviceId) return '';
  return lower(bindDisk({
    serial: disk.serial,
    diskId: disk.diskId,
    deviceId: disk.deviceId,
    hostname: disk.hostname || hostname,
  }).key);
}

function partitionPinKey(row, host = null) {
  if (!row) return '';
  return lower(bindPartition({ ...row, hostRaw: row.hostRaw || host }).key);
}

function netPinKey(row) {
  return row?.dir ? lower(bindNetDrive(row.dir).key) : '';
}

function storagePinKey(row) {
  if (!row) return '';
  if (row.kind === 'net') return netPinKey(row);
  if (row.kind === 'partition') return partitionPinKey(row);
  const id = row.volumeId || row.id;
  return id ? lower(bindVolume(id).key) : '';
}

/**
 * 显式钉住 + 派生钉住。
 *
 * 规则：向下全给、向上只一层、派生不再扩散。
 * - 主机 → 它的盘、卷、分区（在主机这一层往下走到底，符合「钉一台机器」的直觉）
 * - 磁盘 → 盘上的卷 / 分区 + 所属主机
 * - 卷 / 分区 → 所属磁盘 + 所属主机，不牵连同盘其它卷
 * - 网盘 ↔ volumeId 相同的卷（以及那条卷的磁盘、主机）
 *
 * 派生出来的主机 / 磁盘**不再**向外扩散：否则钉一个卷就会顺着「卷 → 盘 → 主机 → 整台机器」
 * 把同主机的其它盘和卷全钉住，跟用户想要的正好相反。
 */
export function resolveHostDisksPins(view = {}, pins = null) {
  const state = readPinState(pins);
  const explicit = new Set(HOST_DISKS_PIN_KINDS.flatMap((kind) => state[kind]).map((key) => lower(key)).filter(Boolean));
  const derived = new Map();
  const mark = (key, because) => {
    const id = lower(key);
    if (!id || explicit.has(id) || derived.has(id)) return;
    derived.set(id, String(because || '').trim());
  };
  const hosts = Array.isArray(view.hosts) ? view.hosts : [];
  const disks = Array.isArray(view.disks) ? view.disks : [];
  const storages = Array.isArray(view.storages) ? view.storages : [];
  const nets = Array.isArray(view.netdrives) ? view.netdrives : [];
  const diskLabel = (disk) => disk?.serial || disk?.diskId || disk?.deviceId || disk?.model || '未命名';

  // 1. 主机 → 整棵子树
  for (const host of hosts) {
    if (!explicit.has(hostPinKey(host))) continue;
    const because = `主机 ${host.hostname}`;
    for (const disk of host.disks || []) {
      mark(diskPinKey({ ...disk, hostname: host.hostname }), because);
      for (const part of disk.partitions || []) mark(partitionPinKey({ ...part, disk }, host), because);
      for (const row of disk.volumes || []) mark(storagePinKey({ ...row, kind: 'volume' }), because);
    }
    for (const row of host.unassigned || []) mark(storagePinKey({ ...row, kind: 'volume' }), because);
  }

  // 2. 磁盘 → 盘上的卷 / 分区 + 所属主机
  for (const host of hosts) {
    for (const disk of host.disks || []) {
      if (!explicit.has(diskPinKey({ ...disk, hostname: host.hostname }))) continue;
      const because = `磁盘 ${diskLabel(disk)}`;
      mark(hostPinKey(host), because);
      for (const part of disk.partitions || []) mark(partitionPinKey({ ...part, disk }, host), because);
      for (const row of disk.volumes || []) mark(storagePinKey({ ...row, kind: 'volume' }), because);
    }
  }
  // 主机记录里没有的盘（手建盘 / 只出现在磁盘块里的盘）：盘 → 主机 + 盘上的卷
  for (const disk of disks) {
    if (!explicit.has(diskPinKey(disk))) continue;
    const because = `磁盘 ${diskLabel(disk)}`;
    if (disk.hostRaw) mark(hostPinKey(disk.hostRaw), because);
  }
  for (const row of storages) {
    if (row.kind === 'net' || !row.disk) continue;
    if (!explicit.has(diskPinKey(row.disk, row.hostname))) continue;
    mark(storagePinKey(row), `磁盘 ${diskLabel(row.disk)}`);
  }

  // 3. 卷 / 分区 → 所属磁盘 + 所属主机（不牵连同盘其它卷）
  for (const row of storages) {
    if (row.kind === 'net') continue;
    if (!explicit.has(storagePinKey(row))) continue;
    const because = `${row.kind === 'partition' ? '分区' : '卷'} ${row.label}`;
    if (row.disk) mark(diskPinKey(row.disk, row.hostname), because);
    if (row.hostRaw) mark(hostPinKey(row.hostRaw), because);
  }

  // 4. 网盘 ↔ 同 volumeId 的卷
  for (const net of nets) {
    if (!explicit.has(netPinKey(net))) continue;
    const vid = lower(bareVol(net.volumeId));
    if (!vid) continue;
    const because = `网盘 ${net.name || net.dir}`;
    for (const row of storages) {
      if (row.kind === 'net' || lower(bareVol(row.volumeId)) !== vid) continue;
      mark(storagePinKey(row), because);
      if (row.disk) mark(diskPinKey(row.disk, row.hostname), because);
      if (row.hostRaw) mark(hostPinKey(row.hostRaw), because);
    }
  }
  for (const row of storages) {
    if (row.kind === 'net' || !row.volumeId) continue;
    if (!explicit.has(storagePinKey(row))) continue;
    const because = `${row.kind === 'partition' ? '分区' : '卷'} ${row.label}`;
    for (const net of nets) {
      if (lower(bareVol(net.volumeId)) !== lower(bareVol(row.volumeId))) continue;
      mark(netPinKey(net), because);
    }
  }

  const pinFor = (key) => {
    const id = lower(key);
    if (!id) return null;
    if (explicit.has(id)) return { explicit: true, derived: false, because: '' };
    if (derived.has(id)) return { explicit: false, derived: true, because: derived.get(id) };
    return null;
  };
  return { pinFor, state, explicitCount: explicit.size, derivedCount: derived.size };
}

/** 把解析结果贴到每一行上：渲染层只认 row.pin / row.pinKey，不再自己推算关系。 */
function attachPinMeta(view, pins) {
  const index = resolveHostDisksPins(view, pins);
  const attach = (row, key) => {
    if (!row) return;
    row.pinKey = key || '';
    row.pin = key ? index.pinFor(key) : null;
  };
  for (const host of Array.isArray(view.hosts) ? view.hosts : []) {
    attach(host, hostPinKey(host));
    for (const disk of host.disks || []) {
      attach(disk, diskPinKey({ ...disk, hostname: host.hostname }));
      for (const part of disk.partitions || []) attach(part, partitionPinKey({ ...part, disk }, host));
      for (const row of disk.volumes || []) attach(row, storagePinKey({ ...row, kind: 'volume' }));
    }
    for (const row of host.unassigned || []) attach(row, storagePinKey({ ...row, kind: 'volume' }));
  }
  for (const row of Array.isArray(view.disks) ? view.disks : []) attach(row, diskPinKey(row));
  for (const row of Array.isArray(view.storages) ? view.storages : []) attach(row, storagePinKey(row));
  for (const row of Array.isArray(view.orphans) ? view.orphans : []) attach(row, storagePinKey({ ...row, kind: 'volume' }));
  for (const row of Array.isArray(view.netdrives) ? view.netdrives : []) attach(row, netPinKey(row));
  return index;
}

/** 钉住的排前面，其余保持原顺序（稳定分段，不打乱原有排序）。 */
export function sortPinnedRows(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const pinned = [];
  const rest = [];
  for (const row of list) (row?.pin ? pinned : rest).push(row);
  return [...pinned, ...rest];
}

/**
 * 「磁盘」独立页的视图模式：盘带（一块盘一张卡 + 卷按容量分段）/ 列表（一行一块盘）。
 * 跟折叠、钉住一样只记本机浏览器；认不出来的值一律回到默认盘带，不留一个空白页。
 */
export const HOST_DISKS_DISKS_VIEW_KEY = 'zb:host-disks-disks-view';

export function readDisksViewMode(raw) {
  return String(raw ?? '') === 'list' ? 'list' : 'band';
}

export function serializeDisksViewMode(mode) {
  return readDisksViewMode(mode);
}

/** 页面上的块顺序：概览 / 所有存储 / 主机 / 网盘 / 别名 / 按树看 / 读到的文件 / 从哪来。
 *  磁盘那一层已经独立成页（`kind: 'hd-disks'`，入口 `hd-open-disks`），不再在概览页里摊一遍。 */
export const HOST_DISKS_PAGE_BLOCKS = ['stats', 'storages', 'hosts', 'netdrives', 'aliases', 'tree', 'files', 'notes'];

const lower = (value) => String(value ?? '').trim().toLowerCase();
const bareVol = (value) => String(value ?? '').replace(/^vol:/, '').trim();

/** 盘符归一成 `c:`；认不出来返回空串（卷 ID、长文本都不能当盘符）。 */
function driveKeyOf(value) {
  const match = /^\s*([A-Za-z])(?::)?\s*$/.exec(String(value ?? '').trim());
  return match ? `${match[1].toLowerCase()}:` : '';
}

/**
 * 「盘#N」里的 N：只从记录里真有的东西读——设备 ID（`\\.\PHYSICALDRIVE0`）或记录字段。
 * 读不出来就返回 null，页面上只写「盘」，不按顺序编一个号（编出来的号在另一台机器上就不对了）。
 */
export function diskNumberOf(disk) {
  const raw = String(disk?.deviceId || disk?.raw?.DeviceID || disk?.raw?.deviceId || '');
  const match = /PHYSICALDRIVE(\d+)/i.exec(raw);
  if (match) return Number(match[1]);
  for (const value of [disk?.diskNumber, disk?.raw?.diskNumber, disk?.raw?.Number, disk?.raw?.number]) {
    const num = Number(value);
    if (Number.isInteger(num) && num >= 0) return num;
  }
  return null;
}

/** 盘上的一段：分区或卷。两种记录都收成同一种形状，渲染层不用再分叉。 */
function diskSegmentOf(row, kind) {
  const drive = String(kind === 'partition' ? (row.deviceId || row.drive || '') : (row.drive || '')).trim();
  const alias = String(row.alias || '').trim();
  const name = String(kind === 'partition' ? (row.name || '') : (row.volumeName || '')).trim();
  const sizeBytes = Number(row.sizeBytes) || 0;
  const percent = row.percent === null || row.percent === undefined ? null : Number(row.percent);
  // 容量本身没读到的时候，那个百分比只是「已用 0%」推出来的假象，不给它当成比例用。
  const usablePercent = sizeBytes > 0 && Number.isFinite(percent) ? percent : null;
  return {
    kind,
    drive,
    volumeId: String(row.volumeId || '').trim(),
    alias,
    name,
    label: alias || name || drive || (row.volumeId ? `卷 ${String(row.volumeId).slice(0, 10)}` : '未命名'),
    sizeBytes,
    freeBytes: Number(row.freeBytes) || 0,
    freeKnown: row.freeKnown !== false,
    percent: usablePercent,
    band: row.band || freeBand(usablePercent),
    offline: Boolean(row.offline),
    lastSeenAt: String(row.lastSeenAt || ''),
    // 这一段为什么算在这块盘上：遥测分区映射 / 记录归并 / 人工归盘 / 手建盘。
    attachShort: String(row.attachShort || ''),
    attachReason: String(row.attachReason || ''),
    ufs: row.ufs || null,
    copies: row.copies || null,
  };
}

/**
 * 这个卷在 /ufs/ 里有没有快照：先按卷 ID 精确对，再按盘符对。
 * 盘符那一路是给只有 `source.kind==='local'` 路径的旧 bundle 用的。
 */
function ufsBucketOf(row, ufsStats) {
  if (!row || !ufsStats) return null;
  const id = lower(bareVol(row.volumeId));
  const byId = id ? ufsStats.byVolume?.get(id) : null;
  if (byId) return byId;
  const drive = driveKeyOf(row.drive);
  return drive ? (ufsStats.byDrive?.get(drive) || null) : null;
}

/** 一行 UFS 摘要；没有快照返回空串（页面上不占位置）。 */
export function ufsSummaryText(ufs) {
  if (!ufs || !ufs.bundles) return '';
  const bits = [`UFS ${ufs.bundles} 份`, `${Number(ufs.files) || 0} 文件`, formatBytes(Number(ufs.sizeBytes) || 0)];
  if (ufs.partial) bits.push('有读不全的部分');
  return bits.join(' · ');
}

/** 一块盘 / 一台主机上各卷的 UFS 份数合计；一份都没有时返回 null。 */
function sumUfs(rows) {
  const out = { bundles: 0, files: 0, sizeBytes: 0, partial: false, latestAt: 0 };
  for (const row of Array.isArray(rows) ? rows : []) {
    const ufs = row?.ufs;
    if (!ufs) continue;
    out.bundles += ufs.bundles;
    out.files += ufs.files;
    out.sizeBytes += ufs.sizeBytes;
    if (ufs.partial) out.partial = true;
    if (Number(ufs.latestAt) > out.latestAt) out.latestAt = Number(ufs.latestAt);
  }
  return out.bundles ? out : null;
}

/** 副本账里属于这个卷的三份数：`stored` 存在本卷，`sent` 本卷文件复制出去，`dead` 已删/失败。 */
function copiesOf(row, copyStats) {
  if (!row || !copyStats) return null;
  const id = lower(bareVol(row.volumeId));
  if (!id) return null;
  const stored = copyStats.byTargetVolume?.get(id) || null;
  const sent = copyStats.bySourceVolume?.get(id) || null;
  const dead = copyStats.deadByVolume?.get(id) || null;
  return stored || sent || dead ? { stored, sent, dead } : null;
}

/** 网盘行的目标名可能是 `net:<dir>`、注册目录名或桶名，按几种写法挨个对。 */
function netCopiesOf(row, copyStats) {
  if (!row || !copyStats?.byNet?.size) return null;
  const dir = String(row.dir || '');
  const candidates = [
    dir,
    dir.replace(/^\/?net\//i, ''),
    dir.split('/').filter(Boolean).pop(),
    row.name,
  ].filter(Boolean);
  for (const key of candidates) {
    const hit = copyStats.byNet.get(key) || copyStats.byNet.get(lower(key));
    if (hit) return { stored: hit, sent: null };
  }
  return null;
}

/** 一行副本摘要：本卷存了多少、本卷文件出去多少；没有副本返回空串。 */
export function copySummaryText(copies) {
  if (!copies) return '';
  const bits = [];
  if (copies.stored?.copies) bits.push(`本卷存副本 ${copies.stored.copies} 份 · ${formatBytes(Number(copies.stored.sizeBytes) || 0)}`);
  if (copies.sent?.copies) bits.push(`本卷文件出去 ${copies.sent.copies} 份`);
  // 已删 / 失败的副本不算「在」，但要说出来：否则「账里明明有过，页面上一份都没有」不好对账。
  if (copies.dead?.copies) {
    bits.push(copies.stored?.copies
      ? `另有 ${copies.dead.copies} 份已删/失败`
      : `只剩 ${copies.dead.copies} 份已删/失败 · ${formatBytes(Number(copies.dead.sizeBytes) || 0)}`);
  }
  return bits.join(' · ');
}

function sumCopies(rows) {
  const out = { copies: 0, sizeBytes: 0, latestAt: 0 };
  for (const row of Array.isArray(rows) ? rows : []) {
    const stored = row?.copies?.stored;
    if (!stored) continue;
    out.copies += Number(stored.copies) || 0;
    out.sizeBytes += Number(stored.sizeBytes) || 0;
    if (Number(stored.latestAt) > out.latestAt) out.latestAt = Number(stored.latestAt);
  }
  return out.copies ? out : null;
}

/** 磁盘 / 主机这一层的副本合计一句话；没有就空串。 */
function copyAggText(copies) {
  if (!copies?.copies) return '';
  return `副本 ${copies.copies} 份 · ${formatBytes(Number(copies.sizeBytes) || 0)}`;
}

/** 卷内相对目录 → 本机绝对路径（`E:` + `\cold\2026`）；没有盘符拼不出来，返回空串。 */
export function absoluteDirOf(drive, relDir) {
  const letter = String(drive || '').trim().toUpperCase();
  if (!/^[A-Z]:$/.test(letter)) return '';
  const rel = String(relDir || '').replace(/[\\/]+/g, '\\').replace(/^\\+/, '').replace(/\\+$/, '');
  return rel ? `${letter}\\${rel}` : `${letter}\\`;
}

/**
 * 「副本」格：默认只写份数，点一下在盘卡下方展开「落在哪些目录、能不能直接进去」。
 *
 * 表格列很窄，明细不能塞进 <td>（会被裁掉），所以格子只是开关，明细由 `copyPanelHtml`
 * 画在表外面一整行。事实源是 `/copies/<target>/…` 里 targetId 是本卷的记录
 * （`remotePath` 是卷内相对路径），能按盘符还原成 `E:\cold\2026`。三种情况必须说清楚：
 * - 卷在线且有盘符 → 给「在目录页打开」；
 * - 卷离线 → 照样列路径，但不给按钮（盘没插，点了也打不开）；
 * - 没有盘符（只在副本账里出现过的卷）→ 只能给相对路径，并写明拼不出本机路径。
 */
export function copiesCellHtml(copies, { drive = '', offline = false, volumeId = '', open = false } = {}) {
  const summary = copySummaryText(copies);
  if (!summary) return '<span class="hdb-volid-plain">—</span>';
  const stored = copies?.stored;
  const dirs = stored?.dirs instanceof Map ? [...stored.dirs.values()] : [];
  if (!dirs.length) return `<span title="${esc(summary)}">${esc(summary)}</span>`;
  const hint = offline
    ? '卷离线：明细里有路径，但盘不在本机，打不开'
    : '点开看副本落在哪个目录，能直接进目录页';
  return `<button type="button" class="hdb-copies-btn${open ? ' on' : ''}" data-action="hdb-toggle-copies"
      data-volume-id="${esc(volumeId)}" aria-expanded="${open ? 'true' : 'false'}"
      title="${esc(`${summary} · ${hint}`)}">${esc(summary)}</button>`;
}

/** 盘卡下方的副本明细：一个目录一组，能进目录的给按钮，离线 / 无盘符写明原因。 */
export function copyPanelHtml(copies, { drive = '', offline = false, volumeId = '', label = '' } = {}) {
  const stored = copies?.stored;
  const dirs = stored?.dirs instanceof Map ? [...stored.dirs.values()] : [];
  const summary = copySummaryText(copies);
  if (!dirs.length) return '';
  const ordered = dirs.slice().sort((a, b) => b.copies - a.copies || String(a.dir).localeCompare(String(b.dir)));
  const groups = ordered.map((bucket) => {
    const abs = absoluteDirOf(drive, bucket.dir);
    const shown = abs || (bucket.dir ? `${bucket.dir}/` : '（卷根）');
    const openBtn = abs && !offline
      ? `<button type="button" class="tv-mini hdb-copy-open" data-action="hdb-open-copy-dir" data-dir-path="${esc(abs)}" title="在目录页打开 ${esc(abs)}">在目录页打开</button>`
      : `<span class="hdb-copy-off" title="${esc(offline
        ? '卷离线：路径是记录里写的，盘不在本机，打不开'
        : '这个卷没有盘符（只在副本账里出现过），拼不出本机路径')}">${esc(offline ? '卷离线，打不开' : '无盘符，打不开')}</span>`;
    const files = bucket.files.map((file) => {
      const name = String(file.path || '').split('/').pop() || '';
      return `<li><code>${esc(name)}</code>${file.size ? ` · ${formatBytes(file.size)}` : ''}${file.at ? ` · ${esc(when(file.at))}` : ''}</li>`;
    }).join('');
    return `<div class="hdb-copy-dir">
        <div class="hdb-copy-dir-head"><code>${esc(shown)}</code>${openBtn}</div>
        <div class="hdb-copy-dir-meta">${bucket.copies} 份 · ${formatBytes(Number(bucket.sizeBytes) || 0)}${bucket.latestAt ? ` · 最近 ${esc(when(bucket.latestAt))}` : ''}</div>
        <ul class="hdb-copy-files">${files}${bucket.more ? `<li class="hdb-copy-more">还有 ${bucket.more} 份没列出来</li>` : ''}</ul>
      </div>`;
  }).join('');
  const sentText = copies?.sent?.copies
    ? `<p class="hdb-copy-sent">本卷文件复制出去 ${copies.sent.copies} 份（目标在别的卷 / 网盘）</p>`
    : '';
  const deadText = copies?.dead?.copies
    ? `<p class="hdb-copy-sent">另有 ${copies.dead.copies} 份已删/失败 · ${formatBytes(Number(copies.dead.sizeBytes) || 0)}，不算在「本卷存副本」里</p>`
    : '';
  return `<div class="hdb-copies-panel" data-hdb-copies-for="${esc(volumeId)}">
      <div class="hdb-copies-head"><b>${esc(`${label || ''}${label ? ' · ' : ''}本卷存副本`)}</b><span>${esc(summary)}</span>
        <button type="button" class="tv-mini" data-action="hdb-toggle-copies" data-volume-id="${esc(volumeId)}" title="收起这份明细">收起</button></div>
      ${groups}
      ${stored?.dirsMore ? `<p class="hdb-copy-more">还有 ${stored.dirsMore} 个目录没列出来</p>` : ''}
      ${sentText}
      ${deadText}
      <p class="hdb-copy-hint">事实源：数据组 <code>/copies/&lt;卷&gt;/</code> 里 targetId 是本卷的记录；路径按盘符还原，卷离线时只能看。</p>
    </div>`;
}

/**
 * 只在 /ufs/ 里出现过的卷：struct 清单与遥测都没记到它（盘拔了、换机器了、还没扫），
 * 但快照里确实有它的文件。单列成行，容量写未知——不能让它在页面上消失。
 */
export function ufsOnlyStorageRows(ufsStats, knownIds = new Set(), labelOf = null) {
  const out = [];
  if (!ufsStats?.byVolume?.size) return out;
  for (const [id, ufs] of ufsStats.byVolume) {
    if (knownIds.has(id)) continue;
    const volumeId = ufs.volumeId || id;
    const label = labelOf ? labelOf(volumeId) : '';
    out.push({
      kind: 'volume',
      tag: '卷',
      label: label || `卷 ${volumeId.slice(0, 10)}`,
      volumeId,
      deviceId: '',
      dir: '',
      hostname: '',
      drive: '',
      sizeBytes: 0,
      freeBytes: 0,
      percent: null,
      band: 'unknown',
      local: false,
      quota: '',
      raw: null,
      rawKind: 'volume',
      updatedAt: '',
      disk: null,
      diskAssigned: false,
      hostRaw: null,
      ufs,
      ufsOnly: true,
    });
  }
  return out.sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'));
}

/**
 * 只在副本账里出现过的卷：副本确实写到了这块盘上，但 struct 清单与遥测都没记到它
 * （盘拔了、换机器了、还没扫）。卷列表里必须把它列出来，否则「副本存在哪」根本无从看。
 */
export function copyOnlyStorageRows(copyStats, knownIds = new Set(), labelOf = null) {
  const out = [];
  if (!copyStats?.byTargetVolume?.size) return out;
  for (const [id, stored] of copyStats.byTargetVolume) {
    if (knownIds.has(id)) continue;
    const volumeId = stored.volumeId || id;
    const label = labelOf ? labelOf(volumeId) : '';
    out.push({
      kind: 'volume',
      tag: '卷',
      label: label || `卷 ${volumeId.slice(0, 10)}`,
      volumeId,
      deviceId: '',
      dir: '',
      hostname: '',
      drive: '',
      sizeBytes: 0,
      freeBytes: 0,
      percent: null,
      band: 'unknown',
      quota: '',
      raw: null,
      rawKind: 'volume',
      updatedAt: '',
      disk: null,
      diskAssigned: false,
      hostRaw: null,
      copies: { stored, sent: null },
      copiesOnly: true,
    });
  }
  return out.sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'));
}

/** host.disks[].volumes 里既有 'vol:xxx' 字符串，也有 { volumeId } 对象，两种都要接。 */
function volumeIdOf(entry) {
  if (typeof entry === 'string') return bareVol(entry);
  if (entry && typeof entry === 'object') return bareVol(entry.volumeId || entry.vol || entry.id);
  return '';
}

/** 数字判据：`null` / `''` 也是「没有值」，不能被 `Number(null) === 0` 蒙成 0。 */
function hasNumber(value) {
  return value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
}

function percentOfPartition(disk) {
  const sizeBytes = Number(disk?.sizeGB) * 1024 ** 3 || 0;
  const freeBytes = Number(disk?.freeSpaceGB) * 1024 ** 3 || 0;
  // usagePercent 为 null 时 `Number(null) === 0` 会算成「用了 0% → 剩 100%」，那是在编数字。
  const used = hasNumber(disk?.usagePercent) ? Number(disk.usagePercent) : NaN;
  if (sizeBytes > 0 && hasNumber(disk?.freeSpaceGB)) {
    return freePercentOf({ sizeBytes, freeBytes });
  }
  return Number.isFinite(used) ? Math.max(0, Math.min(100, Math.round(100 - used))) : null;
}

/**
 * 网盘登记（`/api/drives` 的 `networkDrives`，来自 drive-registry）→ 页面行。
 *
 * 网盘没有盘符、没有遥测：容量是登记时手填的文本，所以百分比只在两段都能解析时才给。
 * 独立于 host-disks 文档——那份记录没读到，网盘清单照样该看得见。
 */
export function netDriveRows(entries = []) {
  return (Array.isArray(entries) ? entries : [])
    .filter((item) => item && (item.dir || item.label))
    .map((item) => {
      const totalBytes = parseQuotaSize(item.total);
      const freeBytes = parseQuotaSize(item.free);
      const percent = totalBytes && freeBytes !== null
        ? Math.max(0, Math.min(100, Math.round((freeBytes / totalBytes) * 100)))
        : null;
      return {
        dir: String(item.dir || ''),
        name: String(item.label || item.backend || item.dir || '网盘'),
        backend: String(item.backend || ''),
        seq: Number(item.seq) || 0,
        totalText: String(item.total || '').trim(),
        freeText: String(item.free || '').trim(),
        sizeBytes: totalBytes || 0,
        freeBytes: freeBytes || 0,
        percent: Number.isFinite(percent) ? percent : null,
        band: freeBand(Number.isFinite(percent) ? percent : null),
        hostname: String(item.sourceHost || '').trim(),
        volumeId: bareVol(item.volumeId || ''),
        drive: String(item.drive || '').trim(),
        hasInfo: item.hasInfo !== false,
        note: String(item.remark || item.extra?.remark || '').trim(),
        percentKnown: Number.isFinite(percent),
        // 上传 / 下载配额是登记表单里的另一组字段（同样手填），原样留着给下面拼一句话。
        upQuota: String(item.upQuota || '').trim(),
        downQuota: String(item.downQuota || '').trim(),
        upRemaining: String(item.upRemaining || '').trim(),
        downRemaining: String(item.downRemaining || '').trim(),
        resetDay: String(item.quotaResetDay || '').trim(),
        // 原始登记整条留着：点开详情要把「数据来源 / 上报时间 / 全部字段」摊出来，
        // 而不是只给页面已经用上的那几列。
        raw: item,
        updatedAt: String(item.updatedAt || '').trim(),
      };
    })
    .sort((a, b) => a.backend.localeCompare(b.backend, 'zh-CN') || a.name.localeCompare(b.name, 'zh-CN'));
}

/**
 * 网盘登记里的上传 / 下载配额（`upQuota`/`downQuota`/`upRemaining`/`downRemaining`/`quotaResetDay`）。
 * 这些同样是手填文本，认不出单位就不折算，按原文照抄——显示「填的是什么」比编一个百分比诚实。
 */
export function quotaTextOf(row) {
  const bits = [];
  const resetDay = row.resetDay || row.quotaResetDay || '';
  if (row.upQuota) bits.push(`上传 ${row.upQuota}/月`);
  if (row.downQuota) bits.push(`下载 ${row.downQuota}/月`);
  if (row.upRemaining) bits.push(`上传剩 ${row.upRemaining}`);
  if (row.downRemaining) bits.push(`下载剩 ${row.downRemaining}`);
  if (resetDay) bits.push(`每月 ${resetDay} 日重算`);
  return bits.join(' · ');
}

/**
 * 网盘也当成一个「存储」行：网盘跟卷在清单里是对等的，只是账本不同、没有盘符。
 * 这条不依赖 host-disks 文档，记录读不到时它照样在。
 */
function netStorageRow(row) {
  return {
    kind: 'net',
    tag: '网盘',
    label: row.name,
    volumeId: row.volumeId || '',
    dir: row.dir || '',
    hostname: row.hostname || '',
    drive: '',
    sizeBytes: row.sizeBytes || 0,
    freeBytes: row.freeBytes || 0,
    percent: row.percent === null || row.percent === undefined ? null : row.percent,
    band: row.band || 'unknown',
    local: false,
    quota: quotaTextOf(row),
    raw: row.raw || null,
    rawKind: 'net',
    updatedAt: row.updatedAt || '',
    copies: row.copies || null,
  };
}

/** 卷 / 分区 → 同一个「存储」形状，好跟网盘摆在一张清单里。 */
function diskStorageRow(row, host, kind) {
  return {
    kind,
    tag: kind === 'partition' ? '分区' : '卷',
    label: row.label || row.name || row.volumeId || '未命名',
    volumeId: row.volumeId || '',
    deviceId: row.deviceId || '',
    dir: '',
    hostname: row.hostname || host?.hostname || '',
    drive: String(row.drive || '').trim(),
    sizeBytes: Number(row.sizeBytes) || 0,
    freeBytes: Number(row.freeBytes) || 0,
    // 分区 / 卷行可能只留了容量、没留剩余（离线条目）：带上这个标记，容量文案才不会把 0 当成「剩 0」。
    freeKnown: row.freeKnown !== false,
    percent: row.percent === null || row.percent === undefined ? null : row.percent,
    band: row.band || 'unknown',
    local: Boolean(row.local) || Boolean(host?.local),
    quota: '',
    raw: row.raw || null,
    rawKind: kind,
    updatedAt: '',
    disk: row.disk || null,
    diskAssigned: Boolean(row.diskAssigned),
    hostRaw: host || null,
    // UFS 快照统计（按卷 ID 或本机盘符对上的那份）；没有就是 null，页面上不占位置。
    ufs: row.ufs || null,
    ufsOnly: Boolean(row.ufsOnly),
    // 副本账：存在本卷 / 本卷文件出去多少；没有副本就是 null。
    copies: row.copies || null,
  };
}

/**
 * 文档 → 页面视图。
 *
 * `hostInfo` 是本机 /api/hostinfo 的结果（卷的本地身份证），只用来给卷打「本机」标记；
 * `netDrives` 是网盘登记清单；两者拿不到都不影响文档那部分——只是少一块。
 */
export function hostDisksPageModel({
  doc = null,
  hostInfo = null,
  netDrives = [],
  from = '',
  at = 0,
  error = '',
  notes = [],
  storageMeta = {},
  diskMap = {},
  // 「另一本标签账」：网盘标签与卷标签都在数据组的分片里（tags-sharded），此电脑页就是读那份；
  // 这里只合并进来显示，改标签仍然写 storage-meta，两边都不互相覆盖。
  sharedTags = null,
  sources = null,
  // 钉住状态（localStorage 里那份原始值或已解析的对象）：只影响顺序与钉标，不影响数据。
  pins = null,
  // /ufs/ 快照按卷的汇总（loadUfsVolumeStats 的结果）：只用于显示，缺了就不显示这一维。
  ufsStats = null,
  // /copies/ 副本账按卷 / 网盘的汇总（collectVolumeCopyStats 的结果）：同样只用于显示。
  copyStats = null,
} = {}) {
  const netRows = netDriveRows(netDrives).map((row) => ({ ...row, copies: netCopiesOf(row, copyStats) }));
  // 记录没读到时，UFS 快照里记过的卷照样要列出来——那份统计不依赖 host-disks 文档。
  const ufsVolumesOnly = () => ufsOnlyStorageRows(ufsStats, new Set(Object.values(hostInfo?.volumes || {}).map(lower).filter(Boolean)));
  if (!doc) {
    const only = ufsStats ? ufsVolumesOnly() : [];
    // 副本写到、但记录与清单都没有的卷，也在这一页列出来。
    const copiesOnlyRows = copyStats
      ? copyOnlyStorageRows(copyStats, new Set([
        ...only.map((row) => lower(bareVol(row.volumeId))),
        ...Object.values(hostInfo?.volumes || {}).map(lower).filter(Boolean),
      ]))
      : [];
    const view = {
      doc: null,
      path: HOST_DISKS_PAGE_PATH,
      from,
      at,
      generatedAt: at || Date.now(),
      error: error || '没有读到主机磁盘文档',
      notes: [...notes],
      sources: sources || null,
      stats: {
        hosts: 0, localHosts: 0, disks: 0, volumes: 0, orphans: 0, aliases: 0, netdrives: netRows.length,
        ufs: ufsStats ? { ...ufsStats.totals, volumes: only.length, unknown: ufsStats.unknown, errors: ufsStats.errors, at: ufsStats.at } : null,
        copies: copyStats ? {
          ...copyStats.totals,
          volumes: copyStats.byTargetVolume?.size || 0,
          nets: copyStats.byNet?.size || 0,
          only: copiesOnlyRows.length,
          at: Number(copyStats.at) || 0,
        } : null,
      },
      hosts: [],
      orphans: [],
      netdrives: netRows,
      storages: [...netRows.map(netStorageRow), ...only, ...copiesOnlyRows],
      ufsOnly: only,
      copiesOnly: copiesOnlyRows,
      ufsOnly: only,
      ufsStats: ufsStats || null,
      copyStats: copyStats || null,
      aliasRows: [],
      partitionRows: [],
    };
    // 记录没读到时网盘照样能钉（它本来就是另一本账）。
    view.pins = attachPinMeta(view, pins).state;
    return view;
  }

  const aliases = doc.volumeAliases || {};
  const aliasFor = (volumeId) => {
    const key = bareVol(volumeId);
    return String(aliases[`vol:${key}`] || aliases[key] || '').trim();
  };
  const recorded = recordedVolumesFromDoc(doc, aliases);
  const byId = new Map(recorded.map((row) => [lower(row.volumeId), row]));
  // 原始卷记录留着：点开某一行要能说「这条来自哪、什么时候上报的、原始字段都是什么」。
  const rawVolumeById = new Map((Array.isArray(doc.volumes) ? doc.volumes : [])
    .map((entry) => [lower(bareVol(entry?.volumeId || entry?.id)), entry])
    .filter(([key]) => key));
  const localIds = new Set(Object.values(hostInfo?.volumes || {}).map(lower).filter(Boolean));

  const volumeRow = (volumeId) => {
    const id = bareVol(volumeId);
    const base = byId.get(lower(id)) || { volumeId: id, drive: '', alias: aliasFor(id) };
    // 一律走 freePercentOf：它优先用容量算并取整，容量读不到才退回记录里的百分比。
    // 记录里那条是「100 - 已用」，没取整，直接拿来会渲染出 8.299999999999997%。
    const percent = freePercentOf(base);
    const row = {
      volumeId: id,
      drive: String(base.drive || '').trim(),
      alias: String(base.alias || '').trim(),
      volumeName: String(base.volumeName || '').trim(),
      hostname: String(base.hostname || '').trim(),
      sizeBytes: Number(base.sizeBytes) || 0,
      freeBytes: Number(base.freeBytes) || 0,
      percent: Number.isFinite(percent) ? percent : null,
      band: freeBand(Number.isFinite(percent) ? percent : null),
      local: localIds.has(lower(id)),
      // 遥测里标了 Online:false 的卷：记录还在，但这台机这次没看见它（盘拔了/没挂载）。
      offline: base.online === false,
      lastSeenAt: String(base.lastSeenAt || ''),
      label: String(base.alias || base.volumeName || (base.drive ? `${base.drive} 卷` : `卷 ${id.slice(0, 10)}`)),
      raw: rawVolumeById.get(lower(id)) || null,
      rawKind: 'volume',
    };
    row.ufs = ufsBucketOf(row, ufsStats);
    row.copies = copiesOf(row, copyStats);
    return row;
  };

  // 盘符归一：'C:' / 'c:' / 'C' 都是同一个分区，别因为写法不同漏了去重。
  const driveKey = (value) => lower(String(value || '').replace(/:$/, ''));
  // 人工归盘表先读一遍：后面挂卷、补标记都用同一份，避免两次解析结果不一致。
  const manualMap = normalizeVolumeDiskMap(diskMap);

  const hostRows = (Array.isArray(doc.hosts) ? doc.hosts : []).map((host) => {
    const disks = (Array.isArray(host.disks) ? host.disks : []).map((disk) => {
      // 分区和卷常常是同一块空间（C: 既是 logicalDisk 也登记成 vol:xxx）：
      // 两边都画会在同一页重复一遍容量，所以分区优先，被分区占掉的卷不再单列。
      // 分区的别名：显式分区别名优先，没有就用同一盘符那条卷的别名。
      const volumeRows = (Array.isArray(disk.volumes) ? disk.volumes : []).map(volumeIdOf).filter(Boolean).map(volumeRow);
      const partitions = (Array.isArray(disk.logicalDisks) ? disk.logicalDisks : []).map((part) => {
        const percent = percentOfPartition(part);
        // 「剩余 0」和「剩余没测到」是两件事：离线条目只留了容量、没留 FreeSpaceGB，
        // 折成 0 会渲染成「剩 0 B」，看着像盘满了。这里显式记下剩余是否已知。
        const freeKnown = hasNumber(part.freeSpaceGB);
        const key = driveKey(part.deviceId);
        const keyed = key ? volumeRows.find((row) => driveKey(row.drive) === key) : null;
        const explicit = String((doc.partitionAliases || {})[`/partition/${host.hostname || host.hostId}/${disk.serial || disk.diskId}/${part.deviceId}`] || '').trim();
        // 归盘依据：分区挂在哪块盘上，靠的是遥测里的「分区 → 物理盘」，跟卷 ID 无关。
        // 卷 ID 空只说明 struct 清单里没有同盘符的卷，不代表这块空间没归属。
        const manualDisk = Boolean(disk.manual);
        const attachShort = manualDisk ? '手建盘' : '遥测分区映射';
        let attachReason = manualDisk
          ? '人工归盘：这块盘没有遥测明细，是人在数据组 host-disks/volume-disk-map.json 里建的，分区由人填的盘符定'
          : `主机上报（ufs-nodes）：${host.hostname || host.hostId || '这台机'} 把 ${part.deviceId || '这个分区'} 归在 ${disk.deviceId || '物理盘'} 上（盘 SN ${disk.serial || disk.diskId || '没写'}）`;
        if (!keyed) {
          attachReason += '；struct/ 清单里没有同盘符的卷记录，所以卷 ID 是空的（容量与剩余仍来自这次上报）';
        }
        return {
          deviceId: String(part.deviceId || ''),
          name: String(part.volumeName || part.deviceId || '分区'),
          fileSystem: String(part.fileSystem || ''),
          sizeBytes: Number(part.sizeGB) * 1024 ** 3 || 0,
          freeBytes: freeKnown ? Number(part.freeSpaceGB) * 1024 ** 3 : 0,
          freeKnown,
          percent: Number.isFinite(percent) ? percent : null,
          band: freeBand(Number.isFinite(percent) ? percent : null),
          alias: explicit || (keyed ? keyed.alias : ''),
          volumeId: keyed ? keyed.volumeId : '',
          driveKey: key,
          attachShort,
          attachReason,
          // 分区往往就是那个卷（C: 既是逻辑分区也登记成卷），UFS 统计按同样两条线去对。
          ufs: keyed?.ufs || ufsBucketOf({ volumeId: keyed ? keyed.volumeId : '', drive: part.deviceId }, ufsStats),
          copies: keyed?.copies || null,
          raw: part,
          rawKind: 'partition',
          // 分区来自遥测磁盘明细：Online:false 表示这块空间这次没出现在采集结果里，
          // 容量是「最后一次读到」的值，不能计入当前合计。
          offline: part.online === false,
          lastSeenAt: String(part.lastSeenAt || ''),
          // 分区本身没有上报时间，时间只能挂在文档上；磁盘与主机信息一起带着，详情里才说得清「这块空间在哪」。
          disk: disk,
          host,
        };
      });
      const covered = new Set(partitions.map((part) => part.driveKey).filter(Boolean));
      // 记录里同一个卷 ID 出现两次（历史脏数据、两次归并叠在一起）时只留一行：
      // 同一块空间画两条会把容量合计算两遍。
      const seenVolumeIds = new Set();
      const leftoverVolumes = volumeRows.filter((row) => {
        if (covered.has(driveKey(row.drive))) return false;
        const id = lower(row.volumeId);
        if (seenVolumeIds.has(id)) return false;
        seenVolumeIds.add(id);
        return true;
      }).map((row) => ({
        ...row,
        // 归盘依据：这条卷是记录（host-disks 文档）里这块盘的 volumes 列出来的，
        // 那份记录来自主机上报或清单归并，跟卷 ID 无关。
        attachShort: '记录归并',
        attachReason: `记录归并（数据组 host-disks/host-disks.v2.json）：这块盘（SN ${disk.serial || disk.diskId || '没写'}）的卷列表里有它${row.drive ? `，盘符 ${row.drive}` : '，记录里没写盘符'}`,
      }));
      return {
        serial: String(disk.serial || disk.diskId || ''),
        diskId: String(disk.diskId || ''),
        model: String(disk.model || ''),
        deviceId: String(disk.deviceId || ''),
        health: String(disk.health || ''),
        temperature: disk.temperature == null ? '' : `${disk.temperature}°C`,
        capacity: String(disk.capacity || ''),
        interfaceType: String(disk.interfaceType || ''),
        mediaType: String(disk.mediaType || ''),
        raw: disk,
        partitions,
        volumes: leftoverVolumes,
        // 这块盘上的 UFS 快照合计（分区与卷不重复算：被分区占掉的卷不在 volumes 里）。
        ufs: sumUfs([...partitions, ...leftoverVolumes]),
        copies: sumCopies([...partitions, ...leftoverVolumes]),
      };
    });
    const unassignedRows = (Array.isArray(host.unassigned) ? host.unassigned : []).map(volumeIdOf).filter(Boolean).map(volumeRow);
    return {
      hostId: String(host.hostId || ''),
      hostname: String(host.hostname || host.deviceName || host.hostId || '未命名主机'),
      deviceName: String(host.deviceName || ''),
      uuid: String(host.deviceUuid || host.hostId || ''),
      local: Boolean(host.local)
        || Boolean(hostInfo?.hostname) && lower(hostInfo.hostname) === lower(host.hostname),
      online: host.online !== false,
      disks,
      // 卡片头上写「N 盘 · M 个存储」：分区和卷是同一块空间时只算一次，
      // 没归到磁盘的卷也算这台机器的存储，不能让它看起来比实际少。
      storageCount: disks.reduce((sum, disk) => sum + disk.partitions.length + disk.volumes.length, 0)
        + unassignedRows.length,
      unassigned: unassignedRows,
      ufs: sumUfs([...disks.flatMap((disk) => [...disk.partitions, ...disk.volumes]), ...unassignedRows]),
    };
  });

  // 人工把「没有对应磁盘的卷」归到某块盘：归已有的按 SN / 设备 ID 对；对不上的就是一块手建盘。
  // 指定只影响「这块卷挂在哪块盘」，不改遥测，也不把卷从所有存储里拿掉。
  const manualDisks = [];
  const diskRefs = hostRows.flatMap((host) => host.disks.map((disk) => ({ host, disk })));
  const diskByVolume = new Map();
  // 同一个 SN 可能在两条主机记录里都出现（盘换过机器、旧记录没删）：
  // 只按 SN 找盘会把卷挂到「别人那台机的同名盘」上，所以先按主机名 / UUID 挑。
  const hostKeyOf = (host) => [host?.hostname, host?.hostId, host?.uuid, host?.deviceName].map(lower).filter(Boolean);
  const sameHost = (host, name) => {
    const key = lower(name);
    return Boolean(key) && hostKeyOf(host).includes(key);
  };
  const findDiskRef = (entry, vol = null) => {
    const keys = [entry?.serial, entry?.deviceId, entry?.diskId].map(lower).filter(Boolean);
    if (!keys.length) return null;
    const hits = diskRefs.filter(({ disk }) => keys.includes(lower(disk.serial))
      || keys.includes(lower(disk.deviceId)) || keys.includes(lower(disk.diskId)));
    if (!hits.length) return null;
    // 主机线索：先在归盘表写的主机上找，再退到「这条卷的遥测主机」，最后才是任意一条。
    for (const name of [entry?.hostname, vol?.raw?.telemetry?.hostname]) {
      if (!name) continue;
      const onHost = hits.find(({ host }) => host && sameHost(host, name));
      if (onHost) return onHost;
    }
    return hits[0];
  };
  // 遥测已经把这卷画在某块盘的分区上（盘符对上的），那就是它的家：
  // 人工归盘表只能给它补标记，不能把它再挂到另一块同名盘上。
  const partitionHome = new Map();
  for (const host of hostRows) {
    for (const disk of host.disks) {
      for (const part of disk.partitions) {
        const id = lower(part.volumeId);
        if (id) partitionHome.set(id, disk);
      }
    }
  }
  const hostByName = (name) => (name ? hostRows.find((host) => lower(host.hostname) === lower(name)) || null : null);
  /**
   * 人工归盘挂到已有磁盘上：这块空间可能已经在那块盘上出现了——
   * 作为分区（遥测 logicalDisks 按盘符认到的卷）或本来就在卷列表里。
   * 再 push 一条就是同一个卷 ID 两行、容量算两遍，所以只补 diskAssigned 标记，不新增行。
   */
  const attachVolumeToDisk = (disk, vol) => {
    const id = lower(vol.volumeId);
    const manualWhy = `人工归盘：数据组 host-disks/volume-disk-map.json 把这个卷指定到这块盘（SN ${disk.serial || disk.diskId || '没写'}）`;
    const part = disk.partitions.find((p) => p.volumeId && lower(p.volumeId) === id);
    if (part) {
      part.diskAssigned = true;
      part.attachShort = '遥测分区映射 + 人工归盘';
      part.attachReason = `${part.attachReason || ''}；${manualWhy}`.replace(/^；/, '');
      return;
    }
    const existing = disk.volumes.find((v) => lower(v.volumeId) === id);
    if (existing) {
      existing.diskAssigned = true;
      existing.attachShort = '人工归盘';
      existing.attachReason = `${existing.attachReason ? `${existing.attachReason}；` : ''}${manualWhy}`;
      return;
    }
    disk.volumes.push({ ...vol, diskAssigned: true, attachShort: '人工归盘', attachReason: manualWhy });
  };
  for (const [key, entry] of Object.entries(manualMap)) {
    const id = bareVol(key);
    if (!id) continue;
    const vol = volumeRow(id);
    const home = partitionHome.get(lower(id));
    if (home) {
      // 遥测已经把这条卷画在某块盘的分区上：以遥测为准，人工表只补个标记。
      // 以前这里会再挂到「SN 相同的那块盘」上，于是同一个卷 ID 出现在两块盘里。
      const part = home.partitions.find((p) => p.volumeId && lower(p.volumeId) === lower(id));
      if (part) {
        part.diskAssigned = true;
        part.attachShort = '遥测分区映射 + 人工归盘';
        part.attachReason = `${part.attachReason || ''}；人工归盘：volume-disk-map.json 也指定到这块盘；这次以遥测的分区映射为准，没有另挂到同 SN 的其他盘记录`
          .replace(/^；/, '');
      }
      diskByVolume.set(lower(id), home);
      continue;
    }
    // 这张卷的盘符正好落在某块盘的分区上，但分区还没认到卷 ID（清单里同盘符的卷被记到别的盘去了）：
    // 分区才是那块空间的实体，把卷 ID 补在分区上，不再另起一段。
    const dk = driveKeyOf(vol.drive);
    if (dk) {
      const hostKey = lower(entry?.hostname);
      const own = hostRows.find((h) => [h.hostname, h.hostId, h.uuid].map(lower).includes(hostKey));
      const hit = own && own.disks
        .map((disk) => ({ disk, part: disk.partitions.find((p) => p.driveKey && p.driveKey === dk.replace(':', '')) }))
        .find((one) => one.part);
      if (hit) {
        const part = hit.part;
        part.volumeId = id;
        part.alias = part.alias || vol.alias;
        part.attachShort = '遥测分区映射 + 人工归盘';
        part.attachReason = `${part.attachReason || ''}；人工归盘：volume-disk-map.json 把这个卷指定到这块盘，盘符对上了这块分区，所以卷 ID 补在这里`
          .replace(/^；/, '');
        part.ufs = part.ufs || vol.ufs;
        part.copies = part.copies || vol.copies;
        diskByVolume.set(lower(id), hit.disk);
        continue;
      }
    }
    const target = findDiskRef(entry, vol);
    if (target) {
      // 一条卷只归一块盘：已经挂过就不再挂第二块（同名 SN 的历史盘记录很常见）。
      if (diskByVolume.has(lower(id)) && diskByVolume.get(lower(id)) !== target.disk) continue;
      attachVolumeToDisk(target.disk, vol);
      diskByVolume.set(lower(id), target.disk);
      continue;
    }
    // 手建盘：没有遥测明细，字段就是人填的这几个；盘上也只有一个（或多个）卷。
    const host = hostByName(entry.hostname);
    const manualDisk = {
      serial: entry.serial,
      diskId: entry.diskId,
      deviceId: entry.deviceId,
      model: entry.model,
      health: '',
      temperature: '',
      capacity: '',
      interfaceType: '',
      mediaType: '',
      partitions: [],
      volumes: [{ ...vol, diskAssigned: true }],
      raw: { ...entry, manual: true },
      manual: true,
    };
    manualDisks.push({ host, disk: manualDisk });
    diskRefs.push({ host, disk: manualDisk });
    if (host) host.disks.push(manualDisk);
    diskByVolume.set(lower(id), manualDisk);
  }
  // 盘符比「记录里把卷列在哪块盘」硬：同一台机上，卷的盘符对上了某块盘的分区，
  // 那块分区才是它的实体（分区还没认到卷 ID 时尤其明显）。把它挪进分区，别再单列一段。
  for (const host of hostRows) {
    const partByDrive = new Map();
    for (const disk of host.disks) {
      for (const part of disk.partitions) {
        if (part.driveKey && !partByDrive.has(part.driveKey)) partByDrive.set(part.driveKey, { disk, part });
      }
    }
    if (!partByDrive.size) continue;
    for (const disk of host.disks) {
      const moved = [];
      disk.volumes = disk.volumes.filter((row) => {
        const key = driveKey(row.drive);
        const hit = key && partByDrive.get(key);
        if (!hit || hit.part.volumeId) return true;
        hit.part.volumeId = row.volumeId;
        hit.part.alias = hit.part.alias || row.alias;
        hit.part.ufs = hit.part.ufs || row.ufs;
        hit.part.copies = hit.part.copies || row.copies;
        hit.part.attachShort = '遥测分区映射';
        hit.part.attachReason = `${hit.part.attachReason || ''}；盘符 ${row.drive} 与记录里的卷 ${row.volumeId} 对上，卷 ID 补在这块分区上`
          .replace(/^；/, '');
        moved.push({ disk: hit.disk, id: row.volumeId });
        return false;
      });
      if (moved.length) {
        disk.ufs = sumUfs([...disk.partitions, ...disk.volumes]);
        disk.copies = sumCopies([...disk.partitions, ...disk.volumes]);
      }
      for (const item of moved) diskByVolume.set(lower(item.id), item.disk);
    }
  }
  // 一个卷只属于一块盘：同 SN 的历史盘记录、记录里重复列、人工表各挂一次，
  // 页面上就是同一个卷 ID 出现在两块盘里、容量还算两遍。按证据强弱只留一处。
  const attachRank = (seg) => {
    const short = String(seg.attachShort || '');
    if (short.includes('人工归盘')) return 2;
    if (short === '记录归并') return 1;
    return 0;
  };
  const homeOf = new Map();
  const allDisks = hostRows.flatMap((host) => host.disks);
  for (const disk of allDisks) {
    // 分区按位置算，不看 seg.kind：分区对象不一定带 kind，靠它判会把分区降到最低档，
    // 结果同一卷的「记录 / 人工」那行反而赢，同一块盘上就并排画出两段。
    for (const part of disk.partitions) {
      const id = lower(part.volumeId);
      if (!id) continue;
      const prev = homeOf.get(id);
      if (!prev || prev.rank < 3) homeOf.set(id, { disk, seg: part, rank: 3 });
    }
    for (const row of disk.volumes) {
      const id = lower(row.volumeId);
      if (!id) continue;
      const rank = attachRank(row);
      const prev = homeOf.get(id);
      if (!prev || rank > prev.rank) homeOf.set(id, { disk, seg: row, rank });
    }
  }
  for (const disk of allDisks) {
    const kept = disk.volumes.filter((row) => {
      const home = homeOf.get(lower(row.volumeId));
      return !home || home.seg === row;
    });
    if (kept.length === disk.volumes.length) continue;
    disk.volumes = kept;
    disk.ufs = sumUfs([...disk.partitions, ...disk.volumes]);
    disk.copies = sumCopies([...disk.partitions, ...disk.volumes]);
  }
  // 已归到盘的卷不再留在「未归属 / 未关联」里，否则同一卷会出现两次、还互相矛盾。
  for (const host of hostRows) {
    host.unassigned = host.unassigned.filter((row) => !diskByVolume.has(lower(row.volumeId)));
    host.storageCount = host.disks.reduce((sum, disk) => sum + disk.partitions.length + disk.volumes.length, 0)
      + host.unassigned.length;
    // UFS 合计按「最终留下的分区 / 卷」重算一遍：人工归盘的卷挪过位置，别留着旧数。
    host.ufs = sumUfs([...host.disks.flatMap((disk) => [...disk.partitions, ...disk.volumes]), ...host.unassigned]);
    host.copies = sumCopies([...host.disks.flatMap((disk) => [...disk.partitions, ...disk.volumes]), ...host.unassigned]);
  }
  const assignedIds = new Set([...diskByVolume.keys()]);
  const orphanIds = (Array.isArray(doc.orphans) ? doc.orphans : []).map(volumeIdOf).filter(Boolean)
    .filter((id) => !assignedIds.has(lower(id)));

  // 磁盘是一层独立事实：一块物理盘（SN）上可能挂着多个分区 / 卷，不能被卷行拆散。
  // 这里把每块盘抽出来单独成行，容量按盘上分区与未覆盖卷合计；盘身份只认 SN / 盘 ID，不认盘符。
  const metaMap = normalizeStorageMeta(storageMeta);
  const diskRowOf = (host, disk) => {
    const allocations = [
      ...disk.partitions.map((part) => ({ sizeBytes: part.sizeBytes, freeBytes: part.freeBytes, online: part.offline ? false : true })),
      ...disk.volumes.map((row) => ({ sizeBytes: row.sizeBytes, freeBytes: row.freeBytes, online: row.offline ? false : true })),
    ];
    // 离线卷/分区保留在清单里（不能被覆盖掉），但它的容量是旧值，不能算进「这台机现在有多少」。
    const live = allocations.filter((item) => item.online !== false);
    const sizeBytes = live.reduce((sum, item) => sum + (Number(item.sizeBytes) || 0), 0);
    const freeBytes = live.reduce((sum, item) => sum + (Number(item.freeBytes) || 0), 0);
    const offlineCount = allocations.length - live.length;
    const percent = sizeBytes > 0 ? Math.round((freeBytes / sizeBytes) * 100) : null;
    const metaKey = storageMetaKey({ kind: 'disk', disk, serial: disk.serial, diskId: disk.diskId, deviceId: disk.deviceId, hostname: host?.hostname });
    const meta = metaMap[metaKey] || {};
    return {
      kind: 'disk',
      serial: disk.serial,
      diskId: disk.diskId,
      deviceId: disk.deviceId,
      model: disk.model,
      health: disk.health,
      temperature: disk.temperature,
      capacity: disk.capacity,
      interfaceType: disk.interfaceType,
      mediaType: disk.mediaType,
      hostname: host?.hostname || '',
      hostRaw: host || null,
      local: Boolean(host?.local),
      sizeBytes,
      freeBytes,
      percent,
      band: freeBand(percent),
      partitionsCount: disk.partitions.length,
      volumesCount: disk.volumes.length,
      offline: disk.online === false,
      offlineCount,
      // 这块盘上每个分区 / 卷的「盘符 → 卷 ID」：磁盘详情里一次列全，不用挨个展开子行才知道 ID。
      volumeIds: [
        ...disk.partitions.map((part) => ({ drive: part.deviceId || part.driveKey || '', volumeId: part.volumeId || '' })),
        ...disk.volumes.map((row) => ({ drive: row.drive || '', volumeId: row.volumeId || '' })),
      ].filter((item) => item.drive || item.volumeId),
      // 盘带按「块」画：分区与卷各成一段，被分区占掉的那块空间不会重复成段。
      segments: [
        ...disk.partitions.map((part) => diskSegmentOf(part, 'partition')),
        ...disk.volumes.map((row) => diskSegmentOf(row, 'volume')),
      ],
      diskNumber: diskNumberOf(disk),
      label: disk.serial || disk.model || disk.diskId || disk.deviceId || '未命名磁盘',
      volumeName: disk.model,
      manual: Boolean(disk.manual),
      metaKey,
      tags: Array.isArray(meta.tags) ? meta.tags : [],
      note: meta.note || '',
      sourceFiles: disk.manual ? [VOLUME_DISK_MAP_PATH] : null,
      raw: disk.raw || null,
      rawKind: 'disk',
      ufs: disk.ufs || sumUfs([...disk.partitions, ...disk.volumes]),
      copies: disk.copies || sumCopies([...disk.partitions, ...disk.volumes]),
    };
  };
  const diskRows = hostRows.flatMap((host) => host.disks.map((disk) => diskRowOf(host, disk)));
  // 手建盘如果没对上主机，就单独成一行（不能因为「主机没记录」把人工指定又藏起来）。
  for (const item of manualDisks) {
    if (!item.host) diskRows.push(diskRowOf(null, item.disk));
  }


  const aliasRows = Object.entries(aliases || {})
    .map(([key, alias]) => ({ key: String(key), volumeId: bareVol(key), alias: String(alias || '').trim() }))
    .filter((row) => row.alias)
    .sort((a, b) => a.alias.localeCompare(b.alias, 'zh-CN'));

  const partitionRows = Object.entries(doc.partitionAliases || {})
    .map(([key, alias]) => ({ key: String(key), alias: String(alias || '').trim() }))
    .filter((row) => row.alias)
    .sort((a, b) => a.alias.localeCompare(b.alias, 'zh-CN'));

  // 「所有存储」一张清单：卷、分区、网盘并排列，网盘不因为是另一本账就被塞到角落。
  // 分区已经代表了同一块空间，它下面的卷在 hosts 里不单列，这里按同一口径去重。
  const sourceFilesFor = (row) => {
    if (!sources) return [];
    const files = [];
    if (row.kind === 'net') return [NET_DRIVE_REGISTRY_PATH];
    if (row.kind === 'volume') {
      files.push(...(sources.volumeSources?.[bareVol(row.volumeId)] || []));
      // 人工归盘的卷：它自己不在目标主机的遥测里，别再借那块盘的 ufs 文件冒充来源。
      if (row.diskAssigned) return [...new Set([...files, VOLUME_DISK_MAP_PATH])];
    }
    // 遥测文件按主机 UUID 认（没有 UUID 才退回主机名），别把整页都说成「来自 ufs-nodes」。
    const hostRaw = row.hostRaw;
    const match = (file) => (
      (hostRaw?.deviceUuid && file.identity === hostRaw.deviceUuid)
      || (lower(hostRaw?.hostname || row.hostname) && lower(file.hostname) === lower(hostRaw?.hostname || row.hostname))
    );
    const candidates = (sources.files || []).filter(match);
    // 同主机会有好几种上报（明细 / 心跳 / 控制节点），盘的来源只能是明细。
    const ufs = candidates.find((file) => file.kind === 'detail' || file.kind === 'disk') || candidates[0];
    if (ufs?.name) files.push(`ufs-nodes/${ufs.name}`);
    return [...new Set(files.filter(Boolean))];
  };
  const storageRows = [];
  for (const host of hostRows) {
    for (const disk of host.disks) {
      for (const part of disk.partitions) storageRows.push(diskStorageRow(part, host, 'partition'));
      for (const row of disk.volumes) storageRows.push(diskStorageRow({ ...row, disk }, host, 'volume'));
    }
    for (const row of host.unassigned) storageRows.push(diskStorageRow(row, host, 'volume'));
  }
  for (const row of orphanIds.map(volumeRow)) storageRows.push(diskStorageRow(row, null, 'volume'));
  // 手建盘如果没对上主机，卷还是要进「所有存储」，并带上这块盘，不然人工指定又看不见了。
  for (const item of manualDisks) {
    if (item.host) continue;
    for (const row of item.disk.volumes) storageRows.push(diskStorageRow({ ...row, disk: item.disk }, null, 'volume'));
  }
  // 记录里有卷、但没挂到任何主机磁盘也没进 orphans 的，别漏——清单叫「所有」就得真的是所有。
  const seenIds = new Set(storageRows.map((row) => lower(row.volumeId)).filter(Boolean));
  for (const row of recorded) {
    if (row.volumeId && !seenIds.has(lower(row.volumeId))) {
      storageRows.push(diskStorageRow({ ...volumeRow(row.volumeId), disk: diskByVolume.get(lower(row.volumeId)) || null }, null, 'volume'));
    }
  }
  // 只在 /ufs/ 里出现过的卷（struct 清单与遥测都没记到）：单列成行，容量未知但照样能看、能钉、能归盘。
  const knownVolumeIds = new Set([...seenIds, ...localIds]);
  const ufsOnly = ufsStats
    ? ufsOnlyStorageRows(ufsStats, knownVolumeIds, (id) => {
      const alias = aliasFor(id);
      return alias ? `${alias}（仅 UFS）` : '';
    })
    : [];
  for (const row of ufsOnly) storageRows.push(row);
  // 副本写到、但 struct 与遥测都没有的卷：卷列表里也要列出来，否则「副本存在哪块盘」无从看。
  const knownAfterUfs = new Set([...knownVolumeIds, ...ufsOnly.map((row) => lower(bareVol(row.volumeId)))]);
  const copiesOnly = copyStats
    ? copyOnlyStorageRows(copyStats, knownAfterUfs, (id) => {
      const alias = aliasFor(id);
      return alias ? `${alias}（仅副本）` : '';
    })
    : [];
  for (const row of copiesOnly) storageRows.push(row);
  // 同一块空间只出现一次：C: 常常既是遥测里的逻辑分区、又被登记成一个卷（还可能是兜底补录进来的）。
  // 分区已经代表这块空间了，同主机同盘符的卷让位；同一个 volumeId 也只留第一行。
  const partitionDrives = new Set();
  const localPartitionDrives = new Set();
  const partitionVolumeIds = new Set();
  for (const row of storageRows) {
    if (row.kind !== 'partition') continue;
    const dk = lower(String(row.deviceId || row.drive || '').replace(/:$/, ''));
    if (dk) {
      partitionDrives.add(`${lower(row.hostname)}|${dk}`);
      if (row.disk?.serial) partitionDrives.add(`${lower(row.hostname)}|${lower(row.disk.serial)}|${dk}`);
      // 补录进来的卷可能没有主机名，只剩「本机」标记；本机盘符是另一条可用的对齐线。
      if (row.local) localPartitionDrives.add(dk);
    }
    if (row.volumeId) partitionVolumeIds.add(lower(row.volumeId));
  }
  const seenVolumeIds = new Set();
  const seenPartitionKeys = new Set();
  const dedupedStorageRows = storageRows.filter((row) => {
    if (row.kind === 'partition') {
      // 同一台机器的同一个盘符只画一次（遥测重复上报、别名归并都可能造出两条）。
      const key = storageMetaKey(row);
      if (seenPartitionKeys.has(key)) return false;
      seenPartitionKeys.add(key);
      return true;
    }
    if (row.kind !== 'volume') return true;
    const id = lower(row.volumeId);
    if (id && partitionVolumeIds.has(id)) return false;
    if (id && seenVolumeIds.has(id)) return false;
    const dk = lower(String(row.drive || row.deviceId || '').replace(/:$/, ''));
    if (dk) {
      const hostKey = lower(row.hostname);
      if (partitionDrives.has(`${hostKey}|${dk}`)) return false;
      if (row.disk?.serial && partitionDrives.has(`${hostKey}|${lower(row.disk.serial)}|${dk}`)) return false;
      if (row.local && localPartitionDrives.has(dk)) return false;
    }
    if (id) seenVolumeIds.add(id);
    return true;
  });

  const storages = [...dedupedStorageRows, ...netRows.map(netStorageRow)]
    .map((row) => {
      // 人工标签 / 笔记跟遥测无关，按稳定 key 挂到行上；没有就是空，不编默认标签。
      const key = storageMetaKey(row);
      const meta = metaMap[key] || {};
      // 网盘 / 卷还可能有另一本账上的标签（public_target 这类发布用标签就在那儿）：
      // 只读合并，不把 storage-meta 里的标签写回去，标题提示一下来源。
      // 分区行如果代表同一块卷空间（带 volumeId），也要查卷标签账：
      // 否则同盘符的卷被分区去重后，卷上的 public_target 就整条消失。
      const volumeKey = row.volumeId ? lower(bareVol(row.volumeId)) : '';
      const rawCommon = row.kind === 'net'
        ? sharedTags?.nets?.[row.dir]
        : volumeKey
          ? sharedTags?.volumes?.[volumeKey]
          : [];
      // 分片读取返回 Set；storage-meta 那条路是数组。两种都要能合。
      const common = rawCommon instanceof Set
        ? [...rawCommon]
        : Array.isArray(rawCommon)
          ? rawCommon
          : [];
      const tags = [...new Set([...(Array.isArray(meta.tags) ? meta.tags : []), ...(Array.isArray(common) ? common : [])])];
      return { ...row, metaKey: key, tags, note: meta.note || '', sharedTags: Array.isArray(common) ? common : [], sourceFiles: sourceFilesFor(row) };
    })
    .sort((a, b) => a.label.localeCompare(b.label, 'zh-CN') || a.tag.localeCompare(b.tag, 'zh-CN'));

  const stats = {
    hosts: hostRows.length,
    localHosts: hostRows.filter((host) => host.local).length,
    disks: diskRows.length,
    volumes: recorded.length,
    orphans: orphanIds.length,
    aliases: aliasRows.length,
    netdrives: netRows.length,
    // /ufs/ 快照这一维：份数 / 文件数 / 体积按卷汇总后再合计，覆盖到几个卷也一并数出来。
    ufs: ufsStats ? (() => {
      const covered = new Set();
      for (const row of storages) {
        if (!row.ufs) continue;
        covered.add(row.volumeId
          ? `id:${lower(bareVol(row.volumeId))}`
          : `drive:${driveKeyOf(row.drive) || driveKeyOf(row.deviceId)}`);
      }
      return {
        ...ufsStats.totals,
        volumes: covered.size,
        only: ufsOnly.length,
        unknown: ufsStats.unknown,
        errors: Array.isArray(ufsStats.errors) ? ufsStats.errors : [],
        at: Number(ufsStats.at) || 0,
      };
    })() : null,
    // 副本账：只算还在的副本（active / skipped），已删 / 失败的另给一个数，不混进体积。
    copies: copyStats ? {
      ...copyStats.totals,
      volumes: copyStats.byTargetVolume?.size || 0,
      nets: copyStats.byNet?.size || 0,
      only: copiesOnly.length,
      at: Number(copyStats.at) || 0,
    } : null,
  };

  // 钉住只影响顺序与徽标，不写任何数据；派生关系在这一步一次算清、贴到每一行上。
  const orphanRows = orphanIds.map(volumeRow);
  const pinIndex = attachPinMeta({ hosts: hostRows, disks: diskRows, storages, netdrives: netRows, orphans: orphanRows }, pins);

  return {
    doc,
    path: HOST_DISKS_PAGE_PATH,
    from,
    at,
    generatedAt: at || Date.now(),
    error: '',
    notes: [...notes],
    sources: sources || null,
    // 本机盘符 → 身份来源（marker:root / marker:codes / marker:archive / serial）。
    // 空对象表示这份 hostInfo 没带来源（老接口），页面上就不显示来源徽标。
    volumeSources: hostInfo?.volumeSources || {},
    stats,
    hosts: hostRows,
    disks: diskRows,
    orphans: orphanRows,
    netdrives: netRows,
    storages,
    aliasRows,
    partitionRows,
    ufsOnly,
    copiesOnly,
    ufsStats: ufsStats || null,
    copyStats: copyStats || null,
    pins: pinIndex.state,
  };
}

function card(label, value, hint, tone = '') {
  return `<div class="tier-card${tone ? ` ${tone}` : ''}">
    <div class="tier-card-label">${esc(label)}</div>
    <div class="tier-card-value">${value}</div>
    <div class="tier-card-hint">${esc(hint)}</div>
  </div>`;
}

function pctHtml(percent, band) {
  const text = percent === null || percent === undefined ? '容量未知' : `${percent}%`;
  return `<span class="hd-pct fp-${band}" title="还剩 ${text} 可用">${esc(percent === null || percent === undefined ? '?' : text)}</span>`;
}

function capacityText(row) {
  if (!row.sizeBytes) return '容量未知';
  // 容量有、剩余没测到（离线条目）：只报容量，不把 0 当成「一点没剩」。
  if (row.freeKnown === false) return `容量 ${formatBytes(row.sizeBytes)} · 剩余未知`;
  return `剩 ${formatBytes(row.freeBytes)} / ${formatBytes(row.sizeBytes)}`;
}

/**
 * 行首那颗「钉」：显式钉住是实心、随关联上浮是虚线（点了会提示先取消来源那条）。
 * 没有稳定身份的行（例如没有 volumeId 的卷）不给按钮，免得钉了个下次认不出来的东西。
 */
function pinButtonHtml(row, label = '') {
  const key = row?.pinKey || '';
  if (!key) return '';
  const explicit = row.pin?.explicit === true;
  const derived = row.pin?.derived === true;
  const pinned = explicit || derived;
  const title = explicit
    ? '取消「定在最顶上」'
    : derived
      ? `跟着「${row.pin?.because || '相关的盘'}」一起钉住；要取消，先取消来源那条`
      : '定在最顶上（只记在这台机器的浏览器里，不进数据组）';
  return `<button type="button" class="hd-pin${pinned ? ' on' : ''}${derived ? ' derived' : ''}" data-action="hd-pin-toggle" data-hd-pin-key="${esc(key)}" data-hd-pin-label="${esc(label)}" data-hd-pin-derived="${derived ? '1' : ''}" title="${esc(title)}" aria-pressed="${pinned ? 'true' : 'false'}">钉</button>`;
}

/** 每个块顶上那句话：钉了几项、其中几项是随关联上浮的。 */
function pinNoteHtml(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const pinned = list.filter((row) => row?.pin).length;
  if (!pinned) return '';
  const explicit = list.filter((row) => row?.pin?.explicit).length;
  const derived = pinned - explicit;
  return `<p class="tier-note hd-pin-note">钉住 ${pinned} 项${derived ? `，其中 ${derived} 项随所属主机 / 磁盘一起上浮` : ''}；钉住只记在这台机器上，不进数据组。</p>`;
}

/**
 * 点开一行看详情：数据来源、上报时间、以及记录里能拿到的全部字段。
 *
 * 字段不做筛选——原始那条记录有什么就摆什么（`telemetry` 这类嵌套拍平成「key=value」），
 * 这样「为什么这个卷显示 8%」能自己查，不用猜页面的计算口径。
 */
const FIELD_LABELS = {
  volumeId: '卷 ID',
  drive: '盘符',
  volumeName: '卷名',
  fileSystem: '文件系统',
  sizeGB: '容量（GB）',
  freeSpaceGB: '剩余（GB）',
  usagePercent: '已用（%）',
  hostname: '主机名',
  serial: '磁盘 SN',
  model: '型号',
  health: '健康',
  temperature: '温度',
  deviceId: '设备 ID',
  backend: '后端',
  label: '名称',
  seq: '序号',
  dir: '目录',
  url: '地址',
  username: '用户名',
  remotePath: '远端路径',
  keepassId: '密码记录 ID',
  sourceHost: '来源主机',
  fileCount: '文件数',
  totalSize: '记录总量',
  total: '总容量（手填）',
  free: '剩余（手填）',
  upQuota: '上传配额/月',
  downQuota: '下载配额/月',
  upRemaining: '上传剩余',
  downRemaining: '下载剩余',
  quotaResetDay: '配额重算日',
  visible: '显示',
  hasInfo: '有 info.json',
  updatedAt: '更新时间',
  telemetry: '遥测',
  extra: '附加信息',
  generatedAt: '生成时间',
  online: '在线',
  local: '本机',
  unassigned: '未归属',
};

function fieldLabel(key) {
  return FIELD_LABELS[key] || String(key);
}

function formatFieldValue(value) {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (Array.isArray(value)) {
    return value.map((item) => (item && typeof item === 'object' ? JSON.stringify(item) : String(item))).join('、');
  }
  if (typeof value === 'object') {
    return Object.entries(value)
      .map(([key, inner]) => `${key}=${formatFieldValue(inner)}`)
      .filter((bit) => bit.includes('=') && bit.split('=')[1])
      .join(' · ');
  }
  return String(value);
}

/** 时间可能来自 ISO 文本、毫秒数或已经是人话；认不出来的就原样写，不编一个日期。 */
export function timeText(value) {
  if (value === null || value === undefined || value === '') return '';
  const stamp = typeof value === 'number' ? value : Date.parse(String(value));
  if (!Number.isFinite(stamp)) return String(value);
  const date = new Date(stamp);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', { hour12: false });
}

function rawFieldRows(raw) {
  const rows = [];
  for (const [key, value] of Object.entries(raw || {})) {
    if (value === null || value === undefined || value === '') continue;
    if (Array.isArray(value) && !value.length) continue;
    // 时间字段统一变人话：记录里存的是 ISO 文本，原样摆出来没人愿意算时区。
    const text = /^(updatedAt|generatedAt|createdAt|at)$/i.test(key) && typeof value === 'string'
      ? timeText(value)
      : formatFieldValue(value);
    if (text) rows.push([fieldLabel(key), text]);
  }
  return rows;
}

/** 主机卡片里的行没带 sourceFiles：用主机名 / UUID 去对读到的 ufs-nodes 文件，对上就指名。 */
function filesForHost(view, host, row) {
  const files = Array.isArray(view?.sources?.files) ? view.sources.files : [];
  if (!files.length) return [];
  const keys = [host?.hostname, host?.name, host?.uuid, row?.hostname, row?.hostRaw?.hostname, row?.hostRaw?.deviceUuid]
    .map(lower).filter(Boolean);
  return files
    .filter((file) => file.kind === 'detail' || file.kind === 'disk')
    .filter((file) => keys.includes(lower(file.hostname)) || keys.includes(lower(file.identity)))
    .map((file) => `ufs-nodes/${file.name}`);
}

function detailHtml(view, row, extraFields = [], host = null) {
  const known = Array.isArray(row.sourceFiles) && row.sourceFiles.length
    ? row.sourceFiles.filter(Boolean)
    : filesForHost(view, host, row);
  const source = known.length
    ? known.join(' + ')
    : row.kind === 'net'
      ? `${NET_DRIVE_REGISTRY_PATH}（网盘信息登记）`
      : view.from === 'telemetry'
        ? 'ufs-nodes/*.json（设备上报遥测）+ struct/*.json（清单卷）'
        : `${view.path}（host-disks 文档）`;
  // 上报时间：网盘看登记自己的 updatedAt；卷 / 分区看整份文档的 generatedAt。
  // 实时归并的文档 generatedAt 就是「读到的时间」，不能当上报时间用，所以遥测模式下只认记录自己写的字段。
  const reportAt = row.kind === 'net'
    ? (row.updatedAt || row.raw?.updatedAt || '')
    : view.from === 'telemetry'
      ? (row.raw?.updatedAt || row.raw?.reportedAt || '')
      : (view.doc?.generatedAt || row.raw?.updatedAt || '');
  const metaBits = [
    ['数据来源', source],
    ['上报 / 更新', reportAt ? timeText(reportAt) : '记录里没写'],
    ['读到时间', view.at ? timeText(view.at) : ''],
  ].filter(([, value]) => value);
  const rows = [...extraFields, ...rawFieldRows(row.raw)];
  return `<div class="hd-detail" hidden>
      <div class="hd-detail-meta">${metaBits.map(([key, value]) => `<span><i>${esc(key)}</i>${esc(value)}</span>`).join('')}</div>
      ${rows.length
        ? `<dl class="hd-detail-fields">${rows.map(([key, value]) => `<dt>${esc(key)}</dt><dd>${esc(value)}</dd>`).join('')}</dl>`
        : '<p class="tier-note">记录里除了上面这些，没有别的字段。</p>'}
    </div>`;
}

/** 分区 / 卷：把「这块空间挂在哪台机器的哪块盘上」也写进详情，不然只剩一串 ID。 */
function diskExtraFields(row, host = null, disk = null) {
  const bits = [];
  // host 卡片里的行没带 hostRaw（那里主机是外层传进来的），两种来源都认。
  const hostRaw = row.hostRaw || host;
  const diskRaw = row.disk || disk;
  if (hostRaw?.hostname) bits.push(['所属主机', hostRaw.hostname]);
  if (hostRaw?.deviceUuid) bits.push(['主机 UUID', hostRaw.deviceUuid]);
  if (diskRaw?.serial) bits.push(['所在磁盘 SN', diskRaw.serial]);
  if (diskRaw?.model) bits.push(['磁盘型号', diskRaw.model]);
  if (diskRaw?.health) bits.push(['磁盘健康', `SMART ${diskRaw.health}`]);
  if (diskRaw?.temperature) bits.push(['磁盘温度', `${diskRaw.temperature}°C`]);
  if (row.kind === 'partition') bits.push(['类型', '逻辑分区']);
  // 卷 ID 是这块空间的身份证（UFS / 副本账 / 卷标记都按它认）：分区与卷两种行都要写出来。
  if (row.kind === 'partition') {
    bits.push(['卷 ID', row.volumeId || (row.driveKey ? '清单没扫到（struct 里没有同盘符的卷记录）' : '记录里没写')]);
  }
  if (row.kind === 'volume') bits.push(['卷 ID', row.volumeId || '记录里没写']);
  if (row.kind === 'volume') bits.push(['类型', row.volumeId ? '卷' : '未命名卷']);
  // 这条空间为什么算在这块盘上：遥测分区映射 / 记录归并 / 人工归盘 / 手建盘。
  if (row.attachReason) bits.push(['归盘依据', row.attachReason]);
  // /ufs/ 快照：按卷 ID 或本机盘符对上的那一份，页面上和清单（struct）统计分开写，别混成一份账。
  const ufs = row.ufs;
  if (ufs?.bundles) {
    bits.push(['UFS 快照', `${ufs.bundles} 份 · ${Number(ufs.files) || 0} 文件 · ${formatBytes(Number(ufs.sizeBytes) || 0)}`]);
    if (Number(ufs.dirs)) bits.push(['UFS 目录数', String(ufs.dirs)]);
    if (ufs.latestAt) bits.push(['UFS 最近加入', timeText(ufs.latestAt)]);
    if (ufs.partial) bits.push(['UFS 读不全', '有：这份快照里有一部分目录 / 文件没读到']);
    if (Array.isArray(ufs.origins) && ufs.origins.length) bits.push(['UFS 记录时的路径', ufs.origins.slice(0, 3).join(' ｜ ')]);
    if (row.ufsOnly) bits.push(['这条卷的来历', '只在 /ufs/ 快照里记过：struct 清单与主机遥测都没有它（容量未知）']);
    if (row.copiesOnly) bits.push(['这条卷的来历', '只在 /copies/ 副本账里记过：有副本写到这块盘，但 struct 清单与主机遥测都没有它（容量未知）']);
  }
  // 副本账：目标一侧（副本存在这里）与源一侧（这里的文件复制出去）分开写，别混成一个数。
  const copies = row.copies;
  if (row.kind !== 'net' && copies?.stored?.copies) {
    const stored = copies.stored;
    bits.push(['存在本卷的副本', `${stored.copies} 份 · ${formatBytes(Number(stored.sizeBytes) || 0)}${stored.latestAt ? ` · 最近 ${timeText(stored.latestAt)}` : ''}`]);
  }
  if (row.kind !== 'net' && copies?.sent?.copies) {
    const sent = copies.sent;
    bits.push(['本卷文件复制出去', `${sent.copies} 份 · ${formatBytes(Number(sent.sizeBytes) || 0)}（含网盘目标）`]);
  }
  if (row.kind === 'net' && copies?.stored?.copies) {
    const stored = copies.stored;
    bits.push(['存进这个网盘的副本', `${stored.copies} 份 · ${formatBytes(Number(stored.sizeBytes) || 0)}${stored.latestAt ? ` · 最近 ${timeText(stored.latestAt)}` : ''}`]);
  }
  return bits;
}

/** 卷 ID 在行里露一段：太长（openlist-… 之类）就截断，完整值放 title 与详情。 */
function volumeIdChip(id, label = '') {
  const text = String(id || '').trim();
  if (!text) return '';
  // label 已经是「卷 <ID 前 10 位>」的（没有盘符、只有 ID 的卷）不重复贴。
  if (label && label.includes(text.slice(0, 10))) return '';
  const shown = text.length > 26 ? `${text.slice(0, 24)}…` : text;
  return `<code class="hd-row-volid" title="卷 ID ${esc(text)}">${esc(shown)}</code>`;
}

/** 一行存储：左边名字（+盘符），中间容量与来历，右边百分比徽标；点整行展开详情。 */
function storageRow(row, { tag = '', view = null, host = null, disk = null, extraFields = null } = {}) {
  const bits = [capacityText(row)];
  if (row.hostname) bits.push(row.hostname);
  if (row.volumeName && row.volumeName !== row.label) bits.push(row.volumeName);
  if (tag) bits.push(tag);
  if (row.ufsOnly) bits.push('仅 UFS 记录');
  if (row.copiesOnly) bits.push('仅副本记录');
  const ufsText = ufsSummaryText(row.ufs);
  if (ufsText) bits.push(ufsText);
  const copiesText = copySummaryText(row.copies);
  if (copiesText) bits.push(copiesText);
  const drive = row.drive ? `<span class="hd-row-drive">${esc(row.drive)}</span>` : '';
  const local = row.local ? '<span class="hd-row-local">本机</span>' : '';
  return `<div class="hd-store-wrap hd-row-wrap" data-hd-store>
      <div class="hd-row hd-band-${row.band}" data-volume="${esc(row.volumeId)}">
        <div class="hd-row-name">${pinButtonHtml(row, row.label)}<b>${esc(row.label)}</b>${drive}${volumeIdChip(row.volumeId, row.label)}${local}</div>
        <div class="hd-row-meta">${esc(bits.join(' · '))}</div>
        ${pctHtml(row.percent, row.band)}
      </div>
      ${view ? detailHtml(view, row, extraFields || diskExtraFields(row, host, disk), host) : ''}
    </div>`;
}

function partitionRow(part, view = null, host = null, disk = null) {
  const bits = [];
  if (part.fileSystem) bits.push(part.fileSystem);
  bits.push(capacityText(part));
  if (part.alias) bits.push(`「${part.alias}」`);
  return `<div class="hd-store-wrap hd-row-wrap" data-hd-store>
      <div class="hd-row hd-band-${part.band} hd-row-part">
        <div class="hd-row-name">${pinButtonHtml(part, part.name)}${esc(part.name)}${volumeIdChip(part.volumeId)}</div>
        <div class="hd-row-meta">${esc(bits.join(' · '))}</div>
        ${pctHtml(part.percent, part.band)}
      </div>
      ${view ? detailHtml(view, part, diskExtraFields(part, host, disk), host) : ''}
    </div>`;
}

function statsSpec(view) {
  const stats = view.stats;
  const missing = !view.doc;
  const fromText = view.from === 'cache'
    ? '本机缓存'
    : view.from === 'group'
      ? '数据组'
      : view.from === 'telemetry' ? '设备上报（实时归并）' : (view.from || '没有读到');
  const srcHint = view.at ? `${fromText} · 读到 ${when(view.at)}` : fromText;
  return {
    title: '概览',
    hint: '',
    body: `<div class="tier-cards">
        ${card('主机', `${stats.hosts}`, missing ? '记录没读到' : (stats.localHosts ? `其中本机 ${stats.localHosts} 台` : '没有标出本机主机'))}
        ${card('磁盘', `${stats.disks}`, missing ? '记录没读到' : '按 SN 归组，同一块盘的多分区算一块')}
        ${card('卷', `${stats.volumes}`, missing ? '记录没读到，不是 0 个卷' : (stats.orphans ? `其中 ${stats.orphans} 个未归属任何主机` : '都已经归到了主机上'), stats.orphans ? 'warn' : '')}
        ${card('别名', `${stats.aliases}`, missing ? '记录没读到' : (view.partitionRows.length ? `另有 ${view.partitionRows.length} 条分区别名` : '卷别名会显示在层位设置里'))}
        ${card('网盘', `${stats.netdrives}`, stats.netdrives ? '登记在网盘信息里（容量是手填的）' : '还没登记过网盘')}
        ${card('UFS 快照', stats.ufs ? `${stats.ufs.bundles}` : '—',
    stats.ufs
      ? `覆盖 ${stats.ufs.volumes} 个卷 · ${Number(stats.ufs.files) || 0} 文件 · ${formatBytes(Number(stats.ufs.sizeBytes) || 0)}${stats.ufs.only ? ` · ${stats.ufs.only} 个卷仅 UFS 有记录` : ''}`
      : '没读到 /ufs/ 的 bundle（只有连上数据组后才统计）',
    stats.ufs?.partial ? 'warn' : '')}
        ${card('副本落盘', stats.copies ? `${stats.copies.copies}` : '—',
    stats.copies
      ? `${formatBytes(Number(stats.copies.sizeBytes) || 0)} · 存在 ${stats.copies.volumes} 个卷 / ${stats.copies.nets} 个网盘上${stats.copies.only ? ` · ${stats.copies.only} 个卷只有副本记录` : ''}${stats.copies.deadCopies ? ` · 另有 ${stats.copies.deadCopies} 份已删 / 失败` : ''}`
      : '没读到 /copies/ 的副本账（只有连上数据组后才统计）',
    stats.copies?.deadCopies ? 'warn' : '')}
      </div>
      ${view.from === 'telemetry' ? `<p class="tier-note">这份数据是打开这一页时现读的：主机与盘来自 RemoteStorage 账户根下
        <code>ufs-nodes/</code> 的设备上报（<code>*.json</code>），卷清单来自数据组 <code>struct/*.json</code>，
        现场归并；只用于显示，没有写回数据组。</p>` : ''}
      <p class="tier-note">这份数据来自 ${esc(srcHint)}。本机当前挂着的盘在打开面板时自动登记，
      换机器 / 拔掉的盘仍然留在记录里——层位设置能选的存储就是这份清单。</p>
      <p class="tier-note">网盘不在 host-disks 记录里：它们是「网盘信息登记」的另一本账（<code>${esc(NET_DRIVE_REGISTRY_PATH)}</code>），
      容量填多少就显示多少，不是实时测出来的。</p>
      ${stats.ufs
    ? `<p class="tier-note">「UFS 快照」只读 <code>/ufs/&lt;年&gt;/*.jsonl</code> 的 bundle 头（来源卷 + 采集时写好的文件数 / 体积），
        不读节点、也不代表盘上现在的状态${stats.ufs.at ? `（读于 ${when(stats.ufs.at)}）` : ''}。
        ${stats.ufs.unknown?.bundles ? `${stats.ufs.unknown.bundles} 份 bundle 的来源既不是卷 ID 也不是本机盘符，没算进任何卷。` : ''}
        ${stats.ufs.errors.length ? `有 ${stats.ufs.errors.length} 处没读全：${esc(stats.ufs.errors.slice(0, 3).join('；'))}` : ''}</p>`
    : '<p class="tier-note">没有读到 <code>/ufs/</code> 的 bundle（数据组没连上或这一页还没读过），所以「UFS 快照」这一维是空的。</p>'}
      ${stats.copies
    ? `<p class="tier-note">「副本落盘」读的是 <code>/copies/&lt;目标&gt;/&lt;年&gt;/copies-*.json</code>：
        <b>存在</b>按记录的 <code>targetId</code> 归到卷（<code>vol:</code>）或网盘，<b>出去</b>按 <code>fileKey</code> 归到源卷。
        只算 active / skipped；deleted / failed 单独计数、不计体积${stats.copies.at ? `（读于 ${when(stats.copies.at)}）` : ''}。
        ${stats.copies.errors?.length ? `有 ${stats.copies.errors.length} 处没读全：${esc(stats.copies.errors.slice(0, 3).join('；'))}` : ''}</p>`
    : '<p class="tier-note">没有读到 <code>/copies/</code> 的副本账（数据组没连上或这一页还没读过），所以「副本落盘」是空的，不是 0 份。</p>'}
    `,
  };
}

function hostHtml(host, view) {
  const head = `<div class="hd-host-head">
      ${pinButtonHtml(host, `主机 ${host.hostname}`)}
      <b>${esc(host.hostname)}</b>
      ${host.local ? '<span class="hd-tag local">本机</span>' : ''}
      ${host.online ? '' : '<span class="hd-tag off">离线</span>'}
      <span class="hd-host-sub">${esc(host.uuid ? `UUID ${host.uuid}` : '没有 UUID')}</span>
      <span class="hd-host-sub">${host.disks.length} 盘 · ${host.storageCount} 个存储</span>
      ${host.ufs ? `<span class="hd-host-sub">${esc(ufsSummaryText(host.ufs))}</span>` : ''}
      ${host.copies ? `<span class="hd-host-sub">${esc(copyAggText(host.copies))}</span>` : ''}
    </div>`;
  // 钉住只改谁排前面：盘、盘内的卷 / 分区各自稳定分段，其余顺序不动。
  const disks = sortPinnedRows(host.disks).map((disk) => {
    const bits = [];
    if (disk.model) bits.push(disk.model);
    if (disk.health) bits.push(`SMART ${disk.health}`);
    if (disk.temperature) bits.push(disk.temperature);
    if (disk.deviceId) bits.push(disk.deviceId);
    const counts = [disk.partitions.length ? `${disk.partitions.length} 分区` : '', disk.volumes.length ? `${disk.volumes.length} 卷` : '', ufsSummaryText(disk.ufs), copyAggText(disk.copies)]
      .filter(Boolean)
      .join(' · ');
    return `<div class="hd-disk">
        <div class="hd-disk-head">${pinButtonHtml(disk, `磁盘 ${disk.serial || disk.diskId || disk.deviceId || disk.model || '未命名'}`)}<code class="hd-sn">${esc(disk.serial || '没有 SN')}</code>
          <span class="hd-disk-sub">${esc(bits.join(' · '))}</span>
          <span class="hd-disk-sub">${esc(counts)}</span>
        </div>
        ${sortPinnedRows(disk.partitions).map((part) => partitionRow(part, view, host, disk)).join('')}
        ${sortPinnedRows(disk.volumes).map((row) => storageRow(row, { view, host, disk })).join('')}
        ${disk.partitions.length || disk.volumes.length ? '' : '<div class="hd-row-empty">这块盘在记录里还没有分区或卷</div>'}
      </div>`;
  }).join('');
  const unassigned = host.unassigned.length
    ? `<div class="hd-unassigned"><div class="hd-unassigned-title">没归到具体磁盘的卷</div>
        ${sortPinnedRows(host.unassigned).map((row) => storageRow(row, { tag: '未归属', view, host })).join('')}</div>`
    : '';
  return `<div class="hd-host" data-host="${esc(host.hostId)}">${head}${disks}${unassigned}</div>`;
}

function hostsSpec(view) {
  if (!view.doc) {
    return {
      title: '没有读到主机磁盘记录',
      hint: '',
      body: `<p class="tier-note">${esc(view.error)}</p>
        <p class="tier-note">先在「识别与映射 → 本机遥测」里读一次并写回数据同步组，再回到这里。
        另外：这一页要连上数据组才能读到别的主机，没连上时读的是本机缓存。
        网盘登记是另一本账，下面的网盘清单不受这份记录影响。</p>
        <p class="tier-note"><button type="button" class="tv-mini" data-action="hd-page-tab" data-tab="identity">识别与映射</button>
        <button type="button" class="tv-mini" data-action="hd-page-refresh">重新读取</button></p>`,
    };
  }
  if (!view.hosts.length) {
    return {
      title: '主机',
      hint: '',
      body: `<p class="tier-note">记录里还没有主机。去「识别与映射」跑一次「重新读取」并写回，
        或者在本机插入一块盘后回到这里刷新。</p>`,
    };
  }
  const orphanRows = sortPinnedRows(view.orphans);
  const orphans = view.orphans.length
    ? `<div class="hd-sub-block">
        <div class="tier-block-title">未归属的卷 <span class="tier-hint-inline">${view.orphans.length} 个——记录里的卷没有落到任何主机的磁盘上</span></div>
        <div class="hd-orphans">${orphanRows.map((row) => storageRow(row, { tag: '未归属', view })).join('')}</div>
      </div>`
    : '';
  const hosts = sortPinnedRows(view.hosts);
  return {
    title: '主机',
    hint: `${view.hosts.length} 台主机 · ${view.stats.disks} 块盘`,
    body: `${pinNoteHtml([...hosts, ...orphanRows])}<div class="hd-hosts">${hosts.map((host) => hostHtml(host, view)).join('')}</div>${orphans}`,
  };
}

function netDriveHtml(row, view) {
  const headBits = [row.backend || '未知后端', row.seq ? `#${row.seq}` : ''].filter(Boolean).join(' · ');
  const capBits = row.totalText || row.freeText
    ? `总 ${row.totalText || '未填'} · 剩 ${row.freeText || '未填'}`
    : '没填容量';
  const quota = quotaTextOf(row);
  const extras = [];
  if (row.drive) extras.push(`记录时盘符 ${row.drive}`);
  if (row.hostname) extras.push(row.hostname);
  if (row.volumeId) extras.push(`卷 ${row.volumeId}`);
  if (row.copies?.stored?.copies) extras.push(`存副本 ${row.copies.stored.copies} 份 · ${formatBytes(Number(row.copies.stored.sizeBytes) || 0)}`);
  if (row.hasInfo === false) extras.push('info.json 缺失或损坏');
  return `<div class="hd-store-wrap hd-net-wrap" data-hd-store>
      <div class="hd-net hd-band-${row.band}" data-dir="${esc(row.dir)}">
        <div class="hd-net-head">
          ${pinButtonHtml(row, `网盘 ${row.name}`)}
          <b title="${esc(row.name)}">${esc(row.name)}</b>
          <span class="hd-tag net">网盘</span>
          <span class="hd-net-type">${esc(headBits)}</span>
          <button type="button" class="tv-mini hd-net-edit" data-action="net-drive-edit" data-dir="${esc(row.dir)}" title="改这个网盘的登记信息（后端、账号、容量）">编辑</button>
        </div>
        <div class="hd-net-body">
          <span class="hd-net-cap">${esc(capBits)}</span>
          ${pctHtml(row.percent, row.band)}
        </div>
        ${quota ? `<div class="hd-net-quota">${esc(quota)}</div>` : ''}
        <div class="hd-net-meta">${[esc(row.dir), esc(extras.join(' · '))].filter(Boolean).join(' ｜ ')}</div>
      </div>
      ${view ? detailHtml(view, netStorageRow(row)) : ''}
    </div>`;
}

function netdrivesSpec(view) {
  const rows = Array.isArray(view.netdrives) ? view.netdrives : [];
  if (!rows.length) {
    return {
      title: '网盘',
      hint: '',
      body: `<p class="tier-note">还没有登记网盘。网盘没有盘符，是另一本账（<code>${esc(NET_DRIVE_REGISTRY_PATH)}</code>）：
        先点顶部「网盘信息」登记后端、账号与容量，写回数据组之后这里就会列出来。</p>`,
    };
  }
  const quotaCount = rows.filter((row) => quotaTextOf(row)).length;
  const hint = `${rows.length} 个网盘 · 容量填多少显示多少，不是实时测的${quotaCount ? ` · ${quotaCount} 个填了上传/下载配额` : ''}`;
  const ordered = sortPinnedRows(rows);
  return {
    title: '网盘',
    hint,
    body: `${pinNoteHtml(ordered)}<div class="hd-nets">${ordered.map((row) => netDriveHtml(row, view)).join('')}</div>
      <p class="tier-note">这里列的是「此电脑」里看得见的登记；在网盘信息里标了隐藏的仍然留在登记清单里，只是不摆在这儿。</p>`,
  };
}

/**
 * 所有存储的清单：卷、分区、网盘摆在一起。
 *
 * 「网盘跟卷实际上是对等的」——都是能存东西的地方，所以这张表不分两截，
 * 只是用「卷 / 分区 / 网盘」标出来源；网盘那几行把上传、下载配额也写进去。
 */
/**
 * 人工标签：摆在标题行（SN / 盘号边上），和「磁盘」「本机」「离线」同一排。
 *
 * 标签是「一眼认出这块盘」的一部分（例如「素材盘」「冷备-老家」），不属于正文，
 * 落在卡片下面会白占一行，而且每张盘都有一行只有个「＋标签」按钮的空白。
 * 点标签本身也进编辑，省掉再去找那个小按钮。
 */
function storageMetaChips(row) {
  const shared = Array.isArray(row.sharedTags) ? row.sharedTags : [];
  const key = esc(row.metaKey || '');
  const label = esc(row.label || '');
  const chips = (row.tags || []).map((tag) => `<button type="button" class="hd-store-tag${tag === PUBLIC_TARGET_TAG ? ' public' : ''}" data-action="hd-meta-edit" data-hd-meta-key="${key}" data-hd-meta-label="${label}" title="${shared.includes(tag) ? '来自网盘 / 卷标签（在网盘信息或此电脑页改）；点这里改这条存储自己的标签 / 笔记' : '点这里改这条存储的标签 / 笔记'}">${esc(tag)}</button>`).join('');
  return `<span class="hd-store-tags hd-store-tags-inline" data-hd-meta-chips>${chips}<button type="button" class="hd-meta-btn" data-action="hd-meta-edit" data-hd-meta-key="${key}" data-hd-meta-label="${label}" title="给这条存储加标签或写一句笔记">＋标签${chips ? '' : ' / 笔记'}</button></span>`;
}

/**
 * 卡片下面那块：笔记（有内容才占行）+ 就地编辑框（点上面的标签 / ＋展开，默认隐藏）。
 *
 * 笔记不搬进标题行：那是一句话（最多 200 字），塞进标题会和型号、主机、容量、UFS 抢位置。
 * 没有笔记、也没在编辑时，整块由 CSS `:has` 收成 0 高——不再让每张卡都留一行空白。
 */
function storageMetaHtml(row) {
  const note = row.note ? `<div class="hd-store-note">${esc(row.note)}</div>` : '';
  const key = esc(row.metaKey || '');
  const label = esc(row.label || '');
  return `<div class="hd-store-meta-extra">
      ${note}
      <div class="hd-store-edit" hidden>
        <label>标签<input type="text" data-hd-meta-tags value="${esc((row.tags || []).join(', '))}" placeholder="空格或逗号分隔，最多 8 个"></label>
        <label>笔记<input type="text" data-hd-meta-note value="${esc(row.note || '')}" placeholder="一句话说明，最多 200 字"></label>
        <button type="button" class="tv-mini" data-action="hd-meta-save" data-hd-meta-key="${key}" data-hd-meta-label="${label}">保存</button>
        <button type="button" class="tv-mini" data-action="hd-meta-cancel">取消</button>
      </div>
    </div>`;
}

/** 一块盘的身份字段：详情面板里「为什么是这块盘」的全部依据。 */
function diskExtra(row) {
  return [
    ['盘标识（SN）', row.serial || '记录里没写'],
    ['盘号', row.diskNumber === null || row.diskNumber === undefined ? '记录里没写' : `盘#${row.diskNumber}`],
    ['盘 ID', row.diskId || '记录里没写'],
    ['设备 ID', row.deviceId || '记录里没写'],
    ['所属主机', row.hostname || '记录里没写'],
    ['容量（分区合计）', row.sizeBytes ? formatBytes(row.sizeBytes) : '记录里没写'],
    ['剩余（分区合计）', row.sizeBytes ? formatBytes(row.freeBytes) : '记录里没写'],
    ['分区数', String(row.partitionsCount)],
    ['已登记卷数', String(row.volumesCount)],
    ...(row.volumeIds?.length
      ? [['这块盘上的卷', row.volumeIds.map((item) => `${item.drive || '（无盘符）'} → ${item.volumeId || '卷 ID 未知'}`).join(' ｜ ')]]
      : []),
    ['盘容量（SMART 报）', row.capacity || '记录里没写'],
    ['接口', row.interfaceType || '记录里没写'],
    ['介质', row.mediaType || '记录里没写'],
    ['健康', row.health || '记录里没写'],
    ['温度', row.temperature || '记录里没写'],
    ['这块盘的来历', row.manual ? `人工指定（${VOLUME_DISK_MAP_PATH}）` : '遥测 / 清单记录'],
    ...(row.ufs ? [['UFS 快照', `${row.ufs.bundles} 份 · ${Number(row.ufs.files) || 0} 文件 · ${formatBytes(Number(row.ufs.sizeBytes) || 0)}`]] : []),
  ];
}

/** 一块盘的标题行：盘号（有就写）+ SN + 手建 / 本机 / 离线这些身份标签。 */
function diskHeadTags(card) {
  const bits = [];
  if (card.manual) bits.push('<span class="hd-tag">手建</span>');
  else bits.push('<span class="hd-tag">磁盘</span>');
  if (card.local) bits.push('<span class="hd-row-local">本机</span>');
  if (card.offline) {
    bits.push('<span class="hd-tag off" title="这块盘这次采集没出现（拔了 / 盘转不起来）：记录保留，容量是最后一次读到的值，不计入合计">离线</span>');
  } else if (card.offlineCount) {
    bits.push(`<span class="hd-tag off" title="盘上有 ${card.offlineCount} 个卷这次没出现，那几段的容量不计入合计">离线卷 ${card.offlineCount}</span>`);
  }
  return bits.join('');
}

/**
 * 「磁盘」页的一张盘卡（盘带视图）：盘头 + 盘带 + 卷表。
 *
 * 盘带只画真的记到的卷：每段宽度按容量占比，占不满整条带子就留白——
 * 记录里没有那一截的信息，就不编一个「未分配」段出来。
 */
function diskBandCardHtml(view, card, { openCopies = '' } = {}) {
  const headMeta = [
    card.model,
    card.hostname,
    card.sizeBytes ? `剩 ${formatBytes(card.freeBytes)} / ${formatBytes(card.sizeBytes)}` : '',
    card.interfaceType,
    card.health ? `SMART ${card.health}` : '',
    card.temperature ? `${card.temperature}` : '',
    ufsSummaryText(card.ufs),
    copyAggText(card.copies),
  ].filter(Boolean).join(' · ');
  const segments = card.segments.length
    ? card.segments.map((seg) => {
      const used = seg.percent === null || !seg.sizeBytes ? null : Math.max(0, Math.min(100, 100 - seg.percent));
      // 容量读不到时不拿「剩 100%」冒充：那只是记录里没写容量，不是这块空间空着。
      const pctText = !seg.sizeBytes ? '容量未知' : (seg.percent === null ? '占比未知' : `剩 ${seg.percent}%`);
      const whyUnknown = seg.sizeBytes ? '' : VOLUME_SIZE_UNKNOWN_WHY;
      return `<button type="button" class="hdb-seg hdb-seg-${esc(seg.tone)}" style="flex:${Math.max(seg.share, 0.06).toFixed(4)} 1 0"
          data-action="hdb-open-volume" data-volume-id="${esc(seg.volumeId)}" data-hdb-label="${esc(seg.label)}"
          ${seg.volumeId ? '' : 'disabled'}
          title="${esc([seg.drive, seg.label, seg.volumeId ? `卷 ID ${seg.volumeId}` : '没有卷 ID（清单没扫到，打不开卷页）', seg.attachShort ? `归盘依据 ${seg.attachShort}` : '', pctText, whyUnknown, seg.offline ? '离线' : ''].filter(Boolean).join(' · '))}">
          <span class="hdb-seg-top"><b>${esc(seg.drive || seg.label)}</b><span class="hdb-seg-pct">${esc(pctText)}</span></span>
          <span class="hdb-seg-size">${seg.sizeBytes ? formatBytes(seg.sizeBytes) : '容量未知'}</span>
          <span class="hdb-seg-id">${esc(seg.volumeId || seg.label)}</span>
          <span class="hdb-seg-bar">${used === null ? '' : `<i style="width:${used}%"></i>`}</span>
        </button>`;
    }).join('')
    : '<span class="hdb-empty-band">这块盘上没有卷 / 分区记录</span>';
  const rows = card.segments.map((seg) => {
    const drive = seg.drive ? `<b class="hdb-vol">${esc(seg.drive)}</b>` : '<span class="hdb-vol">（无盘符）</span>';
    // 卷 ID 空不是「没有归属」：这块空间是主机上报里那块盘的分区，只是 struct 清单没有同盘符的卷。
    const idCell = seg.volumeId
      ? `<button type="button" class="hdb-volid" data-action="hdb-open-volume" data-volume-id="${esc(seg.volumeId)}" data-hdb-label="${esc(seg.label)}" title="打开卷页">${esc(seg.volumeId)}</button>`
      : `<span class="hdb-volid-plain" title="${esc(seg.attachReason || '清单里没有同盘符的卷记录')}">清单没扫到</span>`;
    const attachCell = seg.attachShort
      ? `<span class="hdb-attach hdb-attach-${esc(seg.kind)}" title="${esc(seg.attachReason || seg.attachShort)}">${esc(seg.attachShort)}</span>`
      : '<span class="hdb-volid-plain">—</span>';
    return `<tr${seg.offline ? ' class="hdb-row-off"' : ''}>
        <td><span class="hdb-vol-cell">${drive}${seg.offline ? '<span class="hd-tag off">离线</span>' : ''}</span></td>
        <td>${seg.alias ? esc(seg.alias) : '<span class="hdb-volid-plain">—</span>'}</td>
        <td>${idCell}</td>
        <td>${attachCell}</td>
        <td title="${esc(seg.sizeBytes ? '' : VOLUME_SIZE_UNKNOWN_WHY)}">${seg.sizeBytes ? formatBytes(seg.sizeBytes) : '容量未知'}</td>
        <td>${seg.offline ? '离线' : (seg.sizeBytes ? formatBytes(seg.freeBytes) : '—')}</td>
        <td title="${esc(seg.ufs ? ufsSummaryText(seg.ufs) : '')}">${seg.ufs ? esc(ufsSummaryText(seg.ufs)) : '—'}</td>
        <td>${copiesCellHtml(seg.copies, { drive: seg.drive, offline: seg.offline, volumeId: seg.volumeId, open: Boolean(seg.volumeId) && String(seg.volumeId) === String(openCopies) })}</td>
      </tr>`;
  }).join('');
  // 展开的副本明细画在表外面：表格列太窄，塞在 <td> 里会被裁掉。
  const openSeg = openCopies ? card.segments.find((seg) => String(seg.volumeId || '') === String(openCopies)) : null;
  const copiesPanel = openSeg?.copies
    ? copyPanelHtml(openSeg.copies, { drive: openSeg.drive, offline: openSeg.offline, volumeId: openSeg.volumeId, label: openSeg.drive || openSeg.label })
    : '';
  return `<div class="hd-store-wrap hdb-wrap" data-hd-store data-hdb-disk="${esc(card.serial || card.label || '')}">
      <section class="hdb-card hd-band-${card.band}">
        <div class="hdb-head">
          <span class="hdb-num">${esc(card.title)}</span>
          <b class="hdb-sn">${esc(card.serial || card.label || '未命名磁盘')}</b>
          ${diskHeadTags(card)}
          ${storageMetaChips(card)}
          <span class="hdb-meta">${esc(headMeta)}</span>
          ${pctHtml(card.percent, card.band)}
          ${pinButtonHtml(card, `磁盘 ${card.serial || card.label || '未命名'}`)}
        </div>
        <div class="hdb-band">${segments}</div>
        ${card.segments.length ? `<table class="hdb-table">
          <thead><tr><th>卷</th><th>别名</th><th>卷 ID</th><th>归盘依据</th><th>容量</th><th>剩余</th><th>UFS 快照</th><th>副本</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>` : ''}
        ${copiesPanel}
        ${storageMetaHtml(card)}
      </section>
      ${detailHtml(view, card, diskExtra(card), card.hostRaw)}
    </div>`;
}

/** 一块盘一行（列表视图）：和原来概览页里的磁盘块同一套写法，只是换成独立页。 */
function diskListCardHtml(view, row) {
  const bit = [row.model, row.hostname, capacityText(row), `${row.partitionsCount} 分区`, row.volumesCount ? `${row.volumesCount} 卷` : '', row.temperature ? `${row.temperature}` : '', row.health ? `SMART ${row.health}` : '', ufsSummaryText(row.ufs), copyAggText(row.copies)]
    .filter(Boolean).join(' · ');
  const title = row.diskNumber === null || row.diskNumber === undefined ? '盘' : `盘#${row.diskNumber}`;
  return `<div class="hd-store-wrap" data-hd-store>
      <div class="hd-disk-card hd-band-${row.band}">
        <div class="hd-disk-title">${pinButtonHtml(row, `磁盘 ${row.serial || row.label || '未命名'}`)}<span class="hdb-num">${esc(title)}</span><b class="hd-sn">${esc(row.serial || row.label)}</b>${diskHeadTags(row)}${storageMetaChips(row)}${pctHtml(row.percent, row.band)}</div>
        <div class="hd-disk-meta">${esc(bit)}</div>
        ${storageMetaHtml(row)}
      </div>
      ${detailHtml(view, row, diskExtra(row), row.hostRaw)}
    </div>`;
}

const SEG_TONE = { ok: 'ok', warn: 'warn', low: 'full' };

/**
 * 磁盘页的纯模型：一块盘 → 一张卡（含盘带分段），外加「没归到具体磁盘的卷」。
 *
 * 段宽按「这块盘上已知卷的容量合计」算，不按盘的总容量算：
 * 记录里没写到的容量就是没有记录，画成一段空白会让人以为那是可用的空闲空间。
 */
export function diskBoardModel(view, { localOnly = false, offlineOnly = false } = {}) {
  const disks = Array.isArray(view?.disks) ? view.disks : [];
  const cards = disks.map((disk) => {
    const segments = (Array.isArray(disk.segments) ? disk.segments : [])
      .filter((seg) => seg && (seg.drive || seg.volumeId || Number(seg.sizeBytes) > 0))
      .map((seg) => ({ ...seg, tone: seg.offline ? 'off' : (SEG_TONE[seg.band] || 'unknown') }));
    const knownBytes = segments.reduce((sum, seg) => sum + Math.max(0, Number(seg.sizeBytes) || 0), 0);
    const shareOf = (seg) => (knownBytes > 0
      ? Math.max(0, Number(seg.sizeBytes) || 0) / knownBytes
      : 1 / Math.max(segments.length, 1));
    const diskNumber = disk.diskNumber === null || disk.diskNumber === undefined ? null : Number(disk.diskNumber);
    return {
      ...disk,
      key: disk.metaKey || `disk:${disk.serial || disk.label || ''}`,
      metaKey: disk.metaKey || '',
      diskNumber,
      title: diskNumber === null ? '盘' : `盘#${diskNumber}`,
      label: disk.serial || disk.label || '未命名磁盘',
      knownBytes,
      segments: segments.map((seg) => ({ ...seg, share: shareOf(seg) })),
      rows: segments,
    };
  });
  const cards2 = cards.filter((card) => {
    if (localOnly && !card.local) return false;
    if (offlineOnly && !card.offline && !card.segments.some((seg) => seg.offline)) return false;
    return true;
  });
  // 没有卷 ID 的段（例如只报了盘符、没对上卷记录）不参与「哪些卷已经在盘上」的判断。
  const onDisk = new Set(cards.flatMap((card) => card.segments.map((seg) => lower(seg.volumeId))).filter(Boolean));
  const unassigned = (Array.isArray(view?.storages) ? view.storages : [])
    .filter((row) => row.kind === 'volume' && !row.disk && (!row.volumeId || !onDisk.has(lower(row.volumeId))))
    .map((row) => ({
      volumeId: String(row.volumeId || '').trim(),
      drive: String(row.drive || '').trim(),
      label: row.label || String(row.volumeId || ''),
      alias: String(row.alias || '').trim(),
      copies: row.copies || null,
      ufs: row.ufs || null,
      ufsOnly: Boolean(row.ufsOnly),
      copiesOnly: Boolean(row.copiesOnly),
    }));
  const totals = {
    disks: cards2.length,
    local: cards2.filter((card) => card.local).length,
    volumes: cards2.reduce((sum, card) => sum + card.segments.length, 0),
    sizeBytes: cards2.reduce((sum, card) => sum + (Number(card.sizeBytes) || 0), 0),
    freeBytes: cards2.reduce((sum, card) => sum + (Number(card.freeBytes) || 0), 0),
  };
  return { cards: cards2, allCards: cards, unassigned, totals };
}

function disksToolsHtml(view, board, { mode, localOnly, offlineOnly, embedded = false }) {
  const total = board.totals;
  const bits = [`${total.disks} 块`];
  if (total.local) bits.push(`本机 ${total.local}`);
  if (total.volumes) bits.push(`${total.volumes} 卷`);
  if (total.sizeBytes) bits.push(`剩 ${formatBytes(total.freeBytes)} / ${formatBytes(total.sizeBytes)}`);
  const sub = view?.doc
    ? bits.join(' · ')
    : (view?.error || '没有读到主机磁盘文档');
  const viewBtn = (value, text) => `<button type="button" class="tv-mini${mode === value ? ' on' : ''}" data-action="hd-disks-view" data-mode="${value}" aria-pressed="${mode === value ? 'true' : 'false'}">${text}</button>`;
  const filterBtn = (value, text, active) => `<button type="button" class="tv-mini${active ? ' on' : ''}" data-action="hd-disks-filter" data-filter="${value}" aria-pressed="${active ? 'true' : 'false'}">${text}</button>`;
  // 并进「主机磁盘」页之后，这一层只是页内一个 tab：标题与「重新读取」都由页外壳统一给。
  const head = embedded
    ? `<span class="tier-tools-sub">${esc(sub)}</span>`
    : `<span class="tier-tools-title">磁盘</span>
      <span class="tier-tools-sub">${esc(sub)}</span>`;
  const refresh = embedded
    ? ''
    : `<button type="button" class="tv-mini" data-action="hd-page-refresh" title="重新读设备上报与数据组文档">重新读取</button>`;
  return `<div class="stage-tools tier-tools${embedded ? ' hd-subtools' : ''}">
      ${head}
      <span class="hdb-switch" role="group" aria-label="视图">${viewBtn('band', '盘带')}${viewBtn('list', '列表')}</span>
      ${filterBtn('local', '只看本机', localOnly)}
      ${filterBtn('offline', '只看离线', offlineOnly)}
      ${refresh}
      <button type="button" class="tv-mini" data-action="hd-page-tab" data-tab="identity" title="识别 SN、改别名、写回数据组">识别与映射</button>
    </div>`;
}

function diskUnassignedHtml(board) {
  if (!board.unassigned.length) return '';
  const chips = board.unassigned.map((row) => {
    const head = row.drive || row.alias || row.label || (row.volumeId ? `卷 ${row.volumeId.slice(0, 10)}` : '未命名');
    const tail = [
      row.drive ? row.alias : '',
      row.volumeId && row.volumeId !== head && !head.includes(row.volumeId) ? row.volumeId : '',
      copySummaryText(row.copies),
      row.ufsOnly ? '仅 UFS' : '',
      row.copiesOnly ? '仅副本' : '',
    ].filter(Boolean).join(' · ');
    return row.volumeId
      ? `<button type="button" class="hdb-chip" data-action="hdb-open-volume" data-volume-id="${esc(row.volumeId)}" data-hdb-label="${esc(row.label)}" title="打开卷页 ${esc(row.volumeId)}">
          <b>${esc(head)}</b><span>${esc(tail)}</span></button>`
      : `<span class="hdb-chip plain"><b>${esc(head)}</b><span>${esc(tail)}</span></span>`;
  }).join('');
  return `<div class="hdb-unassigned">
      <div class="hdb-unassigned-title">没归到具体磁盘的卷（${board.unassigned.length}）</div>
      <div class="hdb-chips">${chips}</div>
      <p class="tier-note">这些卷在记录里有，但没挂到任何一块盘上（盘没上报、卷是新插的，或者还没归盘）。
      它们不进任何盘卡：要归盘，去「概览 → 所有存储」那行上「指定磁盘」。</p>
    </div>`;
}

/**
 * 「磁盘」独立页（`kind: 'hd-disks'`）：把磁盘这一层从概览里挪出来，按盘看卷。
 *
 * 两种画法同一份事实：盘带（一块盘一张卡，卷按容量分段）与列表（一行一块盘）。
 * 标签 / 笔记 / 别名 / 离线 / 手建都在卡上，跟其它存储共用 storage-meta 那一本账。
 */
export function renderDisksPageHtml(view, { mode = 'band', localOnly = false, offlineOnly = false, embedded = false, openCopies = '' } = {}) {
  const board = diskBoardModel(view, { localOnly, offlineOnly });
  const tools = disksToolsHtml(view, board, { mode, localOnly, offlineOnly, embedded });
  const hasDisks = board.allCards.length > 0;
  let body = '';
  if (!hasDisks) {
    body = `<div class="tier-block"><p class="tier-note">${view?.doc
      ? '记录里还没有物理盘：先在「识别与映射 → 本机遥测」里上报一次，或确认同步组的 RS 凭据能读 <code>ufs-nodes/</code>。'
      : esc(view?.error || '没有读到主机磁盘文档')}</p>
      <p class="tier-note"><button type="button" class="tv-mini" data-action="hd-page-tab" data-tab="telemetry">去上报遥测</button></p></div>`;
  } else if (!board.cards.length) {
    body = `<div class="tier-block"><p class="tier-note">当前筛选条件下没有盘：${localOnly ? '「只看本机」' : ''}${localOnly && offlineOnly ? ' 与 ' : ''}${offlineOnly ? '「只看离线」' : ''} 把它们都挡掉了，关掉其中一个再看。</p></div>`;
  } else if (mode === 'list') {
    const ordered = sortPinnedRows(board.cards);
    body = `${pinNoteHtml(ordered)}<div class="hd-store-list hd-disks-list">${ordered.map((card) => diskListCardHtml(view, card)).join('')}</div>`;
  } else {
    const ordered = sortPinnedRows(board.cards);
    body = `${pinNoteHtml(ordered)}<div class="hdb-list">${ordered.map((card) => diskBandCardHtml(view, card, { openCopies })).join('')}</div>`;
  }
  const foot = `<p class="tier-note">一块盘一个身份（SN）：盘符 <code>C:</code> / <code>Z:</code> 只是卷的挂载名，换台机器、换个盘符都不影响这块盘。
    盘带上每一段就是一个卷 / 分区，宽度按这块盘上已知卷的容量占比，点段进卷页；记录里没有卷的那部分容量不画成段，也不当成可用空间。
    标签与笔记存在数据组的 <code>host-disks/storage-meta.json</code>；卷 / 分区的别名在「识别与映射」里改，改完这里刷新就能看到。</p>`;
  const inner = `${body}${diskUnassignedHtml(board)}${foot}`;
  // 嵌进「主机磁盘」页时由页外壳提供唯一的滚动容器，这里不再套一层 stage-scroll。
  return embedded ? `${tools}${inner}` : `${tools}<div class="stage-scroll tier-scroll">${inner}</div>`;
}

/** 磁盘页的侧栏：报盘 / 卷 / 容量的合计，以及在这台机器上没归盘的卷数。 */
export function disksPageSidebar(board) {
  const total = (board && board.totals) || { disks: 0, local: 0, volumes: 0, sizeBytes: 0, freeBytes: 0 };
  const unassigned = Array.isArray(board?.unassigned) ? board.unassigned.length : 0;
  return `<div class="side-title">磁盘</div>
    <div class="side-empty">${esc(`${total.disks} 块盘 · ${total.volumes} 卷`)}</div>
    <div class="side-empty">${esc(total.sizeBytes ? `剩 ${formatBytes(total.freeBytes)} / ${formatBytes(total.sizeBytes)}` : '容量没读到')}</div>
    ${total.local ? `<div class="side-empty">本机 ${total.local} 块</div>` : ''}
    <div class="side-empty">${esc(unassigned ? `${unassigned} 个卷没归到盘` : '卷都归到了盘')}</div>
    <div class="side-item" data-action="host-disks"><span class="icon icon-dir"></span>主机磁盘（概览）</div>
    <div class="side-item" data-action="layout"><span class="icon icon-dir"></span>分层落点</div>`;
}

/**
 * 归盘编辑器的保存判定：把下拉与手填字段变成一个指定条目。
 *
 * 只看下拉是不够的：用户经常直接往 SN 输入框里填字、下拉还停在「选一块盘…」，
 * 那种情况必须按「新建一块盘」算；否则会被当成空选择，一保存反而把原有关联删掉。
 * 返回 `{ entry, error }`：entry 为 null 且 error 为空表示「解除关联」。
 */
export function diskAssignEntryOf({ target = '', serial = '', model = '', hostname = '', disks = [] } = {}) {
  const choice = String(target ?? '').trim();
  const sn = String(serial ?? '').trim();
  if (choice === '__clear__') return { entry: null, error: '' };
  if (choice === '__new__' || (!choice && sn)) {
    if (!sn) return { entry: null, error: '新建磁盘至少要填 SN（手建盘靠它做身份）' };
    return {
      entry: {
        serial: sn,
        diskId: '',
        deviceId: '',
        model: String(model ?? '').trim(),
        hostname: String(hostname ?? '').trim(),
        manual: true,
      },
      error: '',
    };
  }
  if (!choice) return { entry: null, error: '先在下拉里选一块盘，或者选「新建一块盘（手填）」并填 SN' };
  const disk = disks[Number(choice)];
  if (!disk) return { entry: null, error: '选中的磁盘已经不在列表里，刷新页面再试' };
  return {
    entry: {
      serial: String(disk.serial || '').trim(),
      diskId: String(disk.diskId || '').trim(),
      deviceId: String(disk.deviceId || '').trim(),
      model: String(disk.model || '').trim(),
      hostname: String(disk.hostname || '').trim(),
      manual: false,
    },
    error: '',
  };
}

/** 身份来源 → 人话。服务端给的 via 是 marker:root / marker:codes / marker:archive / serial。 */
export function identityViaLabel(via) {
  const value = String(via || '').trim();
  if (value === 'marker:root') return '盘根标记';
  if (value === 'marker:codes') return 'codes 子目录标记';
  if (value === 'marker:archive') return 'archive 子目录标记';
  if (value === 'serial') return '卷序列号';
  return '';
}

/**
 * 「身份来源」只对本机卷行有意义：别的机器上的卷，本机既读不到标记也写不了。
 * 老接口不带 volumeSources 时返回 show:false，页面上就不渲染这一块（不编一个来源）。
 */
export function identityOfRow(view, row) {
  const empty = { show: false, letter: '', via: '', label: '' };
  if (!row || row.kind !== 'volume') return empty;
  const letter = String(row.drive || '').replace(/:$/, '').trim().toUpperCase();
  if (!/^[A-Z]$/.test(letter)) return empty;
  const via = String((view?.volumeSources || {})[letter] || '');
  const label = identityViaLabel(via);
  if (!label) return { ...empty, letter, via };
  return { show: true, letter, via, label };
}

function storagesSpec(view) {
  const rows = Array.isArray(view.storages) ? view.storages : [];
  if (!rows.length) {
    return {
      title: '所有存储',
      hint: '0 个',
      body: '<p class="tier-note">记录里没有任何卷，也还没登记网盘。先在「识别与映射 → 本机遥测」里读一次本机磁盘，或去「网盘信息」登记一个网盘。</p>',
    };
  }
  const counts = {
    volume: rows.filter((row) => row.kind === 'volume').length,
    partition: rows.filter((row) => row.kind === 'partition').length,
    net: rows.filter((row) => row.kind === 'net').length,
  };
  const bits = [`${counts.volume} 卷`];
  if (counts.partition) bits.push(`${counts.partition} 分区`);
  if (counts.net) bits.push(`${counts.net} 网盘`);
  // 按名字 / 标签过滤：标签从当前行里收集，不另存一份；名字同时认盘符、卷 ID、主机与所属盘。
  const allTags = [...new Set(rows.flatMap((row) => row.tags || []))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  const filterBar = `<div class="hd-store-filter" data-hd-store-filter>
      <input type="search" data-hd-store-q placeholder="按名字 / 盘符 / 卷 ID 过滤" aria-label="按名字过滤">
      <select data-hd-store-tag aria-label="按标签过滤">
        <option value="">全部标签</option>
        ${allTags.map((tag) => `<option value="${esc(tag)}">${esc(tag)}</option>`).join('')}
      </select>
      <button type="button" class="hd-meta-btn" data-action="hd-store-filter-clear">清空</button>
      <span class="hd-store-filter-count" data-hd-store-count>显示 ${rows.length} / ${rows.length}</span>
    </div>`;
  // 归盘编辑器：所有卷都能改（归错了要能改、能解除）；网盘不是本地卷，不参与。
  const assignBlock = (row) => {
    if (row.kind !== 'volume') return '';
    const disks = Array.isArray(view.disks) ? view.disks : [];
    const current = row.disk
      ? disks.findIndex((disk) => (row.disk.serial && lower(disk.serial) === lower(row.disk.serial))
        || (row.disk.deviceId && lower(disk.deviceId) === lower(row.disk.deviceId)))
      : -1;
    const options = disks.map((disk, index) => (
      `<option value="${index}"${index === current ? ' selected' : ''}>${esc([disk.serial || disk.label, disk.hostname, disk.model, disk.manual ? '手建' : ''].filter(Boolean).join(' · '))}</option>`
    )).join('');
    const key = esc(row.volumeId || '');
    return `<button type="button" class="hd-meta-btn" data-action="hd-disk-assign" data-hd-disk-key="${key}" data-hd-disk-label="${esc(row.label)}">${row.disk ? '改磁盘 / 解除' : '＋指定磁盘'}</button>
      <div class="hd-store-edit hd-disk-edit" data-hd-disk-editor data-hd-disk-key="${key}" hidden>
        <label class="hd-disk-field">归到已有的盘
          <select data-hd-disk-target>
            <option value="">选一块盘…</option>
            ${options}
            <option value="__new__">新建一块盘（手填）</option>
            ${row.disk ? '<option value="__clear__">取消关联</option>' : ''}
          </select>
        </label>
        <div class="hd-disk-new" data-hd-disk-new hidden>
          <label class="hd-disk-field">SN（新建必填）<input data-hd-disk-serial placeholder="新盘的 SN"></label>
          <label class="hd-disk-field">型号（新建）<input data-hd-disk-model placeholder="如 WD Red / Samsung 980"></label>
          <label class="hd-disk-field">主机（新建）<input data-hd-disk-host placeholder="不填就跟卷所在主机一致"></label>
        </div>
        <div class="hd-disk-actions">
          <button type="button" class="tv-mini" data-action="hd-disk-assign-save" data-hd-disk-key="${key}" data-hd-disk-label="${esc(row.label)}">保存</button>
          <button type="button" class="tv-mini" data-action="hd-disk-assign-cancel">取消</button>
        </div>
      </div>`;
  };
  const ordered = sortPinnedRows(rows);
  const body = `${filterBar}${pinNoteHtml(ordered)}<div class="hd-store-list">${ordered.map((row) => {
    const ident = identityOfRow(view, row);
    const identBadge = ident.show
      ? `<span class="hd-row-id" title="卷身份读自${esc(ident.label)}；子目录标记随目录存在，删掉目录就失效">身份：${esc(ident.label)}</span>`
        + `<button type="button" class="hd-id-btn" data-action="hd-volume-marker" data-letter="${esc(ident.letter)}">身份标记…</button>`
      : '';
    return `<div class="hd-store-wrap" data-hd-store data-hd-store-row data-hd-name="${esc([
      row.label, row.drive, row.volumeId, row.hostname, row.disk?.serial, row.disk?.model, row.dir,
    ].filter(Boolean).join(' '))}" data-hd-tags="${esc((row.tags || []).join(' '))}">
      <div class="hd-store hd-band-${row.band}" data-kind="${row.kind}"${row.dir ? ` data-dir="${esc(row.dir)}"` : ''}${row.volumeId ? ` data-volume="${esc(row.volumeId)}"` : ''}>
        <div class="hd-store-name">${pinButtonHtml(row, row.label)}<b>${esc(row.label)}</b>${volumeIdChip(row.volumeId, row.label)}<span class="hd-tag${row.kind === 'net' ? ' net' : ''}">${esc(row.tag)}</span>${row.ufsOnly ? '<span class="hd-tag off" title="只在 /ufs/ 快照里记过，struct 清单与主机遥测都没有这个卷">仅 UFS</span>' : ''}${row.offline ? `<span class="hd-tag off" title="遥测里标了离线：这次采集没看到它，记录与最后容量保留${row.lastSeenAt ? `（最后读到 ${esc(row.lastSeenAt)}）` : ''}；离线容量不计入合计">离线</span>` : ''}${row.copiesOnly ? '<span class="hd-tag off" title="只在 /copies/ 副本账里记过：副本写到了这块盘，但 struct 清单与主机遥测都没有它">仅副本</span>' : ''}${row.local ? '<span class="hd-row-local">本机</span>' : ''}${storageMetaChips(row)}${identBadge}${row.kind === 'volume' && row.disk
    ? `<span class="hd-row-disk" data-hd-row-disk="${esc(row.disk.serial || row.disk.model || row.disk.deviceId || '')}">盘 ${esc(row.disk.serial || row.disk.model || row.disk.deviceId || '未命名')}${row.disk.manual ? ' · 手建' : ''}</span>` : ''}</div>
        <div class="hd-store-meta">${esc([
    capacityText(row),
    row.hostname,
    row.drive,
    row.quota,
    row.kind === 'net' ? row.dir : '',
    ufsSummaryText(row.ufs),
    copySummaryText(row.copies),
  ].filter(Boolean).join(' · '))}</div>
        ${pctHtml(row.percent, row.band)}
        ${storageMetaHtml(row)}
      </div>
      ${assignBlock(row)}
      ${detailHtml(view, row, row.kind === 'net' ? [] : diskExtraFields(row))}
    </div>`;
  }).join('')}</div>
    <p class="tier-note" data-hd-store-empty hidden>没有匹配的存储：换个名字，或者把标签调回「全部标签」。</p>
    <p class="tier-note">卷与网盘在同一张清单里：网盘没有盘符、容量靠手填，所以「剩多少」能算才算，算不出来写「?」。
    点任意一行展开详情：数据来源、上报时间与记录里的全部字段；改名入口在下面的块与「识别与映射」两档。
    没有对应磁盘的卷可以在行上「指定磁盘」：归到已有盘，或者磁盘列表里没有记录时手建一块；
    指定写数据组的 <code>${esc(VOLUME_DISK_MAP_PATH)}</code>，不改遥测，重新归并也不会被冲掉。
    标签与笔记存在数据组的 <code>host-disks/storage-meta.json</code>。</p>
    ${view.ufsOnly?.length ? `<p class="tier-note">带「仅 UFS」的卷只在 <code>/ufs/</code> 的快照里出现过：struct 清单与主机遥测都没有它
      （盘拔了、换机器了，或者还没扫描）。容量写「未知」是真的不知道，不是 0。</p>` : ''}
    ${view.copiesOnly?.length ? `<p class="tier-note">带「仅副本」的卷只在 <code>/copies/</code> 的副本账里出现过：
      副本确实写到了这块盘，但 struct 清单与主机遥测都没有它（盘拔了、换机器了，或者还没扫描）。
      这就是「副本存在哪块盘」的答案，容量同样未知。</p>` : ''}`;
  return { title: '所有存储', hint: bits.join(' · '), body };
}

function aliasSpec(view) {
  const rows = view.aliasRows;
  const parts = view.partitionRows;
  if (!rows.length && !parts.length) {
    return {
      title: '卷别名 / 分区别名',
      hint: '',
      body: `<p class="tier-note">还没有起过别名。别名在「识别与映射」里改（卷别名、分区别名两块）；
        改完这里会跟着变，层位设置里的存储名字也会跟着变。</p>`,
    };
  }
  const chips = rows.map((row) => `<div class="hd-alias">
      <b>${esc(row.alias)}</b><span class="hd-alias-sub">→ ${esc(row.volumeId)}</span>
    </div>`).join('');
  const partChips = parts.map((row) => `<div class="hd-alias">
      <b>${esc(row.alias)}</b><span class="hd-alias-sub">→ ${esc(row.key.replace('/partition/', ''))}</span>
    </div>`).join('');
  return {
    title: '卷别名 / 分区别名',
    hint: `${rows.length} 卷 · ${parts.length} 分区`,
    body: `${rows.length ? `<div class="hd-aliases">${chips}</div>` : '<p class="tier-note">卷还没有别名。</p>'}
      ${parts.length ? `<div class="hd-aliases">${partChips}</div>` : ''}`,
  };
}

/**
 * 「按树看」：原来「主机磁盘（数据组）」是单独一页，入口挂在侧栏和此电脑卡片上。
 * 那页看的是同一份记录，收进这一页只留一个入口最省事——树仍然按数据组里的层级点，
 * 只是不再单开一页、也不在侧栏里跟概览抢位置。
 */
function treeSpec(view) {
  const hosts = view.hosts.length;
  const disks = view.stats.disks;
  const live = view.from === 'telemetry';
  return {
    title: '按树看',
    hint: live ? '树读数据组文档；实时归并只覆盖这一页' : '主机 → 盘 → 卷 → 目录',
    body: `<p class="tier-note">上面是账，这里是分层点：从主机点进盘、卷，再看卷里的目录结构与文件列表——
      只读，不碰本机磁盘。${hosts ? `现在是 ${hosts} 台主机 / ${disks} 块盘。` : '记录没读到，树里也只有网盘那部分能看。'}
      ${live ? '目录树仍按数据组里的 <code>host-disks.v2.json</code> 走，不跟着这一页的实时归并变；要树也看到新盘，得在「遥测与写回」里写回一次。' : ''}</p>
      <button type="button" class="tv-mini" data-action="hd-open-tree" title="按数据组里的 host-disks 文档逐层浏览（只读）">打开目录树（只读）</button>`,
  };
}

const FILE_KIND_LABELS = {
  detail: '主机明细',
  disk: 'SMART 盘',
  heartbeat: '心跳',
  'node-control': '控制节点',
};

function filesSpec(view) {
  const files = Array.isArray(view.sources?.files) ? view.sources.files : [];
  const structFiles = Array.isArray(view.sources?.structFiles) ? view.sources.structFiles : [];
  const total = files.length + structFiles.length;
  const fileRow = (name, extra = '') => `<div class="hd-file"><code>${esc(name)}</code>${extra ? `<span>${esc(extra)}</span>` : ''}</div>`;
  const ufs = files.length
    ? `<div class="hd-file-group"><b>设备上报 · ufs-nodes/（${files.length}）</b>
        ${files.map((file) => fileRow(`ufs-nodes/${file.name}`, [
          FILE_KIND_LABELS[file.kind] || file.kind || '',
          file.hostname || '',
          file.identity || '',
        ].filter(Boolean).join(' · '))).join('')}</div>`
    : '<div class="hd-file-group"><b>设备上报 · ufs-nodes/</b><p class="tier-note">这次没读到（没连组 / 没 RS 凭据），下面的来源是数据组文档或本机缓存。</p></div>';
  const struct = structFiles.length
    ? `<div class="hd-file-group"><b>清单卷 · struct/（${structFiles.length}）</b>
        ${structFiles.map((file) => fileRow(file.name, file.volumeId || '')).join('')}</div>`
    : '<div class="hd-file-group"><b>清单卷 · struct/</b><p class="tier-note">这次没读到清单分片，卷只来自遥测或文档。</p></div>';
  return {
    title: '读到的 JSON 文件',
    hint: `${total} 份`,
    body: `<p class="tier-note">这一页显示的内容逐项对得上文件：主机与盘来自 <code>ufs-nodes/</code> 的设备上报，
      卷清单来自数据组的 <code>struct/</code>，人工标签 / 笔记在 <code>${esc('host-disks/storage-meta.json')}</code>。
      卷归哪块盘（含手建盘）在 <code>${esc(VOLUME_DISK_MAP_PATH)}</code>；点某一行详情里的「数据来源」就是它的具体文件名。</p>
      ${ufs}${struct}
      <div class="hd-file-group"><b>人工标注 / 指定</b>${fileRow('host-disks/storage-meta.json', '标签 / 笔记，写回数据组')}${fileRow(VOLUME_DISK_MAP_PATH, '卷归哪块盘（含手建盘），写回数据组')}</div>`,
  };
}

function notesSpec(view) {
  const notes = view.notes.filter(Boolean);
  const live = view.from === 'telemetry';
  return {
    title: '这份记录从哪来',
    hint: '',
    body: `${live
      ? `<p class="tier-note">这一页打开时直接读 RemoteStorage 账户根下的 <code>ufs-nodes/</code>
        （设备上报的 <code>*.json</code>），现场归并成主机 / 盘 / 卷，只用于显示，不写回数据组；
        读不到才退到数据组里的 <code>${esc(view.path)}</code>。</p>`
      : `<p class="tier-note">文件位置 <code>${esc(view.path)}</code>，属于数据同步组里的 host-disks 文档；
        这一页只读，不写盘。</p>`}
      <p class="tier-note">要改东西（识别 SN 映射、卷别名、分区别名、写回组）点顶部 <b>识别与映射 / 遥测与写回</b> 两档——
      那是独立的一页（顶栏「主机磁盘」同一页），改完写回，这一页刷新就能看到。</p>
      ${notes.map((note) => `<p class="tier-note tier-warn">${esc(note)}</p>`).join('')}`,
  };
}

/** 一个块：`<details>` 折叠，标题在 summary 上；收没收起按上次记下的状态来。 */
function foldBlock(view, spec) {
  const folded = view.folded || HOST_DISKS_FOLD_DEFAULT;
  const collapsed = Boolean(folded[spec.name]);
  const hint = spec.hint ? `<span class="tier-hint-inline">${esc(spec.hint)}</span>` : '';
  return `<details class="tier-block hd-fold" data-hd-block="${spec.name}" data-hd-fold="${spec.name}"${collapsed ? '' : ' open'}>
      <summary class="hd-fold-sum"><span class="hd-fold-caret" aria-hidden="true"></span><span class="tier-block-title">${esc(spec.title)}</span>${hint}</summary>
      <div class="hd-fold-body">${spec.body}</div>
    </details>`;
}

export function hostDisksPageBlocks(view) {
  const specs = [
    { name: 'stats', ...statsSpec(view) },
    { name: 'storages', ...storagesSpec(view) },
    { name: 'hosts', ...hostsSpec(view) },
    { name: 'netdrives', ...netdrivesSpec(view) },
    { name: 'aliases', ...aliasSpec(view) },
    { name: 'tree', ...treeSpec(view) },
    { name: 'files', ...filesSpec(view) },
    { name: 'notes', ...notesSpec(view) },
  ];
  const blocks = {};
  for (const spec of specs) blocks[spec.name] = foldBlock(view, spec);
  return blocks;
}

export function hostDisksPageSidebar(view) {
  const netCount = Array.isArray(view.netdrives) ? view.netdrives.length : 0;
  const netLine = netCount ? `${netCount} 个网盘登记` : '还没登记网盘';
  if (!view.doc) {
    return `<div class="side-title">主机磁盘</div>
      <div class="side-empty">没读到主机磁盘记录</div>
      <div class="side-empty">${esc(view.error)}</div>
      <div class="side-empty">${esc(netLine)}</div>
      <div class="side-empty">先在「识别与映射」里读一次并写回，再刷新这一页</div>
      <div class="side-item" data-action="tier-config"><span class="icon icon-dir"></span>分层配置（用这份清单）</div>
      <div class="side-item" data-action="layout"><span class="icon icon-dir"></span>分层落点</div>`;
  }
  const stats = view.stats;
  const fromText = view.from === 'cache'
    ? '本机缓存'
    : view.from === 'group'
      ? '数据组'
      : view.from === 'telemetry' ? '设备上报 · 实时归并' : (view.from || '未知');
  return `<div class="side-title">主机磁盘</div>
    <div class="side-empty">${esc(`${stats.hosts} 主机 · ${stats.disks} 盘 · ${stats.volumes} 卷`)}</div>
    <div class="side-empty">${esc(netLine)}</div>
    <div class="side-empty">${esc(stats.orphans ? `${stats.orphans} 个卷未归属主机` : '所有卷都归到了主机')}</div>
    <div class="side-empty">${esc(view.at ? `${fromText} · ${when(view.at)}` : fromText)}</div>
    <div class="side-empty">只读；改别名与写回在本页「识别与映射」</div>
    <div class="side-item" data-action="tier-config"><span class="icon icon-dir"></span>分层配置（用这份清单）</div>
    <div class="side-item" data-action="layout"><span class="icon icon-dir"></span>分层落点</div>`;
}

/** 「主机磁盘」一页的四个 tab：浏览两档 + 改数据两档。顺序就是使用顺序。 */
export const HOST_DISKS_PAGE_TABS = [
  { id: 'overview', label: '概览', title: '所有主机 / 盘 / 卷，一页看完（只读）' },
  { id: 'disks', label: '盘与卷', title: '一块盘一张卡，盘上每个卷按容量画成一段' },
  { id: 'identity', label: '识别与映射', title: '磁盘 SN、SN → 卷映射、主机 / 磁盘标识归并' },
  { id: 'telemetry', label: '遥测与写回', title: '上报本机遥测、写回同步组数据组' },
];

export function hostDisksPageTabsHtml(tab) {
  return `<div class="hd-tabs hd-page-tabs" role="tablist">
    ${HOST_DISKS_PAGE_TABS.map((item) => `<button type="button" class="hd-tab${item.id === tab ? ' active' : ''}" data-action="hd-page-tab" data-tab="${item.id}" role="tab" aria-selected="${item.id === tab ? 'true' : 'false'}" title="${esc(item.title)}">${item.label}</button>`).join('')}
  </div>`;
}

/**
 * 「主机磁盘」一页的整页 HTML（路由 kind:'host-disks'）。
 *
 * 四个 tab 共用同一次读取出来的 view；只有当前 tab 的内容铺出来，
 * 「识别与映射 / 遥测与写回」两块是懒挂载的空容器（#hdPanelHost），由 tier-dashboard
 * 第一次切过去时才让 host-disks-panel.js 挂 DOM——避免一进页就建两套只改数据的表单。
 */
export function renderHostDisksPageHtml(view, { tab = 'overview', disks = {} } = {}) {
  const blocks = hostDisksPageBlocks(view);
  const subBits = [];
  if (view.doc) subBits.push(`读到 ${when(view.at)}`);
  else subBits.push('记录没读到');
  if (view.netdrives?.length) subBits.push(`网盘 ${view.netdrives.length} 个`);
  const tools = `<div class="stage-tools tier-tools">
      <span class="tier-tools-title">主机磁盘</span>
      <span class="tier-tools-sub">${esc(subBits.join(' · '))}</span>
      <button type="button" class="tv-mini" data-action="hd-page-refresh" title="重新读设备上报与数据组文档">重新读取</button>
    </div>`;
  const overview = tab === 'overview'
    ? `<div class="stage-scroll tier-scroll">${HOST_DISKS_PAGE_BLOCKS.map((name) => blocks[name] || '').join('')}</div>`
    : '';
  const disksBody = tab === 'disks'
    ? `<div class="stage-scroll tier-scroll">${renderDisksPageHtml(view, { ...disks, embedded: true })}</div>`
    : '';
  const panelBody = tab === 'identity' || tab === 'telemetry'
    ? `<div id="hdPanelHost" class="hd-panel-host"></div>`
    : '';
  return `${tools}${hostDisksPageTabsHtml(tab)}${overview}${disksBody}${panelBody}`;
}





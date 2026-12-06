// 副本事实源：`/copies/<targetKey>/<年>/copies-<stamp>.json`。
//
// 一条 CopyRecord 只描述「某个文件内容，被写到某个目标的某个远端路径」这一事实。
// 远端路径只写一次：内容变了就是新的 bundle → 新的 remotePath，旧记录保留。
// 一批发布写一片，只新建不改写；读取时跨年枚举、按片名升序重放。
//
// 这里只放纯数据逻辑与自己算出来的派生值（url、本机可读路径），不碰 DOM。

import { appendShard, listShards, safeKey, shortHash, stamp, ufsTagKey } from './tags-sharded.js';

export const COPIES_ROOT = 'copies';

/** content hash 统一成裸小写十六进制；`sha256:` 前缀只是运算来源标记，不入库。 */
export function normalizeHash(value) {
  return String(value ?? '').trim().replace(/^sha256:/i, '').toLowerCase();
}

/** 相对路径规范化：NFC、`/` 分隔、去掉首尾与重复分隔符、拒绝 . 与 ..。 */
export function normalizeRel(value) {
  const parts = String(value ?? '')
    .normalize('NFC')
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part && part !== '.');
  if (parts.some((part) => part === '..')) return '';
  return parts.join('/');
}

/**
 * UFS bundle 源 + 节点 rel → fileKey。
 * 卷：`vol:<volumeId>/<source.rel>/<node.rel>`；本机目录：`local:<hostId>:<abs>`。
 * zip 源不参与发布，返回空串。
 */
export function volumeFileKey(source, nodeRel, hostId = 'pc') {
  const kind = String(source?.kind || '');
  const rel = normalizeRel(nodeRel);
  if (kind === 'volume') {
    const volumeId = String(source?.volumeId || '');
    if (!volumeId) return '';
    const base = normalizeRel(source?.rel);
    return `vol:${volumeId}/${base ? `${base}/` : ''}${rel}`.replace(/\/+$/, '');
  }
  if (kind === 'local' && source?.path) {
    const base = String(source.path).replace(/[\\/]+$/, '');
    return `local:${hostId}:${base}${rel ? `/${rel}` : ''}`;
  }
  return '';
}

/** 远端路径：`<年>/<bundleKey>/<rel>`，由三元组唯一决定，写一次后不再变。 */
export function remotePathFor(year, bundleKey, rel) {
  const clean = normalizeRel(rel);
  return `${String(year)}/${String(bundleKey)}/${clean}`;
}

/**
 * 目标卷上分层落脚的根目录名：`<盘符>:\ufs\<层>\...`。
 * 小写，和页面里 `<盘符>:\ufs\` 的写法一致；和 UFS（统一文件视图）同名，
 * 是为了在资源管理器里一眼看出「这些是照 UFS 规则铺出来的副本」，别和盘上原有的目录混起来。
 * 改名要连 `tier-actions.js` 的 destRootFor 与看板文案一起看，
 * 已经在盘上的副本按 copies 记录里的实际路径找，不依赖这个名字。
 */
export const TIER_ROOT_DIRNAME = 'ufs';

/**
 * 分层配置在数据组里的位置。数据组 fs 的根就是内容根（`copies/`、`ufs-tags/` 都在这层），
 * 所以配置落在 `tier/config/` 下；带 `app_data/` 前缀的旧路径只当迁移来源读。
 */
export const TIER_CONFIG_PATH = 'tier/config/tier-config.json';
export const TIER_CONFIG_LEGACY_PATH = 'app_data/tier/config/tier-config.json';

/**
 * 落点里的一段路径：只洗掉 Windows 不允许的字符，其余（含中文）原样保留。
 * 洗过就挂一段短哈希，免得 `a?b` 与 `a*b` 洗成同一个目录互相覆盖。
 */
export function sanitizePathSegment(segment) {
  const raw = String(segment ?? '');
  let value = raw
    .replace(/[<>:"\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/, '')
    .trim();
  if (!value) return `_${shortHash(raw)}`;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(value)) value = `${value}_`;
  if (value !== raw) value = `${value}-${shortHash(raw)}`;
  return value.slice(0, 120);
}

/**
 * 落点里的 bundle 段：按 bundleId 原本的层级铺开，不是压成一个 key。
 * `vol:BEDE-7CA6/codes/AllBackup` → `vol_BEDE-7CA6/codes/AllBackup`，
 * 这样盘上还是一棵树，中文目录也还叫中文；只把非法的 `:` 换成 `_`。
 * （标签片的 `ufsTagKey` 是「一个键」，压平是对的；落点是「一棵树」，不能压平。）
 */
export function bundleDestSegments(bundleId) {
  const raw = normalizeRel(String(bundleId ?? '')).replace(/^vol:/, 'vol_');
  const parts = raw.split('/').filter(Boolean);
  if (!parts.length) return ['bundle'];
  return parts.map((part) => sanitizePathSegment(part));
}

/** 分层落点相对路径：`<层>/<年>/<bundleKey>/<rel>`（相对 ufs 根）。 */
export function tierPathFor(tier, year, bundleKey, rel) {
  const clean = normalizeRel(rel);
  return [String(tier || ''), String(year || ''), String(bundleKey || ''), clean]
    .filter((part, index) => index < 3 || part)
    .join('/');
}

/**
 * bundle 内容指纹：按 rel 排序后对 `rel\0size\0mtime` 求 SHA-1。
 * 只描述「这次扫到的是什么」，不含扫描时刻，因此同一份内容重扫得到同一个值。
 */
export function manifestDigest(nodes = []) {
  const rows = (Array.isArray(nodes) ? nodes : [])
    .filter((node) => node && node.type === 'file')
    .map((node) => `${normalizeRel(node.rel)}\u0000${Number(node.size) || 0}\u0000${Number(node.mtime) || 0}`)
    .sort();
  return sha1Hex(rows.join('\n'));
}

/**
 * 发布用的 bundleKey：标签 key + 内容指纹前 8 位。
 * 内容一变指纹就变 → 新 bundleKey → 新 remotePath，旧路径原样留着；
 * 内容没变重扫得到同一个 key，重复发布落到同一路径，探测后记 skipped。
 * 标签仍按 bundleId（ufsTagKey 前缀）寻址，不受指纹影响。
 */
export function bundleKeyFor(bundleId, nodes) {
  return `${ufsTagKey(bundleId)}-${manifestDigest(nodes).slice(0, 8)}`;
}

export function copiesDir(targetId) {
  return `${COPIES_ROOT}/${safeKey(targetId)}`;
}

/** 紧凑 SHA-1（无依赖，浏览器与 node 同结果），用于稳定 id。 */
export function sha1Hex(value) {
  const bytes = new TextEncoder().encode(String(value ?? ''));
  const total = (((bytes.length + 8) >> 6) + 1) * 64;
  const buffer = new Uint8Array(total);
  buffer.set(bytes);
  buffer[bytes.length] = 0x80;
  const view = new DataView(buffer.buffer);
  const bits = bytes.length * 8;
  view.setUint32(total - 8, Math.floor(bits / 0x100000000));
  view.setUint32(total - 4, bits >>> 0);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const rotl = (x, n) => ((x << n) | (x >>> (32 - n))) >>> 0;
  const w = new Uint32Array(80);

  for (let offset = 0; offset < total; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 80; i += 1) w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i += 1) {
      let f;
      let k;
      if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const next = (rotl(a, 5) + f + e + k + w[i]) >>> 0;
      e = d;
      d = c;
      c = rotl(b, 30);
      b = a;
      a = next;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }
  return [h0, h1, h2, h3, h4].map((value) => value.toString(16).padStart(8, '0')).join('');
}

/** 记录 id 只由 (fileKey, contentHash, targetId) 决定：同事实重复写入是同一行。 */
export function copyIdFor(fileKey, contentHash, targetId) {
  return `cp_${sha1Hex(`${fileKey}\u0000${normalizeHash(contentHash)}\u0000${targetId}`).slice(0, 20)}`;
}

export const COPY_STATUS = new Set(['active', 'skipped', 'conflict', 'missing', 'deleted', 'failed']);

/**
 * 定位方式：缺省 path（登记.url + remotePath 派生 URL，WebDAV 用）；
 * share 型（蓝奏云）存分享短链 + 提取码，URL 不参与拼接。
 * 判断只看 locator==='share'，老记录没有该字段时按 path 处理，天然兼容。
 */
export function normalizeLocator(value) {
  return value === 'share' ? 'share' : 'path';
}

/**
 * 组装一条记录：缺 fileKey / hash / targetId 视为无效，返回 null。
 * locator/share 只对分享型目标写入；path 型不落 locator，保持老数据形状不变。
 */
export function makeCopyRecord(input = {}) {
  const fileKey = String(input.fileKey || '');
  const contentHash = normalizeHash(input.contentHash);
  const targetId = String(input.targetId || '');
  const remotePath = normalizeRel(input.remotePath);
  if (!fileKey || !contentHash || !targetId || !remotePath) return null;
  const status = COPY_STATUS.has(input.status) ? input.status : 'active';
  const record = {
    v: 1,
    kind: 'copy',
    id: copyIdFor(fileKey, contentHash, targetId),
    fileKey,
    contentHash,
    size: Number(input.size) || 0,
    targetId,
    targetKind: String(input.targetKind || ''),
    remoteDir: remotePath.split('/').slice(0, -1).join('/'),
    remoteName: remotePath.split('/').pop() || '',
    remotePath,
    runId: String(input.runId || ''),
    publishedAt: Number(input.publishedAt) || Date.now(),
    status,
    verifiedAt: Number(input.verifiedAt) || 0,
  };
  if (normalizeLocator(input.locator) === 'share') {
    const shareUrl = String(input.share?.url || '').trim();
    const code = String(input.share?.code || '').trim();
    if (/^https?:\/\//i.test(shareUrl)) {
      record.locator = 'share';
      record.share = { url: shareUrl };
      if (code) record.share.code = code;
    }
  }
  return record;
}

export async function appendCopyRecords(connected, { targetId, records, runId = '', at = Date.now(), host = 'pc' }) {
  const list = (Array.isArray(records) ? records : []).filter(Boolean);
  if (!list.length) return null;
  if (!connected?.fp) throw new Error('数据同步组尚未就绪');
  return appendShard(connected, copiesDir(targetId), 'copies', {
    v: 1,
    kind: 'copy-batch',
    at,
    runId,
    host,
    targetId,
    records: list,
  }, { at, host });
}

export async function listCopyTargets(connected) {
  if (!connected?.fp) return [];
  let names;
  try {
    names = await connected.fp.readdir(connected.pathFor(COPIES_ROOT));
  } catch (error) {
    // 没有 copies 目录 = 还没有任何副本，算正常空；
    // 权限/网络这类错误必须冒出来——否则「账读不到」被当成「没搬过」，
    // 页面会把已经搬完的文件重新列成待办，且不给任何提示。
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR' || Number(error?.status) === 404) return [];
    throw error;
  }
  return names.map(String).filter((name) => !name.startsWith('.'));
}

export async function readCopyRecords(connected, targetId) {
  if (!connected?.fp) return [];
  const shards = await listShards(connected, copiesDir(targetId));
  const out = [];
  for (const shard of shards) {
    for (const record of Array.isArray(shard.doc?.records) ? shard.doc.records : []) {
      if (record && record.fileKey && record.remotePath) out.push(record);
    }
  }
  return out;
}

/**
 * 读所有目标的副本记录，按目标分组。
 *
 * `extraTargets`：配置里已知的目标（磁盘卷、公共出口等）。
 * 为什么需要它：`copies/` 这层的目录列表可能落后（新建的目标目录第一次出现时
 * `readdir` 不一定看得到），只按列表遍历就会漏掉一整个目标——
 * 表现正是「搬完了、副本数没增加」。已知目标直接按路径去读，不依赖父目录列举。
 */
export async function readAllCopyRecords(connected, { extraTargets = [] } = {}) {
  const extra = (Array.isArray(extraTargets) ? extraTargets : []).map((id) => String(id || '')).filter(Boolean);
  let listed = [];
  try {
    listed = await listCopyTargets(connected);
  } catch (error) {
    // 连父目录都列不出来：只有手上还有已知目标时才继续，否则如实抛出。
    if (!extra.length) throw error;
  }
  const targets = [];
  const seen = new Set();
  for (const name of [...listed, ...extra]) {
    const key = safeKey(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    targets.push(name);
  }
  const map = new Map();
  for (const target of targets) {
    map.set(target, await readCopyRecords(connected, target));
  }
  return map;
}

/**
 * 从多个数据组里读副本记录再合并。
 *
 * 为什么需要逐组兜底：写回与读回可能落在**不同的 app-data 组**（同步面板换过组、default 组重建过，
 * 或同时存在两个实例），只读当前选中的那个，就会出现「搬完了、副本数没增加」——
 * 文件与账都在，页面却按空账本重算，于是把已经发生的事又列一遍待办。
 * 合并是安全的：`buildCopyIndex` 按 `id` 去重、同 id 以 `publishedAt` 新的为准。
 */
export async function readCopyRecordsFromGroups(groups = [], options = {}) {
  const records = [];
  const sources = [];
  const errors = [];
  for (const group of Array.isArray(groups) ? groups : []) {
    if (!group?.fp) continue;
    try {
      const map = await readAllCopyRecords(group, options);
      const rows = [...map.values()].flat();
      sources.push({ id: String(group.id || ''), count: rows.length });
      records.push(...rows);
    } catch (error) {
      errors.push({ id: String(group.id || ''), message: error?.message || String(error) });
    }
  }
  return { records, sources, errors };
}

/**
 * 索引：id 去重（后片覆盖前片）、fileKey 归集、remotePath 唯一。
 * byRemote 的 key 用 `targetId\0remotePath`，避免同名目录误判。
 *
 * `records` 既接受摊平后的数组，也接受 `readAllCopyRecords()` 返回的
 * `Map<targetId, records[]>`：直接 `for...of` 一个 Map 拿到的是 `[key, value]`，
 * 每条都取不到 `.id`，索引会静默变空——看板的「已有副本」于是永远显示 0。
 * 读取侧返回什么就喂什么，别让调用方各自记得摊平。
 */
export function buildCopyIndex(records = []) {
  const list = records instanceof Map ? [...records.values()].flat() : records;
  const byId = new Map();
  const byFileKey = new Map();
  const byRemote = new Map();
  for (const record of list) {
    if (!record?.id) continue;
    const previous = byId.get(record.id);
    // 同一事实多片：publishedAt 大的算新；同刻按读入顺序后者为准。
    if (previous && Number(previous.publishedAt) > Number(record.publishedAt)) continue;
    byId.set(record.id, record);
  }
  for (const record of byId.values()) {
    const list = byFileKey.get(record.fileKey) || [];
    list.push(record);
    byFileKey.set(record.fileKey, list);
    byRemote.set(`${record.targetId}\u0000${record.remotePath}`, record);
  }
  return { byId, byFileKey, byRemote };
}

/** 同一目标同一远端路径上，我们记录的既有事实。 */
export function recordAtRemote(index, targetId, remotePath) {
  return index?.byRemote?.get(`${targetId}\u0000${normalizeRel(remotePath)}`) || null;
}

/**
 * 三态判定：这条内容能不能写到这个远端路径。
 * `write` 只在没有记录时给出；有记录且 hash 相同才是 `same`；
 * 记录本身是 conflict 时永远 conflict（不因为 hash 相同就放行）。
 */
export function verdictAtRemote(index, { targetId, remotePath, contentHash }) {
  const record = recordAtRemote(index, targetId, remotePath);
  if (!record) return { verdict: 'write', record: null };
  if (record.status === 'conflict') return { verdict: 'conflict', record };
  if (record.status === 'deleted' || record.status === 'missing') return { verdict: 'write', record };
  if (normalizeHash(record.contentHash) === normalizeHash(contentHash)) return { verdict: 'same', record };
  return { verdict: 'conflict', record };
}

/**
 * 派生远端 URL：与 server/webdav-upload.js 的 remoteFileUrl 同规则。
 * 只用于显示/点开，不写进记录。
 */
export function remoteUrlFor(entry, remotePath) {
  const base = String(entry?.url || '').replace(/[\\/]+$/, '');
  if (!base) return '';
  const clean = normalizeRel(remotePath);
  if (!clean) return '';
  let root = base;
  try {
    const parsed = new URL(base);
    const basePath = parsed.pathname.replace(/\/+$/, '');
    const remote = String(entry?.remotePath || '').trim().replace(/\\/g, '/').replace(/^\/?/, '/').replace(/\/+$/, '');
    if (remote && !(basePath === remote || basePath.endsWith(remote))) root = `${base}${remote}`;
  } catch {
    return '';
  }
  let prefix = '';
  try {
    const pathname = new URL(root).pathname.replace(/\/+$/, '');
    prefix = pathname.endsWith('/public') ? '' : '/public';
  } catch {
    return '';
  }
  const encoded = clean.split('/').map((part) => encodeURIComponent(part)).join('/');
  return `${root}${prefix}/${encoded}`;
}

/**
 * fileKey → 本机可读路径（`D:\Photos\a.jpg`）。拿不到卷映射时返回空串。
 * 只用于把副本记录贴回文件行，不参与持久化。
 */
export function hostPathForFileKey(fileKey, letters) {
  const text = String(fileKey || '');
  if (text.startsWith('local:')) {
    const rest = text.slice('local:'.length);
    const cut = rest.indexOf(':');
    return cut >= 0 ? rest.slice(cut + 1) : '';
  }
  if (!text.startsWith('vol:')) return '';
  const rest = text.slice('vol:'.length);
  const slash = rest.indexOf('/');
  if (slash < 0) return '';
  const volumeId = rest.slice(0, slash);
  const rel = rest.slice(slash + 1);
  const letter = letters?.get?.(volumeId);
  if (!letter) return '';
  return `${letter}:\\${rel.split('/').join('\\')}`;
}

export { stamp };

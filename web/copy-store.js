// 副本事实源：`/copies/<targetKey>/<年>/copies-<stamp>.json`。
//
// 一条 CopyRecord 只描述「某个文件内容，被写到某个目标的某个远端路径」这一事实。
// 远端路径只写一次：内容变了就是新的 bundle → 新的 remotePath，旧记录保留。
// 一批发布写一片，只新建不改写；读取时跨年枚举、按片名升序重放。
//
// 这里只放纯数据逻辑与自己算出来的派生值（url、本机可读路径），不碰 DOM。

import { appendShard, listShards, planShards, safeKey, shortHash, stamp, ufsTagKey } from './tags-sharded.js';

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
 * 发布用的 bundleKey：就是标签 key（`ufsTagKey(bundleId)`），只由 bundle 身份决定。
 *
 * 曾经在后面拼过 8 位清单摘要（`rel\0size\0mtime`），想让「内容变了」自动变成新目录。
 * 后果是：改一个文件、甚至只是 mtime 动一下，整包的 key 就变，
 * 几百个文件全部落到新一代目录、全部重传一遍，旧目录没人删——2026-12-06 那批
 * 303 个文件的两代目录就是这么来的。目录 = 目录身份，内容变化在原路径上更新，
 * 版本交给副本记录的 `contentHash`，不再进路径。
 */
export function bundleKeyFor(bundleId) {
  return ufsTagKey(bundleId);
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

export const COPY_STATUS = new Set(['active', 'skipped', 'linked', 'conflict', 'missing', 'deleted', 'failed']);

/** 还算「这份副本在」的状态：active 是我们写上去的，skipped 是远端/中转站本来就有同一内容。 */
export const COPY_LIVE_STATUS = new Set(['active', 'skipped']);

/**
 * 统计口径：`linked` 是「声明型副本」——按 UFS 快照 / 用户指认，远端已有一份，但没算内容 hash，
 * 因此不能和「已核对的落盘」混为一谈。统计要算它，判定/去重逻辑不认它。
 */
export const COPY_COUNT_STATUS = new Set(['active', 'skipped', 'linked']);

/** 这条记录算不算「一份副本」（含未核对的声明型）。 */
export function isCopyCounted(record) {
  return COPY_COUNT_STATUS.has(record?.status);
}

/** 声明型副本 id：不用 hash，按 (fileKey, targetId, remotePath) 三元组稳定。 */
export function declaredCopyId(fileKey, targetId, remotePath) {
  return `cp_decl_${sha1Hex(`${fileKey}\u0000${targetId}\u0000${normalizeRel(remotePath)}`).slice(0, 20)}`;
}

/**
 * 绑定一份「已经存在、但没法（或不愿）重算 hash」的远端副本：UFS 快照同名、手工指认的网盘文件。
 *
 * 和 makeCopyRecord 的区别只有一点：`contentHash` 可以为空，id 也不再是内容寻址。
 * 代价是它只是声明（`status: 'linked'`），核对通过后应另写一条 active/skipped 记录并让它退场。
 */
export function makeDeclaredCopyRecord(input = {}) {
  const fileKey = String(input.fileKey || '');
  const targetId = String(input.targetId || '');
  const remotePath = normalizeRel(input.remotePath);
  if (!fileKey || !targetId || !remotePath) return null;
  const record = {
    v: 1,
    kind: 'copy',
    id: declaredCopyId(fileKey, targetId, remotePath),
    fileKey,
    contentHash: '',
    declared: true,
    // 来历：`ufs` = 按 UFS 快照同名绑定；`manual` = 用户手工指认远端文件。
    source: String(input.source || 'manual'),
    size: Number(input.size) || 0,
    targetId,
    targetKind: String(input.targetKind || ''),
    remoteDir: remotePath.split('/').slice(0, -1).join('/'),
    remoteName: remotePath.split('/').pop() || '',
    remotePath,
    runId: '',
    publishedAt: Number(input.publishedAt) || Date.now(),
    status: 'linked',
    verifiedAt: 0,
    // 快照当时记下的 hash（如果有）：将来能比对时用它升级成 skipped/active。
    snapshotHash: normalizeHash(input.snapshotHash || ''),
  };
  return record;
}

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
  // 桶级封口：某月有 merged 片时只读它，跳过该月普通片（planShards 负责安全降级）。
  const shards = planShards(await listShards(connected, copiesDir(targetId))).kept;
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
 * 索引分三个维度建，各答各的问题，别互相借用。
 *
 * - `byId`（身份）：一份副本一行。同 id 取 `publishedAt` 新的为准；新记录缺 `share` 时沿用旧记录的
 *   ——补记的路径行不带链接，而链接是这份副本的取用方式，比路径代际活得久。
 * - `byFileKey`（文件）：fileKey → 这份文件的各份副本，长度就是**副本数**。
 *   一份副本不管落过几代路径都只算一次；判断「文件还在不在」看这里，不看某一条记录还在不在。
 * - `byRemote`（位置）：`targetId\0remotePath` → 这条路径上是什么，吃**全量**记录。
 *   去重丢掉的那条恰好是另一个路径坐标，用去重幸存者建位置索引，就会出现
 *   「路径上明明传过、账上说查不到」→ 下次发布判 `write` → 整包重传一遍
 *   （2026-12-06 那 303 个文件的两代目录就是这么来的）。
 *   同一条路径多条记录按 `publishedAt` 取新；`deleted` / `missing` 是这条路径的终点，不能被更早的 `active` 盖回来。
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

  // 第一趟：身份维度。同 id 只留一行，同刻按读入顺序后者为准。
  for (const record of list) {
    if (!record?.id) continue;
    const previous = byId.get(record.id);
    byId.set(record.id, previous ? pickCopyState(previous, record) : record);
  }
  // 第二趟：文件维度。只认去重后的一行，副本数才不会因为换过目录翻倍。
  for (const record of byId.values()) {
    const list = byFileKey.get(record.fileKey) || [];
    list.push(record);
    byFileKey.set(record.fileKey, list);
  }
  // 第三趟：位置维度。吃全量：每条路径都要留下「这里是什么」。
  for (const record of list) {
    if (!record?.id || !record.remotePath) continue;
    const key = `${record.targetId}\u0000${record.remotePath}`;
    const previous = byRemote.get(key);
    byRemote.set(key, previous ? pickPathState(previous, record) : record);
  }
  return { byId, byFileKey, byRemote };
}

/** 同一份副本（同 id）的两种记录：新的为准；新记录缺分享链接时，把旧的链接带过来。 */
function pickCopyState(previous, record) {
  const [newer, older] = Number(record.publishedAt) >= Number(previous.publishedAt)
    ? [record, previous]
    : [previous, record];
  if (newer.locator === 'share' || older.locator !== 'share') return newer;
  if (!older.share?.url) return newer;
  return { ...newer, locator: 'share', share: { ...older.share } };
}

/** 同一条远端路径上的两种记录：后写的为准；同一时刻，删掉的结论优先。 */
function pickPathState(previous, record) {
  const before = Number(previous.publishedAt) || 0;
  const now = Number(record.publishedAt) || 0;
  if (before !== now) return now > before ? record : previous;
  // 同一时刻：删掉/失效的结论优先，别让先读到的 active 把它盖回去。
  return COPY_LIVE_STATUS.has(record.status) ? previous : record;
}

/** 这份文件的全部副本（一份副本一行）。 */
export function copiesOfFile(index, fileKey) {
  return (index?.byFileKey?.get?.(fileKey) || []).filter(Boolean);
}

/** 还活着的副本数：为 0 才说明这份文件连副本都没了（路径上查不到只说明那段路径没记录）。 */
export function liveCopyCount(index, fileKey) {
  return copiesOfFile(index, fileKey).filter((record) => COPY_LIVE_STATUS.has(record.status)).length;
}

/** 同一目标同一远端路径上，我们记录的既有事实。 */
export function recordAtRemote(index, targetId, remotePath) {
  return index?.byRemote?.get(`${targetId}\u0000${normalizeRel(remotePath)}`) || null;
}

/**
 * 能不能往这个远端路径写。
 * `write`：没有记录，直接写；
 * `same`：记录里就是这份内容，跳过；
 * `update`：同一条远端路径、同一个源文件（fileKey 相同）、内容不同——同一份副本的新内容，原地覆盖；
 * `conflict`：路径被别的文件占着，或记录本身是 conflict，拒绝覆盖。
 */
export function verdictAtRemote(index, { targetId, remotePath, contentHash, fileKey = '' }) {
  const record = recordAtRemote(index, targetId, remotePath);
  if (!record) return { verdict: 'write', record: null };
  if (record.status === 'conflict') return { verdict: 'conflict', record };
  if (record.status === 'deleted' || record.status === 'missing') return { verdict: 'write', record };
  if (normalizeHash(record.contentHash) === normalizeHash(contentHash)) return { verdict: 'same', record };
  // 路径由 (年, bundleId, rel) 唯一决定：同路径同 fileKey 就是同一份文件换了内容。
  if (fileKey && String(record.fileKey || '') === String(fileKey)) return { verdict: 'update', record };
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

/**
 * 每片账的清单：属于哪个目标、几条记录、有没有被后来的一片整片取代。
 *
 * 为什么需要：`bundleKeyFor` 曾经把清单摘要写进目录名，清单一变就换目录，
 * 同一份内容会在两代目录里各记一条。那些按「同 id 留最新」看是同一份副本，
 * 但两条记录的**远端路径不同**，各自都是「这条路径上有一份」的事实，不能整片删。
 * 只有同目标、同 id、同路径上被后写的重复陈述才算可以清掉。
 */
export async function readCopyShardInventory(connected) {
  if (!connected?.fp) return { shards: [], superseded: [] };
  const targets = await listCopyTargets(connected);
  const shards = [];
  for (const target of targets) {
    const list = await listShards(connected, copiesDir(target));
    for (const shard of list) {
      const doc = shard.doc || {};
      const records = Array.isArray(doc.records) ? doc.records.filter(Boolean) : [];
      const shardAt = Number(doc.at) || 0;
      shards.push({
        target,
        path: shard.path,
        name: shard.name,
        at: shardAt,
        records: records.length,
        items: records.map((record) => ({
          id: String(record?.id || ''),
          at: Number(record?.publishedAt) || shardAt,
          remotePath: normalizeRel(record?.remotePath),
        })),
      });
    }
  }
  return { shards, superseded: planSupersededShards(shards) };
}

/**
 * 纯函数：整片都被别的片取代的分片。
 *
 * 判据：这片里每条带 id 的记录，在**同一个目标、同一条远端路径**的别处都存在同 id、
 * 时间更晚的记录。一条对不上就不算——半片还有用，删了就是丢事实；
 * 换过目录代际的那些更不算：它们记的是另一条路径上的副本，删了这段路径就查不回来了；
 * 跨目标也不算（同一个 id 落到两个目标就是两份真的副本，谁都不能替谁作证）。
 */
export function planSupersededShards(shards = []) {
  const keyOf = (shard, item) => `${shard?.target || ''}\u0000${item.id}\u0000${normalizeRel(item.remotePath || '')}`;
  const newest = new Map();
  for (const shard of Array.isArray(shards) ? shards : []) {
    for (const item of Array.isArray(shard?.items) ? shard.items : []) {
      if (!item?.id) continue;
      const key = keyOf(shard, item);
      const previous = newest.get(key);
      if (!previous || item.at > previous.at) newest.set(key, { at: item.at, path: shard.path });
    }
  }
  const out = [];
  for (const shard of Array.isArray(shards) ? shards : []) {
    const items = (Array.isArray(shard?.items) ? shard.items : []).filter((item) => item?.id);
    if (!items.length) continue;
    const sources = new Set();
    let covered = true;
    for (const item of items) {
      const best = newest.get(keyOf(shard, item));
      if (!best || best.path === shard.path || best.at <= item.at) {
        covered = false;
        break;
      }
      sources.add(best.path);
    }
    if (!covered) continue;
    out.push({
      target: shard.target,
      path: shard.path,
      name: shard.name,
      records: shard.records,
      supersededBy: sources.size === 1 ? [...sources][0] : `${sources.size} 个更新的分片`,
    });
  }
  return out;
}

/**
 * 删掉一整片账。
 *
 * 只做普通文件删除：数据同步组自己会写墓碑、把删除同步出去，
 * 不要去动 `.mtime` sidecar 之类的细节——手工补反而会把状态弄拧。
 */
export async function deleteCopyShard(connected, shardPath) {
  if (!connected?.fp) throw new Error('数据同步组尚未就绪');
  const path = String(shardPath || '');
  if (!path.startsWith(`${COPIES_ROOT}/`) || path.includes('..') || path.includes('\\')) {
    throw new Error('只能删 copies/ 下的分片');
  }
  await connected.fp.unlink(connected.pathFor(path));
  return path;
}

export { stamp };

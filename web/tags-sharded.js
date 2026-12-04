// 按年分片、只追加不覆盖的标签/状态片读写工具。
//
// 片路径：<类别>/<身份>/<年>/<前缀>-<YYYYMMDD-HHMMSS>-<6位十六进制>.json
// 读取：跨年目录枚举 → 按片名升序 → 重放事件片；旧整表片先作为基线。
// 排序不依赖本机时钟、文件系统 mtime 或片内字段，片名本身就是确定性键。

const YEAR_RE = /^\d{4}$/;
const JSON_RE = /\.json$/i;

function pad(value, size = 2) {
  return String(value).padStart(size, '0');
}

/** 32 位 FNV-1a → base36，与 onenav ufsTree.ts:shortHash 逐字一致。 */
export function shortHash(value) {
  const raw = String(value || '');
  let h = 0x811c9dc5;
  for (let i = 0; i < raw.length; i += 1) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/** /ufs-tags/<key>.json 的 key，与 onenav ufsTree.ts:ufsTagKey 逐字一致。 */
export function ufsTagKey(bundleId) {
  const raw = String(bundleId || 'unknown');
  const safe = raw
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return `${safe || 'bundle'}-${shortHash(raw)}`;
}

export function safeKey(value) {
  return String(value || '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120) || 'unknown';
}

export function ufsTagsDir(bundleId) {
  return `ufs-tags/${ufsTagKey(bundleId)}`;
}

/**
 * 网盘标签的命名空间键。
 *
 * 网盘登记名可以是中文，而 safeKey 只保留 [A-Za-z0-9._-]，纯中文名会被压成同一个
 * `unknown`，两个网盘就共用一套标签——发布时「所有 public_target 都发布」会把文件
 * 传到错误的网盘。这里在「净化结果丢了信息」时追加原名短哈希（与 ufsTagKey 同口径）；
 * 纯 ASCII 安全名保持原路径，已有标签不用迁移。
 */
export function netDriveKey(dir) {
  const raw = String(dir || '');
  const clean = safeKey(raw);
  return clean === raw ? clean : `${clean}-${shortHash(raw)}`;
}

export function netDriveTagsDir(dir) {
  return `net-drive-tags/${netDriveKey(dir)}`;
}

/**
 * 加哈希之前的旧目录，仅供排查/一次性迁移使用，读取路径不再引用它。
 *
 * 有意不做自动兜底：旧目录里 oracle 名（中文名）全塌进同一个 `unknown/`，无法判断
 * 某一片属于哪个网盘。把别人的 public_target 读过来会让发布扇出到错误目标，比丢掉
 * 一次旧标签更糟。受影响的网盘重新点一次按钮即可，现有 ASCII 名路径完全不变。
 */
export function netDriveTagsDirLegacy(dir) {
  return `net-drive-tags/${safeKey(dir)}`;
}

export function fileTagsDir(volumeId) {
  return `file-tags/${safeKey(volumeId)}`;
}

/**
 * 卷自身标签的命名空间（2026-12-04 新增）。
 *
 * 与 file-tags 的分工：file-tags 存「卷内路径」的标签，volume-tags 存「卷本身」的标签，
 * 同一个卷两个目录同时存在，互不覆盖。
 *
 * 键用 netDriveKey（净化 + 条件哈希）：volumeId 含 `:` 时（如 `Richard::C`）不会被压成
 * 同一个目录。新空间没有历史数据，不用背 safeKey 的塌陷包袱。
 */
export function volumeTagsDir(volumeId) {
  return `volume-tags/${netDriveKey(volumeId)}`;
}

/** 读卷根标签，投影响成纯数组，调用方不用关心 rel。 */
export async function readVolumeTags(connected, volumeId) {
  const shards = await listShards(connected, volumeTagsDir(volumeId));
  return replayUfsTags(shards).get('') || [];
}

/**
 * 写卷根标签：整组替换，diff 成一片事件追加，不改旧片。
 * tags 为空时写 remove，与重放语义一致（不留下空数组键）。
 */
export async function setVolumeTags(connected, volumeId, tags, options = {}) {
  const clean = [];
  const seen = new Set();
  for (const tag of Array.isArray(tags) ? tags : []) {
    const value = String(tag ?? '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    clean.push(value);
  }
  const capped = clean.slice(0, 8);
  return appendShard(connected, volumeTagsDir(volumeId), 'tags', {
    version: 2,
    kind: 'volume-tags',
    at: options.at ?? Date.now(),
    host: options.host || 'zip-browser',
    volumeId,
    events: [capped.length
      ? { op: 'set', rel: '', tags: capped }
      : { op: 'remove', rel: '' }],
  }, options);
}

export function stamp(now = Date.now(), random = Math.random()) {
  const date = new Date(now);
  const time = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-`
    + `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  const rand = Math.floor(random * 0xffffff).toString(16).padStart(6, '0');
  return `${time}-${rand}`;
}

async function entries(connected, dir) {
  const { fp, pathFor } = connected;
  const names = await fp.readdir(pathFor(dir)).catch(() => []);
  return names.map(String);
}

/** 跨年目录枚举所有片，按片名升序返回 {name, path, doc}。 */
export async function listShards(connected, baseDir) {
  const years = (await entries(connected, baseDir)).filter((name) => YEAR_RE.test(name)).sort();
  const out = [];
  for (const year of years) {
    const dir = `${baseDir}/${year}`;
    const names = (await entries(connected, dir)).filter((name) => JSON_RE.test(name));
    for (const name of names) {
      let doc = null;
      try {
        doc = JSON.parse(await connected.fp.readFile(connected.pathFor(`${dir}/${name}`), 'utf8'));
      } catch {
        continue;
      }
      if (doc && typeof doc === 'object') out.push({ name, path: `${dir}/${name}`, doc });
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
  return out;
}

/** 追加一片；只新建，不修改已有片。 */
export async function appendShard(connected, baseDir, prefix, doc, options = {}) {
  const now = options.at ?? Date.now();
  const dir = `${baseDir}/${new Date(now).getFullYear()}`;
  const path = `${dir}/${prefix}-${stamp(now, options.random)}.json`;
  const { fp, pathFor } = connected;
  await fp.mkdir(pathFor(dir), { recursive: true }).catch(() => {});
  await fp.writeFile(pathFor(path), `${JSON.stringify(doc, null, 2)}\n`);
  return path;
}

function asTags(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
}

/**
 * 重放 UFS 节点标签：旧整表片 {tags:{rel:[...]}} 作基线，新事件片按序覆盖。
 * 返回 Map<rel, string[]>，根节点 rel 为空串。
 */
export function replayUfsTags(shards) {
  const tags = new Map();
  for (const shard of shards) {
    const doc = shard.doc;
    if (doc.tags && !Array.isArray(doc.events)) {
      for (const [rel, list] of Object.entries(doc.tags)) tags.set(rel, asTags(list));
      continue;
    }
    for (const event of Array.isArray(doc.events) ? doc.events : []) {
      const rel = String(event?.rel ?? '');
      if (event?.op === 'remove') tags.delete(rel);
      else if (event?.op === 'set') tags.set(rel, asTags(event.tags));
    }
  }
  return tags;
}

/** 重放网盘标签：旧数组片作基线，新事件片按序覆盖。返回 Set<string>。 */
export function replayNetDriveTags(shards) {
  const tags = new Set();
  for (const shard of shards) {
    const doc = shard.doc;
    if (Array.isArray(doc.tags) && !Array.isArray(doc.events)) {
      for (const tag of doc.tags) if (typeof tag === 'string') tags.add(tag);
      continue;
    }
    for (const event of Array.isArray(doc.events) ? doc.events : []) {
      const tag = String(event?.tag || '');
      if (!tag) continue;
      if (event.op === 'remove') tags.delete(tag);
      else if (event.op === 'set') tags.add(tag);
    }
  }
  return tags;
}

export async function readUfsTags(connected, bundleId) {
  const key = ufsTagKey(bundleId);
  const shards = [];
  // onenav 目前仍写旧单片 ufs-tags/<key>.json，必须作为基线读入，
  // 否则它打的 public 标签在发布侧完全看不见。
  const legacyPath = `ufs-tags/${key}.json`;
  try {
    const doc = JSON.parse(await connected.fp.readFile(connected.pathFor(legacyPath), 'utf8'));
    if (doc && typeof doc === 'object') shards.push({ name: '0000-legacy.json', path: legacyPath, doc });
  } catch { /* 旧片不存在属正常 */ }
  shards.push(...await listShards(connected, ufsTagsDir(bundleId)));
  shards.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
  return replayUfsTags(shards);
}

/**
 * 给 UFS 节点打/改标签：整表写回 diff 成事件片追加，不改旧片。
 * rel 为 bundle 内相对路径（根节点为空串），标签大小写原样保留。
 * 标签变空时用 op:'remove'，与重放语义一致（不留下空数组键）。
 */
export async function setUfsNodeTags(connected, bundleId, rel, tags, options = {}) {
  return setUfsNodesTags(connected, bundleId, [{ rel, tags }], options);
}

/**
 * 批量写节点标签：把多个 {rel, tags} 收进一片事件片。
 * 用于过滤结果勾选后一次性打标签，避免选中 N 个节点就写 N 片。
 * 同一 rel 出现多次时按传入顺序重放，最后一条生效；tags 为空写出 remove 事件。
 */
export async function setUfsNodesTags(connected, bundleId, changes, options = {}) {
  const events = [];
  for (const change of Array.isArray(changes) ? changes : []) {
    const rel = String(change?.rel ?? '');
    const cleanTags = [];
    const seen = new Set();
    for (const tag of Array.isArray(change?.tags) ? change.tags : []) {
      const value = String(tag ?? '').trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      cleanTags.push(value);
    }
    events.push(cleanTags.length
      ? { op: 'set', rel, tags: cleanTags }
      : { op: 'remove', rel });
  }
  if (!events.length) return null;
  return appendShard(connected, ufsTagsDir(bundleId), 'tags', {
    version: 1,
    at: options.at ?? Date.now(),
    host: options.host || 'zip-browser',
    bundleId,
    events,
  }, options);
}

export async function readNetDriveTags(connected, dir) {
  return replayNetDriveTags(await listShards(connected, netDriveTagsDir(dir)));
}

/** 给网盘打/取消一个标签：追加一片，不修改旧片。 */
export async function setNetDriveTag(connected, dir, tag, enabled, options = {}) {
  return appendShard(connected, netDriveTagsDir(dir), 'tags', {
    version: 1,
    at: options.at ?? Date.now(),
    host: options.host || 'pc',
    events: [{ op: enabled ? 'set' : 'remove', tag: String(tag) }],
  }, options);
}

/**
 * 整组替换网盘标签：先读现状，只把差异写成一片事件，不动旧片。
 *
 * 与 setVolumeTags 对称。不改重放器、不引入 reset 操作，所以旧片和 oneNAV 侧
 * 都不受影响；代价是多一次读，标签数量很小。
 * 无变化时不写片，避免空片堆积。
 */
export async function setNetDriveTags(connected, dir, tags, options = {}) {
  const clean = [];
  const seen = new Set();
  for (const tag of Array.isArray(tags) ? tags : []) {
    const value = String(tag ?? '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    clean.push(value);
  }
  const capped = clean.slice(0, 8);
  const prev = await readNetDriveTags(connected, dir);
  const events = [];
  for (const tag of capped) if (!prev.has(tag)) events.push({ op: 'set', tag });
  for (const tag of prev) if (!capped.includes(tag)) events.push({ op: 'remove', tag });
  if (!events.length) return null;
  return appendShard(connected, netDriveTagsDir(dir), 'tags', {
    version: 1,
    at: options.at ?? Date.now(),
    host: options.host || 'pc',
    events,
  }, options);
}

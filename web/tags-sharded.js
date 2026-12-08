// 按年分片、只追加不覆盖的标签/状态片读写工具。
//
// 片路径：<类别>/<身份>/<年>/<前缀>-<YYYYMMDD-HHMMSS>-<6位十六进制>.json
// 读取：跨年目录枚举 → 按片名升序 → 重放事件片；旧整表片先作为基线。
// 排序不依赖本机时钟、文件系统 mtime 或片内字段，片名本身就是确定性键。

import {
  fileTagPath,
  fileTagsShardDir,
  fileTagsDir,
  netDriveKey,
  netDriveTagsDir,
  netDriveTagsDirLegacy,
  safeKey,
  shortHash,
  ufsTagKey,
  ufsTagsDir,
  ufsTagsLegacyPath,
  volumeTagsDir,
} from './tags/paths.js';

export {
  fileTagPath,
  fileTagsShardDir,
  fileTagsDir,
  netDriveKey,
  netDriveTagsDir,
  netDriveTagsDirLegacy,
  safeKey,
  shortHash,
  ufsTagKey,
  ufsTagsDir,
  ufsTagsLegacyPath,
  volumeTagsDir,
};

const YEAR_RE = /^\d{4}$/;
const JSON_RE = /\.json$/i;

function pad(value, size = 2) {
  return String(value).padStart(size, '0');
}

/** 片内最新事件时间；旧整表 / 旧单片没有 at 时返回空串。 */
function lastUpdatedAt(shards) {
  let at = 0;
  for (const shard of shards) {
    const value = Number(shard?.doc?.at || 0);
    if (value > at) at = value;
    for (const event of Array.isArray(shard?.doc?.events) ? shard.doc.events : []) {
      const eventAt = Number(event?.at || 0);
      if (eventAt > at) at = eventAt;
    }
  }
  return at ? new Date(at).toISOString() : '';
}

/**
 * 卷根标签的完整状态：tags / found / updatedAt。
 * `found=true` 包括最后一片是 remove 的情况，调用方不能把空数组当成「从没写过」。
 */
export async function readVolumeTagState(connected, volumeId) {
  const shards = await listShards(connected, volumeTagsDir(volumeId));
  if (!shards.length) return { tags: [], found: false, updatedAt: '', shards };
  return {
    tags: replayUfsTags(shards).get('') || [],
    found: true,
    updatedAt: lastUpdatedAt(shards),
    shards,
  };
}

/** 读卷根标签，投影响成纯数组，调用方不用关心 rel。 */
export async function readVolumeTags(connected, volumeId) {
  return readVolumeTagState(connected, volumeId).then((state) => state.tags);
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
      const rel = String(event?.key ?? event?.rel ?? '');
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

export async function readUfsTagState(connected, bundleId) {
  const shards = [];
  // onenav 目前仍写旧单片 ufs-tags/<key>.json，必须作为基线读入，
  // 否则它打的 public 标签在发布侧完全看不见。
  const legacyPath = ufsTagsLegacyPath(bundleId);
  try {
    const doc = JSON.parse(await connected.fp.readFile(connected.pathFor(legacyPath), 'utf8'));
    if (doc && typeof doc === 'object') shards.push({ name: '0000-legacy.json', path: legacyPath, doc });
  } catch { /* 旧片不存在属正常 */ }
  shards.push(...await listShards(connected, ufsTagsDir(bundleId)));
  shards.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
  if (!shards.length) return { tags: new Map(), found: false, updatedAt: '', shards };
  return {
    tags: replayUfsTags(shards),
    found: true,
    updatedAt: lastUpdatedAt(shards),
    shards,
  };
}

export async function readUfsTags(connected, bundleId) {
  return readUfsTagState(connected, bundleId).then((state) => state.tags);
}

/**
 * 文件 / zip 条目标签的完整状态。
 * 旧整表 `file-tags/<volumeKey>.json` 先作基线，新片按年叠加。
 */
export async function readFileTagState(connected, volumeKey) {
  const shards = [];
  const legacyPath = fileTagPath(volumeKey);
  try {
    const doc = JSON.parse(await connected.fp.readFile(connected.pathFor(legacyPath), 'utf8'));
    if (doc && typeof doc === 'object') shards.push({ name: '0000-legacy.json', path: legacyPath, doc });
  } catch { /* 旧整表不存在属正常 */ }
  shards.push(...await listShards(connected, fileTagsShardDir(volumeKey)));
  shards.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
  if (!shards.length) return { tags: new Map(), found: false, updatedAt: '', shards };
  return {
    tags: replayUfsTags(shards),
    found: true,
    updatedAt: lastUpdatedAt(shards),
    shards,
  };
}

export async function readFileTags(connected, volumeKey) {
  return readFileTagState(connected, volumeKey).then((state) => state.tags);
}

/**
 * 批量写文件标签：一次保存收进一片事件，不改旧片。
 * 标签为空时写 remove；rel 为空串表示卷根（正常文件标签不会用）。
 */
export async function setFileTags(connected, volumeKey, changes, options = {}) {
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
      ? { op: 'set', key: rel, tags: cleanTags }
      : { op: 'remove', key: rel });
  }
  if (!events.length) return null;
  return appendShard(connected, fileTagsShardDir(volumeKey), 'tags', {
    version: 2,
    kind: 'file-tags',
    at: options.at ?? Date.now(),
    host: options.host || 'zip-browser',
    volumeId: volumeKey,
    events,
  }, options);
}

export async function setFileTag(connected, volumeKey, rel, tags, options = {}) {
  return setFileTags(connected, volumeKey, [{ rel, tags }], options);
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

/** 网盘标签的完整状态。 */
export async function readNetDriveTagState(connected, dir) {
  const shards = await listShards(connected, netDriveTagsDir(dir));
  if (!shards.length) return { tags: new Set(), found: false, updatedAt: '', shards };
  return {
    tags: replayNetDriveTags(shards),
    found: true,
    updatedAt: lastUpdatedAt(shards),
    shards,
  };
}

export async function readNetDriveTags(connected, dir) {
  return readNetDriveTagState(connected, dir).then((state) => state.tags);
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

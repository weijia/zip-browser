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
const MONTH_RE = /^\d{2}$/;
const PERIOD_RE = /^\d{4}-\d{2}$/;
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
  const all = await listShards(connected, volumeTagsDir(volumeId));
  const plan = planShards(all);
  if (!plan.kept.length) return { tags: [], found: false, updatedAt: '', shards: plan.kept, sealedPeriods: plan.sealedPeriods, anomalies: plan.anomalies };
  return {
    tags: replayUfsTags(plan.kept).get('') || [],
    found: true,
    updatedAt: lastUpdatedAt(plan.kept),
    shards: plan.kept,
    sealedPeriods: plan.sealedPeriods,
    anomalies: plan.anomalies,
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

async function readShard(connected, path) {
  try {
    const doc = JSON.parse(await connected.fp.readFile(connected.pathFor(path), 'utf8'));
    if (!doc || typeof doc !== 'object') return null;
    return { name: path.slice(path.lastIndexOf('/') + 1), path, doc };
  } catch {
    return null;
  }
}

const byShardName = (a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path);

/**
 * 跨年（以及年下的月）目录枚举所有片，按片名升序返回 {name, path, doc}。
 *
 * 月目录是可选的物理分桶：老片仍平铺在 `<baseDir>/<年>/` 下，新片可能落在
 * `<baseDir>/<年>/<月>/`。两者必须一起收进来，否则新片写了也读不到（静默丢标签）。
 * 排序只按片名——片名里带完整 `YYYYMMDD-HHMMSS`，所以平铺片与月片能自然交错；
 * 按路径排会把 `2026/tags-a.json` 排到 `2026/12/tags-b.json` 之后。
 */
export async function listShards(connected, baseDir) {
  const years = (await entries(connected, baseDir)).filter((name) => YEAR_RE.test(name)).sort();
  const out = [];
  for (const year of years) {
    const yearDir = `${baseDir}/${year}`;
    for (const name of await entries(connected, yearDir)) {
      if (MONTH_RE.test(name)) {
        const monthDir = `${yearDir}/${name}`;
        for (const file of (await entries(connected, monthDir)).filter((n) => JSON_RE.test(n))) {
          const shard = await readShard(connected, `${monthDir}/${file}`);
          if (shard) out.push(shard);
        }
        continue;
      }
      if (!JSON_RE.test(name)) continue;
      const shard = await readShard(connected, `${yearDir}/${name}`);
      if (shard) out.push(shard);
    }
  }
  out.sort(byShardName);
  return out;
}

/**
 * 追加一片；只新建，不修改已有片。
 *
 * `options.monthly`：写进 `<年>/<月>/`（高频小写入用，控制单目录文件数）；
 * `options.dir`：显式指定相对 baseDir 的目录（封口片要落回被封的那个月）。
 */
export async function appendShard(connected, baseDir, prefix, doc, options = {}) {
  const now = options.at ?? Date.now();
  const date = new Date(now);
  const year = date.getFullYear();
  let dir = `${baseDir}/${year}`;
  if (options.dir) dir = `${baseDir}/${options.dir}`;
  else if (options.monthly) dir = `${baseDir}/${year}/${pad(date.getMonth() + 1)}`;
  const path = `${dir}/${prefix}-${stamp(now, options.random)}.json`;
  const { fp, pathFor } = connected;
  await fp.mkdir(pathFor(dir), { recursive: true }).catch(() => {});
  await fp.writeFile(pathFor(path), `${JSON.stringify(doc, null, 2)}\n`);
  return path;
}

const PERIOD_IN_NAME = /(\d{4})(\d{2})\d{2}-\d{6}-/;
const PERIOD_IN_PATH = /(?:^|\/)(\d{4})\/(\d{2})\//;

/** 片属于哪个月（`YYYY-MM`）；封口片优先取片内 `period`。取不到返回空串（不参与封口）。 */
export function shardPeriod(shard) {
  const period = String(shard?.doc?.period || '');
  if (PERIOD_RE.test(period)) return period;
  const inName = PERIOD_IN_NAME.exec(String(shard?.name || ''));
  if (inName) return `${inName[1]}-${inName[2]}`;
  const inPath = PERIOD_IN_PATH.exec(String(shard?.path || ''));
  if (inPath) return `${inPath[1]}-${inPath[2]}`;
  return '';
}

/**
 * 桶级封口裁剪：某个月存在 `merged` 片时，只读它，跳过该月其余普通片。
 *
 * 安全阀：封口片用 `sealed: [片名...]` 声明自己收了哪些片。若该月里出现**没被声明**
 * 的普通片（有端离线很久才写旧数据，片名可能早于封口时间，不能靠时间比较），
 * 这一桶**降级全读**并记 `anomaly`——宁可多读，不静默丢事件。
 * 取不到月份的片（旧整表基线等）永不被跳过。
 */
export function planShards(shards = []) {
  const list = (Array.isArray(shards) ? shards : []).filter(Boolean);
  const sealedByPeriod = new Map();
  for (const shard of list) {
    if (shard?.doc?.merged !== true) continue;
    const period = shardPeriod(shard);
    if (!period) continue;
    const previous = sealedByPeriod.get(period);
    if (!previous || String(shard.name) > String(previous.name)) sealedByPeriod.set(period, shard);
  }

  const skipped = new Set();
  const anomalies = [];
  for (const [period, sealed] of sealedByPeriod) {
    const samePeriod = list.filter((shard) => shardPeriod(shard) === period && shard !== sealed);
    const declared = Array.isArray(sealed.doc?.sealed)
      ? new Set(sealed.doc.sealed.map(String))
      : null;
    const extra = samePeriod.filter((shard) => shard.doc?.merged !== true
      && declared
      && !declared.has(String(shard.name)));
    if (extra.length) {
      anomalies.push({ period, reason: 'late-shard', sealed: sealed.path, shards: extra.map((shard) => shard.path) });
      continue;
    }
    for (const shard of samePeriod) skipped.add(shard.path);
  }

  const anomalyPeriods = new Set(anomalies.map((item) => item.period));
  const kept = list
    .filter((shard) => !skipped.has(shard.path))
    .filter((shard) => shard.doc?.merged !== true || !anomalyPeriods.has(shardPeriod(shard)))
    .sort(byShardName);
  return {
    kept,
    skipped: list.filter((shard) => skipped.has(shard.path)),
    sealedPeriods: [...sealedByPeriod.keys()].filter((period) => !anomalyPeriods.has(period)).sort(),
    anomalies,
  };
}

/**
 * 能不能封这个月：只封「当前月 - 2」及更早的整月。
 * 判定用月份算术（不用墙钟差值），两端算出的边界才一致。
 */
export function isSealablePeriod(period, now = Date.now()) {
  if (!PERIOD_RE.test(String(period || ''))) return false;
  const [year, month] = String(period).split('-').map(Number);
  const date = new Date(now);
  const target = year * 12 + (month - 1);
  const cutoff = date.getFullYear() * 12 + (date.getMonth() + 1 - 1) - 2;
  return target <= cutoff;
}

/**
 * 封口一个整月：把该月所有普通片合成一个 `merged` 片。
 *
 * **纯追加**：只写新片，不删任何旧片（读侧靠 `planShards` 跳过）。
 * 旧片删除是另一个独立动作，不在这里做。
 */
export async function sealPeriod(connected, baseDir, period, options = {}) {
  const now = options.at ?? Date.now();
  if (!options.force && !isSealablePeriod(period, now)) {
    throw new Error(`该月份尚未封口：${period}；只允许封当前月前两个月及更早的整月`);
  }
  const shards = await listShards(connected, baseDir);
  const inPeriod = shards.filter((shard) => shardPeriod(shard) === period);
  if (!inPeriod.length) return { ok: false, reason: 'empty', period, path: '' };
  const existing = inPeriod.find((shard) => shard.doc?.merged === true);
  if (existing && !options.force) return { ok: false, reason: 'already-sealed', period, path: existing.path };

  const plain = inPeriod.filter((shard) => shard.doc?.merged !== true);
  if (!plain.length && !existing) return { ok: false, reason: 'empty', period, path: '' };

  // 重封（force）时：已封过的片可能已被 reclaim 删掉，所以以旧封口片内容为底，
  // 只再收编「不在它 sealed 清单里」的普通片（清单外的就是封口后才补写的）。
  const previousSealed = Array.isArray(existing?.doc?.sealed) ? existing.doc.sealed.map(String) : [];
  const incoming = existing
    ? plain.filter((shard) => !previousSealed.includes(String(shard.name)))
    : plain;

  const contentOf = (doc, kind) => {
    if (kind === 'records') return Array.isArray(doc?.records) ? doc.records : null;
    return Array.isArray(doc?.events) ? doc.events : null;
  };
  const useRecords = [...(existing ? [existing] : []), ...incoming]
    .every((shard) => contentOf(shard.doc, 'records'));
  const useEvents = !useRecords && [...(existing ? [existing] : []), ...incoming]
    .every((shard) => contentOf(shard.doc, 'events'));
  if (!useRecords && !useEvents) {
    return { ok: false, reason: 'mixed-shards', period, path: '', shards: [...(existing ? [existing] : []), ...incoming].map((shard) => shard.path) };
  }

  const merged = {
    v: 1,
    merged: true,
    period,
    at: now,
    host: options.host || 'zip-browser',
    kind: options.kind || existing?.doc?.kind || incoming[0]?.doc?.kind || 'shard',
  };
  const ordered = [...(existing ? [existing] : []), ...incoming];
  if (useRecords) merged.records = ordered.flatMap((shard) => shard.doc.records);
  else merged.events = ordered.flatMap((shard) => (Array.isArray(shard.doc.events) ? shard.doc.events : []));
  merged.sealed = [...new Set([...previousSealed, ...incoming.map((shard) => String(shard.name))])].sort();

  const [year, month] = period.split('-');
  const dir = ordered.some((shard) => shard.path.includes(`/${year}/${month}/`)) ? `${year}/${month}` : year;
  const path = await appendShard(connected, baseDir, 'merged', merged, {
    at: now,
    dir,
    random: options.random,
  });
  return { ok: true, period, path, shards: ordered.length, records: merged.records?.length || 0, events: merged.events?.length || 0 };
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
  const plan = planShards(shards);
  if (!plan.kept.length) return { tags: new Map(), found: false, updatedAt: '', shards: plan.kept, sealedPeriods: plan.sealedPeriods, anomalies: plan.anomalies };
  return {
    tags: replayUfsTags(plan.kept),
    found: true,
    updatedAt: lastUpdatedAt(plan.kept),
    shards: plan.kept,
    sealedPeriods: plan.sealedPeriods,
    anomalies: plan.anomalies,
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
  const plan = planShards(shards);
  if (!plan.kept.length) return { tags: new Map(), found: false, updatedAt: '', shards: plan.kept, sealedPeriods: plan.sealedPeriods, anomalies: plan.anomalies };
  return {
    tags: replayUfsTags(plan.kept),
    found: true,
    updatedAt: lastUpdatedAt(plan.kept),
    shards: plan.kept,
    sealedPeriods: plan.sealedPeriods,
    anomalies: plan.anomalies,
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
  }, { ...options, monthly: true });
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
  }, { ...options, monthly: true });
}

/** 网盘标签的完整状态。 */
export async function readNetDriveTagState(connected, dir) {
  const plan = planShards(await listShards(connected, netDriveTagsDir(dir)));
  if (!plan.kept.length) return { tags: new Set(), found: false, updatedAt: '', shards: plan.kept, sealedPeriods: plan.sealedPeriods, anomalies: plan.anomalies };
  return {
    tags: replayNetDriveTags(plan.kept),
    found: true,
    updatedAt: lastUpdatedAt(plan.kept),
    shards: plan.kept,
    sealedPeriods: plan.sealedPeriods,
    anomalies: plan.anomalies,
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

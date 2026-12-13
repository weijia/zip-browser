// /ufs/ 快照按「来源卷」汇总：让主机磁盘管理能说清「这个卷有几份 UFS 副本、覆盖多少文件」。
//
// 数据来源只有 bundle 的第一行 meta（readBundleMeta 只读头 16KB），不读节点：
//   source  { kind:'volume', volumeId, rel, path }  ← 从卷加进来的
//           { kind:'local', path }                  ← 旧格式 / 从本机路径加进来的
//   summary { dirs, files, size, partial, ... }     ← 采集时写好的统计
//
// 归属按可信度从高到低：卷 ID 精确相等 → 本机路径的盘符（再由调用方经 /api/hostinfo 映射到卷）。
// 都对不上的记进 unknown，不编一个卷挂上去。

import { listBundleYears, listBundles } from './ufs-store.js';

/** 同一批 bundle 的汇总结果缓存多久：页面反复重画时不至于每次把几百份头都读一遍。 */
export const UFS_VOLUME_STATS_TTL_MS = 60_000;

const lower = (value) => String(value ?? '').trim().toLowerCase();
const bareVol = (value) => String(value ?? '').replace(/^vol:/, '').trim();

/** `C:\codes\...` → `c:`；不是盘符开头的路径返回空串。 */
export function driveOfPath(path) {
  const match = /^\s*([A-Za-z]):[\\/]/.exec(String(path || ''));
  return match ? `${match[1].toLowerCase()}:` : '';
}

function emptyBucket() {
  return { bundles: 0, files: 0, dirs: 0, sizeBytes: 0, latestAt: 0, partial: false, origins: [], volumeId: '' };
}

function addBundle(map, key, meta, { volumeId = '' } = {}) {
  if (!key) return;
  let row = map.get(key);
  if (!row) {
    row = emptyBucket();
    map.set(key, row);
  }
  // 保留第一次看到的原始大小写：卷 ID 是给用户看的，别在这里改成小写。
  if (!row.volumeId && volumeId) row.volumeId = String(volumeId);
  const summary = meta?.summary || {};
  row.bundles += 1;
  row.files += Number(summary.files) || 0;
  row.dirs += Number(summary.dirs) || 0;
  row.sizeBytes += Number(summary.size) || 0;
  if (summary.partial) row.partial = true;
  const at = Number(meta?.addedAt) || 0;
  if (at > row.latestAt) row.latestAt = at;
  const origin = String(meta?.source?.path || '').trim();
  if (origin && !row.origins.includes(origin)) row.origins.push(origin);
}

/**
 * 纯函数：bundle meta 列表 → 按卷 / 按盘符 / 未归属三份汇总。
 *
 * @param {Array} bundles listBundles() 的产出（每项带 source 与 summary）
 * @returns {{byVolume: Map<string, object>, byDrive: Map<string, object>, unknown: object, totals: object}}
 */
export function aggregateUfsBundles(bundles = []) {
  const byVolume = new Map();
  const byDrive = new Map();
  const unknown = { bundles: 0, files: 0, dirs: 0, sizeBytes: 0, partial: false };

  for (const meta of Array.isArray(bundles) ? bundles : []) {
    const source = meta?.source || {};
    const volumeId = bareVol(source.volumeId);
    if (source.kind === 'volume' && volumeId) {
      addBundle(byVolume, lower(volumeId), meta, { volumeId });
      continue;
    }
    if (source.kind === 'local') {
      const drive = driveOfPath(source.path);
      if (drive) {
        addBundle(byDrive, drive, meta);
        continue;
      }
    }
    const summary = meta?.summary || {};
    unknown.bundles += 1;
    unknown.files += Number(summary.files) || 0;
    unknown.dirs += Number(summary.dirs) || 0;
    unknown.sizeBytes += Number(summary.size) || 0;
    if (summary.partial) unknown.partial = true;
  }

  const totals = { bundles: 0, files: 0, dirs: 0, sizeBytes: 0, partial: false };
  for (const row of [...byVolume.values(), ...byDrive.values()]) {
    totals.bundles += row.bundles;
    totals.files += row.files;
    totals.dirs += row.dirs;
    totals.sizeBytes += row.sizeBytes;
    if (row.partial) totals.partial = true;
  }
  totals.bundles += unknown.bundles;
  totals.files += unknown.files;
  totals.dirs += unknown.dirs;
  totals.sizeBytes += unknown.sizeBytes;
  if (unknown.partial) totals.partial = true;

  return { byVolume, byDrive, unknown, totals };
}

let cache = null; // { key, at, stats }

export function resetUfsVolumeStatsCache() {
  cache = null;
}

/**
 * 读 /ufs/ 下所有 bundle 的 meta 再汇总。读不到就抛出，由调用方决定「这一块读不到」怎么显示。
 *
 * @param {any} fs 数据同步组的 fs
 * @param {{force?: boolean, ttl?: number}} opts force 跳缓存；ttl 缓存有效期
 */
export async function loadUfsVolumeStats(fs, { force = false, ttl = UFS_VOLUME_STATS_TTL_MS } = {}) {
  if (!fs) throw new Error('数据同步组未就绪');
  const years = await listBundleYears(fs);
  // 年份目录里的份数变化就能代表「有一份新 bundle / 删了一份」，不必先读全部头再判断。
  const key = years.map((row) => `${row.year}:${row.bundles}:${row.legacy || 0}`).join('|');
  if (!force && cache && cache.key === key && Date.now() - cache.at < ttl) {
    return { ...cache.stats, cached: true };
  }

  const bundles = [];
  const errors = [];
  for (const row of years) {
    try {
      const listed = await listBundles(fs, String(row.year));
      for (const bundle of listed.bundles || []) bundles.push(bundle);
      if (listed.broken) errors.push(`/ufs/${row.year}：${listed.broken} 份 bundle 头部读不出来，没算进统计`);
    } catch (error) {
      errors.push(`/ufs/${row.year} 读不出来：${error?.message || error}`);
    }
  }

  const agg = aggregateUfsBundles(bundles);
  const stats = {
    ...agg,
    years: years.map((row) => ({ year: String(row.year), bundles: Number(row.bundles) || 0, legacy: Number(row.legacy) || 0 })),
    at: Date.now(),
    errors,
  };
  cache = { key, at: Date.now(), stats };
  return stats;
}
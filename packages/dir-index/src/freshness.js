// 新鲜度判定：整个包只有这一处规则。
// 不变量：判等只认「完全相等」；不相等或未知，一律重算。未知永远不等于新鲜。

/** 非法、缺失、非正的时间戳统一归 null —— 不允许用 0 冒充「很旧」。 */
export function normalizeMtime(value) {
  if (typeof value !== 'number') return null;
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** 文件：size 与 mtime 都相等才算 fresh；任一无法判定即 unknown。 */
export function judgeFile(cached, now) {
  if (!cached) return 'stale';
  if (Number(cached.size) !== Number(now?.size)) return 'stale';
  const cachedMtime = normalizeMtime(cached.mtimeMs);
  const nowMtime = normalizeMtime(now?.mtimeMs);
  if (cachedMtime === null || nowMtime === null) return 'unknown';
  return cachedMtime === nowMtime ? 'fresh' : 'stale';
}

/**
 * 目录：只能回答「子项集合变没变」。
 * 注意：目录 mtime 不反映子文件的大小/内容变化，绝不能拿它判断体积汇总。
 */
export function judgeDirEntries(cached, now) {
  if (!cached) return 'stale';
  const cachedMtime = normalizeMtime(cached.mtimeMs);
  const nowMtime = normalizeMtime(now?.mtimeMs);
  if (cachedMtime === null || nowMtime === null) return 'unknown';
  return cachedMtime === nowMtime ? 'fresh' : 'stale';
}
/**
 * 「源盘上这份还在不在」的核对计划：纯计算，不发请求。
 *
 * 两个曾经出事的地方在这里定死：
 * - 目录上限 300：候选有 1,107 个目录时，剩下的永远留在「还没核源盘」。
 *   实测 1,107 个目录按 12 并发 3.4 s 就能 list 完，这个上限没有存在必要。
 * - 一次打几百个 `/api/list`：任何一条挂住，整段核对就不返回，按钮再也不出现。
 *
 * 并发不能照抄 12：浏览器对同一来源只开 6 条 HTTP/1.1 连接，超出的请求在队列里
 * 排队也计入 `AbortSignal.timeout`。首屏刚过时页面本身还压着同步高峰，排到后面的
 * 请求还没发出去就先被超时掐掉——实测这样只剩最前面一个目录核得到，7,890 个文件
 * 全变成「还没核」。压到 6、超时放到 20 s，让队伍排得完。
 */
export const PROBE_CONCURRENCY = 6;
export const PROBE_TIMEOUT_MS = 20000;

/**
 * 把候选行按父目录收拢成一个 list 计划。
 *
 * 返回 `{ dirs, unprobeable }`：`dirs` 每项 `{ dir, items: [{ id, name, size }] }`，
 * 同一目录只 list 一次；`unprobeable` 是切不出父目录的 fileKey（没有 `C:\x\` 这种形状），
 * 调用方按「不知道」处理——它们核不了，但也不能当成「没了」。
 */
export function groupSourceProbes(rows, { maxDirs = Infinity } = {}) {
  const groups = new Map();
  const unprobeable = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const key = String(row?.fileKey || '');
    if (!key) continue;
    const abs = String(row?.path || '');
    const cut = abs.lastIndexOf('\\');
    // `C:\` 这种只有盘根、没有文件名的也核不了；`cut <= 2` 覆盖 `C:x` 与 `C:\`。
    if (!abs || cut <= 2) {
      unprobeable.push(key);
      continue;
    }
    const dir = abs.slice(0, cut);
    const groupKey = dir.toLowerCase();
    if (!groups.has(groupKey)) groups.set(groupKey, { dir, items: [] });
    groups.get(groupKey).items.push({ id: key, name: abs.slice(cut + 1), size: row?.size ?? null });
  }
  const all = [...groups.values()];
  const dirs = Number.isFinite(maxDirs) ? all.slice(0, Math.max(0, maxDirs)) : all;
  return { dirs, unprobeable };
}

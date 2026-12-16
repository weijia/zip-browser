// 连上远端之后补重读的准入判断。
//
// 观察到的现象：`zb:host-disks-change` 每隔二十来秒来一次，而分层页上一份视图
// 的 `connected` 一直是 false（首屏画在纯本地组上），于是每次事件都整页重读一遍——
// 一次冷载看到 3 次整页渲染，第 2、3 次各花 10–16 s。
// 重读的本来意图是「连上之后补一次」，不是「每次磁盘事件都重来」。

export const CONNECT_REFRESH_MAX_ATTEMPTS = 3;
export const CONNECT_REFRESH_COOLDOWN_MS = 10000;

/**
 * @param {{ viewConnected?: boolean, attempts?: number, sinceLastMs?: number,
 *           cooldownMs?: number, maxAttempts?: number }} input
 *   viewConnected - 上一次画出来的视图是否已连上远端
 *   attempts      - 已经补过几次
 *   sinceLastMs   - 距离上次补读开始过了多久
 * @returns {'refresh'|'skip-connected'|'skip-exhausted'|'skip-cooldown'}
 */
export function nextConnectRefreshAction({
  viewConnected = false,
  attempts = 0,
  sinceLastMs = Number.POSITIVE_INFINITY,
  cooldownMs = CONNECT_REFRESH_COOLDOWN_MS,
  maxAttempts = CONNECT_REFRESH_MAX_ATTEMPTS,
} = {}) {
  if (viewConnected) return 'skip-connected';
  if (attempts >= maxAttempts) return 'skip-exhausted';
  if (sinceLastMs < cooldownMs) return 'skip-cooldown';
  return 'refresh';
}

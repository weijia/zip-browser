// 密码库从「独立配置组」迁到「共享同步配置组」的动作规划。
// 纯函数，不碰 DOM / IndexedDB，方便直接单测。
//
// 三个来源：
//   shared —— 共享同步组（appId=dir-struct-gen）里的 /vault，会被同步到远端
//   local  —— localStorage 的镜像，离线期间的改动先落这里
//   legacy —— 旧独立组（appId=zip-browser）里的 /vault，只需迁一次
//
// dirty 表示本地有尚未写进共享组的改动（离线时保存过）；这种情况下本地优先，
// 否则以共享组为准（远端是权威副本），避免本地旧内容把远端覆盖掉。

export function planVaultSync({ shared = null, local = null, legacy = null, dirty = false } = {}) {
  const clean = (value) => (typeof value === 'string' && value ? value : null);
  const s = clean(shared);
  const l = clean(local);
  const g = clean(legacy);
  const dirtyLocal = !!dirty && !!l;

  // 离线改动 > 共享组 > localStorage > 旧独立组
  const value = dirtyLocal ? l : (s || l || g || null);
  if (!value) {
    return { value: null, writeShared: false, clearDirty: !!dirty, removeLegacy: false };
  }

  const writeShared = !s || s !== value;
  return {
    value,
    writeShared,
    clearDirty: dirtyLocal || !!s,
    // 只在旧副本与最终采用的内容一致时才清旧键（无论这份内容是远端已有的还是刚迁上去的）；
    // 两边内容不同时保留旧副本，给用户留出人工找回的余地。
    removeLegacy: !!g && g === value,
  };
}

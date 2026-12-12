// 本机卷身份的缓存：抽成纯逻辑，好单测，也避免「一次抖动把整批文件判成没有源」。
//
// 三条约定：
// 1. 只缓存成功结果；失败结果绝不进缓存。
// 2. 失败时若有上次成功值，回退给它并标 stale（旧映射比空映射有用）；allowStale=false 时照常抛。
// 3. 并发调用共用同一个在飞请求（single-flight）：重 IO 时不会同时起多份 vol / WMI 互拖。

export const HOSTINFO_TTL_MS = 5 * 60 * 1000;

/**
 * @param {object} options
 * @param {() => Promise<any>} options.load 真正取数据的函数（浏览器里就是 fetch /api/hostinfo）
 * @param {number} [options.ttl] 缓存时长
 * @param {() => number} [options.now] 时钟，测试用
 */
export function createHostInfoCache({ load, ttl = HOSTINFO_TTL_MS, now = () => Date.now() } = {}) {
  if (typeof load !== 'function') throw new Error('createHostInfoCache 需要 load 函数');
  let cache = { at: 0, value: null };
  let pending = null;

  async function get({ force = false, allowStale = true, ttl: callTtl = ttl } = {}) {
    const at = now();
    if (!force && cache.value && at - cache.at < callTtl) return cache.value;
    if (pending) return pending;
    pending = (async () => {
      try {
        const value = await load();
        cache = { at: now(), value };
        return value;
      } catch (err) {
        if (!allowStale || !cache.value) throw err;
        return {
          ...cache.value,
          stale: true,
          staleAt: cache.at,
          staleReason: String(err?.message || err),
        };
      } finally {
        pending = null;
      }
    })();
    return pending;
  }

  const state = () => ({ at: cache.at, hasValue: !!cache.value });
  const reset = () => { cache = { at: 0, value: null }; pending = null; };

  return { get, state, reset };
}
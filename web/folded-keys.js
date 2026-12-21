/**
 * 大小写折叠的键登记表。
 *
 * 用途：同一路径在数据里可能大小写不同（Windows 盘符/目录、大小写不敏感的远端），
 * 合并时要按小写判断「是同一条」，但展示与 key 要保留首次出现的写法。
 *
 * 以前是在循环里 `Object.keys(obj).find((k) => k.toLowerCase() === key.toLowerCase())`，
 * 记录上千条时就是 O(n²)（实测 1.7 万条副本记录光这里耗掉 78 秒）。这里换成一张
 * Map，保证 O(1) 查回规范写法。
 */
export function createFoldedKeys() {
  const canonical = new Map();
  return {
    /** 登记并返回规范写法：已登记过就返回第一次那个，否则返回本次的。 */
    ensure(key) {
      const text = String(key);
      const lower = text.toLowerCase();
      const existing = canonical.get(lower);
      if (existing !== undefined) return existing;
      canonical.set(lower, text);
      return text;
    },
    /** 查规范写法；没登记过返回 undefined。 */
    get(key) {
      return canonical.get(String(key).toLowerCase());
    },
    /** 已登记的规范写法（按首次出现顺序）。 */
    values() {
      return [...canonical.values()];
    },
    get size() {
      return canonical.size;
    },
  };
}

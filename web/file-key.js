// 文件键：一个文件内容在某个位置上的稳定身份。
//
// 键只有两种前缀，由 web/concepts/location.js 定义：
//   `vol:<volumeId>/<rel>`        卷源（UFS 视图里从某块盘进来的文件）
//   `local:<hostId>:<绝对路径>`    本机目录源（历史遗留，见 docs 设计 §7）
//
// 键一旦写进 /copies 或 /ufs 分片就不能改写法——旧数据一条不动。

/** 相对路径规范化：NFC、`/` 分隔、去掉首尾与重复分隔符、拒绝 . 与 ..。 */
export function normalizeRel(value) {
  const parts = String(value ?? '')
    .normalize('NFC')
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part && part !== '.');
  if (parts.some((part) => part === '..')) return '';
  return parts.join('/');
}

/**
 * UFS 源 + 节点 rel → 文件键。唯一的构造入口。
 *
 * 卷：`vol:<volumeId>/<source.rel>/<node.rel>`；本机目录：`local:<hostId>:<绝对路径>`。
 * zip 源不参与发布，返回空串。
 * 本机源的原样保留盘符与反斜杠（`local:pc:D:\Photos/a.jpg`）——历史分片里就是这个形态，
 * 改了就成两把不同的键。
 */
export function fileKeyFromSource(source, nodeRel, hostId = 'pc') {
  const kind = String(source?.kind || '');
  const rel = normalizeRel(nodeRel);
  if (kind === 'volume') {
    const volumeId = String(source?.volumeId || '');
    if (!volumeId) return '';
    const base = normalizeRel(source?.rel);
    return `vol:${volumeId}/${base ? `${base}/` : ''}${rel}`.replace(/\/+$/, '');
  }
  if (kind === 'local' && source?.path) {
    const base = String(source.path).replace(/[\\/]+$/, '');
    return `local:${hostId}:${base}${rel ? `/${rel}` : ''}`;
  }
  return '';
}

/**
 * 包侧反推：bundleId（已是完整键前缀，`vol:v1/Photos` / `local:pc:D:\x`）+ 节点 rel → 文件键。
 * bundleId 只去尾斜杠（反斜杠转正斜杠，保持历史输出形态）；rel 走 normalizeRel。
 * 卷源与 fileKeyFromSource 逐字节一致（有守卫测试）；本机源不一致属历史遗留，见 docs §7。
 */
export function fileKeyFromBundleId(bundleId, rel) {
  const bundle = String(bundleId ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!bundle) return '';
  const cleanRel = normalizeRel(rel);
  if (!cleanRel) return bundle;
  return `${bundle}/${cleanRel}`;
}

/**
 * 两个键是不是同一个文件：**逐字节相等**才算，空串/非字符串一律不算。
 * 故意不做 normalizeRel、不折叠大小写、不 trim 尾斜杠——
 * 折叠会把两个不同的键静默并成一个，那正是设计里否决的做法。
 */
export function samePath(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.length > 0 && a === b;
}

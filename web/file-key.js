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

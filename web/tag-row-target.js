// 标签视图子行的定位信息：把行上的 dataset 还原成「本机绝对路径」或「卷树坐标」。
//
// 子行的两种来源在 HTML 上只能是扁平字符串，这里集中解释，避免在事件处理里
// 到处写正则；纯函数，便于单测。

/** `vol:<卷 ID>[/<卷内相对路径>]` → `{volumeId, rel}`；其它 → null。 */
export function parseVolumeKey(key) {
  const match = /^vol:([^/\\]+)(?:[/\\](.*))?$/i.exec(String(key || '').trim());
  if (!match) return null;
  return {
    volumeId: match[1],
    rel: String(match[2] || '').split(/[\\/]+/).filter(Boolean).join('/'),
  };
}

/**
 * @param {{path?: string, vkey?: string}} dataset
 * @returns {{volumeId: string, rel: string}|{localPath: string}|null}
 */
export function tagRowTarget(dataset) {
  const vol = parseVolumeKey(dataset?.vkey);
  if (vol) return vol;
  const path = String(dataset?.path || '').trim();
  // zip 包内伪路径不是本机文件，既不能进目录页也不能进资源管理器。
  if (!path || /^zip:/i.test(path)) return null;
  return { localPath: path };
}

/** 卷内相对路径的父目录（'' 表示卷根）。 */
export function parentRel(rel) {
  const parts = String(rel || '').split('/').filter(Boolean);
  parts.pop();
  return parts.join('/');
}

/** 本机路径的父目录（`C:\` 这类根返回自身，避免跳到空路径）。 */
export function parentDir(localPath) {
  const path = String(localPath || '').trim();
  const match = /^(.*)[\\/][^\\/]+$/.exec(path);
  if (!match) return path;
  const parent = match[1];
  if (/^[A-Za-z]:$/.test(parent)) return `${parent}\\`;
  return parent || path;
}
// 路径键：缓存的身份。只由「卷 + 卷内相对路径」决定，不掺扫描根或调用方。
import path from 'node:path';

/** 把绝对路径转成卷内相对路径，分隔符统一成 `/`。 */
export function relPathOf(absPath, volumeRoot, { caseFold = false } = {}) {
  const rel = path.relative(path.resolve(volumeRoot), path.resolve(String(absPath || '')));
  let out = rel.split(path.sep).join('/');
  if (caseFold) out = out.toLowerCase();
  return out;
}

/** 缓存键：`<volumeId>|<relPath>`，volumeId 一律小写。 */
export function cacheKey(volumeId, relPath, { caseFold = false } = {}) {
  const segs = String(relPath || '').split('/');
  const rel = (caseFold ? segs.map((seg) => seg.toLowerCase()) : segs).join('/');
  return `${String(volumeId || '').toLowerCase()}|${rel}`;
}

/** 卷根：词法盘根（`C:\` / `/`）。 */
export function volumeRootOf(absPath) {
  return path.parse(path.resolve(String(absPath || ''))).root || path.sep;
}

/** 卷 ID：词法盘根折叠后作为 volumeId。 */
export function volumeIdOf(absPath) {
  return volumeRootOf(absPath).toLowerCase();
}
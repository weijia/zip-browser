/**
 * 本机路径 → UFS bundle id。
 *
 * UFS 里的 bundle id 是 `vol:<volumeId>/<rel>`（见 ufs-store.entryId），
 * 本机文件列表只有 `D:\apps\x.apk` 这样的路径，所以要先按盘符查到卷 ID，
 * 再把里的路径统一成 / 分隔的相对路径。文件列表要靠它把行和 /ufs/ 里的标签对上。
 */

/** `D:\a\b` → { letter: 'D', rel: 'a/b' }；不认盘符就返回 null。 */
export function splitVolumePath(abs) {
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(String(abs ?? '').trim());
  if (!match) return null;
  const rel = match[2].split(/[\\/]+/).filter(Boolean).join('/');
  return { letter: match[1].toUpperCase(), rel };
}

/**
 * volumes 形如 host-info 的 `volumes: { D: '<volumeId>', C: '<volumeId>' }`（键不带冒号）。
 * 盘符没有卷 ID（移动盘、未挂载）时返回 null —— 这种对象本来也进不了 UFS。
 */
export function localBundleId(abs, volumes) {
  const parsed = splitVolumePath(abs);
  if (!parsed) return null;
  const volumeId = volumes?.[parsed.letter];
  if (!volumeId) return null;
  return `vol:${volumeId}/${parsed.rel}`;
}
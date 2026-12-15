// 位置的四个概念：路径有四种写法，文件键有两种前缀。
// 这里只判断形状与拆解，不读写、不做规范化——规范化在 file-key.js 里。

export const PATH_KINDS = Object.freeze({
  /** 本机绝对路径：`D:\...`，只在服务端有 */
  ABS: 'abs',
  /** 卷内相对路径：不带盘符、不带卷 */
  VOLUME_REL: 'volume-rel',
  /** 包内相对路径 */
  BUNDLE_REL: 'bundle-rel',
  /** 远端存储里的路径 */
  REMOTE: 'remote',
});

export const FILE_KEY_SCHEMES = Object.freeze({
  VOLUME: 'vol',
  LOCAL: 'local',
});

const VOL_PREFIX = `${FILE_KEY_SCHEMES.VOLUME}:`;
const LOCAL_PREFIX = `${FILE_KEY_SCHEMES.LOCAL}:`;

/**
 * `vol:<volumeId>/<rel>` 或 `local:<hostId>:<rel>` → 拆开。
 * 不认识的写法一律 null，不猜。
 *
 * 本机源取到「下一个 `:`」为 hostId，不能取到第一个 `/`——
 * 否则 `local:pc:D:\Photos/a.jpg` 的 hostId 会变成 `pc:D:\Photos`。
 */
export function parseFileKey(value) {
  const text = String(value ?? '');
  if (!text) return null;

  if (text.startsWith(VOL_PREFIX)) {
    const rest = text.slice(VOL_PREFIX.length);
    const cut = rest.indexOf('/');
    if (cut <= 0) return null;
    const volumeId = rest.slice(0, cut);
    const rel = rest.slice(cut + 1);
    if (!volumeId || !rel) return null;
    return { scheme: FILE_KEY_SCHEMES.VOLUME, volumeId, rel };
  }

  if (text.startsWith(LOCAL_PREFIX)) {
    const rest = text.slice(LOCAL_PREFIX.length);
    const cut = rest.indexOf(':');
    if (cut <= 0) return null;
    const hostId = rest.slice(0, cut);
    const rel = rest.slice(cut + 1);
    if (!hostId || !rel) return null;
    return { scheme: FILE_KEY_SCHEMES.LOCAL, hostId, rel };
  }

  return null;
}

export function isFileKey(value) {
  return parseFileKey(value) !== null;
}

// 层位 / 副本 / 标签共用的「存储引用」。
//
// 一个层位目标不再默认就是本机卷：WebDAV 这类网盘没有盘符、没有 volumeId，
// 但同样是能落副本的存储。统一用前缀区分，别让各页自己拼：
//   vol:<volumeId>  本机卷 / 别的主机的卷 / 数据组记录过的卷
//   net:<dir>       网盘登记（drive-registry.json 的 dir，例如 WebDav-2）
//
// 当前执行器只会写本机卷，net: 目标先进入配置与评估，执行前会明确拦下；
// 这样配置不会写出一个没人认识的裸字符串，后面接上传通道时也不用改配置格式。

export const VOLUME_PREFIX = 'vol:';
export const NET_PREFIX = 'net:';

export function trimRef(value) {
  return String(value ?? '').trim();
}

export function storageRefOfVolume(volumeId) {
  const bare = trimRef(volumeId).replace(/^vol:/i, '');
  return bare ? `${VOLUME_PREFIX}${bare}` : '';
}

export function storageRefOfNet(dir) {
  const bare = trimRef(dir).replace(/^net:/i, '');
  return bare ? `${NET_PREFIX}${bare}` : '';
}

export function isVolumeRef(ref) {
  return trimRef(ref).toLowerCase().startsWith(VOLUME_PREFIX);
}

export function isNetRef(ref) {
  return trimRef(ref).toLowerCase().startsWith(NET_PREFIX);
}

/** `net:WebDav-2` → `WebDav-2`；别的原样返回。 */
export function netDirOf(ref) {
  return isNetRef(ref) ? trimRef(ref).slice(NET_PREFIX.length) : '';
}

/** 卷引用 → 裸卷 ID；net: 原样返回。 */
export function bareStorageRef(ref) {
  return isVolumeRef(ref) ? trimRef(ref).slice(VOLUME_PREFIX.length) : trimRef(ref);
}

/**
 * 把配置 / 页面里传来的值归一成存储引用。
 *
 * 历史配置里只写裸卷 ID（`A401-6B8F`），这里保留兼容：没有前缀就按卷处理。
 * `net:` 必须显式带前缀，不能从裸目录名猜——同一个名字可能既是卷 ID 又是网盘目录。
 */
export function normalizeStorageRef(ref) {
  const raw = trimRef(ref);
  if (!raw) return '';
  if (isNetRef(raw)) return storageRefOfNet(netDirOf(raw));
  return storageRefOfVolume(raw);
}

/** 显示用：`vol:` 去掉，`net:` 保留前缀，避免和卷 ID 混淆。 */
export function storageRefLabel(ref) {
  const raw = trimRef(ref);
  return isVolumeRef(raw) ? raw.slice(VOLUME_PREFIX.length) : raw;
}

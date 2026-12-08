// 标签命名空间的路径与键规则（唯一真源）。
//
// 标签不是一张表：`file-tags`、`ufs-tags`、`volume-tags`、`net-drive-tags`、
// `storage-meta`、`annotations` 是不同作用域的事实。统一的是「怎么算路径 / 键」，
// 不是把数据塞进同一个目录。
//
// 这个文件只做纯字符串计算，不读文件、不依赖 DOM，Node 测试可直接导入。

/** 标签命名空间根目录。 */
export const TAG_ROOTS = Object.freeze({
  file: 'file-tags',
  ufs: 'ufs-tags',
  volume: 'volume-tags',
  net: 'net-drive-tags',
});

/** 主机磁盘页的人工标签 + 笔记（卷 / 分区 / 网盘 / 磁盘）。 */
export const STORAGE_META_PATH = 'host-disks/storage-meta.json';

/** 此电脑页的目录 / zip 用户标签事实源。 */
export const ANNOTATIONS_DATA_PATH = '/annotations.json';

/** 32 位 FNV-1a → base36，与 onenav ufsTree.ts:shortHash 逐字一致。 */
export function shortHash(value) {
  const raw = String(value || '');
  let h = 0x811c9dc5;
  for (let i = 0; i < raw.length; i += 1) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/** 文件 / 目录名安全键；会压缩连续下划线并去掉首尾下划线。 */
export function safeKey(value) {
  return String(value || '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120) || 'unknown';
}

/** `/ufs-tags/<key>.json` 的 key，与 onenav ufsTree.ts:ufsTagKey 逐字一致。 */
export function ufsTagKey(bundleId) {
  const raw = String(bundleId || 'unknown');
  const safe = raw
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return `${safe || 'bundle'}-${shortHash(raw)}`;
}

export function ufsTagsDir(bundleId) {
  return `${TAG_ROOTS.ufs}/${ufsTagKey(bundleId)}`;
}

/** 旧单片 `/ufs-tags/<key>.json`，只作为读取基线。 */
export function ufsTagsLegacyPath(bundleId) {
  return `${TAG_ROOTS.ufs}/${ufsTagKey(bundleId)}.json`;
}

/**
 * 目录 / 网盘命名空间的键。
 *
 * 纯中文名会被 safeKey 压成同一个 `unknown`，两个网盘共用一套标签会让发布扇出到
 * 错误目标。净化结果丢了信息时追加原名短哈希；纯 ASCII 安全名保持原路径。
 */
export function netDriveKey(dir) {
  const raw = String(dir || '');
  const clean = safeKey(raw);
  return clean === raw ? clean : `${clean}-${shortHash(raw)}`;
}

export function netDriveTagsDir(dir) {
  return `${TAG_ROOTS.net}/${netDriveKey(dir)}`;
}

/** 加哈希之前的旧目录，仅供排查 / 一次性迁移，读取路径不再引用。 */
export function netDriveTagsDirLegacy(dir) {
  return `${TAG_ROOTS.net}/${safeKey(dir)}`;
}

export function volumeTagsDir(volumeId) {
  return `${TAG_ROOTS.volume}/${netDriveKey(volumeId)}`;
}

/**
 * `file-tags` 的旧目录形态（保留原函数给旧调用方）。
 *
 * 生产里的 `file-tags` 是整表 `<volumeKey>.json`，目录形态只有历史 / 测试引用。
 */
export function fileTagsDir(volumeId) {
  return `${TAG_ROOTS.file}/${safeKey(volumeId)}`;
}

/**
 * `file-tags` 整表文件路径。
 *
 * 与 `manifest-export.js` 原来的 sanitizeKey 口径一致：只替换非法字符，不压缩下划线、
 * 不去首尾、不追加哈希——这是 onenav 的外部合同，不能改。
 */
export function fileTagKey(volumeKey) {
  return String(volumeKey ?? '').replace(/[^A-Za-z0-9._-]/g, '_');
}

export function fileTagPath(volumeKey) {
  return `${TAG_ROOTS.file}/${fileTagKey(volumeKey)}.json`;
}

/**
 * `file-tags` 的追加分片目录：按卷一个目录，下面再按年分片。
 *
 * 旧整表 `file-tags/<volumeKey>.json` 仍是 onenav 的读取基线 / 投影；
 * 新写入只进这个目录，不再覆盖整表。
 */
export function fileTagsShardDir(volumeKey) {
  return `${TAG_ROOTS.file}/${fileTagKey(volumeKey)}`;
}

/** 标签读取索引（派生投影，不是事实源）。 */
export const TAG_INDEX_PATH = 'tag-index.json';

// 标签目标 → 命名空间 / 稳定键 / 路径的绑定层。
//
// 调用方只描述「这是哪个卷 / 网盘 / UFS 节点 / 分区 / 磁盘」，不用再记
// `volume-tags/...`、`net-drive-tags/...`、`host-disks/storage-meta.json`。
//
// 绑定对象是纯数据，不读文件。卷和网盘的主标签账是 sharded，笔记在 storage-meta；
// 分区和磁盘没有 sharded 目录，标签与笔记都在 storage-meta。

import {
  ANNOTATIONS_DATA_PATH,
  STORAGE_META_PATH,
  fileTagKey,
  fileTagPath,
  fileTagsShardDir,
  netDriveTagsDir,
  netDriveTagsDirLegacy,
  ufsTagsDir,
  ufsTagsLegacyPath,
  volumeTagsDir,
} from './paths.js';

export const TAG_STORES = Object.freeze({
  sharded: 'sharded',
  meta: 'meta',
  document: 'document',
  annotations: 'annotations',
});

function binding(input) {
  return Object.freeze({
    scope: '',
    namespace: '',
    store: '',
    key: '',
    metaKey: '',
    path: '',
    legacyPaths: Object.freeze([]),
    supportsNote: false,
    ...input,
  });
}

const trim = (value) => String(value ?? '').trim();
const bareVolume = (value) => trim(value).replace(/^vol:/i, '');
const bareNet = (value) => trim(value).replace(/^net:/i, '');

/** 卷本身（不是卷内路径）的标签绑定。 */
export function bindVolume(volumeId) {
  const raw = trim(volumeId);
  const bare = bareVolume(raw);
  return binding({
    scope: 'volume',
    namespace: 'volume-tags',
    store: TAG_STORES.sharded,
    key: `vol:${bare}`,
    metaKey: `vol:${bare}`,
    path: bare ? volumeTagsDir(bare) : '',
    supportsNote: true,
    volumeId: raw,
  });
}

/** 网盘登记项（`dir` 是不可变身份）的标签绑定。 */
export function bindNetDrive(dir) {
  const raw = trim(dir);
  const bare = bareNet(raw);
  return binding({
    scope: 'net',
    namespace: 'net-drive-tags',
    store: TAG_STORES.sharded,
    key: `net:${bare}`,
    metaKey: `net:${bare}`,
    path: bare ? netDriveTagsDir(bare) : '',
    legacyPaths: bare ? [netDriveTagsDirLegacy(bare)] : [],
    supportsNote: true,
    dir: bare,
  });
}

/** UFS bundle 里的节点（`rel` 为空串表示 bundle 根）。 */
export function bindUfsNode(bundleId, rel = '') {
  const bundle = trim(bundleId);
  const path = trim(rel);
  return binding({
    scope: 'ufs-node',
    namespace: 'ufs-tags',
    store: TAG_STORES.sharded,
    key: `ufs:${bundle}#${path}`,
    metaKey: '',
    path: bundle ? ufsTagsDir(bundle) : '',
    legacyPaths: bundle ? [ufsTagsLegacyPath(bundle)] : [],
    supportsNote: false,
    bundleId: bundle,
    rel: path,
  });
}

/** 分区：没有 sharded 目录，标签与笔记都走 storage-meta。 */
export function bindPartition(row = {}) {
  const host = trim(row.hostRaw?.hostname || row.hostname);
  const serial = trim(row.disk?.serial || row.serial);
  const dev = trim(row.deviceId || row.drive || row.label);
  const key = `part:${host}/${serial}/${dev}`;
  return binding({
    scope: 'partition',
    namespace: 'storage-meta',
    store: TAG_STORES.meta,
    key,
    metaKey: key,
    path: STORAGE_META_PATH,
    supportsNote: true,
    hostname: host,
    serial,
    deviceId: dev,
  });
}

/** 物理磁盘：身份认 SN，没有 SN 才退盘 ID / 设备 ID / 主机。 */
export function bindDisk(row = {}) {
  const serial = trim(row.disk?.serial || row.serial);
  const diskId = trim(row.disk?.diskId || row.diskId);
  const deviceId = trim(row.disk?.deviceId || row.deviceId);
  const host = trim(row.disk?.hostname || row.hostname);
  const id = serial || diskId || deviceId;
  const key = id ? `disk:${id}` : `disk:${host || '未知主机'}`;
  return binding({
    scope: 'disk',
    namespace: 'storage-meta',
    store: TAG_STORES.meta,
    key,
    metaKey: key,
    path: STORAGE_META_PATH,
    supportsNote: true,
    hostname: host,
    serial,
    diskId,
    deviceId,
  });
}

/** `file-tags` 整表：按 volumeKey 定位，一个卷一个 JSON（旧合同 / onenav 投影）。 */
export function bindFileTags(volumeKey) {
  const key = trim(volumeKey);
  return binding({
    scope: 'file',
    namespace: 'file-tags',
    store: TAG_STORES.document,
    key: `file:${fileTagKey(key)}`,
    metaKey: '',
    path: key ? fileTagPath(key) : '',
    supportsNote: false,
    volumeKey: key,
  });
}

/**
 * 单个文件 / zip 条目的标签绑定。
 * 主账是 file-tags/<volumeKey>/<年>/tags-*.json，旧整表只作读取基线 / 投影。
 */
export function bindFileTag(volumeKey, rel = '') {
  const key = trim(volumeKey);
  const path = trim(rel);
  return binding({
    scope: 'file',
    namespace: 'file-tags',
    store: TAG_STORES.sharded,
    key: `file:${fileTagKey(key)}#${path}`,
    metaKey: '',
    path: key ? fileTagsShardDir(key) : '',
    legacyPaths: key ? [fileTagPath(key)] : [],
    supportsNote: false,
    volumeKey: key,
    rel: path,
  });
}

/** 此电脑页的目录 / zip 标签（annotations 事实源）。 */
export function bindAnnotation(key) {
  const id = trim(key);
  return binding({
    scope: 'annotation',
    namespace: 'annotations',
    store: TAG_STORES.annotations,
    key: id,
    metaKey: '',
    path: ANNOTATIONS_DATA_PATH,
    supportsNote: false,
  });
}

/**
 * 主机磁盘页的一行 → 对应的标签绑定。
 *
 * 这是「使用」层的唯一入口：页面不用再判断 kind 后手拼 `vol:` / `part:` / `disk:`。
 */
export function bindStorageRow(row = {}) {
  if (row.kind === 'net') return bindNetDrive(row.dir || row.volumeId || row.label);
  if (row.kind === 'disk') return bindDisk(row);
  if (row.kind === 'partition') return bindPartition(row);
  return bindVolume(row.volumeId || row.drive || row.label);
}

/**
 * 兼容旧调用：存储行 → storage-meta 的 key。
 *
 * 保留这个函数名是因为 host-disks 页面和测试已经在用；实现只剩一层委托。
 */
export function storageMetaKey(row = {}) {
  return bindStorageRow(row).metaKey || bindVolume(row.volumeId || row.drive || row.label).metaKey;
}

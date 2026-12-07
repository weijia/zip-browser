// dir-index 的项目侧薄封装：统一本机缓存位置、卷隔离与缓存键签名。
// 只依赖公开 npm 包 dir-index；不写数据同步组，不引入平台专属 API。
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openDirIndex, foldKey, safeSegment } from 'dir-index';

// 扫描规则变化时 +1，避免不同规则的缓存互相污染。
export const INDEX_SCHEMA = 1;

/** 与旧 scan-jobs 快照同一个本机目录；LocalAppData / XDG cache。 */
export function cacheRoot() {
  const base = process.env.LOCALAPPDATA
    || process.env.XDG_CACHE_HOME
    || path.join(os.homedir(), '.cache');
  return path.join(base, 'zip-browser', 'scan-cache');
}

/** 卷 ID 用词法盘根隔离；同一盘上不同 root 由包内部的 root 键继续隔离。 */
export function volumeIdFor(abs) {
  const root = volumeRootFor(abs);
  return safeSegment(foldKey(root));
}

/** 卷根（盘根）。hash 是纯内容事实，不该跟着扫描根变。 */
export function volumeRootFor(abs) {
  return path.parse(path.resolve(String(abs || ''))).root || path.sep;
}

/**
 * 打开某个扫描根的索引。options 必须参与缓存键，调用方不要传临时值。
 * cacheDir 可显式传入（测试用）；生产沿用本机 scan-cache。
 */
export async function openScanIndex(root, options = {}, cacheDir = '') {
  return openDirIndex({
    root,
    cacheDir: cacheDir || cacheRoot(),
    volumeId: volumeIdFor(root),
    options: { schema: INDEX_SCHEMA, ...options },
  });
}

/**
 * 打开「内容哈希」索引：按卷共用一份，键里不掺扫描根、kind 或扫描选项。
 *
 * 哈希只由内容（size + mtime）决定，manifest 扫描、UFS 采集、复制校验、发布补算
 * 算的是同一件事，所以必须落在同一个索引里，否则同一个文件会被反复读盘重算。
 * 目录级增量缓存仍走 openScanIndex —— 那才需要按根与选项隔离。
 */
export async function openHashIndex(abs, cacheDir = '') {
  const root = volumeRootFor(abs);
  return openDirIndex({
    root,
    cacheDir: cacheDir || cacheRoot(),
    volumeId: volumeIdFor(root),
    options: { schema: INDEX_SCHEMA, kind: 'hash' },
  });
}

/** 命中返回 hash 字符串，未命中或缓存损坏返回 null。 */
export async function cachedFileHash(index, abs, stat) {
  if (!index || !abs) return null;
  try {
    return await index.hashFor(abs, stat);
  } catch {
    return null;
  }
}

/** 回填一批文件 hash；批量写避免每个文件都重写索引。 */
export async function rememberFileHashes(index, records) {
  if (!index || !Array.isArray(records) || !records.length) return;
  // 包内 write() 只认 type:'file'，缺类型的记录会被静默忽略（不报错也不落盘），这里统一补齐。
  const batch = records.map((record) => (
    record && !record.type && !record.file && !record.dir ? { ...record, type: 'file' } : record
  ));
  try {
    await index.write(batch);
  } catch {
    // 缓存写入失败不能影响扫描/发布本身。
  }
}

/** 读取文件 stat，用于 hash 校验；读不到返回 null。 */
export async function statForHash(abs) {
  try {
    const stat = await fs.stat(abs);
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}

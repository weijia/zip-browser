// dir-index 的项目侧薄封装：统一本机缓存位置、卷隔离与缓存键签名。
// 只依赖公开 npm 包 dir-index；不写数据同步组，不引入平台专属 API。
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
 * 打开「目录级」索引：按扫描根与选项隔离，schema/rules 参与键。
 *
 * 文件 hash 不再走这里 —— 那是内容事实、按卷共用，统一由 server/index-service.js
 * 的 IndexService 持有，避免同一文件被多个入口各算一遍。
 */
export async function openScanIndex(root, options = {}, cacheDir = '') {
  return openDirIndex({
    root,
    cacheDir: cacheDir || cacheRoot(),
    volumeId: volumeIdFor(root),
    options: { schema: INDEX_SCHEMA, ...options },
  });
}

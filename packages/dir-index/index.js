// dir-index —— 跨平台的本机目录索引缓存。只做缓存与增量判定，不做磁盘遍历。
// 新契约（0.2）：Source / Store / Service 三层，行为由 capabilities 决定。
export { CODES, IndexError, toIndexError } from './src/errors.js';
export { normalizeMtime, judgeFile, judgeDirEntries } from './src/freshness.js';
export { cacheKey, relPathOf, volumeIdOf, volumeRootOf } from './src/keys.js';
export { createNodeSource } from './src/source-node.js';
export { createJsonStore } from './src/store-json.js';
export { createIndexService } from './src/service.js';
export { validateRecord, normalizeRecord } from './src/record.js';

// 0.1 的旧表面：仍在被 server/scan-jobs.js 使用，Task 11 迁移完成后再删。
export { openDirIndex } from './src/indexer.js';
export {
  IS_WIN, foldKey, slash, normalizeAbs, absKey, relKey, joinRel,
  isUnder, safeSegment, defaultCacheDir,
} from './src/paths.js';
export {
  CACHE_VERSION, readJson, writeJsonAtomic, stableStringify,
  indexKey, shardKeyOf, shardFileName,
} from './src/cache-store.js';

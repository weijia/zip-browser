// dir-index —— 跨平台的本机目录索引缓存。只做缓存与增量判定，不做磁盘遍历。
export { openDirIndex } from './src/indexer.js';
export {
  IS_WIN, foldKey, slash, normalizeAbs, absKey, relKey, joinRel,
  isUnder, safeSegment, defaultCacheDir,
} from './src/paths.js';
export {
  CACHE_VERSION, readJson, writeJsonAtomic, stableStringify,
  indexKey, shardKeyOf, shardFileName,
} from './src/cache-store.js';

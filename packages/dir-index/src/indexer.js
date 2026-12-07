// 目录索引器：逐层 mtime 校验 + 文件元数据/哈希复用。
//
// 设计边界：
// - 只做「已有缓存是否还能用」的判断与缓存读写，不递归遍历磁盘（那是调用方的事）。
// - 不碰数据同步组、不写业务目录；cacheDir 由调用方指定。
// - 目录 mtime 只反映直接子项变化，因此只把变化的那一层标脏，子孙仍可复用；
//   这既符合 Windows/NTFS 语义，也符合 POSIX 语义。
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  normalizeAbs, absKey, relKey, joinRel, safeSegment, defaultCacheDir,
} from './paths.js';
import {
  CACHE_VERSION, readJson, writeJsonAtomic, indexKey, shardKeyOf,
  shardFileName, stableStringify,
} from './cache-store.js';

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function mtimeOf(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
}

/**
 * 打开一个目录索引。
 *
 * @param {object} options
 * @param {string} options.root                扫描根（绝对路径）
 * @param {string} [options.cacheDir]          本机缓存根目录；省略时用 defaultCacheDir()
 * @param {string} [options.volumeId]          卷 ID，隔离不同磁盘/不同机器
 * @param {object} [options.options={}]        扫描选项，参与缓存键（深度、规则版本、是否含 hash 等）
 * @param {number} [options.staleAfterMs]      缓存最长有效期，默认 7 天
 * @param {boolean} [options.verifyChildCount] 除 mtime 外再比对直接子项数，默认 false
 */
export async function openDirIndex({
  root,
  cacheDir,
  volumeId = '',
  options = {},
  staleAfterMs = DEFAULT_TTL_MS,
  verifyChildCount = false,
} = {}) {
  const absRoot = normalizeAbs(root);
  const rootKey = absKey(absRoot);
  const baseDir = path.resolve(cacheDir || defaultCacheDir());
  const optionsKey = stableStringify(options ?? {});
  const volume = String(volumeId ?? '');
  const dir = path.join(baseDir, 'dir-index', safeSegment(volume || 'novol'),
    indexKey(rootKey, optionsKey, volume));
  const metaFile = path.join(dir, 'meta.json');
  const shardsDir = path.join(dir, 'shards');

  let meta = null;
  const shards = new Map();
  let loaded = false;

  async function load() {
    if (loaded) return;
    loaded = true;
    const raw = await readJson(metaFile);
    if (!raw || raw.v !== CACHE_VERSION) return;
    if (raw.rootKey !== rootKey || raw.optionsKey !== optionsKey) return;
    const age = Date.now() - Number(raw.updatedAt || 0);
    if (!Number.isFinite(age) || age < 0 || age > staleAfterMs) return;
    meta = raw;
    for (const entry of Array.isArray(raw.shards) ? raw.shards : []) {
      if (!entry?.key || !entry?.file) continue;
      const shard = await readJson(path.join(shardsDir, entry.file));
      if (shard && typeof shard === 'object') shards.set(entry.key, shard);
    }
  }

  function shardFor(rel) {
    const key = shardKeyOf(rel);
    let shard = shards.get(key);
    if (!shard) {
      shard = { dirs: {}, files: {} };
      shards.set(key, shard);
    }
    return shard;
  }

  /** 只重写变更过的分片；meta 始终写，保证分片清单与内存一致。 */
  async function persist(touchedKeys = null) {
    const list = [];
    const writeSet = touchedKeys && touchedKeys.size ? touchedKeys : new Set(shards.keys());
    for (const [key, shard] of shards) {
      const file = shardFileName(key);
      if (writeSet.has(key)) await writeJsonAtomic(path.join(shardsDir, file), shard);
      list.push({ key, file });
    }
    meta = {
      v: CACHE_VERSION,
      rootKey,
      root: absRoot,
      volumeId: volume,
      optionsKey,
      createdAt: Number(meta?.createdAt) || Date.now(),
      updatedAt: Date.now(),
      shards: list,
    };
    await writeJsonAtomic(metaFile, meta);
  }

  function allDirs() {
    const rows = [];
    for (const shard of shards.values()) {
      for (const [rel, record] of Object.entries(shard.dirs || {})) rows.push([rel, record || {}]);
    }
    return rows;
  }

  async function countChildren(abs) {
    try {
      const entries = await fs.readdir(abs, { withFileTypes: true });
      return entries.length;
    } catch {
      return -1;
    }
  }

  /** 判断缓存能复用哪些子树；只做目录级 stat，不做文件级扫描。 */
  async function check({ force = false } = {}) {
    await load();
    const result = {
      root: absRoot,
      hit: Boolean(meta) && !force,
      reusable: [],
      stale: [],
      removed: [],
      meta: meta ? { ...meta } : null,
    };
    if (!meta) {
      try {
        const stat = await fs.stat(absRoot);
        if (stat.isDirectory()) {
          result.stale.push({ rel: '', path: absRoot, reason: 'no-cache', summary: null });
        }
      } catch {
        result.removed.push({ rel: '', path: absRoot, reason: 'missing' });
      }
      return result;
    }
    if (force) {
      for (const [rel, record] of allDirs()) {
        result.stale.push({
          rel, path: joinRel(absRoot, rel), reason: 'forced', summary: record.summary || null,
        });
      }
      return result;
    }

    try {
      const rootStat = await fs.stat(absRoot);
      if (!rootStat.isDirectory()) throw new Error('not a directory');
    } catch {
      for (const [rel, record] of allDirs()) {
        result.removed.push({ rel, path: joinRel(absRoot, rel), reason: 'root-missing' });
      }
      return result;
    }

    for (const [rel, record] of allDirs()) {
      const abs = joinRel(absRoot, rel);
      let stat;
      try { stat = await fs.stat(abs); } catch {
        result.removed.push({ rel, path: abs, reason: 'missing' });
        continue;
      }
      if (!stat.isDirectory()) {
        result.removed.push({ rel, path: abs, reason: 'not-a-directory' });
        continue;
      }
      const now = mtimeOf(stat.mtimeMs);
      let reason = '';
      if (now !== mtimeOf(record.mtime)) reason = 'mtime';
      if (!reason && verifyChildCount && Number.isFinite(record.childCount)
        && await countChildren(abs) !== record.childCount) {
        reason = 'children';
      }
      if (reason) {
        result.stale.push({ rel, path: abs, reason, summary: record.summary || null });
      } else {
        result.reusable.push({
          rel, path: abs, summary: record.summary || null,
          mtime: now, childCount: record.childCount ?? null,
        });
      }
    }
    return result;
  }

  /**
   * 提交扫描结果。
   * records: [{ path, type:'dir', mtime, childCount?, summary? }]
   *          [{ path, type:'file', size, mtime, hash? }]
   * 也接受 rel 代替 path，以及 dir:true / file:true。
   */
  async function write(records) {
    await load();
    const list = Array.isArray(records) ? records : [records];
    const touchedShards = new Set();
    for (const record of list) {
      if (!record || typeof record !== 'object') continue;
      const abs = record.path
        ? normalizeAbs(record.path)
        : (record.rel ? joinRel(absRoot, record.rel) : '');
      if (!abs) continue;
      const rel = relKey(abs, absRoot);
      if (rel === null) continue;
      const shard = shardFor(rel);
      touchedShards.add(shardKeyOf(rel));
      if (record.type === 'dir' || record.dir === true) {
        const previous = shard.dirs[rel] || {};
        const entry = {
          mtime: mtimeOf(record.mtime ?? record.mtimeMs ?? previous.mtime),
          // 部分写回（例如只更新 mtime）不能冲掉已有的汇总与子项数。
          summary: record.summary !== undefined ? record.summary : (previous.summary || null),
        };
        if (record.childCount !== undefined) entry.childCount = Number(record.childCount) || 0;
        else if (previous.childCount !== undefined) entry.childCount = previous.childCount;
        shard.dirs[rel] = entry;
      } else if (record.type === 'file' || record.file === true) {
        const previous = shard.files[rel] || {};
        shard.files[rel] = {
          size: Number(record.size ?? previous.size) || 0,
          mtime: mtimeOf(record.mtime ?? record.mtimeMs ?? previous.mtime),
          hash: record.hash !== undefined ? (record.hash || null) : (previous.hash || null),
        };
      }
    }
    if (touchedShards.size) await persist(touchedShards);
    return { records: list.length, shards: shards.size };
  }

  /** 哈希复用：size/mtime 与缓存一致才返回；stat 省略时只按路径返回（调用方自负校验）。 */
  async function hashFor(input, stat) {
    await load();
    const key = relKey(normalizeAbs(input), absRoot);
    if (key === null) return null;
    const record = shards.get(shardKeyOf(key))?.files?.[key];
    if (!record?.hash) return null;
    if (!stat) return record.hash;
    const size = Number(stat.size);
    const mtime = mtimeOf(stat.mtimeMs ?? stat.mtime);
    if (Number.isFinite(size) && size !== record.size) return null;
    if (mtime && mtime !== record.mtime) return null;
    return record.hash;
  }

  /** 写入阶段算出哈希后回填，供后续复用。 */
  async function rememberHash(input, stat, hash) {
    const abs = normalizeAbs(input);
    return write([{
      path: abs,
      type: 'file',
      size: stat?.size ?? 0,
      mtime: stat?.mtimeMs ?? stat?.mtime ?? 0,
      hash: hash || null,
    }]);
  }

  /** 令某个目录（含子孙）失效；祖先的汇总也一并移除，因为它们包含该子树。 */
  async function invalidate(input) {
    await load();
    const key = relKey(normalizeAbs(input), absRoot);
    if (key === null) return 0;
    const prefix = key ? `${key}/` : '';
    const ancestors = new Set();
    const parts = key ? key.split('/') : [];
    for (let index = 0; index < parts.length; index += 1) {
      ancestors.add(parts.slice(0, index).join('/'));
    }
    let removed = 0;
    for (const shard of shards.values()) {
      for (const rel of Object.keys(shard.dirs || {})) {
        const hit = !key || rel === key || (prefix && rel.startsWith(prefix)) || ancestors.has(rel);
        if (hit) { delete shard.dirs[rel]; removed += 1; }
      }
      for (const rel of Object.keys(shard.files || {})) {
        const hit = !key || rel === key || (prefix && rel.startsWith(prefix));
        if (hit) { delete shard.files[rel]; removed += 1; }
      }
    }
    if (removed) await persist();
    return removed;
  }

  async function clear() {
    shards.clear();
    meta = null;
    loaded = true;
    await fs.rm(dir, { recursive: true, force: true });
  }

  return {
    root: absRoot,
    volumeId: volume,
    optionsKey,
    cacheDir: baseDir,
    indexDir: dir,
    check,
    write,
    hashFor,
    rememberHash,
    invalidate,
    clear,
    snapshot: () => (meta ? { ...meta } : null),
  };
}

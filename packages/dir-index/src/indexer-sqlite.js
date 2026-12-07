// 目录索引的 SQLite 后端：判断逻辑与 indexer.js 完全一致，只把存储换掉。
//
// 原来是「每个 indexKey 一个目录 + meta.json + shards/*.json」：一个卷扫过
// 几十个根路径就能散出上千个小文件。现在改成一个卷一个 dir.db，
// 三层表（indexes / dirs / files）按 index_key 隔离，写入仍按分片键整片替换，
// 因此写放大与旧实现相同。
//
// 需要 Node >= 22.5（node:sqlite），只在 dir-index/sqlite 子路径里引入。
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  normalizeAbs, absKey, relKey, joinRel, safeSegment, defaultCacheDir,
} from './paths.js';
import {
  CACHE_VERSION, indexKey, shardKeyOf, stableStringify,
} from './cache-store.js';
import { IndexError } from './errors.js';

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** 一个卷一个库，与文件 hash 的 hash.db 并列摆放。 */
export const DIR_DB_NAME = 'dir.db';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS indexes (
    index_key TEXT PRIMARY KEY,
    root TEXT NOT NULL,
    root_key TEXT NOT NULL,
    volume_id TEXT NOT NULL,
    options_key TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS dirs (
    index_key TEXT NOT NULL,
    shard TEXT NOT NULL,
    rel TEXT NOT NULL,
    mtime INTEGER NOT NULL,
    child_count INTEGER,
    summary TEXT,
    PRIMARY KEY (index_key, rel)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS files (
    index_key TEXT NOT NULL,
    shard TEXT NOT NULL,
    rel TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime INTEGER NOT NULL,
    hash TEXT,
    PRIMARY KEY (index_key, rel)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS dirs_by_shard ON dirs(index_key, shard);
  CREATE INDEX IF NOT EXISTS files_by_shard ON files(index_key, shard);
`;

function mtimeOf(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
}

function parseSummary(text) {
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/**
 * 打开一个目录索引（SQLite 版）。参数与返回形状同 openDirIndex()，
 * 额外提供 close()：不关连接，Windows 上删不掉 dir.db。
 *
 * @param {object} options
 * @param {string} options.root                扫描根（绝对路径）
 * @param {string} [options.cacheDir]          本机缓存根目录；省略时用 defaultCacheDir()
 * @param {string} [options.volumeId]          卷 ID，隔离不同磁盘/不同机器
 * @param {object} [options.options={}]        扫描选项，参与缓存键
 * @param {number} [options.staleAfterMs]      缓存最长有效期，默认 7 天
 * @param {boolean} [options.verifyChildCount] 除 mtime 外再比对直接子项数，默认 false
 * @param {Function} [options.openDatabase]    注入数据库工厂（测试用）
 */
export async function openDirIndexSqlite({
  root,
  cacheDir,
  volumeId = '',
  options = {},
  staleAfterMs = DEFAULT_TTL_MS,
  verifyChildCount = false,
  openDatabase = (target) => new DatabaseSync(target),
} = {}) {
  const absRoot = normalizeAbs(root);
  const rootKey = absKey(absRoot);
  const baseDir = path.resolve(cacheDir || defaultCacheDir());
  const optionsKey = stableStringify(options ?? {});
  const volume = String(volumeId ?? '');
  const dir = path.join(baseDir, 'dir-index', safeSegment(volume || 'novol'),
    indexKey(rootKey, optionsKey, volume));
  const id = path.basename(dir);
  const dbFile = path.join(path.dirname(dir), DIR_DB_NAME);

  let db;
  let closed = false;
  try {
    await fs.mkdir(path.dirname(dbFile), { recursive: true });
    db = openDatabase(dbFile);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA busy_timeout = 3000');
    db.exec(SCHEMA);
  } catch (err) {
    try { db?.close(); } catch { /* 已经关掉 */ }
    throw new IndexError('io', dbFile, String(err?.message || err));
  }

  const assertOpen = () => {
    if (closed) throw new IndexError('closed', dbFile);
  };

  const sql = {
    meta: db.prepare('SELECT * FROM indexes WHERE index_key = ?'),
    dirs: db.prepare('SELECT rel, shard, mtime, child_count, summary FROM dirs WHERE index_key = ?'),
    files: db.prepare('SELECT rel, shard, size, mtime, hash FROM files WHERE index_key = ?'),
    delDirs: db.prepare('DELETE FROM dirs WHERE index_key = ? AND shard = ?'),
    delFiles: db.prepare('DELETE FROM files WHERE index_key = ? AND shard = ?'),
    insDir: db.prepare('INSERT INTO dirs (index_key, shard, rel, mtime, child_count, summary) VALUES (?, ?, ?, ?, ?, ?)'),
    insFile: db.prepare('INSERT INTO files (index_key, shard, rel, size, mtime, hash) VALUES (?, ?, ?, ?, ?, ?)'),
    delAllDirs: db.prepare('DELETE FROM dirs WHERE index_key = ?'),
    delAllFiles: db.prepare('DELETE FROM files WHERE index_key = ?'),
    upsertMeta: db.prepare(`
      INSERT INTO indexes (index_key, root, root_key, volume_id, options_key, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(index_key) DO UPDATE SET
        root=excluded.root, root_key=excluded.root_key, volume_id=excluded.volume_id,
        options_key=excluded.options_key, created_at=excluded.created_at, updated_at=excluded.updated_at
    `),
    dropMeta: db.prepare('DELETE FROM indexes WHERE index_key = ?'),
  };

  let meta = null;
  const shards = new Map();
  let loaded = false;

  function readMeta() {
    const row = sql.meta.get(id);
    if (!row) return null;
    return {
      v: CACHE_VERSION,
      rootKey: row.root_key,
      root: row.root,
      volumeId: row.volume_id,
      optionsKey: row.options_key,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async function load() {
    assertOpen();
    if (loaded) return;
    loaded = true;
    const raw = readMeta();
    if (!raw || raw.v !== CACHE_VERSION) return;
    if (raw.rootKey !== rootKey || raw.optionsKey !== optionsKey) return;
    const age = Date.now() - Number(raw.updatedAt || 0);
    if (!Number.isFinite(age) || age < 0 || age > staleAfterMs) return;
    const keys = new Set();
    for (const row of sql.dirs.all(id)) {
      const key = row.shard;
      let shard = shards.get(key);
      if (!shard) { shard = { dirs: {}, files: {} }; shards.set(key, shard); }
      const entry = { mtime: Number(row.mtime) || 0, summary: parseSummary(row.summary) };
      if (row.child_count != null) entry.childCount = Number(row.child_count) || 0;
      shard.dirs[row.rel] = entry;
      keys.add(key);
    }
    for (const row of sql.files.all(id)) {
      const key = row.shard;
      let shard = shards.get(key);
      if (!shard) { shard = { dirs: {}, files: {} }; shards.set(key, shard); }
      shard.files[row.rel] = {
        size: Number(row.size) || 0,
        mtime: Number(row.mtime) || 0,
        hash: row.hash || null,
      };
      keys.add(key);
    }
    meta = { ...raw, shards: [...keys].map((key) => ({ key, file: null })) };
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
    assertOpen();
    const writeSet = touchedKeys && touchedKeys.size ? touchedKeys : new Set(shards.keys());
    const updatedAt = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const key of writeSet) {
        const shard = shards.get(key) || { dirs: {}, files: {} };
        sql.delDirs.run(id, key);
        sql.delFiles.run(id, key);
        for (const [rel, record] of Object.entries(shard.dirs || {})) {
          sql.insDir.run(
            id, key, rel, mtimeOf(record?.mtime),
            record?.childCount ?? null,
            record?.summary ? JSON.stringify(record.summary) : null,
          );
        }
        for (const [rel, record] of Object.entries(shard.files || {})) {
          sql.insFile.run(
            id, key, rel, Number(record?.size) || 0, mtimeOf(record?.mtime), record?.hash || null,
          );
        }
      }
      meta = {
        v: CACHE_VERSION,
        rootKey,
        root: absRoot,
        volumeId: volume,
        optionsKey,
        createdAt: Number(meta?.createdAt) || Date.now(),
        updatedAt,
        shards: [...shards.keys()].map((key) => ({ key, file: null })),
      };
      sql.upsertMeta.run(
        id, meta.root, meta.rootKey, meta.volumeId, meta.optionsKey, meta.createdAt, meta.updatedAt,
      );
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* 已经回滚 */ }
      throw new IndexError('io', dbFile, String(err?.message || err));
    }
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
      for (const [rel] of allDirs()) {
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
    assertOpen();
    db.exec('BEGIN IMMEDIATE');
    try {
      sql.delAllDirs.run(id);
      sql.delAllFiles.run(id);
      sql.dropMeta.run(id);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* 已经回滚 */ }
      throw new IndexError('io', dbFile, String(err?.message || err));
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    try { db.close(); } catch { /* 已关闭 */ }
  }

  return {
    root: absRoot,
    volumeId: volume,
    optionsKey,
    cacheDir: baseDir,
    indexDir: dir,
    dbFile,
    check,
    write,
    hashFor,
    rememberHash,
    invalidate,
    clear,
    close,
    snapshot: () => (meta ? { ...meta } : null),
  };
}

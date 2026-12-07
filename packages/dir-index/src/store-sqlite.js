// SQLite Store（可选后端）：WAL + 单事务批量写。只在 ./sqlite 子路径里引入，
// 因此不影响核心对 Node 18 的兼容。
//
// 同一子路径还导出目录索引的 SQLite 后端 openDirIndexSqlite（见 indexer-sqlite.js）：
// 两者都用 node:sqlite，都要求 Node >= 22.5。
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import fs from 'node:fs/promises';
import { IndexError } from './errors.js';
import { normalizeRecord, validateRecord } from './record.js';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS records (
    key TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    size INTEGER,
    mtime_ms REAL NOT NULL,
    ino TEXT,
    hash TEXT,
    file_count INTEGER,
    total_size INTEGER,
    summary_as_of INTEGER,
    summary_exact INTEGER,
    computed_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS records_by_hash ON records(hash);
`;

function toRecord(row) {
  if (!row) return null;
  const record = {
    key: row.key,
    kind: row.kind,
    mtimeMs: row.mtime_ms,
    computedAt: row.computed_at,
  };
  if (row.size != null) record.size = row.size;
  if (row.ino != null) record.ino = row.ino;
  if (row.hash != null) record.hash = row.hash;
  if (row.file_count != null) {
    record.summary = {
      fileCount: row.file_count,
      totalSize: row.total_size,
      asOf: row.summary_as_of,
      exact: Boolean(row.summary_exact),
    };
  }
  return record;
}

export async function createSqliteStore({ file, openDatabase = (target) => new DatabaseSync(target) } = {}) {
  if (!file) throw new IndexError('io', '', 'file is required');
  await fs.mkdir(path.dirname(file), { recursive: true });

  let db;
  try {
    db = openDatabase(file);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA busy_timeout = 3000');
    db.exec(SCHEMA);
  } catch (err) {
    throw new IndexError('io', file, String(err?.message || err));
  }

  const insert = db.prepare(`
    INSERT INTO records (key, kind, size, mtime_ms, ino, hash, file_count, total_size, summary_as_of, summary_exact, computed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      kind=excluded.kind, size=excluded.size, mtime_ms=excluded.mtime_ms, ino=excluded.ino,
      hash=excluded.hash, file_count=excluded.file_count, total_size=excluded.total_size,
      summary_as_of=excluded.summary_as_of, summary_exact=excluded.summary_exact, computed_at=excluded.computed_at
  `);
  const selectOne = db.prepare('SELECT * FROM records WHERE key = ?');
  const selectByHash = db.prepare('SELECT key FROM records WHERE hash = ?');
  const countAll = db.prepare('SELECT COUNT(*) AS n FROM records');

  const counters = { hits: 0, misses: 0, rejected: 0 };
  let closed = false;

  const assertOpen = () => {
    if (closed) throw new IndexError('closed', file);
  };

  function runInsert(record) {
    insert.run(
      record.key,
      record.kind,
      record.kind === 'file' ? Number(record.size) : null,
      record.mtimeMs,
      record.ino ?? null,
      record.hash ?? null,
      record.summary?.fileCount ?? null,
      record.summary?.totalSize ?? null,
      record.summary?.asOf ?? null,
      record.summary ? (record.summary.exact ? 1 : 0) : null,
      record.computedAt,
    );
  }

  return {
    async get(key) {
      assertOpen();
      const record = toRecord(selectOne.get(key));
      if (record) counters.hits += 1;
      else counters.misses += 1;
      return record;
    },

    async put(record) {
      return this.putMany([record]);
    },

    async putMany(records) {
      assertOpen();
      const rows = [];
      for (const record of records || []) {
        if (validateRecord(record)) {
          counters.rejected += 1;
          continue;
        }
        rows.push(normalizeRecord(record));
      }
      if (!rows.length) return;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const record of rows) runInsert(record);
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* 已经回滚 */ }
        throw new IndexError('io', file, String(err?.message || err));
      }
    },

    async byHash(hash) {
      assertOpen();
      if (!hash) return [];
      return selectByHash.all(hash).map((row) => row.key);
    },

    async evict({ maxAgeMs, maxEntries } = {}) {
      assertOpen();
      let removed = 0;
      if (Number.isFinite(maxAgeMs) && maxAgeMs >= 0) {
        const cutoff = Date.now() - maxAgeMs;
        removed += db.prepare('DELETE FROM records WHERE computed_at < ?').run(cutoff).changes;
      }
      if (Number.isFinite(maxEntries) && maxEntries >= 0) {
        removed += db.prepare(`
          DELETE FROM records WHERE key NOT IN (
            SELECT key FROM records ORDER BY computed_at DESC LIMIT ?
          )
        `).run(maxEntries).changes;
      }
      return Number(removed) || 0;
    },

    stats() {
      return { ...counters, entries: Number(countAll.get().n) || 0 };
    },

    async close() {
      if (closed) return;
      closed = true;
      try { db.close(); } catch { /* 已关闭 */ }
    },
  };
}

export { openDirIndexSqlite } from './indexer-sqlite.js';
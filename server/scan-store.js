// 扫描任务的本地快照库：任务元信息 + 每个目录一行统计，统一进 SQLite。
//
// 原来一个任务要落两个文件（`<id>.jsonl` 放目录行、`<id>.json` 放结果），
// 扫几次就是几十个散文件，清理还得按后缀配对删。现在一个缓存根一个 jobs.db：
// 任务在 jobs 表里一行，目录记录在 job_dirs 表里按 rowid 顺序追加，
// 回放就是按 job_id 顺序读一遍。
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const JOBS_DB_NAME = 'jobs.db';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    paths TEXT NOT NULL,
    results TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    ended_at INTEGER,
    state TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS job_dirs (
    rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL,
    path TEXT NOT NULL,
    parent TEXT,
    depth INTEGER NOT NULL,
    file_count INTEGER NOT NULL,
    total_size INTEGER NOT NULL,
    total_size_on_disk INTEGER NOT NULL,
    dirs INTEGER NOT NULL,
    partial INTEGER NOT NULL,
    exact INTEGER NOT NULL,
    as_of INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS job_dirs_by_job ON job_dirs(job_id, rowid);
`;

function safeParse(text, fallback) {
  try {
    const value = JSON.parse(text);
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * 打开（或复用）某个缓存根的 jobs 库。
 * 同一进程同一路径只开一个连接；调用方不要自己关，进程退出时 OS 会释放。
 */
export async function openJobsStore(root) {
  const dir = path.resolve(String(root || ''));
  const existing = stores.get(dir);
  if (existing) return existing;
  const file = path.join(dir, JOBS_DB_NAME);
  await fs.mkdir(dir, { recursive: true });
  const store = await createJobsStore(file);
  stores.set(dir, store);
  return store;
}

const stores = new Map();

/** 仅给测试用：关掉连接并清掉登记，之后可删目录。 */
export async function closeJobsStore(root) {
  const dir = path.resolve(String(root || ''));
  const store = stores.get(dir);
  if (!store) return;
  stores.delete(dir);
  await store.close();
}

async function createJobsStore(file) {
  let db;
  try {
    db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA busy_timeout = 3000');
    db.exec(SCHEMA);
  } catch (err) {
    try { db?.close(); } catch { /* 已经关掉 */ }
    throw err;
  }

  const sql = {
    upsertJob: db.prepare(`
      INSERT INTO jobs (id, paths, results, created_at, ended_at, state)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        paths=excluded.paths, results=excluded.results,
        ended_at=excluded.ended_at, state=excluded.state
    `),
    getJob: db.prepare('SELECT * FROM jobs WHERE id = ?'),
    insDir: db.prepare(`
      INSERT INTO job_dirs
        (job_id, path, parent, depth, file_count, total_size, total_size_on_disk, dirs, partial, exact, as_of)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    dirsOf: db.prepare('SELECT * FROM job_dirs WHERE job_id = ? ORDER BY rowid ASC'),
    countDirs: db.prepare('SELECT COUNT(*) AS n FROM job_dirs WHERE job_id = ?'),
    listJobs: db.prepare('SELECT id, COALESCE(ended_at, created_at) AS at FROM jobs ORDER BY at DESC'),
    delJob: db.prepare('DELETE FROM jobs WHERE id = ?'),
    delDirs: db.prepare('DELETE FROM job_dirs WHERE job_id = ?'),
  };

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* 已经回滚 */ }
      throw err;
    }
  }

  return {
    file,

    /** 任务创建或收尾：元信息整行覆盖。 */
    async putJob({ id, paths = [], results = [], createdAt = Date.now(), endedAt = null, state = 'running' }) {
      sql.upsertJob.run(
        String(id), JSON.stringify(paths), JSON.stringify(results),
        Number(createdAt) || Date.now(),
        endedAt == null ? null : Number(endedAt),
        String(state),
      );
    },

    async getJob(id) {
      const row = sql.getJob.get(String(id));
      if (!row) return null;
      return {
        id: row.id,
        paths: safeParse(row.paths, []),
        results: safeParse(row.results, []),
        createdAt: row.created_at,
        endedAt: row.ended_at,
        state: row.state,
      };
    },

    /** 目录行按批追加；一个任务一次事务。 */
    async appendDirs(jobId, records) {
      const rows = Array.isArray(records) ? records : [];
      if (!rows.length) return 0;
      tx(() => {
        for (const record of rows) {
          sql.insDir.run(
            String(jobId),
            String(record?.path ?? ''),
            String(record?.parent ?? ''),
            Number(record?.depth) || 0,
            Number(record?.fileCount) || 0,
            Number(record?.totalSize) || 0,
            Number(record?.totalSizeOnDisk) || 0,
            Number(record?.dirs) || 0,
            record?.partial ? 1 : 0,
            record?.exact ? 1 : 0,
            Number(record?.asOf) || 0,
          );
        }
      });
      return rows.length;
    },

    /** 按写入顺序回放；游标式迭代，不把整棵树的记录读进内存。 */
    dirsOf(jobId) {
      return sql.dirsOf.iterate(String(jobId));
    },

    countDirs(jobId) {
      return Number(sql.countDirs.get(String(jobId))?.n) || 0;
    },

    /**
     * 淘汰旧任务：正在跑的不删，按收尾时间保留最近 maxJobs 个且不超过 ttlMs。
     * 返回删掉的任务数。
     */
    async prune({ ttlMs, maxJobs, keep = [] } = {}) {
      const keepSet = new Set(keep.map(String));
      const cutoff = Number.isFinite(ttlMs) && ttlMs >= 0 ? Date.now() - ttlMs : -Infinity;
      const rows = sql.listJobs.all();
      const doomed = [];
      rows.forEach((row, index) => {
        if (keepSet.has(row.id)) return;
        const expired = Number(row.at) < cutoff;
        const overflow = Number.isFinite(maxJobs) && index >= maxJobs;
        if (expired || overflow) doomed.push(row.id);
      });
      if (!doomed.length) return 0;
      tx(() => {
        for (const id of doomed) {
          sql.delDirs.run(id);
          sql.delJob.run(id);
        }
      });
      return doomed.length;
    },

    async close() {
      try { db.close(); } catch { /* 已关闭 */ }
    },
  };
}

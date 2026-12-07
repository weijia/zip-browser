// JSON Store：分片 + 原子替换。读取以目录为准，不依赖任何中心清单。
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { IndexError } from './errors.js';
import { normalizeRecord, validateRecord } from './record.js';

function shardNameOf(key) {
  const hex = crypto.createHash('sha1').update(String(key)).digest('hex');
  return `${hex.slice(0, 2)}.jsonl`;
}

export async function createJsonStore({ dir, io = fs } = {}) {
  if (!dir) throw new IndexError('io', '', 'dir is required');
  const shardDir = path.join(dir, 'shards');
  await io.mkdir(shardDir, { recursive: true });

  const cache = new Map(); // shardName -> Map(key -> record)
  const counters = { hits: 0, misses: 0, rejected: 0 };
  let closed = false;

  const assertOpen = () => {
    if (closed) throw new IndexError('closed', dir);
  };

  async function loadShard(name) {
    if (cache.has(name)) return cache.get(name);
    let text = '';
    try {
      text = await io.readFile(path.join(shardDir, name), 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const map = new Map();
    for (const line of text.split('\n')) {
      const raw = line.trim();
      if (!raw) continue;
      try {
        const row = JSON.parse(raw);
        if (row && typeof row.key === 'string') map.set(row.key, row);
      } catch {
        // 坏行跳过：缓存是派生物，宁可 miss 也不能让整份索引读不出来
      }
    }
    cache.set(name, map);
    return map;
  }

  async function listShards() {
    const names = await io.readdir(shardDir);
    return names.filter((name) => name.endsWith('.jsonl'));
  }

  async function allRecords() {
    const out = [];
    for (const name of await listShards()) {
      for (const record of (await loadShard(name)).values()) out.push(record);
    }
    return out;
  }

  /**
   * Windows 上目标分片正被另一个实例替换时，rename 会短暂 EPERM/EBUSY。
   * 这不是数据错误，退让重试即可；多次仍失败才当 io 上报。
   */
  async function renameWithRetry(from, to, attempts = 5) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await io.rename(from, to);
        return;
      } catch (err) {
        const transient = err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES';
        if (!transient || attempt >= attempts - 1) throw err;
        await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
      }
    }
  }

  /** 用整片替换的方式写一组分片，失败则回滚已替换的分片。 */
  async function writeShards(groups) {
    const undo = [];
    try {
      for (const [name, map] of groups) {
        const file = path.join(shardDir, name);
        let previous = null;
        try {
          previous = await io.readFile(file, 'utf8');
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }
        const text = `${[...map.values()].map((row) => JSON.stringify(row)).join('\n')}\n`;
        const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
        await io.writeFile(tmp, text, 'utf8');
        await renameWithRetry(tmp, file);
        undo.push({ file, previous });
        cache.set(name, map);
      }
    } catch (err) {
      for (const { file, previous } of undo.reverse()) {
        try {
          if (previous === null) await io.unlink(file);
          else await io.writeFile(file, previous, 'utf8');
        } catch {
          // 回滚尽力而为：留下的记录仍然是合法的旧值
        }
      }
      cache.clear();
      if (err instanceof IndexError) throw err;
      throw new IndexError('io', dir, String(err?.message || err));
    }
  }

  return {
    async get(key) {
      assertOpen();
      const name = shardNameOf(key);
      const map = await loadShard(name);
      const record = map.get(key) || null;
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
      const groups = new Map();
      for (const row of rows) {
        const name = shardNameOf(row.key);
        if (!groups.has(name)) groups.set(name, new Map(await loadShard(name)));
        groups.get(name).set(row.key, row);
      }
      await writeShards(groups);
    },

    async byHash(hash) {
      assertOpen();
      if (!hash) return [];
      return (await allRecords()).filter((record) => record.hash === hash).map((record) => record.key);
    },

    async evict({ maxAgeMs, maxEntries } = {}) {
      assertOpen();
      const records = await allRecords();
      let doomed = new Set();
      if (Number.isFinite(maxAgeMs) && maxAgeMs >= 0) {
        const cutoff = Date.now() - maxAgeMs;
        doomed = new Set(records.filter((record) => Number(record.computedAt) < cutoff).map((record) => record.key));
      }
      if (Number.isFinite(maxEntries) && maxEntries >= 0 && records.length > maxEntries) {
        const keep = new Set(
          [...records].sort((a, b) => Number(b.computedAt) - Number(a.computedAt)).slice(0, maxEntries).map((r) => r.key),
        );
        for (const record of records) if (!keep.has(record.key)) doomed.add(record.key);
      }
      if (!doomed.size) return 0;
      const groups = new Map();
      for (const record of records) {
        if (doomed.has(record.key)) continue;
        const name = shardNameOf(record.key);
        if (!groups.has(name)) groups.set(name, new Map());
        groups.get(name).set(record.key, record);
      }
      const touched = new Set([...doomed].map(shardNameOf));
      for (const name of touched) if (!groups.has(name)) groups.set(name, new Map());
      await writeShards(groups);
      return doomed.size;
    },

    stats() {
      return { ...counters, entries: [...cache.values()].reduce((sum, map) => sum + map.size, 0) };
    },

    async close() {
      closed = true;
      cache.clear();
    },
  };
}
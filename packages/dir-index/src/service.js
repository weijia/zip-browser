// IndexService：唯一负责「谁去读盘」的地方。去重、排队、取消都在这里，
// 但所有状态都是实例级的，不碰模块级单例。
import crypto from 'node:crypto';
import path from 'node:path';
import { IndexError, toIndexError } from './errors.js';
import { judgeFile } from './freshness.js';
import { cacheKey, relPathOf, volumeIdOf, volumeRootOf } from './keys.js';

const PRIORITY = { publish: 0, scan: 1, background: 2 };

export function createIndexService({ source, store, concurrency = 4, now = Date.now } = {}) {
  if (!source) throw new IndexError('io', '', 'source is required');
  if (!store) throw new IndexError('io', '', 'store is required');

  const fold = { caseFold: Boolean(source.capabilities?.caseFold) };
  const inflight = new Map();
  const queues = [[], [], []];
  const counters = { computed: 0, coalesced: 0, cached: 0 };
  let active = 0;
  let closed = false;

  const assertOpen = () => {
    if (closed) throw new IndexError('closed', '');
  };

  function keyOf(absPath) {
    return cacheKey(volumeIdOf(absPath), relPathOf(absPath, volumeRootOf(absPath), fold), fold);
  }

  function pump() {
    if (closed) return;
    while (active < concurrency) {
      const next = queues[0].shift() || queues[1].shift() || queues[2].shift();
      if (!next) return;
      active += 1;
      Promise.resolve()
        .then(next.fn)
        .then(next.resolve, next.reject)
        .finally(() => {
          active -= 1;
          pump();
        });
    }
  }

  function schedule(fn, priority = 'scan') {
    return new Promise((resolve, reject) => {
      const index = PRIORITY[priority] ?? 1;
      queues[index].push({ fn, resolve, reject });
      pump();
    });
  }

  async function hashFile(absPath, signal) {
    const digest = crypto.createHash('sha256');
    for await (const chunk of source.openStream(absPath, { signal })) digest.update(chunk);
    return `sha256:${digest.digest('hex')}`;
  }

  /**
   * 挂到一次在途计算上。中止只影响本订阅者；最后一个订阅者走了才真正停掉读盘。
   */
  async function joinJob(job, signal, absPath = '') {
    job.refs += 1;
    let released = false;
    let onAbort = null;
    const aborted = new Promise((_, reject) => {
      if (!signal) return;
      onAbort = () => reject(new IndexError('aborted', absPath));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    const release = () => {
      if (released) return;
      released = true;
      job.refs -= 1;
      if (onAbort) signal.removeEventListener('abort', onAbort);
      if (job.refs <= 0 && !job.settled) job.controller.abort();
    };
    try {
      return await Promise.race([job.promise, aborted]);
    } finally {
      release();
    }
  }

  function startJob(key, absPath, info, priority) {
    const controller = new AbortController();
    const job = { refs: 0, controller, settled: false, promise: null };
    job.promise = schedule(async () => {
      const cached = await store.get(key).catch(() => null);
      if (cached && cached.hash && judgeFile(cached, info) === 'fresh') {
        counters.cached += 1;
        return { hash: cached.hash, via: 'cache' };
      }
      if (controller.signal.aborted) throw new IndexError('aborted', absPath);
      const hash = await hashFile(absPath, controller.signal);
      counters.computed += 1;
      if (!controller.signal.aborted) {
        await store.put({
          key,
          kind: 'file',
          size: info.size,
          mtimeMs: info.mtimeMs,
          ino: info.ino ?? null,
          hash,
          computedAt: now(),
        }).catch(() => {});
      }
      return { hash, via: 'computed' };
    }, priority).finally(() => {
      job.settled = true;
      // 只清理自己：中途被放弃的任务不能把后来者的在途记录删掉。
      if (inflight.get(key) === job) inflight.delete(key);
    });
    inflight.set(key, job);
    return job;
  }

  return {
    async hash(absPath, { signal, priority = 'scan' } = {}) {
      assertOpen();
      const abs = String(absPath || '');
      let info;
      try {
        info = await source.stat(abs);
      } catch (err) {
        throw toIndexError(err, abs);
      }
      if (info.kind !== 'file') throw new IndexError('unsupported', abs, 'not a file');
      const key = keyOf(abs);
      const running = inflight.get(key);
      // 已被取消的任务不再接受新订阅者：宁可重开一次，也不能让后来者跟着失败。
      if (running && !running.controller.signal.aborted) {
        counters.coalesced += 1;
        const result = await joinJob(running, signal, abs);
        return { hash: result.hash, source: 'coalesced' };
      }
      const job = startJob(key, abs, info, priority);
      const result = await joinJob(job, signal, abs);
      return { hash: result.hash, source: result.via };
    },

    async scan(root, {
      recursive = true, depth = Infinity, exactSize = false, refresh = false, signal, onEvent,
    } = {}) {
      assertOpen();
      const rootAbs = path.resolve(String(root || ''));
      const volumeRoot = volumeRootOf(rootAbs);
      const summary = { dirs: 0, files: 0, size: 0, asOf: now(), exact: true, partial: false };
      const emit = async (event) => {
        if (onEvent) await onEvent(event);
      };

      async function walk(abs, level) {
        if (signal?.aborted) throw new IndexError('aborted', abs);
        const info = await source.stat(abs);
        if (info.kind !== 'dir') throw new IndexError('unsupported', abs, 'not a directory');
        summary.dirs += 1;
        const children = await source.readdir(abs);
        const rows = [];
        let fileCount = 0;
        let totalSize = 0;
        for (const child of children) {
          if (signal?.aborted) throw new IndexError('aborted', abs);
          const childAbs = path.join(abs, child.name);
          if (child.kind === 'file') {
            const st = await source.stat(childAbs);
            const size = Number(st.size) || 0;
            summary.files += 1;
            summary.size += size;
            fileCount += 1;
            totalSize += size;
            rows.push({ name: child.name, kind: 'file', size, mtimeMs: st.mtimeMs });
          } else {
            rows.push({ name: child.name, kind: 'dir' });
            if (recursive && level < depth) await walk(childAbs, level + 1);
            else summary.partial = true;
          }
        }
        await emit({ type: 'dir', path: abs, rows });
        await store.put({
          key: cacheKey(volumeIdOf(abs), relPathOf(abs, volumeRoot, fold), fold),
          kind: 'dir',
          mtimeMs: info.mtimeMs,
          summary: { fileCount, totalSize, asOf: now(), exact: true },
          computedAt: now(),
        }).catch(() => {});
        await emit({ type: 'progress', dirs: summary.dirs, files: summary.files, size: summary.size });
      }

      await walk(rootAbs, 0);
      await emit({ type: 'done', summary });
      return summary;
    },

    stats() {
      const base = typeof store.stats === 'function' ? store.stats() : {};
      return { ...base, computed: counters.computed, coalesced: counters.coalesced, cached: counters.cached };
    },

    async close() {
      if (closed) return;
      closed = true;
      for (const job of inflight.values()) job.controller.abort();
      inflight.clear();
      for (const queue of queues) queue.length = 0;
      await store.close?.();
    },
  };
}
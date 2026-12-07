import { P } from './platform.js';
// 目录体积/树扫描的长任务层。
//
// 目的：不再让一个 HTTP 请求把整棵大目录扫完才回包。任务在后台推进，
// 前端通过一条 NDJSON 流拿进度；目录记录按批次追加到本机缓存，不写同步组。
//
// 缓存位置默认跟着程序目录（<程序根>/scan-cache，见 dir-index-store.js），
// 与 ZenFS 数据组无关；ZIPB_SCAN_CACHE 可显式改到别处。
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import readline from 'node:readline';
import path from 'node:path';
import crypto from 'node:crypto';
import { HttpError } from './util.js';
import { normalizeLocalPath, isPathAllowed } from './fs-service.js';
import { cacheRoot, openScanIndex } from './dir-index-store.js';

export const MAX_SCAN_DEPTH = 24;
const FILE_CONCURRENCY = 16;
const FILE_BATCH = 256;
const DIR_BATCH = 200;
const EVENT_LIMIT = 2000;
const DEFAULT_MAX_PATHS = 40;
const SUMMARY_TTL_MS = 2 * 60 * 1000;
const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX_JOBS = 8;
const SKIP_NAMES = new Set(['.dir-struct-id']);

const jobs = new Map();
const summaryCache = new Map(); // 根路径 + mtime -> 最近一次完整统计
let cacheRootPromise = null;

function assertAllowed(abs) {
  if (!isPathAllowed(abs)) throw new HttpError(403, '该目录未在本次会话中打开，拒绝扫描');
}

function clampDepth(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return MAX_SCAN_DEPTH;
  return Math.max(1, Math.min(MAX_SCAN_DEPTH, Math.floor(n)));
}

async function ensureCacheRoot() {
  if (!cacheRootPromise) {
    cacheRootPromise = fs.mkdir(cacheRoot(), { recursive: true }).then(() => cacheRoot());
  }
  return cacheRootPromise;
}

function jobPaths() {
  const files = new Set();
  // 只保护正在跑的任务；已完成任务的快照按 TTL/容量淘汰。
  for (const [id, job] of jobs) {
    if (job.state !== 'running') continue;
    files.add(`${id}.jsonl`);
    files.add(`${id}.json`);
    if (job.cacheFile) {
      const base = path.basename(job.cacheFile);
      files.add(base);
      files.add(base.replace(/\.jsonl$/, '.json'));
    }
  }
  return files;
}

/** 清理本机过期快照；正在跑的任务不删。 */
async function pruneCache(root) {
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  const active = jobPaths();
  const metas = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json'));
  const rows = [];
  for (const entry of metas) {
    if (active.has(entry.name)) continue;
    const full = path.join(root, entry.name);
    try {
      const stat = await fs.stat(full);
      rows.push({ name: entry.name, full, at: stat.mtimeMs });
    } catch {
      // 读不到的旧条目忽略
    }
  }
  rows.sort((a, b) => b.at - a.at);
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (index < CACHE_MAX_JOBS && Date.now() - row.at <= CACHE_TTL_MS) continue;
    try {
      await fs.unlink(row.full);
      await fs.unlink(row.full.replace(/\.json$/, '.jsonl')).catch(() => {});
    } catch {
      // 清理失败不影响新任务
    }
  }
}

function cacheKey(abs, mtime) {
  return `${String(abs).toLowerCase()}\0${Number(mtime) || 0}`;
}

async function rootMtime(abs) {
  try {
    const stat = await fs.stat(abs);
    return Number(stat.mtimeMs) || 0;
  } catch {
    return 0;
  }
}

function relUnder(root, abs) {
  const rel = path.relative(root, abs);
  if (!rel) return '';
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${path.sep}`)) return null;
  return rel.split(path.sep).join('/');
}

/**
 * 逐层 mtime 校验后的复用计划：未变化的子树直接回放缓存汇总，
 * 脏目录及其祖先重扫。
 * refresh / exactSize 都要求「不要旧数字」，因此不给复用集合，
 * 但索引仍然打开——扫描完还要把新结果写回去。
 */
async function prepareIndexPlan(root, maxDepth, force) {
  const index = await openScanIndex(root, { kind: 'scan-jobs', maxDepth, rules: 'v1' }).catch(() => null);
  if (!index) return null;
  const plan = { index, reuse: new Map(), pending: [] };
  if (force) return plan;
  const check = await index.check().catch(() => null);
  if (!check) return null;
  const dirty = new Set();
  for (const row of check.stale) dirty.add(row.rel);
  for (const row of check.removed) {
    dirty.add(row.rel);
    await index.invalidate(row.path).catch(() => {});
  }
  for (const row of check.reusable) {
    const summary = row.summary;
    if (!summary || summary.partial || !(Number(summary.dirs) > 0)) continue;
    plan.reuse.set(row.rel, summary);
  }
  // 子树里有任一层变了，祖先的汇总就不能直接用，必须重算。
  for (const rel of [...plan.reuse.keys()]) {
    const prefix = rel ? `${rel}/` : '';
    for (const dirtyRel of dirty) {
      if (dirtyRel !== rel && dirtyRel.startsWith(prefix)) {
        plan.reuse.delete(rel);
        break;
      }
    }
  }
  return plan;
}

/** 把未变化的子树按「子在前、父在后」回放，前端仍能进入子目录看体积。 */
async function replaySubtree(job, state, plan, rel, summary) {
  const prefix = rel ? `${rel}/` : '';
  const descendants = [...plan.reuse.entries()]
    .filter(([key]) => key.startsWith(prefix) && key !== rel)
    .sort((a, b) => b[0].split('/').length - a[0].split('/').length);
  // 回放出来的数字是「上次量到的」，只能是快照：exact=false + 原样的 asOf。
  const asOf = Number(summary.asOf) || null;
  for (const [, row] of descendants) {
    await commitDirRecord(job, state, { ...row, exact: false, cached: true });
  }
  await commitDirRecord(job, state, { ...summary, exact: false, cached: true });
  job.reusedDirs += descendants.length + 1;
  job.progress.dirs += descendants.length + 1;
  job.progress.files += Number(summary.fileCount) || 0;
  job.progress.bytes += Number(summary.totalSize) || 0;
  emitProgress(job);
  return { ...summary, cached: true, exact: false, asOf, reused: true };
}

function pushEvent(job, payload) {
  const event = { seq: job.seq + 1, ...payload };
  job.seq = event.seq;
  job.events.push(event);
  if (job.events.length > EVENT_LIMIT) {
    const removed = job.events.shift();
    job.minSeq = removed?.seq || job.minSeq;
  }
  for (const subscriber of job.subscribers) {
    try { subscriber(event); } catch { /* 单个连接异常不能拖垮任务 */ }
  }
  if (!job.cleanupTimer && (event.type === 'done' || event.type === 'cancelled' || event.type === 'error')) {
    // 完成态继续保留 10 分钟，便于断线重连；之后释放内存，本机快照仍在。
    job.cleanupTimer = setTimeout(() => {
      job.subscribers.clear();
      jobs.delete(job.id);
    }, 10 * 60 * 1000);
    job.cleanupTimer.unref?.();
  }
  return event;
}

function rememberSummary(key, result, cacheFile) {
  if (!key) return;
  summaryCache.delete(key);
  summaryCache.set(key, { at: Date.now(), result, cacheFile: cacheFile || '' });
  if (summaryCache.size > 200) {
    const oldest = summaryCache.keys().next().value;
    if (oldest !== undefined) summaryCache.delete(oldest);
  }
}

function finalEvent(job) {
  if (job.state === 'done') {
    return { seq: job.seq, type: 'done', results: job.results, elapsedMs: job.endedAt - job.startedAt, cached: job.cached };
  }
  if (job.state === 'cancelled') {
    return { seq: job.seq, type: 'cancelled', progress: job.progress, elapsedMs: Date.now() - job.startedAt };
  }
  if (job.state === 'error') {
    return { seq: job.seq, type: 'error', error: job.error || 'scan failed', progress: job.progress };
  }
  return null;
}

function emitProgress(job, force = false) {
  const now = Date.now();
  if (!force && now - job.lastProgressAt < 150) return;
  job.lastProgressAt = now;
  pushEvent(job, {
    type: 'progress',
    dirs: job.progress.dirs,
    files: job.progress.files,
    bytes: job.progress.bytes,
    current: job.progress.current,
    elapsedMs: now - (job.startedAt || now),
  });
}

async function appendLines(handle, lines) {
  if (!lines.length) return;
  const text = `${lines.join('\n')}\n`;
  lines.length = 0;
  await handle.write(text);
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      out[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return out;
}

async function statFile(filePath) {
  try {
    const stat = await fs.stat(filePath);
    const size = Number(stat.size) || 0;
    const onDisk = typeof stat.blocks === 'number' && stat.blocks >= 0 ? stat.blocks * 512 : size;
    return { size, onDisk };
  } catch {
    return null;
  }
}

async function commitDirRecord(job, state, record) {
  state.lines.push(JSON.stringify(record));
  state.batch.push(record);
  if (state.lines.length >= DIR_BATCH) await appendLines(state.handle, state.lines);
  if (state.batch.length >= DIR_BATCH) {
    pushEvent(job, { type: 'batch', dirs: state.batch });
    state.batch = [];
  }
}

async function flushDirState(job, state) {
  if (state.lines.length) await appendLines(state.handle, state.lines);
  if (state.batch.length) {
    pushEvent(job, { type: 'batch', dirs: state.batch });
    state.batch = [];
  }
}

/**
 * 递归统计一个目录，返回整棵子树的累计值。子目录先算完再记录父目录，
 * 因此每个目录的 totalSize/fileCount 都包含其所有后代；这些记录按批
 * 通过 NDJSON 的 batch 事件给前端，进入子目录时可以直接显示大小。
 * 文件路径清单不保留，只保留聚合值，避免大目录把服务端内存吃满。
 */
async function walkDir(job, abs, parent, depth, deadline, state, plan = null) {
  const agg = {
    path: abs,
    fileCount: 0,
    totalSize: 0,
    totalSizeOnDisk: 0,
    partial: false,
    dirs: 0,
    exactReused: false,
    minAsOf: 0,
  };
  if (job.cancelled) return { ...agg, cancelled: true };
  if (Date.now() > deadline) {
    agg.partial = true;
    agg.timedOut = true;
    return agg;
  }
  job.progress.current = abs;
  const rel = plan ? relUnder(plan.index.root, abs) : '';
  if (plan && rel !== null) {
    const cached = plan.reuse.get(rel);
    if (cached) return await replaySubtree(job, state, plan, rel, cached);
  }
  let dirents;
  try {
    dirents = await fs.readdir(abs, { withFileTypes: true });
  } catch {
    agg.partial = true;
    job.progress.dirs += 1;
    agg.dirs = 1;
    await commitDirRecord(job, state, {
      path: abs,
      parent,
      depth,
      fileCount: 0,
      totalSize: 0,
      totalSizeOnDisk: 0,
      dirs: 1,
      partial: true,
      exact: false,
      asOf: Date.now(),
    });
    emitProgress(job);
    agg.exact = false;
    agg.asOf = Date.now();
    delete agg.exactReused;
    delete agg.minAsOf;
    return agg;
  }
  const files = [];
  const subdirs = [];
  for (const entry of dirents) {
    if (SKIP_NAMES.has(entry.name) || entry.isSymbolicLink()) continue;
    const full = P.join(abs, entry.name);
    if (entry.isDirectory()) {
      if (depth + 1 > job.maxDepth) agg.partial = true;
      else subdirs.push(full);
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  let dirFiles = 0;
  let dirSize = 0;
  let dirOnDisk = 0;
  let dirPartial = agg.partial;
  for (let offset = 0; offset < files.length; offset += FILE_BATCH) {
    if (job.cancelled) return { ...agg, cancelled: true };
    if (Date.now() > deadline) {
      dirPartial = true;
      agg.timedOut = true;
      break;
    }
    const chunk = files.slice(offset, offset + FILE_BATCH);
    const stats = await mapLimit(chunk, FILE_CONCURRENCY, (full) => statFile(full));
    for (const stat of stats) {
      if (!stat) { dirPartial = true; continue; }
      dirFiles += 1;
      dirSize += stat.size;
      dirOnDisk += stat.onDisk;
    }
    job.progress.files += chunk.filter((_, index) => stats[index]).length;
    job.progress.bytes += stats.reduce((sum, stat) => sum + (stat ? stat.size : 0), 0);
    emitProgress(job);
  }
  agg.fileCount += dirFiles;
  agg.totalSize += dirSize;
  agg.totalSizeOnDisk += dirOnDisk;
  agg.partial = dirPartial || agg.partial;

  for (const childAbs of subdirs) {
    if (job.cancelled) return { ...agg, cancelled: true };
    if (Date.now() > deadline) {
      agg.partial = true;
      agg.timedOut = true;
      break;
    }
    const child = await walkDir(job, childAbs, abs, depth + 1, deadline, state, plan);
    if (child.cancelled) return { ...agg, cancelled: true };
    agg.fileCount += child.fileCount;
    agg.totalSize += child.totalSize;
    agg.totalSizeOnDisk += child.totalSizeOnDisk;
    agg.dirs += child.dirs;
    if (child.partial) agg.partial = true;
    if (child.timedOut) agg.timedOut = true;
    // 回放过缓存的味道要一路冒泡到根：只要有一处是旧数字，整棵树就是快照。
    if (child.exact === false) {
      agg.exactReused = true;
      const childAsOf = Number(child.asOf) || 0;
      if (childAsOf > 0) agg.minAsOf = agg.minAsOf > 0 ? Math.min(agg.minAsOf, childAsOf) : childAsOf;
    }
  }

  agg.dirs += 1;
  job.progress.dirs += 1;
  const exact = !agg.partial && !agg.exactReused;
  const record = {
    path: abs,
    parent,
    depth,
    fileCount: agg.fileCount,
    totalSize: agg.totalSize,
    totalSizeOnDisk: agg.totalSizeOnDisk,
    dirs: agg.dirs,
    partial: agg.partial,
    exact,
    // 用上了旧数字就报那份旧数字的时刻，否则就是本次实测的时刻。
    asOf: exact ? Date.now() : (agg.minAsOf || Date.now()),
  };
  await commitDirRecord(job, state, record);
  if (plan && rel !== null) {
    try {
      const stat = await fs.stat(abs);
      plan.pending.push({
        path: abs,
        type: 'dir',
        mtime: stat.mtimeMs,
        childCount: files.length + subdirs.length,
        summary: record,
      });
      if (plan.pending.length >= 2000) {
        await plan.index.write(plan.pending).catch(() => {});
        plan.pending.length = 0;
      }
    } catch {
      // 索引写入失败不影响本次扫描结果。
    }
  }
  emitProgress(job);
  agg.exact = exact;
  agg.asOf = record.asOf;
  delete agg.exactReused;
  delete agg.minAsOf;
  return agg;
}

async function walkRoot(job, rootAbs, state, plan = null) {
  const deadline = job.timeoutMs > 0 ? Date.now() + job.timeoutMs : Infinity;
  return walkDir(job, rootAbs, '', 0, deadline, state, plan);
}

async function runJob(job) {
  let handle = null;
  const state = { handle: null, lines: [], batch: [] };
  try {
    const root = await ensureCacheRoot();
    await pruneCache(root);
    handle = await fs.open(job.cacheFile, 'a');
    state.handle = handle;
    for (const abs of job.paths) {
      if (job.cancelled) break;
      job.progress.current = abs;
      const plan = job.indexPlans.get(abs) || null;
      const result = await walkRoot(job, abs, state, plan);
      await flushDirState(job, state);
      if (plan?.pending.length) {
        await plan.index.write(plan.pending).catch(() => {});
        plan.pending.length = 0;
      }
      if (result.cancelled) break;
      delete result.cancelled;
      job.results.push(result);
      if (!result.partial && !result.timedOut) {
        rememberSummary(job.cacheKeys[abs] || '', result, job.cacheFile);
      }
    }
    await flushDirState(job, state);
    await handle?.close();
    handle = null;
    state.handle = null;
    if (job.cancelled) {
      job.state = 'cancelled';
      job.endedAt = Date.now();
      pushEvent(job, { type: 'cancelled', progress: job.progress, elapsedMs: job.endedAt - job.startedAt });
      return;
    }
    job.state = 'done';
    job.endedAt = Date.now();
    await fs.writeFile(job.metaFile, JSON.stringify({
      id: job.id,
      paths: job.paths,
      results: job.results,
      createdAt: job.createdAt,
      endedAt: job.endedAt,
      cacheFile: job.cacheFile,
    }, null, 2)).catch(() => {});
    pushEvent(job, {
      type: 'done',
      results: job.results,
      elapsedMs: job.endedAt - job.startedAt,
      cached: false,
    });
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    if (job.cancelled) {
      job.state = 'cancelled';
      pushEvent(job, { type: 'cancelled', progress: job.progress, elapsedMs: Date.now() - job.startedAt });
    } else {
      job.state = 'error';
      job.error = String(err?.message || err || 'scan failed');
      pushEvent(job, { type: 'error', error: job.error, progress: job.progress });
    }
  }
}

async function replaySnapshot(job) {
  const totals = job.results.reduce((sum, item) => ({
    files: sum.files + (Number(item.fileCount) || 0),
    bytes: sum.bytes + (Number(item.totalSize) || 0),
  }), { files: 0, bytes: 0 });
  const input = createReadStream(job.cacheFile);
  const reader = readline.createInterface({ input, crlfDelay: Infinity });
  const batch = [];
  let dirs = 0;
  try {
    for await (const line of reader) {
      if (job.cancelled) break;
      if (!line.trim()) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      // 旧版快照只有本层统计，没有 dirs；那种记录不能当作子树汇总使用。
      if (!record?.path || !(Number(record.dirs) > 0)) continue;
      batch.push({
        path: record.path,
        parent: record.parent || '',
        depth: Number(record.depth) || 0,
        fileCount: Number(record.fileCount) || 0,
        totalSize: Number(record.totalSize) || 0,
        totalSizeOnDisk: Number(record.totalSizeOnDisk) || 0,
        dirs: Number(record.dirs) || 1,
        partial: Boolean(record.partial),
        exact: record.exact === true,
        asOf: Number(record.asOf) || 0,
      });
      dirs += 1;
      if (batch.length >= DIR_BATCH) {
        pushEvent(job, { type: 'batch', dirs: batch.slice() });
        batch.length = 0;
        job.progress.dirs = dirs;
        job.progress.files = totals.files;
        job.progress.bytes = totals.bytes;
        emitProgress(job, true);
      }
    }
    if (job.cancelled) {
      job.state = 'cancelled';
      job.endedAt = Date.now();
      pushEvent(job, { type: 'cancelled', progress: job.progress, elapsedMs: 0 });
      return;
    }
    if (batch.length) pushEvent(job, { type: 'batch', dirs: batch.slice() });
    job.progress.dirs = dirs;
    job.progress.files = totals.files;
    job.progress.bytes = totals.bytes;
    job.state = 'done';
    job.endedAt = Date.now();
    pushEvent(job, { type: 'done', results: job.results, elapsedMs: job.endedAt - job.startedAt, cached: true });
  } catch (err) {
    job.state = 'error';
    job.error = String(err?.message || err || 'replay failed');
    pushEvent(job, { type: 'error', error: job.error, progress: job.progress });
  } finally {
    reader.close();
    input.destroy();
  }
}

function newJob({ paths, cacheKeys, timeoutMs, maxDepth, cachedResults = null, replayFile = '', indexPlans = null }) {
  const id = crypto.randomUUID();
  const now = Date.now();
  const root = cacheRoot();
  const job = {
    id,
    paths,
    cacheKeys,
    timeoutMs,
    maxDepth,
    state: cachedResults && !replayFile ? 'done' : 'running',
    createdAt: now,
    startedAt: now,
    endedAt: cachedResults && !replayFile ? now : null,
    cacheFile: replayFile || path.join(root, `${id}.jsonl`),
    metaFile: path.join(root, `${id}.json`),
    cached: Boolean(cachedResults),
    results: cachedResults || [],
    progress: { dirs: 0, files: 0, bytes: 0, current: paths[0] || '' },
    events: [],
    seq: 0,
    minSeq: 1,
    lastProgressAt: 0,
    subscribers: new Set(),
    cancelled: false,
    reusedDirs: 0,
    indexPlans: indexPlans || new Map(),
  };
  jobs.set(id, job);
  return job;
}

/**
 * 启动扫描任务。全量递归仍然执行；返回 jobId，不等待扫描结束。
 * 命中 2 分钟内的同路径完整统计时直接返回完成态任务，避免重复扫。
 */
export async function startScanJob(rawPaths, opts = {}) {
  const list = (Array.isArray(rawPaths) ? rawPaths : []).slice(0, DEFAULT_MAX_PATHS);
  if (!list.length) throw new HttpError(400, '缺少要扫描的目录');
  const paths = [];
  const cacheKeys = {};
  for (const raw of list) {
    const abs = normalizeLocalPath(typeof raw === 'string' ? raw : raw?.path);
    assertAllowed(abs);
    if (paths.includes(abs)) continue;
    paths.push(abs);
    cacheKeys[abs] = cacheKey(abs, await rootMtime(abs));
  }
  if (!paths.length) throw new HttpError(400, '没有可扫描的目录');
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 0;
  const maxDepth = clampDepth(opts.maxDepth);
  // 要精确体积就不接受任何形式的复用：summary 缓存也不要，逐层重算。
  const exactSize = opts.exactSize === true;

  if (!exactSize && opts.refresh !== true && opts.useSummaryCache !== false) {
    let cached = null;
    let replayFile = '';
    for (const abs of paths) {
      const hit = summaryCache.get(cacheKeys[abs]);
      if (!hit || Date.now() - hit.at > SUMMARY_TTL_MS) { cached = null; break; }
      cached = cached || [];
      // 复用来的数字是「上次量到的」，只能是快照；asOf 原样带回去。
      cached.push({ ...hit.result, exact: false, cached: true });
      if (hit.cacheFile) replayFile = hit.cacheFile;
    }
    if (cached && cached.length === paths.length) {
      let replayable = Boolean(replayFile);
      if (replayable) {
        try {
          const stat = await fs.stat(replayFile);
          if (!stat.isFile() || stat.size <= 0) replayable = false;
        } catch {
          replayable = false;
        }
      }
      if (replayable) {
        // 命中缓存时不重新扫盘，但必须把子目录汇总重新流给前端，
        // 否则刷新页面后只拿得到根汇总，进入子目录看不到大小。
        const job = newJob({ paths, cacheKeys, timeoutMs, maxDepth, cachedResults: cached, replayFile });
        setImmediate(() => { replaySnapshot(job).catch(() => {}); });
        return { jobId: job.id, cached: true };
      }
      const job = newJob({ paths, cacheKeys, timeoutMs, maxDepth, cachedResults: cached });
      pushEvent(job, {
        type: 'done', results: job.results, elapsedMs: 0, cached: true,
      });
      return { jobId: job.id, cached: true };
    }
  }

  const plans = await Promise.all(
    paths.map(async (abs) => [abs, await prepareIndexPlan(abs, maxDepth, opts.refresh === true || exactSize)]),
  );
  const indexPlans = new Map(plans.filter(([, plan]) => plan));
  const job = newJob({ paths, cacheKeys, timeoutMs, maxDepth, indexPlans });
  setImmediate(() => { runJob(job).catch(() => {}); });
  return { jobId: job.id, cached: false };
}

export function getScanJob(id) {
  return jobs.get(String(id || '')) || null;
}

export function scanJobStatus(id) {
  const job = jobs.get(String(id || ''));
  if (!job) throw new HttpError(404, 'scan job not found');
  return {
    id: job.id,
    state: job.state,
    cached: job.cached,
    createdAt: job.createdAt,
    endedAt: job.endedAt,
    progress: job.progress,
    results: job.results,
    error: job.error || null,
    cacheFile: job.cacheFile,
    reusedDirs: job.reusedDirs,
  };
}

export function cancelScanJob(id) {
  const job = jobs.get(String(id || ''));
  if (!job) throw new HttpError(404, 'scan job not found');
  if (job.state === 'done' || job.state === 'cancelled' || job.state === 'error') {
    return { ok: true, state: job.state };
  }
  job.cancelled = true;
  return { ok: true, state: 'cancelling' };
}

/** 一条长连接推送进度与最终结果；前端断线可用 cursor 续读。 */
export async function streamScanJob(req, res, id, url) {
  const job = jobs.get(String(id || ''));
  if (!job) throw new HttpError(404, 'scan job not found');
  const cursor = Math.max(0, Number(url.searchParams.get('cursor')) || 0);
  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  let alive = true;
  let unsubscribe = () => {};
  let heartbeat = null;
  const cleanup = () => {
    if (!alive) return;
    alive = false;
    if (heartbeat) clearInterval(heartbeat);
    unsubscribe();
    req.off('close', cleanup);
    try { res.end(); } catch { /* 已断开 */ }
  };
  const send = (event) => {
    if (!alive) return;
    try {
      res.write(`${JSON.stringify(event)}\n`);
    } catch {
      cleanup();
    }
  };

  req.on('close', cleanup);
  unsubscribe = (() => {
    const handler = (event) => {
      send(event);
      if (event.type === 'done' || event.type === 'cancelled' || event.type === 'error') {
        setTimeout(cleanup, 0);
      }
    };
    job.subscribers.add(handler);
    return () => job.subscribers.delete(handler);
  })();

  // 续读：发送 cursor 之后的已有事件。事件被淘汰过就只给当前进度，前端继续等后续。
  if (cursor && cursor < job.minSeq - 1) {
    send({ seq: job.seq, type: 'reset', progress: job.progress, state: job.state });
  }
  for (const event of job.events) {
    if (event.seq > cursor) send(event);
  }
  const terminal = job.state === 'done' || job.state === 'cancelled' || job.state === 'error';
  if (terminal) {
    const final = finalEvent(job);
    if (final && !job.events.some((event) => event.seq > cursor && event.type === final.type)) send(final);
    setTimeout(cleanup, 0);
    return;
  }
  heartbeat = setInterval(() => {
    send({ seq: job.seq, type: 'ping', progress: job.progress });
  }, 15000);
}

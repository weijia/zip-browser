import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { allowDirectory } from '../server/fs-service.js';

const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-scan-job-'));
const cacheBase = path.join(tempRoot, 'localappdata');
// 缓存默认落在程序目录，测试必须显式改到临时地，别写进仓库。
process.env.ZIPB_SCAN_CACHE = path.join(cacheBase, 'zip-browser', 'scan-cache');
const mod = await import('../server/scan-jobs.js');
const { openJobsStore, closeJobsStore } = await import('../server/scan-store.js');

const jobCacheRoot = path.join(cacheBase, 'zip-browser', 'scan-cache');

after(async () => {
  // jobs.db 句柄不关，Windows 上删不掉临时目录。
  await closeJobsStore(jobCacheRoot);
  await fs.rm(tempRoot, { recursive: true, force: true });
});

async function waitForJob(id, timeoutMs = 5000) {
  const started = Date.now();
  for (;;) {
    const status = mod.scanJobStatus(id);
    if (status.state !== 'running') return status;
    if (Date.now() - started > timeoutMs) throw new Error('scan job timeout');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('scan-jobs：全量统计在本地缓存，不写同步组', async () => {
  const work = path.join(tempRoot, 'work');
  await fs.mkdir(path.join(work, 'sub', 'deep'), { recursive: true });
  await fs.writeFile(path.join(work, 'a.txt'), '12345');
  await fs.writeFile(path.join(work, 'sub', 'b.txt'), '1234567');
  await fs.writeFile(path.join(work, 'sub', 'deep', 'c.txt'), '12345678901');
  allowDirectory(work);
  const { jobId } = await mod.startScanJob([work], { refresh: true, timeoutMs: 0 });
  const status = await waitForJob(jobId);
  assert.equal(status.state, 'done');
  const result = status.results[0];
  assert.equal(result.fileCount, 3);
  assert.equal(result.totalSize, 23);
  assert.equal(result.dirs, 3);
  assert.equal(result.partial, false);

  const store = await openJobsStore(jobCacheRoot);
  const meta = await store.getJob(jobId);
  assert.equal(meta.paths[0], work);
  assert.equal(meta.state, 'done');
  // 目录记录按批追加在 jobs.db 的 job_dirs 表里，不在 ZenFS / 同步组路径下。
  const rows = [...store.dirsOf(jobId)];
  assert.equal(rows.length, 3);
  assert.ok(rows.every((row) => row.path.toLowerCase().startsWith(work.toLowerCase())));
  assert.equal((await fs.readdir(jobCacheRoot)).filter((name) => /\.jsonl?$/.test(name)).length, 0);
});

test('scan-jobs：NDJSON 流出进度并以 done 结束', async () => {
  const work = path.join(tempRoot, 'stream-work');
  await fs.mkdir(work, { recursive: true });
  await fs.writeFile(path.join(work, 'x.txt'), 'x');
  allowDirectory(work);
  const { jobId } = await mod.startScanJob([work], { refresh: true, timeoutMs: 0 });
  const lines = [];
  let finish;
  const ended = new Promise((resolve) => { finish = resolve; });
  const req = { on() {}, off() {} };
  const res = {
    writeHead() {},
    flushHeaders() {},
    write(chunk) { lines.push(String(chunk)); },
    end() { finish(); },
  };
  await mod.streamScanJob(req, res, jobId, new URL(`http://localhost/api/scan/jobs/${jobId}/stream?cursor=0`));
  await Promise.race([ended, new Promise((_, reject) => setTimeout(() => reject(new Error('stream did not end')), 3000))]);
  const events = lines.join('').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(events.some((event) => event.type === 'progress'));
  assert.equal(events[events.length - 1].type, 'done');
});

async function collectJobEvents(jobId) {
  const lines = [];
  let finish;
  const ended = new Promise((resolve) => { finish = resolve; });
  const req = { on() {}, off() {} };
  const res = {
    writeHead() {},
    flushHeaders() {},
    write(chunk) { lines.push(String(chunk)); },
    end() { finish(); },
  };
  await mod.streamScanJob(req, res, jobId, new URL(`http://localhost/api/scan/jobs/${jobId}/stream?cursor=0`));
  await Promise.race([ended, new Promise((_, reject) => setTimeout(() => reject(new Error('stream did not end')), 3000))]);
  return lines.join('').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('scan-jobs：batch 回传子目录子树汇总，缓存重放也不丢子目录', async () => {
  const work = path.join(tempRoot, 'batch-work');
  await fs.mkdir(path.join(work, 'sub', 'deep'), { recursive: true });
  await fs.writeFile(path.join(work, 'a.txt'), '12345');
  await fs.writeFile(path.join(work, 'sub', 'b.txt'), '1234567');
  await fs.writeFile(path.join(work, 'sub', 'deep', 'c.txt'), '12345678901');
  allowDirectory(work);
  const first = await mod.startScanJob([work], { refresh: true, timeoutMs: 0 });
  await waitForJob(first.jobId);
  const events = await collectJobEvents(first.jobId);
  const batchDirs = events.filter((event) => event.type === 'batch').flatMap((event) => event.dirs || []);
  const byPath = new Map(batchDirs.map((row) => [row.path.toLowerCase(), row]));
  const sub = byPath.get(path.join(work, 'sub').toLowerCase());
  const deep = byPath.get(path.join(work, 'sub', 'deep').toLowerCase());
  assert.ok(sub, '子目录必须出现在 batch 中');
  assert.equal(sub.totalSize, 18, '子目录大小要包含 deep 里的文件');
  assert.equal(sub.dirs, 2);
  assert.ok(deep);
  assert.equal(deep.totalSize, 11);
  assert.equal(byPath.get(work.toLowerCase()).totalSize, 23);

  // 命中 2 分钟汇总缓存时不能只回根目录；必须重放 JSONL 里的子目录记录。
  const second = await mod.startScanJob([work], { timeoutMs: 0 });
  assert.equal(second.cached, true);
  const replayEvents = await collectJobEvents(second.jobId);
  const replayDirs = replayEvents.filter((event) => event.type === 'batch').flatMap((event) => event.dirs || []);
  assert.ok(replayDirs.some((row) => row.path.toLowerCase() === path.join(work, 'sub').toLowerCase()));
});

test('scan-jobs：复用汇总带 asOf 且 exact=false，exactSize 精算与全量一致', async () => {
  const work = path.join(tempRoot, 'asof-work');
  await fs.mkdir(path.join(work, 'sub'), { recursive: true });
  await fs.writeFile(path.join(work, 'a.txt'), '12345');
  await fs.writeFile(path.join(work, 'sub', 'b.txt'), '1234567');
  allowDirectory(work);

  const first = await mod.startScanJob([work], { refresh: true, timeoutMs: 0 });
  const firstStatus = await waitForJob(first.jobId);
  const firstResult = firstStatus.results[0];
  assert.equal(firstResult.exact, true, '全量重扫就是精确值');
  assert.ok(Number(firstResult.asOf) > 0, '汇总必须带 asOf');
  assert.equal(firstResult.totalSize, 12);

  // 目录没变：数字来自缓存，所以只能是「截至上次扫描」的快照。
  const second = await mod.startScanJob([work], { useSummaryCache: false, timeoutMs: 0 });
  const secondStatus = await waitForJob(second.jobId);
  const secondResult = secondStatus.results[0];
  assert.ok(secondStatus.reusedDirs >= 1, '未变化时必须走索引回放');
  assert.equal(secondResult.exact, false);
  assert.equal(secondResult.asOf, firstResult.asOf, 'asOf 必须是那份缓存的时刻');
  assert.equal(secondResult.totalSize, 12);

  // 明确要精确值：不复用汇总，逐层重算。
  const exact = await mod.startScanJob([work], {
    useSummaryCache: false, exactSize: true, timeoutMs: 0,
  });
  const exactStatus = await waitForJob(exact.jobId);
  const exactResult = exactStatus.results[0];
  assert.equal(exactStatus.reusedDirs, 0, 'exactSize 不允许复用汇总');
  assert.equal(exactResult.exact, true);
  assert.equal(exactResult.totalSize, 12);
  assert.equal(exactResult.fileCount, 2);
});

test('scan-jobs：汇总缓存重放的结果也是快照（exact=false）', async () => {
  const work = path.join(tempRoot, 'snapshot-work');
  await fs.mkdir(work, { recursive: true });
  await fs.writeFile(path.join(work, 'x.txt'), 'xyz');
  allowDirectory(work);

  const first = await mod.startScanJob([work], { refresh: true, timeoutMs: 0 });
  const firstStatus = await waitForJob(first.jobId);
  assert.equal(firstStatus.results[0].exact, true);

  const second = await mod.startScanJob([work], { timeoutMs: 0 });
  assert.equal(second.cached, true, '两分钟内的完整统计直接复用');
  const secondStatus = await waitForJob(second.jobId);
  assert.equal(secondStatus.results[0].exact, false);
  assert.equal(secondStatus.results[0].asOf, firstStatus.results[0].asOf);
});

test('scan-jobs：逐层 mtime 校验后只重扫变化分支，未变子树从索引回放', async () => {
  const work = path.join(tempRoot, 'incremental-work');
  await fs.mkdir(path.join(work, 'sub', 'deep'), { recursive: true });
  await fs.mkdir(path.join(work, 'other'), { recursive: true });
  await fs.writeFile(path.join(work, 'a.txt'), '12345');
  await fs.writeFile(path.join(work, 'sub', 'b.txt'), '1234567');
  await fs.writeFile(path.join(work, 'sub', 'deep', 'c.txt'), '12345678901');
  await fs.writeFile(path.join(work, 'other', 'keep.txt'), 'keep');
  allowDirectory(work);

  const first = await mod.startScanJob([work], { refresh: true, timeoutMs: 0 });
  const firstStatus = await waitForJob(first.jobId);
  assert.equal(firstStatus.state, 'done');
  assert.equal(firstStatus.results[0].fileCount, 4);
  assert.equal(firstStatus.results[0].totalSize, 27);

  // 只改深层文件：deep 变脏，祖先必须重算，other 整棵子树可以直接回放。
  await fs.writeFile(path.join(work, 'sub', 'deep', 'new.txt'), 'xy');
  const second = await mod.startScanJob([work], {
    refresh: false, useSummaryCache: false, timeoutMs: 0,
  });
  const secondStatus = await waitForJob(second.jobId);
  assert.equal(secondStatus.state, 'done');
  assert.equal(secondStatus.results[0].fileCount, 5);
  assert.equal(secondStatus.results[0].totalSize, 29);
  assert.ok(secondStatus.reusedDirs >= 1, '未变化的子树必须来自索引回放');

  const events = await collectJobEvents(second.jobId);
  const batchDirs = events.filter((event) => event.type === 'batch').flatMap((event) => event.dirs || []);
  assert.ok(batchDirs.some((row) => row.path.toLowerCase() === path.join(work, 'other').toLowerCase()));
  const stat = await fs.stat(path.join(cacheBase, 'zip-browser', 'scan-cache', 'dir-index'));
  assert.ok(stat.isDirectory(), '目录索引必须落在本地 scan-cache，不在数据同步组');
});

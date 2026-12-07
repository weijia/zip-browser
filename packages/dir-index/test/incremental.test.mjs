import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openDirIndex } from '../src/indexer.js';

const FIXED = 1_700_000_000_000;

async function makeTree(cacheDir) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dir-index-root-'));
  await fs.mkdir(path.join(root, 'a'), { recursive: true });
  await fs.mkdir(path.join(root, 'a', 'deep'), { recursive: true });
  await fs.mkdir(path.join(root, 'b'), { recursive: true });
  await fs.writeFile(path.join(root, 'a', 'one.txt'), 'one');
  await fs.writeFile(path.join(root, 'a', 'deep', 'two.txt'), 'two');
  const open = (extra = {}) => openDirIndex({
    root, cacheDir, volumeId: 'vol-test', options: { depth: 4 }, ...extra,
  });
  return { root, open };
}

async function cleanup(root, cacheDir) {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(cacheDir, { recursive: true, force: true });
}

test('首次没有缓存，check 只报告根需要扫描', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dir-index-cache-'));
  const { root, open } = await makeTree(cacheDir);
  try {
    const plan = await (await open()).check();
    assert.equal(plan.hit, false);
    assert.deepEqual(plan.reusable, []);
    assert.equal(plan.stale.length, 1);
    assert.equal(plan.stale[0].rel, '');
    assert.equal(plan.stale[0].reason, 'no-cache');
  } finally {
    await cleanup(root, cacheDir);
  }
});

test('写入后命中；mtime 变化的那一层标脏，未变化的子孙仍可复用', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dir-index-cache-'));
  const { root, open } = await makeTree(cacheDir);
  try {
    const a = path.join(root, 'a');
    const deep = path.join(a, 'deep');
    const first = await open();
    await first.write([
      { path: root, type: 'dir', mtime: FIXED, childCount: 2, summary: { fileCount: 2, totalSize: 6 } },
      { path: a, type: 'dir', mtime: FIXED, childCount: 2, summary: { fileCount: 2, totalSize: 6 } },
      { path: deep, type: 'dir', mtime: FIXED, childCount: 1, summary: { fileCount: 1, totalSize: 3 } },
      { path: path.join(root, 'b'), type: 'dir', mtime: FIXED, summary: { fileCount: 0, totalSize: 0 } },
    ]);

    // 用真实 mtime 对齐一次，再只改 a 层
    const realA = (await fs.stat(a)).mtimeMs;
    const realDeep = (await fs.stat(deep)).mtimeMs;
    const realRoot = (await fs.stat(root)).mtimeMs;
    const realB = (await fs.stat(path.join(root, 'b'))).mtimeMs;
    await first.write([
      { path: root, type: 'dir', mtime: realRoot },
      { path: a, type: 'dir', mtime: realA },
      { path: deep, type: 'dir', mtime: realDeep },
      { path: path.join(root, 'b'), type: 'dir', mtime: realB },
    ]);

    const hit = await (await open()).check();
    assert.equal(hit.hit, true);
    assert.equal(hit.reusable.length, 4);
    assert.equal(hit.stale.length, 0);
    assert.equal(hit.reusable.find((row) => row.rel === 'a').summary.fileCount, 2);

    // 只改 a 的 mtime，子节点 deep 的 mtime 不动
    const later = realA + 5000;
    await fs.utimes(a, new Date(later), new Date(later));
    const plan = await (await open()).check();
    assert.equal(plan.hit, true);
    assert.deepEqual(plan.stale.map((row) => row.rel), ['a']);
    assert.ok(plan.reusable.some((row) => row.rel === 'a/deep'));
    assert.ok(plan.reusable.some((row) => row.rel === ''));
  } finally {
    await cleanup(root, cacheDir);
  }
});

test('目录被删除时报告 removed，强制刷新把所有缓存标脏', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dir-index-cache-'));
  const { root, open } = await makeTree(cacheDir);
  try {
    const index = await open();
    await index.write([
      { path: root, type: 'dir', mtime: FIXED },
      { path: path.join(root, 'a'), type: 'dir', mtime: FIXED },
      { path: path.join(root, 'b'), type: 'dir', mtime: FIXED },
    ]);
    await fs.rm(path.join(root, 'b'), { recursive: true, force: true });
    const plan = await (await open()).check();
    assert.deepEqual(plan.removed.map((row) => row.rel), ['b']);

    const forced = await (await open()).check({ force: true });
    assert.equal(forced.hit, false);
    assert.equal(forced.reusable.length, 0);
    // force 不查磁盘，所有已缓存目录（含磁盘上已删的 b）一律标脏。
    assert.equal(forced.stale.length, 3);
    assert.ok(forced.stale.every((row) => row.reason === 'forced'));
  } finally {
    await cleanup(root, cacheDir);
  }
});

test('哈希按 size+mtime 复用，写入阶段回填后跨实例可读', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dir-index-cache-'));
  const { root, open } = await makeTree(cacheDir);
  try {
    const file = path.join(root, 'a', 'one.txt');
    const stat = await fs.stat(file);
    const index = await open();
    assert.equal(await index.hashFor(file, stat), null);

    await index.rememberHash(file, stat, 'sha256:abc');
    assert.equal(await (await open()).hashFor(file, stat), 'sha256:abc');
    assert.equal(await (await open()).hashFor(file, { size: stat.size + 1, mtimeMs: stat.mtimeMs }), null);
    assert.equal(await (await open()).hashFor(file, { size: stat.size, mtimeMs: stat.mtimeMs + 1 }), null);

    await fs.writeFile(file, 'longer content');
    const changed = await fs.stat(file);
    assert.equal(await (await open()).hashFor(file, changed), null);
  } finally {
    await cleanup(root, cacheDir);
  }
});

test('不同选项、不同卷 ID 的索引互不污染', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dir-index-cache-'));
  const { root } = await makeTree(cacheDir);
  try {
    const base = { root, cacheDir };
    const one = await openDirIndex({ ...base, volumeId: 'v1', options: { depth: 4 } });
    await one.write([{ path: root, type: 'dir', mtime: FIXED }]);
    assert.equal((await openDirIndex({ ...base, volumeId: 'v1', options: { depth: 4 } })).indexDir, one.indexDir);
    assert.equal((await openDirIndex({ ...base, volumeId: 'v2', options: { depth: 4 } })).snapshot(), null);
    assert.equal((await openDirIndex({ ...base, volumeId: 'v1', options: { depth: 8 } })).snapshot(), null);
  } finally {
    await cleanup(root, cacheDir);
  }
});

test('invalidate 清掉目标子树与祖先，clear 删除整份索引', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dir-index-cache-'));
  const { root, open } = await makeTree(cacheDir);
  try {
    const index = await open();
    await index.write([
      { path: root, type: 'dir', mtime: FIXED },
      { path: path.join(root, 'a'), type: 'dir', mtime: FIXED },
      { path: path.join(root, 'a', 'deep'), type: 'dir', mtime: FIXED },
      { path: path.join(root, 'a', 'one.txt'), type: 'file', size: 3, mtime: FIXED, hash: 'sha256:x' },
    ]);
    assert.ok(await index.invalidate(path.join(root, 'a')) > 0);
    const plan = await (await open()).check();
    assert.deepEqual(plan.reusable.map((row) => row.rel), []);
    assert.equal(await index.hashFor(path.join(root, 'a', 'one.txt')), null);

    await index.clear();
    assert.equal((await open()).snapshot(), null);
  } finally {
    await cleanup(root, cacheDir);
  }
});

test('缓存文件损坏时回退未命中，不抛异常', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dir-index-cache-'));
  const { root, open } = await makeTree(cacheDir);
  try {
    const index = await open();
    await index.write([{ path: root, type: 'dir', mtime: FIXED }]);
    await fs.writeFile(path.join(index.indexDir, 'meta.json'), '{ broken');
    const plan = await (await open()).check();
    assert.equal(plan.hit, false);
    assert.equal(plan.stale[0].reason, 'no-cache');
  } finally {
    await cleanup(root, cacheDir);
  }
});

test('超过有效期的缓存视为未命中', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dir-index-cache-'));
  const { root, open } = await makeTree(cacheDir);
  try {
    const index = await open();
    await index.write([{ path: root, type: 'dir', mtime: FIXED }]);
    const expired = await openDirIndex({
      root, cacheDir, volumeId: 'vol-test', options: { depth: 4 }, staleAfterMs: 10,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal((await expired.check()).hit, false);
  } finally {
    await cleanup(root, cacheDir);
  }
});

test('root 之外的路径不会被写进缓存', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dir-index-cache-'));
  const { root, open } = await makeTree(cacheDir);
  try {
    const index = await open();
    await index.write([{ path: path.join(root, '..', 'outside'), type: 'dir', mtime: FIXED }]);
    assert.equal((await open()).snapshot(), null);
    assert.equal(await index.hashFor(path.join(root, '..', 'outside')), null);
  } finally {
    await cleanup(root, cacheDir);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openDirIndexSqlite } from '../src/indexer-sqlite.js';

const FIXED = 1_700_000_000_000;

async function makeTree(cacheDir) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dir-index-sql-root-'));
  await fs.mkdir(path.join(root, 'a', 'deep'), { recursive: true });
  await fs.mkdir(path.join(root, 'b'), { recursive: true });
  await fs.writeFile(path.join(root, 'a', 'one.txt'), 'one');
  await fs.writeFile(path.join(root, 'a', 'deep', 'two.txt'), 'two');
  const open = (extra = {}) => openDirIndexSqlite({
    root, cacheDir, volumeId: 'vol-test', options: { depth: 4 }, ...extra,
  });
  return { root, open };
}

async function cleanup(root, cacheDir) {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(cacheDir, { recursive: true, force: true });
}

test('首次没有缓存，check 只报告根需要扫描', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dir-index-sql-cache-'));
  const { root, open } = await makeTree(cacheDir);
  const index = await open();
  try {
    const plan = await index.check();
    assert.equal(plan.hit, false);
    assert.deepEqual(plan.reusable, []);
    assert.equal(plan.stale.length, 1);
    assert.equal(plan.stale[0].reason, 'no-cache');
  } finally {
    await index.close();
    await cleanup(root, cacheDir);
  }
});

test('写入后命中，汇总与子项数原样回来；mtime 变化只标脏那一层', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dir-index-sql-cache-'));
  const { root, open } = await makeTree(cacheDir);
  try {
    const a = path.join(root, 'a');
    const deep = path.join(a, 'deep');
    const b = path.join(root, 'b');
    const realRoot = (await fs.stat(root)).mtimeMs;
    const realA = (await fs.stat(a)).mtimeMs;
    const realDeep = (await fs.stat(deep)).mtimeMs;
    const realB = (await fs.stat(b)).mtimeMs;

    const first = await open();
    await first.write([
      { path: root, type: 'dir', mtime: realRoot, childCount: 2, summary: { fileCount: 2, totalSize: 6 } },
      { path: a, type: 'dir', mtime: realA, childCount: 2, summary: { fileCount: 2, totalSize: 6 } },
      { path: deep, type: 'dir', mtime: realDeep, childCount: 1, summary: { fileCount: 1, totalSize: 3 } },
      { path: b, type: 'dir', mtime: realB, summary: { fileCount: 0, totalSize: 0 } },
    ]);
    await first.close();

    const second = await open();
    const hit = await second.check();
    assert.equal(hit.hit, true);
    assert.equal(hit.reusable.length, 4);
    assert.equal(hit.stale.length, 0);
    assert.equal(hit.reusable.find((row) => row.rel === 'a').summary.fileCount, 2);
    assert.equal(hit.reusable.find((row) => row.rel === 'a').childCount, 2);
    await second.close();

    const later = realA + 5000;
    await fs.utimes(a, new Date(later), new Date(later));
    const third = await open();
    const plan = await third.check();
    assert.equal(plan.hit, true);
    assert.deepEqual(plan.stale.map((row) => row.rel), ['a']);
    assert.ok(plan.reusable.some((row) => row.rel === 'a/deep'));
    await third.close();
  } finally {
    await cleanup(root, cacheDir);
  }
});

test('一个卷只有一个 dir.db，不再生成 indexKey 目录与分片文件', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dir-index-sql-cache-'));
  const { root, open } = await makeTree(cacheDir);
  const index = await open();
  try {
    await index.write([
      { path: root, type: 'dir', mtime: FIXED },
      { path: path.join(root, 'a'), type: 'dir', mtime: FIXED },
    ]);
    const volDir = path.dirname(index.dbFile);
    const entries = await fs.readdir(volDir);
    assert.deepEqual(entries.filter((name) => name.endsWith('.db')), ['dir.db']);
    assert.equal(entries.filter((name) => name === 'shards').length, 0);
    const all = await fs.readdir(cacheDir, { recursive: true });
    assert.equal(all.filter((name) => name.endsWith('.json')).length, 0);
  } finally {
    await index.close();
    await cleanup(root, cacheDir);
  }
});

test('哈希按 size+mtime 复用，写入阶段回填后跨实例可读', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dir-index-sql-cache-'));
  const { root, open } = await makeTree(cacheDir);
  try {
    const file = path.join(root, 'a', 'one.txt');
    const stat = await fs.stat(file);
    const index = await open();
    assert.equal(await index.hashFor(file, stat), null);
    await index.rememberHash(file, stat, 'sha256:abc');
    await index.close();

    const again = await open();
    assert.equal(await again.hashFor(file, stat), 'sha256:abc');
    assert.equal(await again.hashFor(file, { size: stat.size + 1, mtimeMs: stat.mtimeMs }), null);
    assert.equal(await again.hashFor(file, { size: stat.size, mtimeMs: stat.mtimeMs + 1 }), null);
    await again.close();
  } finally {
    await cleanup(root, cacheDir);
  }
});

test('invalidate 清掉目标子树与祖先，clear 删除整段索引', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dir-index-sql-cache-'));
  const { root, open } = await makeTree(cacheDir);
  try {
    const a = path.join(root, 'a');
    const index = await open();
    await index.write([
      { path: root, type: 'dir', mtime: FIXED },
      { path: a, type: 'dir', mtime: FIXED },
      { path: path.join(a, 'deep'), type: 'dir', mtime: FIXED },
      { path: path.join(a, 'one.txt'), type: 'file', size: 3, mtime: FIXED, hash: 'sha256:x' },
    ]);
    assert.ok(await index.invalidate(a) > 0);
    assert.equal(await index.hashFor(path.join(a, 'one.txt')), null);
    await index.close();

    const after = await open();
    const plan = await after.check();
    assert.deepEqual(plan.reusable, []);
    await after.clear();
    assert.equal(after.snapshot(), null);
    await after.close();
  } finally {
    await cleanup(root, cacheDir);
  }
});

test('不同选项、不同卷 ID 的索引互不污染', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dir-index-sql-cache-'));
  const { root } = await makeTree(cacheDir);
  const base = { root, cacheDir };
  const one = await openDirIndexSqlite({ ...base, volumeId: 'v1', options: { depth: 4 } });
  try {
    await one.write([{ path: root, type: 'dir', mtime: FIXED }]);
    const same = await openDirIndexSqlite({ ...base, volumeId: 'v1', options: { depth: 4 } });
    assert.equal(same.indexDir, one.indexDir);
    assert.equal(same.dbFile, one.dbFile);
    await same.close();
    const otherVol = await openDirIndexSqlite({ ...base, volumeId: 'v2', options: { depth: 4 } });
    assert.equal(otherVol.snapshot(), null);
    await otherVol.close();
    const otherOpts = await openDirIndexSqlite({ ...base, volumeId: 'v1', options: { depth: 8 } });
    assert.equal(otherOpts.snapshot(), null);
    await otherOpts.close();
  } finally {
    await one.close();
    await cleanup(root, cacheDir);
  }
});

test('超过有效期的缓存视为未命中', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dir-index-sql-cache-'));
  const { root, open } = await makeTree(cacheDir);
  const index = await open();
  try {
    await index.write([{ path: root, type: 'dir', mtime: FIXED }]);
    await index.close();
    const expired = await openDirIndexSqlite({
      root, cacheDir, volumeId: 'vol-test', options: { depth: 4 }, staleAfterMs: 10,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal((await expired.check()).hit, false);
    await expired.close();
  } finally {
    await cleanup(root, cacheDir);
  }
});

test('close 之后再操作直接报错，删库文件不被句柄挡住', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dir-index-sql-cache-'));
  const { root, open } = await makeTree(cacheDir);
  const index = await open();
  try {
    await index.write([{ path: root, type: 'dir', mtime: FIXED }]);
    const dbFile = index.dbFile;
    await index.close();
    await assert.rejects(() => index.check(), /closed/i);
    // 关掉之后 Windows 上才能删：这里删成功即证明句柄已释放。
    try {
      await fs.rm(dbFile, { force: true });
      await fs.rm(`${dbFile}-wal`, { force: true });
      await fs.rm(`${dbFile}-shm`, { force: true });
    } catch (err) {
      assert.fail(`close 之后仍被占用：${err?.message || err}`);
    }
  } finally {
    await cleanup(root, cacheDir);
  }
});

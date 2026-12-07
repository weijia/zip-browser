import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { allowDirectory } from '../server/fs-service.js';
import { scanPaths } from '../server/manifest-scan.js';
import { collectUfsTree, streamUfsScan } from '../server/ufs-scan.js';
import { copyInto } from '../server/tier-copy.js';
import { getIndexService, closeIndexServices, hashInfoOf } from '../server/index-service.js';

function tmpCache(tag) {
  return path.join(os.tmpdir(), `zb-${tag}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

test.after(async () => { await closeIndexServices(); });

test('hash 索引按卷共用：不同目录拿到同一个 service 实例', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-hash-shared-'));
  const cacheDir = tmpCache('hash-shared-cache');
  try {
    await fs.mkdir(path.join(root, 'deep'));
    const a = path.join(root, 'a.txt');
    const b = path.join(root, 'deep', 'b.txt');
    await fs.writeFile(a, 'alpha');
    await fs.writeFile(b, 'beta');

    const one = await getIndexService(a, { cacheDir });
    const two = await getIndexService(b, { cacheDir });
    assert.equal(one, two, '同一卷上的文件必须共用同一个 service');

    const first = await one.hash(a);
    assert.equal(first.source, 'computed');
    // 换一条路径再问同一份内容：命中同一份缓存。
    const again = await two.hash(a);
    assert.equal(again.source, 'cache');
    assert.equal(again.hash, first.hash);
  } finally {
    await closeIndexServices();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

test('manifest 扫描算出的 hash 能被发布/复制入口直接复用', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-hash-cross-'));
  const cacheDir = tmpCache('hash-cross-cache');
  try {
    await fs.writeFile(path.join(root, 'a.txt'), 'alpha');
    allowDirectory(root);

    const scan = await scanPaths([root], { hash: true, recursive: true, cacheDir, timeoutMs: 0 });
    const row = scan.files[root][0];
    assert.match(row.hash, /^sha256:[0-9a-f]{64}$/);

    const info = await hashInfoOf(row.path, { cacheDir });
    assert.equal(info.hash, row.hash, '发布/复制入口必须读得到 manifest 扫描写下的 hash');
    assert.equal(info.source, 'cache', '第二次不该再读一遍文件');
  } finally {
    await closeIndexServices();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

test('tier-copy 复制校验复用同一份 hash，不重复读源文件', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-hash-copy-'));
  const destRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-hash-copy-dest-'));
  const cacheDir = tmpCache('hash-copy-cache');
  try {
    const source = path.join(root, 'a.txt');
    await fs.writeFile(source, 'alpha');
    allowDirectory(root);
    const warm = await hashInfoOf(source, { priority: 'publish', cacheDir });
    assert.equal(warm.source, 'computed');

    const result = await copyInto({
      sourcePath: source, destRoot, tier: 't1', year: 2026, bundleId: 'b1', rel: 'a.txt',
    });
    assert.equal(result.ok, true);
    assert.equal(`sha256:${result.hash}`, warm.hash);
    const after = await hashInfoOf(source, { priority: 'scan', cacheDir });
    assert.equal(after.source, 'cache', '复制完成后源文件 hash 仍是缓存命中');
  } finally {
    await closeIndexServices();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(destRoot, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

test('collectUfsTree：hash:false 不读内容、不写索引，目录与体积仍完整', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-hash-skip-'));
  const cacheDir = tmpCache('hash-skip-cache');
  try {
    await fs.mkdir(path.join(root, 'sub'));
    await fs.writeFile(path.join(root, 'a.txt'), 'abc');
    await fs.writeFile(path.join(root, 'sub', 'b.txt'), 'hello');

    const events = [];
    const summary = await collectUfsTree(root, {
      onEvent: (event) => events.push(event),
      cacheDir,
      hash: false,
    });
    const files = events.filter((event) => event.type === 'files').flatMap((event) => event.rows);
    assert.equal(files.length, 2);
    assert.ok(files.every((row) => row.hash === undefined), '跳过哈希时不能写出半截 hash');
    assert.equal(summary.files, 2);
    assert.equal(summary.size, 8);
    assert.equal(summary.dirs, 2);
    assert.equal(summary.hashSkipped, 2);
    await assert.rejects(fs.stat(path.join(cacheDir, 'dir-index')), '跳过哈希时不该创建索引目录');
  } finally {
    await closeIndexServices();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

test('streamUfsScan：hash:false 走 NDJSON 也不带 hash', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-hash-stream-'));
  try {
    await fs.writeFile(path.join(root, 'a.txt'), 'abc');
    allowDirectory(root);
    const lines = [];
    const req = { on() {}, off() {} };
    const res = {
      writeHead() {},
      flushHeaders() {},
      write(chunk) { lines.push(String(chunk)); return true; },
      end() {},
      on() {},
      once() {},
    };
    await streamUfsScan(req, res, root, { hash: false });
    const events = lines.join('').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const files = events.filter((event) => event.type === 'files').flatMap((event) => event.rows);
    assert.equal(files.length, 1);
    assert.equal(files[0].hash, undefined);
    assert.equal(events[events.length - 1].type, 'done');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
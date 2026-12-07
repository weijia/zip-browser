import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { allowDirectory } from '../server/fs-service.js';
import { scanPaths } from '../server/manifest-scan.js';
import { collectUfsTree, streamUfsScan } from '../server/ufs-scan.js';
import { openHashIndex, rememberFileHashes } from '../server/dir-index-store.js';

function tmpCache(tag) {
  return path.join(os.tmpdir(), `zb-${tag}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

test('hash 索引按卷共用：不同目录打开到同一份索引', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-hash-shared-'));
  const cacheDir = tmpCache('hash-shared-cache');
  try {
    await fs.mkdir(path.join(root, 'deep'));
    const a = path.join(root, 'a.txt');
    const b = path.join(root, 'deep', 'b.txt');
    await fs.writeFile(a, 'alpha');
    await fs.writeFile(b, 'beta');
    const stat = await fs.stat(a);

    const one = await openHashIndex(a, cacheDir);
    const two = await openHashIndex(b, cacheDir);
    assert.equal(one.indexDir, two.indexDir, '同一卷上的文件必须落在同一个索引目录');

    await rememberFileHashes(one, [{
      path: a, size: stat.size, mtimeMs: stat.mtimeMs, hash: 'sha256:abcd',
    }]);
    const reopened = await openHashIndex(b, cacheDir);
    assert.equal(await reopened.hashFor(a, stat), 'sha256:abcd');
  } finally {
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

    const stat = await fs.stat(row.path);
    const publisherView = await openHashIndex(row.path, cacheDir);
    assert.equal(await publisherView.hashFor(row.path, stat), row.hash,
      '发布/复制入口必须读得到 manifest 扫描写下的 hash，而不是在各自的 kind 下重算');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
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
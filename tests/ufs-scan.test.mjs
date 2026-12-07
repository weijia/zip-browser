import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { collectUfsTree } from '../server/ufs-scan.js';
import { closeIndexServices } from '../server/index-service.js';

function sha(text) {
  return `sha256:${crypto.createHash('sha256').update(text).digest('hex')}`;
}

test('collectUfsTree：一次遍历返回目录/文件节点与 SHA-256', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-ufs-scan-'));
  try {
    await fs.mkdir(path.join(root, 'sub'));
    await fs.writeFile(path.join(root, 'a.txt'), 'abc');
    await fs.writeFile(path.join(root, 'sub', 'b.txt'), 'hello');

    const events = [];
    const summary = await collectUfsTree(root, {
      onEvent: (event) => events.push(event),
    });

    assert.equal(summary.dirs, 2);
    assert.equal(summary.files, 2);
    assert.equal(summary.size, 8);
    assert.equal(summary.partial, false);
    assert.equal(summary.hashFailed, 0);

    const dirs = events.filter((event) => event.type === 'dirs').flatMap((event) => event.rows);
    const files = events.filter((event) => event.type === 'files').flatMap((event) => event.rows);
    assert.ok(dirs.some((row) => row.rel === '' && row.type === 'dir'));
    assert.ok(dirs.some((row) => row.rel === 'sub' && row.type === 'dir'));
    const a = files.find((row) => row.rel === 'a.txt');
    const b = files.find((row) => row.rel === 'sub/b.txt');
    assert.equal(a.hash, sha('abc'));
    assert.equal(b.hash, sha('hello'));
    assert.equal(a.size, 3);
    assert.equal(b.size, 5);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('collectUfsTree：读不到的目录标记 partial，不伪造 0 个文件', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-ufs-scan-'));
  try {
    await fs.writeFile(path.join(root, 'ok.txt'), 'x');
    const missing = path.join(root, 'gone');
    await fs.mkdir(missing);
    const summary = await collectUfsTree(root, {
      onEvent: () => {},
      maxDepth: 0,
    });
    assert.equal(summary.partial, true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('collectUfsTree：第二次采集复用本机 hash 索引，不再重读文件内容', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-ufs-cache-'));
  const cacheDir = path.join(os.tmpdir(), `zb-ufs-cache-data-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  try {
    await fs.mkdir(path.join(root, 'sub'));
    await fs.writeFile(path.join(root, 'a.txt'), 'abc');
    await fs.writeFile(path.join(root, 'sub', 'b.txt'), 'hello');

    const opts = { onEvent: () => {}, cacheDir };
    const first = await collectUfsTree(root, opts);
    assert.equal(first.hashFailed, 0);
    assert.equal(first.hashReused, 0);

    const second = await collectUfsTree(root, opts);
    assert.equal(second.hashReused, 2);
    assert.equal(second.files, 2);
    assert.equal(second.size, 8);

    const indexDir = path.join(cacheDir, 'dir-index');
    assert.ok((await fs.stat(indexDir)).isDirectory(), '哈希缓存只落本机目录');

    // 内容改写后 mtime 变化，必须重算而不是吃旧 hash。
    await fs.writeFile(path.join(root, 'a.txt'), 'changed');
    const third = await collectUfsTree(root, opts);
    assert.equal(third.hashReused, 1);
  } finally {
    // 索引是 SQLite：不先关句柄，Windows 上删不掉 hash.db（EBUSY）。
    await closeIndexServices();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

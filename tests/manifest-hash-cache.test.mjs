import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { allowDirectory } from '../server/fs-service.js';
import { scanPaths } from '../server/manifest-scan.js';
import { openScanIndex, rememberFileHashes } from '../server/dir-index-store.js';

async function readShards(dir) {
  const out = [];
  async function walk(abs) {
    let entries;
    try { entries = await fs.readdir(abs, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(abs, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith('.json')) out.push(await fs.readFile(full, 'utf8'));
    }
  }
  await walk(dir);
  return out.join('\n');
}

test('manifest-scan：哈希结果落本机索引，重复扫描可直接复用', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-manifest-hash-'));
  const cacheDir = path.join(os.tmpdir(), `zb-manifest-hash-cache-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  try {
    await fs.mkdir(path.join(root, 'sub'));
    await fs.writeFile(path.join(root, 'a.txt'), 'alpha');
    await fs.writeFile(path.join(root, 'sub', 'b.txt'), 'beta');
    allowDirectory(root);

    const first = await scanPaths([root], { hash: true, recursive: true, cacheDir, timeoutMs: 0 });
    const rows = first.files[root];
    assert.equal(rows.length, 2);
    assert.ok(rows.every((row) => /^sha256:[0-9a-f]{64}$/.test(row.hash)));

    const stored = await readShards(path.join(cacheDir, 'dir-index'));
    assert.ok(stored.includes(rows[0].hash), '哈希必须写进本机分片，而不是只留在进程内存');
    assert.ok(stored.includes(rows[1].hash));

    const second = await scanPaths([root], { hash: true, recursive: true, cacheDir, timeoutMs: 0 });
    assert.deepEqual(
      second.files[root].map((row) => [row.path, row.hash]),
      rows.map((row) => [row.path, row.hash]),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

test('rememberFileHashes：缺 type 的记录按文件补齐，不会被 write() 静默丢弃', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-remember-hash-'));
  const cacheDir = path.join(os.tmpdir(), `zb-remember-hash-cache-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  try {
    const file = path.join(root, 'a.txt');
    await fs.writeFile(file, 'alpha');
    const stat = await fs.stat(file);

    const first = await openScanIndex(root, { case: 'remember' }, cacheDir);
    await rememberFileHashes(first, [{
      path: file, size: stat.size, mtimeMs: stat.mtimeMs, hash: 'sha256:abcd',
    }]);

    const second = await openScanIndex(root, { case: 'remember' }, cacheDir);
    assert.equal(await second.hashFor(file, stat), 'sha256:abcd');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

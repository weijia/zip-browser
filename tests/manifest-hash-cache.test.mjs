import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { allowDirectory } from '../server/fs-service.js';
import { scanPaths } from '../server/manifest-scan.js';
import { hashInfoOf, closeIndexServices, getIndexService, HASH_DB_NAME } from '../server/index-service.js';
import { volumeIdFor, volumeRootFor } from '../server/dir-index-store.js';

/** 直接开卷库读，确认 hash 真落了盘（不是只活在服务实例里）。 */
function readHashRows(cacheDir, absPath) {
  const dir = path.join(cacheDir, 'dir-index', volumeIdFor(volumeRootFor(absPath)));
  const db = new DatabaseSync(path.join(dir, HASH_DB_NAME), { readOnly: true });
  try {
    return db.prepare('SELECT key, hash FROM records').all();
  } finally {
    db.close();
  }
}

test.after(async () => { await closeIndexServices(); });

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

    const stored = readHashRows(cacheDir, rows[0].path);
    assert.equal(stored.length, 2, '哈希必须写进本机卷库，而不是只留在进程内存');
    assert.deepEqual(
      stored.map((row) => row.hash).sort(),
      rows.map((row) => row.hash).sort(),
    );

    const again = await hashInfoOf(rows[0].path, { cacheDir });
    assert.equal(again.source, 'cache');

    const second = await scanPaths([root], { hash: true, recursive: true, cacheDir, timeoutMs: 0 });
    assert.deepEqual(
      second.files[root].map((row) => [row.path, row.hash]),
      rows.map((row) => [row.path, row.hash]),
    );
  } finally {
    await closeIndexServices();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

test('索引重启后仍命中：hash 落在卷库里，而不是只活在实例内存', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-hash-persist-'));
  const cacheDir = path.join(os.tmpdir(), `zb-hash-persist-cache-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  try {
    const file = path.join(root, 'a.txt');
    await fs.writeFile(file, 'alpha');
    allowDirectory(root);

    const service = await getIndexService(file, { cacheDir });
    const first = await service.hash(file);
    assert.equal(first.source, 'computed');

    // 模拟进程重启：关掉实例，重新从分片加载。
    await closeIndexServices();
    const reopened = await getIndexService(file, { cacheDir });
    const second = await reopened.hash(file);
    assert.equal(second.source, 'cache');
    assert.equal(second.hash, first.hash);
  } finally {
    await closeIndexServices();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});
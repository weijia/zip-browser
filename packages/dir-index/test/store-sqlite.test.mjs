import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSqliteStore } from '../src/store-sqlite.js';

const H = `sha256:${'a'.repeat(64)}`;
const H2 = `sha256:${'b'.repeat(64)}`;

async function tmpFile() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'di-sqlite-'));
  return { dir, file: path.join(dir, 'index.db') };
}

function rec(key, over = {}) {
  return { key, kind: 'file', size: 3, mtimeMs: 100, hash: H, computedAt: 1, ...over };
}

test('put 后 get 命中，同键后写覆盖', async () => {
  const { dir, file } = await tmpFile();
  const store = await createSqliteStore({ file });
  await store.put(rec('c:|a/b.txt'));
  await store.put(rec('c:|a/b.txt', { size: 4, mtimeMs: 101, hash: H2 }));
  const got = await store.get('c:|a/b.txt');
  assert.equal(got.size, 4);
  assert.equal(got.hash, H2);
  await store.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('非法记录拒写并计数，不把 0 当时间戳', async () => {
  const { dir, file } = await tmpFile();
  const store = await createSqliteStore({ file });
  await store.putMany([rec('c:|ok'), rec('c:|x', { mtimeMs: 0 }), rec('c:|y', { hash: 'md5:aa' })]);
  assert.equal(await store.get('c:|x'), null);
  assert.equal(await store.get('c:|y'), null);
  assert.equal((await store.get('c:|ok')).hash, H);
  assert.equal(store.stats().rejected, 2);
  await store.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('putMany 批量写入一次事务，全部可见', async () => {
  const { dir, file } = await tmpFile();
  const store = await createSqliteStore({ file });
  await store.putMany([rec('c:|a'), rec('c:|b'), rec('c:|c')]);
  assert.equal(store.stats().entries, 3);
  await store.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('重新打开能看到已落盘记录', async () => {
  const { dir, file } = await tmpFile();
  const first = await createSqliteStore({ file });
  await first.put(rec('c:|persist'));
  await first.close();
  const second = await createSqliteStore({ file });
  assert.equal((await second.get('c:|persist')).hash, H);
  await second.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('byHash 与 evict 与 json 后端一致', async () => {
  const { dir, file } = await tmpFile();
  const store = await createSqliteStore({ file });
  const fresh = Date.now();
  await store.putMany([
    rec('c:|a', { computedAt: fresh }),
    rec('c:|b', { size: 9, computedAt: fresh }),
    rec('c:|c', { hash: H2, computedAt: fresh }),
    rec('c:|old', { hash: H2, computedAt: fresh - 10_000 }),
  ]);
  assert.deepEqual((await store.byHash(H)).sort(), ['c:|a', 'c:|b']);
  assert.equal(await store.evict({ maxAgeMs: 5_000 }), 1);
  assert.equal(await store.get('c:|old'), null);
  await store.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('close 之后抛 closed', async () => {
  const { dir, file } = await tmpFile();
  const store = await createSqliteStore({ file });
  await store.close();
  await assert.rejects(store.get('c:|a'), (err) => err.code === 'closed');
  await fs.rm(dir, { recursive: true, force: true });
});
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createJsonStore } from '../src/store-json.js';

const H = `sha256:${'a'.repeat(64)}`;
const H2 = `sha256:${'b'.repeat(64)}`;

function shardOf(key) {
  return crypto.createHash('sha1').update(key).digest('hex').slice(0, 2);
}

async function tmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'di-store-'));
}

function rec(key, over = {}) {
  return { key, kind: 'file', size: 3, mtimeMs: 100, hash: H, computedAt: 1, ...over };
}

test('put 后 get 命中，同键后写覆盖', async () => {
  const dir = await tmpDir();
  const store = await createJsonStore({ dir });
  await store.put(rec('c:|a/b.txt'));
  await store.put(rec('c:|a/b.txt', { size: 4, mtimeMs: 101, hash: H2 }));
  const got = await store.get('c:|a/b.txt');
  assert.equal(got.size, 4);
  assert.equal(got.hash, H2);
  await store.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('非法记录拒写并计数，不把 0 当时间戳', async () => {
  const dir = await tmpDir();
  const store = await createJsonStore({ dir });
  await store.put(rec('c:|x', { mtimeMs: 0 }));
  await store.put(rec('c:|y', { hash: 'md5:aa' }));
  await store.put(rec('c:|z', { kind: 'weird' }));
  assert.equal(await store.get('c:|x'), null);
  assert.equal(store.stats().rejected, 3);
  await store.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('putMany 任一落盘失败则全部不生效', async () => {
  const dir = await tmpDir();
  const keys = [];
  const seen = new Set();
  for (let i = 0; seen.size < 2; i += 1) {
    const key = `c:|f${i}`;
    const shard = shardOf(key);
    if (!seen.has(shard)) { seen.add(shard); keys.push(key); }
  }
  let renames = 0;
  const io = {
    ...fs,
    rename: async (from, to) => {
      renames += 1;
      if (renames === 2) throw Object.assign(new Error('boom'), { code: 'EIO' });
      return fs.rename(from, to);
    },
  };
  const store = await createJsonStore({ dir, io });
  await assert.rejects(store.putMany([rec(keys[0]), rec(keys[1])]));
  assert.equal(await store.get(keys[0]), null);
  assert.equal(await store.get(keys[1]), null);
  await store.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('byHash 找回全部路径', async () => {
  const dir = await tmpDir();
  const store = await createJsonStore({ dir });
  await store.putMany([rec('c:|a'), rec('c:|b', { size: 9 }), rec('c:|c', { hash: H2 })]);
  assert.deepEqual((await store.byHash(H)).sort(), ['c:|a', 'c:|b']);
  assert.deepEqual(await store.byHash(H2), ['c:|c']);
  assert.deepEqual(await store.byHash(`sha256:${'c'.repeat(64)}`), []);
  await store.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('evict 按 computedAt 删过期记录', async () => {
  const dir = await tmpDir();
  const store = await createJsonStore({ dir });
  await store.putMany([
    rec('c:|old', { computedAt: Date.now() - 10_000 }),
    rec('c:|new', { computedAt: Date.now() }),
  ]);
  assert.equal(await store.evict({ maxAgeMs: 5_000 }), 1);
  assert.equal(await store.get('c:|old'), null);
  assert.equal((await store.get('c:|new')).size, 3);
  await store.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('重新打开能看到已落盘记录', async () => {
  const dir = await tmpDir();
  const first = await createJsonStore({ dir });
  await first.put(rec('c:|persist'));
  await first.close();
  const second = await createJsonStore({ dir });
  assert.equal((await second.get('c:|persist')).hash, H);
  await second.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('close 之后所有方法抛 closed', async () => {
  const dir = await tmpDir();
  const store = await createJsonStore({ dir });
  await store.close();
  await assert.rejects(store.get('c:|a'), (err) => err.code === 'closed');
  await assert.rejects(store.put(rec('c:|a')), (err) => err.code === 'closed');
  await fs.rm(dir, { recursive: true, force: true });
});
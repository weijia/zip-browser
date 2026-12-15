import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readSnapshot, snapshotPath, writeSnapshot } from '../server/shard-snapshot-store.js';

async function tmpRoot() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'zb-snap-'));
}

test('写进去读得回来', async () => {
  const root = await tmpRoot();
  const value = { v: 1, names: ['a.json'], records: [{ id: 'cp_1' }] };
  await writeSnapshot(root, 'copies/WebDav-1', value);
  assert.deepEqual(await readSnapshot(root, 'copies/WebDav-1'), value);
});

test('没有快照返回 null，不抛错', async () => {
  const root = await tmpRoot();
  assert.equal(await readSnapshot(root, 'nope'), null);
});

test('坏 JSON 与版本不符都当没有快照', async () => {
  const root = await tmpRoot();
  const file = snapshotPath(root, 'x');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '{oops');
  assert.equal(await readSnapshot(root, 'x'), null);
  await fs.writeFile(file, JSON.stringify({ v: 2, names: [] }));
  assert.equal(await readSnapshot(root, 'x'), null);
});

test('key 里的路径穿越被规整，落点仍在 root 下', async () => {
  const root = await tmpRoot();
  const file = snapshotPath(root, '../../etc/passwd');
  assert.ok(file.startsWith(`${root}${path.sep}`), `落点越界：${file}`);
  assert.equal(file.includes('..'), false);
});

test('写完不留临时文件', async () => {
  const root = await tmpRoot();
  await writeSnapshot(root, 'k', { v: 1 });
  const entries = await fs.readdir(root);
  assert.deepEqual(entries.filter((name) => name.includes('.tmp')), []);
});

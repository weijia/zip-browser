import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createNodeSource } from '../src/source-node.js';
import { IndexError } from '../src/errors.js';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'di-src-'));
const dir = path.join(tmp, 'root');
const file = path.join(dir, 'a.txt');
await fs.mkdir(path.join(dir, 'sub'), { recursive: true });
await fs.writeFile(file, 'hello');

test.after(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

async function collect(iterable) {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return Buffer.concat(chunks);
}

test('stat 返回完整 descriptor', async () => {
  const src = createNodeSource();
  const d = await src.stat(dir);
  assert.equal(d.kind, 'dir');
  assert.equal(typeof d.mtimeMs, 'number');
  const f = await src.stat(file);
  assert.deepEqual(Object.keys(f).sort(), ['ino', 'kind', 'mtimeMs', 'size']);
  assert.equal(f.kind, 'file');
  assert.equal(f.size, 5);
  assert.equal(typeof f.ino, 'string');
});

test('stat 缺文件抛 IndexError(missing)', async () => {
  const src = createNodeSource();
  await assert.rejects(src.stat(path.join(dir, 'nope')), (err) => err instanceof IndexError && err.code === 'missing');
});

test('readdir 只返回 name 与 kind', async () => {
  const rows = await createNodeSource().readdir(dir);
  const sorted = rows.sort((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(sorted.map((row) => row.kind), ['file', 'dir']);
  assert.deepEqual(Object.keys(sorted[0]).sort(), ['kind', 'name']);
});

test('openStream 读出原内容', async () => {
  const buf = await collect(createNodeSource().openStream(file));
  assert.equal(buf.toString(), 'hello');
});

test('已中止的信号让 openStream 立刻抛 aborted', async () => {
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(collect(createNodeSource().openStream(file, { signal: ac.signal })), (err) => err.code === 'aborted');
});

test('realpath 归一掉多余路径段', async () => {
  const src = createNodeSource();
  assert.equal(await src.realpath(path.join(dir, '.', 'sub', '..')), await fs.realpath(dir));
});

test('capabilities 按平台声明，可被覆盖', () => {
  const src = createNodeSource();
  assert.equal(typeof src.capabilities.dirMtime, 'boolean');
  assert.equal(src.capabilities.fileMtime, true);
  assert.equal(src.capabilities.ino, true);
  const noDir = createNodeSource({ capabilities: { dirMtime: false } });
  assert.equal(noDir.capabilities.dirMtime, false);
});
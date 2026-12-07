import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readJson, writeJsonAtomic } from '../src/cache-store.js';

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'dir-index-store-'));
}

test('原子写可读回，覆盖已有文件不会残留临时文件', async () => {
  const dir = await tempDir();
  try {
    const file = path.join(dir, 'nested', 'meta.json');
    await writeJsonAtomic(file, { v: 1 });
    await writeJsonAtomic(file, { v: 2 });
    assert.deepEqual(await readJson(file), { v: 2 });
    const leftovers = (await fs.readdir(path.dirname(file))).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('文件缺失或损坏时 readJson 返回 null，不抛异常', async () => {
  const dir = await tempDir();
  try {
    assert.equal(await readJson(path.join(dir, 'missing.json')), null);
    const broken = path.join(dir, 'broken.json');
    await fs.writeFile(broken, '{ not json');
    assert.equal(await readJson(broken), null);
    await fs.writeFile(broken, '42');
    assert.equal(await readJson(broken), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

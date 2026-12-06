// 回收站的「结果核对」：不信命令返回码，信盘上的事实。
//
// 起因是 G: 这块盘：PowerShell 的 DeleteFile 报告成功（或者抛「这个系统不支持该功能」），
// 文件却原样躺在那里、剩余空间一点没变。照抄返回码就会写出 deleted、页面上说搬完了，
// 而旧文件还在——这比报错更糟。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { reconcileWithDisk } from '../server/trash-service.js';

async function tempFile() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipb-trash-verify-'));
  const file = path.join(dir, 'a.txt');
  await fs.writeFile(file, 'x');
  return { dir, file };
}

test('命令说删掉了、文件其实还在：判失败并说清原因，不写 deleted', async () => {
  const { dir, file } = await tempFile();
  try {
    const [row] = await reconcileWithDisk([{ path: file, ok: true, error: '' }]);
    assert.equal(row.ok, false);
    assert.match(row.error, /文件仍在盘上/);
    assert.match(row.error, /备份、同步或杀毒软件/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('命令说失败、文件其实已经没了：按成功算，别把已经腾出来的空间判成失败', async () => {
  const { dir, file } = await tempFile();
  try {
    await fs.rm(file);
    const [row] = await reconcileWithDisk([{ path: file, ok: false, error: '回收站未返回结果' }]);
    assert.equal(row.ok, true);
    assert.equal(row.error, '');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('成功就是成功、失败就是失败：核对不改变本来一致的结果', async () => {
  const { dir, file } = await tempFile();
  try {
    const still = await reconcileWithDisk([{ path: file, ok: true, error: '' }]);
    assert.equal(still[0].ok, false, '文件还在，不能算成功');
    await fs.rm(file);
    const gone = await reconcileWithDisk([{ path: file, ok: true, error: '' }]);
    assert.equal(gone[0].ok, true, '文件真的没了就是成功');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
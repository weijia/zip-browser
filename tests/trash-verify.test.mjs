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
import { fileURLToPath } from 'node:url';

import { reconcileWithDisk, trashPaths, recycleBlockReason, isRecyclableFileSystem } from '../server/trash-service.js';
import { allowDirectory } from '../server/fs-service.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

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

test('回收站可用性：只有本地固定盘 + NTFS/ReFS 才算有回收站', () => {
  assert.equal(recycleBlockReason({ driveType: 3, fileSystem: 'NTFS' }, 'C'), '');
  assert.equal(recycleBlockReason({ driveType: 3, fileSystem: 'ReFS' }, 'C'), '');
  assert.match(recycleBlockReason({ driveType: 3, fileSystem: 'exFAT' }, 'D'), /文件系统 exFAT 不支持回收站/);
  assert.match(recycleBlockReason({ driveType: 3, fileSystem: 'FAT32' }, 'D'), /不支持回收站/);
  assert.match(recycleBlockReason({ driveType: 2, fileSystem: 'NTFS' }, 'E'), /不是本地固定磁盘/);
  assert.match(recycleBlockReason({ driveType: 4, fileSystem: 'NTFS' }, 'Z'), /不是本地固定磁盘/);
  assert.match(recycleBlockReason(null, 'Q'), /读不到这块盘的属性/);
  assert.equal(isRecyclableFileSystem('ntfs'), true);
  assert.equal(isRecyclableFileSystem('exfat'), false);
});

test('盘不支持回收站时一项都不动，返回 unsupported 让前端去问', async () => {
  const dir = path.join(ROOT, 'tests', `.trash-unsupported-${process.pid}`);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'keep.txt');
  await fs.writeFile(file, 'x');
  allowDirectory(dir);
  try {
    const result = await trashPaths(
      { dir, paths: [file] },
      // 模拟 PowerShell 报「这个系统不支持该功能」
      { run: async (items) => items.map((item) => ({ path: item.p, ok: false, error: '这个系统不支持该功能。' })) },
    );
    assert.equal(result.unsupported, true);
    assert.equal(result.trashed, 0);
    assert.equal(result.results[0].unsupported, true);
    assert.ok(await fs.stat(file), '不支持回收站时不能把文件删掉');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('permanent:true 直接删掉文件和目录，不走回收站', async () => {
  const dir = path.join(ROOT, 'tests', `.trash-permanent-${process.pid}`);
  await fs.mkdir(path.join(dir, 'sub'), { recursive: true });
  const file = path.join(dir, 'a.txt');
  const nested = path.join(dir, 'sub', 'b.txt');
  await fs.writeFile(file, 'a');
  await fs.writeFile(nested, 'b');
  allowDirectory(dir);
  try {
    const result = await trashPaths({ dir, paths: [file, path.join(dir, 'sub')], permanent: true });
    assert.equal(result.permanent, true);
    assert.equal(result.ok, true);
    assert.equal(result.trashed, 2);
    await assert.rejects(() => fs.stat(file), /ENOENT/);
    await assert.rejects(() => fs.stat(path.join(dir, 'sub')), /ENOENT/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('永久删除仍然受保护路径约束', async () => {
  const windows = `${process.env.SystemDrive || 'C:'}\\Windows`;
  allowDirectory(windows);
  await assert.rejects(
    () => trashPaths({ dir: windows, paths: [`${windows}\\notepad.exe`], permanent: true }),
    /受保护/,
  );
});
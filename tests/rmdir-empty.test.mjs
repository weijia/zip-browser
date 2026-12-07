import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmdirEmptyDirs, trashPaths } from '../server/trash-service.js';
import { allowDirectory } from '../server/fs-service.js';

// 落点判定认「第二段必须是 ufs」，所以测试只能在当前盘的 ufs 下开一个唯一子目录，
// 用完连自己的根一起删掉；用户真有的 ufs 里别的东西一个不碰。
const driveRoot = path.parse(os.tmpdir()).root;
const ufsRoot = path.join(driveRoot, 'ufs');
const base = path.join(ufsRoot, `__rmdir_test_${process.pid}_${Date.now()}`);

test('rmdirEmptyDirs：空的从深往浅摘掉，非空的留着，ufs 根和层根不认', async () => {
  const deepEmpty = path.join(base, '2026', 'vol_A', 'Users', 'vivia', 'Docs');
  const keepDir = path.join(base, '2026', 'vol_A', 'Keep');
  await fs.mkdir(deepEmpty, { recursive: true });
  await fs.mkdir(keepDir, { recursive: true });
  await fs.writeFile(path.join(keepDir, 'x.bin'), 'x');

  try {
    const result = await rmdirEmptyDirs({
      paths: [
        ufsRoot,                                     // ufs 根：段数不够，不认
        path.join(ufsRoot, 'Archive'),               // 层根：段数不够，不认
        path.join(driveRoot, 'Windows', 'foo'),      // 体系目录：不认
        deepEmpty,
        path.dirname(deepEmpty),
        path.dirname(path.dirname(deepEmpty)),
        path.dirname(path.dirname(path.dirname(deepEmpty))),
        keepDir,
      ],
    });

    assert.equal(result.ok, true);
    const removed = result.removed.map((p) => p.toLowerCase());
    assert.ok(removed.includes(deepEmpty.toLowerCase()), '空的叶子目录要删掉');
    assert.ok(removed.includes(path.dirname(deepEmpty).toLowerCase()), '父目录跟着空出来也要删');
    assert.ok(!removed.includes(keepDir.toLowerCase()), '有文件的目录绝不删');
    assert.ok(!removed.includes(ufsRoot.toLowerCase()), 'ufs 根不动');
    assert.ok(!removed.includes(path.join(ufsRoot, 'Archive').toLowerCase()), '层根不动');

    const volA = path.join(base, '2026', 'vol_A');
    const keptVolA = result.kept.find((row) => row.path.toLowerCase() === volA.toLowerCase());
    assert.equal(keptVolA?.reason, '非空', 'vol_A 还有 Keep/x.bin，要报非空而不是失败');

    await fs.access(keepDir);
    await fs.access(path.join(keepDir, 'x.bin'));
    await assert.rejects(() => fs.access(deepEmpty), '空目录链应该已经消失');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
    // ufs 根如果是这次测试顺手建出来的空壳，也带走；用户真有的（非空）删不动，自然留着。
    await fs.rmdir(ufsRoot).catch(() => {});
  }
});

test('rmdirEmptyDirs：没有路径就是空操作，不报错', async () => {
  const result = await rmdirEmptyDirs({ paths: [] });
  assert.deepEqual(result, { ok: true, removed: [], kept: [] });
});

test('rmdirEmptyDirs：原生目录只认刚被 trash 腾空的那棵树，别的空目录不动', async () => {
  // 系统临时目录在 `%LOCALAPPDATA%` 下，属于受保护树，删不了；放到仓库的 tests 下一块临时地。
  const srcRoot = path.join(fileURLToPath(new URL('..', import.meta.url)), 'tests', `.rmdir-src-${process.pid}-${Date.now()}`);
  const root = path.join(srcRoot, 'Docs');
  const sub = path.join(root, '2019');
  const other = path.join(srcRoot, 'Other');
  await fs.mkdir(sub, { recursive: true });
  await fs.mkdir(other, { recursive: true });
  const file = path.join(sub, 'a.txt');
  await fs.writeFile(file, 'x');
  allowDirectory(root);
  allowDirectory(sub);
  try {
    // 还没删过东西：原生空目录一个都不能清理（这条路不能变成通用删目录口子）。
    const deny = await rmdirEmptyDirs({ paths: [sub, other] });
    assert.deepEqual(deny.removed, []);
    await fs.access(sub);

    // 走一次真删除（permanent 免依赖回收站），把 sub 腾空；根目录顺带报备。
    const trashed = await trashPaths({ dir: sub, paths: [file], permanent: true, rmdirDirs: [root] });
    assert.equal(trashed.ok, true, JSON.stringify(trashed));

    const allow = await rmdirEmptyDirs({ paths: [sub, root, other] });
    const removed = allow.removed.map((p) => p.toLowerCase());
    assert.ok(removed.includes(sub.toLowerCase()), '刚腾空的目录可以清');
    assert.ok(removed.includes(root.toLowerCase()), '同一请求里报备过的祖先目录也可以清');
    assert.ok(!removed.includes(other.toLowerCase()), '没被这次删动过的原生目录不动');
    await fs.access(other);
  } finally {
    await fs.rm(srcRoot, { recursive: true, force: true });
  }
});

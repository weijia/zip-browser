// 落点结构：服务端走树的口径。
// 这块只读，但容易被两件事骗过去：一是「根不存在」被当成错误，二是深度上限把没列到说成「没有」。
// 所以断言盯住 exists / partial / 合计这三样。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { readTierLayout } from '../server/tier-layout.js';
import { allowPaths } from '../server/fs-service.js';

async function makeTree() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipb-layout-'));
  await fs.mkdir(path.join(root, 'Archive', '2026', 'vol_A401-6B8F'), { recursive: true });
  await fs.mkdir(path.join(root, 'Archive', '2026', 'vol_A401-6B8F', 'Users', 'vivia'), { recursive: true });
  await fs.writeFile(path.join(root, 'Archive', '2026', 'vol_A401-6B8F', 'a.doc'), 'x'.repeat(100));
  await fs.writeFile(path.join(root, 'Archive', '2026', 'vol_A401-6B8F', 'Users', 'vivia', 'b.mp4'), 'y'.repeat(300));
  await allowPaths([root]);
  return root;
}

test('readTierLayout：目录合计向上滚，文件相对路径带全层', async () => {
  const root = await makeTree();
  const layout = await readTierLayout(root);

  assert.equal(layout.exists, true);
  assert.equal(layout.truncated, false);
  assert.equal(layout.totals.files, 2);
  assert.equal(layout.totals.bytes, 400);
  assert.deepEqual(layout.files.map((file) => file.rel).sort(), [
    'Archive/2026/vol_A401-6B8F/Users/vivia/b.mp4',
    'Archive/2026/vol_A401-6B8F/a.doc',
  ]);

  // 根节点自身不占「目录」行（页面按层渲染），子树合计要滚到最上面。
  const archive = layout.tree.dirs.find((dir) => dir.name === 'Archive');
  assert.equal(archive.files, 2);
  assert.equal(archive.bytes, 400);
  const vol = archive.dirs[0].dirs[0];
  assert.equal(vol.name, 'vol_A401-6B8F');
  assert.equal(vol.files, 2);
  assert.equal(vol.dirs.length, 1, 'Users 这一层要在树里');
});

test('readTierLayout：到深度上限标 partial，不假装「下面没有了」', async () => {
  const root = await makeTree();
  const layout = await readTierLayout(root, { maxDepth: 1 });
  assert.equal(layout.truncated, true);
  // 根（0 层）与它的一级子目录能列，`2026` 那一层就不再往下走了。
  assert.equal(layout.tree.dirs[0].partial, true);
  assert.equal(layout.tree.dirs[0].dirs.length, 0);
  assert.equal(layout.totals.files, 0, '没过筛的目录里一个文件都不该被算进来');
});

test('readTierLayout：根不存在是 exists:false，不是异常（新盘还没被写过）', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipb-layout-empty-'));
  await allowPaths([root]);
  const layout = await readTierLayout(path.join(root, 'ufs'));
  assert.equal(layout.exists, false);
  assert.equal(layout.tree, null);
  assert.deepEqual(layout.totals, { dirs: 0, files: 0, bytes: 0 });
});

test('readTierLayout：没放行过的目录一律 403', async () => {
  const root = await makeTree();
  await assert.rejects(() => readTierLayout(path.join(root, '..')), (error) => {
    assert.equal(error.status, 403);
    return true;
  });
});
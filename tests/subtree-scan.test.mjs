// 删除前的现读核对：这棵目录现在盘上到底有什么。
//
// 这块如果「少看见一个」，上层就会把那个文件跟着目录一起删掉，所以断言盯三件事：
// 不跳过任何条目（node_modules / .git 也照列）、软链接不许算成普通文件、看不全必须说 partial。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { scanSubtree } from '../server/subtree-scan.js';
import { allowPaths } from '../server/fs-service.js';

async function makeTree() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipb-subtree-'));
  await fs.mkdir(path.join(root, 'a', 'b'), { recursive: true });
  await fs.mkdir(path.join(root, '.git'), { recursive: true });
  await fs.mkdir(path.join(root, 'empty'), { recursive: true });
  await fs.writeFile(path.join(root, 'a', 'x.txt'), 'x');
  await fs.writeFile(path.join(root, 'a', 'b', 'y.txt'), 'y');
  await fs.writeFile(path.join(root, '.git', 'config'), 'z');
  await allowPaths([root]);
  return root;
}

test('scanSubtree：列全，不跳过 node_modules / .git，相对路径用反斜杠统一成 /', async () => {
  const root = await makeTree();
  const scan = await scanSubtree(root);
  assert.equal(scan.exists, true);
  assert.equal(scan.partial, false);
  assert.deepEqual(scan.reasons, []);
  assert.deepEqual(scan.files.sort(), ['.git/config', 'a/b/y.txt', 'a/x.txt']);
  assert.deepEqual(scan.dirs.sort(), ['', '.git', 'a', 'a/b', 'empty']);
  assert.deepEqual(scan.links, []);
});

test('scanSubtree：根不存在是正常状态，不是错误', async () => {
  const root = path.join(os.tmpdir(), `zipb-subtree-missing-${Date.now()}`);
  await allowPaths([path.dirname(root)]);
  const scan = await scanSubtree(root);
  assert.equal(scan.exists, false);
  assert.equal(scan.partial, false);
  assert.deepEqual(scan.files, []);
});

test('scanSubtree：软链接算「看不全」，不能当成普通文件混进去', async () => {
  const root = await makeTree();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'zipb-subtree-out-'));
  await fs.writeFile(path.join(outside, 'real.txt'), 'real');
  let linked = true;
  try {
    await fs.symlink(outside, path.join(root, 'link-dir'), 'junction');
  } catch {
    linked = false;
  }
  if (!linked) return;
  const scan = await scanSubtree(root);
  assert.equal(scan.partial, true);
  assert.ok(scan.reasons.includes('link'));
  assert.deepEqual(scan.links, ['link-dir']);
  assert.ok(!scan.files.some((rel) => rel.startsWith('link-dir/')), '链接后面的东西不算进来');
});

test('scanSubtree：超过文件上限就说看不全，并停下', async () => {
  const root = await makeTree();
  const scan = await scanSubtree(root, { maxFiles: 2 });
  assert.equal(scan.partial, true);
  assert.ok(scan.reasons.includes('too-many-files'));
  assert.equal(scan.files.length, 2);
});

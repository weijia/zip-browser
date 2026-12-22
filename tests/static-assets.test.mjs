import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { assetOfPath } from '../server/static-assets.js';

async function makeRoots() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-assets-'));
  const webDir = path.join(base, 'web');
  const sharedDir = path.join(base, 'shared');
  await fs.mkdir(path.join(webDir, 'tags'), { recursive: true });
  await fs.mkdir(path.join(sharedDir, 'schema'), { recursive: true });
  await fs.writeFile(path.join(webDir, 'style.css'), 'body{}');
  await fs.writeFile(path.join(sharedDir, 'schema', 'copy.js'), 'export {};');
  return { webDir, sharedDir };
}

test('静态资源：web 根与 shared/ 前缀分别落到各自目录', async () => {
  const roots = await makeRoots();
  assert.equal(assetOfPath('/style.css', roots).name, 'style.css');
  assert.ok(assetOfPath('/style.css', roots).full.startsWith(roots.webDir));

  const shared = assetOfPath('/shared/schema/copy.js', roots);
  assert.equal(shared.name, 'copy.js');
  assert.ok(shared.full.startsWith(roots.sharedDir));
});

test('静态资源：穿越、编码穿越、非法段一律拒绝', async () => {
  const roots = await makeRoots();
  for (const bad of [
    '/shared/../server/index.js',
    '/shared/%2e%2e/server/index.js',
    '/../index.js',
    '/tags/../../server/index.js',
    '/shared',
    '/shared/',
    '/shared/schema/',
    '/shared/schema/copy.txt',
    '/shared/schema/copy.js%00.txt',
  ]) {
    assert.equal(assetOfPath(bad, roots), null, bad);
  }
});

test('静态资源：没有 sharedDir 时不放行 /shared', async () => {
  const { webDir } = await makeRoots();
  assert.equal(assetOfPath('/shared/schema/copy.js', { webDir, sharedDir: '' }), null);
});
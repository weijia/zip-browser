import test from 'node:test';
import assert from 'node:assert/strict';
import {
  netDriveTagsDir,
  readNetDriveTags,
  setNetDriveTag,
  setNetDriveTags,
} from '../web/tags-sharded.js';
import { copiesDir, copyIdFor } from '../web/copy-store.js';

function memoryFs() {
  const files = new Map();
  const dirs = new Set();
  return {
    files,
    async readdir(p) {
      const prefix = `${p.replace(/\/$/, '')}/`;
      const out = new Set();
      for (const dir of dirs) if (dir.startsWith(prefix)) out.add(dir.slice(prefix.length).split('/')[0]);
      for (const file of files.keys()) if (file.startsWith(prefix)) out.add(file.slice(prefix.length).split('/')[0]);
      return [...out];
    },
    async mkdir(p) { dirs.add(p.replace(/\/$/, '')); },
    async readFile(p) {
      if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return files.get(p);
    },
    async writeFile(p, text) { files.set(p, text); },
  };
}

const connected = (fp) => ({ fp, pathFor: (p) => p });
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);

test('setNetDriveTags：整组替换，只写差异事件', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  await setNetDriveTag(fs, 'WebDav-2', 'public_target', true, { at: T0, host: 'pc' });
  await setNetDriveTag(fs, 'WebDav-2', '备份', true, { at: T0 + 1000, host: 'pc' });
  assert.deepEqual([...(await readNetDriveTags(fs, 'WebDav-2'))].sort(), ['public_target', '备份']);

  // 替换成只剩「备份」：应生成一条 remove public_target，不重写整表
  await setNetDriveTags(fs, 'WebDav-2', ['备份'], { at: T0 + 2000, host: 'pc' });
  assert.deepEqual([...(await readNetDriveTags(fs, 'WebDav-2'))], ['备份']);
  const last = [...fp.files.entries()].sort(([a], [b]) => a.localeCompare(b)).pop()[1];
  assert.deepEqual(JSON.parse(last).events, [{ op: 'remove', tag: 'public_target' }]);
});

test('public_target 是普通标签，可以直接删掉', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  await setNetDriveTag(fs, 'Lanzou-1', 'public_target', true, { at: T0, host: 'pc' });
  assert.equal((await readNetDriveTags(fs, 'Lanzou-1')).has('public_target'), true);
  await setNetDriveTags(fs, 'Lanzou-1', [], { at: T0 + 1000, host: 'pc' });
  assert.equal((await readNetDriveTags(fs, 'Lanzou-1')).has('public_target'), false);
  const doc = JSON.parse([...fp.files.values()].pop());
  assert.deepEqual(doc.events, [{ op: 'remove', tag: 'public_target' }]);
});

test('无变化时不写片', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  await setNetDriveTags(fs, 'WebDav-1', [], { at: T0, host: 'pc' });
  assert.equal(fp.files.size, 0);
  await setNetDriveTag(fs, 'WebDav-1', 'a', true, { at: T0, host: 'pc' });
  await setNetDriveTags(fs, 'WebDav-1', ['a'], { at: T0 + 1000, host: 'pc' });
  assert.equal(fp.files.size, 1);
});

test('去重去空白、超过 8 个截断', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  await setNetDriveTags(fs, 'WebDav-1', [' a ', 'a', '', 'b'], { at: T0, host: 'pc' });
  assert.deepEqual([...(await readNetDriveTags(fs, 'WebDav-1'))].sort(), ['a', 'b']);
  await setNetDriveTags(fs, 'WebDav-1', ['1', '2', '3', '4', '5', '6', '7', '8', '9'], { at: T0 + 1000, host: 'pc' });
  assert.deepEqual([...(await readNetDriveTags(fs, 'WebDav-1'))].sort(), ['1', '2', '3', '4', '5', '6', '7', '8']);
});

test('两个网盘互不串标签，中文名各自独立', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  await setNetDriveTags(fs, '我的百度网盘', ['个人'], { at: T0, host: 'pc' });
  await setNetDriveTags(fs, '阿里云盘', ['工作'], { at: T0, host: 'pc' });
  assert.deepEqual([...(await readNetDriveTags(fs, '我的百度网盘'))], ['个人']);
  assert.deepEqual([...(await readNetDriveTags(fs, '阿里云盘'))], ['工作']);
  assert.notEqual(netDriveTagsDir('我的百度网盘'), netDriveTagsDir('阿里云盘'));
});

test('网盘标签不写 copies、不改 targetId 与 copyIdFor', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  await setNetDriveTags(fs, 'WebDav-2', ['public_target'], { at: T0, host: 'pc' });
  const keys = [...fp.files.keys()];
  assert.ok(keys.every((key) => key.startsWith('net-drive-tags/')), '只应写 net-drive-tags/');
  assert.ok(!keys.some((key) => key.startsWith('copies/')));

  assert.equal(copiesDir('WebDav-2'), 'copies/WebDav-2');
  assert.equal(
    copyIdFor('vol:vol-1/a.jpg', 'sha256:AA', 'WebDav-2'),
    copyIdFor('vol:vol-1/a.jpg', 'aa', 'WebDav-2'),
  );
});

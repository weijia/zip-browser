import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readVolumeTags,
  setVolumeTags,
  volumeTagsDir,
} from '../web/tags-sharded.js';
import { copiesDir, copyIdFor } from '../web/copy-store.js';
import { fileTagsDir } from '../web/tags-sharded.js';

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

test('volumeTagsDir：新命名空间，且不同卷不共用目录', () => {
  assert.equal(volumeTagsDir('vol-1'), 'volume-tags/vol-1');
  assert.equal(volumeTagsDir('A401-6B8F'), 'volume-tags/A401-6B8F');
  // 含 : 的 volumeId 会补短哈希，两个不同卷不会塌进同一个目录
  assert.notEqual(volumeTagsDir('Richard::C'), volumeTagsDir('Richard::D'));
  assert.match(volumeTagsDir('Richard::C'), /^volume-tags\/Richard_C-[a-z0-9]+$/);
});

test('setVolumeTags → readVolumeTags 回读卷根标签', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  await setVolumeTags(fs, 'vol-1', ['系统盘', '常用'], { at: T0, host: 'pc' });
  assert.deepEqual(await readVolumeTags(fs, 'vol-1'), ['系统盘', '常用']);
  // 落在 volume-tags/ 下，卷根 rel 为空串
  const [path] = [...fp.files.keys()];
  assert.match(path, /^volume-tags\/vol-1\/2026\/tags-20260101-\d{6}-[0-9a-f]{6}\.json$/);
  const doc = JSON.parse(fp.files.get(path));
  assert.equal(doc.kind, 'volume-tags');
  assert.equal(doc.volumeId, 'vol-1');
  assert.deepEqual(doc.events, [{ op: 'set', rel: '', tags: ['系统盘', '常用'] }]);
});

test('后一片覆盖前一片，按片名升序重放', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  await setVolumeTags(fs, 'vol-1', ['旧'], { at: T0, host: 'pc' });
  await setVolumeTags(fs, 'vol-1', ['新1', '新2'], { at: T0 + 1000, host: 'pc' });
  assert.deepEqual(await readVolumeTags(fs, 'vol-1'), ['新1', '新2']);
});

test('空标签写 remove，重放后为空数组', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  await setVolumeTags(fs, 'vol-1', ['临时'], { at: T0, host: 'pc' });
  await setVolumeTags(fs, 'vol-1', [], { at: T0 + 1000, host: 'pc' });
  assert.deepEqual(await readVolumeTags(fs, 'vol-1'), []);
  const docs = [...fp.files.values()].map((text) => JSON.parse(text));
  assert.deepEqual(docs[1].events, [{ op: 'remove', rel: '' }]);
});

test('去重、去空白，超过 8 个截断', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  await setVolumeTags(fs, 'vol-1', [' a ', 'a', '', null, 'b'], { at: T0, host: 'pc' });
  assert.deepEqual(await readVolumeTags(fs, 'vol-1'), ['a', 'b']);
  await setVolumeTags(fs, 'vol-1', ['1', '2', '3', '4', '5', '6', '7', '8', '9'], { at: T0 + 1000, host: 'pc' });
  assert.deepEqual(await readVolumeTags(fs, 'vol-1'), ['1', '2', '3', '4', '5', '6', '7', '8']);
});

test('两个卷互不串标签', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  await setVolumeTags(fs, 'vol-1', ['A 盘'], { at: T0, host: 'pc' });
  await setVolumeTags(fs, 'vol-2', ['B 盘'], { at: T0, host: 'pc' });
  assert.deepEqual(await readVolumeTags(fs, 'vol-1'), ['A 盘']);
  assert.deepEqual(await readVolumeTags(fs, 'vol-2'), ['B 盘']);
  assert.deepEqual(await readVolumeTags(fs, 'vol-3'), []);
});

test('卷标签不写 file-tags，也不动 copies 路径与 id', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  await setVolumeTags(fs, 'vol-1', ['系统盘'], { at: T0, host: 'pc' });
  const keys = [...fp.files.keys()];
  assert.ok(keys.every((key) => key.startsWith('volume-tags/')), '只应写 volume-tags/');
  assert.ok(!keys.some((key) => key.startsWith('file-tags/')));
  assert.ok(!keys.some((key) => key.startsWith('copies/')));

  // 副本的键空间与卷标签完全无关
  assert.equal(fileTagsDir('vol-1'), 'file-tags/vol-1');
  assert.equal(copiesDir('WebDav-2'), 'copies/WebDav-2');
  assert.equal(
    copyIdFor('vol:vol-1/Photos/a.jpg', 'sha256:ABCD', 'WebDav-2'),
    copyIdFor('vol:vol-1/Photos/a.jpg', 'abcd', 'WebDav-2'),
  );
});

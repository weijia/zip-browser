import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TAG_INDEX_PATH,
  fileTagPath,
  fileTagsShardDir,
} from '../web/tags/paths.js';
import { bindDisk, bindFileTag, bindVolume } from '../web/tags/bindings.js';
import {
  readFileTagState,
  readVolumeTagState,
  readVolumeTags,
  setFileTag,
  setVolumeTags,
} from '../web/tags-sharded.js';
import { readTagIndex, updateTagIndexEntry } from '../web/tags/tag-index.js';
import { readTagView, writeBindingTags } from '../web/tags/store.js';

function memoryFs() {
  const files = new Map();
  const dirs = new Set();
  let writes = 0;
  return {
    files,
    get writes() { return writes; },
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
    async writeFile(p, text) { writes += 1; files.set(p, text); },
  };
}

const connected = (fp) => ({ fp, pathFor: (p) => p });
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
const ISO0 = new Date(T0).toISOString();

test('文件标签：按卷追加片，旧整表作为基线，读回单条目', async () => {
  const fp = memoryFs();
  const fs = connected(fp);

  assert.equal(fileTagsShardDir('vid-1'), 'file-tags/vid-1');
  assert.equal(bindFileTag('vid-1', 'Photos/a.jpg').key, 'file:vid-1#Photos/a.jpg');
  assert.equal(bindFileTag('vid-1', 'Photos/a.jpg').path, 'file-tags/vid-1');
  assert.equal(bindFileTag('vid-1', 'Photos/a.jpg').legacyPaths[0], fileTagPath('vid-1'));

  await setFileTag(fs, 'vid-1', 'Photos/a.jpg', ['旅行'], { at: T0, host: 'pc' });
  const [path] = [...fp.files.keys()];
  assert.match(path, /^file-tags\/vid-1\/2026\/01\/tags-20260101-\d{6}-[0-9a-f]{6}\.json$/);
  assert.deepEqual(JSON.parse(fp.files.get(path)).events, [
    { op: 'set', key: 'Photos/a.jpg', tags: ['旅行'] },
  ]);

  const state = await readFileTagState(fs, 'vid-1');
  assert.equal(state.found, true);
  assert.equal(state.updatedAt, ISO0);
  assert.deepEqual(state.tags.get('Photos/a.jpg'), ['旅行']);
});

test('统一写入 API：bindFileTag 走追加片，readTagView 读到同一个条目', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  const binding = bindFileTag('vid-3', 'Docs/报告.pdf');

  const saved = await writeBindingTags(fs, binding, ['归档', '重要'], { at: T0, host: 'pc' });
  assert.match(saved.path, /^file-tags\/vid-3\/2026\/01\/tags-/);

  const view = await readTagView(fs, binding);
  assert.deepEqual(view.tags, ['归档', '重要']);
  assert.equal(view.found, true);
  assert.equal(view.authority, 'file-tags');
});

test('文件标签：旧整表作基线，新片覆盖；remove 不物理删基线', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  fp.files.set('file-tags/vid-2.json', JSON.stringify({
    tags: { 'Photos/old': ['旧标签'], 'Photos/keep': ['保留'] },
  }));
  assert.equal((await readFileTagState(fs, 'vid-2')).found, true);

  await setFileTag(fs, 'vid-2', 'Photos/old', [], { at: T0 + 1000, host: 'pc' });
  const state = await readFileTagState(fs, 'vid-2');
  assert.equal(state.tags.has('Photos/old'), false);
  assert.deepEqual(state.tags.get('Photos/keep'), ['保留']);
  assert.ok(fp.files.has('file-tags/vid-2.json'), '旧整表不能删');
});

test('单对象视图：主账有片就按 updatedAt 决胜，旧账只解释来源', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  await setVolumeTags(fs, 'vol-1', ['冷备'], { at: T0, host: 'pc' });

  const view = await readTagView(fs, bindVolume('vol-1'), {
    storageMeta: {
      'vol:vol-1': {
        tags: ['仓库盘'],
        note: '重要资料',
        updatedAt: '2025-12-01T00:00:00.000Z',
      },
    },
  });
  assert.deepEqual(view.tags, ['冷备']);
  assert.equal(view.note, '重要资料');
  assert.equal(view.found, true);
  assert.equal(view.authority, 'volume-tags');
  assert.equal(view.sources.length, 2);
});

test('单对象视图：旧账更新时间更晚时才回退到旧账', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  await setVolumeTags(fs, 'vol-1', ['冷备'], { at: T0, host: 'pc' });
  const later = new Date(T0 + 60_000).toISOString();

  const view = await readTagView(fs, bindVolume('vol-1'), {
    storageMeta: { 'vol:vol-1': { tags: ['仓库盘'], note: '', updatedAt: later } },
  });
  assert.deepEqual(view.tags, ['仓库盘']);
  assert.equal(view.authority, 'storage-meta');
});

test('单对象视图：remove 后 found 仍为 true，不回退旧账复活', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  await setVolumeTags(fs, 'vol-1', ['临时'], { at: T0, host: 'pc' });
  await setVolumeTags(fs, 'vol-1', [], { at: T0 + 1000, host: 'pc' });

  const state = await readVolumeTagState(fs, 'vol-1');
  assert.equal(state.found, true);
  assert.deepEqual(state.tags, []);

  const view = await readTagView(fs, bindVolume('vol-1'), {
    storageMeta: {
      'vol:vol-1': { tags: ['旧账残留'], note: '', updatedAt: '2025-12-01T00:00:00.000Z' },
    },
  });
  assert.deepEqual(view.tags, []);
  assert.equal(view.authority, 'volume-tags');
});

test('读取路径不写：readTagView / readTagIndex 都不产生 writeFile', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  await setVolumeTags(fs, 'vol-1', ['冷备'], { at: T0, host: 'pc' });
  const before = fp.writes;

  await readTagView(fs, bindVolume('vol-1'), {
    storageMeta: { 'vol:vol-1': { tags: ['仓库盘'], note: '' } },
  });
  await readTagIndex(fs);
  assert.equal(fp.writes, before);

  const disk = await readTagView(null, bindDisk({ serial: 'SN001' }), {
    storageMeta: { 'disk:SN001': { tags: ['仓库盘'], note: '备份盘' } },
  });
  assert.deepEqual(disk.tags, ['仓库盘']);
  assert.equal(disk.authority, 'storage-meta');
});

test('tag-index：缺失读取不写，显式更新后回读条目', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  const missing = await readTagIndex(fs);
  assert.equal(missing.indexState, 'missing');
  assert.equal(fp.writes, 0);

  const view = await readTagView(fs, bindVolume('vol-1'));
  await updateTagIndexEntry(fs, bindVolume('vol-1'), {
    ...view,
    tags: ['冷备'],
    note: '卷根',
    updatedAt: ISO0,
    authority: 'volume-tags',
  }, { at: T0 });

  assert.equal(fp.files.has(TAG_INDEX_PATH), true);
  const index = await readTagIndex(fs);
  assert.equal(index.indexState, 'ok');
  assert.equal(index.items['vol:vol-1'].tags[0], '冷备');
  assert.equal(index.items['vol:vol-1'].note, '卷根');
});

test('旧 readVolumeTags 仍返回纯数组，不破坏旧调用', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  await setVolumeTags(fs, 'vol-1', ['系统盘'], { at: T0, host: 'pc' });
  assert.deepEqual(await readVolumeTags(fs, 'vol-1'), ['系统盘']);
});

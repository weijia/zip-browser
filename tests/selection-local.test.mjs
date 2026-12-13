// 选择草稿只在本机（data-model-v2 §10 D1-A）：localOnly 模式 + 一次性迁移。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createSelectionStore, LOCAL_DIR_KEY, LOCAL_FILE_KEY, LOCAL_COPY_KEY, LOCALIZED_KEY,
} from '../web/manifest-selection.js';

function memStore(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, value),
    removeItem: (key) => map.delete(key),
    dump: () => Object.fromEntries(map),
  };
}

function fakeFs(doc, log = []) {
  return {
    readFile: async (path) => {
      if (doc === null) throw new Error('ENOENT');
      return JSON.stringify(doc);
    },
    writeFile: async (path, text) => { log.push(['write', path, text]); },
    unlink: async (path) => { log.push(['unlink', path]); },
  };
}

const doc = {
  v: 1,
  updatedAt: 1000,
  dirs: { v: 1, updatedAt: 900, dirs: [{ path: 'C:\\Docs', recursive: true }], options: {} },
  files: { v: 1, updatedAt: 800, dirs: [], files: [{ path: 'C:\\Docs\\a.zip', name: 'a.zip' }] },
  copies: { v: 1, updatedAt: 700, refs: { 'docs/a.txt': [{ id: 'x', kind: 'url', value: 'https://e.com/a' }] } },
};

test('localOnly: 只读本机，副本段一律清空', async () => {
  const storage = memStore({
    [LOCAL_DIR_KEY]: JSON.stringify({ v: 1, updatedAt: 5, dirs: [{ path: 'D:\\Keep', recursive: false }], options: { recursive: false } }),
    [LOCAL_COPY_KEY]: JSON.stringify(doc.copies),
  });
  const log = [];
  const store = createSelectionStore({ storage, localOnly: true, readFs: () => fakeFs(doc, log) });
  await store.init();
  assert.equal(store.backend, 'local');
  assert.deepEqual(store.get('dirs').dirs.map((d) => d.path), ['D:\\Keep']);
  assert.deepEqual(store.get('files').files, [], '数据组里的 files 不在 init 阶段被读');
  assert.deepEqual(store.get('copies').refs, {}, '旧副本段不显示');
  assert.equal(storage.getItem(LOCAL_COPY_KEY), null, '本机旧副本镜像也清掉');
  assert.equal(log.length, 0, 'init 不写/删任何同步组文件');

  store.set('dirs', { ...store.get('dirs'), dirs: [{ path: 'E:\\New', recursive: true }] });
  assert.deepEqual(JSON.parse(storage.getItem(LOCAL_DIR_KEY)).dirs.map((d) => d.path), ['E:\\New']);
  assert.equal(log.length, 0, 'set 只写 localStorage');
});

test('adoptLegacyFile: 本机为空时搬数据组草稿，写标记并返回 consumed', async () => {
  const storage = memStore();
  const store = createSelectionStore({ storage, localOnly: true, readFs: () => fakeFs(doc) });
  await store.init();
  const result = await store.adoptLegacyFile();
  assert.deepEqual(result, { consumed: true, adopted: 2, reason: 'adopted' });
  assert.deepEqual(store.get('dirs').dirs.map((d) => d.path), ['C:\\Docs']);
  assert.deepEqual(store.get('files').files.map((f) => f.path), ['C:\\Docs\\a.zip']);
  assert.deepEqual(store.get('copies').refs, {}, '副本不迁移');
  assert.ok(Number(storage.getItem(LOCALIZED_KEY)) > 0, '写了迁移标记');
  assert.equal(store.localized, true);

  const again = await store.adoptLegacyFile();
  assert.equal(again.consumed, false, '第二次不再搬');
  assert.equal(again.reason, 'already-localized');
});

test('adoptLegacyFile: 本机已有草稿时保留本机，但仍消费旧文件', async () => {
  const storage = memStore({
    [LOCAL_DIR_KEY]: JSON.stringify({ v: 1, updatedAt: 9000, dirs: [{ path: 'D:\\Mine', recursive: true }], options: {} }),
  });
  const store = createSelectionStore({ storage, localOnly: true, readFs: () => fakeFs(doc) });
  await store.init();
  const result = await store.adoptLegacyFile();
  assert.equal(result.consumed, true);
  assert.equal(result.adopted, 1, '只搬了本机还空着的 files');
  assert.deepEqual(store.get('dirs').dirs.map((d) => d.path), ['D:\\Mine']);
  assert.deepEqual(store.get('files').files.map((f) => f.path), ['C:\\Docs\\a.zip']);
});

test('adoptLegacyFile: fs 未就绪时不写标记，等下次重试', async () => {
  const storage = memStore();
  const store = createSelectionStore({ storage, localOnly: true, readFs: () => null });
  await store.init();
  const result = await store.adoptLegacyFile();
  assert.deepEqual(result, { consumed: false, adopted: 0, reason: 'no-fs' });
  assert.equal(storage.getItem(LOCALIZED_KEY), null);

  const empty = createSelectionStore({ storage, localOnly: true, readFs: () => fakeFs(null) });
  await empty.init();
  assert.equal((await empty.adoptLegacyFile()).reason, 'no-file');
  assert.equal(storage.getItem(LOCALIZED_KEY), null);
});

test('非 localOnly 的旧模式仍按原样工作', async () => {
  const storage = memStore();
  await assert.doesNotReject(async () => {
    const store = createSelectionStore({ storage, repoFactory: undefined });
    await store.init();
    assert.equal(store.backend, 'local');
  });
});
import test from 'node:test';
import assert from 'node:assert/strict';
import { createShardStore } from '../web/sharded-store.js';
import { mergeRecords, reconcileShardDir } from '../web/shard-snapshot.js';
import { readCopyRecords, setCopiesSnapshotAdapter } from '../web/copy-store.js';

function fakeConnected() {
  const files = new Map();
  const calls = { readdir: 0, readFile: 0 };
  return {
    files,
    calls,
    connected: {
      fp: {
        async readdir(dir) {
          calls.readdir++;
          const prefix = `${dir}/`;
          const names = new Set();
          for (const p of files.keys()) {
            if (!p.startsWith(prefix)) continue;
            const rest = p.slice(prefix.length);
            names.add(rest.includes('/') ? rest.split('/')[0] : rest);
          }
          return [...names].sort();
        },
        async readFile(p) {
          calls.readFile++;
          if (!files.has(p)) throw new Error(`ENOENT ${p}`);
          return files.get(p);
        },
        async writeFile(p, text) { files.set(p, text); },
        async mkdir() {},
      },
      pathFor: (p) => p,
    },
  };
}

const readRecords = (doc) => (Array.isArray(doc?.records) ? doc.records : []);

function memoryAdapter(initial = {}) {
  const saved = new Map(Object.entries(initial));
  return {
    saved,
    async load(key) { return saved.get(key) || null; },
    async save(key, value) { saved.set(key, value); },
  };
}

const record = (id, extra = {}) => ({ id, fileKey: `vol:v/${id}.jpg`, remotePath: `2026/b/${id}.jpg`, ...extra });

test('合并按 id 去重、后出现的覆盖先出现的、顺序按首次出现', () => {
  const prev = [record('1'), record('2')];
  const merged = mergeRecords(prev, [[record('2', { status: 'deleted' }), record('3')]]);
  assert.deepEqual(merged.map((r) => r.id), ['1', '2', '3']);
  assert.equal(merged[1].status, 'deleted');
});

test('没有快照时全读，并把快照落下来', async () => {
  const { connected, files, calls } = fakeConnected();
  files.set('copies/t1/2026/copies-a.json', JSON.stringify({ records: [record('1')] }));
  files.set('copies/t1/2026/copies-b.json', JSON.stringify({ records: [record('2')] }));
  const store = createShardStore({ connected, listTtlMs: 0 });
  const adapter = memoryAdapter();
  const first = await reconcileShardDir({ store, baseDir: 'copies/t1', key: 'copies/t1', adapter, readRecords });
  assert.deepEqual(first.records.map((r) => r.id), ['1', '2']);
  assert.equal(first.readShards, 2);
  assert.equal(calls.readFile, 2);
  assert.deepEqual(adapter.saved.get('copies/t1').shards.map((s) => s.name), ['copies-a.json', 'copies-b.json']);
  assert.equal(adapter.saved.get('copies/t1').v, 2, '快照按片存，版本号是 2');
});

test('有快照时只读新增片，旧记录直接复用', async () => {
  const { connected, files, calls } = fakeConnected();
  files.set('copies/t1/2026/copies-a.json', JSON.stringify({ records: [record('1')] }));
  const adapter = memoryAdapter({
    'copies/t1': {
      v: 2,
      shards: [{ name: 'copies-a.json', path: 'copies/t1/2026/copies-a.json', records: [record('1')] }],
    },
  });
  const store = createShardStore({ connected });
  files.set('copies/t1/2026/copies-b.json', JSON.stringify({ records: [record('2')] }));
  const result = await reconcileShardDir({ store, baseDir: 'copies/t1', key: 'copies/t1', adapter, readRecords });
  assert.deepEqual(result.records.map((r) => r.id), ['1', '2']);
  assert.equal(result.reusedShards, 1);
  assert.equal(calls.readFile, 1, '老的 copies-a 不该再读');
});

test('片被清掉后，快照里它写下的记录一起忘掉（删过的副本不会再回来）', async () => {
  const { connected, files } = fakeConnected();
  // 只剩下了「删除那一片」，早先写 active 的那片已经被清理
  files.set('copies/t1/2026/copies-20261207.json', JSON.stringify({
    records: [record('1', { status: 'deleted' })],
  }));
  const adapter = memoryAdapter({
    'copies/t1': {
      v: 2,
      shards: [
        { name: 'copies-20261206.json', path: 'copies/t1/2026/copies-20261206.json', records: [record('1')], ok: true },
        { name: 'copies-20261207.json', path: 'copies/t1/2026/copies-20261207.json', records: [record('1', { status: 'deleted' })], ok: true },
      ],
    },
  });
  const store = createShardStore({ connected });
  const result = await reconcileShardDir({ store, baseDir: 'copies/t1', key: 'copies/t1', adapter, readRecords });
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].status, 'deleted', 'active 那条来自已不存在的片，不能在账里续命');
  assert.deepEqual(adapter.saved.get('copies/t1').shards.map((s) => s.name), ['copies-20261207.json']);
});

test('上次没读成的片（ok:false）不算读到过，下次重试', async () => {
  const { connected, files, calls } = fakeConnected();
  files.set('copies/t1/2026/copies-a.json', JSON.stringify({ records: [record('1', { status: 'deleted' })] }));
  const adapter = memoryAdapter({
    'copies/t1': {
      v: 2,
      shards: [{ name: 'copies-a.json', path: 'copies/t1/2026/copies-a.json', records: [], ok: false }],
    },
  });
  const store = createShardStore({ connected });
  const result = await reconcileShardDir({ store, baseDir: 'copies/t1', key: 'copies/t1', adapter, readRecords });
  assert.equal(calls.readFile, 1, '没读成的片必须重读');
  assert.equal(result.records[0].status, 'deleted');
});

test('老版快照（v1：只存合并结果）一律当没有，退回全读', async () => {
  const { connected, files, calls } = fakeConnected();
  files.set('copies/t1/2026/copies-a.json', JSON.stringify({ records: [record('1', { status: 'deleted' })] }));
  const adapter = memoryAdapter({
    'copies/t1': { v: 1, names: ['copies-a.json'], records: [record('1')] },
  });
  const store = createShardStore({ connected });
  const result = await reconcileShardDir({ store, baseDir: 'copies/t1', key: 'copies/t1', adapter, readRecords });
  assert.equal(calls.readFile, 1, 'v1 快照不能复用，必须重读');
  assert.equal(result.records[0].status, 'deleted');
});

test('快照读失败或版本不符，退回全读且不抛错', async () => {
  const { connected, files, calls } = fakeConnected();
  files.set('copies/t1/2026/copies-a.json', JSON.stringify({ records: [record('1')] }));
  const store = createShardStore({ connected });
  const broken = {
    async load() { throw new Error('boom'); },
    async save() { throw new Error('boom'); },
  };
  const result = await reconcileShardDir({ store, baseDir: 'copies/t1', key: 'k', adapter: broken, readRecords });
  assert.deepEqual(result.records.map((r) => r.id), ['1']);
  assert.equal(calls.readFile, 1);
  assert.equal(result.readShards, 1);
});

test('copy-store 装上适配器后第二次读不再读老片，适配器坏掉退回全量', async () => {
  const { connected, files, calls } = fakeConnected();
  files.set('copies/t1/2026/copies-a.json', JSON.stringify({
    records: [{ id: '1', fileKey: 'vol:v/a.jpg', remotePath: '2026/b/a.jpg' }],
  }));
  try {
    setCopiesSnapshotAdapter(memoryAdapter());
    const first = await readCopyRecords(connected, 't1');
    const afterFirst = calls.readFile;
    const second = await readCopyRecords(connected, 't1');
    assert.equal(first.length, 1);
    assert.deepEqual(second, first);
    assert.equal(calls.readFile, afterFirst, '第二次不该再读老片');

    setCopiesSnapshotAdapter({ async load() { throw new Error('boom'); }, async save() { throw new Error('boom'); } });
    const third = await readCopyRecords(connected, 't1');
    assert.equal(third.length, 1, '适配器坏掉时仍要读全');
  } finally {
    setCopiesSnapshotAdapter(null);
  }
});

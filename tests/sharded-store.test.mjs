import test from 'node:test';
import assert from 'node:assert/strict';
import { createShardStore, runWithLimit, shardStoreFor } from '../web/sharded-store.js';
import { appendCopyRecords, makeCopyRecord, readCopyRecords } from '../web/copy-store.js';

/** 假 fs：路径即 key，readdir 只返回直接子项，所有调用都计数。 */
export function fakeConnected() {
  const files = new Map();
  const calls = { readdir: 0, readFile: 0, write: 0 };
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
        async readFile(path) {
          calls.readFile++;
          if (!files.has(path)) throw new Error(`ENOENT ${path}`);
          return files.get(path);
        },
        async writeFile(path, text) {
          calls.write++;
          files.set(path, text);
        },
        async mkdir() {},
      },
      pathFor: (p) => p,
    },
  };
}

test('同一目录 60 秒内只列一次', async () => {
  const { connected, calls } = fakeConnected();
  const store = createShardStore({ connected, listTtlMs: 60000, now: () => 1000 });
  await store.readdir('copies/a');
  await store.readdir('copies/a');
  assert.equal(calls.readdir, 1);
  assert.equal(store.stats.listHits, 1);
});

test('过了有效期要重列，旧片内容仍然命中缓存', async () => {
  const { connected, files, calls } = fakeConnected();
  let clock = 1000;
  files.set('copies/a/2026/x.json', '{"a":1}');
  const store = createShardStore({ connected, listTtlMs: 60000, now: () => clock });
  await store.readdir('copies/a');
  await store.readFile('copies/a/2026/x.json', 'utf8');
  clock += 61000;
  await store.readdir('copies/a');
  await store.readFile('copies/a/2026/x.json', 'utf8');
  assert.equal(calls.readdir, 2);
  assert.equal(calls.readFile, 1, '片名唯一即内容不变，不该重读');
});

test('写新片后同目录立刻能看见，不用等 TTL', async () => {
  const { connected, calls } = fakeConnected();
  const store = createShardStore({ connected, listTtlMs: 60000, now: () => 1000 });
  await store.readdir('copies/a');
  await store.writeNew('copies/a', 'copies/a/new.json', '{}');
  const names = await store.readdir('copies/a');
  assert.deepEqual(names, ['new.json']);
  assert.equal(calls.readdir, 2);
});

test('两次枚举同一目录，第二次不再读片', async () => {
  const { connected, files, calls } = fakeConnected();
  files.set('copies/a/2026/copies-1.json', '{"records":[{"id":"1"}]}');
  files.set('copies/a/2026/12/copies-2.json', '{"records":[{"id":"2"}]}');
  files.set('copies/a/2026/notes.txt', 'ignore');
  files.set('copies/a/other/x.json', '{}');
  const store = createShardStore({ connected, listTtlMs: 60000, now: () => 1000 });
  const first = await store.listShards('copies/a');
  const afterFirst = calls.readFile;
  const second = await store.listShards('copies/a');
  assert.deepEqual(first.map((s) => s.name), ['copies-1.json', 'copies-2.json']);
  assert.deepEqual(second.map((s) => s.path), first.map((s) => s.path));
  assert.equal(calls.readFile, afterFirst, '第二次不该再读片');
  assert.equal(first[1].doc.records[0].id, '2');
});

test('坏片跳过，不拖垮整次枚举', async () => {
  const { connected, files } = fakeConnected();
  files.set('copies/a/2026/a.json', '{"records":[]}');
  files.set('copies/a/2026/b.json', '{not json');
  const store = createShardStore({ connected, listTtlMs: 60000, now: () => 1000 });
  const shards = await store.listShards('copies/a');
  assert.deepEqual(shards.map((s) => s.name), ['a.json']);
});

test('同时在飞的请求数不超过上限', async () => {
  const { connected, files } = fakeConnected();
  let inFlight = 0;
  let peak = 0;
  connected.fp.readFile = async (path) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    return files.get(path) ?? '{}';
  };
  const store = createShardStore({ connected, limit: 3 });
  await store.mapLimit([1, 2, 3, 4, 5, 6, 7, 8, 9], (n) => store.readFile(`x/${n}.json`));
  assert.ok(peak <= 3, `峰值 ${peak} 超过上限 3`);
  assert.ok(peak > 1, `峰值 ${peak} 说明没有并发`);
});

test('runWithLimit：跨模块复用同一并发实现，结果按入参顺序', async () => {
  let inFlight = 0;
  let peak = 0;
  const out = await runWithLimit([1, 2, 3, 4, 5, 6, 7], async (n) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 3));
    inFlight--;
    return n * 2;
  }, 3);
  assert.deepEqual(out, [2, 4, 6, 8, 10, 12, 14], '顺序与入参一致');
  assert.ok(peak <= 3, `峰值 ${peak} 超过上限 3`);
  assert.ok(peak > 1, `峰值 ${peak} 说明没有并发`);
});

test('同一个 connected 拿到同一个 store，不同 connected 互相隔离', () => {  const a = fakeConnected().connected;
  const b = fakeConnected().connected;
  assert.equal(shardStoreFor(a), shardStoreFor(a));
  assert.notEqual(shardStoreFor(a), shardStoreFor(b));
});

test('readCopyRecords 连读两次，第二次不读片', async () => {
  const { connected, files } = fakeConnected();
  let reads = 0;
  const base = connected.fp.readFile.bind(connected.fp);
  connected.fp.readFile = async (p) => {
    reads++;
    return base(p);
  };
  const record = makeCopyRecord({
    fileKey: 'vol:v/a.jpg',
    contentHash: 'abc123',
    targetId: 'WebDav-1',
    remotePath: '2026/b/a.jpg',
  });
  await appendCopyRecords(connected, { targetId: 'WebDav-1', records: [record], at: 1 });
  assert.ok(files.size > 0, '假 fs 上应该落了一片');
  const first = await readCopyRecords(connected, 'WebDav-1');
  const afterFirst = reads;
  const second = await readCopyRecords(connected, 'WebDav-1');
  assert.equal(first.length, 1);
  assert.deepEqual(second, first);
  assert.equal(reads, afterFirst, '第二次不该再读片');
  assert.ok(afterFirst > 0, '第一次应该真读过片');
});

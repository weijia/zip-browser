import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createNodeSource } from '../src/source-node.js';
import { createJsonStore } from '../src/store-json.js';
import { createIndexService } from '../src/service.js';
import { IndexError } from '../src/errors.js';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'di-svc-'));
await fs.writeFile(path.join(tmp, 'a.txt'), 'hello');
await fs.mkdir(path.join(tmp, 'sub'));
await fs.writeFile(path.join(tmp, 'sub', 'b.txt'), 'world!');
await fs.writeFile(path.join(tmp, 'c.txt'), 'ccc');

test.after(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

async function makeService(overrides = {}) {
  const store = overrides.store || await createJsonStore({
    dir: await fs.mkdtemp(path.join(os.tmpdir(), 'di-svc-cache-')),
  });
  const source = overrides.source || createNodeSource();
  return { service: createIndexService({ source, store, ...overrides }), store };
}

/** 计数包装：统计真正被读取的文件次数，可注入延迟制造并发窗口。 */
function countingSource({ delayMs = 0 } = {}) {
  const real = createNodeSource();
  const calls = { opens: 0 };
  return {
    capabilities: real.capabilities,
    calls,
    stat: real.stat,
    readdir: real.readdir,
    realpath: real.realpath,
    openStream(abs, opts) {
      calls.opens += 1;
      const inner = real.openStream(abs, opts);
      return (async function* delayed() {
        if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
        yield* inner;
      })();
    },
  };
}

test('同键并发只读一次盘，第二个标记 coalesced', async () => {
  const source = countingSource({ delayMs: 30 });
  const { service } = await makeService({ source });
  const file = path.join(tmp, 'a.txt');
  const [a, b] = await Promise.all([service.hash(file), service.hash(file)]);
  assert.equal(source.calls.opens, 1);
  assert.deepEqual([a.source, b.source].sort(), ['coalesced', 'computed']);
  assert.equal(a.hash, b.hash);
  await service.close();
});

test('mtime 未知时重算，不返回旧 hash', async () => {
  const { service, store } = await makeService();
  const file = path.join(tmp, 'a.txt');
  const first = await service.hash(file);
  const noMtime = createNodeSource();
  const blind = { ...noMtime, stat: async (abs) => ({ ...(await noMtime.stat(abs)), mtimeMs: null }) };
  const second = createIndexService({ source: blind, store });
  const result = await second.hash(file);
  assert.equal(result.source, 'computed');
  assert.equal(result.hash, first.hash);
  assert.equal(second.stats().computed, 1);
  await second.close();
  await service.close();
});

test('同键两订阅者，一个 abort 另一个仍拿到结果', async () => {
  const source = countingSource({ delayMs: 30 });
  const { service } = await makeService({ source });
  const file = path.join(tmp, 'a.txt');
  const ac = new AbortController();
  const first = service.hash(file, { signal: ac.signal });
  const second = service.hash(file);
  ac.abort();
  await assert.rejects(first, (err) => err instanceof IndexError && err.code === 'aborted');
  const ok = await second;
  assert.match(ok.hash, /^sha256:[0-9a-f]{64}$/);
  await service.close();
});

test('优先级：publish 先于 background 出队', async () => {
  const order = [];
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const settle = async () => { for (let i = 0; i < 5; i += 1) await tick(); };
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  // stat / store / 读盘全部可控，排队顺序只由优先级决定，不受磁盘速度影响。
  const stats = [];
  const source = {
    capabilities: { dirMtime: true, fileMtime: true, ino: true, caseFold: false },
    stat: (abs) => new Promise((resolve) => {
      stats.push(() => resolve({ kind: 'file', size: 1, mtimeMs: 1, ino: '1', abs }));
    }),
    readdir: async () => [],
    realpath: async (abs) => abs,
    openStream: (abs, opts) => (async function* stream() {
      await gate;
      if (opts?.signal?.aborted) throw new IndexError('aborted', abs);
      yield Buffer.from(abs);
    })(),
  };
  const store = {
    get: async () => null,
    put: async () => {},
    putMany: async () => {},
    byHash: async () => [],
    evict: async () => 0,
    stats: () => ({ entries: 0 }),
    close: async () => {},
  };
  const service = createIndexService({ source, store, concurrency: 1 });

  const blocker = service.hash('/x/a', { priority: 'scan' });
  const background = service.hash('/x/b', { priority: 'background' }).then(() => order.push('background'));
  const publish = service.hash('/x/c', { priority: 'publish' }).then(() => order.push('publish'));

  await settle();
  assert.equal(stats.length, 3, '三个调用都应先完成 stat');
  stats[0]();                     // 先放 blocker 进队列，占住唯一的并发位
  await settle();
  stats[1](); stats[2]();         // background 先入队，publish 后入队
  await settle();
  release();

  await Promise.all([blocker, background, publish]);
  assert.deepEqual(order, ['publish', 'background']);
  await service.close();
});

test('store 打不开时退化为 computed，不抛错', async () => {
  const broken = {
    get: async () => { throw new Error('broken store'); },
    put: async () => { throw new Error('broken store'); },
    putMany: async () => { throw new Error('broken store'); },
    byHash: async () => [],
    evict: async () => 0,
    stats: () => ({ entries: 0, hits: 0, misses: 0, rejected: 0 }),
    close: async () => {},
  };
  const { service } = await makeService({ store: broken });
  const result = await service.hash(path.join(tmp, 'a.txt'));
  assert.equal(result.source, 'computed');
  await service.close();
});

test('scan 的 done 一定是最后一条事件', async () => {
  const { service } = await makeService();
  const events = [];
  const summary = await service.scan(tmp, { onEvent: (event) => { events.push(event); } });
  assert.equal(events.at(-1).type, 'done');
  assert.equal(summary.files, 3);
  assert.equal(summary.size, 14);
  assert.equal(summary.dirs, 2);
  await service.close();
});

test('同一路径的不同大小写只占一条缓存', async () => {
  // 大小写折叠是 Service 的键规则，不能让宿主磁盘来背：真磁盘上把路径转小写，
  // 在大小写敏感的 Linux 上会真的一无所有（mkdtemp 的随机后缀可能含大写），
  // 在 Windows 上又永远发现不了折叠失效。用受控 source 固定输入。
  const opened = [];
  const source = {
    capabilities: { dirMtime: true, fileMtime: true, ino: true, caseFold: true },
    stat: async () => ({ kind: 'file', size: 5, mtimeMs: 1, ino: '1' }),
    readdir: async () => [],
    realpath: async (abs) => abs,
    openStream: (abs) => (async function* stream() { opened.push(abs); yield Buffer.from('hello'); })(),
  };
  const { service } = await makeService({ source });
  const first = await service.hash('/data/A.txt');
  const second = await service.hash('/data/a.txt');
  assert.equal(first.source, 'computed');
  assert.equal(second.source, 'cache');
  assert.equal(opened.length, 1, '折叠后必须命中同一条缓存，不能再读一次盘');
  assert.equal(first.hash, second.hash);
  await service.close();
});

test('close 之后 hash 抛 closed', async () => {
  const { service } = await makeService();
  await service.close();
  await assert.rejects(service.hash(path.join(tmp, 'a.txt')), (err) => err.code === 'closed');
});
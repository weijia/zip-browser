// Conformance：同一组用例对每个 Store 后端 × 每个 Source 能力组合各跑一遍。
// 用例编号与设计文档 §13 对齐，断言以文档为准（尤其 3 / 11 / 13）。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  IndexError, judgeDirEntries, judgeFile,
  createNodeSource, createJsonStore, createIndexService,
} from '../index.js';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteStore } from '../src/store-sqlite.js';

const HASH_OF = (text) => `sha256:${crypto.createHash('sha256').update(text).digest('hex')}`;
const digestOf = async (abs) => `sha256:${crypto.createHash('sha256').update(await fs.readFile(abs)).digest('hex')}`;

const STORES = [
  {
    name: 'json',
    async open(root) {
      const store = await createJsonStore({ dir: path.join(root, 'store') });
      return { store, reopened: () => createJsonStore({ dir: path.join(root, 'store') }) };
    },
  },
  {
    name: 'sqlite',
    async open(root) {
      const file = path.join(root, 'store', 'index.db');
      const store = await createSqliteStore({ file });
      return { store, reopened: () => createSqliteStore({ file }) };
    },
  },
];

const SOURCES = [
  { name: 'full', capabilities: {} },
  { name: 'no-dirMtime', capabilities: { dirMtime: false } },
  { name: 'no-ino', capabilities: { ino: false } },
];

/** 三文件一子目录的固定夹具：3 个文件 / 14 字节 / 2 个目录。 */
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'di-conf-'));
  const data = path.join(root, 'data');
  await fs.mkdir(path.join(data, 'sub'), { recursive: true });
  await fs.writeFile(path.join(data, 'a.txt'), 'hello');
  await fs.writeFile(path.join(data, 'sub', 'b.txt'), 'world!');
  await fs.writeFile(path.join(data, 'c.txt'), 'ccc');
  return { root, data, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

function spySource(options = {}) {
  const real = createNodeSource(options);
  const calls = { opens: 0, readdir: 0, stat: 0 };
  return {
    capabilities: real.capabilities,
    calls,
    stat: async (abs) => { calls.stat += 1; return real.stat(abs); },
    readdir: async (abs) => { calls.readdir += 1; return real.readdir(abs); },
    realpath: real.realpath,
    openStream(abs, opts) {
      calls.opens += 1;
      const inner = real.openStream(abs, opts);
      if (!options.delayMs) return inner;
      return (async function* delayed() {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
        yield* inner;
      })();
    },
  };
}

for (const storeKind of STORES) {
  for (const sourceKind of SOURCES) {
    const prefix = `${storeKind.name} / ${sourceKind.name}`;
    const makeSource = () => spySource({ capabilities: { ...sourceKind.capabilities } });

    test(`${prefix} · 1 写入后命中，hash 原样返回`, async () => {
      const fx = await fixture();
      const { store, reopened } = await storeKind.open(fx.root);
      const service = createIndexService({ source: makeSource(), store });
      const file = path.join(fx.data, 'a.txt');
      const first = await service.hash(file);
      assert.equal(first.source, 'computed');
      assert.equal(first.hash, HASH_OF('hello'));
      await service.close();

      const again = createIndexService({ source: makeSource(), store: await reopened() });
      const second = await again.hash(file);
      assert.equal(second.source, 'cache');
      assert.equal(second.hash, first.hash);
      await again.close();
      await fx.cleanup();
    });

    test(`${prefix} · 2 size/mtime 变则 stale，都不变则 fresh`, () => {
      const cached = { kind: 'file', size: 3, mtimeMs: 100, hash: HASH_OF('ccc') };
      assert.equal(judgeFile(cached, { kind: 'file', size: 3, mtimeMs: 100 }), 'fresh');
      assert.equal(judgeFile(cached, { kind: 'file', size: 4, mtimeMs: 100 }), 'stale');
      assert.equal(judgeFile(cached, { kind: 'file', size: 3, mtimeMs: 101 }), 'stale');
      assert.equal(judgeDirEntries({ kind: 'dir', mtimeMs: 7 }, { kind: 'dir', mtimeMs: 7 }), 'fresh');
      assert.equal(judgeDirEntries({ kind: 'dir', mtimeMs: 7 }, { kind: 'dir', mtimeMs: 8 }), 'stale');
    });

    test(`${prefix} · 3 mtime 为 null 判 unknown，hash 必须重算`, async () => {
      const fx = await fixture();
      const { store } = await storeKind.open(fx.root);
      const file = path.join(fx.data, 'a.txt');
      const warm = createIndexService({ source: makeSource(), store });
      const first = await warm.hash(file);
      await warm.close();

      const blind = spySource({ capabilities: { ...sourceKind.capabilities, fileMtime: false } });
      const service = createIndexService({ source: blind, store });
      const again = await service.hash(file);
      assert.equal(again.source, 'computed', 'unknown 不得返回缓存值');
      assert.equal(again.hash, first.hash);
      assert.equal(blind.calls.opens, 1);
      await service.close();
      await fx.cleanup();
    });

    test(`${prefix} · 4 mtimeMs 为 0 或非法 → 拒写并计 rejected`, async () => {
      const fx = await fixture();
      const { store } = await storeKind.open(fx.root);
      await store.put({ key: 'c:|zero', kind: 'file', size: 1, mtimeMs: 0, hash: HASH_OF('x'), computedAt: 1 });
      await store.put({ key: 'c:|neg', kind: 'file', size: 1, mtimeMs: -5, hash: HASH_OF('x'), computedAt: 1 });
      await store.put({ key: 'c:|nan', kind: 'file', size: 1, mtimeMs: 'soon', hash: HASH_OF('x'), computedAt: 1 });
      assert.equal(store.stats().rejected, 3);
      assert.equal(await store.get('c:|zero'), null);
      await store.close();
      await fx.cleanup();
    });

    test(`${prefix} · 5 putMany 中途失败则整批不生效`, async () => {
      const fx = await fixture();
      const keys = ['p|a', 'p|b', 'p|c', 'p|d', 'p|e', 'p|f', 'p|g', 'p|h'];
      const record = (key) => ({ key, kind: 'file', size: 1, mtimeMs: 10, hash: HASH_OF(key), computedAt: 1 });

      let store;
      if (storeKind.name === 'json') {
        let renames = 0;
        const io = {
          ...fs,
          rename: async (...args) => {
            renames += 1;
            if (renames === 2) throw new Error('boom');
            return fs.rename(...args);
          },
        };
        store = await createJsonStore({ dir: path.join(fx.root, 'store'), io });
      } else {
        let runs = 0;
        const openDatabase = (target) => {
          const db = new DatabaseSync(target);
          return {
            exec: (sql) => db.exec(sql),
            prepare(sql) {
              const stmt = db.prepare(sql);
              return {
                run: (...args) => {
                  runs += 1;
                  if (runs === 2) throw new Error('disk full');
                  return stmt.run(...args);
                },
                get: (...args) => stmt.get(...args),
                all: (...args) => stmt.all(...args),
              };
            },
            close: () => db.close(),
          };
        };
        store = await createSqliteStore({ file: path.join(fx.root, 'store', 'index.db'), openDatabase });
      }

      await assert.rejects(store.putMany(keys.map(record)), (err) => err instanceof IndexError && err.code === 'io');
      for (const key of keys) assert.equal(await store.get(key), null, `${key} 不应残留`);
      await store.close();
      await fx.cleanup();
    });

    test(`${prefix} · 6 同键并发只读一次盘，第二个 coalesced`, async () => {
      const fx = await fixture();
      const { store } = await storeKind.open(fx.root);
      const source = spySource({ capabilities: { ...sourceKind.capabilities }, delayMs: 10 });
      const service = createIndexService({ source, store });
      const file = path.join(fx.data, 'sub', 'b.txt');
      const [a, b] = await Promise.all([service.hash(file), service.hash(file)]);
      assert.equal(source.calls.opens, 1);
      assert.deepEqual([a.source, b.source].sort(), ['coalesced', 'computed']);
      assert.equal(a.hash, b.hash);
      await service.close();
      await fx.cleanup();
    });

    test(`${prefix} · 7 一个订阅者 abort，另一个仍拿到结果`, async () => {
      const fx = await fixture();
      const { store } = await storeKind.open(fx.root);
      const source = spySource({ capabilities: { ...sourceKind.capabilities }, delayMs: 20 });
      const service = createIndexService({ source, store });
      const file = path.join(fx.data, 'a.txt');
      const ac = new AbortController();
      const first = service.hash(file, { signal: ac.signal });
      const second = service.hash(file);
      ac.abort();
      await assert.rejects(first, (err) => err instanceof IndexError && err.code === 'aborted');
      const ok = await second;
      assert.equal(ok.hash, HASH_OF('hello'));
      await service.close();
      await fx.cleanup();
    });

    test(`${prefix} · 8 目录 mtime 不变则不 readdir，变了才重读`, async () => {
      const fx = await fixture();
      const { store } = await storeKind.open(fx.root);
      const source = makeSource();
      const service = createIndexService({ source, store });
      const first = await service.scan(fx.data);
      assert.equal(first.files, 3);
      assert.equal(first.size, 14);
      assert.equal(first.exact, true);
      const afterFirst = source.calls.readdir;

      const second = await service.scan(fx.data);
      if (sourceKind.name === 'no-dirMtime') {
        assert.ok(source.calls.readdir > afterFirst, '无 dirMtime 能力时必须重读目录');
        assert.equal(second.files, 3);
        assert.equal(second.size, 14);
      } else {
        assert.equal(source.calls.readdir, afterFirst, '目录没变就不该 readdir');
        assert.equal(second.files, 3);
        assert.equal(second.size, 14);
        assert.equal(second.exact, false, '复用汇总就是快照');
        assert.ok(second.asOf <= Date.now());
      }

      await fs.writeFile(path.join(fx.data, 'd.txt'), 'dddd');
      const third = await service.scan(fx.data);
      assert.equal(third.files, 4);
      assert.equal(third.size, 18);
      assert.ok(source.calls.readdir > afterFirst, '目录变了必须重读');
      await service.close();
      await fx.cleanup();
    });

    test(`${prefix} · 9 无 dirMtime 能力时结果与全量扫描一致`, async () => {
      const fx = await fixture();
      const { store } = await storeKind.open(fx.root);
      const service = createIndexService({ source: makeSource(), store });
      const blind = createIndexService({
        source: spySource({ capabilities: { ...sourceKind.capabilities, dirMtime: false } }),
        store,
      });
      const a = await blind.scan(fx.data);
      const b = await service.scan(fx.data, { exactSize: true, refresh: true });
      assert.deepEqual([a.files, a.size, a.dirs], [b.files, b.size, b.dirs]);
      await service.close();
      await blind.close();
      await fx.cleanup();
    });

    test(`${prefix} · 10 exactSize 逐层 stat 且 exact 为 true`, async () => {
      const fx = await fixture();
      const { store } = await storeKind.open(fx.root);
      const source = makeSource();
      const service = createIndexService({ source, store });
      await service.scan(fx.data);
      const before = source.calls.stat;
      const exact = await service.scan(fx.data, { exactSize: true });
      assert.equal(exact.exact, true);
      assert.equal(exact.files, 3);
      assert.equal(exact.size, 14);
      assert.ok(source.calls.stat - before >= 5, 'exactSize 必须重新 stat 子项');
      await service.close();
      await fx.cleanup();
    });

    test(`${prefix} · 11 缓存清空后重跑结果一致`, async () => {
      const fx = await fixture();
      const { store, reopened } = await storeKind.open(fx.root);
      const service = createIndexService({ source: makeSource(), store });
      const first = await service.scan(fx.data);
      await service.close();
      await fs.rm(path.join(fx.root, 'store'), { recursive: true, force: true });

      const fresh = createIndexService({ source: makeSource(), store: await reopened() });
      const again = await fresh.scan(fx.data);
      assert.deepEqual(
        [again.files, again.size, again.dirs, again.exact],
        [first.files, first.size, first.dirs, true],
      );
      await fresh.close();
      await fx.cleanup();
    });

    test(`${prefix} · 12 close 之后再调用抛 closed`, async () => {
      const fx = await fixture();
      const { store } = await storeKind.open(fx.root);
      const service = createIndexService({ source: makeSource(), store });
      await service.close();
      await assert.rejects(service.hash(path.join(fx.data, 'a.txt')), (err) => err.code === 'closed');
      await assert.rejects(service.scan(fx.data), (err) => err.code === 'closed');
      await fx.cleanup();
    });

    test(`${prefix} · 13 两个实例同写一键不产生损坏记录`, async () => {
      const fx = await fixture();
      const one = await storeKind.open(fx.root);
      const two = await storeKind.open(fx.root);
      const key = 'c:|same';
      const hashes = [HASH_OF('one'), HASH_OF('two')];
      await Promise.all([
        one.store.put({ key, kind: 'file', size: 1, mtimeMs: 10, hash: hashes[0], computedAt: 1 }),
        two.store.put({ key, kind: 'file', size: 1, mtimeMs: 10, hash: hashes[1], computedAt: 1 }),
      ]);
      const check = await storeKind.open(fx.root);
      const record = await check.store.get(key);
      assert.ok(record, '记录必须可读');
      assert.ok(hashes.includes(record.hash), 'hash 必须是某次写入的完整值');
      assert.equal(Number(record.mtimeMs), 10);
      await one.store.close();
      await two.store.close();
      await check.store.close();
      await fx.cleanup();
    });

    test(`${prefix} · 14 byHash 能反查全部路径`, async () => {
      const fx = await fixture();
      const { store } = await storeKind.open(fx.root);
      const service = createIndexService({ source: makeSource(), store });
      const a = path.join(fx.data, 'a.txt');
      const c = path.join(fx.data, 'c.txt');
      await fs.writeFile(a, 'same-content');
      await fs.writeFile(c, 'same-content');
      const hash = await digestOf(a);
      await service.hash(a);
      await service.hash(c);
      const keys = await store.byHash(hash);
      assert.equal(keys.length, 2);
      assert.ok(keys.some((key) => key.includes('a.txt')));
      assert.ok(keys.some((key) => key.includes('c.txt')));
      await service.close();
      await fx.cleanup();
    });
  }
}

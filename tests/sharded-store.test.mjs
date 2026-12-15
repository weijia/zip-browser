import test from 'node:test';
import assert from 'node:assert/strict';
import { createShardStore } from '../web/sharded-store.js';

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
          return [...files.keys()]
            .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
            .map((p) => p.slice(prefix.length));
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
  const store = createShardStore({ connected, now: () => 1000 });
  await store.readdir('copies/a');
  await store.readdir('copies/a');
  assert.equal(calls.readdir, 1);
  assert.equal(store.stats.listHits, 1);
});

test('过了有效期要重列，旧片内容仍然命中缓存', async () => {
  const { connected, files, calls } = fakeConnected();
  let clock = 1000;
  files.set('copies/a/2026/x.json', '{"a":1}');
  const store = createShardStore({ connected, now: () => clock });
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
  const store = createShardStore({ connected, now: () => 1000 });
  await store.readdir('copies/a');
  await store.writeNew('copies/a', 'copies/a/new.json', '{}');
  const names = await store.readdir('copies/a');
  assert.deepEqual(names, ['new.json']);
  assert.equal(calls.readdir, 2);
});

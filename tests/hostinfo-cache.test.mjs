import test from 'node:test';
import assert from 'node:assert/strict';
import { createHostInfoCache, HOSTINFO_TTL_MS } from '../web/hostinfo-cache.js';

function fake(handler) {
  let calls = 0;
  return {
    get calls() { return calls; },
    load: async () => { calls += 1; return handler(calls); },
  };
}

test('成功结果在 TTL 内复用，不重复请求', async () => {
  let clock = 1000;
  const source = fake(() => ({ volumes: { C: 'BEDE-7CA6' } }));
  const cache = createHostInfoCache({ load: source.load, ttl: 60_000, now: () => clock });
  const first = await cache.get();
  clock += 30_000;
  const second = await cache.get();
  assert.equal(source.calls, 1);
  assert.equal(second, first, '命中缓存返回同一个对象');
  clock += 40_000;
  await cache.get();
  assert.equal(source.calls, 2, '过期后重新请求');
});

test('force 绕过缓存，用于发布前与解析失败重试', async () => {
  let clock = 1000;
  const source = fake((n) => ({ volumes: { C: `id-${n}` } }));
  const cache = createHostInfoCache({ load: source.load, now: () => clock });
  assert.equal((await cache.get()).volumes.C, 'id-1');
  assert.equal((await cache.get({ force: true })).volumes.C, 'id-2');
  assert.equal(source.calls, 2);
});

test('请求失败不覆盖上次成功值，而是回退并标 stale', async () => {
  let clock = 1000;
  let fail = false;
  const cache = createHostInfoCache({
    load: async () => {
      if (fail) throw new Error('HTTP 500');
      return { volumes: { C: 'BEDE-7CA6' } };
    },
    now: () => clock,
  });
  await cache.get();
  fail = true;
  clock += HOSTINFO_TTL_MS + 1;
  const stale = await cache.get();
  assert.equal(stale.volumes.C, 'BEDE-7CA6', '盘符映射照旧可用');
  assert.equal(stale.stale, true);
  assert.match(stale.staleReason, /HTTP 500/);
  assert.equal(cache.state().hasValue, true);
});

test('没有历史成功值时失败照常抛出，不被当成「没有卷」', async () => {
  const cache = createHostInfoCache({ load: async () => { throw new Error('403 Forbidden'); } });
  await assert.rejects(() => cache.get(), /403 Forbidden/);
  assert.equal(cache.state().hasValue, false);
});

test('allowStale=false 时失败照常抛出，界面如实报错', async () => {
  let fail = false;
  const cache = createHostInfoCache({
    load: async () => {
      if (fail) throw new Error('读取本机信息失败：HTTP 500');
      return { volumes: { C: 'x' } };
    },
  });
  await cache.get();
  fail = true;
  await assert.rejects(() => cache.get({ force: true, allowStale: false }), /HTTP 500/);
});

test('并发调用共用同一个在飞请求，不重复起请求', async () => {
  let release;
  let calls = 0;
  const cache = createHostInfoCache({
    load: async () => {
      calls += 1;
      await new Promise((resolve) => { release = resolve; });
      return { volumes: { C: 'x' } };
    },
  });
  const a = cache.get();
  const b = cache.get();
  const c = cache.get({ force: true });
  release();
  const [ra, rb, rc] = await Promise.all([a, b, c]);
  assert.equal(calls, 1);
  assert.equal(ra, rb);
  assert.equal(ra, rc);
});

test('reset 之后下一次必然重新请求', async () => {
  const source = fake(() => ({ volumes: {} }));
  const cache = createHostInfoCache({ load: source.load });
  await cache.get();
  cache.reset();
  assert.equal(cache.state().hasValue, false);
  await cache.get();
  assert.equal(source.calls, 2);
});
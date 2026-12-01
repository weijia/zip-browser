import test from 'node:test';
import assert from 'node:assert/strict';

// 用最小 DOM 桩模拟浏览器启动：旧独立组里有库，共享同步组是空的。
// 验证启动后库被写进共享组、旧键被清掉，而明文缺省密码仍留在旧组。
function fakeRepo(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    getConfig(key) {
      if (!store.has(key)) throw new Error(`Config not loaded: ${key}`);
      return store.get(key);
    },
    setConfig(key, value) { store.set(key, value); },
    removeConfig(key) { store.delete(key); },
  };
}

test('initVault：旧独立组的库迁入共享同步组，缺省密码不上云', async () => {
  const local = new Map();
  globalThis.localStorage = {
    getItem: (key) => (local.has(key) ? local.get(key) : null),
    setItem: (key, value) => local.set(key, String(value)),
    removeItem: (key) => local.delete(key),
  };
  globalThis.window = {
    __LOCAL_TOKEN__: 'test',
    addEventListener() {},
    ZenFSConfig: { createConfigRepo: async () => legacy },
  };
  globalThis.document = { addEventListener() {}, getElementById: () => null };

  const shared = fakeRepo();
  const legacy = fakeRepo({ '/vault': 'OLD-KDBX-BASE64', '/defaultPassword': 'plain-pw' });
  const { publishConfigRepo } = await import('../web/config-repo.js');
  publishConfigRepo(shared);

  const vault = await import('../web/vault.js');
  await vault.initVault(() => {});
  // reconcileSharedRepo 是 onConfigRepo 的异步回调，等一个事件循环让迁移完成
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(shared.store.get('/vault'), 'OLD-KDBX-BASE64');
  assert.equal(legacy.store.has('/vault'), false, '旧组的库键应被清掉');
  assert.equal(legacy.store.get('/defaultPassword'), 'plain-pw', '明文缺省密码不能动');
  assert.equal(shared.store.has('/defaultPassword'), false, '明文缺省密码不能上云');
  assert.equal(local.get('zip-browser:vault:v1'), 'OLD-KDBX-BASE64');
  assert.equal(local.get('zip-browser:defaultpw:v1'), 'plain-pw');

  publishConfigRepo(null);
  delete globalThis.window;
  delete globalThis.document;
  delete globalThis.localStorage;
});

// 回归：连上远端那一刻同步引擎会立刻跑一轮镜像/导出，主线程被它的 JSON 处理按住几秒。
// 视图要在这之后再重读事实，否则 ufs 那 116 份 bundle 会从 0.2 s 变成 10.8 s（实测）。
// 这里只测出口本身：空闲时立刻返回，不空闲时等到空闲或超时。
import assert from 'node:assert/strict';
import test from 'node:test';

async function loadModule() {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    customElements: globalThis.customElements,
    localStorage: globalThis.localStorage,
  };
  const store = new Map();
  globalThis.window = {
    __LOCAL_TOKEN__: 'test-token',
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
    setTimeout,
    clearTimeout,
  };
  globalThis.document = {
    getElementById: () => null,
    querySelector: () => null,
    addEventListener() {},
  };
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  };
  try {
    return await import('../web/manifest-sync.js');
  } finally {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete globalThis[key];
      else globalThis[key] = saved[key];
    }
  }
}

test('同步引擎空闲时 whenSyncIdle 立刻返回', async () => {
  const mod = await loadModule();
  assert.equal(typeof mod.whenSyncIdle, 'function');
  assert.equal(mod.isSyncBusy(), false);
  const started = Date.now();
  const result = await mod.whenSyncIdle({ timeoutMs: 5000, stepMs: 50 });
  assert.equal(result.idle, true);
  assert.ok(Date.now() - started < 500, '空闲时不应该等');
});

test('没有长任务的环境里 whenMainThreadCalm 立刻返回', async () => {
  const mod = await loadModule();
  assert.equal(typeof mod.whenMainThreadCalm, 'function');
  const started = Date.now();
  const result = await mod.whenMainThreadCalm({ calmMs: 1200, timeoutMs: 5000, stepMs: 50 });
  assert.equal(result.calm, true);
  assert.ok(Date.now() - started < 500, '没有长任务时不应该等');
});

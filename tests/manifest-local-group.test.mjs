// 回归：configurator 还没连上时，manifest-sync 必须自己用 connect(appId) 的纯本地组
// 提供可读 fs，而不是把「远端未连接」当成「本地 IndexedDB 没有数据」。
import assert from 'node:assert/strict';
import test from 'node:test';

test('没有 configurator 连接时，用纯本地数据组兜底读 fs', async () => {
  const listeners = new Map();
  const makeEl = () => ({
    dataset: {},
    textContent: '',
    title: '',
    classList: { add() {}, remove() {} },
    addEventListener() {},
    appendChild() {},
    setAttribute() {},
  });
  const elements = new Map();
  const elFor = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl());
    return elements.get(id);
  };
  const configurator = {
    ...makeEl(),
    getConnection: () => null,
  };
  const fakePromises = {
    readFile: async () => '[]',
    writeFile: async () => {},
    mkdir: async () => {},
  };
  let connectCalls = 0;
  let connectedAppId = '';
  let connectOptions = null;
  const group = {
    id: 'default',
    fs: { promises: fakePromises },
  };
  const repo = {
    listAppDataGroups: async () => [{ id: 'default' }],
    getAppDataGroup: async (id) => (id === 'default' ? group : null),
    dispose: async () => {},
  };
  const appRepo = {
    appId: 'dir-struct-gen',
    getDefaultDataGroup: async () => group,
    listDataGroups: async () => [{ id: 'default' }],
  };

  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    customElements: globalThis.customElements,
    localStorage: globalThis.localStorage,
    ZenFSConfigUI: globalThis.ZenFSConfigUI,
  };
  globalThis.window = {
    __LOCAL_TOKEN__: 'test-token',
    addEventListener(type, cb) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(cb);
    },
    removeEventListener(type, cb) {
      listeners.get(type)?.delete(cb);
    },
    dispatchEvent(event) {
      for (const cb of listeners.get(event.type) || []) cb(event);
      return true;
    },
  };
  globalThis.document = {
    getElementById: elFor,
    createElement: () => configurator,
  };
  globalThis.customElements = { get: () => ({}) };
  globalThis.localStorage = {
    getItem: () => null,
    setItem: () => {},
  };
  globalThis.ZenFSConfigUI = {
    connectV2: async (appId, options) => {
      connectCalls += 1;
      connectedAppId = appId;
      connectOptions = options ?? null;
      return appRepo;
    },
    getUiConnection: (repoArg) => ({ appId: repoArg.appId, repo, dataGroup: group }),
  };

  let sync;
  try {
    sync = await import('../web/manifest-sync.js?local-group-fallback=1');
    const result = sync.initManifestSync({});
    assert.equal(result.ok, true);

    const fp = await sync.waitForDataGroupFs(200);
    assert.ok(fp, '本地 fallback 必须给出 fs，而不是 null');
    assert.equal(fp, fakePromises);
    assert.equal(sync.getConnectedFs()?.fp, fakePromises);
    assert.equal(connectCalls, 1, '只应调用一次 connectV2');
    assert.equal(connectedAppId, 'dir-struct-gen');
    // 连接路径只取句柄，两件整树巡检都不能挂在首屏上：
    // 版本侧车迁移由空闲驱动分片跑；`.keep` / `.mtime` 残留巡检在
    // dir-struct 库上每次启动都白走全树（实测 2,650 文件、命中 0 条），同样关掉。
    assert.equal(connectOptions?.migrateVersionSidecars, false);
    assert.equal(connectOptions?.scanLocalPlaceholders, false);
    // 配置组本地库改走 path-keyed：没有 inode 表、没有共享目录清单，
    // 每个操作一个事务（跨标签页靠 IndexedDB 串行化），也就不用整库预热。
    assert.equal(connectOptions?.localLayout, 'path');
  } finally {
    globalThis.window = saved.window;
    globalThis.document = saved.document;
    globalThis.customElements = saved.customElements;
    globalThis.localStorage = saved.localStorage;
    globalThis.ZenFSConfigUI = saved.ZenFSConfigUI;
  }
});

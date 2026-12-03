import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dc = await import('../server/drive-cache.js');
const be = await import('../web/drive-backends.js');

async function tempRoot() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'zb-drive-cache-'));
}

test('后端名列表写死且数量稳定', () => {
  assert.equal(be.OPENLIST_BACKENDS.length, 89);
  assert.equal(be.isKnownBackend('AliyundriveOpen'), true);
  assert.equal(be.isKnownBackend('BaiduNetdisk'), true);
  assert.equal(be.isKnownBackend('../../etc'), false);
  assert.equal(be.isKnownBackend(''), false);
});

test('resolveCodesRoot：非 Windows 走 homedir/codes', async () => {
  const lin = await dc.resolveCodesRoot({ platform: 'linux', homedir: '/home/u' });
  assert.equal(path.posix.normalize(lin.split(path.sep).join('/')), '/home/u/codes');
});

test('sanitizeInfo：校验后端白名单，选填项缺省为 null，超长截断', () => {
  const info = dc.sanitizeInfo({
    backend: 'BaiduNetdisk', label: '  备份盘  ', total: '2TB', free: '', upQuota: null,
    downQuota: 'X'.repeat(500), upRemaining: '  300GB  ', downRemaining: null,
    quotaResetDay: '5',
  });
  assert.equal(info.backend, 'BaiduNetdisk');
  assert.equal(info.label, '备份盘');
  assert.equal(info.total, '2TB');
  assert.equal(info.free, null);
  assert.equal(info.upQuota, null);
  assert.equal(info.upRemaining, '300GB');
  assert.equal(info.downRemaining, null);
  assert.equal(info.quotaResetDay, 5);
  assert.equal(dc.sanitizeInfo({ backend: 'BaiduNetdisk', quotaResetDay: 32 }).quotaResetDay, null);
  assert.equal(dc.sanitizeInfo({ backend: 'BaiduNetdisk' }).quotaResetDay, null);
  assert.equal(info.downQuota.length, dc.MAX_FIELD_LENGTH);
  assert.throws(() => dc.sanitizeInfo({ backend: 'evil/../x' }));
  assert.throws(() => dc.sanitizeInfo({ backend: 'bad@name' }));
});

test('清单卷：volumeId 作 backend 落盘，清单字段可回读且序号独立', async () => {
  const root = await tempRoot();
  try {
    const a = await dc.saveEntry(root, {
      backend: 'A401-6B8F', volumeId: 'A401-6B8F', drive: 'C:',
      sourceHost: 'LAPTOP-1', fileCount: '12345', totalSize: '987654321',
      label: '系统盘', total: '500GB',
    });
    const b = await dc.saveEntry(root, {
      backend: 'A401-6B8F', volumeId: 'A401-6B8F', drive: 'D:', sourceHost: 'PC-2',
    });
    assert.equal(a.dir, 'A401-6B8F-1');
    assert.equal(b.dir, 'A401-6B8F-2');
    const doc = JSON.parse(await fs.readFile(path.join(root, a.dir, 'info.json'), 'utf8'));
    assert.equal(doc.volumeId, 'A401-6B8F');
    assert.equal(doc.drive, 'C:');
    assert.equal(doc.sourceHost, 'LAPTOP-1');
    assert.equal(doc.fileCount, '12345');
    assert.equal(doc.totalSize, '987654321');
    const listed = await dc.listEntries(root);
    assert.equal(listed.length, 2);
    assert.equal(listed[0].sourceHost, 'LAPTOP-1');
    assert.equal(listed[0].drive, 'C:');
    assert.equal((await fs.stat(path.join(root, a.dir, 'data'))).isDirectory(), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('saveEntry：序号每后端独立从 1 递增，info.json 落盘', async () => {
  const root = await tempRoot();
  try {
    const a = await dc.saveEntry(root, { backend: 'BaiduNetdisk', total: '2TB' });
    const b = await dc.saveEntry(root, { backend: 'BaiduNetdisk', label: '备份' });
    const c = await dc.saveEntry(root, { backend: 'AliyundriveOpen', free: '1TB' });
    assert.equal(a.dir, 'BaiduNetdisk-1');
    assert.equal(b.dir, 'BaiduNetdisk-2');
    assert.equal(c.dir, 'AliyundriveOpen-1');
    const doc = JSON.parse(await fs.readFile(path.join(root, a.dir, 'info.json'), 'utf8'));
    assert.equal(doc.backend, 'BaiduNetdisk');
    assert.equal(doc.total, '2TB');
    assert.equal(doc.free, null);
    assert.equal(doc.v, 1);
    // 真正的缓存内容放在 data/ 子目录，info.json 留在父目录。
    assert.equal((await fs.stat(path.join(root, a.dir, 'data'))).isDirectory(), true);
    const dataDir = await dc.ensureDataDir(root, a.dir);
    assert.equal(dataDir, path.join(root, a.dir, 'data'));
    assert.equal((await fs.readdir(dataDir)).includes('info.json'), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('listEntries：列出全部登记并按后端/序号排序', async () => {
  const root = await tempRoot();
  try {
    await dc.saveEntry(root, { backend: 'Onedrive' });
    await dc.saveEntry(root, { backend: 'BaiduNetdisk' });
    await dc.saveEntry(root, { backend: 'BaiduNetdisk' });
    const list = await dc.listEntries(root);
    assert.equal(list.length, 3);
    assert.deepEqual(list.map((e) => e.dir), [
      'BaiduNetdisk-1', 'BaiduNetdisk-2', 'Onedrive-1',
    ]);
    assert.equal(list.every((e) => e.hasInfo), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('parseDirName / deleteEntry：拒绝路径穿越与非法目录名', async () => {
  const root = await tempRoot();
  try {
    await dc.saveEntry(root, { backend: 'WebDav' });
    assert.equal(dc.parseDirName('WebDav-1').backend, 'WebDav');
    assert.equal(dc.parseDirName('../WebDav-1'), null);
    assert.equal(dc.parseDirName('WebDav-1/../x'), null);
    assert.equal(dc.parseDirName('WebDav-1\\evil'), null);
    assert.equal(dc.parseDirName('no-seq'), null);
    assert.equal(dc.parseDirName('bad@name-1'), null);
    // 清单卷的 volumeId（含连字符、字母数字）现在也是合法 backend。
    assert.equal(dc.parseDirName('A401-6B8F-1').backend, 'A401-6B8F');
    assert.equal(dc.isValidBackend('550e8400-e29b-41d4-a716-446655440000'), true);
    await assert.rejects(() => dc.deleteEntry(root, '../WebDav-1'));
    const removed = await dc.deleteEntry(root, 'WebDav-1');
    assert.equal(removed.removed, true);
    assert.equal((await dc.listEntries(root)).length, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('删除中间序号后，新登记取最大序号+1（不复用空号）', async () => {
  const root = await tempRoot();
  try {
    await dc.saveEntry(root, { backend: 'S3' });
    await dc.saveEntry(root, { backend: 'S3' });
    await dc.saveEntry(root, { backend: 'S3' });
    await dc.deleteEntry(root, 'S3-2');
    const next = await dc.nextSeq(root, 'S3');
    assert.equal(next, 4);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('updateEntry：原地改写 info.json，目录名/序号不变且后端类型锁定', async () => {
  const root = await tempRoot();
  try {
    const saved = await dc.saveEntry(root, { backend: 'WebDav', label: '旧名称', total: '1TB' });
    const updated = await dc.updateEntry(root, saved.dir, {
      dir: saved.dir,
      backend: 'S3', // 提交不同后端也必须沿用目录名里的 WebDav
      label: '新名称', total: '2TB', free: '500GB', upRemaining: '100GB',
    });
    assert.equal(updated.dir, 'WebDav-1');
    assert.equal(updated.seq, 1);
    assert.equal(updated.backend, 'WebDav');
    assert.equal(updated.label, '新名称');
    assert.equal(updated.free, '500GB');
    assert.equal(updated.upRemaining, '100GB');
    const doc = JSON.parse(await fs.readFile(path.join(root, saved.dir, 'info.json'), 'utf8'));
    assert.equal(doc.backend, 'WebDav');
    assert.equal(doc.label, '新名称');
    assert.equal(doc.total, '2TB');
    const list = await dc.listEntries(root);
    assert.equal(list.length, 1, 'edit must not create a second entry');
    assert.equal(list[0].label, '新名称');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('updateEntry：拒绝非法目录名与不存在的登记', async () => {
  const root = await tempRoot();
  try {
    await assert.rejects(() => dc.updateEntry(root, '../WebDav-1', { label: 'x' }));
    await assert.rejects(() => dc.updateEntry(root, 'WebDav-1/../x', { label: 'x' }));
    await assert.rejects(
      () => dc.updateEntry(root, 'WebDav-9', { label: 'x' }),
      (err) => err.status === 404,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('drive-registry-store：本地镜像不覆盖数据组清单，只逐条 upsert', async () => {
  const storeMod = await import('../web/drive-cache-store.js');
  const files = new Map();
  files.set('/drive-cache.json', JSON.stringify({
    v: 1,
    updatedAt: 111,
    entries: [
      { dir: 'WebDav-1', seq: 1, backend: 'WebDav', label: '旧名' },
      { dir: 'S3-2', seq: 2, backend: 'S3', label: '冷备' },
      { dir: 'S3-3', seq: 3, backend: 'S3', label: '归档' },
    ],
  }));
  const fsApi = {
    readFile: async (p) => {
      if (!files.has(p)) { const err = new Error('ENOENT'); err.code = 'ENOENT'; throw err; }
      return files.get(p);
    },
    writeFile: async (p, text) => { files.set(p, text); },
  };
  const map = new Map([
    // 本机镜像里只有一条（旧名 STORAGE_KEY，验证兼容读）
    [storeMod.LEGACY_STORAGE_KEY, JSON.stringify({ v: 1, updatedAt: 222, entries: [{ dir: 'S3-3', seq: 3, backend: 'S3', label: '本机镜像' }] })],
  ]);
  const storage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, v),
    removeItem: (k) => map.delete(k),
  };
  let flushed = 0;
  const store = storeMod.createDriveRegistryStore({
    storage, readFs: () => fsApi, flush: async () => { flushed += 1; }, onChange: () => {},
  });
  const init = await store.init();
  assert.equal(init.backend, 'data-group');
  assert.equal(init.remote.path, storeMod.LEGACY_REGISTRY_PATH, '旧文件名可读');
  assert.equal(store.snapshot().entries.length, 3, '远端清单不被本机空/旧镜像覆盖');
  assert.equal(files.has(storeMod.REGISTRY_PATH), false, 'init 不写远端');

  const up = await store.upsert([{ dir: 'S3-4', seq: 4, backend: 'S3', label: '新登记' }]);
  assert.equal(up.ok, true);
  assert.equal(flushed, 1);
  const written = JSON.parse(files.get(storeMod.REGISTRY_PATH));
  assert.deepEqual(written.entries.map((e) => e.dir), ['S3-2', 'S3-3', 'S3-4', 'WebDav-1']);
  assert.equal(files.has(storeMod.LEGACY_REGISTRY_PATH), true, '旧文件保留不删');

  const del = await store.remove('S3-2');
  assert.equal(del.ok, true);
  assert.deepEqual(JSON.parse(files.get(storeMod.REGISTRY_PATH)).entries.map((e) => e.dir), ['S3-3', 'S3-4', 'WebDav-1']);
  assert.equal(map.has(storeMod.STORAGE_KEY), false, '生产路径不写 localStorage 镜像');
});

test('drive-registry-store：同步组未连接时明确失败，不谎报已同步', async () => {
  const storeMod = await import('../web/drive-cache-store.js');
  const map = new Map();
  const storage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, v),
    removeItem: (k) => map.delete(k),
  };
  const store = storeMod.createDriveRegistryStore({ storage, readFs: () => null, flush: async () => {} });
  await store.init();
  assert.equal(store.backend, 'local');
  const result = await store.upsert([{ dir: 'S3-1', seq: 1, backend: 'S3' }]);
  assert.equal(result.ok, false);
  assert.match(result.error, /同步组未连接/);
  assert.equal(result.data.entries.length, 1, '仍保留在本机镜像');
});

test('mergeEntries：按 dir 合并，overlay 覆盖同名，base 多出的保留', async () => {
  const storeMod = await import('../web/drive-cache-store.js');
  const merged = storeMod.mergeEntries(
    [{ dir: 'S3-1', seq: 1, backend: 'S3', label: '远端名' }, { dir: 'S3-2', seq: 2, backend: 'S3', hasInfo: false }],
    [{ dir: 'S3-1', seq: 1, backend: 'S3', label: '本机名' }, { dir: 'WebDav-1', seq: 1, backend: 'WebDav' }],
  );
  assert.equal(merged.length, 3);
  assert.equal(merged.find((e) => e.dir === 'S3-1').label, '本机名');
  assert.equal(merged.find((e) => e.dir === 'S3-2').hasInfo, false);
});

test('makeCopyPayload：照搬字段并给副本改名', async () => {
  const storeMod = await import('../web/drive-cache-store.js');
  const payload = storeMod.makeCopyPayload({
    dir: 'WebDav-1', seq: 1, backend: 'WebDav', label: '我的网盘',
    total: '2TB', free: '800GB', upQuota: '1TB', downQuota: '2TB',
    upRemaining: '300GB', downRemaining: '1TB',
    updatedAt: 123, hasInfo: true,
  });
  assert.deepEqual(payload, {
    backend: 'WebDav', label: '我的网盘 副本',
    total: '2TB', free: '800GB', upQuota: '1TB', downQuota: '2TB',
    upRemaining: '300GB', downRemaining: '1TB', quotaResetDay: null,
    url: null, username: null, remotePath: null, keepassId: null, extra: {},
  });
  const blank = storeMod.makeCopyPayload({ backend: 'S3', label: '', total: null });
  assert.equal(blank.label, 'S3 副本');
  assert.equal(blank.free, null);
  assert.equal(blank.upRemaining, null);
});

test('importEntries：按 dir 原样落地，不重算序号，已存在跳过，沿用清单时间戳', async () => {
  const root = await tempRoot();
  try {
    const entries = [
      { dir: 'Local-7', seq: 7, backend: 'Local', label: '/disk/0', total: null, updatedAt: 111 },
      { dir: 'SMB-2', seq: 2, backend: 'SMB', label: '/share', updatedAt: 222 },
    ];
    const r1 = await dc.importEntries(root, entries);
    assert.equal(r1.imported, 2);
    assert.equal(r1.skipped, 0);
    assert.equal(r1.invalid, 0);
    const doc = JSON.parse(await fs.readFile(path.join(root, 'Local-7', 'info.json'), 'utf8'));
    assert.equal(doc.backend, 'Local');
    assert.equal(doc.label, '/disk/0');
    assert.equal(doc.free, null);
    assert.equal(doc.updatedAt, 111);
    assert.equal((await fs.stat(path.join(root, 'Local-7', 'data'))).isDirectory(), true);
    // 再导一次：全部跳过，不覆盖、不新增目录。
    const r2 = await dc.importEntries(root, entries);
    assert.equal(r2.imported, 0);
    assert.equal(r2.skipped, 2);
    const dirs = (await fs.readdir(root, { withFileTypes: true }))
      .filter((d) => d.isDirectory()).map((d) => d.name);
    assert.deepEqual(dirs.sort(), ['Local-7', 'SMB-2']);
    // 本机已有登记被改过：跳过时不覆盖用户的编辑。
    const edited = { ...doc, label: '我改过的名称' };
    await fs.writeFile(path.join(root, 'Local-7', 'info.json'), JSON.stringify(edited), 'utf8');
    await dc.importEntries(root, entries);
    const after = JSON.parse(await fs.readFile(path.join(root, 'Local-7', 'info.json'), 'utf8'));
    assert.equal(after.label, '我改过的名称');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('importEntries：拒绝非法目录名/后端不一致', async () => {
  const root = await tempRoot();
  try {
    const r = await dc.importEntries(root, [
      { dir: '../Local-1', seq: 1, backend: 'Local' },
      { dir: 'Local-2', seq: 2, backend: 'SMB' },
      { dir: 'bad name!-1', seq: 1, backend: 'bad name!' },
    ]);
    assert.equal(r.imported, 0);
    assert.equal(r.invalid, 3);
    const dirs = (await fs.readdir(root)).filter((n) => n !== 'node_modules');
    assert.equal(dirs.length, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('config-repo：一次 connect 的 repo 延迟注入后被标注/选择集 store 共享', async () => {
  const repoBus = await import('../web/config-repo.js');
  const annMod = await import('../web/annotations-store.js');
  const selMod = await import('../web/manifest-selection.js');

  function memStore() {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, v),
      removeItem: (k) => map.delete(k),
    };
  }

  // 两个 store 都在 connect 之前 init：此时公告板为空，应落到本地镜像。
  const annStore = annMod.createAnnotationStore({ storage: memStore(), repoFactory: undefined });
  const selStore = selMod.createSelectionStore({ storage: memStore(), repoFactory: undefined });
  await annStore.init();
  await selStore.init();
  assert.equal(annStore.backend, 'local');
  assert.equal(selStore.backend, 'local');

  const future = Date.now() + 60000;
  const repoData = {
    '/annotations': { v: 1, updatedAt: future, tags: { 'C:\\Docs': ['资料'] }, paths: {}, bookmarks: [] },
  };
  const fakeRepo = {
    getConfig: (key) => repoData[key] ?? null,
    setConfig: () => {},
    flush: async () => {},
  };
  repoBus.publishConfigRepo(fakeRepo);

  assert.equal(annStore.backend, 'zenfs');
  assert.equal(selStore.backend, 'zenfs');
  assert.deepEqual(annMod.listTags(annStore.snapshot(), 'C:\\Docs'), ['资料']);

  // 断开连接：退回本地镜像，但已读入的内存数据不被清空。
  repoBus.publishConfigRepo(null);
  assert.equal(annStore.backend, 'local');
  assert.equal(selStore.backend, 'local');
});



test('显示开关：默认显示，可只提交 visible，编辑其他字段不改变隐藏状态', async () => {
  const root = await tempRoot();
  try {
    const saved = await dc.saveEntry(root, { backend: 'BaiduNetdisk', label: '甲', total: '1TB' });
    assert.equal(saved.visible, true);

    const hidden = await dc.updateEntry(root, saved.dir, { visible: false });
    assert.equal(hidden.visible, false);
    assert.equal(hidden.label, '甲', '只提交 visible 时其他字段应保留');
    assert.equal(hidden.total, '1TB');

    // 回归：编辑表单不带 visible 字段，应保持此前的隐藏状态，不被重置为显示。
    const edited = await dc.updateEntry(root, saved.dir, { label: '乙' });
    assert.equal(edited.visible, false);
    assert.equal(edited.label, '乙');

    const listed = await dc.listEntries(root);
    assert.equal(listed[0].visible, false);

    await dc.updateEntry(root, saved.dir, { visible: true });
    const relisted = await dc.listEntries(root);
    assert.equal(relisted[0].visible, true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('显示开关：清单条目 cleanEntry 缺省为 true，合并时按 dir 覆盖', async () => {
  const mod = await import('../web/drive-cache-store.js');
  const merged = mod.mergeEntries(
    [{ dir: 'A-1', backend: 'A', seq: 1, visible: true }, { dir: 'B-1', backend: 'B', seq: 1 }],
    [{ dir: 'A-1', backend: 'A', seq: 1, visible: false }],
  );
  const byDir = Object.fromEntries(merged.map((entry) => [entry.dir, entry]));
  assert.equal(byDir['A-1'].visible, false, 'overlay 的隐藏状态生效');
  assert.equal(byDir['B-1'].visible, true, '缺省按显示处理');
});

// ===== 额外信息（连接参数 + 通用键值 + KeePass 引用） =====

test('sanitizeExtra：清洗键值、限长限项、挡危险键', () => {
  const dangerous = { evil: 'v' };
  Object.defineProperty(dangerous, '__proto__', { value: 'evil', enumerable: true });
  const extra = dc.sanitizeExtra({
    uploadDir: '  /backup/zip  ',
    note: 'X'.repeat(500),
    '  spaced key  ': 'v',
    ...dangerous,
    constructor: 'evil',
    prototype: 'evil',
    empty: '',
    nul: null,
    num: 123,
  });
  assert.equal(extra.uploadDir, '/backup/zip');
  assert.equal(extra.note.length, dc.MAX_FIELD_LENGTH);
  assert.equal(extra['spaced key'], 'v');
  assert.equal(Object.prototype.hasOwnProperty.call(extra, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(extra, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(extra, 'prototype'), false);
  assert.equal('empty' in extra, false);
  assert.equal('nul' in extra, false);
  assert.equal(extra.num, '123');
  assert.deepEqual(dc.sanitizeExtra(null), {});
  assert.deepEqual(dc.sanitizeExtra(['x']), {});
});

test('sanitizeInfo：额外字段落进清洗结果，密码字段只有 KeePass 引用', () => {
  const info = dc.sanitizeInfo({
    backend: 'WebDav',
    url: ' https://dav.example.com/dav ',
    username: ' alice ',
    remotePath: '/backup',
    keepassId: 'entry-uuid-123',
    extra: { region: 'cn' },
  });
  assert.equal(info.url, 'https://dav.example.com/dav');
  assert.equal(info.username, 'alice');
  assert.equal(info.remotePath, '/backup');
  assert.equal(info.keepassId, 'entry-uuid-123');
  assert.deepEqual(info.extra, { region: 'cn' });
  assert.equal('password' in info, false, '明文密码字段永不进入清洗结果');
});

test('saveEntry / updateEntry / listEntries：额外字段随 info.json 落盘并可回读', async () => {
  const root = await tempRoot();
  try {
    const saved = await dc.saveEntry(root, {
      backend: 'WebDav',
      url: 'https://dav.example.com',
      username: 'alice',
      remotePath: '/backup',
      keepassId: 'entry-uuid-123',
      extra: { timeout: '30s' },
    });
    const doc = JSON.parse(await fs.readFile(path.join(root, saved.dir, 'info.json'), 'utf8'));
    assert.equal(doc.url, 'https://dav.example.com');
    assert.equal(doc.username, 'alice');
    assert.equal(doc.remotePath, '/backup');
    assert.equal(doc.keepassId, 'entry-uuid-123');
    assert.deepEqual(doc.extra, { timeout: '30s' });

    // 部分更新：只改远端路径，其余额外字段保留。
    const edited = await dc.updateEntry(root, saved.dir, { remotePath: '/new-backup' });
    assert.equal(edited.url, 'https://dav.example.com');
    assert.equal(edited.username, 'alice');
    assert.equal(edited.remotePath, '/new-backup');
    assert.equal(edited.keepassId, 'entry-uuid-123');
    assert.deepEqual(edited.extra, { timeout: '30s' });

    const listed = await dc.listEntries(root);
    assert.equal(listed[0].url, 'https://dav.example.com');
    assert.equal(listed[0].keepassId, 'entry-uuid-123');
    assert.deepEqual(listed[0].extra, { timeout: '30s' });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('前端 store cleanEntry / makeCopyPayload 保留额外字段', async () => {
  const mod = await import('../web/drive-cache-store.js');
  const raw = {
    dir: 'WebDav-1', backend: 'WebDav', seq: 1,
    url: 'https://dav.example.com', username: 'alice', remotePath: '/backup',
    keepassId: 'entry-uuid-123', extra: { region: 'cn', bad: 42 },
  };
  const clean = mod.sanitizeData({ v: 1, updatedAt: 1, entries: [raw] }).entries[0];
  assert.equal(clean.url, 'https://dav.example.com');
  assert.equal(clean.username, 'alice');
  assert.equal(clean.remotePath, '/backup');
  assert.equal(clean.keepassId, 'entry-uuid-123');
  assert.deepEqual(clean.extra, { region: 'cn' }, '非字符串 extra 值被丢弃');

  const copy = mod.makeCopyPayload(clean);
  assert.equal(copy.url, 'https://dav.example.com');
  assert.equal(copy.username, 'alice');
  assert.equal(copy.keepassId, 'entry-uuid-123');
  assert.deepEqual(copy.extra, { region: 'cn' });
});

// 两台机器各持一份互相不包含的条目集合，整表写回时会互相抹掉 —— 这就是
// drive-registry.json 在 3 条 / 39 条之间来回跳的原因。以下用例锁住修复后的语义：
// 写盘前重读远端再合并，任何人写都不会让表变小。
function registryHarness(mod, initial) {
  const files = new Map();
  if (initial) files.set(mod.REGISTRY_PATH, JSON.stringify(initial));
  const fsApi = {
    readFile: async (p) => {
      if (!files.has(p)) { const err = new Error('ENOENT'); err.code = 'ENOENT'; throw err; }
      return files.get(p);
    },
    writeFile: async (p, text) => { files.set(p, text); },
  };
  const store = mod.createDriveRegistryStore({
    storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    readFs: () => fsApi,
    flush: async () => {},
  });
  return { files, store, read: () => JSON.parse(files.get(mod.REGISTRY_PATH)) };
}

const manyDirs = ['WebDav-1', 'WebDav-2', 'S3-1', 'S3-2', 'Lanzou-1', 'E-58D0-CCB4-1', 'I-1EFA-B734-1'];

test('两台机器各自登记：后来的写不会抹掉先来的条目（3 条 ↔ 39 条互覆盖）', async () => {
  const mod = await import('../web/drive-cache-store.js');
  const shared = new Map();
  const filesApi = {
    readFile: async (p) => {
      if (!shared.has(p)) { const err = new Error('ENOENT'); err.code = 'ENOENT'; throw err; }
      return shared.get(p);
    },
    writeFile: async (p, text) => { shared.set(p, text); },
  };
  const mk = () => mod.createDriveRegistryStore({
    storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    readFs: () => filesApi,
    flush: async () => {},
  });
  const a = mk();  // 机器 A：网盘多（39 条那一侧）
  const b = mk();  // 机器 B：只有本机磁盘（3 条那一侧）
  await a.init();
  await b.init();

  await a.upsert(manyDirs.map((dir, i) => ({ dir, seq: i + 1, backend: dir.split('-')[0], label: dir })));
  assert.equal(JSON.parse(shared.get(mod.REGISTRY_PATH)).entries.length, manyDirs.length);

  // B 只知道自己那 3 条，整表写回 —— 修复前这里会变成 3 条
  await b.upsert([
    { dir: 'C-AAAA-1', seq: 1, backend: 'C', label: 'C:' },
    { dir: 'D-BBBB-1', seq: 1, backend: 'D', label: 'D:' },
    { dir: 'E-CCCC-1', seq: 1, backend: 'E', label: 'E:' },
  ]);
  const afterB = JSON.parse(shared.get(mod.REGISTRY_PATH));
  assert.equal(afterB.entries.length, manyDirs.length + 3, 'B 写入后 A 的条目必须还在');
  assert.ok(afterB.entries.some((e) => e.dir === 'WebDav-1'));
});

test('远端被短表覆盖后，下一次写盘自动补回（自愈）', async () => {
  const mod = await import('../web/drive-cache-store.js');
  const h = registryHarness(mod, {
    v: 1, updatedAt: 100,
    entries: manyDirs.map((dir, i) => ({ dir, seq: i + 1, backend: dir.split('-')[0], label: dir })),
  });
  await h.store.init();

  // 外部（另一台机器 / 另一个页面）把远端换成了 3 条
  h.files.set(mod.REGISTRY_PATH, JSON.stringify({
    v: 1, updatedAt: 200,
    entries: [{ dir: 'C-AAAA-1', seq: 1, backend: 'C' }, { dir: 'D-BBBB-1', seq: 1, backend: 'D' }, { dir: 'E-CCCC-1', seq: 1, backend: 'E' }],
  }));

  const res = await h.store.upsert([{ dir: 'WebDav-9', seq: 9, backend: 'WebDav' }]);
  assert.equal(res.ok, true);
  const doc = h.read();
  assert.equal(doc.entries.length, manyDirs.length + 3 + 1, '短板 + 本机内存表 + 新条目 = 并集');
  assert.equal(res.merged, doc.entries.length - 3, 'merged 报告补回的数量');
});

test('文档 updatedAt 严格递增，不随本机时钟回拨而倒退', async () => {
  const mod = await import('../web/drive-cache-store.js');
  const h = registryHarness(mod, { v: 1, updatedAt: Date.now() + 60_000, entries: [] });
  await h.store.init();
  const first = await h.store.upsert([{ dir: 'S3-1', seq: 1, backend: 'S3' }]);
  const t1 = first.doc.updatedAt;
  const second = await h.store.upsert([{ dir: 'S3-2', seq: 2, backend: 'S3' }]);
  const t2 = second.doc.updatedAt;
  assert.ok(t2 > t1, `updatedAt 应递增：${t1} → ${t2}`);
  assert.ok(t1 > Date.now() - 1, '远端时间戳更晚时沿用远端值而不是本机 now');
});

test('删除走墓碑：远端还有这条也不会复活', async () => {
  const mod = await import('../web/drive-cache-store.js');
  const h = registryHarness(mod, {
    v: 1, updatedAt: 1,
    entries: [{ dir: 'S3-1', seq: 1, backend: 'S3' }, { dir: 'S3-2', seq: 2, backend: 'S3' }],
  });
  await h.store.init();
  await h.store.remove('S3-1');
  assert.deepEqual(h.read().entries.map((e) => e.dir), ['S3-2']);
  assert.ok(h.read().deleted['S3-1'] > 0, '墓碑写入文档');
  // 再写一次别的东西，被删的那条依然不回来
  await h.store.upsert([{ dir: 'S3-3', seq: 3, backend: 'S3' }]);
  assert.deepEqual(h.read().entries.map((e) => e.dir), ['S3-2', 'S3-3']);
});

test('同一条目两边都改过时，updatedAt 较新的那份胜出（修 label 漂移）', async () => {
  const mod = await import('../web/drive-cache-store.js');
  const h = registryHarness(mod, {
    v: 1, updatedAt: 1,
    entries: [{ dir: 'WebDav-1', seq: 1, backend: 'WebDav', label: 'richard432@126.com', updatedAt: 5 }],
  });
  await h.store.init();
  await h.store.upsert([{ dir: 'WebDav-1', seq: 1, backend: 'WebDav', label: 'wangweijia2000@sina.com', updatedAt: 500 }]);
  assert.equal(h.read().entries[0].label, 'wangweijia2000@sina.com', '新值胜出');
  await h.store.upsert([{ dir: 'WebDav-1', seq: 1, backend: 'WebDav', label: '旧值回写', updatedAt: 1 }]);
  assert.equal(h.read().entries[0].label, 'wangweijia2000@sina.com', '旧值不会把新值盖回去');
});

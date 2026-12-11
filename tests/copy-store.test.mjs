import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendCopyRecords,
  buildCopyIndex,
  bundleKeyFor,
  copyIdFor,
  hostPathForFileKey,
  makeCopyRecord,
  normalizeRel,
  readAllCopyRecords,
  readCopyRecords,
  readCopyRecordsFromGroups,
  remotePathFor,
  remoteUrlFor,
  sha1Hex,
  verdictAtRemote,
  volumeFileKey,
} from '../web/copy-store.js';

function memoryFs() {
  const files = new Map();
  const dirs = new Set();
  return {
    files,
    async readdir(p) {
      const prefix = `${p.replace(/\/$/, '')}/`;
      const out = new Set();
      for (const dir of dirs) if (dir.startsWith(prefix)) out.add(dir.slice(prefix.length).split('/')[0]);
      for (const file of files.keys()) if (file.startsWith(prefix)) out.add(file.slice(prefix.length).split('/')[0]);
      return [...out];
    },
    async mkdir(p) { dirs.add(p.replace(/\/$/, '')); },
    async readFile(p) {
      if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return files.get(p);
    },
    async writeFile(p, text) { files.set(p, text); },
  };
}

const connected = (fp) => ({ fp, pathFor: (p) => p });

test('sha1Hex 与标准实现一致（id 可跨端复现）', () => {
  assert.equal(sha1Hex('abc'), 'a9993e364706816aba3e25717850c26c9cd0d89d');
  assert.equal(sha1Hex('The quick brown fox jumps over the lazy dog'), '2fd4e1c67a2d28fced849ee1bb76e7391b93eb12');
});

test('copyIdFor 只由 fileKey + hash + targetId 决定', () => {
  const a = copyIdFor('vol:v/Photos/a.jpg', 'sha256:ABCD', 'WebDav-1');
  const b = copyIdFor('vol:v/Photos/a.jpg', 'abcd', 'WebDav-1');
  const c = copyIdFor('vol:v/Photos/a.jpg', 'abcd', 'WebDav-2');
  assert.equal(a, b, 'sha256: 前缀与大小写不参与身份');
  assert.notEqual(a, c, '换目标就是另一条事实');
  assert.match(a, /^cp_[0-9a-f]{20}$/);
});

test('normalizeRel 归一化分隔符并拒绝上跳', () => {
  assert.equal(normalizeRel('/Photos//2026/a.jpg/'), 'Photos/2026/a.jpg');
  assert.equal(normalizeRel('Photos\\a.jpg'), 'Photos/a.jpg');
  assert.equal(normalizeRel('Photos/../a.jpg'), '');
});

test('volumeFileKey 区分卷与本机目录', () => {
  assert.equal(volumeFileKey({ kind: 'volume', volumeId: 'vol-1', rel: 'Photos' }, '2026/a.jpg'), 'vol:vol-1/Photos/2026/a.jpg');
  assert.equal(volumeFileKey({ kind: 'volume', volumeId: 'vol-1', rel: '' }, 'a.jpg'), 'vol:vol-1/a.jpg');
  assert.equal(volumeFileKey({ kind: 'local', path: 'D:\\Photos' }, 'a.jpg', 'pc'), 'local:pc:D:\\Photos/a.jpg');
  assert.equal(volumeFileKey({ kind: 'zip' }, 'a.jpg'), '');
});

test('remotePath 由年 + bundleKey + rel 唯一决定', () => {
  assert.equal(remotePathFor('2026', 'k', 'Photos/a.jpg'), '2026/k/Photos/a.jpg');
  assert.equal(remotePathFor(2026, 'k', '/Photos//a.jpg'), '2026/k/Photos/a.jpg');
});

test('bundleKey 只由 bundleId 决定：内容、mtime 怎么变都不换目录', () => {
  const nodes = [
    { type: 'dir', rel: 'Photos' },
    { type: 'file', rel: 'Photos/a.jpg', size: 10, mtime: 1000 },
    { type: 'file', rel: 'Photos/b.jpg', size: 20, mtime: 2000 },
  ];
  const key = bundleKeyFor('bundle-1', nodes);
  assert.match(key, /^bundle-1-[^/]+$/);
  assert.equal(key, bundleKeyFor('bundle-1'), '不传节点也是同一个 key');
  assert.equal(bundleKeyFor('bundle-1', nodes.map((n) => ({ ...n }))), key, '重扫得到同一个 key');

  const touched = nodes.map((n) => (n.rel === 'Photos/a.jpg' ? { ...n, mtime: 1001 } : n));
  const grown = nodes.map((n) => (n.rel === 'Photos/a.jpg' ? { ...n, size: 11 } : n));
  assert.equal(bundleKeyFor('bundle-1', touched), key, 'mtime 变 → 同一目录');
  assert.equal(bundleKeyFor('bundle-1', grown), key, 'size 变 → 同一目录');
  assert.notEqual(bundleKeyFor('bundle-2', nodes), key, '换了 bundle 才是另一个目录');
});

test('CopyRecord 不含 url，目录与文件名从 remotePath 派生', () => {
  const record = makeCopyRecord({
    fileKey: 'vol:v/Photos/a.jpg',
    contentHash: 'sha256:AA',
    size: 12,
    targetId: 'WebDav-1',
    targetKind: 'WebDav',
    remotePath: '2026/k/Photos/a.jpg',
    status: 'active',
    publishedAt: 100,
  });
  assert.equal(record.contentHash, 'aa');
  assert.equal(record.remoteDir, '2026/k/Photos');
  assert.equal(record.remoteName, 'a.jpg');
  assert.equal('url' in record, false);
  assert.equal(record.status, 'active');
  assert.equal(makeCopyRecord({ fileKey: 'x', contentHash: '', targetId: 't', remotePath: 'a' }), null);
});

test('判定：无记录可写、同内容跳过、同文件换内容更新、异文件占位冲突、删除后可重写', () => {
  const base = {
    fileKey: 'vol:v/a.jpg', contentHash: 'h1', targetId: 'T', remotePath: '2026/k/a.jpg', publishedAt: 1,
  };
  const active = makeCopyRecord({ ...base, status: 'active' });
  const index = buildCopyIndex([active]);
  const at = { targetId: 'T', remotePath: '2026/k/a.jpg' };

  assert.equal(verdictAtRemote(index, { ...at, contentHash: 'h1' }).verdict, 'same');
  // 同一条路径、同一个 fileKey、内容变了 → 原地更新，不另开目录
  assert.equal(verdictAtRemote(index, { ...at, contentHash: 'h2', fileKey: 'vol:v/a.jpg' }).verdict, 'update');
  // 路径被别的文件占着 → 仍然冲突
  assert.equal(verdictAtRemote(index, { ...at, contentHash: 'h2', fileKey: 'vol:v/b.jpg' }).verdict, 'conflict');
  assert.equal(verdictAtRemote(index, { ...at, contentHash: 'h2' }).verdict, 'conflict');
  assert.equal(verdictAtRemote(buildCopyIndex([]), { ...at, contentHash: 'h1' }).verdict, 'write');
  assert.equal(verdictAtRemote(buildCopyIndex([{ ...active, status: 'deleted' }]), { ...at, contentHash: 'h2' }).verdict, 'write');
  // 冲突记录不会因为后来 hash 碰巧相同就放行
  const conflict = makeCopyRecord({ ...base, contentHash: 'h1', status: 'conflict' });
  assert.equal(verdictAtRemote(buildCopyIndex([conflict]), { ...at, contentHash: 'h1' }).verdict, 'conflict');
});

test('buildCopyIndex：直接吃 readAllCopyRecords 的 Map，索引不能变空', () => {
  const record = makeCopyRecord({
    fileKey: 'vol:v/a.apk', contentHash: 'h1', targetId: 'WebDav-2', remotePath: '2026/k/a.apk', status: 'active', publishedAt: 1,
  });
  const grouped = new Map([['WebDav-2', [record]]]);
  const index = buildCopyIndex(grouped);
  // 这是真实踩过的坑：Map 直接迭代拿到的是 [key, value]，byId 全空 → 已有副本永远显示 0。
  assert.equal(index.byId.size, 1);
  assert.equal(index.byFileKey.get('vol:v/a.apk').length, 1);
  // 数组照旧能用
  assert.equal(buildCopyIndex([record]).byFileKey.size, 1);
});

test('副本片只追加：同 id 后写覆盖前写，按 fileKey 归集', async () => {
  const fp = memoryFs();
  const conn = connected(fp);
  const first = makeCopyRecord({
    fileKey: 'vol:v/a.jpg', contentHash: 'h1', targetId: 'T', remotePath: '2026/k/a.jpg', status: 'active', publishedAt: 1,
  });
  const second = { ...first, status: 'missing', publishedAt: 2 };
  await appendCopyRecords(conn, { targetId: 'T', records: [first], runId: 'r1', at: 1 });
  await appendCopyRecords(conn, { targetId: 'T', records: [second], runId: 'r2', at: 2 });

  const records = await readCopyRecords(conn, 'T');
  assert.equal(records.length, 2, '两片都在，历史不丢');
  const index = buildCopyIndex(records);
  assert.equal(index.byId.size, 1, '同一事实只有一行');
  assert.equal(index.byId.get(first.id).status, 'missing');
  assert.equal(index.byFileKey.get('vol:v/a.jpg').length, 1);
});

test('fileKey → 本机可读路径，只依赖卷映射', () => {
  const letters = new Map([['vol-1', 'D']]);
  assert.equal(hostPathForFileKey('vol:vol-1/Photos/a.jpg', letters), 'D:\\Photos\\a.jpg');
  assert.equal(hostPathForFileKey('vol:missing/a.jpg', letters), '');
  assert.equal(hostPathForFileKey('local:pc:D:\\Photos/a.jpg', letters), 'D:\\Photos/a.jpg');
});

test('副本记录逐组读取后合并：账写在另一个组也要看得见', async () => {
  // 真实踩过的坑：搬完文件、账也写了，但写回落在另一个 app-data 组，
  // 页面只读选中组 → 「副本数没增加」，于是把已经搬过的文件又列成待办。
  const fsA = memoryFs();
  const fsB = memoryFs();
  const groupA = { id: 'default', ...connected(fsA) };
  const groupB = { id: '31e86366', ...connected(fsB) };

  const inA = makeCopyRecord({
    fileKey: 'vol:v1/WIN安装教程.doc', contentHash: 'h1', targetId: 'vol:T1',
    remotePath: 'Archive/2026/vol_v1/WIN安装教程.doc', status: 'active', publishedAt: 1000,
  });
  const inB = makeCopyRecord({
    fileKey: 'vol:v1/PS2021.zip', contentHash: 'h2', targetId: 'vol:T2',
    remotePath: 'Archive/2026/vol_v1/PS2021.zip', status: 'active', publishedAt: 2000,
  });
  await appendCopyRecords(groupA, { targetId: 'vol:T1', records: [inA], at: 1000 });
  await appendCopyRecords(groupB, { targetId: 'vol:T2', records: [inB], at: 2000 });

  // 只读 A 是旧行为，作为对照：B 的那份看不见。
  assert.equal(buildCopyIndex(await readCopyRecords(groupA, 'vol:T1')).byFileKey.size, 1);

  const merged = await readCopyRecordsFromGroups([groupA, groupB]);
  assert.equal(merged.errors.length, 0);
  assert.deepEqual(merged.sources.map((source) => source.id), ['default', '31e86366']);
  const index = buildCopyIndex(merged.records);
  assert.equal(index.byFileKey.get('vol:v1/WIN安装教程.doc')?.length, 1);
  assert.equal(index.byFileKey.get('vol:v1/PS2021.zip')?.length, 1, '另一个组的副本也要算进来');
});

test('跨组同 id：publishedAt 新的覆盖旧的（撤副本不能被旧组翻回来）', async () => {
  const fsA = memoryFs();
  const fsB = memoryFs();
  const base = {
    fileKey: 'vol:v1/a.jpg', contentHash: 'h1', targetId: 'vol:T1', remotePath: 'Archive/2026/vol_v1/a.jpg',
  };
  const active = makeCopyRecord({ ...base, status: 'active', publishedAt: 1000 });
  const deleted = makeCopyRecord({ ...base, status: 'deleted', publishedAt: 3000 });
  await appendCopyRecords({ id: 'a', ...connected(fsA) }, { targetId: 'vol:T1', records: [active], at: 1000 });
  await appendCopyRecords({ id: 'b', ...connected(fsB) }, { targetId: 'vol:T1', records: [deleted], at: 3000 });

  const merged = await readCopyRecordsFromGroups([
    { id: 'a', ...connected(fsA) },
    { id: 'b', ...connected(fsB) },
  ]);
  assert.equal(merged.records.length, 2);
  assert.equal(buildCopyIndex(merged.records).byId.get(active.id).status, 'deleted');
});

test('一个组读崩了不影响其它组：错误单独报出来', async () => {
  const good = memoryFs();
  const record = makeCopyRecord({
    fileKey: 'vol:v1/b.jpg', contentHash: 'h1', targetId: 'vol:T1', remotePath: 'Archive/2026/vol_v1/b.jpg', publishedAt: 5,
  });
  await appendCopyRecords({ ...connected(good) }, { targetId: 'vol:T1', records: [record], at: 5 });
  const broken = { id: 'broken', fp: { readdir: async () => { throw new Error('403 无权限'); } }, pathFor: (p) => p };

  const merged = await readCopyRecordsFromGroups([broken, { id: 'good', ...connected(good) }]);
  assert.equal(merged.records.length, 1, '好组的记录照收');
  assert.equal(merged.errors.length, 1);
  assert.match(merged.errors[0].message, /403/);
  assert.deepEqual(merged.sources.map((source) => source.id), ['good']);
  // 没给组时返回空，而不是抛
  assert.deepEqual((await readCopyRecordsFromGroups([])).records, []);
});

test('copies 目录列表落后时，配置里已知的目标按路径直接读', async () => {
  // 真实症状：新建的目标目录（第一次往这块盘写）在 `copies/` 的列表里看不到，
  // 只按列表遍历就会整个目标都漏掉 —— 「搬完了，副本数没增加」。
  const base = memoryFs();
  const record = makeCopyRecord({
    fileKey: 'vol:v1/WIN安装教程.doc', contentHash: 'h1', targetId: 'vol:T1',
    remotePath: 'Archive/2026/vol_v1/WIN安装教程.doc', publishedAt: 1,
  });
  await appendCopyRecords(connected(base), { targetId: 'vol:T1', records: [record], at: 1 });

  const stale = {
    ...base,
    async readdir(p) {
      if (p === 'copies') return ['WebDav-2']; // 列表里没有 vol:T1
      return base.readdir(p);
    },
  };
  const conn = connected(stale);
  assert.equal([...(await readAllCopyRecords(conn)).values()].flat().length, 0, '按列表读：漏掉整个目标');

  const withExtra = await readAllCopyRecords(conn, { extraTargets: ['vol:T1'] });
  assert.equal([...(withExtra.values())].flat().length, 1, '已知目标按路径读：账还在');
  // 已经在列表里的目标不重复读
  const dedupe = await readAllCopyRecords(conn, { extraTargets: ['vol:T1', 'vol:T1'] });
  assert.equal(dedupe.size, 2, 'WebDav-2 + vol:T1，各一次');
});

test('remoteUrlFor 不重复拼 public 前缀', () => {
  assert.equal(
    remoteUrlFor({ url: 'https://dav.example.com/dav', remotePath: '' }, '2026/k/a b.jpg'),
    'https://dav.example.com/dav/public/2026/k/a%20b.jpg',
  );
  assert.equal(
    remoteUrlFor({ url: 'https://dav.example.com/dav/public', remotePath: '/public' }, '2026/k/a.jpg'),
    'https://dav.example.com/dav/public/2026/k/a.jpg',
  );
  assert.equal(remoteUrlFor({}, '2026/k/a.jpg'), '');
});

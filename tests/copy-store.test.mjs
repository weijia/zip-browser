import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendCopyRecords,
  buildCopyIndex,
  bundleKeyFor,
  copyIdFor,
  hostPathForFileKey,
  makeCopyRecord,
  manifestDigest,
  normalizeRel,
  readCopyRecords,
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

test('bundleKey 随内容变：同清单重扫不变，改了大小或 mtime 就换 key', () => {
  const nodes = [
    { type: 'dir', rel: 'Photos' },
    { type: 'file', rel: 'Photos/a.jpg', size: 10, mtime: 1000 },
    { type: 'file', rel: 'Photos/b.jpg', size: 20, mtime: 2000 },
  ];
  const key = bundleKeyFor('bundle-1', nodes);
  assert.match(key, /^bundle-1-[^/]+-[0-9a-f]{8}$/);
  assert.equal(bundleKeyFor('bundle-1', [...nodes].reverse()), key, '节点顺序不影响指纹');
  assert.equal(bundleKeyFor('bundle-1', nodes.map((n) => ({ ...n }))), key, '同清单重扫得到同一个 key');
  assert.equal(manifestDigest(nodes), manifestDigest(nodes), '指纹可复现');

  const touched = nodes.map((n) => (n.rel === 'Photos/a.jpg' ? { ...n, mtime: 1001 } : n));
  const grown = nodes.map((n) => (n.rel === 'Photos/a.jpg' ? { ...n, size: 11 } : n));
  assert.notEqual(bundleKeyFor('bundle-1', touched), key, 'mtime 变 → 新 key → 新远端路径');
  assert.notEqual(bundleKeyFor('bundle-1', grown), key, 'size 变 → 新 key → 新远端路径');
  assert.notEqual(bundleKeyFor('bundle-2', nodes), key, '换了 bundle 就是另一个 key');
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

test('三态判定：无记录可写、同内容跳过、异内容冲突、删除后可重写', () => {
  const base = {
    fileKey: 'vol:v/a.jpg', contentHash: 'h1', targetId: 'T', remotePath: '2026/k/a.jpg', publishedAt: 1,
  };
  const active = makeCopyRecord({ ...base, status: 'active' });
  const index = buildCopyIndex([active]);
  const at = { targetId: 'T', remotePath: '2026/k/a.jpg' };

  assert.equal(verdictAtRemote(index, { ...at, contentHash: 'h1' }).verdict, 'same');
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

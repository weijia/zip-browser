import test from 'node:test';
import assert from 'node:assert/strict';

const backfill = await import('../web/ufs-hash-backfill.js');

const META = {
  kind: 'ufs-bundle',
  id: 'vol-A::资料/照片',
  type: 'dir',
  name: '照片',
  addedAt: 1765600000000,
  source: { kind: 'volume', volumeId: 'vol-A', rel: '资料/照片' },
  rootNodeId: 'dir:',
  summary: { dirs: 2, files: 3, size: 3000, partial: false, hashFailed: 0, hashPending: 3 },
};

/** 按真实格式拼一把 bundle 文本：首行 meta，其余一行一个节点。 */
const bundleText = (nodes, meta = META) => [JSON.stringify(meta), ...nodes.map((n) => JSON.stringify(n))].join('\n') + '\n';

const fileNode = (rel, extra = {}) => ({ type: 'file', id: `file:${rel}`, rel, name: rel.split('/').pop(), size: 1000, mtime: 1765000000000, ...extra });
const dirNode = (rel) => ({ type: 'dir', id: `dir:${rel}`, rel, name: rel.split('/').pop(), parentId: null });

/** 把节点 rel 映射成本机路径：只有 `vivi/` 下的文件「本机有」，其余当卷不在本机。 */
const resolveOnlyVivi = (node) => {
  const rel = String(node?.rel || '');
  if (!rel.startsWith('vivi/')) return null;
  return `F:\\资料\\照片\\${rel.replace(/\//g, '\\')}`;
};

test('parseBundleText：首行是 meta，其余是节点，坏行原样保留', () => {
  const text = `${JSON.stringify(META)}\n${JSON.stringify(fileNode('a.txt'))}\n不是 JSON\n\n${JSON.stringify(dirNode('d'))}\n`;
  const out = backfill.parseBundleText(text);
  assert.equal(out.meta.id, META.id);
  assert.equal(out.nodes.length, 3, '空行忽略，坏行进 nodes 占位');
  assert.equal(out.broken, 1);
  assert.equal(out.nodes[1].__raw, '不是 JSON');
  // 写回时坏行原样吐出去，节点顺序不变
  const rebuilt = backfill.buildBundleText(out.meta, out.nodes);
  assert.ok(rebuilt.includes('\n不是 JSON\n'));
  assert.deepEqual(rebuilt.split('\n').filter(Boolean).map((line) => line.slice(0, 1)), ['{', '{', '不', '{']);
});

test('parseBundleText：首行坏了整个返回 null，调用方据此拒绝写回', () => {
  const out = backfill.parseBundleText('坏行\n{"type":"file","rel":"a","name":"a"}');
  assert.equal(out.meta, null);
  assert.equal(out.nodes.length, 0);
});

test('pendingHashNodes：只挑没有 hash 也没有 hashError 的文件', () => {
  const nodes = [
    dirNode('d'),
    fileNode('no-hash.txt'),
    fileNode('hashed.txt', { hash: 'sha256:abc' }),
    fileNode('failed.txt', { hashError: 'EPERM' }),
    { __raw: '不是 JSON' },
  ];
  const picked = backfill.pendingHashNodes(nodes);
  assert.deepEqual(picked.map((n) => n.rel), ['no-hash.txt']);
});

test('backfillBundleHashes：补到 hash，源文件不在本机的跳过且不判失败', async () => {
  const nodes = [
    fileNode('vivi/a.txt'),
    fileNode('other/b.txt'),
    fileNode('vivi/c.txt'),
    fileNode('vivi/old.txt', { hash: 'sha256:keep' }),
    dirNode('vivi'),
  ];
  const calls = [];
  const out = await backfill.backfillBundleHashes({
    meta: META,
    nodes,
    resolve: resolveOnlyVivi,
    allow: async (paths) => { calls.push(paths); return { results: paths.map((p) => ({ path: p, ok: true })) }; },
    hashLocal: async (path) => ({ hash: `sha256:${String(path).split('\\').pop().length}` }),
  });

  assert.equal(out.written, 2);
  assert.equal(out.total, 2, '只有本机解析得出的才进 todo');
  assert.deepEqual(out.skipped.map((row) => row.rel), ['other/b.txt']);
  assert.equal(nodes[0].hash, 'sha256:5');       // a.txt
  assert.equal(nodes[2].hash, 'sha256:5');       // c.txt
  assert.equal(nodes[1].hash, undefined, '另一台机的文件不能瞎写 hash');
  assert.equal(nodes[1].hashError, undefined, '源文件不在本机不算失败');
  assert.equal(nodes[3].hash, 'sha256:keep', '已有 hash 不覆盖');
  assert.equal(calls.length, 1, '一次批量放行');
  assert.equal(out.summary.hashPending, 1, '只剩 other/b.txt 待补算');
  assert.equal(out.summary.files, 3);
  assert.equal(out.summary.size, 3000);
});

test('backfillBundleHashes：allow 说文件不存在就跳过，算 hash 抛错才标 hashError', async () => {
  const nodes = [fileNode('vivi/gone.txt'), fileNode('vivi/denied.txt')];
  const out = await backfill.backfillBundleHashes({
    meta: META,
    nodes,
    resolve: resolveOnlyVivi,
    allow: async (paths) => ({ results: paths.map((p) => (p.includes('gone') ? { path: p, ok: false, reason: 'ENOENT' } : { path: p, ok: true })) }),
    hashLocal: async () => { throw new Error('EACCES: permission denied'); },
  });
  assert.equal(out.written, 0);
  assert.equal(nodes[0].hashError, undefined, '不存在只是跳过');
  assert.deepEqual(out.skipped.map((row) => row.reason), ['ENOENT']);
  assert.match(nodes[1].hashError, /EACCES/);
  assert.deepEqual(out.failed.map((row) => row.rel), ['vivi/denied.txt']);
  assert.equal(out.summary.hashFailed, 1);
  assert.equal(out.summary.partial, true, '有失败节点时 summary.partial 为真');
});

test('backfillBundleHashes：放行整批失败也不拦着，逐个算照样能成功', async () => {
  const nodes = [fileNode('vivi/a.txt')];
  const out = await backfill.backfillBundleHashes({
    meta: META,
    nodes,
    resolve: resolveOnlyVivi,
    allow: async () => { throw new Error('500'); },
    hashLocal: async () => ({ hash: 'sha256:ok' }),
  });
  assert.equal(out.written, 1);
  assert.equal(nodes[0].hash, 'sha256:ok');
  assert.deepEqual(out.skipped, []);
});

test('backfillBundleHashes：没有候选时不动任何字段', async () => {
  const nodes = [fileNode('a.txt', { hash: 'sha256:x' }), dirNode('d')];
  const before = JSON.stringify(nodes);
  let allowCalled = false;
  let hashCalled = false;
  const out = await backfill.backfillBundleHashes({
    meta: META,
    nodes,
    resolve: resolveOnlyVivi,
    allow: async () => { allowCalled = true; return { results: [] }; },
    hashLocal: async () => { hashCalled = true; return { hash: 'sha256:y' }; },
  });
  assert.equal(out.written, 0);
  assert.equal(out.total, 0);
  assert.equal(allowCalled, false);
  assert.equal(hashCalled, false);
  assert.equal(JSON.stringify(nodes), before);
});

test('recountSummary：跳过根节点，dirs/files/size 沿用原值', () => {
  const meta = { ...META, type: 'file', rootNodeId: 'file:' };
  const nodes = [
    { type: 'file', id: 'file:', rel: '', name: 'a.txt', hash: 'sha256:root' },
    fileNode('x.txt'),
    fileNode('y.txt', { hash: 'sha256:y' }),
    fileNode('z.txt', { hashError: 'EPERM' }),
  ];
  const summary = backfill.recountSummary(meta, nodes);
  assert.equal(summary.hashPending, 1);
  assert.equal(summary.hashFailed, 1);
  assert.equal(summary.files, 3);
  assert.equal(summary.size, 3000);
  assert.equal(summary.dirs, 2);
});

test('buildBundleText 与 parseBundleText 往返一致', () => {
  const text = bundleText([fileNode('a.txt'), dirNode('d')]);
  const once = backfill.parseBundleText(text);
  const twice = backfill.parseBundleText(backfill.buildBundleText(once.meta, once.nodes));
  assert.deepEqual(twice.meta, once.meta);
  assert.deepEqual(twice.nodes, once.nodes);
});

test('backfillBundleHashes 把改过的节点交回来，写回不会只剩 meta', async () => {
  const text = bundleText([fileNode('vivi/a.txt'), dirNode('vivi')]);
  const parsed = backfill.parseBundleText(text);
  const out = await backfill.backfillBundleHashes({
    meta: parsed.meta,
    nodes: parsed.nodes,
    resolve: resolveOnlyVivi,
    allow: async (paths) => ({ results: paths.map((p) => ({ path: p, ok: true })) }),
    hashLocal: async () => ({ hash: 'sha256:new' }),
  });
  assert.ok(Array.isArray(out.nodes), '返回值必须带 nodes，调用方才能原样写回');
  assert.deepEqual(out.nodes, parsed.nodes, '就是传进来那一份（原地改过）');
  const rebuilt = backfill.parseBundleText(backfill.buildBundleText({ ...parsed.meta, summary: out.summary }, out.nodes));
  assert.equal(rebuilt.nodes.length, 2, '节点行一行都不能少');
  assert.equal(rebuilt.nodes[0].hash, 'sha256:new');
  assert.equal(rebuilt.nodes[0].size, 1000, '补 hash 不动 size');
  assert.equal(rebuilt.nodes[0].mtime, 1765000000000, '补 hash 不动 mtime');
  assert.equal(rebuilt.nodes[1].type, 'dir');
});

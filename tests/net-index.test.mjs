// 网盘远端索引单测：只测「副本账记录 → 目录树模型」，不碰 DOM、不碰同步组。
// 这一层只回答一个问题：按账上的记录，这个网盘的远端现在应该是一棵什么样的树。
import test from 'node:test';
import assert from 'node:assert/strict';
import { bareTargetId, buildRemoteTree, netIndexHtml } from '../web/net-index-model.js';

function record(over = {}) {
  return {
    id: 'r1',
    targetId: 'WebDav-2',
    remotePath: '2026/vol_A401-6B8F/a.txt',
    size: 100,
    contentHash: 'ABCDEF0123456789',
    status: 'active',
    verifiedAt: 0,
    publishedAt: 1,
    ...over,
  };
}

test('bareTargetId：登记名与 net: 前缀视为同一个目标', () => {
  assert.equal(bareTargetId('net:WebDav-2'), 'WebDav-2');
  assert.equal(bareTargetId(' WebDav-2 '), 'WebDav-2');
  assert.equal(bareTargetId(''), '');
  assert.equal(bareTargetId(null), '');
});

test('buildRemoteTree：按 remotePath 切层，目录与文件分开', () => {
  const model = buildRemoteTree([
    record({ id: 'a', remotePath: '2026/vol_A401-6B8F/a.txt', size: 100 }),
    record({ id: 'b', remotePath: '2026/vol_A401-6B8F/sub/b.txt', size: 200 }),
    record({ id: 'c', remotePath: '2026/vol_A401-6B8F/sub/deep/c.txt', size: 300 }),
  ], { targetId: 'WebDav-2' });

  assert.equal(model.files, 3);
  assert.equal(model.bytes, 600);
  assert.equal(model.dirs, 4, '2026 / vol_A401-6B8F / sub / deep 四个目录');
  assert.equal(model.roots.length, 1);
  const year = model.roots[0];
  assert.equal(year.kind, 'dir');
  assert.equal(year.name, '2026');
  assert.equal(year.files, 3, '目录的份数是含子目录的合计');
  assert.equal(year.bytes, 600);
  const bundle = year.children.find((node) => node.kind === 'dir');
  assert.equal(bundle.path, '2026/vol_A401-6B8F');
  const file = bundle.children.find((node) => node.kind === 'file');
  assert.equal(file.name, 'a.txt');
  assert.equal(file.size, 100);
});

test('buildRemoteTree：目录在前、文件在后，各自按名字排', () => {
  const model = buildRemoteTree([
    record({ id: 'z', remotePath: 'x/z.txt' }),
    record({ id: 'a', remotePath: 'x/a.txt' }),
    record({ id: 'd', remotePath: 'x/m/n.txt' }),
  ], { targetId: 'WebDav-2' });
  const names = model.roots[0].children.map((node) => `${node.kind}:${node.name}`);
  assert.deepEqual(names, ['dir:m', 'file:a.txt', 'file:z.txt']);
});

test('buildRemoteTree：只收这个网盘的记录，别的目标一条都不进来', () => {
  const model = buildRemoteTree([
    record({ id: 'a', targetId: 'WebDav-2' }),
    record({ id: 'b', targetId: 'Lanzou-1', remotePath: '2026/vol_x/l.txt' }),
    record({ id: 'c', targetId: 'vol:A47A-8033', remotePath: '2026/vol_x/d.txt' }),
  ], { targetId: 'net:WebDav-2' });
  assert.equal(model.files, 1);
  assert.equal(model.entries, 1);
});

test('buildRemoteTree：deleted / missing 是这条路径的终点，不算现存', () => {
  const model = buildRemoteTree([
    record({ id: 'a', remotePath: 'x/keep.txt' }),
    record({ id: 'b', remotePath: 'x/gone.txt', status: 'deleted' }),
    record({ id: 'c', remotePath: 'x/lost.txt', status: 'missing' }),
  ], { targetId: 'WebDav-2' });
  assert.equal(model.files, 1);
  assert.equal(model.gone, 2);
  const names = model.roots[0].children.map((node) => node.name);
  assert.deepEqual(names, ['keep.txt']);
});

test('buildRemoteTree：skipped（远端已有、绑定）仍然算现存', () => {
  const model = buildRemoteTree([record({ id: 'a', status: 'skipped' })], { targetId: 'WebDav-2' });
  assert.equal(model.files, 1);
  assert.equal(model.gone, 0);
});

test('buildRemoteTree：实核数与 hash 短码', () => {
  const model = buildRemoteTree([
    record({ id: 'a', remotePath: 'x/a.txt', verifiedAt: 1700000000000 }),
    record({ id: 'b', remotePath: 'x/b.txt', verifiedAt: 0, contentHash: '' }),
  ], { targetId: 'WebDav-2' });
  const a = model.roots[0].children.find((node) => node.name === 'a.txt');
  const b = model.roots[0].children.find((node) => node.name === 'b.txt');
  assert.equal(a.hash, 'abcdef0123456789', '模型里留全量，显示时才截前 8 位');
  assert.equal(a.verifiedAt, 1700000000000);
  assert.equal(b.hash, '');
  assert.equal(b.verifiedAt, 0);
  assert.equal(model.unverified, 1, '只有 b 没实核过');
});

test('buildRemoteTree：空账与缺参数都不炸', () => {
  assert.equal(buildRemoteTree([], { targetId: 'WebDav-2' }).files, 0);
  const model = buildRemoteTree([null, undefined, {}, record({ id: 'a' })], { targetId: 'WebDav-2' });
  assert.equal(model.files, 1, '没有 targetId / remotePath 的记录跳过');
  assert.equal(buildRemoteTree(null, { targetId: 'x' }).files, 0);
});

test('netIndexHtml：统计、目录合计、文件行与说明都在', () => {
  const model = buildRemoteTree([
    record({ id: 'a', remotePath: '2026/vol_A401-6B8F/a.txt', size: 1024 }),
    record({ id: 'b', remotePath: '2026/vol_A401-6B8F/sub/b.txt', size: 2048, verifiedAt: 1700000000000 }),
  ], { targetId: 'WebDav-2' });
  const html = netIndexHtml(model, { label: '我的 WebDAV', backend: 'webdav' });
  assert.ok(html.includes('我的 WebDAV'), '标题用登记名');
  assert.ok(html.includes('2 个文件'), '顶部要有文件数');
  assert.ok(html.includes('3 KiB'), '顶部要有体积');
  assert.ok(html.includes('1 个未实核'), '要说清有多少没实核');
  assert.ok(html.includes('vol_A401-6B8F'), '目录名出现');
  assert.ok(html.includes('只有这一层——账上写下去时的记录，不是远端实时快照'), '必须写清性质');
  assert.ok(!html.includes('undefined'), '页面上出现了 undefined');
  assert.ok(!html.includes('NaN'), '页面上出现了 NaN');
});

test('netIndexHtml：文件行带 hash 短码 / 体积 / 未实核', () => {
  const model = buildRemoteTree([record({ id: 'a', remotePath: 'x/a.txt', size: 1024 })], { targetId: 'WebDav-2' });
  const html = netIndexHtml(model, { label: 'W' });
  assert.ok(html.includes('abcdef01'), 'hash 前 8 位');
  assert.ok(html.includes('1 KiB'));
  assert.ok(html.includes('未实核'));
});

test('netIndexHtml：本地缓存按钮带上真的缓存目录，没有就不出这个按钮', () => {
  const model = buildRemoteTree([record({ id: 'a' })], { targetId: 'WebDav-2' });
  const withPath = netIndexHtml(model, { label: 'W', cachePath: 'C:\\codes\\cached\\WebDav-2\\data' });
  assert.ok(withPath.includes('data-action="net-index-cache"'));
  assert.ok(withPath.includes('data-path="C:\\codes\\cached\\WebDav-2\\data"'), '按钮要带 data-path，否则点了没反应');
  const without = netIndexHtml(model, { label: 'W' });
  assert.ok(!without.includes('net-index-cache'), '没登记缓存目录就不给这个按钮');
});

test('netIndexHtml：名字要转义', () => {
  const model = buildRemoteTree([record({ id: 'a', remotePath: 'x/<img src=x>.txt' })], { targetId: 'WebDav-2' });
  const html = netIndexHtml(model, { label: 'W' });
  assert.ok(html.includes('&lt;img src=x&gt;.txt'));
  assert.ok(!html.includes('<img src=x>'));
});

test('netIndexHtml：空账给空态，不留空白页', () => {
  const html = netIndexHtml(buildRemoteTree([], { targetId: 'WebDav-2' }), { label: 'W' });
  assert.ok(html.includes('账上确实没有这个网盘的记录'));
});

test('netIndexHtml：副本账还没读到时说的是「还没读到」，不是「没有记录」', () => {
  const html = netIndexHtml(buildRemoteTree([], { targetId: 'WebDav-2' }), { label: 'W', emptyReason: 'no-copies' });
  assert.ok(html.includes('副本账还没读到'), '要说清是没读到，不是真的没有');
  assert.ok(!html.includes('账上确实没有这个网盘的记录'), '不能把「没读到」说成「没有」');
  assert.ok(html.includes('还没读到副本账'), '工具栏也别写「账上还没有记录」');
});

test('netIndexHtml：读到了但本网盘 0 条，才说「账上确实没有」', () => {
  const html = netIndexHtml(buildRemoteTree([], { targetId: 'WebDav-2' }), { label: 'W', emptyReason: 'no-entries' });
  assert.ok(html.includes('账上确实没有这个网盘的记录'));
  assert.ok(html.includes('账上 0 条记录'), '工具栏写 0 条，不写「还没有记录」');
  assert.ok(!html.includes('副本账还没读到'));
});


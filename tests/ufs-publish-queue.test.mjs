import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildQueueTree,
  buildQueueDestinations,
  destDirOf,
  collectQueueKeys,
  isPublishable,
  queueRowKey,
  summarizeQueue,
  filesFilterOfKeys,
  targetsFilterOfKeys,
} from '../web/ufs-publish-queue.js';
import { narrowPlan } from '../web/ufs-public-publisher.js';

const row = (over = {}) => ({
  bundleId: 'vol:BEDE-7CA6/codes/AllBackup',
  bundleName: 'vol:BEDE-7CA6/codes/AllBackup',
  rel: 'NewBackup/a.apk',
  size: 10,
  targetId: 'WebDav-2',
  targetName: 'WebDav',
  status: 'write',
  reason: '',
  ...over,
});

test('行键 = 文件 × 目标，同一文件两个目标键不同', () => {
  const a = queueRowKey(row());
  const b = queueRowKey(row({ targetId: 'Lanzou-1' }));
  assert.notEqual(a, b);
  assert.equal(a, 'vol:BEDE-7CA6/codes/AllBackup|NewBackup/a.apk|WebDav-2');
});

test('只有要写的状态可发布；known/conflict/blocked 不进选择集', () => {
  assert.equal(isPublishable(row()), true);
  assert.equal(isPublishable(row({ status: 'update' })), true);
  assert.equal(isPublishable(row({ status: 'pending-hash' })), true);
  for (const status of ['known', 'conflict', 'blocked']) {
    assert.equal(isPublishable(row({ status })), false, status);
  }
});

test('树按 bundle → 子目录 → 文件三级摆，目录节点带文件数与体积', () => {
  const tree = buildQueueTree([
    row({ rel: 'NewBackup/a.apk', size: 10 }),
    row({ rel: 'NewBackup/b.apk', size: 20 }),
    row({ rel: '2013-02-28_09-57-58/sub/c.apk', size: 5 }),
  ]);
  assert.equal(tree.length, 1);
  const bundle = tree[0];
  assert.equal(bundle.kind, 'bundle');
  assert.equal(bundle.count, 3);
  assert.equal(bundle.bytes, 35);
  const names = bundle.children.map((node) => node.name).sort();
  assert.deepEqual(names, ['2013-02-28_09-57-58', 'NewBackup']);
  const newBackup = bundle.children.find((node) => node.name === 'NewBackup');
  assert.equal(newBackup.count, 2);
  assert.equal(newBackup.files.length, 2);
  const nested = bundle.children.find((node) => node.name === '2013-02-28_09-57-58');
  assert.equal(nested.children[0].name, 'sub');
  assert.equal(nested.children[0].files[0].name, 'c.apk');
  assert.equal(nested.children[0].bundleId, 'vol:BEDE-7CA6/codes/AllBackup');
});

test('同一 bundle 下的节点合并，不因目标不同拆成两棵树', () => {
  const tree = buildQueueTree([row(), row({ targetId: 'Lanzou-1' })]);
  assert.equal(tree.length, 1);
  assert.equal(tree[0].count, 2);
  assert.equal(tree[0].publishable, 2);
});

test('组级别收集只拿可发布的行', () => {
  const tree = buildQueueTree([
    row({ rel: 'NewBackup/a.apk' }),
    row({ rel: 'NewBackup/b.apk', status: 'known' }),
  ]);
  const keys = collectQueueKeys(tree[0]);
  assert.equal(keys.size, 1);
  assert.ok(keys.has('vol:BEDE-7CA6/codes/AllBackup|NewBackup/a.apk|WebDav-2'));
});

test('目录级收集只看这棵子树', () => {
  const tree = buildQueueTree([
    row({ rel: 'NewBackup/a.apk' }),
    row({ rel: 'NewBackup/deep/b.apk' }),
    row({ rel: 'Other/c.apk' }),
  ]);
  const bundle = tree[0];
  const newBackup = bundle.children.find((node) => node.name === 'NewBackup');
  const keys = collectQueueKeys(newBackup);
  assert.equal(keys.size, 2);
  const other = bundle.children.find((node) => node.name === 'Other');
  assert.equal(collectQueueKeys(other).size, 1);
});

test('单文件 bundle 的 rel 是空串：文件挂在 bundle 底下，不炸', () => {
  const tree = buildQueueTree([
    row({
      bundleId: 'vol:4f7c29f5/apps/微信输入法_3.2.0.apk',
      bundleName: 'vol:4f7c29f5/apps/微信输入法_3.2.0.apk',
      rel: '',
      name: '微信输入法_3.2.0.apk',
      size: 210937627,
      status: 'blocked',
      reason: '单文件 bundle 的目标路径缺文件名，服务端会拒绝',
    }),
  ]);
  assert.equal(tree.length, 1);
  const bundle = tree[0];
  assert.equal(bundle.count, 1);
  assert.equal(bundle.children.length, 0);
  assert.equal(bundle.files.length, 1);
  assert.equal(bundle.files[0].name, '微信输入法_3.2.0.apk');
  assert.equal(bundle.publishable, 0);
  assert.equal(collectQueueKeys(bundle).size, 0);
});

test('汇总统计条数、体积与可发布数', () => {
  const sum = summarizeQueue(buildQueueTree([
    row({ size: 10 }),
    row({ rel: 'NewBackup/b.apk', size: 5, status: 'known' }),
  ]));
  assert.deepEqual(sum, { bundles: 1, files: 2, bytes: 15, publishable: 1 });
});

test('键拆成文件过滤器与目标过滤器', () => {
  const keys = new Set([
    'vol:BEDE-7CA6/codes/AllBackup|NewBackup/a.apk|WebDav-2',
    'vol:BEDE-7CA6/codes/AllBackup|NewBackup/b.apk|Lanzou-1',
  ]);
  assert.deepEqual([...filesFilterOfKeys(keys)].sort(), [
    'vol:BEDE-7CA6/codes/AllBackup|NewBackup/a.apk',
    'vol:BEDE-7CA6/codes/AllBackup|NewBackup/b.apk',
  ]);
  assert.deepEqual([...targetsFilterOfKeys(keys)].sort(), ['Lanzou-1', 'WebDav-2']);
});

test('narrowPlan 只留下选中的文件与目标', () => {
  const plan = {
    targets: [{ dir: 'WebDav-2' }, { dir: 'Lanzou-1' }],
    files: [
      { bundleId: 'b1', rel: 'a.apk' },
      { bundleId: 'b1', rel: 'b.apk' },
    ],
  };
  const narrowed = narrowPlan(plan, {
    files: new Set(['b1|a.apk']),
    targets: new Set(['WebDav-2']),
  });
  assert.deepEqual(narrowed.targets.map((t) => t.dir), ['WebDav-2']);
  assert.deepEqual(narrowed.files.map((f) => f.rel), ['a.apk']);
  // 原 plan 不被改写
  assert.equal(plan.files.length, 2);
  assert.equal(plan.targets.length, 2);
});

test('narrowPlan 没有过滤器时原样返回', () => {
  const plan = { targets: [{ dir: 'WebDav-2' }], files: [{ bundleId: 'b1', rel: 'a.apk' }] };
  assert.equal(narrowPlan(plan, null), plan);
  assert.equal(narrowPlan(plan, {}), plan);
});

test('destDirOf 只取「年/bundleKey」两段，不带文件名', () => {
  assert.equal(destDirOf(row({ destRel: '2026/vol_BEDE-7CA6_codes-abc123/NewBackup/a.apk' })), '2026/vol_BEDE-7CA6_codes-abc123/');
  // 单文件 bundle：rel 为空，destRel 只有两段
  assert.equal(destDirOf(row({ destRel: '2026/vol_4f7c29f5__apps_3.2.0.apk-1hclitx/' })), '2026/vol_4f7c29f5__apps_3.2.0.apk-1hclitx/');
  assert.equal(destDirOf(row({ destRel: '' })), '');
});

test('发布落点按目标网盘收拢：目录、条数、体积，且只算可发布的行', () => {
  const dests = buildQueueDestinations([
    row({ destRel: '2026/k1/NewBackup/a.apk', size: 10 }),
    row({ destRel: '2026/k1/NewBackup/b.apk', size: 20 }),
    row({ destRel: '2026/k2/c.apk', size: 5 }),
    row({ destRel: '2026/k1/NewBackup/x.apk', size: 999, status: 'known' }),
    row({ destRel: '2026/k1/NewBackup/y.apk', size: 999, status: 'blocked' }),
    row({ destRel: '2026/k9/z.apk', size: 1, targetId: 'Lanzou-1', targetName: 'Lanzou' }),
  ]);
  assert.deepEqual(dests.map((d) => d.targetId), ['Lanzou-1', 'WebDav-2']);
  const webdav = dests[1];
  assert.equal(webdav.files, 3);
  assert.equal(webdav.bytes, 35);
  assert.deepEqual(webdav.dirs.map((d) => [d.dir, d.files, d.bytes]), [
    ['2026/k1/', 2, 30],
    ['2026/k2/', 1, 5],
  ]);
  assert.equal(dests[0].files, 1);
});

test('发布落点：没有可发布的行就返回空数组，看板不出现', () => {
  assert.deepEqual(buildQueueDestinations([]), []);
  assert.deepEqual(buildQueueDestinations([row({ status: 'known' })]), []);
});
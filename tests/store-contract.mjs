// 存储接口的契约测试：任何实现都跑同一套用例。
// 用法：runStoreContract('temp', () => createTempStore())；
// zenfs 实现接好后同样调用一次。

import test from 'node:test';
import assert from 'node:assert/strict';

import { assertStore } from '../shared/store/index.js';

function record(id, overrides = {}) {
  return {
    v: 1,
    kind: 'copy',
    id,
    fileKey: 'vol:1/a',
    contentHash: 'a'.repeat(64),
    hashSource: 'measured',
    targetId: 'T',
    remotePath: 'x/a',
    publishedAt: 1,
    status: 'active',
    ...overrides,
  };
}

export function runStoreContract(label, factory) {
  test(`${label}: 形状完整`, async () => {
    const store = await factory();
    assertStore(store);
    assert.equal(typeof store.id, 'string');
    assert.ok(store.id);
  });

  test(`${label}: copies 追加后能读出，同 id 取最新`, async () => {
    const store = await factory();
    await store.copies.append({ targetId: 'T', records: [record('cp_1', { publishedAt: 1, status: 'active' })], at: 1 });
    await store.copies.append({ targetId: 'T', records: [record('cp_1', { publishedAt: 2, status: 'deleted' })], at: 2 });

    const { records } = await store.copies.read({ targetId: 'T' });
    assert.equal(records.length, 1);
    assert.equal(records[0].id, 'cp_1');
    assert.equal(records[0].status, 'deleted');
  });

  test(`${label}: copies 按 targetId 隔离，readAll 汇总`, async () => {
    const store = await factory();
    await store.copies.append({ targetId: 'T1', records: [record('cp_1')] });
    await store.copies.append({ targetId: 'T2', records: [record('cp_2')] });

    assert.deepEqual((await store.copies.read({ targetId: 'T1' })).records.map((r) => r.id), ['cp_1']);
    const all = await store.copies.readAll();
    assert.deepEqual(all.records.map((r) => r.id).sort(), ['cp_1', 'cp_2']);
  });

  test(`${label}: copies 重复提交同一批是收敛的`, async () => {
    const store = await factory();
    const batch = { targetId: 'T', records: [record('cp_1')], at: 1 };
    await store.copies.append(batch);
    await store.copies.append(batch);
    const { records } = await store.copies.read({ targetId: 'T' });
    assert.equal(records.length, 1);
  });

  test(`${label}: ufs bundle 同 id 后写覆盖`, async () => {
    const store = await factory();
    await store.ufs.appendBundle({ id: 'b1', type: 'dir', source: { kind: 'volume', volumeId: 'v1' }, year: '2026', hash: 'a'.repeat(64) }, { at: 1 });
    await store.ufs.appendBundle({ id: 'b1', type: 'dir', source: { kind: 'volume', volumeId: 'v1' }, year: '2026', hash: 'b'.repeat(64) }, { at: 2 });

    const { bundles } = await store.ufs.readBundles();
    assert.equal(bundles.length, 1);
    assert.equal(bundles[0].hash, 'b'.repeat(64));
  });

  test(`${label}: ufs 标签按时间重放，remove 清空`, async () => {
    const store = await factory();
    await store.ufs.appendTags({ bundleId: 'b1', events: [{ op: 'set', rel: 'a', tags: ['x'] }], at: 1 });
    await store.ufs.appendTags({ bundleId: 'b1', events: [{ op: 'set', rel: 'b', tags: ['y'] }], at: 2 });
    await store.ufs.appendTags({ bundleId: 'b1', events: [{ op: 'remove', rel: 'a' }], at: 3 });

    const { nodes } = await store.ufs.readTags({ bundleId: 'b1' });
    assert.equal(nodes.has('a'), false);
    assert.deepEqual(nodes.get('b').tags, ['y']);
    assert.equal(nodes.get('b').updatedAt, 2);
  });

  test(`${label}: fileList 可读写、可标记移除`, async () => {
    const store = await factory();
    assert.equal(await store.fileList.get('vol/1/a'), null);

    await store.fileList.put('vol/1/a', { path: 'vol/1/a', files: [{ path: 'x' }] });
    assert.deepEqual((await store.fileList.get('vol/1/a')).files, [{ path: 'x' }]);

    await store.fileList.markRemoved('vol/1/a', 9);
    const removed = await store.fileList.get('vol/1/a');
    assert.equal(removed.removed, true);
    assert.equal(removed.removedAt, 9);
    assert.deepEqual(removed.files, [{ path: 'x' }]);
  });

  test(`${label}: docs 读写，缺失返回 null`, async () => {
    const store = await factory();
    assert.equal(await store.docs.get('host-disks.v2'), null);
    await store.docs.put('host-disks.v2', { v: 2, volumes: [] });
    assert.deepEqual(await store.docs.get('host-disks.v2'), { v: 2, volumes: [] });
  });
}
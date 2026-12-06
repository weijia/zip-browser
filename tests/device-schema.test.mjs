// 设备身份域分层后的边界测试：
//   1) 兼容层 re-export 的是同一批函数，不是复制出来的第二份；
//   2) 形状层只认合法 kind，其余丢弃；
//   3) 只读索引能回答「这个卷在哪块盘」。

import test from 'node:test';
import assert from 'node:assert/strict';

const store = await import('../web/device-registry-store.js');
const schema = await import('../web/device-schema.js');
const indexes = await import('../web/device-indexes.js');
const write = await import('../web/device-store.js');

test('兼容层与三层导出的是同一批函数', () => {
  assert.equal(store.sanitizeRegistry, schema.sanitizeRegistry);
  assert.equal(store.diskIdKind, schema.diskIdKind);
  assert.equal(store.mappingBySerial, indexes.mappingBySerial);
  assert.equal(store.listDiskIdentities, indexes.listDiskIdentities);
  assert.equal(store.upsertDiskIdentity, write.upsertDiskIdentity);
  assert.equal(store.createDeviceRegistryStore, write.createDeviceRegistryStore);
  assert.equal(store.DATA_PATH, '/device-registry.json');
});

test('形状层：未知 kind 的别名被丢弃，合法 kind 保留来源与观测时间', () => {
  const out = schema.sanitizeRegistry({
    v: 1,
    updatedAt: '2026-12-06T00:00:00.000Z',
    devices: [{
      id: 'A401-6B8F',
      type: 'volume',
      primaryName: 'C:',
      aliases: [
        { value: 'A401-6B8F', kind: 'volumeId', source: 'dir-struct-gen' },
        { value: '\\\\?\\Volume{abc}\\', kind: 'volumeGuid', source: 'wmi' },
        { value: '210744807870', kind: 'serial', source: 'user', observedAt: '2026-12-01T00:00:00.000Z' },
      ],
      updatedAt: '2026-12-06T00:00:00.000Z',
    }],
  });
  assert.equal(out.devices.length, 1);
  const kinds = out.devices[0].aliases.map((a) => a.kind);
  assert.deepEqual(kinds, ['volumeId', 'serial'], '未登记的 kind 必须被丢掉');
  assert.equal(out.devices[0].aliases[1].observedAt, '2026-12-01T00:00:00.000Z');
});

test('形状层：SN 与 UUID 按值形态选 kind', () => {
  assert.equal(schema.diskIdKind('210744807870'), 'serial');
  assert.equal(schema.diskIdKind('0f8fad5b-d9cb-469f-a165-70867728950e'), 'diskUuid');
  assert.equal(schema.diskIdKind('  '), 'serial');
});

test('只读索引：卷能回到所属盘，盘能列出自己名下全部卷', () => {
  const registry = write.upsertDiskIdentity({}, {
    id: 'SN-DISK-0',
    serial: 'SN-DISK-0',
    model: 'WDC PC SN730',
    volumeIds: ['A401-6B8F', 'BEDE-7CA6'],
  });
  assert.equal(indexes.listDiskIdentities(registry).length, 1);
  assert.equal(indexes.diskOfVolume(registry, 'a401-6b8f'), 'SN-DISK-0', '大小写不应影响归属判断');
  assert.deepEqual(indexes.volumesOfDisk(registry, 'sn-disk-0'), ['A401-6B8F', 'BEDE-7CA6']);
  assert.equal(indexes.diskOfVolume(registry, '不存在的卷'), null, '归属未知就是 null，不能猜');
});

test('只读索引：多块盘各自归属互不串台', () => {
  let registry = write.upsertDiskIdentity({}, {
    id: 'SN-A', serial: 'SN-A', volumeIds: ['V-A1'],
  });
  registry = write.upsertDiskIdentity(registry, {
    id: 'SN-B', serial: 'SN-B', volumeIds: ['V-B1', 'V-B2'],
  });
  assert.equal(indexes.diskOfVolume(registry, 'V-A1'), 'SN-A');
  assert.equal(indexes.diskOfVolume(registry, 'V-B2'), 'SN-B');
  assert.equal(indexes.volumesOfDisk(registry, 'SN-B').length, 2);
});
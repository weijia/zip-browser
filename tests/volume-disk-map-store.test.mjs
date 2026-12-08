// 卷 → 磁盘人工指定：只测纯函数（normalize / serialize / key）。
// IO 在 tier-dashboard 里，按 storage-meta 同一套口径落到数据组，跑不了 Node 就不重复造桩。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeVolumeDiskMap,
  serializeVolumeDiskMap,
  volumeDiskKey,
  VOLUME_DISK_MAP_PATH,
} from '../web/volume-disk-map-store.js';

test('键只认 volumeId，不拿盘符或标签兜底', () => {
  assert.equal(volumeDiskKey({ volumeId: 'vol:BBBB-2222' }), 'vol:BBBB-2222');
  assert.equal(volumeDiskKey({ volumeId: 'BBBB-2222' }), 'vol:BBBB-2222');
  assert.equal(volumeDiskKey({ drive: 'C:', label: '系统盘' }), '', '没有 volumeId 就不配当键');
  assert.equal(VOLUME_DISK_MAP_PATH, 'host-disks/volume-disk-map.json');
});

test('条目必须有 SN / 盘 ID / 设备 ID 之一，坏条目整条丢掉', () => {
  const out = normalizeVolumeDiskMap({
    v: 1,
    items: {
      'vol:A': { serial: 'SN001', model: 'Samsung', hostname: 'LAPTOP', manual: false },
      'vol:B': { model: '只有型号' },
      'vol:C': null,
      'vol:D': { deviceId: '\\\\.\\PHYSICALDRIVE0', manual: true },
      '': { serial: 'SN-X' },
    },
  });
  assert.equal(out['vol:A'].serial, 'SN001');
  assert.equal(out['vol:A'].manual, false);
  assert.ok(!out['vol:B'], '没有身份字段就不算一块盘');
  assert.ok(!out['vol:C']);
  assert.equal(out['vol:D'].manual, true);
  assert.equal(Object.keys(out).length, 2);
});

test('序列化能读回同样的键，updatedAt 不参与身份', () => {
  const map = normalizeVolumeDiskMap({ 'vol:A': { serial: 'SN001', updatedAt: '2026-01-01' } });
  const text = serializeVolumeDiskMap(map);
  const parsed = JSON.parse(text);
  assert.equal(parsed.v, 1);
  assert.equal(parsed.items['vol:A'].serial, 'SN001');
  assert.deepEqual(normalizeVolumeDiskMap(parsed), map);
});

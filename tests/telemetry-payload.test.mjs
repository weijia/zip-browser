// 本机遥测上报：payload 形状必须与 cpp-daemon reporter 一致，
// 否则读取侧拼不出「主机 → 盘 → 卷」，页面上会多出一台主机。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildTelemetryPayload, readLocalIdentity, writeLocalIdentity } from '../server/hostinfo.js';

const UUID = '8694cae7-490c-4668-9fb8-929e7d82f80c';
const GB = 1024 ** 3;

function fakeTable() {
  return {
    disks: [
      { deviceId: '\\\\.\\PHYSICALDRIVE0', index: 0, model: 'WDC PC SN730', serial: '001B_448B_48B6_F5C2.', pnp: 'SCSI\\DISK&VEN_NVME', bus: 'SCSI', media: 'Fixed hard disk media', size: 512 * GB, caption: 'WDC PC SN730 SCSI Disk Device', status: 'OK', firmware: '11111000', parts: 2 },
      { deviceId: '\\\\.\\PHYSICALDRIVE2', index: 2, model: 'Hitachi HTS542512K9SA00', serial: '00000000000000000000', pnp: 'SCSI\\DISK&VEN_HITACHI', bus: 'SCSI', media: 'External hard disk media', size: 120 * GB, caption: 'Hitachi SCSI Disk Device', status: 'OK', firmware: '0000', parts: 3 },
    ],
    diskParts: [
      { disk: '\\\\.\\PHYSICALDRIVE0', partition: 'Disk #0, Partition #1' },
      { disk: '\\\\.\\PHYSICALDRIVE2', partition: 'Disk #2, Partition #1' },
      { disk: '\\\\.\\PHYSICALDRIVE2', partition: 'Disk #2, Partition #2' },
    ],
    partLogicals: [
      { partition: 'Disk #0, Partition #1', logical: 'C:' },
      { partition: 'Disk #2, Partition #1', logical: 'F:' },
      { partition: 'Disk #2, Partition #2', logical: 'G:' },
    ],
    logicals: [
      { id: 'C:', size: 476 * GB, free: 57 * GB, label: 'Windows', fs: 'NTFS' },
      { id: 'F:', size: 39 * GB, free: 19 * GB, label: '资料', fs: 'NTFS' },
      { id: 'G:', size: 39 * GB, free: null, label: 'vivi', fs: 'NTFS' },
    ],
    override: { 2: '080305BB2200WBCVZR5C' },
  };
}

test('buildTelemetryPayload：与 reporter 同字段名，盘/卷/映射齐全', () => {
  const payload = buildTelemetryPayload(fakeTable(), {
    uuid: UUID, name: 'vivi-new-laptop', hostname: 'LAPTOP-91PR81Q2',
    platformVersion: '10.0.26200', machine: 'x64',
  });
  assert.equal(payload.host_info.device_uuid, UUID);
  assert.equal(payload.host_info.device_name, 'vivi-new-laptop');
  assert.equal(payload.host_info.hostname, 'LAPTOP-91PR81Q2');
  assert.equal(payload.host_info.platform, 'Windows');
  assert.ok(payload.collection_time && payload.last_updated);

  assert.equal(payload.physical_disks.length, 2);
  const p0 = payload.physical_disks[0];
  assert.deepEqual(Object.keys(p0).sort(), [
    'Caption', 'DeviceID', 'FirmwareRevision', 'InterfaceType', 'MediaType',
    'Model', 'Partitions', 'SerialNumber', 'SizeGB', 'Status',
  ]);
  assert.equal(p0.SizeGB, 512);

  // 全零 SN 走 smartctl override，不能把 000000… 当成真 SN 上报出去。
  assert.equal(payload.physical_disks[1].SerialNumber, '080305BB2200WBCVZR5C');

  assert.equal(payload.logical_disks.length, 3);
  const c = payload.logical_disks[0];
  assert.deepEqual(Object.keys(c).sort(), [
    'DeviceID', 'DriveType', 'FileSystem', 'FreeSpaceGB', 'SizeGB',
    'UsagePercent', 'UsedSpaceGB', 'VolumeName',
  ]);
  assert.equal(c.SizeGB, 476);
  assert.equal(c.FreeSpaceGB, 57);
  assert.equal(c.UsedSpaceGB, 419);
  assert.equal(c.DriveType, 3);
  assert.equal(c.VolumeName, 'Windows');

  // 剩余读不到时不给假的 0：UsedSpaceGB / UsagePercent 必须为 null。
  const g = payload.logical_disks[2];
  assert.equal(g.FreeSpaceGB, null);
  assert.equal(g.UsedSpaceGB, null);
  assert.equal(g.UsagePercent, null);

  assert.equal(payload.disk_partition_mappings.length, 3);
  const hitachi = payload.disk_partition_mappings[1];
  assert.equal(hitachi.PhysicalDisk, '\\\\.\\PHYSICALDRIVE2');
  assert.equal(hitachi.PhysicalDiskSerial, '080305BB2200WBCVZR5C');
  assert.equal(hitachi.Partition, 'Disk #2, Partition #1');
  assert.equal(hitachi.LogicalDisk, 'F:');
  assert.equal(hitachi.VolumeName, '资料');
});

test('buildTelemetryPayload：空表不抛，输出空数组而不是 undefined', () => {
  const payload = buildTelemetryPayload(null, { uuid: UUID, name: 'x', hostname: 'h' });
  assert.deepEqual(payload.physical_disks, []);
  assert.deepEqual(payload.logical_disks, []);
  assert.deepEqual(payload.disk_partition_mappings, []);
  assert.equal(payload.host_info.device_uuid, UUID);
});

test('buildTelemetryPayload：映射缺盘时跳过，不编一个 PhysicalDisk', () => {
  const table = fakeTable();
  table.diskParts = table.diskParts.filter((l) => l.disk !== '\\\\.\\PHYSICALDRIVE2');
  const payload = buildTelemetryPayload(table, { uuid: UUID, name: 'x', hostname: 'h' });
  assert.equal(payload.disk_partition_mappings.length, 1);
  assert.equal(payload.disk_partition_mappings[0].LogicalDisk, 'C:');
});

test('buildTelemetryPayload：≥1 PiB 的虚拟盘占位卷不写进遥测（连映射一起丢）', () => {
  const table = fakeTable();
  const pib = 1024 ** 5; // 1 PiB
  table.logicals.push({ id: 'U:', size: pib, free: pib, label: 'ftp', fs: '' });
  table.diskParts.push({ disk: '\\\\.\\PHYSICALDRIVE1', partition: 'Disk #1, Partition #0' });
  table.partLogicals.push({ partition: 'Disk #1, Partition #0', logical: 'U:' });
  table.disks.push({ deviceId: '\\\\.\\PHYSICALDRIVE1', index: 1, model: 'FUSE', serial: 'WD-1', bus: 'SCSI', media: 'Fixed hard disk media', size: 2 * 1024 ** 5 });
  const payload = buildTelemetryPayload(table, { uuid: UUID, name: 'x', hostname: 'h' });
  assert.equal(payload.logical_disks.some((d) => d.DeviceID === 'U:'), false);
  assert.equal(payload.disk_partition_mappings.some((m) => m.LogicalDisk === 'U:'), false);
  assert.equal(payload.logical_disks.length, 3);
});

test('本机身份：往返、缺文件回退、非法 uuid 拒绝', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zb-identity-'));
  const file = path.join(dir, 'local-identity.json');
  process.env.ZB_LOCAL_IDENTITY = file;
  try {
    assert.deepEqual(readLocalIdentity(), { uuid: '', name: '', at: '' });
    const saved = writeLocalIdentity({ uuid: UUID, name: 'vivi-new-laptop' });
    assert.equal(saved.uuid, UUID);
    assert.equal(saved.name, 'vivi-new-laptop');
    assert.equal(readLocalIdentity().uuid, UUID);
    assert.equal(readLocalIdentity().name, 'vivi-new-laptop');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(raw.uuid, UUID);
    assert.throws(() => writeLocalIdentity({ uuid: 'f7c5b9f3', name: 'x' }), /36 位 UUID/);
    // 失败不能把已有值写坏
    assert.equal(readLocalIdentity().uuid, UUID);
  } finally {
    delete process.env.ZB_LOCAL_IDENTITY;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

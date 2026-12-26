import test from 'node:test';
import assert from 'node:assert/strict';

const off = await import('../web/telemetry-offline.js');
const ufs = await import('../web/ufs-nodes-reader.js');
const merge = await import('../web/host-disk-merge.js');

const UUID = '8694cae7-490c-4668-9fb8-929e7d82f80c';

const doc = ({ disks = [], volumes = [], maps = [], at = '2026-12-01T10:00:00.000Z', uuid = UUID } = {}) => ({
  host_info: { device_uuid: uuid, device_name: 'vivi-new-laptop', hostname: 'LAPTOP-91PR81Q2' },
  collection_time: at,
  last_updated: at,
  physical_disks: disks,
  logical_disks: volumes,
  disk_partition_mappings: maps,
});

const disk = (sn, model = 'Model') => ({ DeviceID: `\\\\.\\PHYSICALDRIVE-${sn}`, SerialNumber: sn, Model: model, SizeGB: 40 });
const vol = (id, size = 40, free = 20) => ({
  DeviceID: id, VolumeName: '资料', FileSystem: 'NTFS',
  SizeGB: size, FreeSpaceGB: free, UsedSpaceGB: size - free, UsagePercent: 50, DriveType: 3,
});
const map = (sn, id) => ({
  PhysicalDisk: `\\\\.\\PHYSICALDRIVE-${sn}`, PhysicalDiskSerial: sn,
  Partition: `Disk #${sn}, Partition #1`, LogicalDisk: id, VolumeName: '资料',
});

test('mergeTelemetryKeepingOffline：本次采到的条目一律标在线', () => {
  const { doc: out } = off.mergeTelemetryKeepingOffline(null, doc({
    disks: [disk('SN-A')], volumes: [vol('F:')], maps: [map('SN-A', 'F:')],
  }), { now: '2026-12-14T08:00:00.000Z' });
  for (const entry of [...out.physical_disks, ...out.logical_disks, ...out.disk_partition_mappings]) {
    assert.equal(entry.Online, true);
    assert.equal(entry.LastSeenAt, '2026-12-14T08:00:00.000Z');
    assert.equal(entry.OfflineSince, undefined);
  }
});

test('mergeTelemetryKeepingOffline：这次没采到的盘/卷/映射保留并标离线，容量还是旧值', () => {
  const previous = doc({
    disks: [disk('SN-A'), disk('SN-B')],
    volumes: [vol('F:'), vol('G:', 20, 5)],
    maps: [map('SN-A', 'F:'), map('SN-B', 'G:')],
    at: '2026-12-10T00:00:00.000Z',
  });
  const current = doc({ disks: [disk('SN-A')], volumes: [vol('F:')], maps: [map('SN-A', 'F:')] });
  const { doc: out, kept } = off.mergeTelemetryKeepingOffline(previous, current, { now: '2026-12-14T08:00:00.000Z' });

  assert.equal(out.physical_disks.length, 2);
  assert.equal(out.logical_disks.length, 2);
  assert.equal(out.disk_partition_mappings.length, 2);
  assert.deepEqual(kept, { disks: 1, volumes: 1, mappings: 1 });

  const goneDisk = out.physical_disks.find((d) => d.SerialNumber === 'SN-B');
  assert.equal(goneDisk.Online, false);
  assert.equal(goneDisk.LastSeenAt, '2026-12-10T00:00:00.000Z', 'LastSeenAt 沿用上一份的采集时间');
  assert.equal(goneDisk.OfflineSince, '2026-12-14T08:00:00.000Z');

  const goneVol = out.logical_disks.find((v) => v.DeviceID === 'G:');
  assert.equal(goneVol.Online, false);
  assert.equal(goneVol.SizeGB, 20, '容量保留最后一次读到的值，不能被清空');
  assert.equal(goneVol.FreeSpaceGB, 5);

  // 在线条目排在前面，离线条目跟在后面。
  assert.equal(out.logical_disks[0].DeviceID, 'F:');
});

test('mergeTelemetryKeepingOffline：盘回来了就恢复在线并清掉 OfflineSince', () => {
  const previous = doc({
    disks: [disk('SN-A'), disk('SN-B')],
    volumes: [vol('F:'), vol('G:')],
    maps: [map('SN-A', 'F:'), map('SN-B', 'G:')],
    at: '2026-12-10T00:00:00.000Z',
  });
  const offlineDoc = off.mergeTelemetryKeepingOffline(previous, doc({ disks: [disk('SN-A')], volumes: [vol('F:')], maps: [map('SN-A', 'F:')] }), {
    now: '2026-12-11T00:00:00.000Z',
  }).doc;
  assert.equal(offlineDoc.logical_disks.find((v) => v.DeviceID === 'G:').OfflineSince, '2026-12-11T00:00:00.000Z');

  const { doc: back, revived } = off.mergeTelemetryKeepingOffline(offlineDoc, doc({
    disks: [disk('SN-A'), disk('SN-B')],
    volumes: [vol('F:'), vol('G:')],
    maps: [map('SN-A', 'F:'), map('SN-B', 'G:')],
  }), { now: '2026-12-14T08:00:00.000Z' });

  const restored = back.logical_disks.find((v) => v.DeviceID === 'G:');
  assert.equal(restored.Online, true);
  assert.equal(restored.OfflineSince, undefined);
  assert.equal(restored.LastSeenAt, '2026-12-14T08:00:00.000Z');
  assert.equal(revived, 3, '一盘一卷一条映射重新出现');
  assert.deepEqual(off.countOffline(back), { disks: 0, volumes: 0, mappings: 0 });
});

test('mergeTelemetryKeepingOffline：不同 device_uuid 的文档绝不合并（会把别人的盘搬过来）', () => {
  const previous = doc({ disks: [disk('SN-OTHER')], volumes: [vol('Z:')], uuid: '21981675-113e-4a4c-831f-7846e1161985' });
  const current = doc({ disks: [disk('SN-A')], volumes: [vol('F:')] });
  const res = off.mergeTelemetryKeepingOffline(previous, current, { now: '2026-12-14T08:00:00.000Z' });
  assert.equal(res.uuidMismatch, true);
  assert.equal(res.doc.physical_disks.length, 1);
  assert.equal(res.doc.logical_disks.length, 1);
  assert.deepEqual(res.kept, { disks: 0, volumes: 0, mappings: 0 });
});

test('mergeTelemetryKeepingOffline：别的写端写进去的字段不会被我们的上报抹掉', () => {
  // 同一份 ufs-nodes/{uuid}_disks.json 有多个写端（cpp-daemon / home_cloud）。
  // 我们不认识它们加的顶层字段（这里用 mounts 与 smart_summary 代表），
  // 整份覆盖时也必须原样留着，只把我们自己产出的字段换成这次的。
  const previous = {
    ...doc({ disks: [disk('SN-A')], volumes: [vol('F:')], at: '2026-12-10T00:00:00.000Z' }),
    mounts: [{ letter: 'F:', volumeId: 'A47A-8033', mt: '/Volumes/F' }],
    smart_summary: { 'SN-A': { health: 'OK' } },
    host_info: { ...doc({}).host_info, lan_ip: '192.168.1.26' },
  };
  const current = doc({ disks: [disk('SN-A')], volumes: [vol('F:', 99, 1)], at: '2026-12-14T08:00:00.000Z' });
  const { doc: out } = off.mergeTelemetryKeepingOffline(previous, current, { now: '2026-12-14T08:00:00.000Z' });
  assert.deepEqual(out.mounts, [{ letter: 'F:', volumeId: 'A47A-8033', mt: '/Volumes/F' }]);
  assert.deepEqual(out.smart_summary, { 'SN-A': { health: 'OK' } });
  assert.equal(out.host_info.lan_ip, '192.168.1.26', '别的写端写的身份字段要留着');
  assert.equal(out.logical_disks[0].SizeGB, 99, '容量这类我们自己产出的字段用本次的值');
  assert.equal(out.last_updated, '2026-12-14T08:00:00.000Z');
});

test('mergeTelemetryKeepingOffline：uuid 不一致时连别的写端字段也不许继承', () => {
  const previous = {
    ...doc({ disks: [disk('SN-OTHER')], volumes: [vol('Z:')], uuid: '21981675-113e-4a4c-831f-7846e1161985' }),
    mounts: [{ letter: 'Z:', volumeId: 'BEDE-7CA6' }],
  };
  const { doc: out } = off.mergeTelemetryKeepingOffline(previous, doc({ volumes: [vol('F:')] }), {
    now: '2026-12-14T08:00:00.000Z',
  });
  assert.equal(out.mounts, undefined, '别人的 mounts 搬过来就是串主机');
  assert.equal(out.host_info.device_uuid, UUID);
});

test('mergeTelemetryKeepingOffline：同一块盘的 SN 写法不同（WMI 与真实 SN）不算两块盘', () => {
  // cpp-daemon 用 DeviceIoControl 取到的真实 SN，zip-browser 用 WMI 的 SN：
  // 两者 DeviceID 相同，就必须是同一块盘，否则页面上会多一块「离线幽灵盘」。
  const previous = doc({ disks: [{ ...disk('210744807870'), DeviceID: '\\\\.\\PHYSICALDRIVE0' }] });
  const current = doc({ disks: [{ ...disk('001B_448B_48B6_F5C2.'), DeviceID: '\\\\.\\PHYSICALDRIVE0' }] });
  const { doc: out, kept } = off.mergeTelemetryKeepingOffline(previous, current, { now: '2026-12-14T08:00:00.000Z' });
  assert.equal(out.physical_disks.length, 1, '同一 DeviceID 只留一条');
  assert.equal(out.physical_disks[0].SerialNumber, '001B_448B_48B6_F5C2.');
  assert.equal(out.physical_disks[0].Online, true);
  assert.deepEqual(kept, { disks: 0, volumes: 0, mappings: 0 });
});

test('mergeTelemetryKeepingOffline：全 0 的 SN 不当身份', () => {
  const a = doc({ disks: [{ DeviceID: '\\\\.\\PHYSICALDRIVE1', SerialNumber: '00000000000000000000' }] });
  const b = doc({ disks: [{ DeviceID: '\\\\.\\PHYSICALDRIVE1', SerialNumber: '00000000000000000000' }] });
  const { doc: out } = off.mergeTelemetryKeepingOffline(a, b);
  assert.equal(out.physical_disks.length, 1);
});

test('mergeTelemetryKeepingOffline：本次 SN 是全 0 时沿用上一份的真 SN', () => {
  const previous = doc({ disks: [{ ...disk('WD-WCAZAK926835'), DeviceID: '\\\\.\\PHYSICALDRIVE1' }] });
  const current = doc({ disks: [{ ...disk('00000000000000000000'), DeviceID: '\\\\.\\PHYSICALDRIVE1' }] });
  const { doc: out } = off.mergeTelemetryKeepingOffline(previous, current, { now: '2026-12-14T08:00:00.000Z' });
  assert.equal(out.physical_disks[0].SerialNumber, 'WD-WCAZAK926835', '真 SN 不能被全 0 覆盖');
});

test('mergeTelemetryKeepingOffline：≥1 PiB 的虚拟占位卷不进遥测，上一份残留的也清掉', () => {
  const previous = doc({
    disks: [disk('SN-A')],
    volumes: [vol('F:'), { ...vol('U:', 1048576, 1048576) }],
    maps: [map('SN-A', 'F:'), map('SN-A', 'U:')],
  });
  const current = doc({ disks: [disk('SN-A')], volumes: [vol('F:')], maps: [map('SN-A', 'F:')] });
  const { doc: out, kept } = off.mergeTelemetryKeepingOffline(previous, current, { now: '2026-12-14T08:00:00.000Z' });
  assert.deepEqual(out.logical_disks.map((v) => v.DeviceID), ['F:']);
  assert.deepEqual(out.disk_partition_mappings.map((m) => m.LogicalDisk), ['F:']);
  assert.equal(kept.volumes, 0, '虚拟卷不算「离线保留」');
});

test('countOffline：按盘/卷/映射分别数', () => {
  const d = doc({
    disks: [disk('SN-A'), { ...disk('SN-B'), Online: false }],
    volumes: [vol('F:'), { ...vol('G:'), Online: false }, { ...vol('H:'), Online: false }],
    maps: [{ ...map('SN-B', 'G:'), Online: false }],
  });
  assert.deepEqual(off.countOffline(d), { disks: 1, volumes: 2, mappings: 1 });
});

test('读端：normalizeUfsNodes 把 Online:false 的卷/盘标成离线，老文档按在线', () => {
  const stale = doc({
    disks: [{ ...disk('SN-A'), Online: false, LastSeenAt: '2026-12-10T00:00:00.000Z' }],
    volumes: [{ ...vol('F:'), Online: false, LastSeenAt: '2026-12-10T00:00:00.000Z', OfflineSince: '2026-12-14T00:00:00.000Z' }],
    maps: [map('SN-A', 'F:')],
  });
  const legacy = doc({ disks: [disk('SN-A')], volumes: [vol('F:')], maps: [map('SN-A', 'F:')] });

  const staleHost = ufs.normalizeUfsNodes([stale]).hosts[0];
  assert.equal(staleHost.disks[0].online, false);
  assert.equal(staleHost.disks[0].lastSeenAt, '2026-12-10T00:00:00.000Z');
  assert.equal(staleHost.disks[0].logicalDisks[0].online, false);
  assert.equal(staleHost.disks[0].logicalDisks[0].offlineSince, '2026-12-14T00:00:00.000Z');

  const legacyHost = ufs.normalizeUfsNodes([legacy]).hosts[0];
  assert.equal(legacyHost.disks[0].online, true, '没有 Online 字段的旧文档按在线处理');
  assert.equal(legacyHost.disks[0].logicalDisks[0].online, true);
});

test('归并：离线标记跟着卷进 rows，可以一路走到写回的 v2 文档', () => {
  const detail = doc({
    disks: [{ ...disk('SN-A'), Online: false }],
    volumes: [{ ...vol('F:'), Online: false, LastSeenAt: '2026-12-10T00:00:00.000Z' }],
    maps: [map('SN-A', 'F:')],
  });
  const { hosts } = ufs.normalizeUfsNodes([detail]);
  const result = merge.mergeHostsWithVolumes(hosts, [{
    volumeId: 'vol-F', drive: 'F:', sourceHost: 'LAPTOP-91PR81Q2', backend: 'local',
  }], [], [], [], null);
  const row = result.rows[0];
  assert.equal(row.telemetry.online, false);
  assert.equal(row.telemetry.lastSeenAt, '2026-12-10T00:00:00.000Z');
  assert.equal(row.telemetry.diskOnline, false);

  const out = merge.buildHostDiskDocument(result, 'test');
  assert.equal(out.volumes[0].telemetry.online, false);
  assert.equal(out.hosts[0].disks[0].online, false, '盘级离线标记也要写进 v2 文档');
  assert.equal(out.hosts[0].disks[0].logicalDisks[0].online, false);
});
// 真实事故：某次整份重写把 disk_partition_mappings 写成了单个对象（只有 C:），
// 之后每次合并都按「上一份没有映射」处理，离线卷的映射全被当成孤儿丢掉，
// 页面上的外置盘只剩「容量未知」。
test('映射被写成对象时：读端仍能拼出盘上各卷，合并不再把离线映射丢掉', () => {
  const objectForm = doc({
    disks: [disk('SN-A')],
    volumes: [vol('C:', 100, 10)],
  });
  objectForm.disk_partition_mappings = { 0: map('SN-A', 'C:') };

  // 读端：对象形式也要认出这条映射（否则这块盘一个卷都没有 → 容量未知）
  const { hosts } = ufs.normalizeUfsNodes([objectForm]);
  const disks = hosts[0].disks || [];
  assert.equal(disks.length, 1);
  assert.equal(disks[0].logicalDisks.length, 1, '对象形式的映射要还原成一条');
  assert.equal(disks[0].logicalDisks[0].sizeGB, 100);

  // 写端：上一份是对象形式时，合并后必须是数组，且本次没采到的卷仍保留
  const previous = doc({ disks: [disk('SN-A'), disk('SN-B')], volumes: [vol('C:', 100, 10), vol('D:', 200, 0)], at: '2026-12-10T00:00:00.000Z' });
  previous.disk_partition_mappings = { 0: map('SN-A', 'C:'), 1: map('SN-B', 'D:') };
  const current = doc({ disks: [disk('SN-A')], volumes: [vol('C:', 100, 10)], maps: [map('SN-A', 'C:')] });
  const { doc: out } = off.mergeTelemetryKeepingOffline(previous, current, { now: '2026-12-14T08:00:00.000Z' });
  assert.ok(Array.isArray(out.disk_partition_mappings), '写回去的一律是数组');
  const letters = out.disk_partition_mappings.map((m) => m.LogicalDisk).sort();
  assert.deepEqual(letters, ['C:', 'D:'], '离线卷的映射要跟着卷一起留下');
});
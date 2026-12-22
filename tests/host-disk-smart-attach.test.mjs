import test from 'node:test';
import assert from 'node:assert/strict';

const ufs = await import('../web/ufs-nodes-reader.js');
const merge = await import('../web/host-disk-merge.js');
const reg = await import('../web/device-registry-store.js');

// 三个写端的标识不是同一套（my-data/docs/formats/host-disk-info-format.md §3.6）：
// SMART 用 home_cloud 的 host_uuid + 厂商 SN；明细用 daemon 的 device_uuid + WMI 值。
const DETAIL_UUID = 'ca83d565-2060-436e-a907-02910b06256b';
const SMART_UUID = 'b9532d8a-b334-478c-9dbd-68305c13e1a8';
const WMI_SN = '3333_4A31_4A58_9326_0025_3859_0000_0001.';
const VENDOR_SN = 'S33JNY1J589326';

const detail = {
  host_info: { device_uuid: DETAIL_UUID, device_name: 'surface', hostname: 'RICHARD' },
  physical_disks: [{ DeviceID: '\\\\.\\PHYSICALDRIVE0', SerialNumber: WMI_SN, Model: 'SAMSUNG KUS030202M-B000' }],
  logical_disks: [{ DeviceID: 'C:', VolumeName: 'OS', FileSystem: 'NTFS', SizeGB: 158.21, DriveType: 3 }],
  disk_partition_mappings: [{ PhysicalDisk: '\\\\.\\PHYSICALDRIVE0', PhysicalDiskSerial: WMI_SN, LogicalDisk: 'C:' }],
};
const smart = {
  type: 'disk',
  uuid: 'f0e0d0c0-b0a0-9090-8070-605040302010',
  serial: VENDOR_SN,
  host_uuid: SMART_UUID,
  host_name: 'surface pro5',
  model: 'SAMSUNG KUS030202M-B000',
  capacity: '256 GB',
  interface: 'NVMe',
  firmware: 'GXA7',
  temperature: 41,
  health: 'PASS',
};
const heartbeat = { uuid: DETAIL_UUID, name: 'surface', last_access: Date.now() };

test('normalizeUfsNodes：只有 SMART、没有明细/心跳时不再造「幽灵主机」', () => {
  const { hosts, smartDisks } = ufs.normalizeUfsNodes([smart]);
  assert.equal(hosts.length, 0, 'SMART 的 host_uuid 不属于主机来源，不能拿它造主机');
  assert.equal(smartDisks.length, 1);
  assert.equal(smartDisks[0].serial, VENDOR_SN);
  assert.equal(smartDisks[0].hostUuid, SMART_UUID);
  assert.equal(smartDisks[0].hostName, 'surface pro5');
});

test('normalizeUfsNodes：SN 一字不差的 SMART 仍然就地补到明细主机上，不进 smartDisks', () => {
  const raws = [detail, heartbeat, { ...smart, serial: WMI_SN }];
  const { hosts, smartDisks } = ufs.normalizeUfsNodes(raws);
  assert.equal(hosts.length, 1);
  assert.equal(smartDisks.length, 0, '已经补上的不该再交出去一次');
  const disk = hosts[0].disks[0];
  assert.equal(disk.serial, WMI_SN);
  assert.equal(disk.hasSmart, true);
  assert.equal(disk.temperature, 41);
  assert.equal(disk.health, 'PASS');
});

test('merge：SMART 的 SN 与 WMI 写法不同，用磁盘别名认到同一块盘，不新增主机', () => {
  const raws = [detail, heartbeat, smart];
  const { hosts, smartDisks } = ufs.normalizeUfsNodes(raws);
  assert.equal(hosts.length, 1, '明细那台机');
  assert.equal(hosts[0].disks[0].hasSmart, false, 'SN 不同，读取端不该硬配');
  assert.equal(smartDisks.length, 1);

  const registry = reg.upsertDiskAlias(reg.emptyRegistry(), { canonicalId: WMI_SN, aliasId: VENDOR_SN });
  const m = merge.mergeHostsWithVolumes(
    hosts, [],
    undefined,
    reg.hostAliasIndex(registry),
    reg.diskAliasIndex(registry),
    null,
    { smartDisks },
  );
  assert.equal(m.stats.hosts, 1, '不许因为 SMART 多出一台主机');
  assert.equal(m.stats.smartHosts, 0);
  // 属性补在归并后的主机视图上（v2 文档只落 serial/model/health/temperature 这几个字段）
  assert.equal(m.hosts[0].disks[0].firmware, 'GXA7');
  assert.equal(m.hosts[0].disks[0].capacity, '256 GB');
  assert.equal(m.hosts[0].disks[0].interfaceType, 'NVMe');
  const tree = merge.buildHostTree(m);
  assert.equal(tree.hosts[0].disks.length, 1, '一块盘两个写法要合成一块');
  const disk = tree.hosts[0].disks[0];
  assert.equal(disk.diskId, WMI_SN);
  assert.equal(disk.hasSmart, true);
  assert.equal(disk.temperature, 41);
  assert.equal(disk.health, 'PASS');
  assert.ok(disk.aliasIds.includes(VENDOR_SN));
});

test('merge：SMART 的 host_uuid 是某台机的别名时挂到那台机，而不是自己建一台', () => {
  const raws = [detail, heartbeat, smart];
  const { hosts, smartDisks } = ufs.normalizeUfsNodes(raws);
  const registry = reg.upsertHostAlias(reg.emptyRegistry(), {
    canonicalUuid: DETAIL_UUID, aliasUuid: SMART_UUID, hostname: 'RICHARD',
  });
  const m = merge.mergeHostsWithVolumes(
    hosts, [],
    undefined,
    reg.hostAliasIndex(registry),
    reg.diskAliasIndex(registry),
    null,
    { smartDisks, hostLabel: (id) => reg.hostLabelIndex(registry).get(String(id).toLowerCase()) || null },
  );
  assert.equal(m.stats.hosts, 1);
  assert.equal(m.stats.smartHosts, 0);
  const tree = merge.buildHostTree(m);
  assert.equal(tree.hosts[0].disks.length, 2, 'SMART 那块盘挂到这唯一一台机下');
  const smartDisk = tree.hosts[0].disks.find((d) => d.serial === VENDOR_SN);
  assert.ok(smartDisk, 'SMART 盘要以它自己的 SN 出现');
  assert.equal(smartDisk.hasSmart, true);
});

test('merge：谁都不认识的 SMART 用 host_name 建一台「只有盘」的主机，名字不是 (无名)', () => {
  const { hosts, smartDisks } = ufs.normalizeUfsNodes([smart]);
  const m = merge.mergeHostsWithVolumes(hosts, [], undefined, undefined, undefined, null, { smartDisks });
  assert.equal(m.stats.hosts, 1);
  assert.equal(m.stats.smartHosts, 1);
  const tree = merge.buildHostTree(m);
  assert.equal(tree.hosts[0].deviceName, 'surface pro5');
  assert.equal(tree.hosts[0].disks.length, 1);
  assert.equal(tree.hosts[0].disks[0].health, 'PASS');
});

test('merge：注册表给了别名时，只有 SMART 的主机用注册表里的显示名', () => {
  const { hosts, smartDisks } = ufs.normalizeUfsNodes([smart]);
  const registry = reg.upsertHostAlias(reg.emptyRegistry(), {
    canonicalUuid: '17208145-1074-4696-a572-ec95026e1073',
    aliasUuid: SMART_UUID,
    primaryName: 'vivi-old-desktop',
  });
  const labels = reg.hostLabelIndex(registry);
  const m = merge.mergeHostsWithVolumes(
    hosts, [],
    undefined,
    reg.hostAliasIndex(registry),
    reg.diskAliasIndex(registry),
    null,
    { smartDisks, hostLabel: (id) => labels.get(String(id).toLowerCase()) || null },
  );
  const tree = merge.buildHostTree(m);
  assert.equal(tree.hosts[0].deviceUuid, '17208145-1074-4696-a572-ec95026e1073');
  assert.equal(tree.hosts[0].deviceName, 'vivi-old-desktop', '注册表里的名字优先于 SMART 的 host_name');
});

test('localMountsFromRegistry：按主机名从注册表算本机盘符，大小写不敏感', () => {
  let r = reg.upsertLocalMounts(reg.emptyRegistry(), {
    hostname: 'RICHARD',
    deviceUuid: DETAIL_UUID,
    volumes: [
      { volumeId: 'BEDE-7CA6', drive: 'C' },
      { volumeId: '4f7c29f5-10e9-4468-8c8f-352e2a49eb0e', drive: 'D' },
    ],
  });
  assert.deepEqual(reg.localMountsFromRegistry(r, 'richard'), {
    host: 'richard',
    volumes: { C: 'BEDE-7CA6', D: '4f7c29f5-10e9-4468-8c8f-352e2a49eb0e' },
  });
  assert.equal(reg.localMountsFromRegistry(r, 'OTHER-PC'), null, '别的机器名算不出本机盘符');
  assert.equal(reg.localMountsFromRegistry(reg.emptyRegistry(), 'RICHARD'), null);
  assert.equal(reg.localMountsFromRegistry(r, ''), null);
});

test('upsertLocalMounts：建 host 实体 + 盘符别名，重复调用幂等且不改身份型别名', () => {
  const input = {
    hostname: 'RICHARD',
    deviceUuid: DETAIL_UUID,
    hostLabel: 'surface',
    volumes: [{ volumeId: 'BEDE-7CA6', drive: 'C', serial: WMI_SN }],
  };
  const once = reg.upsertLocalMounts(reg.emptyRegistry(), input);
  const twice = reg.upsertLocalMounts(once, input);
  assert.equal(twice.devices.length, once.devices.length, '重复登记不该多出实体');
  const host = twice.devices.find((d) => d.type === 'host');
  assert.equal(host.id, DETAIL_UUID);
  assert.equal(host.primaryName, 'surface');
  assert.ok(host.aliases.some((a) => a.kind === 'deviceUuid' && a.value === DETAIL_UUID));
  assert.ok(host.aliases.some((a) => a.kind === 'hostname' && a.value === 'RICHARD'));
  assert.deepEqual(host.links.hostnames, ['RICHARD']);
  const vol = twice.devices.find((d) => d.type === 'volume');
  assert.equal(vol.aliases.find((a) => a.kind === 'driveLetter').value, 'C');
  assert.equal(vol.aliases.find((a) => a.kind === 'serial').value, WMI_SN);

  // 盘符换了（同一块盘改挂到 E:）跟着更新；serial 不被覆盖成空
  const moved = reg.upsertLocalMounts(twice, { ...input, volumes: [{ volumeId: 'BEDE-7CA6', drive: 'E' }] });
  const vol2 = moved.devices.find((d) => d.type === 'volume');
  assert.equal(vol2.aliases.find((a) => a.kind === 'driveLetter').value, 'E');
  assert.equal(vol2.aliases.find((a) => a.kind === 'serial').value, WMI_SN, '身份型别名只补不改');
});

test('upsertLocalMounts：多个主机别名的卷不互相顶掉，driveLetter / drive 两种写法都认', () => {
  const base = reg.upsertLocalMounts(reg.emptyRegistry(), {
    hostname: 'RICHARD',
    hostnames: ['RICHARD', 'surface pro5'],
    deviceUuid: DETAIL_UUID,
    volumes: [{ volumeId: 'BEDE-7CA6', drive: 'C', serial: WMI_SN }],
  });
  // 第二台机的别名也认得这个卷：追加别名，不能把 RICHARD 那条改成 surface pro5
  const extra = reg.upsertLocalMounts(base, {
    hostname: 'RICHARD',
    hostnames: ['RICHARD', 'surface pro5'],
    deviceUuid: DETAIL_UUID,
    volumes: [{ volumeId: 'BEDE-7CA6', driveLetter: 'E' }],
  });
  const vol = extra.devices.find((d) => d.type === 'volume');
  const hostnames = vol.aliases.filter((a) => a.kind === 'hostname').map((a) => a.value).sort();
  assert.deepEqual(hostnames, ['RICHARD', 'surface pro5'], '主机名是别名，多个并存');
  assert.equal(vol.aliases.find((a) => a.kind === 'driveLetter').value, 'E', 'driveLetter 写法也要被认出并更新');
  assert.equal(vol.aliases.find((a) => a.kind === 'serial').value, WMI_SN);
});

test('upsertLocalMounts：注册表里已有该 device_uuid 的别名时沿用那条规范 id', () => {
  const seeded = reg.upsertHostAlias(reg.emptyRegistry(), {
    canonicalUuid: '17208145-1074-4696-a572-ec95026e1073',
    aliasUuid: DETAIL_UUID,
    primaryName: 'vivi-old-desktop',
  });
  const r = reg.upsertLocalMounts(seeded, { hostname: 'RICHARD', deviceUuid: DETAIL_UUID, volumes: [] });
  const hosts = r.devices.filter((d) => d.type === 'host');
  assert.equal(hosts.length, 1, '不该为同一台机再建一个 host 实体');
  assert.equal(hosts[0].id, '17208145-1074-4696-a572-ec95026e1073');
});
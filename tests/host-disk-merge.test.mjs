import test from 'node:test';
import assert from 'node:assert/strict';

const ufs = await import('../web/ufs-nodes-reader.js');
const merge = await import('../web/host-disk-merge.js');

const detail = (uuid, hostname) => ({
  host_info: { device_uuid: uuid, device_name: hostname, hostname, platform: 'Windows' },
  physical_disks: [
    { DeviceID: '\\\\.\\PHYSICALDRIVE0', SerialNumber: 'SNR1234567890', Model: 'SSD-X', SizeGB: 512, FirmwareRevision: '1.0' },
  ],
  logical_disks: [
    { DeviceID: 'C:', VolumeName: 'System', FileSystem: 'NTFS', SizeGB: 500, FreeSpaceGB: 200, UsedSpaceGB: 300, UsagePercent: 60, DriveType: 3 },
    { DeviceID: 'D:', VolumeName: 'Data', FileSystem: 'NTFS', SizeGB: 1000, FreeSpaceGB: 400, UsedSpaceGB: 600, UsagePercent: 60, DriveType: 3 },
  ],
  disk_partition_mappings: [
    { PhysicalDisk: '\\\\.\\PHYSICALDRIVE0', PhysicalDiskSerial: 'SNR1234567890', Partition: 'Disk #0, Partition #1', LogicalDisk: 'C:', VolumeName: 'System' },
    { PhysicalDisk: '\\\\.\\PHYSICALDRIVE0', PhysicalDiskSerial: 'SNR1234567890', Partition: 'Disk #0, Partition #2', LogicalDisk: 'D:', VolumeName: 'Data' },
  ],
});

test('decodeFileText：RS readFile 返回 Uint8Array 时按 UTF-8 解码，中文不乱码', async () => {
  const bytes = new TextEncoder().encode('{"host_info":{"device_name":"笔记本"}}');
  const text = await ufs.decodeFileText(bytes);
  assert.equal(text, '{"host_info":{"device_name":"笔记本"}}');
  assert.equal(JSON.parse(text).host_info.device_name, '笔记本');
  assert.equal(await ufs.decodeFileText(new Uint8Array(bytes.buffer, 0, bytes.length).subarray(0)), text);
});

test('normalizeUfsNodes：同 UUID 的 node-control 不能把 detail 主机过滤掉', () => {
  const uuid = '8694cae7-490c-4668-9fb8-929e7d82f80c';
  const raws = [
    { uuid, name: 'vivi-new-laptop', capabilities: {}, inbox: {}, last_access: Date.now(), local_ip: '192.168.1.20' },
    {
      host_info: { device_uuid: uuid, device_name: 'vivi-new-laptop', hostname: 'LAPTOP-91PR81Q2' },
      physical_disks: [{ SerialNumber: '001B_448B_48B6_F5C2.', Model: 'WDC PC SN730 SDBQNTY-512G-1001' }],
      logical_disks: [],
      disk_partition_mappings: [],
    },
  ];
  const { hosts, controlCount } = ufs.normalizeUfsNodes(raws);
  assert.equal(controlCount, 1);
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0].uuid, uuid);
  assert.equal(hosts[0].hostname, 'LAPTOP-91PR81Q2');
  assert.equal(hosts[0].online, true, 'node-control 里的 last_access 也应算出在线状态');
  assert.equal(hosts[0].localIp, '192.168.1.20');
  assert.equal(hosts[0].disks[0].serial, '001B_448B_48B6_F5C2.');
});

test('classifyUfsNodes：按最具体优先分类四类', () => {
  const raws = [
    { type: 'disk', serial: 'S1', host_uuid: 'u1' },
    detail('u1', 'PC-1'),
    { uuid: 'u2', capabilities: {}, inbox: {} },
    { uuid: 'u1', name: 'PC-1', last_access: Date.now() },
  ];
  const kinds = ufs.classifyUfsNodes(raws).map((x) => x.kind);
  assert.deepEqual(kinds, ['disk', 'detail', 'node-control', 'heartbeat']);
});

test('normalizeUfsNodes：映射表只写了在线盘时，离线盘靠 logical_disks 自带的 PhysicalDiskSerial 也能认出卷与容量', () => {
  // 2026-12-26 13:14 那份本机上报：disk_partition_mappings 只剩 C: 一条（写端只给在线盘写映射），
  // 但 logical_disks 里 E:/D:/I: 各自带着 PhysicalDiskSerial。按映射取会让整块 WD 盘「容量未知」。
  const raw = {
    host_info: { device_uuid: 'u1', hostname: 'PC-1' },
    physical_disks: [
      { DeviceID: '\\\\.\\PHYSICALDRIVE0', SerialNumber: 'SSD-SN', Model: 'SSD-X', SizeGB: 476.94, Online: true },
      { DeviceID: '\\\\.\\PHYSICALDRIVE1', SerialNumber: 'WD-SN', Model: 'WD20EARX', SizeGB: 1863.02, Online: false },
    ],
    logical_disks: [
      { DeviceID: 'C:', SizeGB: 475.23, FreeSpaceGB: 67.3, Online: true },
      { DeviceID: 'D:', SizeGB: 195.31, Online: false, PhysicalDiskSerial: 'WD-SN', PhysicalDisk: '\\\\.\\PHYSICALDRIVE1', OfflineSince: '2026-12-23T11:17:05+08:00' },
      { DeviceID: 'E:', SizeGB: 1179.42, Online: false, PhysicalDiskSerial: 'WD-SN', PhysicalDisk: '\\\\.\\PHYSICALDRIVE1', OfflineSince: '2026-12-23T11:17:05+08:00' },
    ],
    disk_partition_mappings: [
      { LogicalDisk: 'C:', PhysicalDisk: '\\\\.\\PHYSICALDRIVE0', PhysicalDiskSerial: 'SSD-SN', Online: true },
    ],
  };
  const { hosts } = ufs.normalizeUfsNodes([raw]);
  const disks = hosts[0].disks;
  const ssd = disks.find((d) => d.serial === 'SSD-SN');
  const wd = disks.find((d) => d.serial === 'WD-SN');
  assert.deepEqual(ssd.logicalDisks.map((l) => l.deviceId), ['C:'], '映射里的卷照旧只算一次');
  assert.deepEqual(wd.logicalDisks.map((l) => l.deviceId), ['D:', 'E:'], '映射缺了也能按卷自带的盘 SN 认出来');
  assert.equal(wd.logicalDisks.find((l) => l.deviceId === 'E:').sizeGB, 1179.42, '容量不再未知');
  assert.equal(wd.logicalDisks.find((l) => l.deviceId === 'E:').online, false, '离线标记跟着卷走');
  assert.equal(ssd.logicalDisks.length + wd.logicalDisks.length, 3, '一个卷不重复挂两次');
});

test('normalizeUfsNodes：明细 + 心跳 + SMART 融合为主机视图，盘符归到对应物理盘', () => {
  const now = Date.now();
  const raws = [
    detail('u1', 'PC-1'),
    { uuid: 'u1', name: 'PC-1', status: 'active', last_access: now },
    { type: 'disk', serial: 'SNR1234567890', host_uuid: 'u1', model: 'SSD-X', health: 'PASSED', temperature: 38 },
  ];
  const { hosts, controlCount } = ufs.normalizeUfsNodes(raws);
  assert.equal(controlCount, 0);
  assert.equal(hosts.length, 1);
  const h = hosts[0];
  assert.equal(h.uuid, 'u1');
  assert.equal(h.hostname, 'PC-1');
  assert.equal(h.online, true);
  assert.equal(h.disks.length, 1);
  const d = h.disks[0];
  assert.equal(d.serial, 'SNR1234567890');
  assert.equal(d.health, 'PASSED');
  assert.equal(d.hasSmart, true);
  assert.equal(d.logicalDisks.length, 2);
  assert.deepEqual(d.logicalDisks.map((l) => l.deviceId).sort(), ['C:', 'D:']);
});

test('mergeHostsWithVolumes：主机名+盘符关联，未匹配显式标注，生成注册表候选', () => {
  const raws = [detail('u1', 'PC-1'), { uuid: 'u1', name: 'PC-1', last_access: Date.now() }];
  const { hosts } = ufs.normalizeUfsNodes(raws);
  const volumes = [
    { volumeId: 'VOL-C', backend: 'VOL_C', drive: 'C:', sources: ['PC-1'], fileCount: 100, totalSize: 500 },
    { volumeId: 'VOL-D', backend: 'VOL_D', drive: 'D:', sources: ['PC-1'], fileCount: 200, totalSize: 1000 },
    { volumeId: 'VOL-X', backend: 'VOL_X', drive: 'E:', sources: ['PC-9'], fileCount: 0, totalSize: 0 },
  ];
  const m = merge.mergeHostsWithVolumes(hosts, volumes);
  assert.equal(m.stats.volumes, 3);
  assert.equal(m.stats.hosts, 1);
  assert.equal(m.stats.matched, 2);
  assert.equal(m.stats.unmatched, 1);
  const c = m.rows.find((r) => r.volumeId === 'VOL-C');
  assert.equal(c.matchBy, 'host+drive');
  assert.equal(c.telemetry.serial, 'SNR1234567890');
  assert.equal(c.telemetry.volumeName, 'System');
  const x = m.rows.find((r) => r.volumeId === 'VOL-X');
  assert.equal(x.matchBy, 'unmatched');
  assert.equal(x.telemetry, null);
  // 候选只产出、不归并；同一卷的 volumeId/serial/盘符/主机名并列为 alias
  const candC = m.candidates.find((c2) => c2.canonicalId === 'VOL-C');
  assert.ok(candC, '应为 VOL-C 生成候选');
  const kinds = candC.aliases.map((a) => a.kind);
  assert.ok(kinds.includes('volumeId'));
  assert.ok(kinds.includes('serial'));
  assert.ok(kinds.includes('driveLetter'));
  assert.ok(kinds.includes('hostname'));
  assert.equal(candC.confidence, 'medium');
});

test('mergeHostsWithVolumes：大小写盘符/主机名也能对齐', () => {
  const raws = [detail('u1', 'pc-1'), { uuid: 'u1', name: 'pc-1', last_access: Date.now() }];
  const { hosts } = ufs.normalizeUfsNodes(raws);
  const volumes = [{ volumeId: 'VOL-C', backend: 'VOL_C', drive: 'c:', sources: ['PC-1'] }];
  const m = merge.mergeHostsWithVolumes(hosts, volumes);
  assert.equal(m.rows[0].matchBy, 'host+drive');
});

test('buildHostDiskDocument：产出 v2 写回文档，含 stats', () => {
  const m = merge.mergeHostsWithVolumes([], []);
  const doc = merge.buildHostDiskDocument(m, 'zip-browser');
  assert.equal(doc.version, 2);
  assert.equal(doc.source, 'zip-browser');
  assert.ok(doc.generatedAt);
  assert.deepEqual(doc.volumes, []);
  assert.deepEqual(doc.stats, m.stats);
});

test('本机卷 ID：按 volumeId 精确配对清单卷，主机名对不上也能关联', () => {
  const raws = [detail('u1', 'PC-1'), { uuid: 'u1', name: 'PC-1', last_access: Date.now() }];
  const { hosts } = ufs.normalizeUfsNodes(raws);
  const volumes = [
    { volumeId: 'VOL-C', backend: 'VOL_C', drive: 'C:', sources: ['PC-1'] },
    { volumeId: 'VOL-E', backend: 'VOL_E', drive: 'E:', sources: ['PC-OTHER'] },
  ];
  // 本机读到 C / E / F 三个卷 ID；E 的清单来源主机名已经变了，靠 ID 才能对上
  const localHost = { host: 'PC-1', volumes: { C: 'VOL-C', E: 'VOL-E', F: 'VOL-F' } };
  const m = merge.mergeHostsWithVolumes(hosts, volumes, undefined, undefined, undefined, localHost);

  const c = m.rows.find((r) => r.volumeId === 'VOL-C');
  assert.equal(c.matchBy, 'local-volume-id');
  assert.equal(c.localVolumeId, 'VOL-C');
  assert.equal(c.localSource, true);
  assert.equal(c.telemetry.serial, 'SNR1234567890', 'ID 命中仍要带出物理盘明细');

  const e = m.rows.find((r) => r.volumeId === 'VOL-E');
  assert.equal(e.matchBy, 'local-volume-id', '主机名对不上时靠卷 ID 关联');
  assert.equal(e.telemetry.hostname, 'PC-1');
  assert.equal(e.telemetry.serial, null, 'E: 没有遥测逻辑盘，只关联到主机');

  // F 只在本机存在、清单没扫到：记一条 local-only，保证本机卷 ID 完整
  const f = m.rows.find((r) => r.volumeId === 'VOL-F');
  assert.equal(f.matchBy, 'local-only');
  assert.equal(f.drive, 'F:');
  assert.equal(f.localOnly, true);
  assert.equal(f.localVolumeId, 'VOL-F');

  assert.equal(m.stats.localVolumes, 3);
  assert.equal(m.stats.localMatched, 2);
  assert.equal(m.stats.localOnly, 1);
  assert.equal(m.stats.unmatched, 0, 'local-only 不算清单里未关联的卷');

  const doc = merge.buildHostDiskDocument(m);
  assert.deepEqual(doc.localHost, { host: 'PC-1', volumes: { C: 'VOL-C', E: 'VOL-E', F: 'VOL-F' } });
  const docC = doc.volumes.find((v) => v.volumeId === 'VOL-C');
  assert.equal(docC.localVolumeId, 'VOL-C');
  assert.equal(docC.localSource, true);
  const docF = doc.volumes.find((v) => v.volumeId === 'VOL-F');
  assert.equal(docF.localOnly, true);
});

test('本机卷 ID：遥测里没有本机时补一台本机主机，本机卷不掉进孤儿卷', () => {
  const localHost = { host: 'NEW-PC', volumes: { C: 'VOL-C', D: 'VOL-D' } };
  const volumes = [{ volumeId: 'VOL-C', backend: 'VOL_C', drive: 'C:', sources: ['NEW-PC'] }];
  const m = merge.mergeHostsWithVolumes([], volumes, undefined, undefined, undefined, localHost);
  assert.equal(m.rows[0].matchBy, 'local-volume-id');
  assert.equal(m.stats.hosts, 1, '本机也要算一台主机');

  const tree = merge.buildHostTree(m);
  assert.equal(tree.orphans.length, 0);
  assert.equal(tree.hosts.length, 1);
  assert.equal(tree.hosts[0].hostId, 'new-pc');
  assert.equal(tree.hosts[0].local, true);
  // C 已入清单、D 只在本机：两条都挂在「未归属到磁盘的卷」下
  assert.deepEqual(tree.hosts[0].unassigned.map((r) => r.volumeId).sort(), ['VOL-C', 'VOL-D']);

  const doc = merge.buildHostDiskDocument(m);
  assert.equal(doc.hosts[0].local, true);
  assert.deepEqual(doc.localHost, { host: 'NEW-PC', volumes: { C: 'VOL-C', D: 'VOL-D' } });
});

test('normalizeLocalHost：盘符归一（C / C: / c:）与非法值过滤', () => {
  const local = merge.normalizeLocalHost({ host: 'PC', volumes: { C: 'ID-C', 'd:': 'ID-D', '': 'x', E: null, 'too-long-key': 'y' } });
  assert.deepEqual([...local.byDrive.keys()].sort(), ['c:', 'd:']);
  assert.equal(local.byId.get('id-c').drive, 'C:');
  assert.deepEqual(local.volumes, { C: 'ID-C', D: 'ID-D' });
  assert.equal(merge.normalizeLocalHost(null), null);
  assert.equal(merge.normalizeLocalHost({ volumes: {} }), null);
});

test('主机磁盘视图不依赖卷匹配：无清单卷时仍保留主机、磁盘与逻辑分区', () => {
  const raws = [detail('u1', 'PC-1')];
  const { hosts } = ufs.normalizeUfsNodes(raws);
  const m = merge.mergeHostsWithVolumes(hosts, []);
  const tree = merge.buildHostTree(m);
  assert.equal(m.stats.matched, 0);
  assert.equal(tree.hosts.length, 1, '没有卷时主机也不能丢');
  assert.equal(tree.hosts[0].deviceUuid, 'u1');
  assert.equal(tree.hosts[0].disks.length, 1);
  assert.equal(tree.hosts[0].disks[0].serial, 'SNR1234567890');
  assert.deepEqual(tree.hosts[0].disks[0].logicalDisks.map((l) => l.deviceId), ['C:', 'D:']);
  assert.deepEqual(tree.hosts[0].disks[0].volumes, []);
  const doc = merge.buildHostDiskDocument(m);
  assert.equal(doc.hosts[0].disks[0].logicalDisks.length, 2);
  assert.equal(doc.hosts[0].hostId, 'u1', '写回文档必须带上主机主键，供磁盘路径生成');
});

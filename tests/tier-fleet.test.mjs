// 存储总览（主机 → 盘 → 卷）的单测。
// 三件必须成立的事：本机的卷一个都不能漏；远端拿不到空间就留空、不用 0 冒充；
// 没有 tier 配置时这一块照样显示，因为它描述的是事实而不是评估结果。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFleet, composeTierView } from '../web/tier-model.js';
import { renderTierHtml, tierSidebarHtml } from '../web/tier-view.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const GiB = 1024 ** 3;

const LOCAL = 'LAPTOP-91PR81Q2';

function device(type, id, extra = {}) {
  return { id, type, primaryName: extra.primaryName || id, aliases: extra.aliases || [], links: extra.links || {}, updatedAt: '2026-12-06T00:00:00.000Z' };
}

/** 本机一台 + 远端一台；本机两个卷都挂了，远端只有一个卷的历史记录。 */
function identityFixture() {
  return {
    devices: [
      device('host', 'f7c5b9f3-5c5d-497e-b3b6-f53ce0628aae', { aliases: [{ kind: 'hostname', value: LOCAL }] }),
      device('volume', 'A401-6B8F', { aliases: [{ kind: 'driveLetter', value: 'C' }, { kind: 'volumeLabel', value: 'Windows' }], links: { diskIds: ['210744807870'], hostnames: [LOCAL] } }),
      device('volume', '4E21-0000', { aliases: [{ kind: 'driveLetter', value: 'J' }], links: { diskIds: ['WD-WCAZAK926835'], hostnames: [LOCAL] } }),
      device('volume', 'GONE-0001', { aliases: [{ kind: 'driveLetter', value: 'Z' }], links: { hostnames: [LOCAL] } }),
      device('disk', '210744807870', { primaryName: 'WDC PC SN730', links: { volumeIds: ['A401-6B8F'], hostnames: [LOCAL] } }),
      device('disk', 'WD-WCAZAK926835', { primaryName: 'Generic External USB Device', links: { volumeIds: ['4E21-0000'], hostnames: [LOCAL] } }),
      device('host', 'aaaa1111-2222-3333-4444-555566667777', { aliases: [{ kind: 'hostname', value: 'OFFICE-PC' }] }),
      device('volume', 'REMOTE-0001', { aliases: [{ kind: 'driveLetter', value: 'C' }], links: { diskIds: ['REMOTE-DISK-1'], hostnames: ['OFFICE-PC'] } }),
      device('disk', 'REMOTE-DISK-1', { primaryName: 'Seagate Barracuda', links: { volumeIds: ['REMOTE-0001'], hostnames: ['OFFICE-PC'] } }),
    ],
  };
}

function hostInfoFixture() {
  return {
    host: LOCAL,
    machineId: 'f7c5b9f3-5c5d-497e-b3b6-f53ce0628aae',
    volumes: { C: 'A401-6B8F', J: '4E21-0000' },
    volumeUsage: {
      C: { sizeBytes: 512 * GiB, freeBytes: 40 * GiB, usedBytes: 472 * GiB, usedPercent: 0.9219 },
      J: { sizeBytes: 60 * GiB, freeBytes: 10 * GiB, usedBytes: 50 * GiB, usedPercent: 0.8333 },
    },
  };
}

test('buildFleet：本机的卷与盘都归到本机，空间来自 hostinfo', () => {
  const fleet = buildFleet({ identity: identityFixture(), hostInfo: hostInfoFixture() });
  const local = fleet.hosts.find((host) => host.isLocal);
  assert.ok(local, '应该有一台本机');
  assert.equal(local.name, LOCAL);
  assert.equal(local.diskCount, 2);
  assert.equal(local.volumes.length, 3, '两个在线卷 + 一个已拔掉的卷');
  assert.equal(local.sizeBytes, 572 * GiB);
  assert.equal(local.freeBytes, 50 * GiB);
  const c = local.volumes.find((volume) => volume.letter === 'C');
  assert.equal(c.sizeBytes, 512 * GiB);
  assert.equal(Math.round(c.usedPercent * 10) / 10, 92.2);
  assert.equal(c.label, 'Windows');
});

test('buildFleet：远端主机拿不到空间就留 null，不冒充 0', () => {
  const fleet = buildFleet({ identity: identityFixture(), hostInfo: hostInfoFixture() });
  const remote = fleet.hosts.find((host) => host.name === 'OFFICE-PC');
  assert.ok(remote);
  assert.equal(remote.isLocal, false);
  const volume = remote.volumes.find((row) => row.volumeId === 'REMOTE-0001');
  assert.equal(volume.sizeBytes, null);
  assert.equal(volume.freeBytes, null);
  assert.equal(remote.sizeBytes, null);

  // 远端卷和本机卷都叫 C:，不能把本机的 512 GiB 贴到远端头上
  assert.notEqual(volume.sizeBytes, 512 * GiB);
  assert.equal(fleet.totals.sizeBytes, 572 * GiB);
  assert.equal(fleet.totals.spaceKnownVolumes, 2);
});

test('buildFleet：盘跟着卷走，不会被卷的同名盘符拉错主机', () => {
  const fleet = buildFleet({ identity: identityFixture(), hostInfo: hostInfoFixture() });
  const local = fleet.hosts.find((host) => host.isLocal);
  const remote = fleet.hosts.find((host) => host.name === 'OFFICE-PC');
  assert.deepEqual(local.disks.map((disk) => disk.diskId).sort(), ['210744807870', 'WD-WCAZAK926835']);
  assert.deepEqual(remote.disks.map((disk) => disk.diskId), ['REMOTE-DISK-1']);
  assert.equal(remote.disks[0].model, 'Seagate Barracuda');
  assert.equal(remote.disks[0].online, false, '远端盘在本机视角永远不是「在线」');
});

test('buildFleet：注册表里有、当前没挂载的卷标离线且空间为空', () => {
  const fleet = buildFleet({ identity: identityFixture(), hostInfo: hostInfoFixture() });
  const local = fleet.hosts.find((host) => host.isLocal);
  const gone = local.volumes.find((volume) => volume.volumeId === 'GONE-0001');
  assert.equal(gone.online, false);
  assert.equal(gone.sizeBytes, null);
  assert.equal(gone.freeBytes, null);
  assert.equal(fleet.totals.offlineVolumes, 1);
});

test('buildFleet：注册表为空时也能用 hostinfo 画出本机的卷', () => {
  const fleet = buildFleet({ identity: null, hostInfo: hostInfoFixture() });
  assert.equal(fleet.hosts.length, 1);
  const local = fleet.hosts[0];
  assert.equal(local.isLocal, true);
  assert.deepEqual(local.volumes.map((volume) => volume.letter).sort(), ['C', 'J']);
  assert.equal(fleet.totals.sizeBytes, 572 * GiB);
});

test('buildFleet：没有任何数据时是空表而不是报错', () => {
  const fleet = buildFleet({});
  assert.deepEqual(fleet.hosts, []);
  assert.equal(fleet.totals.sizeBytes, null);
});

test('buildFleet：注册表里没有的物理盘，也要按 hostinfo 立刻显示', () => {
  const identity = { devices: [device('host', 'f7c5b9f3', { aliases: [{ kind: 'hostname', value: LOCAL }] })] };
  const hostInfo = {
    ...hostInfoFixture(),
    physicalDisks: {
      0: { diskNumber: 0, model: 'WDC PC SN730', serial: '210744807870', letters: ['C'], volumeIds: ['A401-6B8F'], sizeBytes: 512 * GiB, usedPercent: 0.917 },
      1: { diskNumber: 1, model: 'Generic External USB Device', serial: 'WD-WCAZAK926835', letters: ['J', 'K'], volumeIds: ['4E21-0000'], sizeBytes: 60 * GiB, usedPercent: 0.38 },
    },
  };
  const fleet = buildFleet({ identity, hostInfo });
  const local = fleet.hosts[0];
  assert.equal(local.diskCount, 2);
  assert.equal(fleet.totals.disks, 2);
  const usb = local.disks.find((disk) => disk.serial === 'WD-WCAZAK926835');
  assert.equal(usb.model, 'Generic External USB Device');
  assert.deepEqual(usb.letters, ['J', 'K']);
  assert.equal(usb.online, true);
  assert.equal(Math.round(usb.usedPercent), 38);

  const html = renderTierHtml(composeTierView({ rawConfig: null, identity, hostInfo }));
  assert.ok(html.includes('磁盘'), '盘这一层要单独成表');
  assert.ok(html.includes('Generic External USB Device'));
  assert.ok(html.includes('J: K:'));
});

test('buildFleet：注册表把卷指错盘时，卷表的「所在盘」以本机实测为准', () => {
  // 真机上见过的一次：J: 在 USB 盘（FF73…）上，注册表 links 还停在 WD-…（盘#1）。
  // 卷表那列跟「磁盘」表用同一个标识，两处对不上就会读出「D:/I: 和 F:/H: 在同一块盘」。
  const identity = {
    devices: [
      device('host', 'f7c5b9f3', { aliases: [{ kind: 'hostname', value: LOCAL }] }),
      device('volume', '4E21-0000', { aliases: [{ kind: 'driveLetter', value: 'J' }], links: { diskIds: ['WD-WCAZAK926835'], hostnames: [LOCAL] } }),
      device('volume', '1EFA-B734', { aliases: [{ kind: 'driveLetter', value: 'I' }], links: { diskIds: ['080305BB2200WBCVZR5C'], hostnames: [LOCAL] } }),
    ],
  };
  const hostInfo = {
    host: LOCAL,
    machineId: 'f7c5b9f3',
    volumes: { J: '4E21-0000', I: '1EFA-B734' },
    volumeUsage: {
      J: { sizeBytes: 60 * GiB, freeBytes: 30 * GiB, usedBytes: 30 * GiB, usedPercent: 0.5 },
      I: { sizeBytes: 480 * GiB, freeBytes: 180 * GiB, usedBytes: 300 * GiB, usedPercent: 0.62 },
    },
    physicalDisks: {
      1: { diskNumber: 1, model: 'WDC WD20 EARX', serial: 'WD-WCAZAK926835', volumeIds: ['1EFA-B734'] },
      3: { diskNumber: 3, model: 'Generic External USB', serial: 'FF73073613EC00024169', volumeIds: ['4E21-0000'] },
    },
  };
  const fleet = buildFleet({ identity, hostInfo });
  const local = fleet.hosts[0];
  const j = local.volumes.find((volume) => volume.volumeId === '4E21-0000');
  const i = local.volumes.find((volume) => volume.volumeId === '1EFA-B734');
  assert.equal(j.diskId, 'FF73073613EC00024169', '实测说 J: 在 USB 盘上，别信注册表里那条旧 links');
  assert.equal(j.diskIdFromHostInfo, true);
  assert.equal(i.diskId, 'WD-WCAZAK926835', '实测说 I: 在 WD 那块盘上');
  // 两块卷要能看出不在同一块盘上：这决定「同盘副本」结论能不能自证
  assert.notEqual(j.diskId, i.diskId);
});

test('renderTierHtml：没有 tier 配置也显示存储总览', () => {
  const view = composeTierView({ rawConfig: null, identity: identityFixture(), hostInfo: hostInfoFixture() });
  const html = renderTierHtml(view);
  assert.ok(html.includes('存储总览'));
  assert.ok(html.includes(LOCAL));
  assert.ok(html.includes('OFFICE-PC'));
  assert.ok(html.includes('572.00 GiB'));
  assert.ok(html.includes('还没有分层配置'), '缺配置提示仍然要在');
  assert.ok(!html.includes('NaN'));
  assert.ok(!html.includes('undefined'));
});

test('buildFleet：虚拟盘报的 1 PiB 原样展示，但不计入总容量', () => {
  const identity = { devices: [device('host', 'f7c5b9f3', { aliases: [{ kind: 'hostname', value: LOCAL }] })] };
  const hostInfo = {
    host: LOCAL,
    machineId: 'f7c5b9f3',
    volumes: { C: 'A401-6B8F', U: '7360-56ED' },
    volumeUsage: {
      C: { sizeBytes: 512 * GiB, freeBytes: 40 * GiB, usedBytes: 472 * GiB, usedPercent: 0.9219 },
      // 实测本机 U: 就是 2^50 字节、已用 0：虚拟盘占位值
      U: { sizeBytes: 2 ** 50, freeBytes: 2 ** 50, usedBytes: 0, usedPercent: 0 },
    },
  };
  const fleet = buildFleet({ identity, hostInfo });
  const u = fleet.hosts[0].volumes.find((volume) => volume.letter === 'U');
  assert.equal(u.sizeBytes, 2 ** 50, '事实值不改写');
  assert.equal(u.suspectSize, true);
  assert.equal(fleet.totals.suspectVolumes, 1);
  assert.equal(fleet.totals.sizeBytes, 512 * GiB, '1 PiB 的虚拟盘不能把总容量顶上去');
  assert.equal(fleet.hosts[0].sizeBytes, 512 * GiB);

  const html = renderTierHtml(composeTierView({ rawConfig: null, identity, hostInfo }));
  assert.ok(html.includes('未计入总容量') || html.includes('已排除出总容量'));
});

test('renderTierHtml：盘与层表有主机列，待写表有已有副本列', async () => {
  const template = JSON.parse(await fs.readFile(path.join(here, '..', 'configs', 'tier-config.template.json'), 'utf8'));
  const fileKey = 'vol:vol-stage/x/a.apk';
  const view = composeTierView({
    rawConfig: {
      ...template,
      tiers: [
        { id: 'Stage', alwaysOnline: true, disks: ['vol-stage'] },
        { id: 'Hot', alwaysOnline: true, disks: ['vol-hot'] },
        { id: 'Cold', alwaysOnline: false, disks: ['vol-cold'] },
        { id: 'Archive', alwaysOnline: false, offsite: true, disks: ['net:gitee:/r'] },
      ],
    },
    files: [{ fileKey, name: 'a.apk', size: 3 * 1024 ** 2, tags: ['ret:hard', 'use:frequent', 'sec:private'], hash: 'sha256:a', sourceVolumeId: 'vol-stage' }],
    bundles: [{ id: 'vol:vol-stage/x', files: 1, partial: false }],
    identity: identityFixture(),
    hostInfo: { host: LOCAL, machineId: 'f7c5', volumes: { D: 'vol-stage' }, volumeUsage: { D: { sizeBytes: 500 * GiB, freeBytes: 100 * GiB, usedPercent: 0.8 } } },
    copyIndex: { byFileKey: new Map([[fileKey, [{ id: '1' }, { id: '2' }]]]), byId: new Map() },
    generatedAt: 1700000000000,
  });
  assert.ok(view.queue.length, '这个夹具应该算出待写动作');
  assert.equal(view.queue[0].copies, 2, '已有副本数要按 fileKey 数出来');

  const html = renderTierHtml(view);
  assert.ok(html.includes('已有副本'));
  assert.ok(html.includes('<th>主机</th>'));
  assert.ok(html.includes(LOCAL), '盘与层表要能看出盘属于哪台机');
  assert.match(tierSidebarHtml(view), /台主机/);
});
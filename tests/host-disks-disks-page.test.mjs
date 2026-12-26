// 「磁盘」独立页：一块盘一张卡，盘上每个卷按容量画成一段盘带。
//
// 判断全在纯函数里（host-disks-page.js 的 diskBoardModel / renderDisksPageHtml），
// 这里断言的是口径本身：
//   1. 盘带上只画「真的记到的卷」——不画「未分配」，也不把没卷记录的容量编成一段；
//   2. 段宽按容量占比，同一块盘的段加起来正好占满（=1）；
//   3. 别名 / 标签 / 笔记 / 离线 / 手建这些行上的东西，一样都不能丢；
//   4. 列表视图是同一个事实的另一种画法，不是另一份数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  hostDisksPageModel,
  renderHostDisksPageHtml,
  renderDisksPageHtml,
  diskBoardModel,
  diskNumberOf,
  readDisksViewMode,
  disksPageSidebar,
  HOST_DISKS_PAGE_BLOCKS,
  HOST_DISKS_DISKS_VIEW_KEY,
} from '../web/host-disks-page.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const GiB = 1024 ** 3;

function hostInfo() {
  return { volumes: { C: 'A401-6B8F' }, volumeUsage: { C: { sizeBytes: 475 * GiB, freeBytes: 39 * GiB } } };
}

/**
 * 三块盘：
 *   SN001 本机、只有一个分区 C:（分区与卷是同一块空间，卷不再单列）；
 *   SN002 远端两块卷 D: / E:，E: 这次没出现（离线），D: 有别名「仓库盘」；
 *   再加一个没归到任何盘的卷 XXXX-0000。
 */
function doc() {
  return {
    volumes: [
      { volumeId: 'A401-6B8F', drive: 'C:', telemetry: { sizeGB: 475, freeSpaceGB: 39, volumeName: '系统', hostname: 'LAPTOP' } },
      { volumeId: 'BBBB-2222', drive: 'D:', telemetry: { hostname: 'NAS', sizeGB: 1000, freeSpaceGB: 300, volumeName: 'Data' } },
      { volumeId: 'CCCC-3333', drive: 'E:', telemetry: { hostname: 'NAS', sizeGB: 200, freeSpaceGB: 5, online: false } },
      { volumeId: 'XXXX-0000', drive: 'X:', telemetry: { hostname: 'NAS', sizeGB: 64, freeSpaceGB: 32 } },
    ],
    hosts: [
      {
        hostId: 'h1',
        hostname: 'LAPTOP',
        deviceUuid: 'uuid-1',
        local: true,
        online: true,
        disks: [
          {
            serial: 'SN001',
            diskId: 'disk-1',
            model: 'Samsung SSD 980',
            health: 'ok',
            temperature: 38,
            deviceId: '\\\\.\\PHYSICALDRIVE0',
            logicalDisks: [{ deviceId: 'C:', volumeName: '系统', fileSystem: 'NTFS', sizeGB: 475, freeSpaceGB: 39 }],
            volumes: ['vol:A401-6B8F'],
          },
        ],
        unassigned: ['vol:XXXX-0000'],
      },
      {
        hostId: 'h2',
        hostname: 'NAS',
        deviceUuid: 'uuid-2',
        local: false,
        online: true,
        disks: [
          {
            serial: 'SN002',
            diskId: 'disk-2',
            model: 'WD Red',
            deviceId: '\\\\.\\PHYSICALDRIVE2',
            volumes: [{ volumeId: 'vol:BBBB-2222' }, { volumeId: 'vol:CCCC-3333' }],
          },
        ],
        unassigned: [],
      },
    ],
    orphans: [],
    volumeAliases: { 'vol:BBBB-2222': '仓库盘' },
    partitionAliases: {},
  };
}

function view(extra = {}) {
  return hostDisksPageModel({
    doc: doc(),
    hostInfo: hostInfo(),
    from: 'group',
    at: 1700000000000,
    storageMeta: {
      'disk:SN002': { tags: ['冷备'], note: '西数红盘，2019 买的' },
    },
    ...extra,
  });
}

test('diskBoardModel：一块盘一张卡，盘上每个卷一段，段宽按容量占比且正好占满', () => {
  const board = diskBoardModel(view());
  assert.equal(board.cards.length, 2, '两块物理盘各一张卡');

  const nas = board.cards.find((card) => card.serial === 'SN002');
  assert.ok(nas, '盘按 SN 认');
  assert.equal(nas.diskNumber, 2, '盘号从设备 ID（PHYSICALDRIVE2）读，不另编一个');
  assert.deepEqual(nas.segments.map((seg) => seg.drive), ['D:', 'E:'], '盘上两个卷都在盘带上');
  assert.deepEqual(nas.segments.map((seg) => seg.volumeId), ['BBBB-2222', 'CCCC-3333']);
  const share = nas.segments.reduce((sum, seg) => sum + seg.share, 0);
  assert.ok(Math.abs(share - 1) < 1e-9, '段宽按容量占比，加起来正好是整条盘带');
  assert.ok(nas.segments[0].share > nas.segments[1].share, '1000 GiB 的段要比 200 GiB 的宽');
  assert.equal(nas.segments[1].offline, true, '这次没出现的卷仍然占一段，但要标离线');
  assert.equal(nas.segments[0].alias, '仓库盘', '别名跟着卷段走');
  assert.equal(nas.segments[0].tone, 'ok', '剩 30%（占用 70%）是绿档，不报警');
  assert.equal(nas.segments[1].tone, 'off', '离线卷不能混进正常色档');
  assert.ok(nas.segments.every((seg) => seg.unallocated !== true), '盘带上没有「未分配」这种东西');
  assert.equal(nas.knownBytes, 1200 * GiB, '已知卷容量合计');
});

test('diskBoardModel：分区与卷是同一块空间时只画一段，不重复算容量', () => {
  const board = diskBoardModel(view());
  const laptop = board.cards.find((card) => card.serial === 'SN001');
  assert.equal(laptop.segments.length, 1, 'C: 只有一段（分区已经代表了那块空间）');
  assert.equal(laptop.segments[0].drive, 'C:');
  assert.equal(laptop.segments[0].volumeId, 'A401-6B8F', '段要带出卷 ID，点进去才是那个卷');
  assert.equal(laptop.knownBytes, 475 * GiB);
  assert.ok(Math.abs(laptop.segments[0].share - 1) < 1e-9);
});

test('diskBoardModel：标签 / 笔记 / 手建 / 本机都在卡上，卷的别名在行上', () => {
  const board = diskBoardModel(view());
  const nas = board.cards.find((card) => card.serial === 'SN002');
  assert.deepEqual(nas.tags, ['冷备'], '磁盘的标签跟着卡走');
  assert.equal(nas.note, '西数红盘，2019 买的');
  assert.equal(nas.metaKey, 'disk:SN002', '标签 / 笔记按稳定 key 挂');
  assert.equal(nas.local, false);
  const laptop = board.cards.find((card) => card.serial === 'SN001');
  assert.equal(laptop.local, true, '本机盘要标出来');
  assert.equal(laptop.diskNumber, 0);

  const manual = diskBoardModel(view({
    diskMap: { 'vol:XXXX-0000': { serial: 'NEW-SN', model: '手建盘', hostname: 'NAS', manual: true } },
  }));
  const hand = manual.cards.find((card) => card.serial === 'NEW-SN');
  assert.ok(hand, '手建盘也要成卡');
  assert.equal(hand.manual, true);
  assert.equal(hand.diskNumber, null, '手建盘没有设备 ID，就不编盘号');
  assert.equal(hand.title, '盘', '没有盘号时标题只写「盘」，不猜一个数字');
});

test('diskBoardModel：没归到具体磁盘的卷单独列，归了盘的不再重复', () => {
  const board = diskBoardModel(view());
  const ids = board.unassigned.map((row) => row.volumeId);
  assert.ok(ids.includes('XXXX-0000'), '没归盘的卷要单独列出来');
  assert.ok(!ids.includes('BBBB-2222'), '已经在盘上的卷不能再出现一次');
  assert.ok(!ids.includes('A401-6B8F'), '分区代表的那块空间也不能重复');
});

test('diskBoardModel：只看本机 / 只看离线是筛卡，不改事实', () => {
  const all = diskBoardModel(view());
  assert.equal(all.cards.length, 2);
  assert.deepEqual(diskBoardModel(view(), { localOnly: true }).cards.map((card) => card.serial), ['SN001']);
  // NAS 上没有整块盘离线，但盘上有离线卷：只看离线也要能看到它。
  assert.deepEqual(diskBoardModel(view(), { offlineOnly: true }).cards.map((card) => card.serial), ['SN002']);
});

test('renderDisksPageHtml：盘带上有段、有卷表、有别名与标签编辑，没有「未分配」', () => {
  const html = renderDisksPageHtml(view());
  assert.match(html, /data-action="hd-disks-view" data-mode="list"/, '能切到列表视图');
  assert.match(html, /data-hdb-disk="SN002"/, '每块盘一张卡');
  assert.match(html, /盘#2/, '有设备 ID 的盘写盘号');
  assert.match(html, /data-action="hdb-open-volume" data-volume-id="BBBB-2222"/, '点段直接进卷页');
  assert.match(html, /仓库盘/, '别名要在段上和表里露出来');
  assert.match(html, /<th>别名<\/th>/, '卷表要有别名列');
  assert.match(html, /data-action="hd-meta-save" data-hd-meta-key="disk:SN002"/, '磁盘的标签 / 笔记能就地改');
  assert.match(html, /西数红盘/, '笔记也画出来');
  assert.match(html, /离线/, '离线卷要有标记');
  assert.match(html, /data-action="hd-page-refresh"/, '能重新读');
  assert.match(html, /data-action="hd-page-tab" data-tab="identity"/, '改数据那一档的入口还在');
  assert.doesNotMatch(html, /未分配/, '没卷记录的容量不画，也不写「未分配」');
  assert.match(html, /没归到具体磁盘的卷/, '未归盘的卷单独一块');
});

test('renderDisksPageHtml：列表视图是同一份事实的另一种画法', () => {
  const band = renderDisksPageHtml(view());
  const list = renderDisksPageHtml(view(), { mode: 'list' });
  assert.match(list, /data-action="hd-disks-view" data-mode="band"/, '能切回盘带');
  assert.match(list, /hd-disk-card/, '列表视图还是原来那种一行一块盘');
  assert.match(list, /盘标识（SN）/, '详情里的字段口径不因为换视图而变');
  assert.doesNotMatch(list, /hdb-band/, '列表视图不画盘带');
  assert.match(band, /hdb-band/);
  assert.match(list, /data-action="hd-meta-save" data-hd-meta-key="disk:SN002"/, '两种视图都能改标签');
});

test('renderDisksPageHtml：没读到文档时给原因和出路，不留白屏', () => {
  const empty = hostDisksPageModel({ doc: null, from: 'cache', at: 0, error: '没有读到主机磁盘文档' });
  const html = renderDisksPageHtml(empty);
  assert.match(html, /没有读到主机磁盘文档/);
  assert.match(html, /识别与映射/, '空页也要给出路：去「识别与映射」读一次并写回');
  const board = diskBoardModel(empty);
  assert.equal(board.cards.length, 0);
  assert.match(disksPageSidebar(board), /磁盘/, '侧栏也要有这一页的摘要');
});

test('磁盘层不再占一个块：概览里留下的是「盘与卷」这一档的 tab 入口', () => {
  assert.ok(!HOST_DISKS_PAGE_BLOCKS.includes('disks'), '块顺序里不再有 disks');
  const overview = renderHostDisksPageHtml(view());
  assert.doesNotMatch(overview, /data-hd-block="disks"/, '概览页不再画磁盘块');
  assert.match(overview, /data-action="hd-page-tab" data-tab="disks"/, '概览页给一个「盘与卷」的 tab 入口');
  // 「盘与卷」这一档自己身上不再挂一个回自己的入口。
  const html = renderDisksPageHtml(view());
  assert.doesNotMatch(html, /data-action="hd-open-disks"/, '磁盘档里不再挂回自己的入口');
});

test('视图模式只存本机：坏值当没存过，默认盘带', () => {
  assert.equal(HOST_DISKS_DISKS_VIEW_KEY, 'zb:host-disks-disks-view');
  assert.equal(readDisksViewMode('band'), 'band');
  assert.equal(readDisksViewMode('list'), 'list');
  assert.equal(readDisksViewMode('weird'), 'band', '认不出来就回到默认');
  assert.equal(readDisksViewMode(null), 'band');
});

test('diskNumberOf：只从设备 ID / 记录字段读盘号，读不出来就是 null', () => {
  assert.equal(diskNumberOf({ deviceId: '\\\\.\\PHYSICALDRIVE3' }), 3);
  assert.equal(diskNumberOf({ raw: { DeviceID: '\\\\.\\PHYSICALDRIVE11' } }), 11);
  assert.equal(diskNumberOf({ raw: { diskNumber: 5 } }), 5);
  assert.equal(diskNumberOf({ serial: 'SN-X' }), null);
  assert.equal(diskNumberOf(null), null);
});

test('路由接线：「盘与卷」是主机磁盘页的一档，不再有独立 kind / 侧栏入口', async () => {
  const [app, location, dashboard] = await Promise.all([
    fs.readFile(path.join(ROOT, 'web', 'app.js'), 'utf8'),
    fs.readFile(path.join(ROOT, 'web', 'location.js'), 'utf8'),
    fs.readFile(path.join(ROOT, 'web', 'tier-dashboard.js'), 'utf8'),
  ]);
  assert.match(app, /target\.kind === 'host-disks'\) await renderHostDisksPage\(\{ tab: target\.tab/, 'render() 按 tab 进合并页');
  assert.match(app, /data-action="host-disks"[^>]*>[\s\S]{0,40}主机磁盘（盘 \/ 卷 \/ 别名 \/ 写回）/, '侧栏只剩一个入口');
  assert.doesNotMatch(app, /data-action="hd-disks"/, '旧的第二个侧栏入口要删掉');
  assert.match(location, /if \(target\.kind === 'hd-disks'\) return \{ k: 'host-disks', t: 'disks' \}/, '老地址落到「盘与卷」这一档');
  assert.match(location, /if \(snap\.k === 'hd-disks'\) return \{ kind: 'host-disks', tab: 'disks' \}/, '从 hash 恢复也认老 kind');
  assert.match(dashboard, /export async function renderDisksPage/, '老调用点还留着一个转调 tab 的导出');
  assert.match(dashboard, /return renderHostDisksPage\(\{ force, tab: 'disks' \}\)/, '转调走同一个渲染入口');
  assert.match(dashboard, /hd-disks-view/, '视图切换要有人接');
});

// 标签是「一眼认出这块盘」的一部分，该跟盘号 / SN 同一排；笔记是一句话，有内容才占行。
test('renderDisksPageHtml：标签在盘标题行，笔记有内容才占一行', () => {
  const band = renderDisksPageHtml(view());
  assert.match(band, /class="hdb-head">[\s\S]*?hd-store-tags-inline[\s\S]*?class="hdb-meta"/, '标签要落在盘标题行里，不在卡片下面');
  assert.match(band, /<button type="button" class="hd-store-tag" data-action="hd-meta-edit" data-hd-meta-key="disk:SN002"/, '点标签本身就能改');
  assert.match(band, /hd-store-note">西数红盘/, '笔记仍要画出来');

  const list = renderDisksPageHtml(view(), { mode: 'list' });
  assert.match(list, /class="hd-disk-title">[\s\S]*?hd-store-tags-inline/, '列表视图同样摆在标题行');
  assert.match(list, /hd-store-note">西数红盘/);
});

// 笔记是这块盘的一部分，要画在卡片框里；画在卡片外面会变成一行悬空的字。
test('renderDisksPageHtml：笔记画在盘卡片里面，不浮在卡外', () => {
  const band = renderDisksPageHtml(view());
  const chunk = band.split('<div class="hd-store-wrap').find((part) => part.includes('data-hdb-disk="SN002"')) || '';
  assert.ok(chunk, '找到 SN002 那张卡');
  const inCard = chunk.slice(0, chunk.indexOf('</section>'));
  assert.match(inCard, /hd-store-note">西数红盘/, '笔记要在卡片里');

  const list = renderDisksPageHtml(view(), { mode: 'list' });
  const listChunk = list.split('<div class="hd-store-wrap').find((part) => part.includes('hd-disk-card') && part.includes('SN002')) || '';
  assert.ok(listChunk.indexOf('hd-store-note') > -1, '列表视图也要画出来');
});

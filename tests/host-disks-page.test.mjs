// 主机磁盘管理页：文档 → 视图 → HTML，以及路由/入口接线。
//
// 这一页只读，所有判断都在纯函数里做，所以能在 Node 里直接断言：
// 主机与盘怎么分组、卷的剩余百分比怎么算、别名有没有显示、空文档会不会变成一片空白。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  hostDisksPageModel,
  renderHostDisksPageHtml,
  renderDisksPageHtml,
  diskAssignEntryOf,
  hostDisksPageSidebar,
  parseQuotaSize,
  quotaTextOf,
  readFoldState,
  timeText,
  serializeFoldState,
  HOST_DISKS_PAGE_PATH,
  HOST_DISKS_FOLD_KEY,
  HOST_DISKS_FOLD_DEFAULT,
  NET_DRIVE_REGISTRY_PATH,
} from '../web/host-disks-page.js';
import { storageMetaKey } from '../web/storage-meta-store.js';
import { renderConfigHtml } from '../web/tier-view.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const lower = (value) => String(value || '').trim().toLowerCase();

function hostInfo() {
  return { volumes: { C: 'A401-6B8F' }, volumeUsage: { C: { sizeBytes: 510275874816, freeBytes: 42338455552 } } };
}

/** 两台主机：本机一块盘两个分区，NAS 有一块盘 + 一个没归到磁盘的卷。 */
function doc() {
  return {
    volumes: [
      { volumeId: 'A401-6B8F', drive: 'C:', telemetry: { sizeGB: 475, freeSpaceGB: 39, usagePercent: 91.7, volumeName: '系统', hostname: 'LAPTOP' } },
      { volumeId: 'BBBB-2222', drive: 'X:', telemetry: { hostname: 'NAS', sizeGB: 2000, freeSpaceGB: 600, usagePercent: 70 } },
      { volumeId: 'DDDD-4444', telemetry: { hostname: 'NAS' } },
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
            logicalDisks: [
              { deviceId: 'C:', volumeName: '系统', fileSystem: 'NTFS', sizeGB: 475, freeSpaceGB: 39, usagePercent: 91.8 },
            ],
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
          { serial: 'SN002', diskId: 'disk-2', model: 'WD Red', volumes: [{ volumeId: 'vol:BBBB-2222' }] },
        ],
        unassigned: [],
      },
    ],
    orphans: ['vol:ZZZZ-9999'],
    volumeAliases: { 'vol:BBBB-2222': '仓库盘' },
    partitionAliases: { '/partition/NAS/SN002/jbod0': '数据区' },
  };
}

test('hostDisksPageModel：主机 / 盘 / 卷 / 别名都摊开，剩余百分比按档上色', () => {
  const view = hostDisksPageModel({ doc: doc(), hostInfo: hostInfo(), from: 'group', at: Date.now() });
  assert.equal(view.stats.hosts, 2);
  assert.equal(view.stats.localHosts, 1, '本机主机要标出来');
  assert.equal(view.stats.disks, 2);
  assert.equal(view.stats.volumes, 3);
  assert.equal(view.stats.orphans, 1);
  assert.equal(view.stats.aliases, 1);

  const laptop = view.hosts[0];
  assert.equal(laptop.hostname, 'LAPTOP');
  assert.equal(laptop.local, true);
  assert.equal(laptop.disks.length, 1);
  assert.equal(laptop.disks[0].serial, 'SN001');
  assert.equal(laptop.disks[0].partitions.length, 1);
  assert.equal(laptop.disks[0].partitions[0].percent, 8, '分区剩 39/475 GB ≈ 8%');
  assert.equal(laptop.disks[0].partitions[0].band, 'low');

  const nas = view.hosts[1];
  const nasVolume = nas.disks[0].volumes[0];
  assert.equal(nasVolume.label, '仓库盘', '有别名就用别名');
  assert.equal(nasVolume.alias, '仓库盘');
  assert.equal(nasVolume.drive, 'X:');
  assert.equal(nasVolume.percent, 30, '遥测记的已用 70%，可用 30%');
  assert.equal(nasVolume.band, 'ok', '剩 30%（占用 70%）不报警');
  assert.equal(nasVolume.local, false, '别的机器上的卷不能标本机');

  const laptopVolume = laptop.disks[0].volumes;
  assert.equal(laptopVolume.length, 0, '同一盘符的分区已经画了容量，卷不能重复再画一遍');
  assert.equal(laptop.disks[0].partitions[0].volumeId, 'A401-6B8F', '分区要认出它对应的那条卷记录');
  assert.equal(view.orphans.length, 1);
  assert.equal(view.orphans[0].volumeId, 'ZZZZ-9999');
  assert.equal(view.aliases === undefined, true, '别名走 aliasRows，不另留一份');
  assert.equal(view.aliasRows[0].alias, '仓库盘');
  assert.equal(view.partitionRows[0].alias, '数据区');
  assert.equal(view.path, HOST_DISKS_PAGE_PATH);
});

test('renderHostDisksPageHtml：名字、SN、容量、百分比与两个入口都在页面上', () => {
  const view = hostDisksPageModel({ doc: doc(), hostInfo: hostInfo(), from: 'group', at: 1700000000000 });
  const html = renderHostDisksPageHtml(view);
  assert.match(html, /<span class="tier-tools-title">主机磁盘<\/span>/, '标题就是「主机磁盘」');
  assert.match(html, /data-action="hd-page-tab" data-tab="identity"/, '要能进「识别与映射」改数据');
  assert.match(html, /data-action="hd-page-refresh"/, '要能重读');
  assert.match(html, /<b>LAPTOP<\/b>/, '主机名要显示');
  assert.match(html, /SN001/, '磁盘序列号要显示');
  assert.match(html, /Samsung SSD 980/);
  assert.match(html, /仓库盘/, '卷别名要显示');
  assert.match(html, /hd-pct fp-ok"[^>]*>30%/, '剩 30%（占用 70%）是绿档');
  assert.match(html, /hd-pct fp-low"[^>]*>8%/, '剩 8% 走「快满」色');
  assert.match(html, /hd-band-low/);
  assert.match(html, /剩 600\.00 GiB \/ 1\.95 TiB/, '容量写「剩多少 / 总共」');
  assert.match(html, /本机<\/span>/, '本机主机/卷要有标记');
  assert.match(html, /未归属的卷/);
  assert.match(html, /数据区/, '分区别名也要列出来');
  assert.match(html, /host-disks\/host-disks\.v2\.json/, '要说清楚记录存在哪');
});

test('有盘符的分区 / 卷也要露出卷 ID：行内一个 chip，详情与磁盘卡片都写全', () => {
  const view = hostDisksPageModel({ doc: doc(), hostInfo: hostInfo(), from: 'group', at: 1700000000000 });
  const html = renderHostDisksPageHtml(view);
  // 分区行（C:）用盘符对上卷记录后，行内要显示卷 ID
  assert.match(html, /class="hd-row-volid" title="卷 ID A401-6B8F">A401-6B8F/);
  // 有别名、有盘符的卷（仓库盘 X:）同样要显示：主机区与「所有存储」两处都不展开就能看到
  assert.match(html, /class="hd-row-volid" title="卷 ID BBBB-2222">BBBB-2222/);
  assert.ok((html.match(/title="卷 ID BBBB-2222"/g) || []).length >= 2, '主机区与「所有存储」两处都要露出卷 ID');
  // 详情面板：卷 / 分区都有「卷 ID」这一项
  assert.match(html, /<dt>卷 ID<\/dt><dd>A401-6B8F<\/dd>/);
  assert.match(html, /<dt>卷 ID<\/dt><dd>BBBB-2222<\/dd>/);
  // 磁盘详情一次列出「盘符 → 卷 ID」——这段现在在磁盘独立页的盘卡上。
  const disksHtml = renderDisksPageHtml(view);
  assert.ok(disksHtml.includes('C: → A401-6B8F'));
  assert.ok(disksHtml.includes('X: → BBBB-2222'));

  // 没有盘符、label 已经是「卷 <ID 前 10 位>」的卷不重复贴 chip（ID 仍在详情里）
  assert.equal(view.orphans[0].volumeId, 'ZZZZ-9999');
  assert.ok(!html.includes('title="卷 ID ZZZZ-9999"'), 'label 已带 ID 的卷不再加行内 chip');
  assert.match(html, /<dt>卷 ID<\/dt><dd>ZZZZ-9999<\/dd>/);
});

test('renderHostDisksPageHtml：读不到文档时给出原因和出路，不留白屏', () => {
  const view = hostDisksPageModel({
    doc: null,
    error: '数据组与本机缓存都没有这份 host-disks 文档',
    notes: ['数据同步组未连接：读的是本机缓存'],
  });
  const html = renderHostDisksPageHtml(view);
  assert.match(html, /没有读到主机磁盘记录/);
  assert.match(html, /数据组与本机缓存都没有这份 host-disks 文档/);
  assert.match(html, /data-action="hd-page-tab" data-tab="identity"/, '空页也要给出路：进「识别与映射」读一次');
  assert.match(html, /data-action="hd-page-refresh"/);
  assert.doesNotMatch(html, /class="hd-row/, '没数据就不要摆空行');
  const side = hostDisksPageSidebar(view);
  assert.match(side, /没读到主机磁盘记录/, '读不到记录时不能说「所有卷都归到了主机」');
  assert.doesNotMatch(side, /所有卷都归到了主机/);
  assert.match(html, /记录没读到，不是 0 个卷/, '概览也不能把 0 卷说成「都归到了主机」');
  assert.doesNotMatch(html, /所有卷都归到了主机/);
});

test('parseQuotaSize：手填的容量文本能认出单位，认不出来就是 null', () => {
  assert.equal(parseQuotaSize('1.5 TB'), 1.5 * 1024 ** 4);
  assert.equal(parseQuotaSize('1000GB'), 1000 * 1024 ** 3);
  assert.equal(parseQuotaSize('2,000 GiB'), 2000 * 1024 ** 3);
  assert.equal(parseQuotaSize('512 MB'), 512 * 1024 ** 2);
  assert.equal(parseQuotaSize('500'), 500, '没单位按字节，不猜成 GB');
  assert.equal(parseQuotaSize(''), null, '空文本不是 0');
  assert.equal(parseQuotaSize('不限'), null, '认不出来就当不知道');
  assert.equal(parseQuotaSize(undefined), null);
});

/** 网盘登记：一条能算百分比的、一条只有总量的、一条什么都没填的。 */
function netDrives() {
  return [
    { dir: 'aliyun-1', seq: 1, backend: 'aliyun', label: '阿里云盘', total: '1 TB', free: '200 GB', sourceHost: 'NAS-01', upQuota: '10 GB', downQuota: '30 GB', upRemaining: '8 GB', downRemaining: '25 GB', quotaResetDay: '1', url: 'https://pan.aliyun.example/api', username: 'vivian', updatedAt: '2026-12-07T10:20:00+08:00', fileCount: 128, visible: true },
    { dir: '115-2', seq: 2, backend: '115', label: '115', total: '10 TB' },
    { dir: 'baidu-3', seq: 3, backend: 'baidu', label: '百度网盘', hasInfo: false, volumeId: 'vol:NET-1', drive: 'Z:' },
  ];
}

test('hostDisksPageModel：网盘登记进清单，容量能算才有百分比', () => {
  const view = hostDisksPageModel({ doc: null, netDrives: netDrives(), error: '没读到记录' });
  assert.equal(view.stats.netdrives, 3);
  const aliyun = view.netdrives.find((row) => row.name === '阿里云盘');
  assert.equal(aliyun.percent, 20, '200GB / 1TB = 20%');
  assert.equal(aliyun.band, 'warn');
  assert.equal(aliyun.totalText, '1 TB');
  const onlyTotal = view.netdrives.find((row) => row.name === '115');
  assert.equal(onlyTotal.percent, null, '只有总容量没有剩余，不能算成 100% 或 0%');
  assert.equal(onlyTotal.band, 'unknown');
  const bare = view.netdrives.find((row) => row.name === '百度网盘');
  assert.equal(bare.percent, null);
  assert.equal(bare.hasInfo, false, 'info.json 缺失要标出来');
  assert.equal(bare.volumeId, 'NET-1');
  // 排序按后端名，稳定可预期
  assert.deepEqual(view.netdrives.map((row) => row.backend), ['115', 'aliyun', 'baidu']);
  // 没有 host-disks 文档时，网盘仍要能看
  const html = renderHostDisksPageHtml(view);
  assert.match(html, /网盘/, '网盘块要在');
  assert.match(html, /阿里云盘/);
  assert.match(html, /data-action="net-drive-edit"/, '网盘卡片要有编辑入口');
  assert.match(html, /info\.json 缺失或损坏/);
  assert.match(html, /没有读到主机磁盘记录/, '磁盘记录缺失仍然要说清楚');
  assert.match(html, /网盘 3 个/, '工具条上要能看出网盘数量');
});

test('renderHostDisksPageHtml：网盘卡片带剩余百分比与档位色，空登记给说明', () => {
  const view = hostDisksPageModel({ doc: doc(), hostInfo: hostInfo(), netDrives: netDrives(), from: 'group', at: 1700000000000 });
  const html = renderHostDisksPageHtml(view);
  assert.match(html, /data-hd-block="netdrives"/);
  assert.match(html, /hd-net hd-band-warn/, '剩 20% 是「吃紧」档');
  assert.match(html, /hd-pct fp-warn"[^>]*>20%/, '网盘也写剩余百分比');
  assert.match(html, /总 1 TB · 剩 200 GB/, '手填容量原样显示');
  assert.match(html, /3 个网盘 · 容量填多少显示多少/, '要说明容量是手填的，不是实测');
  const empty = hostDisksPageModel({ doc: doc(), hostInfo: hostInfo(), netDrives: [] });
  const emptyHtml = renderHostDisksPageHtml(empty);
  assert.match(emptyHtml, /还没有登记网盘/, '没登记要说怎么登记，而不是空一块');
  assert.match(emptyHtml, new RegExp(NET_DRIVE_REGISTRY_PATH.replace(/[/.]/g, '\\$&')), '要说清网盘登记存在哪');
});

test('所有存储清单：卷 / 分区 / 网盘同列，网盘带上传下载配额', () => {
  const view = hostDisksPageModel({ doc: doc(), hostInfo: hostInfo(), netDrives: netDrives() });
  const kinds = view.storages.reduce((acc, row) => { acc[row.kind] = (acc[row.kind] || 0) + 1; return acc; }, {});
  assert.equal(kinds.partition, 1, '分区只算一次');
  assert.equal(kinds.volume, 4, '磁盘上的卷 + 未归属 + 孤儿 + 只登记过的卷');
  assert.equal(kinds.net, 3, '网盘与卷在同一张清单里');
  assert.equal(view.storages.length, 8);

  const net = view.storages.find((row) => row.kind === 'net' && row.label === '阿里云盘');
  assert.match(net.quota, /上传 10 GB\/月/, '上传配额要露出来');
  assert.match(net.quota, /下载 30 GB\/月/);
  assert.match(net.quota, /上传剩 8 GB/);
  assert.match(net.quota, /每月 1 日重算/);
  assert.equal(net.percent, 20, '网盘跟卷一样有剩余百分比');
  assert.equal(net.band, 'warn');

  const html = renderHostDisksPageHtml(view);
  assert.match(html, /data-hd-block="storages"/, '清单要成为一块');
  assert.match(html, /所有存储/);
  assert.match(html, /上传 10 GB\/月 · 下载 30 GB\/月/, '网盘行里写配额');
  assert.match(html, /data-kind="net"/);
  assert.match(html, /4 卷 · 1 分区 · 3 网盘/, '标题上给计数');
});

test('quotaTextOf：没填就不写，填了就按原文拼', () => {
  assert.equal(quotaTextOf({}), '');
  assert.equal(quotaTextOf({ upQuota: '1G' }), '上传 1G/月');
  assert.equal(quotaTextOf({ quotaResetDay: '5' }), '每月 5 日重算');
});

test('折叠：块都是 details，缺省展开，记住哪块收起', () => {
  const view = hostDisksPageModel({ doc: doc(), hostInfo: hostInfo(), netDrives: netDrives() });
  const html = renderHostDisksPageHtml(view);
  // 磁盘那一层已经挪到独立页（kind hd-disks），概览页的九块变成八块。
  for (const name of ['stats', 'storages', 'hosts', 'netdrives', 'aliases', 'tree', 'files', 'notes']) {
    assert.match(html, new RegExp(`data-hd-fold="${name}"`), `每一块都要能折叠：${name}`);
  }
  assert.equal((html.match(/<details[^>]*data-hd-fold/g) || []).length, 8, '八块各一个 details');
  assert.equal((html.match(/ data-hd-fold="[^"]+" open>/g) || []).length, 8, '缺省全展开');

  view.folded = { ...HOST_DISKS_FOLD_DEFAULT, notes: true, hosts: true };
  const folded = renderHostDisksPageHtml(view);
  assert.match(folded, /data-hd-fold="notes">/, '收起的那块不带 open');
  assert.match(folded, /data-hd-fold="hosts">/);
  assert.match(folded, /data-hd-fold="stats" open>/, '没动过的照旧展开');
});

test('折叠状态：坏数据当没存过，只认块名与布尔', () => {
  assert.deepEqual(readFoldState(''), HOST_DISKS_FOLD_DEFAULT);
  assert.deepEqual(readFoldState('not json'), HOST_DISKS_FOLD_DEFAULT);
  assert.deepEqual(readFoldState('{"hosts": true}').hosts, true);
  assert.equal(readFoldState('{"unknown": true}').unknown, undefined, '不认识的块名不认');
  assert.equal(readFoldState('{"hosts": "yes"}').hosts, false, '不是布尔就当没填');
  const round = readFoldState(serializeFoldState({ hosts: true, notes: true }));
  assert.equal(round.hosts, true);
  assert.equal(round.notes, true);
  assert.equal(round.stats, false);
});

test('详情：每一行都能点开，写清数据来源、上报时间与原始字段', () => {
  const view = hostDisksPageModel({ doc: doc(), hostInfo: hostInfo(), netDrives: netDrives(), from: 'group', at: 1700000000000 });
  const html = renderHostDisksPageHtml(view);
  assert.match(html, /data-hd-store/, '行要能识别出「这里可点」');
  assert.match(html, /class="hd-detail" hidden/, '缺省收起，点开才占地方');
  assert.match(html, /数据来源/, '要写数据来源');
  assert.match(html, /上报 \/ 更新/, '要写上报时间');
  assert.match(html, /host-disks\/host-disks\.v2\.json（host-disks 文档）/);
  assert.match(html, /\/drive-registry\.json（网盘信息登记）/, '网盘要说清来自登记，不是磁盘遥测');
  // 原始字段不筛：分区有 deviceId / usagePercent，网盘有 url / username / updatedAt。
  assert.match(html, /设备 ID/);
  assert.match(html, /已用（%）/);
  assert.match(html, /地址/);
  assert.match(html, /用户名/);
  assert.match(html, /更新时间/);
  assert.match(html, /遥测/, '嵌套的 telemetry 拍平后也要在');
  assert.match(html, /所属主机/, '分区/卷要能看出挂在哪台机器');
  assert.match(html, /所在磁盘 SN/, '分区/卷要能看出在哪块盘');
});

test('timeText：ISO 文本能变成人话，认不出来的原样写', () => {
  assert.equal(timeText(''), '');
  const iso = timeText('2026-12-07T10:20:00+08:00');
  assert.match(iso, /2026/);
  assert.equal(timeText('上周三'), '上周三');
});

test('详情接线：点到按钮上不抢详情开合', async () => {
  const dashboard = await fs.readFile(path.join(ROOT, 'web', 'tier-dashboard.js'), 'utf8');
  assert.ok(dashboard.includes("closest?.('[data-hd-store]')"), '要认出可点开的行');
  assert.ok(dashboard.includes("closest?.('[data-action]')"), '点在按钮上不触发详情');
  assert.ok(dashboard.includes("querySelector('.hd-detail')"));
});

test('tier-view：层位设置里挂了主机磁盘管理的入口', () => {
  const html = renderConfigHtml({
    path: 'tier/config/tier-config.json',
    connected: true,
    sync: null,
    degraded: [],
    generatedAt: Date.now(),
    missingConfig: false,
    editor: {
      path: 'tier/config/tier-config.json',
      options: [],
      tiers: [{ id: 'Hot', disks: [], alwaysOnline: false, offsite: false }],
    },
    editorAll: null,
    filter: { tag: '', free: 'all', sort: 'letter' },
    matrix: null,
  });
  assert.match(html, /data-action="tier-open-host-disks"/, '入口要长在层位设置里');
  assert.match(html, />主机磁盘</, '入口名字统一叫「主机磁盘」');

  // 组没连上 / 缺配置时，层位设置整块是空态，入口不能跟着一起消失。
  const bare = renderConfigHtml({
    path: 'tier/config/tier-config.json',
    connected: false,
    sync: null,
    degraded: ['数据同步组未连接'],
    missingConfig: true,
    editor: null,
    editorAll: null,
    matrix: null,
  });
  assert.match(bare, /data-action="tier-open-host-disks"/, '缺配置时工具条上也要有这个入口');
});

test('目录树并进概览页：页面里有「按树看」，侧栏与首屏不再重复挂入口', async () => {
  const view = hostDisksPageModel({ doc: doc(), hostInfo: hostInfo(), netDrives: netDrives(), from: 'group', at: 1700000000000 });
  const html = renderHostDisksPageHtml(view);
  assert.match(html, /data-hd-block="tree"/, '概览页要有按树看这一块');
  assert.match(html, /data-action="hd-open-tree"/, '树从这一页点进去');
  assert.match(html, /主机 → 盘 → 卷 → 目录/, '要说清树里点的是什么');
  assert.match(html, /2 台主机 \/ 2 块盘/, '树块要报主机与盘的数量');

  const [app, dashboard] = await Promise.all([
    fs.readFile(path.join(ROOT, 'web', 'app.js'), 'utf8'),
    fs.readFile(path.join(ROOT, 'web', 'tier-dashboard.js'), 'utf8'),
  ]);
  assert.doesNotMatch(app, /data-action="hd" data-path=""><span class="icon icon-dir"><\/span>主机磁盘/, '侧栏不再挂第二个只读入口');
  assert.doesNotMatch(app, /drive-card network-storage" data-action="hd"/, '首屏也不重复出卡片');
  assert.match(app, /let hdCrumbParts = \[\{ label: '按树看'/, '树页自己的面包屑改成按树看');
  assert.match(app, /parts\.push\(\{ label: '主机磁盘', target: \{ kind: 'host-disks' \} \}\)/, '树页面包屑从主机磁盘页下来');
  assert.match(dashboard, /hd-open-tree/, '点击要能进树');
});

test('折叠状态在页面接线里落地：读 localStorage、toggle 时写回', async () => {
  const dashboard = await fs.readFile(path.join(ROOT, 'web', 'tier-dashboard.js'), 'utf8');
  assert.match(dashboard, /HOST_DISKS_FOLD_KEY/, '要用同一个存储 key');
  assert.match(dashboard, /addEventListener\('toggle'/, 'details 的 toggle 要有人接');
  assert.match(dashboard, /localStorage\.setItem\(HOST_DISKS_FOLD_KEY/, '展开/收起要写回本机');
  assert.match(dashboard, /view\.folded = hostDisksFoldState\(\)/, '重画时按记住的状态来');
  assert.match(dashboard, /data-hd-fold/, '认块名靠这个属性');
});

test('路由接线：kind host-disks 有渲染分派、面包屑、侧栏与 hash 快照', async () => {
  const [app, location, dashboard] = await Promise.all([
    fs.readFile(path.join(ROOT, 'web', 'app.js'), 'utf8'),
    fs.readFile(path.join(ROOT, 'web', 'location.js'), 'utf8'),
    fs.readFile(path.join(ROOT, 'web', 'tier-dashboard.js'), 'utf8'),
  ]);
  assert.match(app, /renderHostDisksPage/, 'app.js 要 import 并调用这一页的渲染');
  assert.match(app, /target\.kind === 'host-disks'/, 'render() 要分派 host-disks');
  assert.match(app, /action === 'host-disks'/, '侧栏/卡片点击要能进这一页');
  assert.match(app, /'host-disks': '主机磁盘'/, '模式名要有人话');
  assert.match(location, /k: 'host-disks'/, '刷新后要能回到同一页');
  assert.match(location, /snap\.k === 'host-disks'/, '从 hash 恢复要认这个 kind');
  assert.match(dashboard, /tier-open-host-disks/, '层位设置的入口要走导航');
  assert.match(dashboard, /hd-page-tab/, '页内 tab 切换要有人接');
  assert.match(dashboard, /hd-page-refresh/, '「重新读取」要重跑这一页');
  assert.match(dashboard, /export async function renderHostDisksPage/, '页面渲染要导出给 app.js');
});

test('style.css：主机卡片宽屏并排、窄屏一列，百分比四档有颜色', async () => {
  const css = await fs.readFile(path.join(ROOT, 'web', 'style.css'), 'utf8');
  assert.match(css, /\.hd-hosts\s*\{[^}]*grid-template-columns:\s*repeat\(auto-fill,\s*minmax\(360px,\s*1fr\)\)/, '电脑上一行能并排几张卡');
  assert.match(css, /@media \(max-width: 640px\)\s*\{[^}]*\.hd-hosts\s*\{\s*grid-template-columns:\s*1fr/, '手机上一列');
  assert.match(css, /\.hd-band-ok\s*\{[^}]*border-left-color:\s*#1a7f4b/, '够用是绿');
  assert.match(css, /\.hd-band-warn\s*\{[^}]*border-left-color:\s*#b26a00/, '吃紧是黄');
  assert.match(css, /\.hd-band-low\s*\{[^}]*border-left-color:\s*var\(--danger\)/, '快满是红');
  assert.match(css, /\.hd-pct\.fp-unknown\s*\{/, '容量未知也要有颜色');
  assert.match(css, /\.hd-row-meta\s*\{[^}]*text-overflow:\s*ellipsis/, '装不下就省略号，不藏内容');
});

test('打开页面就读设备上报：ufs-nodes 原始记录直接归并成同一份文档', async () => {
  const { buildLiveDoc } = await import('../web/host-disks-live.js');
  const raws = [{
    host_info: { device_uuid: 'u1', hostname: 'PC-1', device_name: 'PC-1' },
    physical_disks: [{ DeviceID: '\\\\.\\PHYSICALDRIVE0', SerialNumber: 'SN-A', Model: 'SSD-X' }],
    logical_disks: [{ DeviceID: 'C:', VolumeName: 'System', FileSystem: 'NTFS', SizeGB: 500, FreeSpaceGB: 39, UsagePercent: 92 }],
    disk_partition_mappings: [{ PhysicalDisk: '\\\\.\\PHYSICALDRIVE0', PhysicalDiskSerial: 'SN-A', LogicalDisk: 'C:' }],
  }];
  const live = buildLiveDoc({ raws, at: 1700000000000 });
  assert.equal(live.rawCount, 1, '要报出读了几份上报');
  assert.equal(live.doc.hosts.length, 1, '一台主机');
  assert.equal(live.doc.hosts[0].hostname, 'PC-1');
  assert.equal(live.doc.hosts[0].disks[0].serial, 'SN-A', '盘按 SN 归组');
  assert.ok(live.doc.generatedAt, '文档要带生成时间，详情里的上报时间就用它');
  assert.equal(live.at, 1700000000000);
});

test('页面写明数据来自设备上报，详情也认这个来源', () => {
  const view = hostDisksPageModel({
    doc: doc(), hostInfo: hostInfo(), netDrives: netDrives(), from: 'telemetry', at: 1700000000000,
  });
  const html = renderHostDisksPageHtml(view);
  assert.match(html, /设备上报/, '概览要说明是设备上报而不是数据组旧记录');
  assert.match(html, /ufs-nodes/, '要说清读的是 ufs-nodes/');
  assert.match(html, /hd-store-wrap/, '详情行还在');
});

test('dashboard 接线：打开页面先读遥测，读不到才退数据组 / 本机缓存', async () => {
  const dashboard = await fs.readFile(path.join(ROOT, 'web', 'tier-dashboard.js'), 'utf8');
  assert.match(dashboard, /from '\.\/host-disks-live\.js'/, '要接上实时归并模块');
  assert.match(dashboard, /loadLiveHostDisks\(/, '打开页面要读设备上报');
  assert.match(dashboard, /from: 'telemetry'/, '视图要知道数据来自设备上报');
  assert.match(dashboard, /force/, '「重新读取」要能强制跳过缓存');
});

test('存储标签：标签文本解析成数组，重复 / 空白丢掉', async () => {
  const { parseTags } = await import('../web/storage-meta-store.js');
  assert.deepEqual(parseTags('系统盘, 常用  备份、系统盘'), ['系统盘', '常用', '备份']);
  assert.deepEqual(parseTags(''), []);
  assert.deepEqual(parseTags('   '), []);
  assert.deepEqual(parseTags(null), []);
});

test('存储标签：卷 / 分区 / 网盘各有稳定 key，详情里能找回同一条', async () => {
  const { storageMetaKey } = await import('../web/storage-meta-store.js');
  assert.equal(storageMetaKey({ kind: 'volume', volumeId: 'vol:BBBB-2222' }), 'vol:BBBB-2222');
  assert.equal(
    storageMetaKey({ kind: 'partition', hostname: 'NAS', deviceId: 'X:', hostRaw: { hostname: 'NAS' }, disk: { serial: 'SN002' } }),
    'part:NAS/SN002/X:',
  );
  assert.equal(storageMetaKey({ kind: 'net', dir: '159-1', label: '159' }), 'net:159-1');
});

test('存储标签：坏数据当没有，合法的只留 tags / note', async () => {
  const { normalizeStorageMeta } = await import('../web/storage-meta-store.js');
  const out = normalizeStorageMeta({
    v: 1,
    items: {
      'vol:A': { tags: ['系统盘', '系统盘', ''], note: '装系统的' },
      'vol:B': { tags: 'not-array', note: 42 },
      'vol:C': null,
    },
  });
  assert.deepEqual(out['vol:A'].tags, ['系统盘']);
  assert.equal(out['vol:A'].note, '装系统的');
  assert.ok(!out['vol:B'], '不是数组的标签整条丢掉');
  assert.ok(!out['vol:C']);
});

test('数据来源要指名文件：卷标 struct，分区标 ufs-nodes，并列出读到的 JSON', () => {
  const sources = {
    files: [
      { name: 'uuid-1_disks.json', kind: 'detail', identity: 'uuid-1', hostname: 'LAPTOP' },
      { name: 'nas_disks.json', kind: 'detail', identity: 'uuid-2', hostname: 'NAS' },
    ],
    structFiles: [{ name: 'struct/BBBB-2222.json', volumeId: 'BBBB-2222' }],
    volumeSources: { 'BBBB-2222': ['struct/BBBB-2222.json'] },
  };
  const view = hostDisksPageModel({
    doc: doc(), hostInfo: hostInfo(), netDrives: netDrives(), from: 'telemetry', at: 1700000000000, sources,
  });
  const volume = view.storages.find((row) => row.volumeId === 'BBBB-2222');
  assert.deepEqual(volume.sourceFiles, ['struct/BBBB-2222.json', 'ufs-nodes/nas_disks.json'], '卷是清单 + 遥测两处来的');
  const part = view.storages.find((row) => row.kind === 'partition');
  assert.ok(part.sourceFiles.includes('ufs-nodes/uuid-1_disks.json'), '分区要说清是哪份遥测');

  const html = renderHostDisksPageHtml(view);
  assert.match(html, /struct\/BBBB-2222\.json/, '详情里要有清单文件名');
  assert.match(html, /ufs-nodes\/uuid-1_disks\.json/, '详情里要有遥测文件名');
  assert.match(html, /data-hd-block="files"/, '要有一块列所有读到的 JSON');
  assert.match(html, /ufs-nodes\/nas_disks\.json/, '文件清单里要列出每份遥测');
  assert.match(html, /storage-meta\.json/, '人工标注那份文件也要在清单里');
});

test('磁盘层单独成块：盘身份是 SN，容量按分区合计，盘符只是卷的挂载名', () => {
  const view = hostDisksPageModel({ doc: doc(), hostInfo: hostInfo(), from: 'group', at: 1700000000000 });
  assert.equal(view.disks.length, 2, '两块物理盘各一行，不按卷 / 盘符拆');
  const laptop = view.disks.find((disk) => disk.serial === 'SN001');
  assert.ok(laptop, '盘用 SN 认');
  assert.equal(laptop.label, 'SN001');
  assert.equal(laptop.hostname, 'LAPTOP');
  assert.equal(laptop.partitionsCount, 1, '盘上分区计数');
  assert.equal(laptop.sizeBytes, 475 * 1024 ** 3, '容量按分区合计');
  assert.equal(laptop.percent, 8, '剩余比例按盘上分区合计算');
  assert.equal(laptop.segments.length, 1, '盘上每个分区 / 卷都收成一段，给磁盘页的盘带用');

  const html = renderHostDisksPageHtml(view);
  assert.doesNotMatch(html, /data-hd-block="disks"/, '磁盘这一层是页内一档，概览页不再摊一遍');
  assert.match(html, /data-action="hd-page-tab" data-tab="disks"/, '概览页留一个进「盘与卷」的 tab 入口');
});

test('没遥测的清单卷（OpenList 这类）：来源只写自己的 struct 分片，不冒充 ufs-nodes', () => {
  const d = doc();
  d.volumes.push({ volumeId: 'OPENLIST-1', label: 'openlist-abc', drive: '' });
  const view = hostDisksPageModel({
    doc: d, hostInfo: hostInfo(), from: 'telemetry', at: 1700000000000,
    sources: {
      files: [{ name: 'uuid-1_disks.json', kind: 'detail', identity: 'uuid-1', hostname: 'LAPTOP' }],
      structFiles: [{ name: 'struct/OPENLIST-1.json', volumeId: 'OPENLIST-1' }],
      volumeSources: { 'OPENLIST-1': ['struct/OPENLIST-1.json'] },
    },
  });
  const row = view.storages.find((item) => item.volumeId === 'OPENLIST-1');
  assert.ok(row, '清单里的卷要出现在所有存储里');
  assert.deepEqual(row.sourceFiles, ['struct/OPENLIST-1.json'], '只有 struct 分片，没有 ufs-nodes');
});

test('没对应磁盘的卷可以归到已有盘：卷并进那块盘，不再算未归属', () => {
  const view = hostDisksPageModel({
    doc: doc(), hostInfo: hostInfo(), from: 'group', at: 1700000000000,
    diskMap: { 'vol:XXXX-0000': { serial: 'SN001', model: 'Samsung SSD 980', hostname: 'LAPTOP', manual: false } },
  });
  const laptop = view.disks.find((disk) => disk.serial === 'SN001');
  assert.equal(laptop.volumesCount, 1, '人工指定的卷算进这块盘');
  assert.equal(view.hosts.find((host) => host.hostname === 'LAPTOP').unassigned.length, 0, '不再留在未归属');
  const row = view.storages.find((item) => item.volumeId === 'XXXX-0000');
  assert.equal(row.disk?.serial, 'SN001', '所有存储里要能看出它归了哪块盘');
  const html = renderHostDisksPageHtml(view);
  assert.match(html, /盘 SN001/, '行上写出所属盘');
  assert.match(html, /data-hd-row-disk="SN001"/, '行名旁要有归属盘徽标，不能只藏在详情里');
});

test('归盘指向的卷已经作为该盘分区出现时：只补标记，不新增一行（同一卷 ID 两行）', () => {
  // 2026-12-26 的实例：1EFA-B734 / 58D0-CCB4 / 78DD-162C 三个卷既按盘符对上了
  // WD 盘的 D:/E:/I: 分区，又被 volume-disk-map 人工归到同一块盘，
  // 结果盘卡上同一卷 ID 出现两行、容量算两遍。
  const view = hostDisksPageModel({
    doc: doc(), hostInfo: hostInfo(), from: 'group', at: 1700000000000,
    diskMap: { 'vol:A401-6B8F': { serial: 'SN001', model: 'Samsung SSD 980', hostname: 'LAPTOP', manual: false } },
  });
  const laptop = view.hosts.find((host) => host.hostname === 'LAPTOP').disks[0];
  assert.equal(laptop.partitions.length, 1);
  assert.equal(laptop.volumes.length, 0, '已被分区占掉的卷不再单列');
  assert.equal(laptop.partitions[0].diskAssigned, true, '人工归盘的标记补到分区上');
  const ids = [...laptop.partitions.map((p) => p.volumeId), ...laptop.volumes.map((v) => v.volumeId)].map(lower);
  assert.equal(new Set(ids).size, ids.length, '同一块盘上卷 ID 不能重复');
  const rows = view.storages.filter((row) => lower(row.volumeId) === 'a401-6b8f');
  assert.equal(rows.length, 1, '这条卷只出现一次');
  assert.equal(rows[0].kind, 'partition', '由分区那一行代表它');
});

test('记录里同一个卷 ID 写了两遍：盘上只画一段，容量不合计算两遍', () => {
  const dup = doc();
  dup.hosts[1].disks[0].volumes = ['vol:BBBB-2222', 'vol:BBBB-2222'];
  const view = hostDisksPageModel({ doc: dup, hostInfo: hostInfo(), from: 'group', at: 1700000000000 });
  const nas = view.hosts.find((host) => host.hostname === 'NAS').disks[0];
  assert.equal(nas.volumes.length, 1, '同一个卷只留一行');
  const row = view.storages.filter((item) => lower(item.volumeId) === 'bbbb-2222');
  assert.equal(row.length, 1, '所有存储里也只有一条');
});

test('同一个 SN 在两条主机记录里都出现：归盘只挂到该卷真正在的那块盘', () => {
  // 2026-12-26 的实例：58D0-CCB4 是本机 WD20EARX（SN WD-WCAZAK926835）上的 E:，
  // 但旧机 vivi-old-desktop 的记录里也有同 SN 的一块盘，volume-disk-map 那条
  // 又把 hostname 写成旧机 UUID。以前只按 SN 找盘 → 同一个卷 ID 同时出现在两块盘里。
  const d = doc();
  d.hosts[0].disks[0] = {
    serial: 'WD-SN',
    diskId: 'WD-SN',
    model: 'WDC WD20EARX',
    deviceId: '\\\\.\\PHYSICALDRIVE1',
    logicalDisks: [{ deviceId: 'E:', volumeName: '资料', fileSystem: 'NTFS', sizeGB: 1000, freeSpaceGB: 200 }],
    volumes: ['vol:58D0-CCB4'],
  };
  d.hosts[0].unassigned = [];
  d.volumes.push({ volumeId: '58D0-CCB4', drive: 'E:', telemetry: { hostname: 'LAPTOP' } });
  d.hosts.push({
    hostId: 'old-uuid',
    hostname: 'vivi-old-desktop',
    deviceUuid: 'old-uuid',
    local: false,
    online: false,
    disks: [{ serial: 'WD-SN', diskId: 'WD-SN', model: 'WDC WD20EARX', volumes: [] }],
    unassigned: [],
  });
  const view = hostDisksPageModel({
    doc: d,
    hostInfo: hostInfo(),
    from: 'group',
    at: 1,
    diskMap: { 'vol:58D0-CCB4': { serial: 'WD-SN', diskId: 'WD-SN', hostname: 'old-uuid', manual: false } },
  });
  const owners = [];
  for (const host of view.hosts) {
    for (const disk of host.disks) {
      if (disk.partitions.some((p) => lower(p.volumeId) === '58d0-ccb4')) owners.push(`${host.hostname}/part`);
      if (disk.volumes.some((v) => lower(v.volumeId) === '58d0-ccb4')) owners.push(`${host.hostname}/vol`);
    }
  }
  assert.deepEqual(owners, ['LAPTOP/part'], '只算在本机那块盘的分区上，不再挂到旧机同名盘');
  const oldDisk = view.hosts.find((host) => host.hostname === 'vivi-old-desktop').disks[0];
  assert.equal(oldDisk.volumes.length, 0, '旧机那块盘上不再多一条卷');
});

test('归盘表写的主机是 UUID 也要认：优先挂到那台机的盘，不是先扫到的同名盘', () => {
  const d = doc();
  d.hosts[0].disks[0] = { serial: 'SHARED-SN', diskId: 'SHARED-SN', model: '同型号', volumes: [] };
  d.hosts[0].unassigned = ['vol:EEEE-5555'];
  d.volumes.push({ volumeId: 'EEEE-5555', telemetry: { hostname: 'NAS' } });
  d.hosts.push({
    hostId: 'other-uuid',
    hostname: '另一台',
    deviceUuid: 'other-uuid',
    local: false,
    online: true,
    disks: [{ serial: 'SHARED-SN', diskId: 'SHARED-SN', model: '同型号', volumes: [] }],
    unassigned: [],
  });
  const view = hostDisksPageModel({
    doc: d,
    hostInfo: hostInfo(),
    from: 'group',
    at: 1,
    diskMap: { 'vol:EEEE-5555': { serial: 'SHARED-SN', hostname: 'other-uuid', manual: false } },
  });
  assert.equal(view.hosts.find((host) => host.hostname === '另一台').disks[0].volumes.length, 1, '按 UUID 认到「另一台」');
  assert.equal(view.hosts.find((host) => host.hostname === 'LAPTOP').disks[0].volumes.length, 0, '不挂到先扫到的 LAPTOP 同类盘');
});

test('同一条卷被两块盘的记录各列一次：盘符对上那块分区，卷 ID 补在分区上，另一块盘不再画', () => {
  // 2026-12-26 的实例：58D0-CCB4（E:）既出现在 USB 盘 080305BB2200WBCVZR5C 的卷列表里（记录归并），
  // 又确实是 WD-WCAZAK926835 的 E: 分区（分区没认到卷 ID）。页面上就成了同一卷 ID 挂两块盘。
  const d = doc();
  d.volumes.push({ volumeId: '58D0-CCB4', drive: 'E:', telemetry: { hostname: 'LAPTOP', sizeGB: 1179, freeSpaceGB: 0 } });
  d.hosts[0].disks = [
    {
      serial: 'WD-SN',
      diskId: 'WD-SN',
      deviceId: '\\\\.\\PHYSICALDRIVE1',
      logicalDisks: [{ deviceId: 'E:', sizeGB: 1179, freeSpaceGB: 0, online: false }],
      volumes: [],
    },
    {
      serial: 'USB-SN',
      diskId: 'USB-SN',
      deviceId: '\\\\.\\PHYSICALDRIVE2',
      logicalDisks: [],
      volumes: ['vol:58D0-CCB4'],
    },
  ];
  d.hosts[0].unassigned = [];
  const view = hostDisksPageModel({
    doc: d,
    hostInfo: hostInfo(),
    from: 'group',
    at: 1,
    diskMap: { 'vol:58D0-CCB4': { serial: 'WD-SN', hostname: 'h1' } },
  });
  const hosts = view.hosts.find((host) => host.hostname === 'LAPTOP');
  const wd = hosts.disks.find((disk) => disk.serial === 'WD-SN');
  const usb = hosts.disks.find((disk) => disk.serial === 'USB-SN');
  assert.equal(wd.partitions.length, 1, 'WD 盘只有 E: 一个分区');
  assert.equal(wd.partitions[0].volumeId, '58D0-CCB4', '分区上补出卷 ID，不再写「清单没扫到」');
  assert.equal(wd.volumes.length, 0, '不再在 WD 盘上多列一条卷');
  assert.equal(usb.volumes.length, 0, '另一块盘的那条卷被去掉：一块空间只算一次');
  const rows = view.storages.filter((row) => lower(row.volumeId) === '58d0-ccb4');
  assert.equal(rows.length, 1, '所有存储里只有一行');
  assert.equal(rows[0].disk?.serial, 'WD-SN', '归到盘符真正所在的那块盘');
});

test('同一个卷 ID 出现在两块盘上时按证据留一处：分区 > 人工归盘 > 记录归并', () => {
  const d = doc();
  d.volumes.push({ volumeId: '58D0-CCB4', drive: 'E:', telemetry: { hostname: 'LAPTOP', sizeGB: 1179 } });
  d.hosts[0].disks = [
    {
      serial: 'WD-SN',
      diskId: 'WD-SN',
      logicalDisks: [{ deviceId: 'E:', sizeGB: 1179, freeSpaceGB: 0 }],
      volumes: [],
    },
    { serial: 'USB-SN', diskId: 'USB-SN', logicalDisks: [], volumes: ['vol:58D0-CCB4'] },
  ];
  d.hosts[0].unassigned = [];
  const view = hostDisksPageModel({ doc: d, hostInfo: hostInfo(), from: 'group', at: 1 });
  const hosts = view.hosts.find((host) => host.hostname === 'LAPTOP');
  const usb = hosts.disks.find((disk) => disk.serial === 'USB-SN');
  assert.equal(usb.volumes.length, 0, '记录归并那条让位给分区');
  const ids = view.disks.flatMap((disk) => disk.segments.map((seg) => lower(seg.volumeId)).filter(Boolean));
  assert.equal(ids.filter((id) => id === '58d0-ccb4').length, 1, '全页只出现一次');
});

test('同一块盘上分区已经认到卷 ID 时，人工归盘不再在同一块盘上多画一段', () => {
  const d = doc();
  d.volumes.push({ volumeId: '58D0-CCB4', drive: 'E:', telemetry: { hostname: 'LAPTOP', sizeGB: 1179 } });
  d.hosts[0].disks = [
    {
      serial: 'WD-SN',
      diskId: 'WD-SN',
      logicalDisks: [{ deviceId: 'E:', sizeGB: 1179, freeSpaceGB: 0 }],
      volumes: [],
    },
  ];
  d.hosts[0].unassigned = [];
  const view = hostDisksPageModel({
    doc: d,
    hostInfo: hostInfo(),
    from: 'group',
    at: 1,
    diskMap: { 'vol:58D0-CCB4': { serial: 'WD-SN', hostname: 'h1' } },
  });
  const host = view.hosts.find((h) => h.hostname === 'LAPTOP');
  const disk = host.disks.find((x) => x.serial === 'WD-SN');
  assert.equal(disk.partitions.length, 1, '分区还是一段');
  assert.equal(disk.partitions[0].volumeId, '58D0-CCB4');
  assert.equal(disk.volumes.length, 0, '人工归盘那行让位给分区，不再并排画第二段');
  const segs = view.disks.flatMap((x) => x.segments.map((s) => lower(s.volumeId))).filter(Boolean);
  assert.equal(segs.filter((id) => id === '58d0-ccb4').length, 1, '整页只剩一处');
});

test('盘与卷：卷 ID 空也说清「为什么算在这块盘上」，不把它当没归属', () => {
  // 2026-12-26 的实例：DESKTOP-QAESO0P 的 C:、VIVI-OLD-LAPTOP 的 C: 在盘上，
  // 但 struct 清单里没有同盘符的卷，卷 ID 只能是空的。归盘依据来自遥测的分区映射。
  const d = doc();
  d.hosts[0].disks[0].volumes = [];
  d.volumes = d.volumes.filter((v) => v.volumeId !== 'A401-6B8F');
  const view = hostDisksPageModel({ doc: d, hostInfo: hostInfo(), from: 'telemetry', at: 1 });
  const part = view.hosts[0].disks[0].partitions[0];
  assert.equal(part.volumeId, '', '清单没扫到，卷 ID 就是空');
  assert.equal(part.attachShort, '遥测分区映射');
  assert.match(part.attachReason, /主机上报（ufs-nodes）/);
  assert.match(part.attachReason, /PHYSICALDRIVE0/);
  assert.match(part.attachReason, /清单里没有同盘符的卷记录/, '要说清为什么卷 ID 是空的');

  const html = renderDisksPageHtml(view);
  assert.match(html, /<th>卷 ID<\/th><th>归盘依据<\/th>/, '卷表里单列一栏「归盘依据」');
  assert.match(html, /清单没扫到/, '卷 ID 空不写「记录里没写」，要说清单没扫到');
  assert.match(html, /class="hdb-attach hdb-attach-partition" title="[^"]*主机上报（ufs-nodes）/, '依据挂在 title 里可查全文');
  // 概览页「所有存储」里的分区行，详情里也要有这条依据。
  const overview = renderHostDisksPageHtml(view);
  assert.match(overview, /<dt>归盘依据<\/dt><dd>主机上报（ufs-nodes）/, '详情里也列出来');
});

test('盘与卷：记录归并与人工归盘各自写出来源，不混成一句「已归盘」', () => {
  const base = doc();
  const viaRecord = hostDisksPageModel({ doc: base, hostInfo: hostInfo(), from: 'group', at: 1 });
  const nasVol = viaRecord.hosts.find((host) => host.hostname === 'NAS').disks[0].volumes[0];
  assert.equal(nasVol.attachShort, '记录归并');
  assert.match(nasVol.attachReason, /host-disks\.v2\.json/);

  const viaManual = hostDisksPageModel({
    doc: doc(), hostInfo: hostInfo(), from: 'group', at: 1,
    diskMap: { 'vol:XXXX-0000': { serial: 'SN001', model: 'Samsung SSD 980', hostname: 'LAPTOP', manual: false } },
  });
  const laptop = viaManual.hosts.find((host) => host.hostname === 'LAPTOP').disks[0];
  const manualVol = laptop.volumes.find((v) => v.volumeId === 'XXXX-0000');
  assert.equal(manualVol.attachShort, '人工归盘');
  assert.match(manualVol.attachReason, /volume-disk-map\.json/);
});

test('磁盘列表里没有的，可以手建一块盘：算进磁盘块，并标人工', () => {
  const view = hostDisksPageModel({
    doc: doc(), hostInfo: hostInfo(), from: 'group', at: 1700000000000,
    diskMap: { 'vol:ZZZZ-9999': { serial: 'NEW-SN-1', model: '手建盘', hostname: 'LAPTOP', manual: true } },
  });
  const manual = view.disks.find((disk) => disk.serial === 'NEW-SN-1');
  assert.ok(manual, '手建盘要出现在磁盘列表');
  assert.equal(manual.manual, true);
  assert.equal(manual.volumesCount, 1);
  assert.deepEqual(manual.sourceFiles, ['host-disks/volume-disk-map.json'], '手建盘的来源是指定文件');
  assert.equal(view.stats.disks, 3, '统计要把手建盘算进去');
  assert.equal(view.stats.orphans, 0, '归好之后不再是未归属');
  const row = view.storages.find((item) => item.volumeId === 'ZZZZ-9999');
  assert.equal(row.disk?.serial, 'NEW-SN-1');
  const html = renderHostDisksPageHtml(view);
  assert.match(html, /NEW-SN-1/);
  assert.match(html, /手建/, '磁盘卡上要标出手建');
  assert.match(html, /volume-disk-map\.json/, '详情要指名指定文件');
});

test('归盘入口：只有卷有，网盘与分区没有；编辑器里能选已有盘或新建', () => {
  const view = hostDisksPageModel({ doc: doc(), hostInfo: hostInfo(), from: 'group', at: 1 });
  const html = renderHostDisksPageHtml(view);
  assert.match(html, /data-action="hd-disk-assign"/, '卷行要有归盘入口');
  assert.match(html, /data-hd-disk-editor/, '编辑器要就地展开');
  assert.match(html, /新建一块盘（手填）/, '磁盘列表没有时能手建');
  assert.match(html, /data-hd-disk-new hidden/, '不选新建就不显示手填字段');
  const netCount = (view.storages.filter((row) => row.kind === 'net')).length;
  if (netCount) {
    const netBlock = html.slice(html.indexOf('data-kind="net"'), html.indexOf('data-kind="net"') + 800);
    assert.doesNotMatch(netBlock, /hd-disk-assign/, '网盘不是本地卷，不给归盘入口');
  }
});

test('归盘保存：下拉没动但填了 SN，也按新建算，不能当成「取消关联」', () => {
  const disks = [
    { serial: 'SN001', model: 'Samsung', hostname: 'LAPTOP' },
    { serial: 'SN002', model: 'WD', hostname: 'NAS' },
  ];
  const bySn = diskAssignEntryOf({ target: '', serial: 'NEW-SN-1', model: '手建盘', hostname: 'LAPTOP', disks });
  assert.equal(bySn.entry?.serial, 'NEW-SN-1', '空下拉 + 填 SN = 新建一块盘');
  assert.equal(bySn.entry?.manual, true);
  assert.equal(bySn.entry?.model, '手建盘');
  assert.equal(bySn.error, '');

  const byNew = diskAssignEntryOf({ target: '__new__', serial: 'NEW-SN-2', disks });
  assert.equal(byNew.entry?.serial, 'NEW-SN-2');

  const empty = diskAssignEntryOf({ target: '', serial: '', disks });
  assert.equal(empty.entry, null);
  assert.match(empty.error, /先在下拉/, '既没选盘也没填 SN，要拦住，不能悄悄解绑');

  const existing = diskAssignEntryOf({ target: '1', serial: '', disks });
  assert.deepEqual(existing.entry, {
    serial: 'SN002', diskId: '', deviceId: '', model: 'WD', hostname: 'NAS', manual: false,
  });

  const clear = diskAssignEntryOf({ target: '__clear__', disks });
  assert.equal(clear.entry, null);
  assert.equal(clear.error, '');
});

test('主机卡片里的分区也对得上具体遥测文件（不拿心跳冒充）', () => {
  const view = hostDisksPageModel({
    doc: doc(), hostInfo: hostInfo(), from: 'telemetry', at: 1700000000000,
    sources: {
      files: [
        { name: 'uuid-1_heartbeat.json', kind: 'heartbeat', identity: 'uuid-1', hostname: 'LAPTOP' },
        { name: 'uuid-1_disks.json', kind: 'detail', identity: 'uuid-1', hostname: 'LAPTOP' },
      ],
      structFiles: [], volumeSources: {},
    },
  });
  const html = renderHostDisksPageHtml(view);
  assert.match(html, /ufs-nodes\/uuid-1_disks\.json/, '分区详情要指名明细文件');
  assert.doesNotMatch(html, /ufs-nodes\/uuid-1_disks\.json \+ ufs-nodes\/uuid-1_heartbeat\.json/, '心跳不是盘的数据来源');
});

test('所有存储：同一盘符的分区与卷只留一行，不出现两个本机 C 盘', () => {
  const dup = doc();
  // 遥测里有 C: 分区，卷清单里也有同一个 C: 卷，但主机磁盘没把它列进 disk.volumes：
  // 兜底补录会把这条卷再推进清单，之前就出现「两个本机 C 盘」。
  dup.hosts[0].disks[0].volumes = [];
  const view = hostDisksPageModel({ doc: dup, hostInfo: hostInfo(), from: 'group', at: 1700000000000 });
  const cRows = view.storages.filter((row) => String(row.deviceId || row.drive || '').replace(/:$/, '') === 'C');
  assert.equal(cRows.length, 1, 'C 盘只该出现一次');
  assert.equal(cRows[0].kind, 'partition', '分区优先，卷让位');
  assert.equal(view.storages.filter((row) => lower(row.volumeId) === 'a401-6b8f').length, 0);

  // 兜底补录的卷可能没写主机名（只剩「本机」标记）：拿本机分区盘符兜底，也得让位。
  const noHost = doc();
  noHost.hosts[0].disks[0].volumes = [];
  delete noHost.volumes[0].telemetry.hostname;
  const v2 = hostDisksPageModel({ doc: noHost, hostInfo: hostInfo(), from: 'group', at: 1700000000000 });
  const rows2 = v2.storages.filter((row) => String(row.deviceId || row.drive || '').replace(/:$/, '') === 'C');
  assert.equal(rows2.length, 1, '没主机名的本机卷也不能和 C 分区重复');
});

test('离线分区：容量照旧显示，剩余没测到就说「剩余未知」，不拿 0 冒充', () => {
  // 2026-12-23 的实例：盘拔了之后，重建的记录只有容量（SizeGB），没有 FreeSpaceGB。
  // 老代码把缺失的 free 折成 0，页面上就成了「剩 0 B / 195.31 GB」，看着像盘满；
  // usagePercent 缺失还会被 Number(null) === 0 算成「用了 0% → 剩 100%」。
  const offline = doc();
  offline.hosts[0].disks[0].logicalDisks = [
    { deviceId: 'C:', volumeName: '系统', fileSystem: 'NTFS', sizeGB: 475, freeSpaceGB: 39, usagePercent: 91.8 },
    { deviceId: 'D:', sizeGB: 195.31, freeSpaceGB: null, usedSpaceGB: null, usagePercent: null, online: false, lastSeenAt: '2026-12-23T09:58:00' },
  ];
  offline.hosts[0].disks[0].volumes = ['vol:A401-6B8F'];
  const view = hostDisksPageModel({ doc: offline, hostInfo: hostInfo(), from: 'telemetry', at: 1700000000000 });

  const part = view.hosts[0].disks[0].partitions.find((row) => row.deviceId === 'D:');
  assert.ok(part, '离线分区要照旧列出来');
  assert.equal(Math.round(part.sizeBytes / 1024 ** 3), 195, '容量是最后一次读到的值');
  assert.equal(part.freeKnown, false, '剩余没测到要标出来');
  assert.equal(part.percent, null, '剩余未知不能算成 100%');
  assert.equal(part.offline, true);

  const row = view.storages.find((item) => item.deviceId === 'D:');
  assert.ok(row, '所有存储里也要有它');
  assert.equal(row.freeKnown, false);

  const html = renderHostDisksPageHtml(view);
  assert.match(html, /剩余未知/, '文案要说剩余未知');
  assert.doesNotMatch(html, /剩 0 B \/ 195/, '不能把缺失的剩余渲染成 0 B');

  // 反过来：真的测到「剩余 0」时仍然是 0 B，别把正常情况也写成未知。
  const full = doc();
  full.hosts[0].disks[0].logicalDisks = [
    { deviceId: 'C:', volumeName: '系统', fileSystem: 'NTFS', sizeGB: 475, freeSpaceGB: 0, usagePercent: 100 },
  ];
  const v2 = hostDisksPageModel({ doc: full, hostInfo: hostInfo(), from: 'telemetry', at: 1700000000000 });
  const c = v2.hosts[0].disks[0].partitions[0];
  assert.equal(c.freeKnown, true);
  assert.equal(c.percent, 0, '确实是 0 剩余时百分比是 0，不是 null');
});

test('所有存储的行带上标签与笔记，能就地打开编辑器', () => {
  const view = hostDisksPageModel({
    doc: doc(),
    netDrives: netDrives(),
    from: 'telemetry',
    at: 1700000000000,
    storageMeta: {
      'vol:BBBB-2222': { tags: ['仓库', '冷数据'], note: '放归档' },
    },
  });
  const row = view.storages.find((item) => item.metaKey === 'vol:BBBB-2222');
  assert.ok(row, '卷行要带上 metaKey');
  assert.deepEqual(row.tags, ['仓库', '冷数据']);
  assert.equal(row.note, '放归档');
  const html = renderHostDisksPageHtml(view);
  assert.match(html, /仓库/, '标签要显示在行上');
  assert.match(html, /data-action="hd-meta-edit"/, '有就地编辑入口');
  assert.match(html, /data-hd-meta-key="vol:BBBB-2222"/, '编辑器知道改的是哪一条');
  assert.match(html, /data-hd-meta-tags/, '标签输入框');
  assert.match(html, /data-hd-meta-note/, '笔记输入框');
});

test('所有存储能按名字 / 标签过滤：有过滤条、标签下拉和可筛属性', () => {
  const view = hostDisksPageModel({
    doc: doc(), netDrives: netDrives(), from: 'telemetry', at: 1,
    storageMeta: { 'vol:BBBB-2222': { tags: ['仓库', '冷数据'], note: '' } },
  });
  const html = renderHostDisksPageHtml(view);
  assert.match(html, /data-hd-store-q/, '按名字过滤的输入框');
  assert.match(html, /data-hd-store-tag/, '按标签过滤的下拉');
  assert.match(html, /<option value="仓库">仓库<\/option>/, '标签选项来自行上的标签');
  assert.match(html, /data-hd-store-row/, '每行要能被筛');
  assert.match(html, /data-hd-name="[^"]*BBBB-2222/, '名字里带卷 ID，不止显示名');
  assert.match(html, /data-hd-tags="仓库 冷数据"/, '行上带标签，过滤不用回查 store');
  assert.match(html, /data-action="hd-store-filter-clear"/, '有清空入口');
  assert.match(html, /data-hd-store-count/, '显示「显示 N / N」');
});

test('另一本标签账也合进来：网盘 public_target、卷标签都能在主机磁盘页看到', () => {
  const view = hostDisksPageModel({
    doc: doc(), netDrives: netDrives(), from: 'telemetry', at: 1,
    sharedTags: {
      nets: { 'aliyun-1': ['public_target'] },
      volumes: { 'bbbb-2222': ['冷数据'] },
    },
  });
  const net = view.storages.find((row) => row.kind === 'net' && row.dir === 'aliyun-1');
  assert.ok(net, '网盘行要在');
  assert.deepEqual(net.tags, ['public_target'], '网盘分片里的 public_target 要显示');
  assert.ok(net.sharedTags.includes('public_target'));
  const volume = view.storages.find((row) => lower(row.volumeId) === 'bbbb-2222');
  assert.ok(volume.tags.includes('冷数据'), '卷标签分片里的标签也要显示');
  const html = renderHostDisksPageHtml(view);
  assert.match(html, /hd-store-tag public/, 'public_target 要单独着色，不能混在普通标签里');
  assert.match(html, /来自网盘 \/ 卷标签/, '提示标签来自另一本账，改要去那边改');
});

test('分片读取返回 Set 时，网盘与卷标签也必须合进来', () => {
  const view = hostDisksPageModel({
    doc: doc(), netDrives: netDrives(), from: 'telemetry', at: 1,
    sharedTags: {
      nets: { 'aliyun-1': new Set(['public_target']) },
      volumes: { 'bbbb-2222': new Set(['冷数据']) },
    },
  });
  const net = view.storages.find((row) => row.kind === 'net' && row.dir === 'aliyun-1');
  assert.ok(net, '网盘行要在');
  assert.deepEqual(net.tags, ['public_target'], 'Set 形式的网盘标签不能丢');
  assert.ok(net.sharedTags.includes('public_target'));
  const volume = view.storages.find((row) => lower(row.volumeId) === 'bbbb-2222');
  assert.ok(volume.tags.includes('冷数据'), 'Set 形式的卷标签不能丢');
});

test('分区行代表同一块卷空间时，也要带出卷标签账里的 public_target', () => {
  const view = hostDisksPageModel({
    doc: doc(),
    hostInfo: hostInfo(),
    from: 'telemetry',
    at: 1,
    sharedTags: { volumes: { 'a401-6b8f': ['public_target'] } },
  });
  const partition = view.storages.find((row) => row.kind === 'partition' && row.deviceId === 'C:');
  assert.ok(partition, 'C: 分区行要在');
  assert.equal(partition.volumeId, 'A401-6B8F', '分区要关联到同盘符的卷');
  assert.ok(partition.tags.includes('public_target'), '分区行不能丢掉它代表的卷标签');
  assert.ok(partition.sharedTags.includes('public_target'), '要能标出来自卷标签账');
});

test('磁盘也能打标签写笔记：按 SN 挂到盘上，不挂在卷上', () => {
  const view = hostDisksPageModel({
    doc: doc(),
    from: 'telemetry',
    at: 1700000000000,
    storageMeta: {
      'disk:SN001': { tags: ['系统盘', '不能动'], note: '换盘前先备份' },
    },
  });
  const disk = view.disks.find((row) => row.serial === 'SN001');
  assert.ok(disk, '磁盘行要带上 metaKey');
  assert.equal(disk.metaKey, 'disk:SN001');
  assert.deepEqual(disk.tags, ['系统盘', '不能动']);
  assert.equal(disk.note, '换盘前先备份');
  const html = renderDisksPageHtml(view);
  assert.match(html, /系统盘/, '磁盘卡上要显示标签');
  assert.match(html, /换盘前先备份/, '磁盘卡上要显示笔记');
  assert.match(html, /data-hd-meta-key="disk:SN001"/, '磁盘要有自己的就地编辑器');
  assert.equal(storageMetaKey({ kind: 'disk', serial: 'SN001', hostname: 'A' }), 'disk:SN001', '盘身份认 SN，不随主机变');
  assert.equal(storageMetaKey({ kind: 'disk', diskId: 'D1', hostname: 'A' }), 'disk:D1', '没 SN 退盘 ID');
});

test('存储标签写回接线：读文件、保存后重画，不重拉遥测', async () => {
  const dashboard = await fs.readFile(path.join(ROOT, 'web', 'tier-dashboard.js'), 'utf8');
  assert.match(dashboard, /storage-meta-store\.js/, '要接上标签存储模块');
  assert.match(dashboard, /loadStorageMeta\(/, '打开页面要读标签');
  assert.match(dashboard, /hd-meta-save/, '保存按钮要有人接');
  assert.match(dashboard, /saveStorageMeta\(/, '保存要落到数据组');
  assert.match(dashboard, /applyHostDisksStoreFilter/, '过滤条要有人接');
  assert.match(dashboard, /data-hd-store-q/, '名字输入要监听');
  assert.match(dashboard, /hd-store-filter-clear/, '清空按钮要有人接');
  assert.match(dashboard, /hostDisksPageView\.disks/, '磁盘的标签保存后也要跟着更新，不然一保存就没了');
  const app = await fs.readFile(path.join(ROOT, 'web', 'app.js'), 'utf8');
  assert.match(app, /storage-meta-store\.js/, '此电脑也要读同一份标签');
  assert.match(app, /loadStorageMeta\(/, '打开此电脑要读 storage-meta');
  assert.match(app, /driveMetaTagsHtml/, '磁盘卡上要显示主机磁盘页打的标签');
  assert.match(app, /vol:\$\{String\(drive\.volumeId \|\| localVolumeId/, '本机卷用 volumeId 对 key');
  assert.match(app, /net:\$\{item\.dir\}/, '网盘用登记目录对 key');
});

test('数据组晚到：主机页监听 zb:host-disks-change 自动重读', async () => {
  const dashboard = await fs.readFile(path.join(ROOT, 'web', 'tier-dashboard.js'), 'utf8');
  assert.match(
    dashboard,
    /addEventListener\('zb:host-disks-change',[\s\S]*?pageMode\s*===\s*'host-disks'[\s\S]*?renderHostDisksPage\(\{\s*force:\s*true\s*\}\)/,
    '本地数据组就绪后，主机页要自己重读，不能等用户手动刷新',
  );
});

test('数据组晚到：分层页与分层配置页也跟着重读，不停在「缺配置」', async () => {
  const dashboard = await fs.readFile(path.join(ROOT, 'web', 'tier-dashboard.js'), 'utf8');
  assert.match(
    dashboard,
    /pageMode\s*===\s*'tier'[\s\S]*?renderTierDashboard\(/,
    '分层页整页读自数据组：连上之后要自己重算一遍冗余与退役',
  );
  assert.match(
    dashboard,
    /pageMode\s*===\s*'config'[\s\S]*?renderConfigPage\(/,
    '分层配置页同理，不能把「还没连上」留在屏幕上',
  );
  assert.match(
    dashboard,
    /cache\?\.connected\s*!==\s*true/,
    '只在上一份结论是断网时算的才重读，别让每次磁盘事件都整页重算',
  );
  assert.match(
    dashboard,
    /async function loadSnapshot[\s\S]{0,900}?await waitDataGroupReady\(\)/,
    '分层页也要先等数据组就绪，别把「还没连上」画成「没有配置」',
  );
  assert.match(
    dashboard,
    /async function waitDataGroupReady[\s\S]{0,900}?waitForDataGroupFs\(/,
    '等待要可重试：冷启动时组要几十秒才能列目录，只等一次 4 秒不够',
  );
});

test('卷归盘接线：读指定文件、保存后只重建视图', async () => {
  const dashboard = await fs.readFile(path.join(ROOT, 'web', 'tier-dashboard.js'), 'utf8');
  assert.match(dashboard, /volume-disk-map-store\.js/, '要接上归盘存储模块');
  assert.match(dashboard, /loadVolumeDiskMap\(/, '打开页面要读人工指定');
  assert.match(dashboard, /hd-disk-assign-save/, '保存按钮要有人接');
  assert.match(dashboard, /saveVolumeDiskMap\(/, '指定要落到数据组');
  assert.match(dashboard, /diskMap: hostDisksDiskMap/, '模型要吃到指定');
});




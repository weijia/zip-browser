// 「主机磁盘」一页四档（概览 / 盘与卷 / 识别与映射 / 遥测与写回）：模板 id 一个都不能少、
// 四个 tab 只渲染当前一档、路由与 hash 都要能回到原来那一档。
//
// 面板 JS 全靠固定 id 找节点，所以这里逐条钉住：少一个 id 就是一处点了没反应的入口，
// 而这类问题在 Node 里跑不起来浏览器时最难发现。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { hostDisksPanelBodyHtml } from '../web/host-disks-panel-view.js';
import { renderHostDisksPageHtml, HOST_DISKS_PAGE_TABS } from '../web/host-disks-page.js';
import { compactTarget, localTargetFromCompact, encodeLocation, decodeLocation } from '../web/location.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFile(path.join(ROOT, rel), 'utf8');

// host-disks-panel.js 里所有 $(...) 取到的节点，以及模板结构需要的容器。
// 已删掉的两块（「按卷」「按主机 / 磁盘」）不在其中：浏览归「概览」，这里只改数据。
const REQUIRED_IDS = [
  'hostDiskPage',
  'hdTabDiskSerials', 'hdTabMappings', 'hdTabHostAliases', 'hdTabDiskAliases',
  'hdDiskSerialCount', 'hdMapCount', 'hdHostAliasCount', 'hdDiskAliasCount',
  'hdFoldAll', 'hdRefresh', 'hdStats', 'hdLocalVolumes',
  'hdCandSummary', 'hdCandidates',
  'hdViewDiskSerials', 'hdDiskSerialList',
  'hdViewMappings', 'hdMapForm', 'hdMapSerial', 'hdMapVolume', 'hdMapVolumeOptions',
  'hdMapAdd', 'hdCollectSerial', 'hdMapError', 'hdMapList',
  'hdViewHostAliases', 'hdHostAliasForm', 'hdHostAliasCanonical', 'hdHostAliasUuid',
  'hdHostAliasUuidOptions', 'hdHostAliasAdd', 'hdHostAliasError', 'hdHostAliasList',
  'hdViewDiskAliases', 'hdDiskAliasForm', 'hdDiskAliasCanonical', 'hdDiskAliasId',
  'hdDiskAliasIdOptions', 'hdDiskAliasAdd', 'hdDiskAliasError', 'hdDiskAliasList',
  'hdViewTelemetry', 'hdTelemetryIdentity', 'hdTelemetryUuid', 'hdTelemetryName',
  'hdTelemetryAlign', 'hdTelemetrySave', 'hdTelemetryUpload', 'hdTelemetryError', 'hdTelemetryResult',
  'hdWriteBack', 'hdError', 'hdStatus',
];

// 一页四档的顺序与 id：概览在最前，改数据的两档在最后。
const TAB_IDS = ['overview', 'disks', 'identity', 'telemetry'];

test('合成页的 tab 定义与这里的口径一致', () => {
  assert.deepEqual(HOST_DISKS_PAGE_TABS.map((item) => item.id), TAB_IDS);
});

test('面板模板保留了面板 JS 依赖的全部 id', () => {
  const html = hostDisksPanelBodyHtml();
  for (const id of REQUIRED_IDS) {
    assert.match(html, new RegExp(`id="${id}"`), `模板缺 id="${id}"：面板 JS 会静默绑空`);
  }
});

test('面板模板里没有重复 id（重复会让 $() 只命中第一个）', () => {
  const ids = [...hostDisksPanelBodyHtml().matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
  const dup = ids.filter((id, index) => ids.indexOf(id) !== index);
  assert.deepEqual(dup, [], '模板里出现了重复 id');
});

test('面板模板不再带整页外壳与重复的浏览视图', () => {
  const html = hostDisksPanelBodyHtml();
  // 外层标题条与页内大 tab 归 host-disks-page.js，这里只出「#hostDiskPage」这一块。
  assert.doesNotMatch(html, /class="stage-tools tier-tools"/, '标题条归合并后的页，不要出两份');
  assert.doesNotMatch(html, /data-action="hd-page-tab"/, '页内大 tab 归合并后的页，不要出两份');
  // 「按卷」「按主机 / 磁盘」与概览重复，已删。
  assert.doesNotMatch(html, /id="hdViewVolumes"/);
  assert.doesNotMatch(html, /id="hdViewHosts"/);
  assert.doesNotMatch(html, /id="hdHideNoDisk"/);
  // 弹窗外壳同样不留。
  assert.doesNotMatch(html, /hostDiskModal|hdClose|modal-x/);
});

test('一页四档：只渲染当前那一档，改数据的两档是懒挂载的空容器', () => {
  // 一份最小的空 view：只要够概览块跑完，不关心具体内容。
  const view = {
    doc: null, at: null, netdrives: [], hosts: [], disks: [], volumes: [], orphans: [], stores: [],
    aliasRows: [], partitionRows: [], notes: [],
    stats: { hosts: 0, disks: 0, volumes: 0, netdrives: 0 },
  };
  const overview = renderHostDisksPageHtml(view, { tab: 'overview' });
  assert.match(overview, /data-action="hd-page-tab" data-tab="overview"/, '四个 tab 始终在页上');
  assert.doesNotMatch(overview, /id="hdPanelHost"/, '概览档不建面板容器');

  const identity = renderHostDisksPageHtml(view, { tab: 'identity' });
  assert.match(identity, /<div id="hdPanelHost" class="hd-panel-host"><\/div>/, '识别与映射只出容器，DOM 由面板懒挂载');
  assert.doesNotMatch(identity, /id="hostDiskPage"/, '面板 DOM 不在整页模板里拼，避免重复 id');

  const telemetry = renderHostDisksPageHtml(view, { tab: 'telemetry' });
  assert.match(telemetry, /id="hdPanelHost"/, '两档共用同一个容器');
  assert.equal((telemetry.match(/id="hdPanelHost"/g) || []).length, 1, '容器只能有一个');
});

test('hash 快照：tab 进 hash，刷新后回到同一档', () => {
  assert.deepEqual(compactTarget({ kind: 'host-disks' }), { k: 'host-disks' });
  assert.deepEqual(compactTarget({ kind: 'host-disks', tab: 'disks' }), { k: 'host-disks', t: 'disks' });

  const snap = decodeLocation(encodeLocation({ t: compactTarget({ kind: 'host-disks', tab: 'telemetry' }), view: 'list' }));
  assert.deepEqual(localTargetFromCompact(snap.t), { kind: 'host-disks', tab: 'telemetry' });

  // 认不出来的 tab 退回概览，不能掉回「此电脑」。
  assert.deepEqual(localTargetFromCompact({ k: 'host-disks', t: 'nope' }), { kind: 'host-disks' });
  assert.notDeepEqual(compactTarget({ kind: 'host-disks' }), { k: 'drives' });
});

test('hash 兼容：老的两页地址落到合并页对应那一档', () => {
  // 老书签 / 老 hash 里还有 host-panel 与 hd-disks。
  assert.deepEqual(compactTarget({ kind: 'host-panel' }), { k: 'host-disks', t: 'identity' });
  assert.deepEqual(compactTarget({ kind: 'hd-disks' }), { k: 'host-disks', t: 'disks' });
  assert.deepEqual(localTargetFromCompact({ k: 'host-panel' }), { kind: 'host-disks', tab: 'identity' });
  assert.deepEqual(localTargetFromCompact({ k: 'hd-disks' }), { kind: 'host-disks', tab: 'disks' });
});

test('路由接线：只有一页 host-disks，两页的旧 kind 不再单独分派', async () => {
  const app = await read('web/app.js');
  assert.match(app, /target\.kind === 'host-disks'\) await renderHostDisksPage\(\{ tab: target\.tab/, 'render() 要按 tab 进合并页');
  assert.match(app, /label: '主机磁盘' \}/, '面包屑末级要是人话');
  assert.match(app, /'host-disks': '主机磁盘'/, '顶栏模式名要有人话');
  assert.match(app, /hostDiskBtn'\)\?\.addEventListener\('click'[\s\S]{0,120}kind: 'host-disks'/, '顶栏按钮要进这一页');
  assert.match(app, /addEventListener\('zb:open-host-panel'[\s\S]{0,120}kind: 'host-disks'/, '别的页面的旧事件要能转成合并页导航');
  assert.match(app, /TIER_PAGE_KINDS = new Set\(\[[^\]]*'host-disks'/, '这一页归 tier-dashboard 接管');
  assert.doesNotMatch(app, /target\.kind === 'host-panel'/, 'host-panel 已经并进合并页，不该再有独立分派');
  assert.doesNotMatch(app, /target\.kind === 'hd-disks'/, 'hd-disks 已经成了 tab，不该再有独立分派');
  assert.doesNotMatch(app, /hostDisksPanelSidebarHtml/, '合并后面板不再自己铺侧栏');
  // 侧栏只剩一个入口，名字统一成「主机磁盘」。
  assert.match(app, /data-action="host-disks"[^>]*>[\s\S]{0,40}主机磁盘（盘 \/ 卷 \/ 别名 \/ 写回）/, '侧栏只剩这一个入口');
  assert.doesNotMatch(app, /data-action="hd-disks"/, '第二个侧栏入口要删掉');
});

test('面板模块：懒挂载后重新绑定事件，不再摸弹窗节点', async () => {
  const panel = await read('web/host-disks-panel.js');
  assert.match(panel, /export function mountHostDisksPanel\(host\)/, '合并页要能挂载这块 DOM');
  assert.match(panel, /export function showHostDisksPanelView\(view\)/, '页内 tab 要能切视图');
  assert.match(panel, /bindEvents\(\);\s*\n\s*enter\(\);/, '挂载完先绑事件再进页面状态');
  assert.match(panel, /#hostDiskPage details\[data-hd-key\]/, '折叠选择器要落在页面容器上');
  assert.doesNotMatch(panel, /hostDiskModal|hdClose/, '弹窗节点已经不存在了');
  assert.doesNotMatch(panel, /renderHosts\(\)/, '主机列表已经归概览，面板里不再画一遍');
});

test('tier-dashboard：四个 tab 共用一个绘制入口，面板懒挂载只建一次', async () => {
  const dash = await read('web/tier-dashboard.js');
  assert.match(dash, /let hostDisksPageTab = 'overview'/, '状态名要与合并后的说法一致');
  assert.doesNotMatch(dash, /hostDisksPaintMode/, '旧的「往哪一页画」状态要清掉');
  assert.match(dash, /if \(tab === 'identity' \|\| tab === 'telemetry'\) mountPanelIfNeeded\(tab\)/, '改数据的两档才挂面板');
  assert.match(dash, /hostDisksPanelMounted && host\.firstElementChild/, '挂过就不再重建（否则 id 重复）');
  assert.match(dash, /if \(!stage \|\| !stage\.querySelector\('#hdPanelHost'\)\) hostDisksPanelMounted = false;/, '换页面回来要能重新挂');
  assert.match(dash, /data-action="hd-page-tab"/, '页内 tab 点击要接上');
  assert.match(dash, /renderHostDisksPage\(\{ force: true, tab: hostDisksPageTab \}\)/, '刷新留在当前档，不把人弹回概览');
});

test('样式：面板容器里的 .hd-page 也放开了弹窗的定宽与最大高', async () => {
  const css = await read('web/style.css');
  assert.match(css, /\.stage > \.hd-page \{[^}]*max-width: none/, '弹窗的定宽要放开');
  assert.match(css, /\.stage > \.hd-page \.hd-scroll \{[^}]*max-height: none/, '页内列表自己滚，别再卡 62vh');
  assert.match(css, /\.stage > \.hd-panel-host > \.hd-page \{[^}]*max-width: none/, '隔了一层容器也要放开');
  assert.match(css, /\.stage > \.hd-panel-host > \.hd-page \.hd-scroll \{[^}]*max-height: none/);
});

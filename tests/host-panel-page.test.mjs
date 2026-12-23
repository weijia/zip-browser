// 「主机磁盘」从弹窗改成独立页（kind:host-panel）：模板 id 一个都不能少、老弹窗痕迹要清干净、路由与入口要接上。
//
// 面板 JS 全靠固定 id 找节点，所以这里逐条钉住：少一个 id 就是一处点了没反应的入口，
// 而这类问题在 Node 里跑不起来浏览器时最难发现。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { hostDisksPanelPageHtml, hostDisksPanelSidebarHtml } from '../web/host-disks-panel-view.js';
import { compactTarget, localTargetFromCompact, encodeLocation, decodeLocation } from '../web/location.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFile(path.join(ROOT, rel), 'utf8');

// host-disks-panel.js 里所有 $(...) 取到的节点，以及模板结构需要的容器。
const REQUIRED_IDS = [
  'hostDiskPage',
  'hdTabVolumes', 'hdTabHosts', 'hdTabDiskSerials', 'hdTabMappings',
  'hdTabHostAliases', 'hdTabDiskAliases', 'hdTabTelemetry',
  'hdDiskSerialCount', 'hdMapCount', 'hdHostAliasCount', 'hdDiskAliasCount',
  'hdFoldAll', 'hdRefresh', 'hdStats', 'hdLocalVolumes',
  'hdViewVolumes', 'hdList', 'hdCandSummary', 'hdCandidates',
  'hdViewHosts', 'hdHideNoDisk', 'hdHideNoDiskHint', 'hdHostList',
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

test('面板模板保留了面板 JS 依赖的全部 id', () => {
  const html = hostDisksPanelPageHtml();
  for (const id of REQUIRED_IDS) {
    assert.match(html, new RegExp(`id="${id}"`), `模板缺 id="${id}"：面板 JS 会静默绑空`);
  }
});

test('面板模板里没有重复 id（重复会让 $() 只命中第一个）', () => {
  const ids = [...hostDisksPanelPageHtml().matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
  const dup = ids.filter((id, index) => ids.indexOf(id) !== index);
  assert.deepEqual(dup, [], '模板里出现了重复 id');
});

test('面板模板不再带弹窗外壳（modal / 关闭按钮都不要）', () => {
  const html = hostDisksPanelPageHtml();
  assert.doesNotMatch(html, /hostDiskModal/);
  assert.doesNotMatch(html, /hdClose/);
  assert.doesNotMatch(html, /class="modal hidden"/);
  assert.doesNotMatch(html, /modal-x/, '页面没有「关闭」要去的地方，靠面包屑离开');
  assert.match(html, /class="stage-tools tier-tools"/, '页面自己要有标题条');
});

test('index.html 里的旧弹窗已删除，顶栏入口按钮还在', async () => {
  const html = await read('web/index.html');
  assert.doesNotMatch(html, /hostDiskModal/, '弹窗 markup 应从 index.html 移出');
  assert.doesNotMatch(html, /id="hdClose"/);
  assert.match(html, /id="hostDiskBtn"/, '顶栏按钮是这页的唯一入口，不能一起删掉');
});

test('hash 快照：kind host-panel 能压进 hash 并原样还原', () => {
  const target = { kind: 'host-panel' };
  const compact = compactTarget(target);
  assert.deepEqual(compact, { k: 'host-panel' });
  const snap = decodeLocation(encodeLocation({ t: compact, view: 'list' }));
  assert.deepEqual(localTargetFromCompact(snap.t), target);
  // 未登记的分支会被压成 drives，等于刷新后掉回「此电脑」——这条就是防这个。
  assert.notDeepEqual(compactTarget({ kind: 'host-panel' }), { k: 'drives' });
});

test('路由接线：host-panel 有渲染分派、面包屑、模式名与入口', async () => {
  const app = await read('web/app.js');
  assert.match(app, /renderHostDisksPanelPage/, 'app.js 要 import 这一页的渲染');
  assert.match(app, /target\.kind === 'host-panel'/, 'render() 要分派 host-panel');
  assert.match(app, /label: '主机磁盘' \}/, '面包屑末级要是人话');
  assert.match(app, /'host-panel': '主机磁盘'/, '顶栏模式名要有人话');
  assert.match(app, /hostDiskBtn'\)\?\.addEventListener\('click'[\s\S]{0,120}kind: 'host-panel'/, '顶栏按钮要进这一页');
  assert.match(app, /addEventListener\('zb:open-host-panel'[\s\S]{0,120}kind: 'host-panel'/, '别的页面的「打开完整面板」要能转成导航');
  assert.match(app, /hostDisksPanelSidebarHtml\(\)/, '这页不归 tier-dashboard，侧栏要自己铺');
  assert.doesNotMatch(app, /TIER_PAGE_KINDS = new Set\(\[[^\]]*host-panel/, '这页不由 tier-dashboard 接管，别塞进 TIER_PAGE_KINDS');
});

test('侧栏：条目都走 app.js 已有的 data-action，本页自己高亮', () => {
  const html = hostDisksPanelSidebarHtml();
  for (const action of ['host-disks', 'hd-disks', 'tier', 'tier-config', 'layout', 'retire', 'ufs', 'tags-view', 'crumb']) {
    assert.match(html, new RegExp(`data-action="${action}"`), `侧栏少了 ${action} 入口`);
  }
  assert.match(html, /side-item active[^>]*>[\s\S]{0,40}主机磁盘（识别 SN \/ 写回）/, '当前页要标出来');
  assert.doesNotMatch(html, /data-action="host-panel"/, '当前页不该再链到自己');
});

test('面板模块：进页重建后重新绑定事件，不再摸弹窗节点', async () => {
  const panel = await read('web/host-disks-panel.js');
  assert.match(panel, /export function renderHostDisksPanelPage/, '页面渲染要导出给 app.js');
  assert.match(panel, /function bindEvents\(\)/, '模板重建后必须重绑事件');
  assert.match(panel, /bindEvents\(\);\s*\n\s*enter\(\);/, '渲染完先绑事件再进页面状态');
  assert.match(panel, /#hostDiskPage details\[data-hd-key\]/, '折叠选择器要落在页面容器上');
  assert.match(panel, /dispatchEvent\(new CustomEvent\('zb:open-host-panel'\)\)/, '打开入口走事件，不自己改 hash');
  assert.doesNotMatch(panel, /hostDiskModal/, '弹窗节点已经不存在了');
  assert.doesNotMatch(panel, /hdClose/, '关闭按钮已经不存在了');
});

test('样式：页面形态放开了弹窗的定宽与最大高', async () => {
  const css = await read('web/style.css');
  assert.match(css, /\.stage > \.hd-page \{[^}]*max-width: none/, '弹窗的定宽要放开');
  assert.match(css, /\.stage > \.hd-page \.hd-scroll \{[^}]*max-height: none/, '页内列表自己滚，别再卡 62vh');
});

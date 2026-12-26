// 分层存储状态看板（只读）的 IO 与挂载层。
//
// 所有数字都从「已经在同步组里的结构」现算：ufs 节点快照 + ufs-tags + copies + /api/hostinfo。
// 不写任何新文件、不发写请求、不缓存结论 —— 刷新一次就是一次重新评估。
// 算不出来就明说「降级」，绝不用 0 冒充「一切正常」。
//
// 分工：tier-model 负责算（纯函数），tier-view 负责拼 HTML（纯字符串），本文件只负责取数与挂载。

import { getDataGroupFs, getConnectedFs, waitForDataGroupFs, whenSyncIdle, whenMainThreadCalm } from './manifest-sync.js';
import { nextConnectRefreshAction } from './connect-refresh-policy.js';
import { listBundleYears, listBundles, readBundle } from './ufs-store.js';
import { runWithLimit } from './sharded-store.js';
import { groupSourceProbes, PROBE_CONCURRENCY, PROBE_TIMEOUT_MS } from './probe-plan.js';
import { loadUfsVolumeStats } from './ufs-volume-stats.js';
import { collectVolumeCopyStats } from './copies-volume-stats.js';
import { readUfsTags } from './tags-sharded.js';
import { readNetDriveTags, readVolumeTags } from './tags-sharded.js';
import { readCopyRecordsFromGroups, buildCopyIndex, deleteCopyShard, readCopyShardInventory, TIER_ROOT_DIRNAME } from './copy-store.js';
import { readCopiesAll } from './copies-lookup.js';
import { hostDisksCachedDoc, mountHostDisksPanel, showHostDisksPanelView } from './host-disks-panel.js';
import { loadHostDisksDoc, volumeAliasesFor, volumePath } from './host-disks-browser.js';
import { loadLiveHostDisks } from './host-disks-live.js';
import { loadStorageMeta, saveStorageMeta, parseTags } from './storage-meta-store.js';
import { loadVolumeDiskMap, saveVolumeDiskMap } from './volume-disk-map-store.js';
import { hostDisksPageModel, renderHostDisksPageHtml, hostDisksPageSidebar, diskAssignEntryOf, HOST_DISKS_FOLD_KEY, readFoldState, serializeFoldState, HOST_DISKS_PIN_KEY, readPinState, serializePinState, togglePin, diskBoardModel, renderDisksPageHtml, disksPageSidebar, readDisksViewMode, serializeDisksViewMode, HOST_DISKS_DISKS_VIEW_KEY, HOST_DISKS_PAGE_TABS } from './host-disks-page.js';
import { createDeviceRegistryStore, localMountsFromRegistry } from './device-registry-store.js';
import { openVolumeMarkerDialog } from './volume-marker-view.js';
import { collectMarkerUsage } from './volume-marker-usage.js';
import { composeTierView, resolveNodeTags, matrixModel, subtreeGroups, layoutModel, volumeAbsolutePath, tierOfDisk, volumeHintsFromHostDisksDoc } from './tier-model.js';
import { fileKeyFromSource } from './file-key.js';
import {
  runCopyAction,
  runCopyGroup,
  runCopySubtree,
  buildDraftConfig,
  writeTierConfig,
  writeTierConfigSynced,
  tierEditorModel,
  toggleTierDisk,
  setTierCellCopies,
  setTierCellKeep,
  addTierLabelValue,
  removeTierLabelValue,
  setTierUnknownCell,
  setTierAlias,
  removeTierAlias,
  runDropDir,
  runDropCopy,
  runRetireSource,
  runRetireDir,
  runRetireScope,
  pickRetirable,
  runDropDisk,
  runRebalanceDisk,
  runMigrateDir,
  runReconcileDisk,
} from './tier-actions.js';
import { renderTierHtml, tierSidebarHtml, tierBlocks, layoutHtml, renderConfigHtml, configBlocks, configSidebarHtml, esc, when, formatBytes, retireBlockedFilesHtml, retirePageHtml, retirePageBodyHtml, retireToolsSubHtml, TIER_CONFIG_PATH, TIER_CONFIG_LEGACY_PATH } from './tier-view.js';
import { describeMove, describeMoves } from './tier-placement.js';
import { recordedVolumesFromDoc, filterEditorOptions } from './tier-storage.js';
import {
  patchTierStage,
  syncDirRows as applyDirRows,
  syncRuleCells as applyRuleCells,
  createDirState,
  TIER_BLOCK_ORDER,
  CONFIG_BLOCK_ORDER,
} from './tier-dom.js';

const CONFIG_FALLBACKS = [TIER_CONFIG_PATH, TIER_CONFIG_LEGACY_PATH];

/**
 * 首屏时先挂这句话。两段核对都做完要把它摘掉——以前它永不消失，
 * 于是「正在后台核对」和「根本核不动」在界面上长得一模一样。
 */
const PROBE_PENDING_NOTE = '副本 / 原版是否还在盘上，正在后台核对：核对完这两块会给按钮';


let hooks = {};
let cache = null;
let loading = null;
let lastHostInfo = null;
let lastRawConfig = null;
// 上一次读到的「事实」（ufs 快照、副本记录、主机遥测）。改规则只换配置，
// 事实没变，直接用这份在内存里重算，不必再扫一遍盘。
let lastSnapshot = null;
// 目录折叠状态按「路径」记，不按 d1/d2 这种序号：规则一改行序就变，序号会串味。
const dirState = createDirState();
// 哪几格矩阵被展开着。重画后保持原样，不然改一下副本份数，格子自己收起来了。
const openCells = new Set();
// 页面上的块，按这个顺序决定「新出现的一块该插在哪」。
const BLOCK_ORDER = TIER_BLOCK_ORDER;
// 当前挂的是哪一页：'tier' 看板 / 'config' 分层配置 / 'layout' 落点结构。
// 配置的编辑动作在两页上共用同一个处理器，写完之后该刷哪一页由这个值决定。
// 初值必须是「没挂任何一页」：首屏还在加载时磁盘事件就会到，默认成 'tier' 会让
// 已经离开的页面把分层看板重画到当前窗口上（看起来就是刷新后闪一下分层存储）。
// 各 renderXxx 进来时自己赋值；离开时由 app 的 render() 调 clearTierPageMode()。
let pageMode = '';
// 最近一次配置保存的结果（写没写成 / 推没推上去），配置页顶部照它说话。
let lastConfigSync = null;
// 配置页的视图缓存：只依赖「配置 + 本机卷 + 数据组的卷记录」，不读 ufs 快照，重进页面不必再扫一遍。
let configPageView = null;
// 层位设置的筛选/排序（标签、剩余百分比、排序口径）。只影响「看」，不写进配置；
// 留在模块里，切页回来还是刚才那个视角。
const configFilter = { tag: '', free: 'all', sort: 'letter' };
// 上一次读到的「数据组记录过的卷」：host-disks 文档 + 卷别名。
// 它跟 /api/hostinfo 是两份事实，各自异步：本机枚举不到的网盘就靠这份才列得出来。
let lastConfigDisks = null;
// 上一次读到的网盘登记（drive-registry 的 networkDrives）：层位设置里要能挂 net: 目标。
let lastNetDrives = [];
// 主机磁盘页的视图缓存：只依赖「host-disks 文档 + 本机卷」，进来先画一份再重读。
let hostDisksPageView = null;
/** 存储标签 / 笔记（数据组 storage-meta.json 或本机副本）；page 内编辑后立刻更新这份。 */
let hostDisksStorageMeta = {};
/** 卷 → 磁盘的人工指定（volume-disk-map.json 或本机副本）。 */
let hostDisksDiskMap = {};
// 上一次建 view 的输入（文档 / 网盘 / 主机），保存标签或归盘后只重建、不重读遥测。
let hostDisksModelInputs = null;
// 各块收没收起：用户点一次就记住，下次进来照上次（localStorage，只属于这台机器这个人）。
let hostDisksFold = null;
// 钉在最顶上的那些行（同样只存本机 localStorage）：只记用户亲手钉的，派生上浮渲染时现算。
let hostDisksPin = null;
// 「所有存储」的过滤：只影响看，留在模块里，切页回来还是刚才那个过滤。
const hostDisksStoreFilter = { text: '', tag: '' };
// 「盘与卷」里展开着副本明细的那个卷：同一时间只开一份，重画按这个状态画。
let openCopiesVolume = '';
// 这一页现在停在哪个 tab：overview 概览 / disks 盘与卷 / identity 识别与映射 / telemetry 遥测与写回。
// 保存标签、钉住、写回这些动作改完都只调 paintHostDisksPage，靠这个值决定画哪一张。
let hostDisksPageTab = 'overview';
// 「识别与映射 / 遥测与写回」那块 DOM 是懒挂载的：切过去过一次才算建好，之后只切视图不重建。
let hostDisksPanelMounted = false;
// 磁盘页的视角：盘带 / 列表（本机 localStorage）、只看本机 / 只看离线（本次会话）。
let disksViewMode = null;
const disksFilter = { local: false, offline: false };

function disksViewModeState() {
  if (!disksViewMode) {
    let raw = '';
    try { raw = localStorage.getItem(HOST_DISKS_DISKS_VIEW_KEY) || ''; } catch { raw = ''; }
    disksViewMode = readDisksViewMode(raw);
  }
  return disksViewMode;
}

function rememberDisksViewMode(mode) {
  disksViewMode = readDisksViewMode(mode);
  try { localStorage.setItem(HOST_DISKS_DISKS_VIEW_KEY, serializeDisksViewMode(disksViewMode)); } catch { /* 存不了就只记在本次会话 */ }
  return disksViewMode;
}

function hostDisksPinState() {
  if (!hostDisksPin) {
    let raw = '';
    try { raw = localStorage.getItem(HOST_DISKS_PIN_KEY) || ''; } catch { raw = ''; }
    hostDisksPin = readPinState(raw);
  }
  return hostDisksPin;
}

function rememberHostDisksPin(state) {
  hostDisksPin = readPinState(state || {});
  try { localStorage.setItem(HOST_DISKS_PIN_KEY, serializePinState(hostDisksPin)); } catch { /* 存不了就只记在本次会话 */ }
  return hostDisksPin;
}

function hostDisksFoldState() {
  if (!hostDisksFold) {
    let raw = '';
    try { raw = localStorage.getItem(HOST_DISKS_FOLD_KEY) || ''; } catch { raw = ''; }
    hostDisksFold = readFoldState(raw);
  }
  return hostDisksFold;
}

function rememberHostDisksFold(name, open) {
  if (!name) return;
  hostDisksFold = { ...hostDisksFoldState(), [name]: !open };
  try { localStorage.setItem(HOST_DISKS_FOLD_KEY, serializeFoldState(hostDisksFold)); } catch { /* 存不了就只记在本次会话 */ }
}

/** 按名字 / 标签过滤「所有存储」的行；不重画，只显隐，输入框不会丢焦点。 */
function applyHostDisksStoreFilter() {
  const stage = document.getElementById('stage');
  if (!stage) return;
  const rows = [...stage.querySelectorAll('[data-hd-store-row]')];
  const text = String(hostDisksStoreFilter.text || '').trim().toLowerCase();
  const tag = String(hostDisksStoreFilter.tag || '').trim();
  let shown = 0;
  for (const row of rows) {
    const name = String(row.dataset.hdName || '');
    const tags = String(row.dataset.hdTags || '').split(/\s+/).filter(Boolean);
    const hitText = !text || `${name} ${tags.join(' ')}`.toLowerCase().includes(text);
    const hitTag = !tag || tags.includes(tag);
    const hide = !(hitText && hitTag);
    row.hidden = hide;
    if (!hide) shown += 1;
  }
  const input = stage.querySelector('[data-hd-store-q]');
  const select = stage.querySelector('[data-hd-store-tag]');
  if (input && input.value !== hostDisksStoreFilter.text) input.value = hostDisksStoreFilter.text;
  if (select) {
    const has = [...select.options].some((opt) => opt.value === tag);
    if (!has) hostDisksStoreFilter.tag = '';
    if (select.value !== hostDisksStoreFilter.tag) select.value = hostDisksStoreFilter.tag;
  }
  const count = stage.querySelector('[data-hd-store-count]');
  if (count) count.textContent = `显示 ${shown} / ${rows.length}`;
  const empty = stage.querySelector('[data-hd-store-empty]');
  if (empty) empty.hidden = shown > 0 || rows.length === 0;
}

export function initTierDashboard(options = {}) {
  hooks = options;
  document.getElementById('tierBtn')?.addEventListener('click', () => {
    if (typeof hooks.navigate === 'function') hooks.navigate({ kind: 'tier', path: '/' });
  });
  document.getElementById('retireBtn')?.addEventListener('click', () => {
    if (typeof hooks.navigate === 'function') hooks.navigate({ kind: 'retire', path: '/' });
  });
  // 折叠是 <details> 自己的事，不重绘整页；监听用捕获，因为 toggle 不冒泡。
  document.addEventListener('toggle', (event) => {
    const fold = event.target?.closest?.('[data-hd-fold]');
    if (fold) rememberHostDisksFold(fold.dataset.hdFold, fold.open);
  }, true);
  // 归盘下拉选到「新建」时才露出 SN / 型号 / 主机，平时不占地方也不误导。
  function syncDiskNewFields(editor) {
    const box = editor?.querySelector('[data-hd-disk-new]');
    if (!box) return;
    const target = editor.querySelector('[data-hd-disk-target]')?.value || '';
    box.hidden = target !== '__new__';
  }
  document.addEventListener('input', (event) => {
    const q = event.target?.closest?.('[data-hd-store-q]');
    if (q) {
      hostDisksStoreFilter.text = q.value || '';
      applyHostDisksStoreFilter();
    }
  });
  document.addEventListener('change', (event) => {
    const select = event.target?.closest?.('[data-hd-disk-target]');
    if (select) syncDiskNewFields(select.closest('[data-hd-disk-editor]'));
    const tag = event.target?.closest?.('[data-hd-store-tag]');
    if (tag) {
      hostDisksStoreFilter.tag = tag.value || '';
      applyHostDisksStoreFilter();
    }
  });
  // 一次性委托：stage 每次渲染都会换内容，但 stage 元素本身不变。
  document.addEventListener('click', (event) => {
    // 点一行存储 / 一张网盘卡展开详情（纯展示，不写状态）；点在按钮上时不触发，
    // 否则「编辑」「改标签」会被详情开合抢掉。
    const storeRow = event.target?.closest?.('[data-hd-store]');
    if (storeRow && !event.target?.closest?.('[data-action]') && !event.target?.closest?.('.hd-detail')
      && !event.target?.closest?.('.hd-store-edit')) {
      const panel = storeRow.querySelector('.hd-detail');
      if (panel) {
        panel.hidden = !panel.hidden;
        event.preventDefault();
        return;
      }
    }
    // 「所有存储」过滤条：名字 + 标签只筛当前清单，不动数据。
    const storeFilterClear = event.target?.closest?.('[data-action="hd-store-filter-clear"]');
    if (storeFilterClear) {
      event.preventDefault();
      hostDisksStoreFilter.text = '';
      hostDisksStoreFilter.tag = '';
      applyHostDisksStoreFilter();
      document.getElementById('stage')?.querySelector('[data-hd-store-q]')?.focus();
      return;
    }
    // 标签 / 笔记：就地展开、保存后改视图里的行再重画（不重拉遥测）。
    const metaEdit = event.target?.closest?.('[data-action="hd-meta-edit"]');
    if (metaEdit) {
      event.preventDefault();
      const editor = metaEdit.closest('.hd-store-wrap')?.querySelector('.hd-store-edit');
      if (editor) {
        editor.hidden = false;
        editor.querySelector('[data-hd-meta-tags]')?.focus();
      }
      return;
    }
    const metaCancel = event.target?.closest?.('[data-action="hd-meta-cancel"]');
    if (metaCancel) {
      event.preventDefault();
      const editor = metaCancel.closest('.hd-store-edit');
      if (editor) editor.hidden = true;
      return;
    }
    const metaSave = event.target?.closest?.('[data-action="hd-meta-save"]');
    if (metaSave) {
      event.preventDefault();
      const editor = metaSave.closest('.hd-store-edit');
      const key = metaSave.dataset.hdMetaKey || '';
      const tags = parseTags(editor?.querySelector('[data-hd-meta-tags]')?.value || '');
      const note = editor?.querySelector('[data-hd-meta-note]')?.value || '';
      saveStorageMeta(key, { tags, note }).then((res) => {
        hostDisksStorageMeta = res.map || hostDisksStorageMeta;
        if (hostDisksPageView) {
          const patch = (row) => (row.metaKey === key ? { ...row, tags, note: String(note).trim() } : row);
          hostDisksPageView.storages = (hostDisksPageView.storages || []).map(patch);
          // 磁盘块也是同一个 store，保存后要一起更新，否则一重画标签就没了。
          hostDisksPageView.disks = (hostDisksPageView.disks || []).map(patch);
          paintHostDisksPage(hostDisksPageView);
        }
        if (typeof hooks.status === 'function') {
          const label = metaSave.dataset.hdMetaLabel || key;
          hooks.status(res.saved
            ? `已保存「${label}」的标签 / 笔记（写回数据组）`
            : `「${label}」的标签只存在本机：${res.error}`, !res.saved);
        }
      }).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    // 「定在最顶上」：只改这一页的顺序，状态写 localStorage；随关联上浮的行点了只提示来源。
    const pinToggle = event.target?.closest?.('[data-action="hd-pin-toggle"]');
    if (pinToggle) {
      event.preventDefault();
      const key = pinToggle.dataset.hdPinKey || '';
      const label = pinToggle.dataset.hdPinLabel || key;
      if (pinToggle.dataset.hdPinDerived === '1') {
        if (typeof hooks.status === 'function') {
          hooks.status(`「${label}」是随所属主机 / 磁盘一起上浮的，先取消来源那条`, true);
        }
        return;
      }
      if (!key) return;
      const next = togglePin(hostDisksPinState(), key);
      rememberHostDisksPin(next.state);
      rebuildHostDisksPage();
      if (typeof hooks.status === 'function') {
        hooks.status(next.pinned ? `已把「${label}」钉在最上面` : `已取消「${label}」的钉住`);
      }
      return;
    }
    // 卷身份标记：只对本机卷行出现。打开抽屉读事实（preflight），写入由抽屉里逐个确认。
    const markerEntry = event.target?.closest?.('[data-action="hd-volume-marker"]');
    if (markerEntry) {
      event.preventDefault();
      const letter = markerEntry.getAttribute('data-letter') || '';
      openVolumeMarkerDialog({
        letter,
        api: hooks.api,
        status: hooks.status,
        // 写完只更这一个盘符的来源徽标再重画，不重拉遥测：身份变了，别的行没变。
        onChanged: ({ letter: changed, via }) => {
          if (!hostDisksPageView || !changed) return;
          hostDisksPageView = {
            ...hostDisksPageView,
            volumeSources: { ...(hostDisksPageView.volumeSources || {}), [changed]: via || '' },
          };
          paintHostDisksPage(hostDisksPageView);
        },
        // 名下记录在数据同步组里：抽屉出来后再数，读不到就由抽屉自己写原因。
        loadUsage: (volumeIds) => {
          const connected = getConnectedFs();
          return collectMarkerUsage({ connected, volumeIds });
        },
      }).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    // 没对应磁盘的卷：就地选一块已有的盘，或手建一块（磁盘列表里没有记录时）。
    const diskAssign = event.target?.closest?.('[data-action="hd-disk-assign"]');
    if (diskAssign) {
      event.preventDefault();
      const editor = diskAssign.closest('.hd-store-wrap')?.querySelector('[data-hd-disk-editor]');
      if (editor) {
        editor.hidden = false;
        syncDiskNewFields(editor);
        editor.querySelector('[data-hd-disk-target]')?.focus();
      }
      return;
    }
    const diskAssignCancel = event.target?.closest?.('[data-action="hd-disk-assign-cancel"]');
    if (diskAssignCancel) {
      event.preventDefault();
      const editor = diskAssignCancel.closest('[data-hd-disk-editor]');
      if (editor) editor.hidden = true;
      return;
    }
    const diskAssignSave = event.target?.closest?.('[data-action="hd-disk-assign-save"]');
    if (diskAssignSave) {
      event.preventDefault();
      const editor = diskAssignSave.closest('[data-hd-disk-editor]');
      const key = diskAssignSave.dataset.hdDiskKey || '';
      const label = diskAssignSave.dataset.hdDiskLabel || key;
      const target = editor?.querySelector('[data-hd-disk-target]')?.value || '';
      const parsed = diskAssignEntryOf({
        target,
        serial: editor?.querySelector('[data-hd-disk-serial]')?.value || '',
        model: editor?.querySelector('[data-hd-disk-model]')?.value || '',
        hostname: editor?.querySelector('[data-hd-disk-host]')?.value || '',
        disks: hostDisksPageView?.disks || [],
      });
      if (parsed.error) {
        if (typeof hooks.status === 'function') hooks.status(parsed.error, true);
        return;
      }
      const entry = parsed.entry;
      saveVolumeDiskMap(key, entry).then((res) => {
        hostDisksDiskMap = res.map || hostDisksDiskMap;
        rebuildHostDisksPage();
        const diskName = entry ? (entry.serial || entry.model || entry.deviceId || '指定磁盘') : '';
        if (typeof hooks.status === 'function') {
          hooks.status(res.saved
            ? (entry ? `已把「${label}」归到盘「${diskName}」（写回数据组）` : `已解除「${label}」的磁盘关联（写回数据组）`)
            : (entry ? `「${label}」已归到盘「${diskName}」，但只存在本机：${res.error}` : `「${label}」的磁盘关联只存在本机：${res.error}`), !res.saved);
        }
      }).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const refresh = event.target?.closest?.('[data-action="tier-refresh"]');
    if (refresh) {
      event.preventDefault();
      cache = null;
      renderTierDashboard({ kind: 'tier', path: '/refresh' }).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    // 落点结构已经独立成页：分层页里那行摘要只负责把人送过去。
    const openLayout = event.target?.closest?.('[data-action="tier-open-layout"]');
    if (openLayout) {
      event.preventDefault();
      if (typeof hooks.navigate === 'function') hooks.navigate({ kind: 'layout' });
      return;
    }
    const layoutRefresh = event.target?.closest?.('[data-action="layout-refresh"]');
    if (layoutRefresh) {
      event.preventDefault();
      renderLayoutPage().catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    // 配置已经独立成页：层位、规则、标签、别名都在那一页改，看板上只留入口。
    const openConfig = event.target?.closest?.('[data-action="tier-open-config"]');
    if (openConfig) {
      event.preventDefault();
      if (typeof hooks.navigate === 'function') hooks.navigate({ kind: 'tier-config' });
      return;
    }
    // 主机磁盘是一页四档：层位设置只留一个入口，盘 / 卷 / 别名 / 写回都在那一页。
    const openHostDisks = event.target?.closest?.('[data-action="tier-open-host-disks"]');
    if (openHostDisks) {
      event.preventDefault();
      if (typeof hooks.navigate === 'function') hooks.navigate({ kind: 'host-disks' });
      return;
    }
    // 目录树原来是单独一页（侧栏「主机磁盘（数据组）」），现在只从这一页进去：
    // 树本身没改，还是走 kind hd，只是不再挂第二个入口。
    const openTree = event.target?.closest?.('[data-action="hd-open-tree"]');
    if (openTree) {
      event.preventDefault();
      if (typeof hooks.navigate === 'function') hooks.navigate({ kind: 'hd', path: '' });
      return;
    }
    // 页内 tab（概览 / 盘与卷 / 识别与映射 / 遥测与写回）：只换画法，不重读数据。
    const pageTab = event.target?.closest?.('[data-action="hd-page-tab"]');
    if (pageTab) {
      event.preventDefault();
      setHostDisksPageTab(pageTab.dataset.tab || 'overview');
      return;
    }
    // 磁盘那一档（原来的独立页）：现在只是这一页的第二个 tab。
    const openDisks = event.target?.closest?.('[data-action="hd-open-disks"]');
    if (openDisks) {
      event.preventDefault();
      setHostDisksPageTab('disks');
      return;
    }
    // 磁盘页的两种画法：盘带 / 列表。只换画法，不重读数据。
    const disksView = event.target?.closest?.('[data-action="hd-disks-view"]');
    if (disksView) {
      event.preventDefault();
      rememberDisksViewMode(disksView.dataset.mode || 'band');
      if (hostDisksPageView) paintHostDisksPage(hostDisksPageView);
      return;
    }
    // 只看本机 / 只看离线：筛的是已读到的卡，读数据那一步不动。
    const disksFilterBtn = event.target?.closest?.('[data-action="hd-disks-filter"]');
    if (disksFilterBtn) {
      event.preventDefault();
      const which = disksFilterBtn.dataset.filter === 'offline' ? 'offline' : 'local';
      disksFilter[which] = !disksFilter[which];
      if (hostDisksPageView) paintHostDisksPage(hostDisksPageView);
      if (typeof hooks.status === 'function') {
        const on = [disksFilter.local ? '只看本机' : '', disksFilter.offline ? '只看离线' : ''].filter(Boolean);
        hooks.status(on.length ? `磁盘只显示：${on.join(' + ')}` : '磁盘显示全部盘');
      }
      return;
    }
    // 盘带上的段 / 卷表里的卷 ID：直接进那个卷的页。
    const openVolume = event.target?.closest?.('[data-action="hdb-open-volume"]');
    if (openVolume) {
      event.preventDefault();
      const id = openVolume.dataset.volumeId || '';
      if (!id) {
        if (typeof hooks.status === 'function') hooks.status('这一段没有卷 ID：记录里只有盘符，打不开卷页', true);
        return;
      }
      if (typeof hooks.navigate === 'function') hooks.navigate({ kind: 'hd', path: volumePath(id) });
      return;
    }
    // 「副本」格里点份数：在盘卡下方展开 / 收起这个卷的副本明细（同一时间只开一份）。
    const toggleCopies = event.target?.closest?.('[data-action="hdb-toggle-copies"]');
    if (toggleCopies) {
      event.preventDefault();
      event.stopPropagation();
      const id = toggleCopies.dataset.volumeId || '';
      openCopiesVolume = openCopiesVolume === id ? '' : id;
      if (hostDisksPageView) paintHostDisksPage(hostDisksPageView);
      return;
    }
    // 明细里点「在目录页打开」：直接进那个卷上副本所在目录（路径已经在 HTML 里拼成绝对路径）。
    const openCopyDir = event.target?.closest?.('[data-action="hdb-open-copy-dir"]');
    if (openCopyDir) {
      event.preventDefault();
      event.stopPropagation();
      const dirPath = openCopyDir.dataset.dirPath || '';
      if (!dirPath) {
        if (typeof hooks.status === 'function') hooks.status('这条副本记录里没有目录路径', true);
        return;
      }
      if (typeof hooks.navigate === 'function') hooks.navigate({ kind: 'dir', path: dirPath });
      return;
    }
    const panelOpen = event.target?.closest?.('[data-action="hd-open-panel"]');
    if (panelOpen) {
      event.preventDefault();
      setHostDisksPageTab('identity');
      return;
    }
    const hostDisksRefresh = event.target?.closest?.('[data-action="hd-page-refresh"]');
    if (hostDisksRefresh) {
      event.preventDefault();
      // 一页共用同一次读取：刷新留在当前 tab，不把人弹回概览。
      renderHostDisksPage({ force: true, tab: hostDisksPageTab }).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const configRefresh = event.target?.closest?.('[data-action="tier-config-refresh"]');
    if (configRefresh) {
      event.preventDefault();
      configPageView = null;
      renderConfigPage().catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    // 层位设置的筛选：点标签只换视角，不写配置——它不是配置内容。
    const optTag = event.target?.closest?.('[data-action="tier-opt-tag"]');
    if (optTag) {
      event.preventDefault();
      const tag = String(optTag.dataset.tag || '');
      const same = String(configFilter.tag || '').toLowerCase() === tag.toLowerCase();
      configFilter.tag = same ? '' : tag;
      applyConfigFilter();
      return;
    }
    const dirToggle = event.target?.closest?.('[data-action="tier-dir-toggle"]');
    if (dirToggle) {
      event.preventDefault();
      toggleDirRow(dirToggle);
      return;
    }
    // 「没进列表」的目录：文件行不预先铺进 DOM，点开这一下才算、才插。
    const blockedToggle = event.target?.closest?.('[data-action="tier-retire-blocked-toggle"]');
    if (blockedToggle) {
      event.preventDefault();
      toggleBlockedDirRow(blockedToggle);
      return;
    }
    const dirAll = event.target?.closest?.('[data-action="tier-dir-all"]');
    if (dirAll) {
      event.preventDefault();
      toggleAllDirRows(dirAll);
      return;
    }
    const genButton = event.target?.closest?.('[data-action="tier-gen-config"]');
    if (genButton) {
      event.preventDefault();
      generateConfig(genButton).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const toggleChip = event.target?.closest?.('[data-action="tier-disk-toggle"]');
    if (toggleChip) {
      event.preventDefault();
      toggleDisk(toggleChip).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const copyGroupButton = event.target?.closest?.('[data-action="tier-copy-group"]');
    if (copyGroupButton) {
      event.preventDefault();
      runGroupCopy(copyGroupButton).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const copySubtreeButton = event.target?.closest?.('[data-action="tier-copy-subtree"]');
    if (copySubtreeButton) {
      event.preventDefault();
      runSubtreeCopy(copySubtreeButton).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const copyButton = event.target?.closest?.('[data-action="tier-copy"]');
    if (copyButton) {
      event.preventDefault();
      runOneCopy(copyButton).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const spreadSubtreeButton = event.target?.closest?.('[data-action="tier-spread-subtree"]');
    if (spreadSubtreeButton) {
      event.preventDefault();
      runSpreadSubtree(spreadSubtreeButton).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const spreadMoveButton = event.target?.closest?.('[data-action="tier-spread-move"]');
    if (spreadMoveButton) {
      event.preventDefault();
      runSpreadMove(spreadMoveButton).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const rebalanceButton = event.target?.closest?.('[data-action="tier-rebalance"]');
    if (rebalanceButton) {
      event.preventDefault();
      runDiskRebalance(rebalanceButton).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const dropDiskButton = event.target?.closest?.('[data-action="tier-drop-disk"]');
    if (dropDiskButton) {
      event.preventDefault();
      runDiskDrop(dropDiskButton).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const dropCopyButton = event.target?.closest?.('[data-action="tier-drop-copy"]');
    if (dropCopyButton) {
      event.preventDefault();
      runSingleDropCopy(dropCopyButton).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const retireButton = event.target?.closest?.('[data-action="tier-retire-source"]');
    if (retireButton) {
      event.preventDefault();
      runSingleRetireSource(retireButton).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    // 退役明细搬到独立页了：摘要卡上的入口只做导航，取数与核对都还是这一套模块。
    const openRetire = event.target?.closest?.('[data-action="tier-open-retire"]');
    if (openRetire) {
      event.preventDefault();
      if (typeof hooks.navigate === 'function') hooks.navigate({ kind: 'retire', path: '/' });
      return;
    }
    // 退役页回看板。
    const openTier = event.target?.closest?.('[data-action="tier-open-tier"]');
    if (openTier) {
      event.preventDefault();
      if (typeof hooks.navigate === 'function') hooks.navigate({ kind: 'tier', path: '/' });
      return;
    }
    // 退役行 → UFS：这里只递坐标（bundleId + bundle 内相对路径），路径解析和副本账都在 UFS 树页做，
    // 分层页不再自己扫一遍 UFS。
    const openUfsButton = event.target?.closest?.('[data-action="tier-open-ufs"]');
    if (openUfsButton) {
      event.preventDefault();
      const bundleId = openUfsButton.dataset.bundle || '';
      const rel = openUfsButton.dataset.rel || '';
      if (!bundleId) {
        if (typeof hooks.status === 'function') hooks.status('这一行没有 bundle 信息，UFS 里定位不到', true);
        return;
      }
      if (typeof hooks.navigate === 'function') hooks.navigate({ kind: 'ufs-bundle-open', id: bundleId, q: rel });
      return;
    }
    const retireDirButton = event.target?.closest?.('[data-action="tier-retire-dir"]');
    if (retireDirButton) {
      event.preventDefault();
      runSingleRetireDir(retireDirButton).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const retireScopeButton = event.target?.closest?.('[data-action="tier-retire-scope"]');
    if (retireScopeButton) {
      event.preventDefault();
      runScopedRetire(retireScopeButton).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const dropDirButton = event.target?.closest?.('[data-action="tier-drop-dir"]');
    if (dropDirButton) {
      event.preventDefault();
      runSingleDrop(dropDirButton).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const migrateDirButton = event.target?.closest?.('[data-action="tier-migrate-dir"]');
    if (migrateDirButton) {
      event.preventDefault();
      runSingleMigrate(migrateDirButton).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const openDirButton = event.target?.closest?.('[data-action="tier-open-dir"]');
    if (openDirButton) {
      event.preventDefault();
      openDirInExplorer(openDirButton).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const reconcileButton = event.target?.closest?.('[data-action="tier-reconcile-disk"]');
    if (reconcileButton) {
      event.preventDefault();
      runDiskReconcile(reconcileButton).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const pruneButton = event.target?.closest?.('[data-action="tier-prune-shards"]');
    if (pruneButton) {
      event.preventDefault();
      runPruneShards(pruneButton).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const ruleOpen = event.target?.closest?.('[data-action="tier-rule-open"]');
    if (ruleOpen) {
      event.preventDefault();
      toggleRuleCell(ruleOpen);
      return;
    }
    const ruleAdd = event.target?.closest?.('[data-action="tier-rule-add"]');
    if (ruleAdd) {
      event.preventDefault();
      guard(runRuleAdd(ruleAdd));
      return;
    }
    const ruleDel = event.target?.closest?.('[data-action="tier-rule-del"]');
    if (ruleDel) {
      event.preventDefault();
      guard(runRuleDelete(ruleDel));
      return;
    }
    const labelAdd = event.target?.closest?.('[data-action="tier-label-add"]');
    if (labelAdd) {
      event.preventDefault();
      guard(runLabelAdd(labelAdd));
      return;
    }
    const labelDel = event.target?.closest?.('[data-action="tier-label-del"]');
    if (labelDel) {
      event.preventDefault();
      guard(runLabelDelete(labelDel));
      return;
    }
    const aliasAdd = event.target?.closest?.('[data-action="tier-alias-add"]');
    if (aliasAdd) {
      event.preventDefault();
      guard(runAliasAdd(aliasAdd));
      return;
    }
    const aliasDel = event.target?.closest?.('[data-action="tier-alias-del"]');
    if (aliasDel) {
      event.preventDefault();
      guard(runAliasDelete(aliasDel));
    }
  });

  // 表单控件走 change：数字框在打字途中不该写盘，失焦/回车才存。
  document.addEventListener('change', (event) => {
    const target = event.target;
    const action = target?.dataset?.action;
    if (!action) return;
    if (action === 'tier-rule-tier') guard(runRuleTier(target));
    else if (action === 'tier-rule-count') guard(runRuleCount(target));
    else if (action === 'tier-rule-offsite') guard(runRuleOffsite(target));
    else if (action === 'tier-rule-keep') guard(runRuleKeep(target));
    else if (action === 'tier-unknown-cell') guard(runUnknownCell(target, target.value));
    else if (action === 'tier-unknown-audit') guard(runUnknownCell(target, undefined, target.checked));
    else if (action === 'tier-alias-dim') guard(runAliasDim(target));
    // 剩余百分比 / 排序：同样是「看」的开关，重画即可，别写盘。
    else if (action === 'tier-opt-free') { configFilter.free = target.value || 'all'; applyConfigFilter(); }
    else if (action === 'tier-opt-sort') { configFilter.sort = target.value || 'letter'; applyConfigFilter(); }
  });
}

function guard(promise) {
  Promise.resolve(promise).catch((error) => {
    const text = error?.message || String(error);
    if (typeof hooks.status === 'function') hooks.status(text, true);
    // 失败必须写在眼睛所在的地方：状态栏在页面最底部，改完矩阵时根本看不到，
    // 一次「以为存上了其实没存」的代价就是后面所有判断都基于旧配置。
    flash(`没保存上：${text}`, true);
  });
}

let toastTimer = null;

/**
 * 一句轻提示：改了哪条、算成什么样。
 *
 * 成功提示 3.6 秒自己消失；**失败提示不自动消失**，要用户自己点一下——
 * 真机上出过一次：搬目录停在第 3 组（文件超过回收站上限），错误只闪了 3.6 秒，
 * 人还在别的窗口，回来只看到「同盘副本还在」，以为动作压根没执行。
 * 失败是必须被看见的状态，不能按普通提示处理。
 */
function flash(text, bad = false) {
  if (typeof document === 'undefined' || !text) return;
  let box = document.querySelector('.tier-toast');
  if (!box) {
    box = document.createElement('div');
    box.className = 'tier-toast';
    box.setAttribute('role', 'status');
    box.setAttribute('aria-live', 'polite');
    box.addEventListener('click', () => box.classList.remove('on'));
    document.body.append(box);
  }
  box.textContent = text;
  box.classList.toggle('bad', bad === true);
  box.title = bad === true ? '点一下关闭' : '';
  box.style.pointerEvents = bad === true ? 'auto' : 'none';
  box.classList.add('on');
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  if (bad !== true) {
    toastTimer = setTimeout(() => box.classList.remove('on'), 3600);
  }
}

/** 点格子的摘要行：就地展开/收起编辑区，纯 DOM，不发请求。 */
function toggleRuleCell(button) {
  const cell = button.closest('.tier-rule-cell');
  const edit = cell?.querySelector('.tier-rule-edit');
  if (!edit) return;
  edit.hidden = !edit.hidden;
  cell.classList.toggle('open', !edit.hidden);
  const key = `${cell.dataset.ret}.${cell.dataset.use}`;
  if (edit.hidden) openCells.delete(key);
  else openCells.add(key);
}

/** 把「哪几格开着」套到当前的格子 DOM 上：整页重画和就地换块都走这一条。 */
function syncRuleCells(root = document) {
  applyRuleCells(root, openCells);
}

/**
 * 点目录行的三角：折叠 / 展开这棵子树。纯 DOM 操作，不重算、不发请求——
 * 一万行明细重绘一次要几秒，折叠这种事必须立刻有反馈。
 */
function toggleDirRow(button) {
  const key = button.dataset.dirKey;
  const table = button.closest('table');
  if (!key || !table) return;
  dirState.set(key, button.dataset.collapsed !== '1');
  syncDirRows(table);
}

/** 折叠状态按路径记（详见 tier-dom.js）：规则一改行序全变，序号对不上，路径能对上。 */
function syncDirRows(table) {
  applyDirRows(table, dirState);
}

/**
 * 「没进列表」的目录行：第一次点开才把这一目录下的文件行算出来插进表里。
 *
 * 上千条 blocked 一次算完再铺进 DOM，既拖慢首屏也没人看得下去；目录行只有几十条，
 * 先让人看见「哪几个目录、各卡在什么原因」，具体是哪些文件等他点。
 */
function toggleBlockedDirRow(button) {
  const key = button.dataset.dirKey;
  const dir = String(button.dataset.blockedDir || '');
  const table = button.closest('table');
  if (!key || !table) return;
  const collapsed = button.dataset.collapsed === '1';
  if (collapsed && button.dataset.loaded !== '1') {
    const all = Array.isArray(cache?.redundancy?.retireBlocked) ? cache.redundancy.retireBlocked : [];
    const want = dir.toLowerCase();
    const rows = all.filter((row) => String(row.absDir || '').toLowerCase() === want);
    const html = retireBlockedFilesHtml(rows, key);
    const tr = button.closest('tr');
    if (html && tr) tr.insertAdjacentHTML('afterend', html);
    button.dataset.loaded = '1';
  }
  dirState.set(key, !collapsed);
  syncDirRows(table);
}

/**
 * 块标题上的「全展开 / 全折叠」：把这一块里所有能折的目录键写进 dirState 再同步一次。
 * 表格每行都带 data-dir-key 的才是目录行；写进去的键在下次重绘时优先于渲染期的缺省值，
 * 所以整页刷新了也不会弹回折叠。
 */
function toggleAllDirRows(button) {
  const table = button.closest('[data-tier-block]')?.querySelector('table.tier-table');
  if (!table) return;
  const expand = button.dataset.mode !== 'collapse';
  for (const row of table.querySelectorAll('tr[data-dir-key]')) {
    dirState.set(row.dataset.dirKey, !expand);
  }
  syncDirRows(table);
  button.dataset.mode = expand ? 'collapse' : 'expand';
  button.textContent = expand ? '全折叠' : '全展开';
}

/** 页面上的一条动作被点中：执行 → 重读快照，让这条从「待写」里消失。 */
async function runOneCopy(button) {
  if (button.dataset.running === '1') return;
  const row = findQueueRow(button.dataset.fileKey, button.dataset.diskId, button.dataset.tier);
  if (!row) {
    if (typeof hooks.status === 'function') hooks.status('这条动作已经从清单里消失了，刷新一下再看', true);
    return;
  }
  button.dataset.running = '1';
  button.disabled = true;
  const label = button.textContent;
  button.textContent = '复制中…';
  try {
    const result = await runCopyAction(row, { api: hooks.api, status: hooks.status });
    if (result.ok) {
      // 复制成功 = 新事实（多了一条副本记录）。只重读副本账与水位，就地把它从队列里摘掉。
      const view = await refreshInPlace({ rereadFacts: true, records: result.record ? [result.record] : [], message: result.message || '已复制并记账', bad: result.ok === false });
      if (!view) {
        cache = null;
        await renderTierDashboard({ kind: 'tier', path: '/refresh' });
      }
      return;
    }
    if (typeof hooks.status === 'function') hooks.status(result.message, true);
  } finally {
    button.dataset.running = '';
    button.disabled = false;
    button.textContent = label;
  }
}

/** 整组执行：一次请求搬完一个目录，成功多少就记多少账。 */
async function runGroupCopy(button) {
  if (button.dataset.running === '1') return;
  const group = findGroup(button.dataset.groupKey);
  if (!group) {
    if (typeof hooks.status === 'function') hooks.status('这一组已经从清单里消失了，刷新一下再看', true);
    return;
  }
  button.dataset.running = '1';
  button.disabled = true;
  const label = button.textContent;
  button.textContent = '搬移中…';
  try {
    const result = await runCopyGroup(group, { api: hooks.api, status: hooks.status });
    if (result.ok) {
      const view = await refreshInPlace({ rereadFacts: true, records: result.records || [], message: result.message || '这一组已搬完', bad: result.ok === false });
      if (!view) {
        cache = null;
        await renderTierDashboard({ kind: 'tier', path: '/refresh' });
      }
      return;
    }
    if (typeof hooks.status === 'function') hooks.status(result.message, true);
  } finally {
    button.dataset.running = '';
    button.disabled = false;
    button.textContent = label;
  }
}

/** 从当前视图里按 key 找回分组（页面不存第二份状态）。 */
function findGroup(key) {
  if (!key) return null;
  return (cache?.groups || []).find((group) => group.key === key) || null;
}

/**
 * 搬这棵子树：父目录自己没有待写文件也能点，靠的是把子孙目录的组按路径前缀全捞出来。
 *
 * 一次点 = 串行跑 N 组，每组还是走原来那条整组复制（一次 copy-batch、逐文件校验与记账），
 * 所以「一组一个目标盘」的前提没被破坏；遇到第一组失败就停下并说清停在哪一组哪一条。
 */
async function runSubtreeCopy(button) {
  if (button.dataset.running === '1') return;
  const path = button.dataset.subtreePath || '';
  const groups = subtreeGroups(cache?.groups || [], path).filter((group) => group.executable && group.kind !== 'spread');
  if (!groups.length) {
    if (typeof hooks.status === 'function') hooks.status('这棵子树里已经没有可执行的组了，刷新一下再看', true);
    return;
  }
  button.dataset.running = '1';
  button.disabled = true;
  const label = button.textContent;
  let result;
  try {
    result = await runCopySubtree(groups, {
      api: hooks.api,
      status: hooks.status,
      onProgress: ({ index, total }) => {
        button.textContent = `第 ${index + 1}/${total} 组…`;
      },
    });
  } finally {
    button.dataset.running = '';
    button.disabled = false;
    button.textContent = label;
  }

  const view = await refreshInPlace({ rereadFacts: true, records: result.records || [], message: result.message, bad: result.ok === false });
  if (!view) {
    cache = null;
    await renderTierDashboard({ kind: 'tier', path: '/refresh' });
  }
  if (!result.ok && typeof hooks.status === 'function') hooks.status(result.message, true);
}

/** 「挪到 X:」：同盘副本那一行——整目录复制到目标盘，写好新记录后再删源。 */
async function runSpreadMove(button) {
  if (button.dataset.running === '1') return;
  const group = findGroup(button.dataset.groupKey || '');
  const move = group?.spreadMove;
  if (!move || !Array.isArray(move.files) || !move.files.length) {
    if (typeof hooks.status === 'function') hooks.status('这条搬家计划已经过期，刷新一下再看', true);
    return;
  }
  const fromLetter = String(move.fromLetter || '?').replace(/:$/, '');
  const toLetter = String(move.toLetter || '?').replace(/:$/, '');
  const bytes = move.files.reduce((sum, file) => sum + (Number(file.size) || 0), 0);
  if (!confirmDestructive(`把 ${fromLetter}:\\${move.dirRel} 这个目录（${move.files.length} 份，${formatBytes(bytes)}）挪到 ${toLetter}:？\n\n先复制并逐份校验，写好新记录后再删 ${fromLetter}: 上的旧文件（进回收站，可还原）。`)) return;
  button.dataset.running = '1';
  button.disabled = true;
  const label = button.textContent;
  let result;
  try {
    result = await runMigrateDir(move, { api: hooks.api, status: hooks.status });
  } finally {
    button.dataset.running = '';
    button.disabled = false;
    button.textContent = label;
  }
  const view = await refreshInPlace({ rereadFacts: true, records: result.records || [], message: result.message, bad: result.ok === false });
  if (!view) {
    cache = null;
    await renderTierDashboard({ kind: 'tier', path: '/refresh' });
  }
  if (!result.ok && typeof hooks.status === 'function') hooks.status(result.message, true);
}

/**
 * 「挪这棵子树 N 组」：父目录自己没有可挪的那一份时，也能从这一层一次挪完。
 *
 * 逐组串行走 runMigrateDir（复制校验 → 写新记录 → 删旧），一组失败就停，
 * 并说清停在哪一组——和「搬这棵子树」是同一种失败语义，只是动作从「再写一份」变成「挪」。
 */
async function runSpreadSubtree(button) {
  if (button.dataset.running === '1') return;
  const path = button.dataset.subtreePath || '';
  const groups = subtreeGroups(cache?.groups || [], path).filter((group) => group.kind === 'spread' && group.spreadMove);
  if (!groups.length) {
    if (typeof hooks.status === 'function') hooks.status('这棵子树里已经没有可挪的同盘副本了，刷新一下再看', true);
    return;
  }
  const letters = [...new Set(groups.map((group) => String(group.spreadMove.toLetter || '').replace(/:$/, '')))].filter(Boolean);
  const files = groups.reduce((sum, group) => sum + (group.fileCount || 0), 0);
  const bytes = groups.reduce((sum, group) => sum + (Number(group.sizeBytes) || 0), 0);
  const label0 = String(path).split('/').pop() || path;
  if (!confirmDestructive(`把 ${label0} 这一层里的 ${groups.length} 组同盘副本（${files} 份，${formatBytes(bytes)}）挪到 ${letters.join(' / ') || '同层另一块盘'}？\n\n逐组先复制并校验、写好新记录，再删旧文件（进回收站，可还原）。`)) return;
  button.dataset.running = '1';
  button.disabled = true;
  const label = button.textContent;
  const records = [];
  let result = { ok: true, message: '' };
  try {
    for (const [index, group] of groups.entries()) {
      button.textContent = `第 ${index + 1}/${groups.length} 组…`;
      if (typeof hooks.status === 'function') hooks.status(`挪 ${group.sourceDir || group.path} → ${group.targetLetter}:（第 ${index + 1}/${groups.length} 组）`);
      const one = await runMigrateDir(group.spreadMove, { api: hooks.api, status: hooks.status });
      records.push(...(one.records || []));
      if (!one.ok) {
        result = { ok: false, message: `停在第 ${index + 1}/${groups.length} 组（${group.sourceDir || group.path} → ${group.targetLetter}:）：${one.message}；前面 ${index} 组已挪完` };
        break;
      }
      result = { ok: true, message: `这 ${groups.length} 组同盘副本已挪开` };
    }
  } finally {
    button.dataset.running = '';
    button.disabled = false;
    button.textContent = label;
  }
  const view = await refreshInPlace({ rereadFacts: true, records, message: result.message, bad: result.ok === false });
  if (!view) {
    cache = null;
    await renderTierDashboard({ kind: 'tier', path: '/refresh' });
  }
  if (!result.ok && typeof hooks.status === 'function') hooks.status(result.message, true);
}

/** 一次误点也要能挽回：删除类动作先问一句，说明「进回收站、可还原」。 */
function confirmDestructive(text) {
  if (typeof window === 'undefined' || typeof window.confirm !== 'function') return true;
  return window.confirm(text);
}

/** 「磁盘均衡」：把这块盘上计划里的那几份搬到别的盘（先复制校验、再删旧）。 */
async function runDiskRebalance(button) {
  if (button.dataset.running === '1') return;
  const diskId = button.dataset.diskId || '';
  const moves = (cache?.rebalance?.moves || []).filter((move) => move.fromDiskId === diskId);
  if (!moves.length) {
    if (typeof hooks.status === 'function') hooks.status('这块盘现在没有可搬的副本，刷新一下再看', true);
    return;
  }
  const bytes = moves.reduce((sum, move) => sum + (Number(move.totalBytes ?? move.size) || 0), 0);
  const files = moves.reduce((sum, move) => sum + Number(move.count ?? (move.files || []).length), 0);
  const fromLetter = String(moves[0]?.fromLetter || '').replace(/:$/, '').toUpperCase();
  if (!confirmDestructive(`把 ${fromLetter}: 上这 ${moves.length} 个目录（${files} 份，${formatBytes(bytes)}）搬到别的盘？\n\n${describeMoves(moves)}\n\n先复制并校验、写好新记录，再删这块盘上的旧文件（进回收站，可还原）。`)) return;
  button.dataset.running = '1';
  button.disabled = true;
  const label = button.textContent;
  let result;
  try {
    result = await runRebalanceDisk(moves, {
      api: hooks.api,
      status: hooks.status,
      onProgress: ({ done, total }) => { button.textContent = `第 ${done + 1}/${total} 个目录…`; },
    });
  } finally {
    button.dataset.running = '';
    button.disabled = false;
    button.textContent = label;
  }
  const view = await refreshInPlace({ rereadFacts: true, records: result.records, message: result.message, bad: result.ok === false });
  if (!view) {
    cache = null;
    await renderTierDashboard({ kind: 'tier', path: '/refresh' });
  }
  if (!result.ok && typeof hooks.status === 'function') hooks.status(result.message, true);
}

/** 「只撤这 N 个目录」：不找新落点，直接腾空间。 */
async function runDiskDrop(button) {
  if (button.dataset.running === '1') return;
  const diskId = button.dataset.diskId || '';
  const moves = (cache?.rebalance?.moves || []).filter((move) => move.fromDiskId === diskId);
  if (!moves.length) {
    if (typeof hooks.status === 'function') hooks.status('这块盘现在没有可撤的副本，刷新一下再看', true);
    return;
  }
  const bytes = moves.reduce((sum, move) => sum + (Number(move.totalBytes ?? move.size) || 0), 0);
  const files = moves.reduce((sum, move) => sum + Number(move.count ?? (move.files || []).length), 0);
  const fromLetter2 = String(moves[0]?.fromLetter || '').replace(/:$/, '').toUpperCase();
  if (!confirmDestructive(`只撤掉 ${fromLetter2}: 上这 ${moves.length} 个目录（${files} 份，${formatBytes(bytes)}）？\n\n${describeMoves(moves, { asDrop: true })}\n\n不会找新落点，这些副本会少掉；整个目录的文件进回收站，可还原。`)) return;
  button.dataset.running = '1';
  button.disabled = true;
  const label = button.textContent;
  let result;
  try {
    result = await runDropDisk(moves, {
      api: hooks.api,
      status: hooks.status,
      onProgress: ({ done, total }) => { button.textContent = `第 ${done + 1}/${total} 个目录…`; },
    });
  } finally {
    button.dataset.running = '';
    button.disabled = false;
    button.textContent = label;
  }
  const view = await refreshInPlace({ rereadFacts: true, records: result.records, message: result.message, bad: result.ok === false });
  if (!view) {
    cache = null;
    await renderTierDashboard({ kind: 'tier', path: '/refresh' });
  }
  if (!result.ok && typeof hooks.status === 'function') hooks.status(result.message, true);
}

/** 「落点结构」里的「打开」：把这块盘的 `<盘符>:\ufs` 交给资源管理器。 */
async function openDirInExplorer(button) {
  const path = button.dataset.path || '';
  if (!path) return;
  if (typeof hooks.api !== 'function') throw new Error('缺少 api 通道');
  const auth = await hooks.api('/api/fs/allow', { method: 'POST', body: JSON.stringify({ paths: [path] }) });
  const denied = (auth?.results || []).find((item) => !item?.ok);
  if (denied) throw new Error(`打不开 ${path}：${denied.reason || '不存在'}`);
  const result = await hooks.api('/api/explorer/open', { method: 'POST', body: JSON.stringify({ path }) });
  if (typeof hooks.status === 'function') hooks.status(`已打开 ${result?.path || path}`);
}

/**
 * 「副本对账」：只核对，不动文件。
 *
 * 确认框里先把「拿多少条记录去核、体积多大」说清——这一步不会删任何文件，
 * 但会往账本追加 deleted，写错了副本数就少一份，所以同样要先问一句。
 */
async function runDiskReconcile(button) {
  if (button.dataset.running === '1') return;
  const diskId = button.dataset.diskId || '';
  const letter = String(button.dataset.letter || '').replace(/:$/, '').toUpperCase();
  const index = lastSnapshot?.copyIndex;
  const records = index?.byId instanceof Map
    ? [...index.byId.values()].filter((record) => record && record.status === 'active' && String(record.targetId) === diskId)
    : [];
  if (!records.length) {
    if (typeof hooks.status === 'function') hooks.status('账上这块盘已经没有 active 记录，刷新一下再看', true);
    return;
  }
  if (!letter) {
    if (typeof hooks.status === 'function') hooks.status(`${diskId} 现在没有盘符，插上这块盘再对`, true);
    return;
  }
  const bytes = records.reduce((sum, record) => sum + (Number(record.size) || 0), 0);
  if (!confirmDestructive(`对账 ${letter}:？\n\n拿账上这 ${records.length} 条 active 记录（${formatBytes(bytes)}）去 ${letter}: 上逐个核对。\n\n只会把「父目录还在、文件确实不在」的记录标 deleted（只改账，不删文件）。盘没挂载、目录读不到的一律不动。`)) return;
  button.dataset.running = '1';
  button.disabled = true;
  const label = button.textContent;
  let result;
  try {
    result = await runReconcileDisk({ diskId, letter, records }, { api: hooks.api, status: hooks.status });
  } finally {
    button.dataset.running = '';
    button.disabled = false;
    button.textContent = label;
  }
  const view = await refreshInPlace({ rereadFacts: true, records: result.records, message: result.message, bad: result.ok === false });
  if (!view) {
    cache = null;
    await renderTierDashboard({ kind: 'tier', path: '/refresh' });
  }
  if (!result.ok && typeof hooks.status === 'function') hooks.status(result.message, true);
}

/**
 * 清掉「整片都被后来的一片取代」的旧账。
 *
 * 为什么非得在页面里做：在 git / Gitee API 层删分片，页面的数据同步组会判成「远端丢了」，
 * 把本地版本连同 `.mtime` sidecar 推回去（实测被复活过一次）。走它自己的 fs 删除，
 * 它才按正常删除写墓碑、把删除同步出去。
 */
async function runPruneShards(button) {
  if (button.dataset.running === '1') return;
  const connected = getConnectedFs();
  if (!connected?.fp) {
    if (typeof hooks.status === 'function') hooks.status('数据同步组还没连上，现在删不了账分片', true);
    return;
  }
  const superseded = Array.isArray(lastSnapshot?.shards?.superseded) ? lastSnapshot.shards.superseded : [];
  if (!superseded.length) {
    if (typeof hooks.status === 'function') hooks.status('没有整片被取代的旧账了，刷新一下再看', true);
    return;
  }
  const list = superseded.map((row) => `  ${row.target}/${row.name}（${row.records} 条）`).join('\n');
  const records = superseded.reduce((sum, row) => sum + (Number(row.records) || 0), 0);
  if (!confirmDestructive(`删掉这 ${superseded.length} 片旧账（共 ${records} 条被取代的记录）？\n\n${list}\n\n`
    + '这几片里每条记录在更新的分片里都有同一个 id：删掉不改变任何结论（份数、该搬该退役的判断都不动），'
    + '只是把「账上多少条」和目录里的陈年文件清干净。\n\n'
    + '就是普通删除文件：数据同步组自己会写墓碑并同步出去，不进回收站、没法从这里撤回。')) return;
  button.dataset.running = '1';
  button.disabled = true;
  const done = [];
  const failed = [];
  for (const row of superseded) {
    try {
      await deleteCopyShard(connected, row.path);
      done.push(row);
    } catch (error) {
      failed.push(`${row.name}：${error?.message || error}`);
    }
  }
  const message = failed.length
    ? `删了 ${done.length} 片旧账，${failed.length} 片没删成：${failed.join('；')}`
    : `已删 ${done.length} 片旧账（${records} 条被取代的记录），账上不会再重复计数`;
  const view = await refreshInPlace({ rereadFacts: true, message, bad: failed.length > 0 });
  if (!view) {
    cache = null;
    await renderTierDashboard({ kind: 'tier', path: '/refresh' });
  }
}

/** 计划表里单个目录「搬这个目录」：和盘级「搬这 N 个目录」同一套四步，只是只做一个目录。 */
async function runSingleMigrate(button) {
  if (button.dataset.running === '1') return;
  const data = button.dataset;
  const index = Number(data.moveIndex);
  const move = Number.isInteger(index) ? (cache?.rebalance?.moves || [])[index] : null;
  if (!move || move.dirRel !== data.dirRel) {
    if (typeof hooks.status === 'function') hooks.status('计划已经变了，刷新一下再搬', true);
    return;
  }
  if (move.dropOnly || !move.toDiskId) {
    if (typeof hooks.status === 'function') hooks.status('这个目录没有目标盘（这块盘没有层归属），只能撤', true);
    return;
  }
  const name = String(move.dirRel || '').split('/').pop() || move.dirRel;
  if (!confirmDestructive(`把目录 ${name} 从 ${move.fromLetter}: 搬到 ${move.toLetter}:？\n\n${describeMove(move)}\n\n先复制并校验、写好新记录，再删旧盘上的文件（进回收站，可还原）。`)) return;
  button.dataset.running = '1';
  button.disabled = true;
  const label = button.textContent;
  let result;
  try {
    result = await runMigrateDir(move, { api: hooks.api, status: hooks.status });
  } finally {
    button.dataset.running = '';
    button.disabled = false;
    button.textContent = label;
  }
  const view = await refreshInPlace({ rereadFacts: true, records: result.records, message: result.message, bad: result.ok === false });
  if (!view) {
    cache = null;
    await renderTierDashboard({ kind: 'tier', path: '/refresh' });
  }
  if (!result.ok && typeof hooks.status === 'function') hooks.status(result.message, true);
}

/** 冗余副本块里单份「撤 I: 这份」：文件进回收站，账上那条标 deleted。 */
async function runSingleRetireSource(button) {
  if (button.dataset.running === '1') return;
  const data = button.dataset;
  const item = {
    fileKey: data.fileKey || '',
    path: data.path || '',
    letter: String(data.letter || '').replace(/:$/, '').toUpperCase(),
    size: Number(data.size) || 0,
    hash: data.hash || '',
    name: data.name || '',
  };
  if (!item.path || !item.letter) {
    if (typeof hooks.status === 'function') hooks.status('这条退役计划缺源文件路径，刷新一下再看', true);
    return;
  }
  const name = item.name || item.path.split(/[\\/]/).pop() || item.path;
  if (!confirmDestructive(`退役 ${item.letter}: 上的原版 ${name}？\n\n源文件进回收站（可还原）；归档层的副本一份不动，份数不变。删完之后这个文件不再出现在扫描里。`)) return;
  button.dataset.running = '1';
  button.disabled = true;
  const label = button.textContent;
  let result;
  try {
    result = await runRetireSource({ item }, { api: hooks.api, status: hooks.status });
  } finally {
    button.dataset.running = '';
    button.disabled = false;
    button.textContent = label;
  }
  await refreshInPlace({ rereadFacts: true, message: result?.message || '', bad: result?.ok === false });
}

async function runSingleRetireDir(button) {
  if (button.dataset.running === '1') return;
  const data = button.dataset;
  const dir = String(data.dir || '');
  const key = String(data.dirKey || '').toLowerCase();
  const letter = String(data.letter || '').replace(/:$/, '').toUpperCase();
  const all = Array.isArray(cache?.redundancy?.retire) ? cache.redundancy.retire : [];
  // 子树口径：这一行目录自己的文件 + 所有子目录的文件（判定层已经算过「全部可退」）。
  const rows = key
    ? all.filter((row) => {
      const k = String(row.absDir || '').toLowerCase();
      return k === key || k.startsWith(`${key}\\`);
    })
    : [];
  if (!dir || !rows.length) {
    if (typeof hooks.status === 'function') hooks.status('这棵目录的退役清单已经过期，刷新一下再看', true);
    return;
  }
  const files = Number(data.files) || rows.length;
  if (!confirmDestructive(`退役 ${letter}: 上的整棵 ${dir}？\n\n这棵树里 ${files} 个文件送进回收站（可还原）；其中整棵都是要退的子目录，直接以目录为单位送进回收站，剩下的逐个送。归档层的副本一份不动。`)) return;
  button.dataset.running = '1';
  button.disabled = true;
  const label = button.textContent;
  let result;
  try {
    result = await runRetireDir({ dir, rows }, { api: hooks.api, status: hooks.status });
  } finally {
    button.dataset.running = '';
    button.disabled = false;
    button.textContent = label;
  }
  await refreshInPlace({ rereadFacts: true, message: result?.message || '', bad: result?.ok === false });
}

/**
 * 按目录批量退役：只退这棵子树里「现在真能退」的原版，灰行一律跳过。
 *
 * 为什么按目录分批、不给一键全量：候选常在七八千个量级（一次几 GiB），
 * 一次全送进回收站既没法核对，出问题也不好撤；入口只到「一棵子树」这个粒度，
 * 由人自己决定先退哪一块。
 *
 * 删法交给 `runRetireScope`，和「退役整棵」同一条路：先现读子树，整棵都在清单里的
 * 目录一次送进回收站，剩下的按 10 个一片送——不是一个文件一次请求。
 * 某一组失败只记下来、不打断后面的。
 *
 * 判定按目录边界走 `dirInSubtree`，`C:\apps` 不会把 `C:\apps2` 算进来。
 * 子树里还有退不了的留着，所以这条路**不摘目录**——摘了会留下父目录没了的碎片。
 *
 * 只提示一次确认；进度折成一行状态，不刷 N 条。
 */
async function runScopedRetire(button) {
  if (button.dataset.running === '1') return;
  const all = Array.isArray(cache?.redundancy?.retire) ? cache.redundancy.retire : [];
  const scopeDir = String(button.dataset.scopeDir || '').trim();
  const scopeLabel = String(button.dataset.dir || '').trim() || scopeDir;
  const scopeTotal = Number(button.dataset.total) || 0;
  if (!scopeDir) {
    if (typeof hooks.status === 'function') hooks.status('这个按钮没带上目录范围，刷新后再点', true);
    return;
  }
  // 口径与 retireHtml 里的 ready / tier-actions 的 canRetireRow 一致：只退带按钮的那些。
  const ready = pickRetirable(all, scopeDir);
  if (!ready.length) {
    if (typeof hooks.status === 'function') {
      hooks.status('这棵目录里现在没有可退役的原版（刷新一下再看）', true);
    }
    return;
  }
  const bytes = ready.reduce((sum, row) => sum + (Number(row.size) || 0), 0);
  const letters = [...new Set(ready.map((row) => String(row.letter).replace(/:$/, '').toUpperCase()))].sort().join(' / ');
  const skipped = Math.max(0, (scopeTotal || ready.length) - ready.length);
  const head = `退役 ${scopeLabel} 这层可退的原版：${ready.length} 个文件 · ${formatBytes(bytes)}，在 ${letters}:。`;
  const tail = `\n\n送进回收站（可还原）：这棵树下整棵都是要退的子目录，直接以目录为单位整棵送；剩下的按 10 个一片送。归档层的副本一份不动、份数不变；这棵树下另有 ${skipped} 个现在退不了，不会被碰，所以腾空的目录也不摘；某一组失败只记下来，不打断后面的，最后汇总报给你。`;
  if (!confirmDestructive(head + tail)) return;

  button.dataset.running = '1';
  button.disabled = true;
  const label = button.textContent;
  let result;
  try {
    result = await runRetireScope({ root: scopeDir, rows: ready }, { api: hooks.api, status: hooks.status });
  } finally {
    button.dataset.running = '';
    button.disabled = false;
    button.textContent = label;
  }

  const message = result?.message || `已退役 ${scopeLabel} 里能退的原版`;
  await refreshInPlace({ rereadFacts: true, message, bad: result?.ok === false });
}

async function runSingleDropCopy(button) {
  if (button.dataset.running === '1') return;
  const data = button.dataset;
  const record = {
    fileKey: data.fileKey || '',
    targetId: data.targetId || '',
    remotePath: data.remotePath || '',
    size: Number(data.size) || 0,
    contentHash: data.contentHash || '',
    remoteName: String(data.remotePath || '').split('/').pop() || '',
  };
  const letter = String(data.letter || '').replace(/:$/, '').toUpperCase();
  if (!record.fileKey || !record.targetId || !record.remotePath || !letter) {
    if (typeof hooks.status === 'function') hooks.status('这条撤除计划缺字段，刷新一下再看', true);
    return;
  }
  const name = record.remoteName || record.fileKey;
  if (!confirmDestructive(`撤掉 ${letter}: 上的 ${name}？\n\n文件进回收站（可还原），账上这条标 deleted；份数正好落到规则要求。`)) return;
  button.dataset.running = '1';
  button.disabled = true;
  const label = button.textContent;
  let result;
  try {
    result = await runDropCopy({ record, letter }, { api: hooks.api, status: hooks.status });
  } finally {
    button.dataset.running = '';
    button.disabled = false;
    button.textContent = label;
  }
  const records = Array.isArray(result?.records) ? result.records : [];
  const view = await refreshInPlace({ rereadFacts: true, records, message: result?.message || '', bad: result?.ok === false });
  if (!view) {
    cache = null;
    await renderTierDashboard({ kind: 'tier', path: '/refresh' });
  }
  if (result && !result.ok && typeof hooks.status === 'function') hooks.status(result.message, true);
}

/** 计划表里单个目录「撤这个目录」。 */
async function runSingleDrop(button) {
  if (button.dataset.running === '1') return;
  const data = button.dataset;
  const index = Number(data.moveIndex);
  const move = Number.isInteger(index) ? (cache?.rebalance?.moves || [])[index] : null;
  if (!move || move.dirRel !== data.dirRel) {
    if (typeof hooks.status === 'function') hooks.status('计划已经变了，刷新一下再撤', true);
    return;
  }
  const name = String(move.dirRel || '').split('/').pop() || move.dirRel;
  if (!confirmDestructive(`撤掉目录 ${name}？\n\n${describeMove(move, { asDrop: true })}\n\n整个目录的文件进回收站（可还原），副本记录会标成 deleted。`)) return;
  button.dataset.running = '1';
  button.disabled = true;
  const label = button.textContent;
  let result;
  try {
    result = await runDropDir(move, { api: hooks.api, status: hooks.status });
  } finally {
    button.dataset.running = '';
    button.disabled = false;
    button.textContent = label;
  }
  const view = await refreshInPlace({ rereadFacts: true, records: result.records, message: result.message, bad: result.ok === false });
  if (!view) {
    cache = null;
    await renderTierDashboard({ kind: 'tier', path: '/refresh' });
  }
  if (!result.ok && typeof hooks.status === 'function') hooks.status(result.message, true);
}

// ---------------------------------------------------------------------------
// 保存配置：写进数据组 + 推送远端，并把结果记在 lastConfigSync 里
//
// 配置页与看板共用这几个函数：写完之后刷哪一页由 pageMode 决定，
// 但「写没写成、推没推上去」两件事在两页上都要如实说。
// ---------------------------------------------------------------------------

async function saveConfig(config) {
  const result = await writeTierConfigSynced(config);
  lastConfigSync = {
    at: Date.now(),
    path: result.path,
    synced: result.synced === true,
    reason: result.reason || '',
  };
  return lastConfigSync;
}

function syncSuffix(sync) {
  return sync?.synced
    ? '已推送到数据同步组'
    : `只写进本机副本，还没推送（${sync?.reason || '原因未知'}）`;
}

/** 生成草稿配置：模板（服务端只读提供）+ 按本机盘类型推荐的层位 → 写进数据组。 */
async function generateConfig(button) {
  if (button.dataset.running === '1') return;
  const label = button.textContent;
  button.dataset.running = '1';
  button.disabled = true;
  button.textContent = '生成中…';
  try {
    if (typeof hooks.status === 'function') hooks.status('正在取配置模板…');
    const template = await hooks.api('/api/tier/config-template');
    const { config, notes } = buildDraftConfig({ template, hostInfo: lastHostInfo });
    const sync = await saveConfig(config);
    if (typeof hooks.status === 'function') {
      hooks.status(`已写入 ${sync.path}（${syncSuffix(sync)}）：${notes.join('；')}`);
    }
    // 写完立刻重算：能算出动作就直接列出来，算不出来（层位留空）也会说明原因。
    lastRawConfig = config;
    if (pageMode === 'config') {
      updateConfigView(config, { message: `已生成草稿配置，${syncSuffix(sync)}` });
      return;
    }
    const view = await refreshInPlace({ config });
    if (!view) {
      cache = null;
      await renderTierDashboard({ rawConfig: config });
    }
  } finally {
    button.dataset.running = '';
    button.disabled = false;
    button.textContent = label;
  }
}

/** 点一下层位按钮：改 tiers[].disks → 立刻写回数据组并推送 → 重算。 */
async function toggleDisk(chip) {
  if (chip.dataset.running === '1') return;
  const tier = chip.dataset.tier;
  const storageRef = chip.dataset.storage || chip.dataset.volume;
  const wantOn = chip.dataset.on !== '1';
  if (!lastRawConfig) {
    if (typeof hooks.status === 'function') hooks.status('还没有配置，先点「生成草稿配置」', true);
    return;
  }
  chip.dataset.running = '1';
  chip.disabled = true;
  try {
    const { config, changed } = toggleTierDisk(lastRawConfig, tier, storageRef, wantOn);
    if (!changed) {
      if (typeof hooks.status === 'function') hooks.status('这一层已经就是这个状态了');
      return;
    }
    const sync = await saveConfig(config);
    const message = `${tier} ${wantOn ? '挂上' : '摘掉'} ${storageRef}，${syncSuffix(sync)}`;
    if (typeof hooks.status === 'function') hooks.status(message);
    lastRawConfig = config;
    if (pageMode === 'config') {
      updateConfigView(config, { message });
      return;
    }
    // 层位只改配置，事实没变：就地重算，不重扫 ufs，也不重建整个页面。
    const view = await refreshInPlace({ config, message });
    if (!view) {
      cache = null;
      await renderTierDashboard({ rawConfig: config });
    }
  } finally {
    chip.dataset.running = '';
    chip.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// 规则矩阵与标签取值：改一格 = 写一次配置 + 按新规则重算
//
// 重绘本身就是试算：新规则算出的队列条数与待写字节数直接写在状态栏里，
// 用的是同一份真实数据（ufs + 标签 + 副本 + hostinfo），不另造一套估算逻辑。
// ---------------------------------------------------------------------------

let rulesSaveChain = Promise.resolve();

function matrixSnapshot() {
  return matrixModel({ rawConfig: lastRawConfig });
}

function cellOfControl(el) {
  const cell = el?.closest?.('.tier-rule-cell');
  if (!cell) return null;
  return { ret: cell.dataset.ret || '', use: cell.dataset.use || '', node: cell };
}

function copiesOfCell(ret, use) {
  const cell = matrixSnapshot().cells.find((item) => item.ret === ret && item.use === use);
  return cell ? cell.copies.map((copy) => ({ ...copy })) : [];
}

function queueStats(view) {
  const rows = Array.isArray(view?.queue) ? view.queue : [];
  return { rows: rows.length, bytes: rows.reduce((sum, row) => sum + (Number(row.size) || 0), 0) };
}

/** 连点几下不能各自基于旧配置写盘，否则后一次覆盖前一次；一律串行。 */
function queueRulesSave(task) {
  rulesSaveChain = rulesSaveChain.then(task, task);
  return rulesSaveChain;
}

async function persistRules(config, message) {
  if (!config) return;
  const before = pageMode === 'config' ? null : queueStats(cache);
  const sync = await saveConfig(config);
  lastRawConfig = config;
  const tail = `${message}，${syncSuffix(sync)}`;
  if (pageMode === 'config') {
    // 配置页上没有队列可算，也不重扫盘：只换配置相关的五块，再把「推没推上去」写进状态栏。
    updateConfigView(config, { message: tail });
    return;
  }
  // 只换了配置：复用上次读到的事实重算，整页不动，改完只看见这一块和状态栏变了。
  let view = await refreshInPlace({ config });
  if (!view) {
    cache = null;
    await renderTierDashboard({ rawConfig: config });
    view = cache;
  }
  const after = queueStats(view);
  if (typeof hooks.status === 'function') {
    hooks.status(`${tail}：队列 ${before.rows} → ${after.rows} 条，待写 ${formatBytes(before.bytes)} → ${formatBytes(after.bytes)}`);
  }
  flash(`已保存 · ${tail} · 队列 ${before.rows} → ${after.rows} 条，待写 ${formatBytes(before.bytes)} → ${formatBytes(after.bytes)}`);
}

function describeCell(ret, use, copies) {
  const text = copies.map((copy) => `${copy.tier}×${copy.count}${copy.offsite ? '（异地）' : ''}`).join(' + ');
  return `${ret}.${use} → ${text || '不要求副本'}`;
}

function runRuleTier(select) {
  return queueRulesSave(async () => {
    const target = cellOfControl(select);
    if (!target || !lastRawConfig) return;
    const index = Number(select.dataset.idx);
    const copies = copiesOfCell(target.ret, target.use);
    if (!copies[index]) return;
    if (!select.value) copies.splice(index, 1);
    else copies[index] = { ...copies[index], tier: select.value };
    await persistRules(
      setTierCellCopies(lastRawConfig, { ret: target.ret, use: target.use, copies }),
      describeCell(target.ret, target.use, copies),
    );
  });
}

function runRuleCount(input) {
  return queueRulesSave(async () => {
    const target = cellOfControl(input);
    if (!target || !lastRawConfig) return;
    const index = Number(input.dataset.idx);
    const copies = copiesOfCell(target.ret, target.use);
    if (!copies[index]) return;
    const count = Math.min(9, Math.max(1, Math.round(Number(input.value) || 1)));
    copies[index] = { ...copies[index], count };
    await persistRules(
      setTierCellCopies(lastRawConfig, { ret: target.ret, use: target.use, copies }),
      describeCell(target.ret, target.use, copies),
    );
  });
}

function runRuleOffsite(input) {
  return queueRulesSave(async () => {
    const target = cellOfControl(input);
    if (!target || !lastRawConfig) return;
    const index = Number(input.dataset.idx);
    const copies = copiesOfCell(target.ret, target.use);
    if (!copies[index]) return;
    copies[index] = { ...copies[index], offsite: input.checked };
    await persistRules(
      setTierCellCopies(lastRawConfig, { ret: target.ret, use: target.use, copies }),
      describeCell(target.ret, target.use, copies),
    );
  });
}

function runRuleAdd(button) {
  return queueRulesSave(async () => {
    const target = cellOfControl(button);
    if (!target || !lastRawConfig) return;
    const model = matrixSnapshot();
    const firstTier = model.tiers[0] || '';
    if (!firstTier) {
      if (typeof hooks.status === 'function') hooks.status('配置里还没有任何层，先在上面挂一层', true);
      return;
    }
    const copies = copiesOfCell(target.ret, target.use);
    copies.push({ tier: firstTier, count: 1, offsite: false });
    await persistRules(
      setTierCellCopies(lastRawConfig, { ret: target.ret, use: target.use, copies }),
      `${describeCell(target.ret, target.use, copies)}（层可选，先按 ${firstTier} 记）`,
    );
  });
}

function runRuleDelete(button) {
  return queueRulesSave(async () => {
    const target = cellOfControl(button);
    if (!target || !lastRawConfig) return;
    const index = Number(button.dataset.idx);
    const copies = copiesOfCell(target.ret, target.use);
    if (!copies[index]) return;
    copies.splice(index, 1);
    await persistRules(
      setTierCellCopies(lastRawConfig, { ret: target.ret, use: target.use, copies }),
      describeCell(target.ret, target.use, copies),
    );
  });
}

function runRuleKeep(input) {
  return queueRulesSave(async () => {
    const target = cellOfControl(input);
    if (!target || !lastRawConfig) return;
    const keep = input.checked ? 'index-only' : '';
    await persistRules(
      setTierCellKeep(lastRawConfig, { ret: target.ret, use: target.use, keep }),
      `${target.ret}.${target.use} → ${keep ? '仅索引，不留实体' : '恢复按副本要求'}`,
    );
  });
}

function runLabelAdd(button) {
  return queueRulesSave(async () => {
    if (!lastRawConfig) return;
    const dim = button.dataset.dim;
    const row = button.closest('.tier-label-row');
    const input = row?.querySelector('.tier-label-input');
    const value = String(input?.value || '').trim();
    if (!value) {
      if (typeof hooks.status === 'function') hooks.status('先填一个取值', true);
      return;
    }
    const result = addTierLabelValue(lastRawConfig, { dim, value });
    if (result.error) {
      if (typeof hooks.status === 'function') hooks.status(result.error, true);
      return;
    }
    const filled = result.filled.length ? `，补齐了 ${result.filled.length} 格` : '，矩阵本来就有这些格';
    await persistRules(result.config, `新增 ${dim}:${value}${filled}`);
  });
}

function runLabelDelete(button) {
  return queueRulesSave(async () => {
    if (!lastRawConfig) return;
    const dim = button.dataset.dim;
    const value = button.dataset.value;
    const model = matrixSnapshot();
    if (dim === 'ret') {
      const customized = model.cells.filter((cell) => cell.ret === value && !cell.missing && !cell.sameAsNormal
        && !(cell.copies.length === 0 && !cell.keep));
      if (customized.length && typeof window !== 'undefined' && typeof window.confirm === 'function'
        && !window.confirm(`删掉 ret:${value} 会连带删掉 ${customized.length} 格手调过的规则，继续？`)) {
        return;
      }
    }
    const result = removeTierLabelValue(lastRawConfig, { dim, value });
    if (result.error) {
      if (typeof hooks.status === 'function') hooks.status(result.error, true);
      return;
    }
    const removed = result.removedCells.length ? `，删掉 ${result.removedCells.length} 格规则` : '';
    await persistRules(result.config, `删除 ${dim}:${value}${removed}`);
  });
}

function runUnknownCell(control, to, audit) {
  return queueRulesSave(async () => {
    if (!lastRawConfig) return;
    const current = matrixSnapshot().unknownCell;
    const nextTo = to == null ? current.to : String(to || 'normal');
    const nextAudit = audit == null ? current.audit : audit === true;
    await persistRules(
      setTierUnknownCell(lastRawConfig, { to: nextTo, audit: nextAudit }),
      `未知格兜底 → ${nextTo}${nextAudit ? '（有审计）' : '（无审计）'}`,
    );
  });
}

/** 新别名：先落一个名字（映射留空 = 还没生效），随后在同一行四个下拉里选映射。 */
function runAliasAdd(button) {
  return queueRulesSave(async () => {
    if (!lastRawConfig) return;
    const row = button.closest('.tier-label-row');
    const input = row?.querySelector('[data-alias-input]');
    const alias = String(input?.value || '').trim();
    if (!alias) {
      if (typeof hooks.status === 'function') hooks.status('先填一个别名，例如 ARCHIVE', true);
      return;
    }
    const exists = (matrixSnapshot().aliases || []).some((item) => item.alias.toLowerCase() === alias.toLowerCase());
    if (exists) {
      if (typeof hooks.status === 'function') hooks.status(`别名 ${alias} 已经有了，直接在那一行选映射`, true);
      return;
    }
    const result = setTierAlias(lastRawConfig, { alias, dims: { ret: 'normal', use: String(aliasTemplateUse()) } });
    if (result.error) {
      if (typeof hooks.status === 'function') hooks.status(result.error, true);
      return;
    }
    await persistRules(result.config, `新增别名 ${alias}（映射待定）`);
  });
}

/** 加别名时先给的默认映射：use 取配置里的 default，剩下三维留空，等用户自己选。 */
function aliasTemplateUse() {
  const defaults = matrixSnapshot().defaults || {};
  return String(defaults.use || 'migration');
}

/** 改某一行的某个维度：四个下拉一起读回来，避免只写一维把其他维覆盖掉。 */
function runAliasDim(select) {
  return queueRulesSave(async () => {
    if (!lastRawConfig) return;
    const alias = select.dataset.alias;
    const row = select.closest('.tier-alias-row');
    if (!alias || !row) return;
    const dims = {};
    for (const control of row.querySelectorAll('[data-action="tier-alias-dim"]')) {
      dims[control.dataset.dim] = control.value;
    }
    const result = setTierAlias(lastRawConfig, { alias, dims });
    if (result.error) {
      if (typeof hooks.status === 'function') hooks.status(result.error, true);
      return;
    }
    const mapped = Object.entries(dims).filter(([, value]) => value)
      .map(([dim, value]) => `${dim}:${value}`).join(' ');
    await persistRules(result.config, `别名 ${alias} → ${mapped || '未映射'}`);
  });
}

function runAliasDelete(button) {
  return queueRulesSave(async () => {
    if (!lastRawConfig) return;
    const alias = button.dataset.alias;
    const result = removeTierAlias(lastRawConfig, { alias });
    if (result.error) {
      if (typeof hooks.status === 'function') hooks.status(result.error, true);
      return;
    }
    await persistRules(result.config, `删除别名 ${result.removed}`);
  });
}

function findQueueRow(fileKey, diskId, tier) {
  const queue = cache?.queue || [];
  return queue.find((row) => row.fileKey === fileKey && row.diskId === diskId && row.to === tier) || null;
}

/**
 * 拉一份现状快照：配置 + 文件事实 + 标签 + 副本 + 主机遥测。
 * `configOverride` 用于「刚写完配置、马上要重绘」的场景：数据组 fs 对同一路径的
 * 读可能落后于写（本地副本缓存），读回来是旧的就会看着像没生效、非刷新页面不可。
 * 这时手上那份刚写进去的配置才是唯一可靠的事实，直接用，不再读回。
 */
/**
 * 读每块「层盘」上的落点目录结构（`<盘符>:\ufs`）。
 *
 * 纯只读：先放行根目录，再每块盘一次 `/api/tier/layout`，服务端一次走完整棵树。
 * 根不存在（这块盘还没被写过）是正常状态，服务端返回 `exists:false`——
 * 不能把它算成错误，否则新加的盘会让整块视图看起来「降级」。
 */
async function loadTierLayouts({ rawConfig, hostInfo } = {}) {
  const degraded = [];
  const byLetter = {};
  if (typeof hooks.api !== 'function' || !rawConfig || !hostInfo) return { byLetter, degraded };
  const letterByVolume = new Map();
  for (const [letter, volumeId] of Object.entries(hostInfo?.volumes || {})) {
    if (volumeId) letterByVolume.set(String(volumeId).replace(/^vol:/i, '').toUpperCase(), String(letter).toUpperCase());
  }
  const roots = new Map();
  for (const tier of Array.isArray(rawConfig?.tiers) ? rawConfig.tiers : []) {
    for (const diskId of Array.isArray(tier?.disks) ? tier.disks : []) {
      const bare = String(diskId).replace(/^vol:/i, '').toUpperCase();
      const letter = letterByVolume.get(bare);
      if (letter) roots.set(letter, `${letter}:\\${TIER_ROOT_DIRNAME}`);
    }
  }
  if (!roots.size) return { byLetter, degraded };
  try {
    await hooks.api('/api/fs/allow', { method: 'POST', body: JSON.stringify({ paths: [...new Set(roots.values())] }) });
  } catch (error) {
    degraded.push(`放行落点根目录失败：${error?.message || error}`);
  }
  const results = await Promise.allSettled([...roots].map(async ([letter, root]) => {
    byLetter[letter] = await hooks.api(`/api/tier/layout?path=${encodeURIComponent(root)}`);
  }));
  for (const result of results) {
    if (result.status === 'rejected') degraded.push(`读落点结构失败：${result.reason?.message || result.reason}`);
  }
  return { byLetter, degraded };
}

/**
 * 读分层配置：数据组里的 tier-config.json（没有就试旧路径）。
 * 读不到不算错——「落点结构」那一页不依赖配置，缺了只是少一层「这盘属于哪一层」的标注。
 */
async function readRawConfigBestEffort(degraded = []) {
  const connected = getConnectedFs();
  if (!connected?.fp) return null;
  for (const candidate of CONFIG_FALLBACKS) {
    try {
      return JSON.parse(await connected.fp.readFile(candidate, 'utf8'));
    } catch (error) {
      if (error?.code && error.code !== 'ENOENT') degraded.push(`读配置失败：${candidate}（${error.code}）`);
    }
  }
  return null;
}

/**
 * 核对每条 active 副本还在不在盘上：按父目录分组，一个目录只 list 一次。
 *
 * 只读，不 hash（size 对得上就够了；hash 是写入时校验的事）。
 * 盘没挂载、目录读不到、条目对不上大小，一律 `unknown`——绝不把「读不到」当成「文件没了」，
 * 那会让冗余判断去删一份其实还在的副本。
 */
async function probeCopyExistence(records, hostInfo, { maxDirs = 300, degraded = null } = {}) {
  const existence = new Map();
  const letterByVolume = new Map();
  for (const [letter, volumeId] of Object.entries(hostInfo?.volumes || {})) {
    if (volumeId) letterByVolume.set(String(volumeId).replace(/^vol:/i, '').toLowerCase(), letter);
  }
  // 盘不在就别去 list：读不到容量的卷（没插上 / 没就绪 / 盘符是残留）上面那些副本
  // 一律「不知道」，一次 `/api/list` 都不发——那几百次必然失败的请求只会拖慢首屏，
  // 换不来任何信息。没有容量数据可参照时退回老做法（照常核），不误伤。
  const usage = hostInfo?.volumeUsage && typeof hostInfo.volumeUsage === 'object' ? hostInfo.volumeUsage : null;
  const usageKnown = Boolean(usage && Object.keys(usage).length > 0);
  const skipped = new Set();
  const groups = new Map();
  const roots = new Set();
  for (const record of records) {
    if (!record || record.status !== 'active' || !record.remotePath) continue;
    const bare = String(record.targetId || '').replace(/^vol:/i, '').toLowerCase();
    const letter = letterByVolume.get(bare);
    if (!letter) {
      // 网盘没有盘符，也 list 不到（蓝奏连直链都易变），永远核不出 `present`。
      // 但它的副本是发布链路逐字节比对过 hash 才写账的，账记着 `active` 就是「发布时确认过」。
      // 所以这里给一个比 `unknown` 强、比 `present` 弱的 `ledger`：算份数时算一份，
      // 但**不进可撤集合**——撤了之后没法复核，那是不可逆的盲删。
      const kind = String(record.targetKind || '');
      const isNet = kind && !/^vol/i.test(kind);
      if (isNet) existence.set(record.id, Number(record.verifiedAt) > 0 ? 'ledger' : 'unknown');
      else existence.set(record.id, 'unknown');
      continue;
    }
    if (usageKnown && !usage[letter]) {
      skipped.add(letter);
      existence.set(record.id, 'unknown');
      continue;
    }
    const abs = `${letter}:\\${TIER_ROOT_DIRNAME}\\${String(record.remotePath).replace(/\//g, '\\')}`;
    const cut = abs.lastIndexOf('\\');
    const dir = cut > 3 ? abs.slice(0, cut) : abs;
    const key = `${letter}|${dir}`.toLowerCase();
    if (!groups.has(key)) groups.set(key, { dir, items: [] });
    groups.get(key).items.push({ id: record.id, name: abs.slice(cut + 1), size: record.size });
    roots.add(`${letter}:\\${TIER_ROOT_DIRNAME}`);
  }
  if (skipped.size && Array.isArray(degraded)) {
    degraded.push(`这些盘这次没读到容量（多半没插上 / 没就绪）：${[...skipped].sort().map((letter) => `${letter}:`).join('、')}——它们上面的副本没有核，一律按「不知道」处理`);
  }
  if (!groups.size) return existence;
  try {
    await hooks.api('/api/fs/allow', { method: 'POST', body: JSON.stringify({ paths: [...roots] }) });
  } catch {
    // 放行失败下面会逐目录报错，全部落 unknown，不动任何判断。
  }
  const dirs = [...groups.values()].slice(0, maxDirs);
  const listing = new Map();
  // 同源核对一样：有限并发 + 单次超时。17,226 条副本记录摊出来的目录一次全打出去，
  // 只要有一条不返回，这一段就永远不结束——退役按钮也跟着永远不出现。
  await runWithLimit(dirs, async (group) => {
    try {
      const res = await hooks.api(`/api/list?path=${encodeURIComponent(group.dir)}`, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      listing.set(group.dir.toLowerCase(), Array.isArray(res?.items) ? res.items : null);
    } catch {
      listing.set(group.dir.toLowerCase(), null);
    }
  }, PROBE_CONCURRENCY);
  for (const group of dirs) {
    const items = listing.get(group.dir.toLowerCase());
    for (const item of group.items) {
      if (!items) {
        existence.set(item.id, 'unknown');
        continue;
      }
      const hit = items.find((entry) => !entry?.dir && String(entry?.name || '').toLowerCase() === String(item.name).toLowerCase());
      if (!hit) {
        existence.set(item.id, 'ghost');
        continue;
      }
      const sizeOk = item.size == null || hit.size == null || Number(hit.size) === Number(item.size);
      existence.set(item.id, sizeOk ? 'present' : 'unknown');
    }
  }
  return existence;
}

/**
 * 原版存在性。和副本那套同一个纪律：读不到一律 `unknown`，绝不把「看不到」当成「没了」。
 * 源路径由 bundle 的 `source.rel + node.rel` 拼出来，和待写执行器用的是同一个函数。
 */
/**
 * 核对「原版该退役」候选的源文件还在不在。
 *
 * 只探候选（错层原版那几条），不扫全部文件——几百个目录挨个 list 既慢又把服务压住，
 * 而且真需要判断的只有「要求层已达标、原版落在规则不要的层」这一小撮。
 * 按父目录分组、一个目录只 list 一次；读不到一律 unknown，绝不当成「文件没了」。
 */
async function probeSourceExistence(rows, { maxDirs = Infinity, phase = '' } = {}) {
  const existence = new Map();
  const { dirs, unprobeable } = groupSourceProbes(rows, { maxDirs });
  // 切不出父目录的（`C:\`、空路径）核不了，按「不知道」；不能当成「没了」。
  for (const key of unprobeable) existence.set(key, 'unknown');
  if (!dirs.length) return existence;
  try {
    await hooks.api('/api/fs/allow', { method: 'POST', body: JSON.stringify({ paths: dirs.map((group) => group.dir) }) });
  } catch {
    // 放行失败下面会逐目录报错，全部落 unknown，不动任何判断。
  }
  const listing = new Map();
  // 有限并发 + 单次超时：任何一个目录挂住，也只是这一条变 unknown，
  // 不会让整段核对永不返回（那样退役按钮就永远是「还没核」）。
  await runWithLimit(dirs, async (group) => {
    try {
      const res = await hooks.api(`/api/list?path=${encodeURIComponent(group.dir)}`, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      listing.set(group.dir.toLowerCase(), Array.isArray(res?.items) ? res.items : null);
    } catch {
      listing.set(group.dir.toLowerCase(), null);
    }
  }, PROBE_CONCURRENCY);
  for (const group of dirs) {
    const items = listing.get(group.dir.toLowerCase());
    for (const item of group.items) {
      if (!items) {
        existence.set(item.id, 'unknown');
        continue;
      }
      const hit = items.find((entry) => !entry?.dir && String(entry?.name || '').toLowerCase() === String(item.name).toLowerCase());
      if (!hit) {
        existence.set(item.id, 'ghost');
        continue;
      }
      const sizeOk = item.size == null || hit.size == null || Number(hit.size) === Number(item.size);
      existence.set(item.id, sizeOk ? 'present' : 'unknown');
    }
  }
  // 这一轮到底探了多少、几种结论各多少：没有这行，出了「全都还没核」只能靠猜。
  const tally = { present: 0, ghost: 0, unknown: 0 };
  for (const value of existence.values()) tally[value] = (tally[value] || 0) + 1;
  note('zb:tier:source-probe', {
    phase,
    rows: Array.isArray(rows) ? rows.length : 0,
    dirs: dirs.length,
    unprobeable: unprobeable.length,
    failedDirs: dirs.filter((group) => listing.get(group.dir.toLowerCase()) === null).length,
    ...tally,
  });
  return existence;
}

/**
 * 等数据组真的能列目录，再开始算。
 *
 * 只等一次 4 秒是不够的：清过缓存、或另一台设备刚推上来时，组要几十秒才能列出
 * `tier/config/tier-config.json` 与 ufs 快照。等不够就把「还在连」画成「缺配置」——
 * 整份视图（含冗余/退役）都按空数据算出来，用户看到的就是「分层配置没了」，
 * 而且第一次评估之后不会再自己重算。这里按 4/4/8/12/16 秒多等几轮，
 * 一旦就绪立刻往下走；实在等不到才降级（届时的告警会说是「未就绪」而不是「没有配置」）。
 */
/**
 * ufs 扫描的并发窗口。
 *
 * 每个 bundle = 一次整份读 + 一次 tags 读；串行 116 份在冷路径上要一百多秒。
 * 取 4 而不是 6：tags 读自己还会走分片 store（内部也是 6 并发），两层相乘会同时
 * 打出 24 个请求，本地 IndexedDB 上反而更慢。
 */
const UFS_READ_LIMIT = 4;

/**
 * 计时探针：只打 `performance.mark`，不改任何行为。
 *
 * 用途：页面到底把时间花在哪一段（等数据组 / 扫 ufs / 读副本 / 取主机信息），
 * 只有分段 mark 能回答；在控制台或工具里读
 * `performance.getEntriesByName('zb:tier:…')` 即可。
 * 计时 API 不可用时静默跳过，不影响主流程。
 */
function mark(name) {
  try {
    performance.mark(name);
  } catch {
    /* 计时不可用（极老环境）时忽略 */
  }
}

/** 带明细的探针：detail 会挂在 `performance.getEntriesByName(name)[0].detail`。 */
function note(name, detail) {
  try {
    performance.mark(name, { detail });
  } catch {
    /* 同上 */
  }
}

async function waitDataGroupReady({ totalMs = 44000 } = {}) {
  const ready = () => Boolean(getConnectedFs()?.fp && getDataGroupFs());
  if (ready()) return true;
  const deadline = Date.now() + totalMs;
  for (const wait of [4000, 4000, 8000, 12000, 16000]) {
    await waitForDataGroupFs(wait);
    if (ready()) return true;
    if (Date.now() >= deadline) break;
  }
  return ready();
}

async function loadSnapshot({ configOverride = null, probes = true } = {}) {
  const degraded = [];
  mark('zb:tier:load-start');
  // 与「分层配置」「主机磁盘」两页对齐：刚打开时数据组可能还在连，不等够就会
  // 把「还没连上」画成「缺配置」，整份视图（含冗余/退役）都按空数据算出来。
  await waitDataGroupReady();
  mark('zb:tier:group-ready');
  const connected = getConnectedFs();
  const fs = getDataGroupFs();

  let rawConfig = configOverride;
  if (!connected?.fp) {
    degraded.push('数据同步组未就绪，读不到配置与副本事实');
  } else if (!rawConfig) {
    // 只读本机副本。同步交给 syncEngine 自己的 watch/poll：页面这边不主动 flush，
    // 因为 flush() = syncAll 要几十秒，而 syncAll 又会回写 struct/host-disks，
    // 触发下一次 zb:host-disks-change 重读——一读一同步互相喂，页面就永远在刷新。
    rawConfig = await readRawConfigBestEffort(degraded);
  }

  const files = [];
  const bundles = [];
  let yearCount = 0;
  let bundleCount = 0;
  // 分段计时：只统计，不改流程。用来回答「ufs 这段到底耗在哪一步」。
  const ufsCost = { listYears: 0, listBundles: 0, readHead: 0, readBundle: 0, readTags: 0 };
  const lap = (key, t0) => {
    ufsCost[key] += Date.now() - t0;
  };
  if (!fs) {
    degraded.push('数据同步组文件系统未就绪，读不到 ufs 快照');
  } else {
    try {
      let t = Date.now();
      const years = await listBundleYears(fs);
      lap('listYears', t);
      for (const row of years) {
        yearCount += 1;
        t = Date.now();
        // `full: true`：整份只读一遍就同时拿到 meta 与 nodes，不再「先读头、再整读」。
        const listed = await listBundles(fs, row.year, { full: true });
        lap('listBundles', t);
        // 一个 bundle 一次读 + 一次 tags 读，串行跑 116 份是两位数分钟级的来源。
        // 用固定窗口并发（与 copies 分片读同一个实现），结果按 bundle 顺序摊平，
        // 保证 files/bundles 的输出顺序与串行版一致。
        const perBundle = await runWithLimit(listed.bundles || [], async (bundle) => {
          let read = null;
          if (Array.isArray(bundle.nodes)) {
            read = { meta: bundle, nodes: bundle.nodes };
          } else {
            const started = Date.now();
            read = await readBundle(fs, bundle.bundlePath).catch(() => null);
            lap('readBundle', started);
          }
          if (!read?.meta) return null;
          const tagsStarted = Date.now();
          const tags = connected?.fp ? await readUfsTags(connected, read.meta.id).catch(() => new Map()) : new Map();
          lap('readTags', tagsStarted);
          const rows = [];
          let count = 0;
          for (const node of read.nodes || []) {
            if (node?.type !== 'file') continue;
            count += 1;
            const rel = String(node.rel || '');
            const fileKey = fileKeyFromSource(read.meta?.source || {}, rel);
            if (!fileKey) continue;
            const hash = String(node.hash || '');
            rows.push({
              fileKey,
              name: rel.split('/').pop() || rel,
              size: Number(node.size) || 0,
              mtime: Number(node.mtime) || 0,
              hash,
              incomplete: !hash,
              bundleId: read.meta.id,
              // 执行器要用：源卷 + 卷内根相对路径 + 年份，才能拼出源文件绝对路径。
              rel,
              year: String(row.year || ''),
              source: read.meta?.source || null,
              sourceVolumeId: read.meta?.source?.volumeId || '',
              tags: resolveNodeTags(rel, tags),
            });
          }
          return {
            rows,
            bundle: { id: read.meta.id, files: count, partial: read.meta?.summary?.partial === true },
          };
        }, UFS_READ_LIMIT);
        for (const entry of perBundle) {
          if (!entry) {
            bundleCount += 1;
            degraded.push('bundle 读不出来（已跳过）');
            continue;
          }
          bundleCount += 1;
          for (const row of entry.rows) files.push(row);
          bundles.push(entry.bundle);
        }
      }
    } catch (error) {
      degraded.push(`扫描 ufs 快照失败：${error?.message || error}`);
    }
  }

  note('zb:tier:ufs-detail', { years: yearCount, bundles: bundleCount, files: files.length, cost: ufsCost });
  mark('zb:tier:ufs-done');
  let copyIndex = null;
  let shards = null;
  // 完全没连上数据组时保持 null（视图会显示「副本事实缺失」），
  // 不要退化成「空账本」——那等于对外宣称「一个副本都没有」。
  if (connected?.fp) {
    try {
      const copies = await readCopiesAll({ connected, config: rawConfig });
      copyIndex = copies.index;
      const used = copies.sources.filter((source) => source.count > 0);
      if (used.length > 1) {
        const detail = used.map((source) => `${source.id || '当前组'} ${source.count} 条`).join('、');
        degraded.push(`副本记录来自 ${used.length} 个数据组，已合并：${detail}`);
      }
      for (const error of copies.errors) {
        degraded.push(`读副本记录失败（组 ${error.id || '当前组'}）：${error.message}`);
      }
    } catch (error) {
      degraded.push(`读副本记录失败：${error?.message || error}`);
    }
    mark('zb:tier:copies-records-done');
    // 分片清单：只用来指出「整片都被后来的一片取代」的旧账，不参与份数计算。
    try {
      shards = await readCopyShardInventory(connected);
    } catch (error) {
      degraded.push(`读账分片清单失败：${error?.message || error}（旧账清理这一块先不显示）`);
    }
    mark('zb:tier:copies-shards-done');
  }

  note('zb:tier:copies-detail', {
    records: copyIndex?.byId instanceof Map ? copyIndex.byId.size : null,
    sources: Array.isArray(copyIndex?.sources) ? copyIndex.sources.length : null,
  });
  mark('zb:tier:copies-done');
  let hostInfo = null;
  let netDrives = [];
  if (typeof hooks.api === 'function') {
    try {
      hostInfo = await hooks.api('/api/hostinfo');
    } catch (error) {
      degraded.push(`取 /api/hostinfo 失败：${error?.message || error}`);
    }
    try {
      const payload = await hooks.api('/api/drives');
      netDrives = Array.isArray(payload?.networkDrives) ? payload.networkDrives : [];
    } catch (error) {
      degraded.push(`取 /api/drives 失败：${error?.message || error}（网盘的容量与名称不参与这次评估）`);
    }
  }
  // 身份注册表：谁是谁、哪块盘属于哪台机。读合并后的全部分片，只读不写。
  // 先读它，下面 /api/hostinfo 不可用时才有「本机盘符」的第二来源。
  let identity = null;
  if (fs) {
    try {
      const store = createDeviceRegistryStore({ readFs: () => getDataGroupFs() });
      const loaded = await store.init();
      identity = loaded?.data || null;
      if (!(identity?.devices || []).length) {
        degraded.push('身份注册表还是空的：主机与盘的归属暂时只能靠本机遥测推断，跑一次主机磁盘面板即可自动登记');
      }
    } catch (error) {
      degraded.push(`读身份注册表失败：${error?.message || error}`);
    }
  }

  if (!hostInfo) {
    const cached = hostDisksCachedDoc();
    const doc = cached?.doc;
    const backupHost = String(doc?.localHost?.host || '');
    // 先用注册表算本机盘符：它按主机分片，不会被别的机器的写回覆盖；
    // 文档里的 localHost 是单例槽（谁最后写回就是谁），只能当最后兜底。
    const fromRegistry = backupHost ? localMountsFromRegistry(identity, backupHost) : null;
    const volumes = fromRegistry?.volumes || (doc?.localHost?.volumes ? { ...doc.localHost.volumes } : null);
    if (volumes) {
      const byId = new Map((doc?.volumes || []).map((volume) => [volume.volumeId, volume]));
      const volumeUsage = {};
      for (const [letter, volumeId] of Object.entries(volumes)) {
        const telemetry = byId.get(volumeId)?.telemetry || {};
        // Number(null) === 0：先挡掉 null/空串，避免「没有遥测」被显示成「用了 0%」。
        const use = telemetry.usagePercent == null || telemetry.usagePercent === '' ? NaN : Number(telemetry.usagePercent);
        if (!Number.isFinite(use)) continue;
        const freeGB = telemetry.freeSpaceGB == null || telemetry.freeSpaceGB === '' ? NaN : Number(telemetry.freeSpaceGB);
        volumeUsage[letter] = {
          usedPercent: use / 100,
          freeBytes: Number.isFinite(freeGB) ? freeGB * 1024 ** 3 : 0,
        };
      }
      hostInfo = {
        volumes,
        volumeUsage,
        source: fromRegistry ? `身份注册表（${backupHost}）` : '主机磁盘面板缓存',
      };
      degraded.push(`/api/hostinfo 不可用，水位与在线状态取自 ${when(cached.at)} 的${fromRegistry ? '身份注册表 + 面板缓存' : '面板缓存'}`);
    }
  }

  lastHostInfo = hostInfo;
  lastRawConfig = rawConfig;
  // 「核对状态」里那些卷号要能说清是哪块盘：没挂上来的盘 hostInfo 里没有盘符，
  // 但主机磁盘归并文档里还留着上一次遥测看到的盘符 / 主机 / SN。读不到就是 null，
  // 渲染层只出按钮、不补信息，绝不按卷号猜。
  let hintsOfVolumes = null;
  try {
    const hostDisks = await loadHostDisksDoc();
    hintsOfVolumes = volumeHintsFromHostDisksDoc(hostDisks?.doc) || null;
  } catch {
    hintsOfVolumes = null;
  }
  // 落点结构最后读：它依赖 hostInfo 的「卷 → 盘符」才知道每块层盘的根路径。
  const layouts = await loadTierLayouts({ rawConfig, hostInfo });
  degraded.push(...layouts.degraded);
  // 冗余副本要先知道「这一份到底还在不在盘上」，否则账上多一份就会去撤一份真的。
  let redundancyExistence = null;
  if (probes && copyIndex?.byId instanceof Map) {
    try {
      redundancyExistence = await probeCopyExistence([...copyIndex.byId.values()], hostInfo, { degraded });
    } catch (error) {
      degraded.push(`核对副本是否还在盘上失败：${error?.message || error}（冗余判断只算账面，不给撤）`);
    }
  }
  // 原版也要核：不核的话，源在不在全凭 bundle 一句话，删了源系统还当它在。
  // 只核候选——先按账面算一遍，拿到「错层原版」那几条的源绝对路径，再去盘上逐个核；
  // 全部 800+ 文件的父目录都 list 一遍又慢又会把服务压住，真需要判断的只有这一小撮。
  let sourceExistence = null;
  if (probes) {
    try {
      const preview = buildView({ rawConfig, files, bundles, copyIndex, shards, hostInfo, netDrives, identity, degraded, layoutByLetter: layouts.byLetter, redundancyExistence, sourceExistence: null });
      const candidates = preview.redundancy?.retire || [];
      if (candidates.length) sourceExistence = await probeSourceExistence(candidates, { phase: 'load' });
    } catch (error) {
      degraded.push(`核对原版是否还在源盘失败：${error?.message || error}（原版一律按未知处理，不给退役）`);
    }
  } else {
    // 首屏不等这两轮逐目录 list：800+ 文件的账要走几百次 `/api/list`，
    // 盘一多就是十几秒。页面先按「还没核过」画出来（口径就是「不给按钮」），
    // 探完再回头补一次——见 `startBackgroundProbes`。
    degraded.push(PROBE_PENDING_NOTE);
  }
  return { rawConfig, files, bundles, copyIndex, shards, hostInfo, netDrives, identity, degraded, layoutByLetter: layouts.byLetter, redundancyExistence, sourceExistence, volumeHints: hintsOfVolumes, probesDone: probes };
}

/**
 * 分层看板与「原版退役」页共用同一份事实：谁先打开谁读，另一页进来自动命中缓存。
 *
 * 退役页的数据跟看板完全一样（同一份快照、同一套探测），只是只画退役块；
 * 单独拆出来是为了不让七八千行退役明细挤在分层页首屏里排版。
 */
async function ensureTierView(options = {}) {
  if (!loading) {
    loading = loadSnapshot({ configOverride: options.rawConfig, probes: false })
      .then((snapshot) => {
        lastSnapshot = snapshot;
        return buildView(snapshot);
      })
      .then((view) => {
        cache = view;
        return view;
      })
      .finally(() => {
        loading = null;
      });
  }
  return loading;
}

export async function renderTierDashboard(options = {}) {
  pageMode = 'tier';
  mark('zb:tier:render-call');
  const stage = document.getElementById('stage');
  if (cache) {
    paintPage(cache);
    return;
  }
  if (stage) {
    stage.innerHTML = `<div class="stage-tools tier-tools"><span class="tier-tools-title">分层存储</span><span class="tier-tools-sub">正在读取同步组…</span></div>
      <div class="stage-scroll tier-scroll"><div class="tier-block"><p class="tier-note">正在读 ufs 快照、标签、副本记录与主机遥测。
      数据同步组还没连上时，这里最多等 44 秒（连接慢通常是这个原因）；连上后自动往下走。
      <b>副本 / 原版是否还在盘上</b>要逐个目录核，这几百次核对放到页面出来之后后台做——所以先看到的「不给按钮」是正常的，核完会自己补上。</p></div></div>`;
  }
  const view = await ensureTierView(options);
  mark('zb:tier:view-done');
  paintPage(view);
  // 首屏画完了，这时才允许旧命名 `.x.version` 侧车迁移开工：它要逐目录
  // stat 本地整棵树，而 StoreFS 的每次 stat 都是 readwrite 事务，放在首屏
  // 之前会跟取数挤同一条提交通道（实测多花 1.4 s）。
  startSidecarMigration();
  // 逐目录核对副本与原版在不在盘上，是最慢的一段（几百次 `/api/list`）：
  // 先让页面用「还没核过」的口径画出来，核对完再补一次，只换变了的块。
  void startBackgroundProbes();
  return view;
}

/**
 * 「原版退役」独立页。
 *
 * 事实与看板同源（ensureTierView 命中同一份 cache），只画退役块；后台核对
 * 完成后也只换这一块，不整页重画。侧栏沿用看板的分级摘要，用户能对照着看。
 */
export async function renderRetirePage(options = {}) {
  pageMode = 'retire';
  mark('zb:tier:render-call');
  const stage = document.getElementById('stage');
  if (cache) {
    paintPage(cache);
    void startBackgroundProbes();
    return cache;
  }
  if (stage) {
    stage.innerHTML = `<div class="stage-tools tier-tools"><span class="tier-tools-title">原版退役</span><span class="tier-tools-sub">正在读取同步组…</span></div>
      <div class="stage-scroll tier-scroll"><div class="tier-block"><p class="tier-note">退役页和分层看板读的是同一份快照，所以从看板过来通常立刻就有内容；
      第一次直接进这一页时，要先把 ufs 快照、标签、副本记录与主机遥测读一遍（数据组没连上最多等 44 秒）。
      读完之后<b>原版是否还在盘上</b>还要逐个目录核，核完自己补上按钮。</p></div></div>`;
  }
  const view = await ensureTierView(options);
  mark('zb:tier:view-done');
  paintPage(view);
  void startBackgroundProbes();
  return view;
}

/** 让 zen-fs-config-ui 把挂起的旧命名侧车迁移摊到空闲时间上跑。 */
function startSidecarMigration() {
  const api = globalThis.ZenFSConfigUI
    || (typeof window !== 'undefined' ? window.ZenFSConfigUI : null);
  try {
    const run = api?.startDeferredVersionMigration?.();
    if (!run) return;
    // 诊断用：迁移是后台活，跑没跑完、报了什么错，得能在控制台/探针里看见。
    globalThis.__zbMigration = { started: true, steps: 0, finished: null, error: null };
    run.done.then((r) => {
      globalThis.__zbMigration = { started: true, steps: r.steps, finished: r.finished, error: null };
    }).catch((err) => {
      globalThis.__zbMigration = { started: true, steps: 0, finished: false, error: String(err && err.message || err) };
    });
  } catch (err) {
    globalThis.__zbMigration = { started: false, error: String(err && err.message || err) };
  }
}

/**
 * 后台把「副本 / 原版在不在盘上」核一遍，补进快照后重画。
 *
 * 两段分开跑，各自完成各自补画：
 * - 第一段只核原版（退役按钮等这一段）。以前它排在 1.7 万条副本核对后面，
 *   副本那段一慢，退役区就永远是「还没核源盘」。
 * - 第二段核副本（冗余副本能不能撤）。
 * 两段都结束后摘掉首屏那句「正在后台核对」，不再让它冒充永远在跑。
 */
let probing = null;
async function startBackgroundProbes() {
  let snapshot = lastSnapshot;
  if (probing || !snapshot || snapshot.probesDone) return;
  if (!(snapshot.copyIndex?.byId instanceof Map)) return;

  const publish = () => {
    lastSnapshot = snapshot;
    try {
      cache = buildView(snapshot);
    } catch (error) {
      // 算不出来就别假装补画成功：把错写进探针，页面保持上一版。
      note('zb:tier:publish', { stage: 'buildView', error: String(error?.message || error) });
      throw error;
    }
    // 只换变了的块：整页重画会把滚动位置和刚点开的目录一起丢掉。
    let patched = null;
    try {
      patched = patchCurrentPage(cache);
    } catch (error) {
      note('zb:tier:publish', { stage: 'patch', error: String(error?.message || error) });
      patched = false;
    }
    // 补画的这一刻，「行上到底变成什么状态」要能查：不然后台核完没变，只能猜。
    const states = {};
    for (const row of cache?.redundancy?.retire || []) {
      const key = String(row.sourceState || '-');
      states[key] = (states[key] || 0) + 1;
    }
    note('zb:tier:publish', { stage: 'done', rows: (cache?.redundancy?.retire || []).length, states, patched, probesDone: snapshot.probesDone === true });
    if (!patched) paint(cache);
  };
  // 注意别叫 `note`：那会和模块级「带明细的探针」重名，把回写降级提示的调用吞掉。
  const addNote = (text) => {
    snapshot = { ...snapshot, degraded: [...(snapshot.degraded || []).filter((line) => line !== text), text] };
  };

  probing = (async () => {
    // 先等主线程安静：首屏刚过时同步高峰还在跑，这一串 list 挤在浏览器那 6 条连接
    // 后面排队，排队时间照样算进单次超时——实测这样几乎全被掐成「还没核」。
    try {
      await whenMainThreadCalm({ calmMs: 1200, timeoutMs: 60000 });
    } catch {
      // 等不到就照常开跑，最坏也就是这一轮多点 unknown。
    }

    // 第一段：原版。候选取自账面（副本状态还没核也照样能算出错层的那一撮）。
    try {
      const preview = buildView({ ...snapshot, sourceExistence: null });
      const candidates = preview.redundancy?.retire || [];
      if (candidates.length) {
        snapshot = { ...snapshot, sourceExistence: await probeSourceExistence(candidates, { phase: 'background' }) };
        publish();
      }
    } catch {
      snapshot = { ...snapshot, sourceExistence: null };
      addNote('核对原版失败：这次没核成，原版那块仍按「不知道」显示');
      publish();
    }

    // 第二段：副本。同样等主线程安静再打，理由同上。
    try {
      await whenMainThreadCalm({ calmMs: 1200, timeoutMs: 60000 });
    } catch {
      // 同上：等不到就照常跑。
    }
    try {
      const notes = [];
      const exists = await probeCopyExistence([...snapshot.copyIndex.byId.values()], snapshot.hostInfo, { degraded: notes });
      snapshot = { ...snapshot, redundancyExistence: exists };
      if (notes.length) snapshot = { ...snapshot, degraded: [...(snapshot.degraded || []), ...notes] };
    } catch {
      addNote('核对副本失败：这次没核成，副本那块仍按「不知道」显示');
    }

    // 收尾：两段都过了，那句「正在后台核对」就不该再挂着。
    snapshot = {
      ...snapshot,
      degraded: (snapshot.degraded || []).filter((line) => line !== PROBE_PENDING_NOTE),
      probesDone: true,
    };
    publish();
  })().finally(() => { probing = null; });
}

/**
 * 临时诊断：`?dbg=1` 时把「为什么退役候选是 0」需要看的几个中间量摊在页面底部。
 * 只读、只在带参数时出现；查完就删。
 */
function debugDump(view) {
  try {
    if (!/[?&]dbg=1/.test(location.search)) return;
    const stage = document.getElementById('stage');
    if (!stage || !view) return;
    // 补画会再调一次：旧的先摘掉，别让读的人拿到首屏那份（那时还没核过）。
    document.getElementById('dbg-dump')?.remove();
    const index = lastSnapshot?.copyIndex;
    const hist = {};
    if (index?.byId instanceof Map) {
      for (const rec of index.byId.values()) {
        const key = String(rec?.targetId || '');
        hist[key] = (hist[key] || 0) + 1;
      }
    }
    const cfg = view.config || lastRawConfig;
    const probe = ['Lanzou-1', 'net:Lanzou-1', 'WebDav-2', 'net:WebDav-2', 'vol:A47A-8033', 'BEDE-7CA6', 'vol:BEDE-7CA6', 'A47A-8033'];
    const tierOf = {};
    for (const id of probe) tierOf[id] = tierOfDisk(id, cfg) || '(空)';
    const r = view.redundancy || {};
    const first = (r.retire || [])[0];
    const reasons = {};
    for (const row of (r.retire || [])) {
      const key = String(row.reason || '-');
      reasons[key] = (reasons[key] || 0) + 1;
    }
    const dump = {
      byIdSize: index?.byId?.size ?? -1,
      records: Object.values(hist).reduce((a, b) => a + b, 0),
      targets: hist,
      tierOf,
      redundancy: {
        retire: (r.retire || []).length,
        retireBytes: r.retireBytes ?? null,
        rows: (r.rows || []).length,
        held: (r.held || []).length,
        actionableFiles: r.actionableFiles ?? null,
        droppableCopies: r.droppableCopies ?? null,
      },
      firstRetire: first ? { name: first.name, retirable: first.retirable, reason: first.reason } : null,
      retireReasons: reasons,
      // 副本「只在账上」的有多少：口径改成只认源实核 + 账上 hash 之后，这是唯一的证据差。
      retireLedgerOnly: (r.retire || []).filter((row) => row.copyLedgerOnly === true).length,
      degraded: (view.degraded || []).slice(0, 12),
    };
    const pre = document.createElement('pre');
    pre.id = 'dbg-dump';
    pre.style.cssText = 'white-space:pre-wrap;font-size:11px;padding:8px;background:#111;color:#9f9';
    pre.textContent = 'DBG_DUMP ' + JSON.stringify(dump);
    stage.appendChild(pre);
  } catch (error) {
    /* 诊断失败不影响页面 */
    try {
      const stage = document.getElementById('stage');
      const pre = document.createElement('pre');
      pre.id = 'dbg-dump';
      pre.textContent = 'DBG_ERR ' + (error?.message || String(error));
      stage?.appendChild(pre);
    } catch { /* 连报告都失败就算了 */ }
  }
}

/**
 * 落点结构的独立页（`此电脑 → 分层落点`）。
 *
 * 与分层页最大的不同：这里枚举的是 `\/api/drives` 里的**每一块盘**，不是配置里登记的层盘。
 * 理由是落点本来就长在盘上——一块没登记进配置的盘，`X:\ufs` 里照样可能有东西；
 * 只在配置里找，就永远看不见「已经不在配置里、但盘上还留着副本」的盘。
 * 层名只是「配置里登记过就顺手标上」，没登记就写「未登记」。
 *
 * 也因此这一页只依赖 `/api/drives` + `/api/hostinfo` + 每盘一次 `/api/tier/layout`，
 * 不读 ufs 快照；数据组没连上也照样能看，只是「账上 / 与账的差」两列失去意义。
 */
async function loadLayoutFacts() {
  const degraded = [];
  const drives = [];
  if (typeof hooks.api !== 'function') return { layout: layoutModel(), degraded: ['没有可用的 api 通道，读不到本机磁盘'], connected: false };

  try {
    const res = await hooks.api('/api/drives');
    for (const drive of Array.isArray(res?.drives) ? res.drives : []) {
      const letter = String(drive?.letter || '').replace(/:$/, '').toUpperCase();
      // 网络映射盘不做：落点是本机盘上的目录，一块网盘的 `X:\ufs` 既不是这里写的，
      // 逐个 stat 还可能卡住整页。网盘该走独立维度，等那件事定了再说。
      if (drive?.kind === '网络映射') continue;
      if (letter) drives.push({ letter, label: drive.label || drive.kind || '' });
    }
  } catch (error) {
    degraded.push(`取磁盘列表失败：${error?.message || error}`);
  }

  let hostInfo = null;
  if (typeof hooks.api === 'function') {
    try {
      hostInfo = await hooks.api('/api/hostinfo');
    } catch (error) {
      degraded.push(`取 /api/hostinfo 失败：${error?.message || error}（卷 ID 与层标注缺失，盘上结构仍可读）`);
    }
  }
  lastHostInfo = hostInfo;

  const rawConfig = await readRawConfigBestEffort(degraded);
  const connected = getConnectedFs();
  let copyIndex = null;
  if (connected?.fp) {
    try {
      copyIndex = (await readCopiesAll({ connected, config: rawConfig })).index;
    } catch (error) {
      degraded.push(`读副本记录失败：${error?.message || error}（「账上」列会显示为 0，不代表真的没有副本）`);
    }
  } else {
    degraded.push('数据同步组未就绪：只看得到盘上的事实，「账上 / 与账的差」两列没有依据');
  }

  // 放行根目录这一步顺带回答了「这块盘上到底有没有 ufs」：
  // allowPaths 对每个路径 stat 一次，ok:false 就是不存在——比先 GET 再猜 403 的含义可靠。
  const roots = drives.map((drive) => `${drive.letter}:\\${TIER_ROOT_DIRNAME}`);
  const existsByLetter = new Map();
  if (roots.length) {
    try {
      const res = await hooks.api('/api/fs/allow', { method: 'POST', body: JSON.stringify({ paths: roots }) });
      for (const item of Array.isArray(res?.results) ? res.results : []) {
        const letter = /^([A-Za-z]):/.exec(String(item?.path || ''))?.[1]?.toUpperCase();
        if (letter) existsByLetter.set(letter, item.ok === true);
      }
    } catch (error) {
      degraded.push(`放行落点根目录失败：${error?.message || error}（下面可能整盘显示「还没有 ufs」，那只是没放行）`);
    }
  }

  const byLetter = {};
  for (const drive of drives) {
    // 已知不存在的根直接用空结构，不再发请求；发出去也只会拿到 403。
    if (existsByLetter.get(drive.letter) === false) {
      byLetter[drive.letter] = { exists: false, truncated: false, totals: { files: 0, bytes: 0 }, tree: { dirs: [] }, files: [] };
    }
  }
  const targets = drives.filter((drive) => existsByLetter.get(drive.letter) !== false);
  const results = await Promise.allSettled(targets.map(async (drive) => {
    const root = `${drive.letter}:\\${TIER_ROOT_DIRNAME}`;
    byLetter[drive.letter] = await hooks.api(`/api/tier/layout?path=${encodeURIComponent(root)}`);
  }));
  for (const result of results) {
    if (result.status === 'rejected') degraded.push(`读落点结构失败：${result.reason?.message || result.reason}`);
  }

  // 卷 ID → 层：只为了在表里标出「这块盘是 Archive 还是没登记」。
  const tierByDisk = new Map();
  for (const tier of Array.isArray(rawConfig?.tiers) ? rawConfig.tiers : []) {
    for (const diskId of Array.isArray(tier?.disks) ? tier.disks : []) {
      tierByDisk.set(String(diskId).replace(/^vol:/i, '').toUpperCase(), String(tier?.id || ''));
    }
  }
  const disks = drives.map((drive) => {
    const diskId = hostInfo?.volumes?.[drive.letter] || '';
    return {
      letter: drive.letter,
      diskId,
      tier: tierByDisk.get(String(diskId).replace(/^vol:/i, '').toUpperCase()) || '',
    };
  });

  return {
    layout: layoutModel({ disks, layoutByLetter: byLetter, copyIndex }),
    degraded,
    hostInfo,
    rawConfig,
    connected: Boolean(connected?.fp),
  };
}

function paintLayoutPage(view) {
  const stage = document.getElementById('stage');
  if (!stage) return;
  const totals = view.layout?.totals || {};
  const disks = Array.isArray(view.layout?.disks) ? view.layout.disks : [];
  const sidebar = document.getElementById('sidebar');
  if (sidebar) {
    sidebar.innerHTML = `<div class="side-title">落点结构</div>
      <div class="side-empty">${disks.length} 块盘 · ${totals.withRoot || 0} 块有 ufs 根</div>
      <div class="side-empty">${totals.files || 0} 份 · ${formatBytes(totals.bytes || 0)}</div>
      <div class="side-empty">${view.connected ? '副本账已读，能跟盘上对' : '数据组未就绪：只有盘上事实'}</div>
      <div class="side-empty">只读：不复制、不删除、不改账。</div>`;
  }
  const degradedHtml = Array.isArray(view.degraded) && view.degraded.length
    ? `<div class="tier-block"><div class="tier-block-title">降级 <span class="tier-count">${view.degraded.length} 项</span></div>
        <p class="tier-note">${view.degraded.map((line) => esc(line)).join('<br>')}</p></div>`
    : '';
  stage.innerHTML = `<div class="stage-tools tier-tools">
      <span class="tier-tools-title">落点结构</span>
      <span class="tier-tools-sub">${esc(view.hostInfo?.host || '本机')} · 读到 ${esc(when(view.generatedAt))}</span>
      <button type="button" class="tv-mini" data-action="layout-refresh">重读</button>
    </div>
    <div class="stage-scroll tier-scroll">${degradedHtml}${layoutHtml(view)}</div>`;
  // 与分层页同一套：这一页也是「工具条 + 一个 .stage-scroll」，不进 list-mode 滚轮会被吞掉。
  stage.classList.add('list-mode');
  for (const table of stage.querySelectorAll('.tier-table')) applyDirRows(table, dirState);
}

export async function renderLayoutPage() {
  pageMode = 'layout';
  const stage = document.getElementById('stage');
  if (stage) {
    stage.innerHTML = `<div class="stage-tools tier-tools"><span class="tier-tools-title">落点结构</span><span class="tier-tools-sub">正在读每块盘的 \\${TIER_ROOT_DIRNAME}…</span></div>
      <div class="stage-scroll tier-scroll"><div class="tier-block"><p class="tier-note">逐盘列 <span class="mono">&lt;盘符&gt;:\\${TIER_ROOT_DIRNAME}</span>：只读目录，不 hash、不读文件内容。</p></div></div>`;
  }
  const view = await loadLayoutFacts();
  view.generatedAt = Date.now();
  paintLayoutPage(view);
}

/**
 * 配置页要用的「数据组记录过的卷」：先读组里的 host-disks 文档，读不到退回面板缓存。
 * 两条都拿不到就只记一句降级，不让页面因为少一份事实而炸掉——但也不能装作没有这回事。
 */
async function readHostDisksForConfig(degraded = []) {
  try {
    const live = await loadHostDisksDoc();
    if (live?.doc) return { doc: live.doc, from: live.from || 'group' };
  } catch (error) {
    degraded.push(`读数据组的卷记录失败：${error?.message || error}（可选卷只列本机枚举到的）`);
  }
  const cached = hostDisksCachedDoc();
  if (cached?.doc) {
    degraded.push('数据组卷记录没读到，先用本机缓存的那份（卷列表可能不是最新）');
    return { doc: cached.doc, from: 'cache' };
  }
  degraded.push('没有读到数据组的卷记录：可选卷只列本机枚举到的盘，网盘要等记录写回后才出现');
  return null;
}

/** 只换筛选/排序的视角重画配置页：不写配置、不重读事实，改的是「看」不是「存」。 */
function applyConfigFilter() {
  if (!configPageView?.rawConfig) return;
  configPageView = buildConfigView({
    rawConfig: configPageView.rawConfig,
    hostInfo: lastHostInfo,
    degraded: configPageView.degraded || [],
    hostDisks: lastConfigDisks,
    netDrives: lastNetDrives,
  });
  if (!patchConfigStage(configPageView)) paintConfigPage(configPageView);
}

/**
 * 分层配置独立页（`此电脑 → 分层配置`，路由 `kind: 'tier-config'`）。
 *
 * 和看板分开的理由：看板讲「盘上、账上现在是什么样」，读的是 ufs 快照、标签、副本账，
 * 一次评估要扫很多东西；这一页只讲「配置写成什么样」，只依赖「组里的 tier-config.json + 本机卷」。
 * 两种内容混在一页时，改一行配置要等整页重算，而重算失败又会让人以为配置没保存上。
 *
 * 页面上五块：保存与同步、层位设置、规则矩阵、矩阵标签、标签取值、标签别名。
 * 每一改都直接写回数据组的 `tier/config/tier-config.json` 并 flush 推送——
 * 别的设备看到的是上一次推送的结果，所以「写进本机」与「已推送」在这里分开说。
 */
function buildConfigView({ rawConfig, hostInfo, degraded = [], hostDisks = null, netDrives = [] }) {
  const doc = hostDisks?.doc || null;
  const aliases = doc ? volumeAliasesFor(doc) : {};
  const recorded = doc ? recordedVolumesFromDoc(doc, aliases) : [];
  // editorAll 是完整清单（标签条与「显示 N / 全部 M」要看得到它），
  // editor 是筛完的那份，渲染按它摆块——筛选只改「看」，不改配置。
  const editorAll = rawConfig ? tierEditorModel({ rawConfig, hostInfo, recorded, aliases, netDrives }) : null;
  const editor = editorAll ? filterEditorOptions(editorAll, configFilter) : null;
  return {
    path: TIER_CONFIG_PATH,
    rawConfig,
    hostInfo,
    hostDisks,
    missingConfig: !rawConfig,
    connected: Boolean(getConnectedFs()?.fp),
    degraded: [...degraded],
    editor,
    editorAll,
    filter: { ...configFilter },
    matrix: rawConfig ? matrixModel({ rawConfig }) : null,
    sync: lastConfigSync,
    generatedAt: Date.now(),
  };
}

function paintConfigPage(view) {
  const stage = document.getElementById('stage');
  if (!stage) return;
  const sidebar = document.getElementById('sidebar');
  if (sidebar) sidebar.innerHTML = configSidebarHtml(view);
  stage.innerHTML = renderConfigHtml(view);
  // 与看板同一条规矩：工具条 + 单个 .stage-scroll，必须进 list-mode 才有受限高度。
  stage.classList.add('list-mode');
  syncRuleCells(stage);
}

function patchConfigStage(view) {
  const stage = document.getElementById('stage');
  if (!stage) return false;
  const patched = patchTierStage({
    stage,
    html: configBlocks(view),
    order: CONFIG_BLOCK_ORDER,
    dirState,
    openCells,
    names: CONFIG_BLOCK_ORDER,
  });
  if (!patched) return false;
  const sidebar = document.getElementById('sidebar');
  if (sidebar) sidebar.innerHTML = configSidebarHtml(view);
  return true;
}

/**
 * 保存之后就地换配置页的块，并把结果写回状态栏。
 *
 * 看板那份视图是按旧规则算出来的：事实没变（改的只是配置），所以有上次的快照
 * 就按新配置重算一份，没有就让看板下次自己重读——绝不能留一份旧结论在缓存里。
 */
function updateConfigView(config, { message = '', bad = false } = {}) {
  configPageView = buildConfigView({
    rawConfig: config,
    hostInfo: lastHostInfo,
    degraded: configPageView?.degraded || [],
    hostDisks: lastConfigDisks,
    netDrives: lastNetDrives,
  });
  if (!patchConfigStage(configPageView)) paintConfigPage(configPageView);
  if (lastSnapshot) {
    lastSnapshot = { ...lastSnapshot, rawConfig: config };
    try { cache = buildView(lastSnapshot); } catch { cache = null; }
  } else {
    cache = null;
  }
  if (message) {
    if (typeof hooks.status === 'function') hooks.status(message, bad === true);
    flash(message, bad === true);
  }
  return configPageView;
}

export async function renderConfigPage() {
  pageMode = 'config';
  const stage = document.getElementById('stage');
  const previous = configPageView;
  // 有缓存先画一份（不闪），随后照样重读一遍：别的设备改过配置时，回到这页要看得见。
  if (previous) paintConfigPage(previous);
  if (!previous && stage) {
    stage.innerHTML = `<div class="stage-tools tier-tools"><span class="tier-tools-title">分层配置</span><span class="tier-tools-sub">正在读配置…</span></div>
      <div class="stage-scroll tier-scroll"><div class="tier-block"><p class="tier-note">读数据同步组里的 <span class="mono">${esc(TIER_CONFIG_PATH)}</span> 与本机卷信息。</p></div></div>`;
  }
  const degraded = [];
  // 刚打开页面时组可能还在连：等够，别把「还没连上」显示成「没有配置」。
  await waitDataGroupReady();
  const connected = getConnectedFs();
  let rawConfig = null;
  if (connected?.fp) {
    rawConfig = await readRawConfigBestEffort(degraded);
  } else {
    degraded.push('数据同步组未连接：配置读写都在组里，连上之后再点「重读配置」');
  }
  let hostInfo = null;
  if (typeof hooks.api === 'function') {
    try {
      hostInfo = await hooks.api('/api/hostinfo');
    } catch (error) {
      degraded.push(`取 /api/hostinfo 失败：${error?.message || error}（可选卷只能列出配置里已有的卷）`);
    }
  }
  if (hostInfo) lastHostInfo = hostInfo;
  // 数据组记录过的卷：本机枚举不到的网盘/别的主机的盘全靠这份才列得进选项。
  // 读不到不算错误——只是可选卷会少一截，说清楚比假装没有强。
  lastConfigDisks = await readHostDisksForConfig(degraded);
  // 网盘是另一本账（drive-registry）：层位设置要能挂 net:<dir>，不能只认卷。
  lastNetDrives = [];
  if (typeof hooks.api === 'function') {
    try {
      const payload = await hooks.api('/api/drives');
      lastNetDrives = Array.isArray(payload?.networkDrives) ? payload.networkDrives : [];
    } catch (error) {
      degraded.push(`取 /api/drives 失败：${error?.message || error}（网盘不会出现在层位可选项里）`);
    }
  }
  lastRawConfig = rawConfig;
  const next = buildConfigView({ rawConfig, hostInfo, degraded, hostDisks: lastConfigDisks, netDrives: lastNetDrives });
  const unchanged = previous
    && next.connected === previous.connected
    && JSON.stringify(next.rawConfig) === JSON.stringify(previous.rawConfig);
  configPageView = next;
  if (!unchanged) paintConfigPage(next);
}

/**
 * 读主机磁盘记录：先按打开这一页的时机读一次设备上报（ufs-nodes/），现场归并；
 * 读不到（没连组 / 没 RS 凭据 / 网络失败）再退数据组文档、最后本机缓存。
 *
 * 现场归并只用于显示，不写回数据组——打开页面不该改数据。
 */
async function readHostDisksForPage(notes = [], { force = false } = {}) {
  try {
    const live = await loadLiveHostDisks({ force });
    if (live?.doc) {
      notes.push(`数据是打开这一页时读的：${live.rawCount} 份设备上报（ufs-nodes/）+ ${live.sources?.structFiles?.length || 0} 份清单分片（struct/）现场归并，未写回数据组`);
      return { doc: live.doc, from: 'telemetry', at: Number(live.at) || Date.now(), sources: live.sources || null };
    }
  } catch (error) {
    notes.push(`读设备上报（ufs-nodes/）失败，这一页改用数据组记录：${error?.message || error}`);
  }
  try {
    const stored = await loadHostDisksDoc();
    if (stored?.doc) return { doc: stored.doc, from: stored.from || 'group', at: Number(stored.at) || Date.now() };
  } catch (error) {
    notes.push(`读数据组的主机磁盘记录失败：${error?.message || error}`);
  }
  const cached = hostDisksCachedDoc();
  if (cached?.doc) {
    notes.push('数据组没读到，先用本机缓存的那份（卷与主机可能不是最新）');
    return { doc: cached.doc, from: 'cache', at: Number(cached.at) || Date.now() };
  }
  notes.push('设备上报、数据组和本机缓存里都没有：先去「识别与映射」读一次并写回');
  return null;
}

/** 标签 / 归盘保存后只重建 view 再重画：不重读遥测，也不丢已展开的详情之外的状态。 */
function rebuildHostDisksPage() {
  if (!hostDisksModelInputs) return;
  hostDisksPageView = hostDisksPageModel({
    ...hostDisksModelInputs,
    storageMeta: hostDisksStorageMeta,
    diskMap: hostDisksDiskMap,
    pins: hostDisksPinState(),
  });
  paintHostDisksPage(hostDisksPageView);
}

/**
 * 画「主机磁盘」这一页。四个 tab 共用同一次读取出来的 view，只是画法不同：
 *   overview 概览块 / disks 盘带或列表 / identity、telemetry 懒挂载的运维面板。
 * 保存标签、钉住、写回这些动作改完都只调这一个函数，靠 hostDisksPageTab 决定画哪一张。
 */
function paintHostDisksPage(view) {
  const stage = document.getElementById('stage');
  if (!stage) return;
  const sidebar = document.getElementById('sidebar');
  const tab = hostDisksPageTab;
  if (tab === 'disks') {
    const board = diskBoardModel(view, { localOnly: disksFilter.local, offlineOnly: disksFilter.offline });
    if (sidebar) sidebar.innerHTML = disksPageSidebar(board);
  } else if (sidebar) {
    sidebar.innerHTML = hostDisksPageSidebar(view);
  }
  // 每次重画都按记住的折叠状态来，不然点过收起、刷新一次又全摊开。
  view.folded = hostDisksFoldState();
  stage.innerHTML = renderHostDisksPageHtml(view, {
    tab,
    disks: {
      mode: disksViewModeState(),
      localOnly: disksFilter.local,
      offlineOnly: disksFilter.offline,
      openCopies: openCopiesVolume,
    },
  });
  if (tab === 'overview') {
    // 过滤是第一人称状态，重画后按原样再套一次，不然一保存标签就全放出来了。
    applyHostDisksStoreFilter();
  }
  if (tab === 'identity' || tab === 'telemetry') mountPanelIfNeeded(tab);
  // 与看板/配置页同一条规矩：工具条 + 单个 .stage-scroll，必须进 list-mode 才有受限高度。
  stage.classList.add('list-mode');
}

/** 运维面板懒挂载：第一次切到这两档才建 DOM（里面六个视图，一进页就建会白占一份）。 */
function mountPanelIfNeeded(tab = hostDisksPageTab) {
  const host = document.getElementById('hdPanelHost');
  if (!host) return;
  if (hostDisksPanelMounted && host.firstElementChild) {
    showHostDisksPanelView(tab);
    return;
  }
  hostDisksPanelMounted = mountHostDisksPanel(host);
  if (hostDisksPanelMounted) showHostDisksPanelView(tab);
}

/** 切页内 tab：只换画法，不重读数据；市场那一层（概览）的过滤保持原样。 */
function setHostDisksPageTab(tab, { force = false } = {}) {
  const next = HOST_DISKS_PAGE_TABS.some((item) => item.id === tab) ? tab : 'overview';
  if (next === hostDisksPageTab && !force) {
    // 同一个 tab 再点一次：等于刷新当前视图（运维面板自己重读，别的走整页重读）。
    if (next === 'identity' || next === 'telemetry') {
      mountPanelIfNeeded(next);
      return;
    }
  }
  hostDisksPageTab = next;
  if (hostDisksPageView) {
    paintHostDisksPage(hostDisksPageView);
    return;
  }
  void renderHostDisksPage({ force }).catch((error) => {
    if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
  });
}

/**
 * 读「另一本标签账」：网盘标签与卷标签存在 tags-sharded 分片里，此电脑页就是读那份。
 * 读不到只影响显示，不影响 storage-meta 里的标签 / 笔记，也不影响归盘。
 */
async function loadHostDisksSharedTags(doc, netDrives = []) {
  const out = { volumes: {}, nets: {} };
  const connected = getConnectedFs();
  if (!connected?.fp) return out;
  const volumeIds = new Set();
  const addVolume = (row) => {
    const id = String(row?.volumeId || row?.id || '').trim();
    if (id) volumeIds.add(id);
  };
  for (const row of Array.isArray(doc?.volumes) ? doc.volumes : []) addVolume(row);
  for (const row of Array.isArray(doc?.orphans) ? doc.orphans : []) addVolume(row);
  for (const host of Array.isArray(doc?.hosts) ? doc.hosts : []) {
    for (const disk of Array.isArray(host.disks) ? host.disks : []) {
      for (const row of Array.isArray(disk.volumes) ? disk.volumes : []) addVolume(row);
    }
    for (const row of Array.isArray(host.unassigned) ? host.unassigned : []) addVolume(row);
  }
  await Promise.all([...volumeIds].map(async (id) => {
    try { out.volumes[id.toLowerCase()] = await readVolumeTags(connected, id); } catch { /* 一片坏了不拖垮整页 */ }
  }));
  await Promise.all((Array.isArray(netDrives) ? netDrives : []).map(async (item) => {
    const dir = String(item?.dir || '').trim();
    if (!dir) return;
    try { out.nets[dir] = await readNetDriveTags(connected, dir); } catch { /* 同上 */ }
  }));
  return out;
}

/**
 * 主机磁盘页（`此电脑 / 分层配置 → 层位设置 → 主机磁盘`，路由 `kind: 'host-disks'`）。
 *
 * 一个页面四档：概览（只读一页看完）、盘与卷（盘带 / 列表）、识别与映射、遥测与写回。
 * 读数据只有这一套：四个 tab 共用同一次读取出来的 view；会改数据的动作只在后两档里，
 * 由 host-disks-panel.js 挂进来一份，不再有第二个页面、第二套状态。
 */
export async function renderHostDisksPage({ force = false, tab = '' } = {}) {
  pageMode = 'host-disks';
  if (tab) hostDisksPageTab = HOST_DISKS_PAGE_TABS.some((item) => item.id === tab) ? tab : 'overview';
  const stage = document.getElementById('stage');
  // 换页面进来时面板 DOM 已经随 stage 一起没了，懒挂载标记要跟着复位。
  if (!stage || !stage.querySelector('#hdPanelHost')) hostDisksPanelMounted = false;
  const previous = hostDisksPageView;
  if (previous) paintHostDisksPage(previous);
  if (!previous && stage) {
    stage.innerHTML = `<div class="stage-tools tier-tools"><span class="tier-tools-title">主机磁盘</span><span class="tier-tools-sub">正在读设备上报…</span></div>
      <div class="stage-scroll tier-scroll"><div class="tier-block"><p class="tier-note">打开这一页时直接读 RemoteStorage 上的设备上报（<span class="mono">ufs-nodes/</span>），现场归并显示，不写回数据组。</p></div></div>`;
    stage.classList.add('list-mode');
  }
  const view = await loadHostDisksPageView({ force });
  hostDisksPageView = view;
  paintHostDisksPage(view);
  if (typeof hooks.status === 'function') {
    const current = HOST_DISKS_PAGE_TABS.find((item) => item.id === hostDisksPageTab);
    const netText = view.stats.netdrives ? ` / 网盘 ${view.stats.netdrives} 个` : '';
    hooks.status(view.doc
      ? `${current?.label || '概览'} · ${view.stats.hosts} 主机 / ${view.stats.disks} 盘 / ${view.stats.volumes} 卷${netText}`
      : `没有读到主机磁盘记录${view.stats.netdrives ? `（网盘 ${view.stats.netdrives} 个仍可看）` : ''}`, !view.doc);
  }
}

/**
 * 磁盘那一档（原来独立的 `kind: 'hd-disks'` 页）。
 *
 * 保留这个导出是为了兼容旧的调用点；它就是「主机磁盘 → 盘与卷」这一档，
 * 不再有独立页、独立路由、独立侧栏。
 */
export async function renderDisksPage({ force = false } = {}) {
  return renderHostDisksPage({ force, tab: 'disks' });
}

/**
 * 读一次主机磁盘页要用到的全部事实 → 一个 view。
 *
 * 概览页与磁盘页都走这里：同一次读取、同一份 view，两页只是画法不同。
 * 读不到的东西只往 notes 里记一句，不让整页空白。
 */
async function loadHostDisksPageView({ force = false } = {}) {
  const notes = [];
  // 刚打开页面时组可能还在连：等够，别把「还没连上」显示成「没有记录」。
  await waitDataGroupReady();
  const disks = await readHostDisksForPage(notes, { force });
  // 标签 / 笔记另一本账：跟遥测、数据组文档都无关，读不到只影响这两样。
  try {
    const meta = await loadStorageMeta();
    hostDisksStorageMeta = meta.map || {};
    if (meta.from === 'local') {
      notes.push(`存储标签用的是本机副本${meta.error ? `（${meta.error}）` : ''}，连上数据组后会自动补写`);
    }
  } catch (error) {
    notes.push(`读存储标签失败：${error?.message || error}（这一页暂时看不到标签 / 笔记）`);
  }
  // 卷 → 磁盘的人工指定：另一本账，读不到只影响「没对应磁盘的卷」能不能归盘。
  try {
    const diskMap = await loadVolumeDiskMap();
    hostDisksDiskMap = diskMap.map || {};
    if (diskMap.from === 'local') {
      notes.push(`卷的磁盘指定用的是本机副本${diskMap.error ? `（${diskMap.error}）` : ''}，连上数据组后会自动补写`);
    }
  } catch (error) {
    notes.push(`读卷的磁盘指定失败：${error?.message || error}（这一页暂时不能归盘）`);
  }
  let hostInfo = null;
  if (typeof hooks.api === 'function') {
    try {
      hostInfo = await hooks.api('/api/hostinfo');
    } catch (error) {
      notes.push(`取 /api/hostinfo 失败：${error?.message || error}（卷列表里没有「本机」标记）`);
    }
  }
  if (hostInfo) lastHostInfo = hostInfo;
  // 网盘是另一本账（drive-registry），由 /api/drives 一起带回来；拿不到不影响磁盘那部分。
  let netDrives = [];
  if (typeof hooks.api === 'function') {
    try {
      const drivesPayload = await hooks.api('/api/drives');
      netDrives = Array.isArray(drivesPayload?.networkDrives) ? drivesPayload.networkDrives : [];
    } catch (error) {
      notes.push(`取 /api/drives 失败：${error?.message || error}（网盘登记没列出来）`);
    }
  }
  // 网盘 / 卷的 public_target 这类标签在另一份分片里：一起读进来显示，编辑仍走 storage-meta。
  const sharedTags = await loadHostDisksSharedTags(disks?.doc, netDrives);
  // /ufs/ 快照按卷汇总（只读 bundle 头）：这一维是「副本覆盖了哪些卷」，读不到只影响显示。
  let ufsStats = null;
  try {
    const fs = getDataGroupFs();
    if (!fs) notes.push('/ufs/ 快照统计读不到：数据同步组未就绪（卷行不含 UFS 份数）');
    else ufsStats = await loadUfsVolumeStats(fs, { force });
  } catch (error) {
    notes.push(`读 /ufs/ 快照统计失败：${error?.message || error}（卷行不含 UFS 份数）`);
  }
  // 副本账：副本落在哪个卷 / 网盘，源卷出去多少份。读不到只影响显示，不当成 0 份。
  let copyStats = null;
  try {
    const connected = getConnectedFs();
    if (!connected?.fp) notes.push('/copies/ 副本账读不到：数据同步组未就绪（卷行不含副本数）');
    else {
      // 目录列表可能落后：已知的卷目标与网盘目标直接按路径读，不靠列举。
      const extraTargets = [
        ...(Array.isArray(netDrives) ? netDrives.map((row) => String(row?.dir || '').trim()).filter(Boolean) : []),
        ...Object.values(hostInfo?.volumes || {}).map((id) => String(id || '').trim()).filter(Boolean).map((id) => `vol:${id}`),
      ];
      copyStats = await collectVolumeCopyStats(connected, { extraTargets });
    }
  } catch (error) {
    notes.push(`读 /copies/ 副本账失败：${error?.message || error}（卷行不含副本数）`);
  }
  hostDisksModelInputs = {
    doc: disks?.doc || null,
    hostInfo,
    netDrives,
    from: disks?.from || '',
    at: disks?.at || 0,
    error: disks ? '' : '数据组与本机缓存都没有这份 host-disks 文档',
    notes,
    sharedTags,
    sources: disks?.sources || null,
    ufsStats,
    copyStats,
  };
  return hostDisksPageModel({
    ...hostDisksModelInputs,
    storageMeta: hostDisksStorageMeta,
    diskMap: hostDisksDiskMap,
    pins: hostDisksPinState(),
  });
}

/** 用一份「事实 + 配置」算出整页视图。改规则时换掉配置、复用事实。 */
function buildView(snapshot) {
  const view = composeTierView({
    ...snapshot,
    // 连没连上数据组要一路传到视图：没连上时一个字节都没读到，
    // 不能显示成「只缺配置」。
    connected: Boolean(getConnectedFs()?.fp),
    generatedAt: Date.now(),
  });
  // 层位/规则模型留在视图里只是为了看板上的配置摘要（层数、格数、取值、别名）；
// 真正能改的那五块已经在「分层配置」独立页（configBlocks），这里不再渲染表单。
  view.editor = tierEditorModel({ rawConfig: snapshot.rawConfig, hostInfo: snapshot.hostInfo });
  // 规则矩阵模型：行/列取自 labels，格子取自 baseMatrix，缺格要显式标出来。
  view.matrix = snapshot.rawConfig ? matrixModel({ rawConfig: snapshot.rawConfig }) : null;
  // 分片清单只给「清旧账」用，不参与份数计算。
  view.shards = snapshot.shards || null;
  return view;
}

/** 按当前页面决定画哪一张：分层看板整页，退役页只画退役块。 */
function paintPage(view) {
  if (pageMode === 'retire') {
    paintRetirePage(view);
    return;
  }
  paint(view);
}

/**
 * 退役页：工具栏 + 退役块 + 侧栏摘要。
 *
 * 这一页刻意不套 renderTierHtml——它不该顺带把告警、组树、队列那十几块
 * 一起画出来（那正是当初拖慢首屏的部分）。
 */
function paintRetirePage(view) {
  const stage = document.getElementById('stage');
  if (!stage) return;
  const sidebar = document.getElementById('sidebar');
  if (sidebar) sidebar.innerHTML = tierSidebarHtml(view);
  stage.innerHTML = retirePageHtml(view);
  stage.classList.add('list-mode');
  for (const table of stage.querySelectorAll('.tier-table')) syncDirRows(table);
  debugDump(view);
}

/**
 * 只换退役页里那一块：核对完补画时不能整页重来，否则滚动位置和刚展开的目录都会丢。
 * 返回 false 表示页面上没有可替换的容器（还没画过），调用方退回整页 paint。
 */
function patchRetireStage(view) {
  const stage = document.getElementById('stage');
  const box = stage?.querySelector('#retireStage');
  if (!box) return false;
  box.innerHTML = retirePageBodyHtml(view);
  for (const table of box.querySelectorAll('.tier-table')) syncDirRows(table);
  // 工具栏那行的数字跟着正文一起换：补画前是「0 个可退」，不换会一直挂着那版。
  const sub = stage.querySelector('.tier-tools-sub');
  if (sub) sub.innerHTML = retireToolsSubHtml(view);
  const sidebar = document.getElementById('sidebar');
  if (sidebar) sidebar.innerHTML = tierSidebarHtml(view);
  return true;
}

/** 别的页面接管了 stage：后台核对完成时不要往 stage 上补画别的页的内容。 */
export function leaveTierPages() {
  pageMode = 'other';
}

/** 补画时按当前页面选补画方式；别的页（配置 / 落点 / 主机盘）不参与补画。 */
function patchCurrentPage(view, names = BLOCK_ORDER) {
  if (pageMode === 'retire') return patchRetireStage(view);
  if (pageMode === 'tier') return patchStage(view, names);
  return true;
}

function paint(view) {
  const stage = document.getElementById('stage');
  if (!stage) return;
  const sidebar = document.getElementById('sidebar');
  if (sidebar) sidebar.innerHTML = tierSidebarHtml(view);
  stage.innerHTML = renderTierHtml(view);
  // 必须进 list-mode：这一页是「工具条 + 一个 .stage-scroll」。
  // 不进 list-mode 时 stage-scroll 没有受限高度、自身滚不动，而它的 overscroll-behavior: contain
  // 会把滚轮吞掉、也不交给父层 .stage —— 表现就是滚动条在、滚轮无效。
  stage.classList.add('list-mode');
  // 按目录搬的组树和逐文件明细树都要套一遍折叠状态。
  for (const table of stage.querySelectorAll('.tier-table')) syncDirRows(table);
  syncRuleCells(stage);
  debugDump(view);
}

/** 就地换块（实现在 tier-dom.js）。换完只留侧栏刷新与提示，页面本身不重建。 */
function patchStage(view, names = BLOCK_ORDER) {
  const stage = document.getElementById('stage');
  if (!stage) return false;
  const patched = patchTierStage({
    stage,
    html: tierBlocks(view),
    order: BLOCK_ORDER,
    dirState,
    openCells,
    names,
  });
  if (!patched) return false;
  const sidebar = document.getElementById('sidebar');
  if (sidebar) sidebar.innerHTML = tierSidebarHtml(view);
  return true;
}

/**
 * 不刷新页面地把新结论摆上去。
 *
 * - 只改配置时（规则/标签/别名/层位）：复用上次读到的事实，在内存里重算，不重扫 ufs。
 * - 真的产生了新事实时（复制完成）：只重读副本记录与主机遥测，ufs 快照不动。
 *
 * 返回 null 表示页面还没有可复用的基础（第一次进页面、或本来缺配置），调用方退回整页渲染。
 */
async function refreshInPlace({ config = null, message = '', bad = false, rereadFacts = false, records = [] } = {}) {
  // 上一次页面是「缺配置」状态时没有可复用的视图，也没地方就地换块——交回整页渲染。
  if (!lastSnapshot || !lastSnapshot.rawConfig) return null;
  let snapshot = lastSnapshot;
  if (config) snapshot = { ...snapshot, rawConfig: config };
  if (rereadFacts) {
    const connected = getConnectedFs();
    const fresh = (Array.isArray(records) ? records : []).filter(Boolean);
    if (connected?.fp) {
      try {
        const copies = await readCopiesAll({ connected, config: snapshot.rawConfig });
        // 刚写成功的记录优先：数据组对同一路径的读可能落后于写（缓存或换组），
        // 只信重读会让页面显示「搬完了但副本数没增加」。同一 id 以 publishedAt 新的为准。
        snapshot = { ...snapshot, copyIndex: buildCopyIndex([...fresh, ...copies.records]) };
        // 删旧账之后分片清单也变了，不重读这块会一直挂着刚删掉的片。
        try {
          snapshot = { ...snapshot, shards: await readCopyShardInventory(connected) };
        } catch {
          // 清单读不到只影响「清旧账」这一块的显示，份数与判断都不受影响。
        }
        const used = copies.sources.filter((source) => source.count > 0);
        if (used.length > 1) {
          const detail = used.map((source) => `${source.id || '当前组'} ${source.count} 条`).join('、');
          if (typeof hooks.status === 'function') hooks.status(`副本记录来自 ${used.length} 个数据组，已合并：${detail}`);
        }
      } catch (error) {
        if (typeof hooks.status === 'function') hooks.status(`重读副本记录失败：${error?.message || error}`, true);
        if (fresh.length) snapshot = { ...snapshot, copyIndex: buildCopyIndex(fresh) };
      }
    } else if (fresh.length) {
      // 数据组不在时也别把刚记的账丢了：本页仍然按新记录重算。
      snapshot = { ...snapshot, copyIndex: buildCopyIndex(fresh) };
    }
    if (typeof hooks.api === 'function') {
      try {
        const hostInfo = await hooks.api('/api/hostinfo');
        if (hostInfo) {
          snapshot = { ...snapshot, hostInfo };
          lastHostInfo = hostInfo;
        }
      } catch {
        // 拿不到水位就沿用旧值；这不影响「谁该搬到哪」的判断。
      }
    }
    // 搬/撤/对账之后盘上的目录变了，落点结构得跟着重读，否则这块会停在旧形状。
    const layouts = await loadTierLayouts({ rawConfig: snapshot.rawConfig, hostInfo: snapshot.hostInfo });
    snapshot = { ...snapshot, layoutByLetter: layouts.byLetter };
  }
  const view = buildView(snapshot);
  lastSnapshot = snapshot;
  cache = view;
  if (!patchCurrentPage(view)) {
    paintPage(view);
  }
  if (message) {
    if (typeof hooks.status === 'function') hooks.status(message, bad === true);
    flash(message, bad === true);
  }
  return view;
}

export function resetTierCache() {
  cache = null;
  configPageView = null;
}

/**
 * 离开分层相关页面时调用：把 pageMode 清成「没挂」。
 * 不清的话，磁盘/数据组事件到达时该处理器仍以为分层页还在前面，会把整页重画一遍。
 */
export function clearTierPageMode() {
  pageMode = '';
}

// 数据组是晚于首屏就绪的：本地兜底 / 远端连接拿到 fs 后会派发这个事件。
// 主机页首屏可能已经按「还没 fs」画完，所以这里等它到了再整页重读一次。
// 分层页同理：它整页都读自数据组，不重读就会一直停在「缺配置 / 同步组还没连上」——
// 而「缺配置」看起来像真的没有配置，实际只是这一页画在连上之前。
/**
 * 连上远端之后补一次重读。
 *
 * 首屏是在「纯本地组」上画完的（那时 connected 还是 false），远端连好之后事实
 * 确实要重读一次。但连上那一刻两头都在忙：我们这边的导出一启动，zen-fs-config
 * 也立刻跑一轮镜像，gitee 客户端的大 JSON 处理会按住主线程 6 秒（实测一帧 6.1 s）。
 * 这时候重读，每个 IndexedDB 请求都排在后面——实测 `listBundles(full)` 从 232 ms
 * 涨到 10,838 ms、`readTags` 从 2.6 s 涨到 22.9 s，整页从 5.1 s 变 16 s。
 *
 * 所以两道闸：先等我们自己的引擎空闲，再等主线程安静一会儿。都超时也照读，
 * 宁可慢一次也不把旧事实一直摆着。
 */
let connectRefresh = null;
let connectRefreshAttempts = 0;
let connectRefreshAt = 0;
function refreshAfterConnect() {
  if (connectRefresh) return connectRefresh;
  const action = nextConnectRefreshAction({
    viewConnected: cache?.connected === true,
    attempts: connectRefreshAttempts,
    sinceLastMs: connectRefreshAt ? Date.now() - connectRefreshAt : Number.POSITIVE_INFINITY,
  });
  if (action !== 'refresh') return null;
  connectRefreshAttempts += 1;
  connectRefreshAt = Date.now();
  connectRefresh = (async () => {
    try {
      await whenSyncIdle({ timeoutMs: 180000 });
      await whenMainThreadCalm({ calmMs: 1500, timeoutMs: 120000 });
      if (pageMode !== 'tier' && pageMode !== 'retire') return;
      const here = pageMode;
      cache = null;
      if (here === 'retire') await renderRetirePage({ kind: 'retire', path: '/refresh' });
      else await renderTierDashboard({ kind: 'tier', path: '/refresh' });
    } catch {
      /* 重读失败就保持当前画面；下一次事件按准入规则再试 */
    } finally {
      connectRefresh = null;
    }
  })();
  return connectRefresh;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('zb:host-disks-change', () => {
    if (pageMode === 'host-disks') {
      void renderHostDisksPage({ force: true });
      return;
    }
    // 只在「上一份结论是断网时算的」才重读，避免每次磁盘事件都整页重算。
    // 正在算的时候不再叠一次：syncAll 会回写 struct/host-disks，事件一串一串来。
    if (loading) return;
    const staleOffline = pageMode === 'tier' ? cache?.connected !== true
      : pageMode === 'retire' ? cache?.connected !== true
      : pageMode === 'config' ? configPageView?.connected !== true
      : pageMode === 'layout' ? true
      : false;
    if (!staleOffline) return;
    if (pageMode === 'tier' || pageMode === 'retire') {
      void refreshAfterConnect();
    } else if (pageMode === 'config') {
      configPageView = null;
      void renderConfigPage().catch(() => {});
    } else if (pageMode === 'layout') {
      void renderLayoutPage().catch(() => {});
    }
  });
}
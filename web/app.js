import {
  encodeLocation,
  decodeLocation,
  compactTarget,
  localTargetFromCompact,
  winBasename,
  winDirname,
} from './location.js';
import { tagRowTarget, parentRel, parentDir, rowLocalPath } from './tag-row-target.js';
import { initAnnotations, onRender, getAnnotationStore } from './annotations-ui.js';
import { addTag, removeTag, rememberPath, listTags, keyForTarget } from './annotations-store.js';
import { tagEntries, matchTagEntries, tagCounts, filterTagCounts, pickTagForQuery } from './tag-filter.js';
import { initVault, openVault, openVaultForPassword, saveZipPassword, getVaultSessionId, getDefaultPassword, openDefaultPasswordModal } from './vault.js';
import { initManifestSync, scheduleSync, fetchLocalHostInfo, getDataGroupFs, getConnectedFs, getActiveDataGroup, waitForDataGroupFs, syncState, patchCopyRefs } from './manifest-sync.js';
import { fileKeyForNode } from './tier-model.js';
import { readUfsTags, setUfsNodeTags, setUfsNodesTags, readNetDriveTags, setNetDriveTag, setNetDriveTags, readVolumeTags, setVolumeTags } from './tags-sharded.js';
import { PUBLIC_TAG, PUBLIC_TARGET_TAG } from './tags/constants.js';
import { loadStorageMeta } from './storage-meta-store.js';
import { installPublisherCommand, runPublicPublish, readPublishHistory, readPublishQueue, setPublicTarget, resolveSource as ufsResolveSource, volumeLetters as ufsVolumeLetters } from './ufs-public-publisher.js';
import { buildQueueTree, buildQueueDestinations, isPublishable, queueRowKey, summarizeQueue, filesFilterOfKeys, targetsFilterOfKeys } from './ufs-publish-queue.js';
import { initDriveCache } from './drive-cache.js';
import { initTierDashboard, renderTierDashboard, renderRetirePage, renderLayoutPage, renderConfigPage, renderHostDisksPage, renderDisksPage, leaveTierPages } from './tier-dashboard.js';
import { initManifestVolumeImport } from './manifest-volume-import.js';
import { initHostDisksPanel, hostDisksCacheInfo, hostDisksCachedDoc, cacheHostDisksDoc, restoreHostDisksFromCache, writeHostDisksDoc, rememberManualSerial, renderHostDisksPanelPage } from './host-disks-panel.js';
import { hostDisksPanelSidebarHtml } from './host-disks-panel-view.js';
import { loadHostDisksDoc, describeVirtual, describeTreePath, treePath, volumePath, probeVolumeSources, readHideNoDisk, writeHideNoDisk, invalidateHostDisksDoc, volumeAliasesFor, setLocalVolumeAlias, applyManualDiskSerial, readPendingSerials, addPendingSerial, clearPendingSerial, applyDerivedSerials, attachVolumeAliases, partitionAliasesFor, setLocalPartitionAlias } from './host-disks-browser.js';
import { createSelectionStore, isDirSelected, isFileSelected, addDirSelection, removeDirSelection, removeFileDirSelection, removePickedFile, selectionPathKey, copyRefsFor, DATA_PATH } from './manifest-selection.js';
import {
  hiddenDirPatterns, isHiddenDirName, hiddenDirKind, patternMatches,
  hiddenDirDoc, applyHiddenDirDoc, setHiddenDirsOnChange,
  HIDDEN_DIRS_DATA_PATH, isHideTag, hasHideTag,
  addHiddenDirName, removeHiddenDirName, resetHiddenDirs,
} from './hidden-dirs.js';
import { copyViewState, copyViewIndex, initCopyView, refreshCopyView } from './copy-view.js';
import { initNetIndex, renderNetIndexPage } from './net-index.js';
import { remoteTargetForRef } from './copy-ref-convert.js';
import { readAllCopyRecords, appendCopyRecords, makeBoundCopyRecord, hostPathForFileKey, normalizeRel, isBoundCopy, setCopiesSnapshotAdapter } from './copy-store.js';
import { fileKeyFromSource } from './file-key.js';
import { parseUfsRef } from './ufs-copy-model.js';
import { readCopiesAll } from './copies-lookup.js';
import { sanitizeCopyRefs } from './manifest-selection.js';
import { configureBackfillIO, runBackfill, showBackfillReport } from './copies-backfill.js';
import { copyBadgeHtml, copyBadgeSlotHtml, copyRefsHtml, ufsCopyFactBadgeHtml, localCopyPaths } from './file-copy-ui.js';
import { getConfigRepo, onConfigRepo } from './config-repo.js';
import { COPY_REFS_KEY } from './manifest-selection.js';
import { loadVolumeTree, findTreeNode, listStructVolumes, invalidateVolumeTree } from './volume-tree.js';
import {
  STRUCT_ROOT, parseStructPath, structPath, structVolumeLabel, structSummaryText, structVolumeRowsHtml, structDirRowHtml,
  structPathFromTreePath,
} from './ufs-struct-view.js';
import {
  makeEntry as makeUfsEntry,
  readYear as readUfsYear,
  removeEntry as removeUfsEntry,
  UFS_ROOT,
  listBundleYears as listUfsBundleYears,
  listBundles as listUfsBundles,
  readBundle as readUfsBundle,
  readBundleMeta as readUfsBundleMeta,
  readBundleText as readUfsBundleText,
  writeBundleText as writeUfsBundleText,
  writeBundle as writeUfsBundle,
  archiveYearOf as ufsArchiveYear,
  mergeNodeTags,
  removeBundle as removeUfsBundle,
  nodeId as ufsNodeId,
} from './ufs-store.js';
import { localBundleId } from './ufs-local-id.js';
import { parseBundleText as parseUfsBundleText, buildBundleText as buildUfsBundleText, backfillBundleHashes } from './ufs-hash-backfill.js';
import { rowUfsButtonsHtml } from './row-ufs-buttons.js';
import { initUfsCopyPicker, openUfsPickFile, openUfsPickDir } from './ufs-copy-picker.js';
import {
  initManifestBuilder, addPickedFromItem, addFileListDir, openCopyRefForItem,
  openDirListForItem, getCachedDirSummary,
} from './manifest-builder.js';
import {
  initTrash, resetTrashSelection, trashToolbarHtml,
  trashHeadStart, trashHeadEnd, trashRowStart, trashRowEnd,
  trashCardControls, trashChipControls, handleTrashAction,
  selectedItems, clearSelection,
} from './trash-ui.js';

// 模块图执行完的那一刻（只记时间）：用来把「脚本装载」和「后面的连接/渲染」分开算。
try { performance.mark('zb:app:module'); } catch { /* 计时不可用时忽略 */ }

const HOST = (typeof window !== 'undefined' && window.ZB_HOST) || {};
const BASE = String(HOST.basePath || '').replace(/\/+$/, '');
const AUTH_MODE = HOST.auth === 'bearer';
const POSIX = HOST.pathStyle === 'posix';
const FEATURES = HOST.features || {};
const LABELS = HOST.labels || {};
const TOKEN = window.__LOCAL_TOKEN__;
const $ = (id) => document.getElementById(id);

function apiUrl(url) {
  const value = String(url || '');
  if (/^https?:/i.test(value)) return value;
  if (value.startsWith('/') && BASE && !value.startsWith(`${BASE}/`)) return `${BASE}${value}`;
  return value;
}

function withBase(url) {
  return apiUrl(url);
}

function authHeaders() {
  if (!AUTH_MODE) return { 'X-Local-Token': TOKEN };
  const token = localStorage.getItem('zb-token');
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function loginRequired(err) {
  return err && (err.name === 'AuthRequired' || err.status === 401);
}

function showLogin(message) {
  const modal = $('loginModal');
  if (!modal) return;
  modal.classList.remove('hidden');
  const error = $('loginError');
  if (error) {
    error.textContent = message || '';
    error.style.display = message ? '' : 'none';
  }
  setTimeout(() => $('loginUser')?.focus(), 30);
}

function hideLogin() {
  $('loginModal')?.classList.add('hidden');
}

async function submitLogin() {
  const username = ($('loginUser')?.value || '').trim();
  const password = $('loginPass')?.value || '';
  const error = $('loginError');
  if (!username || !password) {
    if (error) error.textContent = '请填写用户名和密码';
    return;
  }
  try {
    const response = await fetch(apiUrl('/api/login'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ username, password }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    if (data.token) localStorage.setItem('zb-token', data.token);
    const user = (data.user && (data.user.username || data.user.name)) || username;
    localStorage.setItem('zb-user', user);
    hideLogin();
    location.reload();
  } catch (err) {
    if (error) {
      error.textContent = `登录失败：${err.message}`;
      error.style.display = '';
    }
  }
}

const stage = $('stage');
const sidebar = $('sidebar');
const crumbs = $('crumbs');

const PREVIEW_EXT = new Set([
  '.html', '.htm', '.css', '.js', '.mjs', '.json', '.txt', '.md', '.markdown',
  '.xml', '.csv', '.svg', '.yaml', '.yml', '.ts', '.tsx', '.jsx', '.vue',
  '.py', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.sh', '.bat', '.ps1',
  '.log', '.ini', '.conf', '.sql', '.png', '.jpg', '.jpeg', '.gif', '.webp',
  '.avif', '.bmp', '.ico', '.pdf', '.mp3', '.wav', '.ogg', '.m4a', '.mp4',
  '.webm', '.woff', '.woff2', '.ttf',
]);

const IMAGE_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp', '.ico', '.svg',
]);

let viewMode = 'list';
// 隐藏目录只在本次浏览里临时显示；规则本身存 localStorage + 数据组，见 hidden-dirs.js。
let showHiddenItems = false;
// 当前目录里被隐藏的真实条目，供管理面板直接「打开」，不用先恢复显示。
let hiddenDirItemsHere = [];
// 文件列表排序：none（保持服务端默认：目录在前、名称升序）/ desc / asc。
// 目录始终排在文件前；大小与修改时间两种排序互斥，同一时刻只生效一种。
let sizeSort = (() => {
  try {
    const saved = localStorage.getItem('zb-size-sort');
    return saved === 'asc' || saved === 'desc' ? saved : 'none';
  } catch {
    return 'none';
  }
})();
let mtimeSort = (() => {
  try {
    const saved = localStorage.getItem('zb-mtime-sort');
    return saved === 'asc' || saved === 'desc' ? saved : 'none';
  } catch {
    return 'none';
  }
})();
const state = { index: 0, depth: 0, target: { kind: 'drives' } };
let crumbTargets = [];
let hdCrumbParts = [{ label: '按树看', path: '' }];

// 手机端行操作菜单：把一行里被 CSS 收起的按钮原样搬到底部面板，
// 复用原有 data-action 事件委托，不复制任何业务逻辑。
let rowMenuHost = null;
function closeRowMenu() {
  $('rowMenuModal')?.classList.add('hidden');
  rowMenuHost = null;
}
function viewportHeight() {
  // Android WebView 对 dvh 的支持不稳定，个别版会把 100dvh 算成 0；
  // 菜单高度一律用运行时像素，避免样式里算出 0 高度只剩一条边。
  const vv = window.visualViewport;
  return Math.max(0, Math.round(
    (vv && vv.height) || window.innerHeight || document.documentElement.clientHeight || 0,
  ));
}

// Android 外壳的底部工具栏浮在 WebView 上方，约 80px；行菜单若贴底会被它盖住。
// 浏览器没有这个覆盖层，保持 0 即可。
const ROW_MENU_BOTTOM = /Android/i.test(navigator.userAgent) ? 88 : 0;

function fitRowMenuCard(card) {
  if (!card) return;
  card.style.bottom = `${ROW_MENU_BOTTOM}px`;
  card.style.maxHeight = `${Math.max(240, Math.round(viewportHeight() - ROW_MENU_BOTTOM - 72))}px`;
}

// 「⋯」菜单不复制行内按钮：低频操作只在菜单里出现一份，data-action 仍走原来的
// 全局事件委派，业务逻辑不用改。行内保留打开、文件列表、删除这些常用动作。
function rowMenuOptionHtml(option) {
  const attrs = Object.entries(option.data || {})
    .map(([key, value]) => ` data-${key}="${esc(value ?? '')}"`)
    .join('');
  return `<button type="button" class="row-menu-option" data-action="${option.action}"${attrs} title="${esc(option.title || option.label)}">${esc(option.label)}</button>`;
}

function rowMenuItems(host) {
  const data = host?.dataset || {};
  const path = data.path || '';
  const name = data.name || winBasename(path);
  const isDir = data.action === 'dir' || data.dir === '1' || data.dir === 'true';
  const dirAttr = isDir ? '1' : '';
  const options = [];
  if (isDir) {
    options.push({
      action: 'hidden-toggle',
      label: isHiddenDirName(name) ? '从隐藏列表恢复' : '增加到隐藏列表',
      data: { path, name, dir: dirAttr },
      title: '按目录名隐藏，不区分大小写；所有位置的同名目录都会一起隐藏',
    });
    options.push({ action: 'dl-add', label: '+ 目录清单', data: { path, name } });
  } else {
    options.push({ action: 'cr-add', label: '+ 副本', data: { path, name } });
    options.push({
      action: 'file-detail',
      label: '查看详情',
      data: { path, name, dir: data.dir || winDirname(path), size: data.size || '0', mtime: data.mtime || '0' },
    });
  }
  // archive：单个文件按创建时间落年份目录，目录整棵子树留在同一个 bundle。
  options.push({
    action: 'archive-add',
    label: 'archive',
    title: isDir
      ? '把这个目录（含子目录、文件）archive 到 /ufs/，并打 archive 标签'
      : '按创建时间把这个文件 archive 到 /ufs/，并打 archive 标签',
    data: {
      path, name, dir: dirAttr, mtime: data.mtime || '', btime: data.btime || '', size: data.size ?? '',
    },
  });
  // 「+ufs」与「+ufs（不算 hash）」两个入口已挪到行内「+标签」旁边（见 rowUfsButtonsHtml），
  // 这里不再重复：菜单里只留低频项，行上的高频入口一眼可见。
  if (FEATURES.explorer) {
    options.push({ action: 'ex-open', label: '打开位置', data: { path, name, dir: dirAttr } });
  }
  // 手机端 CSS 把行内的「+ 文件列表 / 删除」藏了，菜单里补回来；桌面端行内可见，不重复。
  for (const fallback of [
    { selector: '.fl-add', label: '加入文件列表' },
    { selector: '.trash-one, .trash-card-x, .trash-chip-x', label: '删除到回收站' },
  ]) {
    const source = host.querySelector(fallback.selector);
    if (!source || typeof getComputedStyle !== 'function') continue;
    const hidden = getComputedStyle(source).display === 'none'
      || (typeof source.getClientRects === 'function' && source.getClientRects().length === 0);
    if (!hidden) continue;
    const sourceData = Object.fromEntries(
      Object.entries(source.dataset).filter(([key]) => key !== 'action'),
    );
    options.push({ action: source.dataset.action, label: fallback.label, data: sourceData });
  }
  return options;
}

function openRowMenu(button) {
  const modal = $('rowMenuModal');
  const list = $('rowMenuList');
  const title = $('rowMenuTitle');
  const sub = $('rowMenuSub');
  if (!modal || !list || !title || !sub) return;
  const host = button.closest('tr, .thumb-card, .folder-chip');
  if (!host) return;
  fitRowMenuCard(modal.querySelector('.modal-card'));
  rowMenuHost = host;
  const name = button.dataset.name || host.dataset.name || winBasename(host.dataset.path || '');
  const isDir = button.dataset.dir === '1' || host.dataset.action === 'dir';
  title.textContent = name || '更多操作';
  sub.textContent = `${isDir ? '文件夹' : '文件'} · ${host.dataset.path || ''}`;
  const html = rowMenuItems(host).map(rowMenuOptionHtml);
  const box = host.querySelector('.trash-check');
  if (box) {
    html.push(`<button type="button" class="row-menu-option" data-action="row-menu-select">${box.checked ? '✓ 已选中 · 点此取消' : '选中这个条目'}</button>`);
  }
  list.innerHTML = html.join('') || '<p class="row-menu-empty">没有可用操作</p>';
  modal.classList.remove('hidden');
}
function initRowMenu() {
  const modal = $('rowMenuModal');
  if (!modal) return;
  modal.addEventListener('click', (event) => {
    if (event.target === modal || event.target?.closest?.('#rowMenuClose')) { closeRowMenu(); return; }
    const option = event.target?.closest?.('#rowMenuList button[data-action]');
    // 「选中以批量删除」要留在面板里切换状态，其余选项点完即关。
    if (option && option.dataset.action !== 'row-menu-select') closeRowMenu();
  });
}
initRowMenu();

// 隐藏目录管理面板：缺省名单与自定义名单都在这里统一查看/恢复。
function renderHiddenDirsList() {
  const list = $('hiddenDirsList');
  if (!list) return;
  const toggle = $('hiddenDirsShow');
  if (toggle) toggle.checked = showHiddenItems;
  const patterns = hiddenDirPatterns();
  list.innerHTML = patterns.length
    ? patterns.map((pattern) => {
        // 缺省规则也能单独打开：当前目录里有命中的实体目录就直接给入口。
        const target = hiddenDirItemsHere.find((item) => item.dir && patternMatches(pattern, item.name));
        return `<div class="hidden-dir-row">
          <span class="hidden-dir-name">${esc(pattern)}</span>
          <span class="hidden-dir-kind">${hiddenDirKind(pattern) === 'default' ? '缺省' : '自定义'}</span>
          ${target ? `<button type="button" data-action="hidden-open" data-path="${esc(target.path)}" title="进入当前目录里的 ${esc(target.name)}">打开</button>` : ''}
          <button type="button" data-action="hidden-remove" data-name="${esc(pattern)}" title="恢复显示 ${esc(pattern)}">恢复显示</button>
        </div>`;
      }).join('')
    : '<p class="row-menu-empty">当前没有隐藏目录规则</p>';
}

function openHiddenDirsModal() {
  const modal = $('hiddenDirsModal');
  if (!modal) return;
  renderHiddenDirsList();
  modal.classList.remove('hidden');
}

function closeHiddenDirsModal() {
  $('hiddenDirsModal')?.classList.add('hidden');
}

// 隐藏规则落到数据同步组的 /hidden-dirs.json；缺省名单不写进文档，
// 只写用户新增的 custom 与单独关掉的 disabled。写失败只提示状态，不回滚本地规则。
async function writeHiddenDirsToDataGroup() {
  const fs = getDataGroupFs();
  if (!fs || typeof fs.writeFile !== 'function') return false;
  try {
    await fs.writeFile(HIDDEN_DIRS_DATA_PATH, `${JSON.stringify(hiddenDirDoc(), null, 2)}\n`);
    const group = await getActiveDataGroup();
    if (group && typeof group.flush === 'function') await group.flush();
    return true;
  } catch (err) {
    console.warn('hidden dirs sync write failed', err);
    return false;
  }
}

async function loadHiddenDirsFromDataGroup() {
  const fs = getDataGroupFs();
  if (!fs || typeof fs.readFile !== 'function') return;
  let doc = null;
  try {
    doc = JSON.parse(await fs.readFile(HIDDEN_DIRS_DATA_PATH, 'utf8'));
  } catch {
    doc = null; // 首次连接还没有这个文件
  }
  const local = hiddenDirDoc();
  const remoteAt = Number(doc?.updatedAt) || 0;
  const localAt = Number(local.updatedAt) || 0;
  if (doc && remoteAt > localAt) {
    applyHiddenDirDoc(doc);
    renderHiddenDirsList();
    render(current()).catch(() => {});
    status('已从数据同步组载入隐藏目录规则');
  } else if (!doc || remoteAt < localAt) {
    await writeHiddenDirsToDataGroup();
  }
}
setHiddenDirsOnChange(() => { void writeHiddenDirsToDataGroup(); });

function initHiddenDirsModal() {
  const modal = $('hiddenDirsModal');
  if (!modal) return;
  modal.addEventListener('click', (event) => {
    if (event.target === modal || event.target.closest?.('#hiddenDirsClose, #hiddenDirsDone')) {
      closeHiddenDirsModal();
      return;
    }
    const open = event.target.closest?.('[data-action="hidden-open"]');
    if (open) {
      closeHiddenDirsModal();
      navigate({ kind: 'dir', path: open.dataset.path });
      return;
    }
    const remove = event.target.closest?.('[data-action="hidden-remove"]');
    if (!remove) return;
    const name = remove.dataset.name || '';
    removeHiddenDirName(name);
    renderHiddenDirsList();
    render(current()).catch(showError);
    status(`已恢复显示：${name}`);
  });
  $('hiddenDirsReset')?.addEventListener('click', () => {
    if (typeof window.confirm === 'function' && !window.confirm('恢复缺省隐藏名单？自定义规则和你单独关掉的缺省项都会清除。')) return;
    resetHiddenDirs();
    renderHiddenDirsList();
    render(current()).catch(showError);
    status('已恢复缺省隐藏名单');
  });
  $('hiddenDirsShow')?.addEventListener('change', (event) => {
    showHiddenItems = Boolean(event.target.checked);
    render(current()).catch(showError);
    status(showHiddenItems ? '本次浏览显示所有隐藏项' : '隐藏项已重新收起');
  });
}
initHiddenDirsModal();
// 首屏可能数据组还没连上；连接就绪会派发 zb:host-disks-change，那里再读一次。
void loadHiddenDirsFromDataGroup();

// 手机端外壳：顶栏「更多」下拉 + 侧栏抽屉。窄屏才显示（CSS 控制），
// 按钮 DOM 不复制，原有事件绑定全部保留；可选链兼容精简 DOM 环境。
let closeMobileChrome = () => {};
function initMobileChrome() {
  const moreBtn = $('moreBtn');
  const topActions = $('topActions');
  const sideToggle = $('sideToggle');
  const side = $('sidebar');
  const backdrop = $('sideBackdrop');
  const positionMenu = () => {
    if (!topActions) return;
    const topbar = document.querySelector('.topbar');
    if (!topbar) return;
    // 手机端「更多」已挪到面包屑行：菜单贴着按钮下沿展开，
    // 不再按 topbar 底边算，避免把菜单顶到屏幕最上面。
    const anchor = moreBtn || topbar;
    const bottom = Math.max(0, Math.round(anchor.getBoundingClientRect().bottom));
    topActions.style.setProperty('--menu-top', `${bottom}px`);
    // 不用 dvh：Android WebView 里 dvh 可能为 0，会把菜单压成一条边。
    const room = viewportHeight() - bottom - 8;
    topActions.style.maxHeight = `${Math.max(160, Math.round(room))}px`;
  };
  const setMenu = (open) => {
    if (open) positionMenu();
    topActions?.classList.toggle('open', open);
    moreBtn?.setAttribute('aria-expanded', String(open));
  };
  const setSide = (open) => {
    side?.classList.toggle('open', open);
    backdrop?.classList.toggle('hidden', !open);
    sideToggle?.setAttribute('aria-expanded', String(open));
  };
  moreBtn?.addEventListener('click', (event) => {
    event.stopPropagation();
    setMenu(!topActions?.classList.contains('open'));
    setSide(false);
  });
  sideToggle?.addEventListener('click', (event) => {
    event.stopPropagation();
    setSide(!side?.classList.contains('open'));
    setMenu(false);
  });
  backdrop?.addEventListener('click', () => setSide(false));
  document.addEventListener('click', (event) => {
    const target = event.target;
    if (!target?.closest) return;
    if (target.closest('#moreBtn') || target.closest('#sideToggle')) return;
    if (target.closest('#topActions')) {
      // 只在点按钮后收起；编码下拉展开时不要关菜单。
      if (target.closest('button')) setMenu(false);
      return;
    }
    setMenu(false);
    if (target.closest('#sidebar')) setSide(false);
  });
  window.addEventListener('resize', () => {
    if (window.innerWidth > 720) { setMenu(false); setSide(false); closeRowMenu(); return; }
    if (topActions?.classList.contains('open')) positionMenu();
    const rowMenu = $('rowMenuModal');
    if (rowMenu && !rowMenu.classList.contains('hidden')) {
      fitRowMenuCard(rowMenu.querySelector('.modal-card'));
    }
  });
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { setMenu(false); setSide(false); closeRowMenu(); }
  });
  closeMobileChrome = () => { setMenu(false); setSide(false); closeRowMenu(); };
}
initMobileChrome();

function isImageName(name) {
  return IMAGE_EXT.has((String(name).match(/\.[^.]+$/) || [''])[0].toLowerCase());
}

function localThumbUrlFront(abs) {
  return localToUrl(abs).replace(`${BASE}/fs`, `${BASE}/thumb/fs`);
}

// zip 封面缩略图：zip 内只有一个文件时用它的缩略图；加密时带 vsid/defpw 让服务端优先用记录的密码或缺省密码自动解密。
function fsCoverUrlFront(abs, vsid, defpw) {
  const base = localToUrl(abs).replace(`${BASE}/fs`, `${BASE}/thumb/zipcover/fs`);
  let url = vsid ? `${base}?vsid=${encodeURIComponent(vsid)}` : base;
  if (defpw) url += `${vsid ? '&' : '?'}defpw=${encodeURIComponent(defpw)}`;
  return url;
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

function formatSize(bytes) {
  const value = Number(bytes) || 0;
  if (!value) return '—';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 ** 3) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  return `${(value / 1024 ** 3).toFixed(1)} GB`;
}

function formatTime(ms) {
  if (!ms) return '—';
  const date = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function sizeText(bytes) {
  return Number(bytes) > 0 ? formatSize(bytes) : '0 B';
}

// 页面上直接查目录体积：勾选目录行时按需排队，
// 一次请求批量算多个目录，结果回填到该行「大小」列，不需要打开清单生成面板。
const dirSizeCache = new Map(); // path -> summary | 'pending' | 'error'
const dirSizeQueue = new Set();
let dirSizeTimer = null;
let dirSizeRunning = false;

function pathKey(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function pathWithin(path, root) {
  const p = pathKey(path);
  const r = pathKey(root);
  return Boolean(r) && (p === r || p.startsWith(`${r}/`));
}

function cachedDirSize(path) {
  const direct = dirSizeCache.get(path);
  if (direct && typeof direct === 'object') return direct;
  // 「清单生成」的扫描会缓存整棵子树的 summaries，浏览页直接复用。
  const builder = getCachedDirSummary(path);
  if (builder) return builder;
  if (direct !== undefined) return direct;
  const wanted = pathKey(path);
  for (const [key, value] of dirSizeCache.entries()) {
    if (pathKey(key) === wanted) return value;
  }
  return undefined;
}

function pickDirSummary(data, path) {
  const wanted = pathKey(path);
  const summaries = data.summaries || {};
  for (const [key, value] of Object.entries(summaries)) {
    if (pathKey(key) === wanted) return value;
  }
  const roots = Array.isArray(data.roots) ? data.roots : [];
  for (const root of roots) {
    if (pathKey(root.path) === wanted) return root;
  }
  return null;
}

function dirSizeAsOfText(info) {
  const asOf = Number(info?.asOf);
  if (!(asOf > 0)) return '';
  const when = new Date(asOf);
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())}`;
}

function dirSizeDetail(info) {
  const files = Number(info.fileCount) || 0;
  const partial = Boolean(info.partial || info.incomplete || info.sizePartial);
  // exact=false 表示数字来自索引回放或汇总缓存，只是「截至那一刻」的快照。
  const asOf = info.exact === false ? dirSizeAsOfText(info) : '';
  const snapshot = info.exact === false ? ` · 快照${asOf ? `，截至 ${asOf}` : ''}（双击可精确重算）` : '';
  return `${files.toLocaleString('zh-CN')} 个文件 · 逻辑大小 ${sizeText(info.totalSize)} · 占用 ${sizeText(info.totalSizeOnDisk)}${partial ? ' · 部分不可读' : ''}${snapshot}`;
}

function dirSizeCompact(info) {
  const files = Number(info.fileCount) || 0;
  return `${files.toLocaleString('zh-CN')} 个文件 · ${sizeText(info.totalSize)}${info.exact === false ? ' · 快照' : ''}`;
}

function paintDirSizeElement(element, value) {
  if (!element) return;
  if (value === 'pending') {
    element.textContent = '计算中…';
    element.title = '正在递归统计目录体积';
    element.classList.add('size-pending');
    element.classList.remove('size-snapshot');
  } else if (value === 'error') {
    element.textContent = '大小读取失败';
    element.title = '目录体积读取失败，可稍后重试';
    element.classList.remove('size-pending');
    element.classList.remove('size-snapshot');
  } else if (value && typeof value === 'object') {
    element.textContent = dirSizeCompact(value);
    element.title = dirSizeDetail(value);
    element.classList.remove('size-pending');
    element.classList.add('size-known');
    element.classList.toggle('size-snapshot', value.exact === false);
  }
}

function updateDirSizeDisplays(path, notifyName) {
  const value = cachedDirSize(path);
  const wanted = pathKey(path);
  const elements = Array.from(document.querySelectorAll('[data-size-path]'))
    .filter((element) => pathKey(element.dataset.sizePath) === wanted);
  for (const element of elements) paintDirSizeElement(element, value);
  if (value && typeof value === 'object' && notifyName) {
    status(`${notifyName}：${dirSizeDetail(value)}`);
  } else if (value === 'error' && notifyName) {
    status(`${notifyName}：目录体积读取失败`, true);
  }
}

function applyDirSizeCache() {
  // 同一路径只查一次缓存，再直接画它对应的所有单元格，避免 N 行 × N 次全表查询。
  const groups = new Map();
  for (const element of document.querySelectorAll('[data-size-path]')) {
    const raw = element.dataset.sizePath;
    if (!raw) continue;
    const key = pathKey(raw);
    if (!groups.has(key)) groups.set(key, { path: raw, elements: [] });
    groups.get(key).elements.push(element);
  }
  for (const group of groups.values()) {
    const value = cachedDirSize(group.path);
    if (!value || typeof value !== 'object') continue;
    for (const element of group.elements) paintDirSizeElement(element, value);
  }
}

let activeDirSizeJob = null;
// 明确要求「现在的体积」的目录：轮到它时带 exactSize，绕开所有缓存复用。
const dirSizeExactQueue = new Set();

async function flushDirSizeQueue() {
  if (dirSizeRunning || !dirSizeQueue.size) return;
  // 一次只送一个根目录：全选时排队几十上百个目录，逐个递归扫描，
  // 避免多个目录同时 stat 把目标磁盘的 IO 抢光。
  const [next] = dirSizeQueue;
  dirSizeQueue.delete(next);
  const paths = [next];
  const exactSize = dirSizeExactQueue.delete(next);
  dirSizeRunning = true;
  let jobId = '';
  let sawDone = false;
  let jobError = '';
  let lastPaint = 0;
  let lastBatchPaint = 0;
  const controller = new AbortController();
  activeDirSizeJob = { controller, jobId: '', roots: paths };
  try {
    // 每个任务只带一个根目录，服务端全量递归后回进度和子树汇总；
    // 队列靠 dirSizeRunning 串行，前一个 done 才发下一个。
    const started = await api('/api/scan/jobs', {
      method: 'POST',
      body: JSON.stringify({
        paths: paths.map((path) => ({ path })),
        timeoutMs: 0,
        ...(exactSize ? { exactSize: true } : {}),
      }),
    });
    jobId = started?.jobId || '';
    if (!jobId) throw new Error('扫描任务没有返回 jobId');
    activeDirSizeJob.jobId = jobId;
    await apiNdjson(`/api/scan/jobs/${encodeURIComponent(jobId)}/stream`, {
      signal: controller.signal,
      onEvent: (event) => {
        if (event?.type === 'batch') {
          let changed = false;
          for (const item of Array.isArray(event.dirs) ? event.dirs : []) {
            if (!item?.path) continue;
            dirSizeCache.set(item.path, {
              fileCount: Number(item.fileCount) || 0,
              totalSize: Number(item.totalSize) || 0,
              totalSizeOnDisk: Number(item.totalSizeOnDisk) || 0,
              partial: Boolean(item.partial),
              exact: item.exact !== false,
              asOf: Number(item.asOf) || 0,
            });
            changed = true;
          }
          const now = Date.now();
          if (changed && now - lastBatchPaint > 250) {
            lastBatchPaint = now;
            applyDirSizeCache();
          }
          return;
        }
        if (event?.type === 'progress') {
          const now = Date.now();
          if (now - lastPaint < 400) return;
          lastPaint = now;
          const dirs = Number(event.dirs) || 0;
          const files = Number(event.files) || 0;
          const bytes = Number(event.bytes) || 0;
          const queueText = dirSizeQueue.size ? ` · 队列还有 ${dirSizeQueue.size} 个目录` : '';
          const currentName = event.current ? winBasename(event.current) : '';
          const where = currentName ? `（${currentName}）` : '';
          status(`正在扫描${where}：${dirs.toLocaleString('zh-CN')} 个目录 / ${files.toLocaleString('zh-CN')} 个文件 / ${formatSize(bytes)}${queueText}`);
          return;
        }
        if (event?.type === 'done') {
          sawDone = true;
          const results = Array.isArray(event.results) ? event.results : [];
          for (const path of paths) {
            const result = pickDirSummary({ roots: results, summaries: Object.fromEntries(results.map((item) => [item.path, item])) }, path);
            if (result) {
              dirSizeCache.set(path, {
                fileCount: Number(result.fileCount) || 0,
                totalSize: Number(result.totalSize) || 0,
                totalSizeOnDisk: Number(result.totalSizeOnDisk) || 0,
                partial: Boolean(result.partial || result.incomplete || result.sizePartial),
                exact: result.exact !== false,
                asOf: Number(result.asOf) || 0,
              });
            } else if (!(cachedDirSize(path) && typeof cachedDirSize(path) === 'object')) {
              dirSizeCache.set(path, 'error');
            }
            updateDirSizeDisplays(path, dirSizeNotify.get(path));
            dirSizeNotify.delete(path);
          }
          applyDirSizeCache();
          const root = results.find((item) => pathKey(item.path) === pathKey(paths[0]));
          if (root) {
            const label = dirSizeNotify.get(paths[0]) || winBasename(paths[0]) || paths[0];
            status(`${label}：${dirSizeDetail(root)}`);
          }
          return;
        }
        if (event?.type === 'error') {
          jobError = event.error || '扫描任务失败';
        }
      },
    });
    if (!sawDone) throw new Error(jobError || '扫描连接提前结束');
  } catch (err) {
    if (err?.name === 'AbortError') {
      for (const path of paths) {
        if (dirSizeCache.get(path) === 'pending') dirSizeCache.delete(path);
        updateDirSizeDisplays(path, dirSizeNotify.get(path));
        dirSizeNotify.delete(path);
      }
    } else {
      for (const path of paths) {
        dirSizeCache.set(path, 'error');
        updateDirSizeDisplays(path, dirSizeNotify.get(path));
        dirSizeNotify.delete(path);
      }
      status(`目录体积读取失败：${err.message || err}`, true);
    }
  } finally {
    if (jobId && !sawDone) {
      // 页面切走后流已 abort，这里顺手通知服务端停止任务；失败不影响界面。
      api(`/api/scan/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', body: '{}' }).catch(() => {});
    }
    activeDirSizeJob = null;
    dirSizeRunning = false;
    if (dirSizeQueue.size) scheduleDirSizeFlush();
  }
}

function cancelActiveDirSizeScan(clearQueue = false) {
  if (clearQueue && dirSizeQueue.size) {
    // 离开这棵目录树就把还没轮到的目录丢掉，别在别的页面上继续压磁盘。
    for (const path of dirSizeQueue) {
      if (dirSizeCache.get(path) === 'pending') dirSizeCache.delete(path);
      dirSizeExactQueue.delete(path);
    }
    dirSizeQueue.clear();
  }
  if (!activeDirSizeJob) return;
  activeDirSizeJob.controller.abort();
}

const dirSizeNotify = new Map(); // path -> name，勾选目录触发时回写状态栏

function scheduleDirSizeFlush() {
  if (dirSizeTimer) clearTimeout(dirSizeTimer);
  dirSizeTimer = setTimeout(() => {
    dirSizeTimer = null;
    flushDirSizeQueue();
  }, 160);
}

function requestDirSize(path, name, notify = false) {
  if (!path) return;
  const cached = cachedDirSize(path);
  if (cached && typeof cached === 'object') {
    updateDirSizeDisplays(path, name);
    return;
  }
  if (cached !== 'pending') {
    dirSizeCache.set(path, 'pending');
    dirSizeQueue.add(path);
  }
  if (notify) dirSizeNotify.set(path, name || path);
  updateDirSizeDisplays(path);
  scheduleDirSizeFlush();
}

// 快照上的双击：明确要「现在的体积」，绕开索引回放和汇总缓存。
function requestDirSizeExact(path, name, notify = true) {
  if (!path) return;
  dirSizeCache.delete(path);
  dirSizeCache.set(path, 'pending');
  dirSizeExactQueue.add(path);
  dirSizeQueue.add(path);
  if (notify) dirSizeNotify.set(path, name || path);
  updateDirSizeDisplays(path);
  scheduleDirSizeFlush();
}

document.addEventListener('dblclick', (event) => {
  const cell = event.target?.closest?.('.dir-size-cell[data-size-path]');
  if (!cell) return;
  const path = cell.dataset.sizePath;
  const value = cachedDirSize(path);
  // 只有快照需要重算；已经精确的值再双击没有意义。
  if (!value || typeof value !== 'object' || value.exact === false) {
    requestDirSizeExact(path, '', true);
  }
});

// 「全选」：把当前页所有目录行排进队列。队列本身一次只跑一个目录，
// 所以这里是「全部都要算，但一个一个来」，不会同时压目标磁盘。
function requestDirSizeForAllDirs() {
  const seen = new Set();
  const targets = [];
  for (const box of document.querySelectorAll('.trash-check[data-dir="true"]')) {
    const path = box.dataset.path;
    if (!path) continue;
    const key = pathKey(path);
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({ path, name: box.dataset.name || path });
  }
  if (!targets.length) return 0;
  let queued = 0;
  for (const item of targets) {
    const before = cachedDirSize(item.path);
    requestDirSize(item.path, item.name, false);
    if (!(before && typeof before === 'object')) queued += 1;
  }
  status(queued
    ? `已排队计算 ${queued} 个目录的体积，逐个扫描（一次只读一个目录）`
    : `这 ${targets.length} 个目录的体积已经算过`);
  return queued;
}

// 加密归档标记：后端列目录时只读头尾探测，encrypted === true 才显示；
// false / 'unknown' 一律不显示，避免把判不准的包误标成「未加密」。
const ENC_TITLE = '这个压缩包已加密，打开时需要密码（可用缺省密码或密码库记录）';
function encBadge(item, card = false) {
  if (item.encrypted !== true) return '';
  return card
    ? `<span class="enc-badge" title="${ENC_TITLE}">🔒 加密</span>`
    : `<span class="tag tag-enc" title="${ENC_TITLE}">🔒 加密</span>`;
}

// 文件列表选择集：目录 → 收集该目录下的文件；文件 → 单个散文件。
// 文案按对象区分，避免与「+ 目录清单」（进 struct 目录树）混淆。
function flControls(item) {
  const dir = Boolean(item.dir);
  return `<button type="button" class="fl-add" data-action="fl-add"
    data-path="${esc(item.path)}" data-name="${esc(item.name)}" data-dir="${dir ? '1' : ''}"
    data-size="${Number(item.size) || 0}" data-mtime="${Number(item.mtime) || 0}"
    title="${dir ? '把这个目录的下一层子目录加入文件列表选择集' : '把该文件加入文件列表选择集'}">${dir ? '+ 目录下文件' : '+ 该文件'}</button>`;
}

// 文件列表 / 目录清单 / 手工文件三个选择集共用同一套持久化仓库；
// 文件浏览页用它给已选项加一个常驻标记，切换目录后仍能看到。
function dirPathKey(value) {
  return selectionPathKey(value);
}

// 父目录已选时，当前行是否也在它的范围内；非递归目录清单只覆盖直接子目录。
function dirSelectionCovers(entry, path) {
  const root = dirPathKey(entry?.path);
  const target = dirPathKey(path);
  if (!root || !target || !root.startsWith('/') && !/^[a-z]:\//.test(root)) return false;
  if (target === root) return true;
  if (!target.startsWith(`${root}/`)) return false;
  if (entry.recursive !== false) return true;
  const rest = target.slice(root.length + 1);
  return Boolean(rest) && !rest.includes('/');
}

function manifestSelectionState(item) {
  const fileSel = selectionStore.get('files');
  const dirSel = selectionStore.get('dirs');
  if (!item.dir) {
    return isFileSelected(fileSel, item.path)
      ? { kind: 'file', label: '文件', inherited: false }
      : null;
  }
  const fileRoot = (fileSel.dirs || []).find((entry) => dirSelectionCovers(entry, item.path));
  if (fileRoot) {
    return {
      kind: 'file',
      label: '文件',
      inherited: dirPathKey(fileRoot.path) !== dirPathKey(item.path),
    };
  }
  const dirRoot = (dirSel.dirs || []).find((entry) => dirSelectionCovers(entry, item.path));
  if (dirRoot) {
    return {
      kind: 'dir',
      label: '清单',
      inherited: dirPathKey(dirRoot.path) !== dirPathKey(item.path),
    };
  }
  return null;
}

function manifestSelectionBadge(item) {
  const state = manifestSelectionState(item);
  if (!state) return '';
  const title = state.kind === 'dir'
    ? (state.inherited ? '父目录已加入目录清单，本目录包含在内' : '本目录已加入目录清单')
    : (state.inherited ? '父目录已加入文件列表，本目录包含在内' : '本目录的文件已加入文件列表');
  const cls = `sel-pill ${state.kind}${state.inherited ? ' inherited' : ''}`;
  const text = `✓ ${state.label}${state.inherited ? '·含' : ''}`;
  // 精确选中的条目可直接点掉；继承自父目录的只提示来源，避免误删整棵父目录。
  if (state.inherited) {
    return `<span class="${cls}" title="${title}；要取消请到父目录或清单生成中操作">${text}</span>`;
  }
  return `<button type="button" class="${cls}" data-action="manifest-remove" data-kind="${state.kind}" data-item-dir="${item.dir ? '1' : '0'}" data-path="${esc(item.path)}" title="${title}；点击取消选择">${text} ×</button>`;
}

function manifestRowClass(item) {
  const state = manifestSelectionState(item);
  if (!state) return '';
  return state.inherited ? 'sel-row sel-row-inherited' : 'sel-row';
}

// 批量选择后的两个动作：目录按“下一层子目录”加入文件列表；
// 文件直接进文件列表；目录清单只接收目录。
async function addSelectedToFileList() {
  const items = selectedItems();
  if (!items.length) return;
  let count = 0;
  for (const item of items) {
    if (item.dir) {
      await addFileListDir(item.path);
    } else {
      addPickedFromItem(item);
    }
    count += 1;
  }
  clearSelection();
  status(`已把 ${count} 个选中项加入文件列表选择集`);
}

function addSelectedToDirList() {
  const dirs = selectedItems().filter((item) => item.dir);
  if (!dirs.length) {
    status('选中的项目里没有目录；目录清单只能加入目录', true);
    return;
  }
  const current = selectionStore.get('dirs');
  const recursive = current.options.recursive !== false;
  let next = current;
  for (const item of dirs) next = addDirSelection(next, item.path, recursive);
  selectionStore.set('dirs', next);
  clearSelection();
  status(`已把 ${dirs.length} 个目录加入${recursive ? '含所有子目录' : '仅本层'}的目录清单`);
}


// 目录自动标签（server/tag-rules.js 按直接子项名识别：.git→git、package.json→node…）
// 与用户自定义标签（annotations-store，落在 file-tags / zen-fs-config）在行上合并展示：
// 自动标签只读，自定义标签可点 × 移除，行尾「+标签」就地新增。
let lastDirAutoTags = new Map();
// 一次渲染内复用同一份收藏快照，避免每个目录行都深拷贝一遍 annotations。
let dirTagAnnoData = null;

function dirTagKey(path) {
  return keyForTarget({ kind: 'dir', path });
}

function manualTagsForDir(path) {
  const store = getAnnotationStore();
  const data = dirTagAnnoData || (store ? store.snapshot() : null);
  if (!data) return [];
  try {
    return listTags(data, dirTagKey(path));
  } catch {
    return [];
  }
}

// `hide` 是特殊标签：打在目录、文件或卷上，都按隐藏处理。
function hasHideTagOnPath(path) {
  return hasHideTag(manualTagsForDir(path));
}

function hasHideTagOnVolume(volumeId) {
  return Boolean(volumeId) && hasHideTag(volumeTagsCache.get(volumeId) || []);
}

function autoTagChip(tag) {
  return `<span class="tz-auto" title="自动标签：按目录的直接子项名识别（git / node / python 等），只读">${esc(tag)}</span>`;
}

function manualTagChip(tag, path) {
  return `<span class="tz-manual">${esc(tag)}<button type="button" class="tz-x" data-action="row-tag-remove" data-path="${esc(path)}" data-tag="${esc(tag)}" title="移除这个自定义标签">×</button></span>`;
}

/**
 * 本地行的 UFS 标签缓存：path → [tag…]。只缓存、不存储，
 * 权威数据在 /ufs/ 的 bundle 根节点上。渲染时先读缓存，异步查回来再补。
 */
const ufsLocalTagsByPath = new Map();

function ufsTagChipsHtml(tags) {
  if (!Array.isArray(tags) || !tags.length) return '';
  return tags
    .map((tag) => `<span class="tz-manual tz-ufs${tag === PUBLIC_TAG ? ' tz-public' : ''}" title="来自 /ufs/ 快照的标签（在 UFS 树页里改）">${esc(tag)}</span>`)
    .join('');
}

function ufsTagsSlotHtml(path) {
  return `<span class="ufs-tags-slot" data-ufs-tag-path="${esc(path)}">${ufsTagChipsHtml(ufsLocalTagsByPath.get(path))}</span>`;
}

// 行尾「+标签」后面接两个 UFS 入口（row-ufs-buttons.js）：标签区和 UFS 入口都是行内高频动作。
function dirTagsHtml(item) {
  if (!item || !item.dir) return '';
  const auto = Array.isArray(item.tags) ? item.tags : (lastDirAutoTags.get(item.path) || []);
  const manual = manualTagsForDir(item.path).filter((tag) => !auto.includes(tag));
  const chips = [
    ...auto.map((tag) => autoTagChip(tag)),
    ...manual.map((tag) => manualTagChip(tag, item.path)),
  ].join('');
  return `<span class="row-tags" data-tag-path="${esc(item.path)}" data-tag-kind="dir">${chips}${ufsTagsSlotHtml(item.path)}<button type="button" class="tz-add" data-action="row-tag-add" data-path="${esc(item.path)}" title="给这个目录加自定义标签（hide 可隐藏）">+标签</button>${rowUfsButtonsHtml(item)}</span>`;
}

// 文件行也支持手工标签；键与目录共用 fs:<path>，删除/新增都走同一套 annotations store。
function fileTagsHtml(item) {
  if (!item || item.dir || !item.path) return '';
  const chips = manualTagsForDir(item.path).map((tag) => manualTagChip(tag, item.path)).join('');
  return `<span class="row-tags" data-tag-path="${esc(item.path)}" data-tag-kind="file">${chips}${ufsTagsSlotHtml(item.path)}<button type="button" class="tz-add" data-action="row-tag-add" data-path="${esc(item.path)}" title="给这个文件加自定义标签（hide 可隐藏）">+标签</button>${rowUfsButtonsHtml(item)}</span>`;
}

function itemTagsHtml(item) {
  return item?.dir ? dirTagsHtml(item) : fileTagsHtml(item);
}

function refreshRowTags(path) {
  const auto = lastDirAutoTags.get(path) || [];
  document.querySelectorAll('.row-tags[data-tag-path]').forEach((node) => {
    if (node.dataset.tagPath !== path) return;
    node.outerHTML = node.dataset.tagKind === 'file'
      ? fileTagsHtml({ path })
      : dirTagsHtml({ dir: true, path, tags: auto });
  });
  // 重写后 UFS 那一格是空的，补回来（archive / public 存在 /ufs/ 的 bundle 根节点上）。
  void fillUfsTagsForRows([{ path }]);
}

/**
 * 本地行上的 UFS 标签：数据只存在 /ufs/ 的 bundle 根节点上，这里只读展示，
 * 不再往本地 annotations 里多存一份。按 bundleId 缓存 60 秒，写标签时清缓存。
 */
const UFS_TAG_CACHE_TTL = 60_000;
const ufsRootTagsCache = new Map();

async function ufsTagsForLocalItems(items) {
  let fs = getDataGroupFs();
  // 首屏渲染常常早于同步组连上：等一会儿再查，别把「还没连上」当成「没有标签」。
  if (!fs) fs = await waitForDataGroupFs(15000).catch(() => null);
  const connected = getConnectedFs();
  if (!fs || !connected?.fp) {
    console.warn('[ufs-tags] 数据组不可用', { fs: Boolean(fs), connected: Boolean(connected?.fp) });
    return null;
  }
  const index = await loadUfsBundleIndex(fs).catch((err) => {
    console.warn('[ufs-tags] UFS 索引读取失败', err);
    return null;
  });
  if (!index || !index.size) {
    console.warn('[ufs-tags] UFS 索引为空', { size: index?.size ?? null });
    return null;
  }
  const info = await localHostInfoFor().catch(() => null);
  const volumes = info?.volumes || {};
  const wanted = [];
  for (const item of items) {
    if (!item?.path) continue;
    const id = localBundleId(item.path, volumes);
    if (!id || !index.has(id)) continue;
    wanted.push({ path: item.path, id });
  }
  if (!wanted.length) {
    console.warn('[ufs-tags] 没有行对上 bundle id', {
      indexSize: index.size,
      volumeKeys: Object.keys(volumes),
      sampleIds: [...index.keys()].slice(0, 2),
      samplePaths: items.slice(0, 2).map((item) => item?.path),
    });
  }
  if (!wanted.length) return new Map();
  const tags = new Map();
  const limit = 6;
  let cursor = 0;
  const worker = async () => {
    while (cursor < wanted.length) {
      const row = wanted[cursor];
      cursor += 1;
      const cached = ufsRootTagsCache.get(row.id);
      if (cached && Date.now() - cached.at < UFS_TAG_CACHE_TTL) {
        if (cached.tags.length) tags.set(row.path, cached.tags);
        continue;
      }
      // eslint-disable-next-line no-await-in-loop -- 手写并发池
      const list = await readUfsTags(connected, row.id).then((map) => map.get('') || []).catch(() => []);
      ufsRootTagsCache.set(row.id, { tags: list, at: Date.now() });
      if (list.length) tags.set(row.path, list);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, wanted.length) }, worker));
  return tags;
}

/** 按缓存把当前 DOM 里的 slot 重填一遍：行被重渲染后也能立刻恢复。 */
function applyUfsTagSlots() {
  document.querySelectorAll('.ufs-tags-slot[data-ufs-tag-path]').forEach((slot) => {
    const path = slot.dataset.ufsTagPath;
    const list = ufsLocalTagsByPath.get(path);
    if (!list) return; // 还没查到过，保持空白，别把别处写进去的内容清掉
    slot.innerHTML = ufsTagChipsHtml(list);
  });
}

async function fillUfsTagsForRows(items) {
  const slots = Array.from(document.querySelectorAll('[data-ufs-tag-path]'));
  const paths = [...new Set([
    ...(Array.isArray(items) ? items.map((item) => item?.path).filter(Boolean) : []),
    ...slots.map((slot) => slot.dataset.ufsTagPath).filter(Boolean),
  ])];
  if (!paths.length) return;
  const tags = await ufsTagsForLocalItems(paths.map((path) => ({ path }))).catch((err) => {
    console.warn('[ufs-tags] 行标签查询失败', err);
    return null;
  });
  if (!tags) return;
  for (const path of paths) ufsLocalTagsByPath.set(path, tags.get(path) || []);
  // 重新取一次 DOM：查询期间列表可能已经重渲染过，往旧节点写会丢。
  applyUfsTagSlots();
}

// 同步组是异步连上的：连上后补一次，否则首屏那批行会一直空着。
if (typeof window !== 'undefined') {
  window.addEventListener('zb:host-disks-change', () => { void fillUfsTagsForRows(); });
}

function commitRowTag(path, value, kind = 'dir') {
  const store = getAnnotationStore();
  const tags = String(value || '').split(/[,，、]+/).map((tag) => tag.trim()).filter(Boolean).slice(0, 8);
  if (!store || !path || !tags.length) return;
  const key = dirTagKey(path);
  const descriptor = { kind, path, label: winBasename(path) || path };
  store.mutate((data) => {
    let next = rememberPath(data, key, descriptor);
    for (const tag of tags) next = addTag(next, key, tag);
    return next;
  });
  status(`已给「${descriptor.label}」加标签：${tags.join('、')}`);
  dirTagAnnoData = null;
  refreshRowTags(path);
  if (tags.some(isHideTag)) void render(current()).catch(showError);
  // 打标签也是「放进 /ufs/」的触发点：本地标签先落地，UFS 那边异步补，失败只提示不阻断。
  void syncTagsIntoUfs(path, tags, { dir: kind === 'dir' }).then((res) => {
    if (res?.ok === false) {
      status(`标签已保存到本地；${res.reason}，这条暂未写入 /ufs/`, true);
      return;
    }
    if (res?.created) status(`已放进 /ufs/${res.result.year}/ 并写入标签：${tags.join('、')}`);
  }).catch(() => {});
}

function removeRowTag(path, tag) {
  const store = getAnnotationStore();
  if (!store || !path || !tag) return;
  store.mutate((data) => removeTag(data, dirTagKey(path), tag));
  status(`已移除标签：${tag}`);
  dirTagAnnoData = null;
  refreshRowTags(path);
  if (isHideTag(tag)) void render(current()).catch(showError);
  // 这个对象已经在 /ufs/ 里就同步摘掉同一个标签；没归档过就什么都不用做。
  void removeTagsFromUfs(path, [tag]).catch(() => {});
}

/**
 * 批量打标签：把工具栏输入框里的标签一次加到所有勾选项上。
 * 与行内「+标签」用同一份 annotations store，一次 mutate 写完再重列一次目录。
 */
async function tagSelectedItems() {
  const input = $('selectionTagInput');
  const tags = String(input?.value || '').split(/[,，、]+/).map((tag) => tag.trim()).filter(Boolean).slice(0, 8);
  const items = selectedItems();
  if (!items.length) {
    status('没有选中项', true);
    return;
  }
  if (!tags.length) {
    status('先在输入框里填标签名，多个用逗号分隔', true);
    input?.focus();
    return;
  }
  const store = getAnnotationStore();
  if (!store) {
    status('标签存储还没就绪，等数据组同步后再试', true);
    return;
  }
  store.mutate((data) => {
    let next = data;
    for (const item of items) {
      const key = dirTagKey(item.path);
      next = rememberPath(next, key, {
        kind: item.dir ? 'dir' : 'file',
        path: item.path,
        label: item.name || winBasename(item.path) || item.path,
      });
      for (const tag of tags) next = addTag(next, key, tag);
    }
    return next;
  });
  if (input) input.value = '';
  dirTagAnnoData = null;
  const ufsTags = tags.filter((tag) => !isHideTag(tag));
  const fs = ufsTags.length ? getDataGroupFs() : null;
  if (ufsTags.length && !fs) {
    const reason = String(syncState()?.reason || '数据同步组未连接');
    status(`已给 ${items.length} 项加标签：${tags.join('、')}；${reason}，暂未写入 /ufs/`, true);
    if (current().kind === 'dir') await render(current());
    return;
  }
  // 每一项依次放进 /ufs/（没归档过的先建 bundle），逐项报进度，单项失败不影响其它项。
  let placed = 0;
  const failed = [];
  for (const item of items) {
    if (!fs) break;
    status(`正在放入 /ufs/ ${placed + failed.length + 1}/${items.length}：${item.name}…`);
    try {
      // eslint-disable-next-line no-await-in-loop -- 串行写入，进度要能看见
      const res = await syncTagsIntoUfs(item.path, ufsTags, { dir: Boolean(item.dir) });
      if (res?.ok === false) failed.push(`${item.name}：${res.reason}`);
      else placed += 1;
    } catch (err) {
      failed.push(`${item.name}：${err?.message || err}`);
    }
  }
  const head = `已给 ${items.length} 项加标签：${tags.join('、')}`;
  status(fs
    ? `${head}；已放进 /ufs/ ${placed} 项${failed.length ? `，${failed.length} 项失败：${failed[0]}` : ''}`
    : head, failed.length > 0);
  if (current().kind === 'dir') await render(current());
}

function openRowTagInput(button) {
  const host = button.closest('.row-tags');
  if (!host || host.querySelector('.row-tag-input')) return;
  button.classList.add('hidden');
  const input = document.createElement('input');
  input.className = 'row-tag-input';
  input.maxLength = 32;
  input.placeholder = '标签名，回车确认';
  input.autocomplete = 'off';
  host.appendChild(input);
  input.focus();
  const finish = (commit) => {
    if (!input.isConnected) return;
    const value = input.value;
    input.remove();
    button.classList.remove('hidden');
    if (commit) commitRowTag(host.dataset.tagPath, value, host.dataset.tagKind || 'dir');
  };
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      finish(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
}

// 选择集在清单页、目录行按钮、右键菜单里都可能变化；只刷新标签，
// 不重列目录，避免把删除勾选状态一并清掉。
function refreshManifestBadges() {
  for (const row of document.querySelectorAll('tr[data-path]')) {
    const name = row.querySelector('.file-name');
    if (!name) continue;
    name.querySelectorAll('.tag-sel').forEach((tag) => tag.remove());
    let slot = name.querySelector('.sel-state');
    if (!slot) {
      slot = document.createElement('span');
      slot.className = 'sel-state';
      name.prepend(slot);
    }
    const item = { path: row.dataset.path, dir: row.dataset.action === 'dir' };
    slot.innerHTML = manifestSelectionBadge(item);
    row.classList.toggle('sel-row', Boolean(slot.innerHTML));
    row.classList.toggle('sel-row-inherited', Boolean(name.querySelector('.sel-pill.inherited')));
  }
}

// 文件行的网络副本入口：「副本 N」进详情页看已有链接；「+ 副本」登记新引用。
function copyControls(item, withButton = true) {
  if (item.dir) return '';
  const refs = copyRefsFor(copyViewState(), item.path);
  const badge = copyBadgeSlotHtml(item, refs);
  if (!withButton) return badge;
  return `${badge}<button type="button" class="cr-add-btn" data-action="cr-add"
    data-path="${esc(item.path)}" data-name="${esc(item.name)}"
    title="给这个文件预留一个网络副本链接或远端路径">+ 副本</button>`;
}

// 早年把网络副本写在配置仓 /<appId>/file-copy-refs，副本视图会把它并进来显示，
// 于是「+ 副本」总说已有。2026-12-13 起副本只走数据组 /copies/，这份旧文件直接删：
// 先确认读得到（证明路径没写错），再用普通 unlink 交给 zen-fs-config 自己写墓碑。
let copyRefsMigrated = false;
async function migrateLegacyCopyRefs() {
  if (copyRefsMigrated) return;
  const repo = getConfigRepo();
  if (!repo) return;
  const legacyFs = repo.fullFS || repo.cachedFS;
  if (!legacyFs || typeof legacyFs.readFile !== 'function') return;
  const legacyPath = `/${repo.appId || 'dir-struct-gen'}${COPY_REFS_KEY}`;
  try {
    await legacyFs.readFile(legacyPath);
  } catch {
    copyRefsMigrated = true; // 没有旧文件，不用再试
    return;
  }
  if (typeof legacyFs.unlink !== 'function') return;
  copyRefsMigrated = true;
  try {
    await legacyFs.unlink(legacyPath);
    status('已删除旧的网络副本文件（file-copy-refs），副本只走 /copies/');
  } catch (err) {
    copyRefsMigrated = false;
    console.warn('删除旧 file-copy-refs 失败', err);
  }
}

// 数据组晚于首屏连上时，只替换行里的副本槽；不重列目录，避免清掉勾选和表单。
function refreshCopyBadges() {
  const copies = copyViewState();
  for (const slot of document.querySelectorAll('.copy-badge-slot[data-copy-badge-path]')) {
    const item = {
      path: slot.dataset.copyBadgePath,
      name: slot.dataset.copyBadgeName,
      dir: false,
      size: Number(slot.dataset.copyBadgeSize) || 0,
      mtime: Number(slot.dataset.copyBadgeMtime) || 0,
    };
    slot.innerHTML = copyBadgeHtml(item, copyRefsFor(copies, item.path));
  }
  if (current()?.kind === 'file-detail') render(current()).catch(() => {});
}

// ---- 副本：只有一个入口 /copies/ ----
// 引用层（selection.json 的 copies 段）只读兼容：新登记一律写 /copies/ 的副本记录，
// 页面徽标、文件列表投影都从 /copies/ 派生，不再往旧字段里写。

/** 「+ 副本」弹窗里选中的 UFS 快照：value → 节点信息，等表单真正保存时再写副本账。 */
const ufsPickCache = new Map();

/** bundle 首行 source → 副本目标（哪块卷、基准目录）。对不上卷返回 null。 */
async function bundleTargetBase(meta) {
  const source = meta?.source;
  if (!source) return null;
  if (source.kind === 'volume' && source.volumeId) {
    return { targetId: `vol:${source.volumeId}`, targetKind: 'volume', rel: String(source.rel || '') };
  }
  if (source.kind === 'local' && source.path) {
    const mapped = await localVolumeForPath(source.path).catch(() => null);
    if (!mapped) return null;
    const prefix = String(source.rel || '').trim();
    return {
      targetId: `vol:${mapped.volumeId}`,
      targetKind: 'volume',
      rel: prefix ? `${mapped.rel}/${prefix}` : mapped.rel,
    };
  }
  return null;
}

function remotePathUnder(baseRel, rel) {
  return [baseRel, rel]
    .map((part) => String(part ?? '').trim())
    .filter((part) => part !== '')
    .join('/');
}

/** 本机文件 → 卷内身份（fileKey 与相对路径）；对不上卷返回 null。 */
async function fileKeyForLocalPath(path) {
  const local = await localVolumeForPath(path).catch(() => null);
  if (!local) return null;
  const source = { kind: 'volume', volumeId: local.volumeId, rel: local.rel };
  // 键一律由构造器拼：rel 本身就是这个文件的卷内路径，所以节点 rel 传空。
  return { fileKey: fileKeyFromSource(source, ''), volumeId: local.volumeId, rel: local.rel };
}

/** 现算本机文件的 SHA-256（只读本地，不碰远端）。 */
async function localHashOf(path) {
  const stat = await hashUfsFile(path, { hash: true }).catch(() => null);
  return { hash: String(stat?.hash || '').trim(), size: Number(stat?.size) || 0 };
}

/** 一条 UFS 引用 → 目标卷与远端路径（快照没缓存时现读 bundle 首行与节点）。 */
async function ufsTargetForRef(value) {
  const parsed = parseUfsRef(String(value || ''));
  if (!parsed) return null;
  const pick = ufsPickCache.get(String(value || ''));
  let meta = pick?.bundleMeta || null;
  const rel = String(pick?.rel || parsed.rel || '');
  let hash = String(pick?.hash || '').trim();
  let size = Number(pick?.size) || 0;
  if (!meta) {
    const fs = getDataGroupFs() || getConnectedFs()?.fp;
    if (!fs) return null;
    meta = await readUfsBundleMeta(fs, parsed.bundlePath).catch(() => null);
    if (!meta) return null;
    if (!hash) {
      const { nodes } = await readUfsBundle(fs, parsed.bundlePath).catch(() => ({ nodes: [] }));
      const node = (Array.isArray(nodes) ? nodes : []).find((item) => item?.type === 'file' && item.rel === rel);
      hash = String(node?.hash || '').trim();
      size = Number(node?.size) || 0;
    }
  }
  const base = await bundleTargetBase(meta);
  if (!base) return null;
  return { targetId: base.targetId, targetKind: base.targetKind, remotePath: remotePathUnder(base.rel, rel), hash, size };
}

/** 写一条绑定副本，然后刷新视图与文件列表投影。 */
async function commitBoundRecord(record) {
  const connected = getConnectedFs();
  if (!connected?.fp) return { ok: false, reason: '数据同步组未连接' };
  try {
    await appendCopyRecords(connected, { targetId: record.targetId, records: [record], host: 'pc' });
  } catch (err) {
    return { ok: false, reason: `副本账写入失败：${err?.message || err}` };
  }
  await refreshCopyView();
  refreshCopyBadges();
  let tail = '';
  try {
    const result = await patchCopyRefs(copyViewState());
    tail = result?.reason ? `；文件列表未更新（${result.reason}）` : ` · 回写 ${result?.patched || 0} 份文件列表片`;
  } catch (err) {
    tail = `；文件列表回写失败：${err?.message || err}`;
  }
  return { ok: true, tail };
}

/**
 * UFS 目录批量挂副本：把「快照里已有同名文件」绑成本机文件的副本。
 *
 * 绑定就是把远端那份认到本地这份头上，所以记录就是一条普通副本记录：fileKey 是本机文件、
 * contentHash 是这份文件的 hash（远端跟它同一份内容）、status = skipped（远端已有）。
 * 只多 `declared: true` + `source: 'ufs'` 两个标记。引用层不再写。
 */
async function saveUfsCopyRefs(rows, bundleLabel = '', bundleMeta = null) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) {
    status('没有可加入的项');
    return;
  }
  const connected = getConnectedFs();
  if (!connected?.fp) {
    status('数据同步组未连接，副本写不进副本账', true);
    return;
  }
  const base = await bundleTargetBase(bundleMeta);
  if (!base) {
    status('这份 UFS 快照对不上卷，记不成副本', true);
    return;
  }
  const records = [];
  let skipped = 0;
  for (let index = 0; index < list.length; index += 1) {
    const row = list[index];
    const key = await fileKeyForLocalPath(row.localPath);
    if (!key) { skipped += 1; continue; }
    let hash = String(row.hash || row.node?.hash || '').trim();
    if (!hash) {
      if (list.length > 1) status(`正在算 hash ${index + 1}/${list.length}：${row.localName}`);
      hash = (await localHashOf(row.localPath)).hash;
    }
    const record = makeBoundCopyRecord({
      fileKey: key.fileKey,
      contentHash: hash,
      targetId: base.targetId,
      targetKind: base.targetKind,
      remotePath: remotePathUnder(base.rel, row.rel),
      size: row.node?.size ?? row.localSize,
      publishedAt: Date.now(),
      source: 'ufs',
    });
    if (!record) { skipped += 1; continue; }
    const prior = copyViewIndex()?.byRemote?.get(`${record.targetId}\u0000${record.remotePath}`);
    if (prior && prior.fileKey === record.fileKey && (prior.status === 'active' || prior.status === 'skipped')) {
      skipped += 1;
      continue;
    }
    records.push(record);
  }
  if (!records.length) {
    status(`没有可登记的副本（跳过 ${skipped} 条：算不出 hash 或对不上卷）`, true);
    return;
  }
  try {
    await appendCopyRecords(connected, { targetId: base.targetId, records, host: 'pc' });
  } catch (err) {
    status(`副本账写入失败：${err?.message || err}`, true);
    return;
  }
  await refreshCopyView();
  refreshCopyBadges();
  let tail = '';
  try {
    const result = await patchCopyRefs(copyViewState());
    tail = result?.reason ? `；文件列表未更新（${result.reason}）` : ` · 回写 ${result?.patched || 0} 份文件列表片`;
  } catch (err) {
    tail = `；文件列表回写失败：${err?.message || err}`;
  }
  status(`已绑定 ${records.length} 条副本${skipped ? `，跳过 ${skipped} 条` : ''}${tail}`);
}

/** 「+ 副本」表单保存 / 「UFS 同名副本」单文件：都走这里写一条副本记录。 */
async function saveCopyRefRecord({ path, ref } = {}) {
  const connected = getConnectedFs();
  if (!connected?.fp) return { ok: false, reason: '数据同步组未连接' };
  const key = await fileKeyForLocalPath(path);
  if (!key) return { ok: false, reason: '这个路径对不上本机卷（zip 路径或盘未挂载）' };
  const kind = String(ref?.kind || '');
  let target = null;
  let hash = String(ref?.hash || '').trim();
  let size = 0;
  if (kind === 'ufs') {
    const hit = await ufsTargetForRef(ref?.value);
    if (!hit) return { ok: false, reason: '这份 UFS 快照对不上卷，记不成副本' };
    target = hit;
    hash = hash || hit.hash;
    size = hit.size;
  } else {
    target = remoteTargetForRef(ref);
    if (!target) return { ok: false, reason: '这条引用对不上已登记的卷 / 网盘，记不成副本' };
  }
  if (!hash) {
    const stat = await localHashOf(path);
    hash = stat.hash;
    size = size || stat.size;
  }
  const record = makeBoundCopyRecord({
    fileKey: key.fileKey,
    contentHash: hash,
    targetId: target.targetId,
    targetKind: target.targetKind,
    remotePath: target.remotePath,
    size,
    publishedAt: Date.now(),
    source: kind === 'ufs' ? 'ufs' : 'manual',
    locator: target.locator,
    share: target.share,
  });
  if (!record) return { ok: false, reason: '算不出这份文件的内容 hash，没法登记副本' };
  ufsPickCache.delete(String(ref?.value || ''));
  const result = await commitBoundRecord(record);
  return result;
}

/** 从副本账里撤一条：追加同 id、status=deleted 的记录，后写的时间让它生效。 */
async function removeCopyRefRecord({ id } = {}) {
  const connected = getConnectedFs();
  if (!connected?.fp) return { ok: false, reason: '数据同步组未连接' };
  const prior = copyViewIndex()?.byId?.get(String(id || ''));
  if (!prior) return { ok: false, reason: '副本账里没有这条记录' };
  const tomb = { ...prior, status: 'deleted', verifiedAt: Date.now(), publishedAt: Date.now() };
  try {
    await appendCopyRecords(connected, { targetId: prior.targetId, records: [tomb], host: 'pc' });
  } catch (err) {
    return { ok: false, reason: `副本账写入失败：${err?.message || err}` };
  }
  await refreshCopyView();
  refreshCopyBadges();
  await patchCopyRefs(copyViewState()).catch(() => {});
  return { ok: true };
}

/** 「+ 副本」弹窗里的「从 UFS 选同名文件」：填好路径后挑一份快照，回填 kind/value。 */
async function openUfsCopyPickerForForm() {
  const path = String($('copyRefPath')?.value || '').trim();
  if (!path) {
    status('先填要登记副本的文件路径', true);
    return;
  }
  let size = null;
  try {
    const stat = await hashUfsFile(path, { hash: false });
    size = Number(stat?.size) || null;
  } catch { /* 文件不可读时不比大小，只按名字挑 */ }
  const opened = await openUfsPickFile({
    fileName: winBasename(path) || path,
    fileSize: size,
    onPick: (pick) => {
      // 只在表单真正保存时才写副本账：用户取消弹窗不该留下一条没有引用的记录。
      ufsPickCache.set(pick.value, {
        rel: pick.rel,
        hash: pick.hash || '',
        size: Number(pick.node?.size) || 0,
        bundleMeta: pick.bundleMeta || null,
      });
      const kind = $('copyRefKind');
      if (kind) kind.value = 'ufs';
      const value = $('copyRefValue');
      if (value) value.value = pick.value;
      const hashInput = $('copyRefHash');
      if (hashInput) hashInput.value = pick.hash || '';
      const label = $('copyRefLabel');
      if (label && !label.value.trim()) label.value = pick.label;
      const note = $('copyRefNote');
      if (note && !note.value.trim()) {
        note.value = pick.sameSize
          ? (pick.hash ? 'UFS 快照（已记录内容 hash）' : 'UFS 快照（该节点未算 hash）')
          : 'UFS 快照记录的大小与本机不一致';
      }
      status(pick.sameSize
        ? `已选 UFS 快照：${pick.value}`
        : `已选 UFS 快照：${pick.value}（大小不一致，请自行确认）`);
    },
  });
  if (!opened?.ok) status(`打开 UFS 选择器失败：${opened?.reason || '未知原因'}`, true);
}

/** 目录页工具栏的「UFS 同名副本…」：按本层同名批量挂快照引用。 */
async function openUfsDirCopies() {
  const target = current();
  if (target?.kind !== 'dir' || !target.path) {
    status('只有本地目录页能按名字批量挂 UFS 副本', true);
    return;
  }
  const dir = target.path;
  let items = [];
  try {
    const data = await api(`/api/list?path=${encodeURIComponent(dir)}`);
    items = Array.isArray(data?.items) ? data.items : [];
  } catch (err) {
    status(`读取当前目录失败：${err.message}`, true);
    return;
  }
  // 已经挂过的 value 在预览里标「已有」并默认不勾，重复点不会堆一堆同样的引用。
  const existingValues = new Set();
  for (const item of items) {
    if (item?.dir || !item?.path) continue;
    for (const ref of copyRefsFor(copyViewState(), item.path)) {
      if (ref?.kind === 'ufs' && ref.value) existingValues.add(ref.value);
    }
  }
  const opened = await openUfsPickDir({
    localDir: dir,
    existingValues,
    onApply: (payload) => {
      void saveUfsCopyRefs(payload.rows, payload.bundleLabel, payload.bundleMeta || null);
    },
  });
  if (!opened?.ok) status(`打开 UFS 选择器失败：${opened?.reason || '未知原因'}`, true);
}
// 每个目录/文件项都带一个「⋯」：低频操作（隐藏、目录清单、副本、+ufs、打开位置、
// 查看详情）只放在菜单里，行内只留打开、文件列表与删除。菜单选项见 rowMenuItems。
function rowMenuButton(item) {
  return `<button type="button" class="row-menu-btn" data-action="row-menu"
    data-name="${esc(item.name)}" data-dir="${item.dir ? '1' : ''}"
    aria-label="${esc(item.name)} 的更多操作" title="更多操作">⋯</button>`;
}

function status(text, bad = false) {
  $('statusText').textContent = text;
  document.querySelector('.status-dot').classList.toggle('bad', bad);
}

async function api(url, options = {}) {
  const headers = { ...authHeaders(), ...(options.headers || {}) };
  if (options.body) headers['Content-Type'] = 'application/json';
  const response = await fetch(apiUrl(url), {
    ...options,
    headers,
    credentials: AUTH_MODE ? 'same-origin' : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || `HTTP ${response.status}`);
    error.status = response.status;
    if (response.status === 401 && AUTH_MODE) {
      error.name = 'AuthRequired';
      showLogin(data.error === 'guest disabled' ? '该站点禁止游客访问，请登录' : '登录状态已失效，请重新登录');
    }
    throw error;
  }
  return data;
}

// 分片快照接本机 /api/shard-cache：命中时只读上次之后新增的片。
// 失败一律当「没有快照」，由 readCopyRecords 退回全量读，不影响正确性。
setCopiesSnapshotAdapter({
  async load(key) {
    const data = await api(`/api/shard-cache?key=${encodeURIComponent(key)}`).catch(() => null);
    return data?.value || null;
  },
  async save(key, value) {
    await api('/api/shard-cache', { method: 'POST', body: JSON.stringify({ key, value }) }).catch(() => null);
  },
});

// 扫描任务用一条 NDJSON 长连接：进度与最终结果逐行到，避免等一个整包 JSON。
async function apiNdjson(url, { signal, onEvent } = {}) {
  const response = await fetch(apiUrl(url), {
    headers: authHeaders(),
    signal,
    credentials: AUTH_MODE ? 'same-origin' : undefined,
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const error = new Error(data.error || `HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  if (!response.body) throw new Error('浏览器不支持流式响应');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const emit = (line) => {
    const text = line.trim();
    if (!text) return;
    let event;
    try { event = JSON.parse(text); } catch { return; }
    if (typeof onEvent === 'function') onEvent(event);
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) emit(line);
  }
  buffer += decoder.decode();
  if (buffer) emit(buffer);
}

/** POST 版 NDJSON：UFS 目录采集要一次请求扫完整棵子树。 */
async function apiPostNdjson(url, body, { signal, onEvent } = {}) {
  const response = await fetch(apiUrl(url), {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
    signal,
    credentials: AUTH_MODE ? 'same-origin' : undefined,
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const error = new Error(data.error || `HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  if (!response.body) throw new Error('浏览器不支持流式响应');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const emit = (line) => {
    const text = line.trim();
    if (!text) return;
    let event;
    try { event = JSON.parse(text); } catch { return; }
    if (typeof onEvent === 'function') onEvent(event);
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) emit(line);
  }
  buffer += decoder.decode();
  if (buffer) emit(buffer);
}

function current() {
  return state.target;
}

// 位置是唯一事实源：URL hash 决定刷新后回到哪里，history.state 携带完整 target。
function syncLocation(push) {
  const hash = encodeLocation({
    t: compactTarget(state.target),
    view: viewMode,
    enc: FEATURES.encoding ? $('encoding')?.value : undefined,
  });
  const payload = {
    index: state.index,
    depth: state.depth,
    target: state.target,
    sig: hash,
  };
  if (push) history.pushState(payload, '', hash);
  else history.replaceState(payload, '', hash);
}

function updateNavButtons() {
  $('back').disabled = state.index <= 0;
  $('forward').disabled = state.index >= state.depth;
}

function navigate(target, push = true) {
  // 选中目录后马上进入它（或它的子目录）时，扫描继续跑并持续回填；
  // 只有离开这棵正在扫描的树才取消任务，避免白扫。
  const keepScan = target?.kind === 'dir'
    && activeDirSizeJob?.roots?.some((root) => pathWithin(target.path, root));
  if (!keepScan) cancelActiveDirSizeScan(true);
  state.target = target;
  if (push) {
    state.index += 1;
    state.depth = state.index;
  }
  syncLocation(push);
  updateNavButtons();
  render(target);
}

function applyEncoding(value) {
  const select = $('encoding');
  if (!select || !FEATURES.encoding) return;
  if (typeof value === 'string' && Array.from(select.options).some((option) => option.value === value)) {
    select.value = value;
  }
}

function absFromFsUrl(pathname) {
  try {
    const stripped = BASE && pathname.startsWith(`${BASE}/`) ? pathname.slice(BASE.length) : pathname;
    if (!stripped.startsWith('/fs/')) return null;
    const pieces = stripped.replace(/^\/fs\//, '').split('/').filter(Boolean).map(decodeURIComponent);
    if (!pieces.length) return null;
    if (POSIX) return `/${pieces.join('/')}`;
    const letter = pieces.shift();
    if (!letter || !/^[A-Za-z]$/.test(letter)) return null;
    return `${letter}:\\${pieces.join('\\')}`;
  } catch {
    return null;
  }
}

// 从 URL 快照重建目标。zip 会话在服务端内存中，必须重新取一次条目树。
async function buildTarget(snap) {
  if (!snap || snap.k !== 'zip' || typeof snap.i !== 'string') {
    const target = localTargetFromCompact(snap);
    if (target.kind === 'preview' && !target.url) target.url = localToUrl(target.path);
    return target;
  }
  const data = await api(`/api/zip/tree?id=${encodeURIComponent(snap.i)}`).catch(() => null);
  if (!data) return { kind: 'dir', path: snap.d || winDirname(snap.p || '') };
  return {
    kind: 'zip',
    id: snap.i,
    zipName: snap.n || winBasename(data.path || snap.p || 'zip'),
    zipDir: snap.d || winDirname(data.path),
    zipPath: data.path || snap.p,
    entries: data.entries,
    current: snap.c || `/zip/${snap.i}/`,
  };
}

async function restore() {
  const snap = decodeLocation(location.hash);
  viewMode = snap?.view === 'thumbs' ? 'thumbs' : 'list';
  applyEncoding(snap?.enc);

  const saved = history.state;
  const reusable = saved && saved.sig === location.hash && saved.target;
  let target = reusable ? saved.target : await buildTarget(snap?.t);
  if (reusable) {
    state.index = Number(saved.index) || 0;
    state.depth = Math.max(Number(saved.depth) || 0, state.index);
  } else {
    state.index = 0;
    state.depth = 0;
  }

  let expired = false;
  if (target.kind === 'zip') {
    const data = await api(`/api/zip/tree?id=${encodeURIComponent(target.id)}`).catch(() => null);
    if (!data) {
      expired = true;
      target = { kind: 'dir', path: target.zipDir || winDirname(target.zipPath || '') };
    } else {
      target = { ...target, entries: data.entries, zipPath: data.path || target.zipPath };
    }
  }

  state.target = target;
  syncLocation(false);
  updateNavButtons();
  await render(target);
  if (expired) status('压缩包会话已失效（服务重启或超时），已返回所在目录，请重新打开', true);
}

function showError(err) {
  status(err.message || String(err), true);
  stage.classList.remove('list-mode');
  stage.innerHTML = `<div class="error-box"><strong>加载失败</strong><br>${esc(err.message || err)}</div>`;
}

function localToUrl(abs) {
  const value = String(abs || '');
  if (POSIX) {
    if (!value || value === '/') return `${BASE}/fs/`;
    const parts = value.replace(/^\/+/, '').split('/').filter(Boolean).map(encodeURIComponent);
    return `${BASE}/fs/${parts.join('/')}`;
  }
  const match = /^([A-Za-z]):\\(.*)$/.exec(value);
  if (!match) return '#';
  const parts = match[2] ? match[2].split('\\').filter(Boolean).map(encodeURIComponent) : [];
  return `${BASE}/fs/${match[1].toUpperCase()}/${parts.join('/')}`;
}

function zipToUrl(id, entryPath) {
  const parts = entryPath.split('/').filter(Boolean).map(encodeURIComponent);
  return `/zip/${id}/${parts.join('/')}`;
}

function appendPathCrumbs(parts, abs) {
  if (POSIX) {
    const segments = String(abs || '').split('/').filter(Boolean);
    if (!segments.length) return;
    let acc = '';
    for (const segment of segments) {
      acc = `${acc}/${segment}`;
      parts.push({ label: segment, target: { kind: 'dir', path: acc } });
    }
    return;
  }
  const match = /^([A-Za-z]):\\(.*)$/.exec(abs || '');
  if (!match) return;
  let acc = `${match[1]}:\\`;
  parts.push({ label: `${match[1]}:`, target: { kind: 'dir', path: acc } });
  for (const segment of match[2].split('\\').filter(Boolean)) {
    acc = acc.endsWith('\\') ? `${acc}${segment}` : `${acc}\\${segment}`;
    parts.push({ label: segment, target: { kind: 'dir', path: acc } });
  }
}

/** bundle 路径 → 面包屑上显示的名字（文件名去掉 .jsonl）。 */
function ufsNodeBundleLabel(path) {
  const base = String(path || '').split('/').filter(Boolean).pop() || '';
  return base.replace(/\.jsonl$/i, '') || '快照';
}

function renderCrumbs(target) {
  crumbTargets = [];
  const rootLabel = LABELS.root || '此电脑';
  const parts = [{ label: rootLabel, target: { kind: 'drives' } }];

  if (target.kind === 'hd') {
    // 目录树只有一个入口：主机磁盘管理页里的「按树看」，所以面包屑也从那一页下来。
    parts.push({ label: '主机磁盘管理', target: { kind: 'host-disks' } });
    for (const part of hdCrumbParts) parts.push({ label: part.label, target: { kind: 'hd', path: part.path } });
  } else if (target.kind === 'tags') {
    parts.push({ label: '标签视图' });
  } else if (target.kind === 'tier') {
    parts.push({ label: '分层存储' });
  } else if (target.kind === 'retire') {
    // 退役页是从看板拆出来的，面包屑保留这条来路，点一下就能回去对照。
    parts.push({ label: '分层存储', target: { kind: 'tier', path: '/' } });
    parts.push({ label: '原版退役' });
  } else if (target.kind === 'tier-config') {
    parts.push({ label: '分层配置' });
  } else if (target.kind === 'layout') {
    parts.push({ label: '分层落点' });
  } else if (target.kind === 'host-disks') {
    parts.push({ label: '分层配置', target: { kind: 'tier-config' } });
    parts.push({ label: '主机磁盘管理' });
  } else if (target.kind === 'hd-disks') {
    // 磁盘页是从主机磁盘管理里拆出来的：面包屑留着这条来路，点一下就能回去对照。
    parts.push({ label: '分层配置', target: { kind: 'tier-config' } });
    parts.push({ label: '主机磁盘管理', target: { kind: 'host-disks' } });
    parts.push({ label: '磁盘' });
  } else if (target.kind === 'host-panel') {
    // 面板页（原弹窗）也是从主机磁盘管理页拐进来的，来路同一套。
    parts.push({ label: '分层配置', target: { kind: 'tier-config' } });
    parts.push({ label: '主机磁盘管理', target: { kind: 'host-disks' } });
    parts.push({ label: '主机磁盘' });
  } else if (target.kind === 'net-index') {
    // 网盘远端索引是从「此电脑」的网盘卡片点进来的，面包屑留这条来路。
    parts.push({ label: `网盘 · ${String(target.dir || '')} · 远端索引` });
  } else if (target.kind === 'ufs') {
    parts.push({ label: 'UFS 虚拟网盘', target: { kind: 'ufs', path: UFS_ROOT } });
    const structTarget = parseStructPath(target.path || '');
    if (structTarget.view === 'root') {
      parts.push({ label: '结构清单' });
    } else if (structTarget.view === 'dir') {
      parts.push({ label: '结构清单', target: { kind: 'ufs', path: STRUCT_ROOT } });
      const known = (ufsStructView?.volumes || []).find((item) => String(item.volumeId).toLowerCase() === String(structTarget.volumeId).toLowerCase());
      parts.push({
        label: known ? structVolumeLabel(known) : structTarget.volumeId,
        target: { kind: 'ufs', path: structPath(structTarget.volumeId) },
      });
      for (let i = 0; i < structTarget.segments.length; i += 1) {
        parts.push({
          label: structTarget.segments[i],
          target: { kind: 'ufs', path: structPath(structTarget.volumeId, structTarget.segments.slice(0, i + 1).join('/')) },
        });
      }
    } else {
      const year = /^\/ufs\/(\d{4})/.exec(target.path || '')?.[1];
      if (year) parts.push({ label: year });
    }
  } else if (target.kind === 'ufs-tree') {
    parts.push({ label: 'UFS 虚拟网盘', target: { kind: 'ufs', path: UFS_ROOT } });
    const year = /^\/ufs\/(\d{4})/.exec(target.path || '')?.[1];
    if (year) parts.push({ label: year, target: { kind: 'ufs', path: ufsYearPath(year) } });
    if (ufsTreeView?.meta?.name) parts.push({ label: ufsTreeView.meta.name });
  } else if (target.kind === 'ufs-node') {
    parts.push({ label: 'UFS 虚拟网盘', target: { kind: 'ufs', path: UFS_ROOT } });
    const year = /^\/ufs\/(\d{4})/.exec(target.path || '')?.[1];
    if (year) parts.push({ label: year, target: { kind: 'ufs', path: ufsYearPath(year) } });
    parts.push({ label: ufsNodeBundleLabel(target.path), target: { kind: 'ufs-tree', path: target.path } });
    parts.push({ label: target.name || winBasename(target.rel || '') });
  } else if (target.kind === 'dir' || (target.kind === 'preview' && target.scope === 'local')) {
    appendPathCrumbs(parts, target.kind === 'dir' ? target.path : target.dir);
    if (target.kind === 'preview') parts.push({ label: target.label });
  } else if (target.kind === 'file-detail') {
    appendPathCrumbs(parts, target.dir || winDirname(target.path));
    parts.push({ label: target.name || winBasename(target.path) });
  } else if (target.kind === 'zip') {
    appendPathCrumbs(parts, target.zipDir);
    parts.push({ label: target.zipName, target: { kind: 'dir', path: target.zipDir } });
    const currentUrl = (target.current || `/zip/${target.id}/`).split('?')[0];
    const entry = decodeURIComponent(currentUrl.replace(`/zip/${target.id}/`, '')).replace(/\/$/, '');
    if (entry) parts.push({ label: entry });
  }

  crumbs.innerHTML = parts.map((part, index) => {
    crumbTargets.push(part.target || null);
    const isCurrent = index === parts.length - 1;
    const label = esc(part.label);
    const node = part.target
      ? `<span class="crumb${isCurrent ? ' current' : ''}" data-action="crumb" data-index="${index}">${label}</span>`
      : `<span class="crumb current">${label}</span>`;
    return `${index ? '<span class="crumb-sep">/</span>' : ''}${node}`;
  }).join('');
  const modeLabels = {
    zip: '压缩包内',
    preview: '文件预览',
    'file-detail': '文件详情',
    hd: '按树看',
    tags: '标签视图',
    tier: '分层存储',
    'tier-config': '分层配置',
    'host-disks': '主机磁盘管理',
    'host-panel': '主机磁盘',
    'ufs-node': '快照文件详情',
    'hd-disks': '磁盘',
    'net-index': '网盘远端索引',
  };
  $('mode').textContent = modeLabels[target.kind]
    || ((target.kind === 'ufs' || target.kind === 'ufs-tree') ? 'UFS 虚拟网盘' : (LABELS.mode || '本地磁盘'));
  const label = parts[parts.length - 1].label;
  const siteTitle = HOST.siteTitle || '文件浏览器';
  document.title = label === rootLabel ? siteTitle : `${label} · ${siteTitle}`;
}

/** 本机卷身份（/api/hostinfo）：读一次缓存 30s，避免每次进「此电脑」都重新跑 vol / fsutil 探测。 */
let localHostCache = { at: 0, value: null };
async function localHostInfoFor(ttl = 30000) {
  if (localHostCache.value && Date.now() - localHostCache.at < ttl) return localHostCache.value;
  try {
    const info = await fetchLocalHostInfo();
    localHostCache = { at: Date.now(), value: info };
    return info;
  } catch {
    // 读不到（兼容层没有 /api/hostinfo）时沿用上次结果；一次都没有就返回 null，磁盘列表照常显示。
    return localHostCache.value;
  }
}

// 标签视图：只认手动标签（annotations），列出带选中标签的目录。
// 本机目录可逐级展开（/api/list），zip 内目录直接跳转打开压缩包。
const TAG_VIEW_LIMIT = 300;
const tagExpandState = new Map();
// 标签云过滤输入框的值（只用于收窄标签云，不进 hash）；tagViewFocus 用于回车选中后把焦点还回输入框。
let tagViewQuery = '';
let tagViewFocus = false;

function tagCloudChipsHtml(counts, selection, query) {
  const visible = filterTagCounts(counts, query);
  if (!counts.length) return '<span class="tv-empty-inline">还没有标签</span>';
  if (!visible.length) return `<span class="tv-empty-inline">没有匹配「${esc(query)}」的标签</span>`;
  return visible.map((item) => {
    const active = selection.tags.includes(item.tag);
    return `<button type="button" class="tv-cloud-chip${active ? ' active' : ''}" data-action="tags-pick" data-tag="${esc(item.tag)}">${esc(item.tag)} <span>${item.count}</span></button>`;
  }).join('');
}

function tagViewSelection(target) {
  return {
    tags: Array.isArray(target?.tags) ? target.tags.filter(Boolean) : [],
    mode: target?.mode === 'or' ? 'or' : 'and',
  };
}

function tagViewSnapshot() {
  const store = getAnnotationStore();
  return store ? store.snapshot() : { tags: {}, paths: {} };
}

function tvChipHtml(tag, key) {
  return `<span class="tv-chip">${esc(tag)}<button type="button" data-action="tags-remove" data-key="${esc(key)}" data-tag="${esc(tag)}" title="移除这个标签">×</button></span>`;
}

function tvArrow(key, open, canExpand) {
  if (!canExpand) return '<span class="tv-arrow tv-arrow-gap"></span>';
  return `<button type="button" class="tv-arrow${open ? ' open' : ''}" data-action="tags-expand" data-key="${esc(key)}" title="${open ? '收起' : '展开这个目录'}">${open ? '▾' : '▸'}</button>`;
}

/** 当前缓存里的「卷 ID → 盘符」映射，供标签行拼本机路径（同步）。 */
function volumeLettersFromCache() {
  const info = localHostCache.value;
  const out = {};
  for (const [letter, id] of Object.entries(info?.volumes || {})) {
    if (id) out[id] = String(letter);
  }
  return out;
}

/** 标签视图行里的副本数徽标：有本机路径才算，槽位供 refreshCopyBadges() 后续回填。 */
function tvCopyBadgeHtml({ path = '', vkey = '', name = '', size = 0 }) {
  const local = rowLocalPath({ path, vkey }, volumeLettersFromCache());
  if (!local) return '';
  const item = { path: local, name: name || winBasename(local), dir: false, size: Number(size) || 0 };
  return copyBadgeSlotHtml(item, copyRefsFor(copyViewState(), local));
}

function tvChildrenHtml(key, depth) {
  const expand = tagExpandState.get(key);
  if (!expand) return '';
  if (expand.loading && !expand.items) return `<div class="tv-children"><div class="tv-empty">正在读取…</div></div>`;
  if (expand.error) return `<div class="tv-children"><div class="tv-empty tv-error">${esc(expand.error)}</div></div>`;
  const items = expand.items || [];
  if (!items.length) return `<div class="tv-children"><div class="tv-empty">空目录</div></div>`;
  const data = tagViewSnapshot();
  return `<div class="tv-children">${items.map((item) => tvChildRowHtml(item, depth, data)).join('')}</div>`;
}

/** 子行/压缩包行的两个定位按钮：所在目录 + 资源管理器。 */
function tvRowActsHtml({ path = '', vkey = '', name = '', isDir = false }) {
  return `<span class="tv-row-acts">
    <button type="button" class="tv-act" data-action="tv-open-dir" data-path="${esc(path)}" data-vkey="${esc(vkey)}" title="在浏览器里打开「${esc(name)}」所在的目录">所在目录</button>
    ${FEATURES.explorer ? `<button type="button" class="tv-act" data-action="tv-open-explorer" data-path="${esc(path)}" data-vkey="${esc(vkey)}" title="${isDir ? '在资源管理器中打开这个目录' : '在资源管理器中定位这个文件'}">资源管理器</button>` : ''}
  </span>`;
}

function tvChildRowHtml(item, depth, data) {
  const expand = tagExpandState.get(item.key);
  const open = Boolean(expand?.open);
  const tags = item.dir && !String(item.key).startsWith('vol:')
    ? (data?.tags?.[keyForTarget({ kind: 'dir', path: item.path })] || [])
    : [];
  const action = item.dir
    ? `data-action="tags-expand" data-key="${esc(item.key)}"`
    : '';
  // 子行定位：卷树行的 path 只是卷内相对路径，真正的本机路径点的时候才换。
  const isVol = String(item.key || '').startsWith('vol:');
  const rowActs = tvRowActsHtml({
    path: item.path || '',
    vkey: isVol ? item.key : '',
    name: item.name,
    isDir: Boolean(item.dir),
  });
  return `<div class="tv-node">
    <div class="tv-row tv-child${open ? ' open' : ''}" ${action} style="--tv-depth:${depth}">
      ${tvArrow(item.key, open, Boolean(item.dir))}
      <span class="icon ${item.dir ? 'icon-dir' : 'icon-file'}"></span>
      <span class="tv-name">${esc(item.name)}</span>
      ${item.dir ? '' : `<span class="tv-meta">${esc(formatSize(item.size))}</span>`}
      ${item.dir ? '' : tvCopyBadgeHtml({ path: item.path, vkey: isVol ? item.key : '', name: item.name, size: item.size })}
      <span class="tv-tags">${tags.map((tag) => tvChipHtml(tag, item.key)).join('')}</span>
      ${rowActs}
    </div>
    ${item.dir && open ? tvChildrenHtml(item.key, depth + 1) : ''}
  </div>`;
}

function tvEntryHtml(entry) {
  const expand = tagExpandState.get(entry.key);
  const open = Boolean(expand?.open);
  const canExpand = entry.kind === 'dir' || entry.kind === 'volume';
  const isZipEntry = entry.kind === 'zip';
  const pos = entry.kind === 'volume'
    ? `卷 ${entry.volumeId} / ${entry.path}`
    : `${entry.path}${entry.entry ? ` / ${entry.entry}` : ''}`;
  const action = canExpand
    ? `data-action="tags-expand" data-key="${esc(entry.key)}"`
    : (isZipEntry
      ? `data-action="tags-open-zip" data-key="${esc(entry.sourceKey || entry.key)}"`
      : `data-action="tags-file" data-path="${esc(entry.path || '')}" data-name="${esc(entry.label || '')}"`);
  // 带标签的压缩包 / 散文件本身也是本机文件：给它「所在目录 / 资源管理器」两个入口。
  // path 用文件路径（entry.path），不是包内条目路径——包里没有「所在目录」。
  const zipActs = canExpand
    ? ''
    : tvRowActsHtml({ path: entry.path || '', name: entry.label, isDir: false });
  return `<div class="tv-node">
    <div class="tv-row${open ? ' open' : ''}" ${action}>
      ${tvArrow(entry.key, open, canExpand)}
      <span class="icon ${canExpand ? 'icon-dir' : 'icon-file'}"></span>
      <span class="tv-name">${esc(entry.label)}</span>
      <span class="tv-path" title="${esc(pos)}">${esc(pos)}</span>
      ${canExpand ? '' : tvCopyBadgeHtml({ path: entry.path || '', name: entry.label })}
      <span class="tv-tags">${entry.tags.map((tag) => tvChipHtml(tag, entry.sourceKey || entry.key)).join('')}</span>
      ${zipActs}
    </div>
    ${canExpand && open ? tvChildrenHtml(entry.key, 1) : ''}
  </div>`;
}

function tagListHtml(entries, target) {
  if (!entries.length) {
    return '<div class="tv-empty">还没有任何手动标签。在目录行上点「+标签」加一个，再回到这里筛选。</div>';
  }
  const selection = tagViewSelection(target);
  if (!selection.tags.length) {
    return `<div class="tv-empty">从上面的标签里选一个或多个（${selection.mode === 'and' ? '同时包含' : '任一包含'}），这里会列出带这些标签的目录。</div>`;
  }
  const matched = matchTagEntries(entries, selection.tags, selection.mode);
  if (!matched.length) {
    return `<div class="tv-empty">没有${selection.mode === 'and' ? '同时' : ''}带「${esc(selection.tags.join('、'))}」的目录。</div>`;
  }
  const shown = matched.slice(0, TAG_VIEW_LIMIT);
  const more = matched.length > shown.length
    ? `<div class="tv-empty">还有 ${matched.length - shown.length} 个未显示，请缩小标签范围。</div>`
    : '';
  return `<div class="tv-summary">${matched.length} 个目录${selection.mode === 'and' ? '同时带全部选中标签' : '带任一选中标签'}${matched.length > shown.length ? `（只显示前 ${shown.length} 个）` : ''}</div>
    ${shown.map((entry) => tvEntryHtml(entry)).join('')}${more}`;
}

function paintTagList() {
  const list = document.getElementById('tvList');
  if (!list) return;
  const target = current();
  if (!target || target.kind !== 'tags') return;
  list.innerHTML = tagListHtml(tagEntries(tagViewSnapshot()), target);
}

function renderTagView(target) {
  const data = tagViewSnapshot();
  const entries = tagEntries(data);
  const counts = tagCounts(entries);
  const selection = tagViewSelection(target);
  // 标签视图也是「工具条 + 可滚动列表」：stage 进入 list-mode 后 stage-scroll 才有
  // 受限高度并自己接管滚轮；否则 overscroll-behavior: contain 会吞掉滚动且父层不动。
  stage.classList.add('list-mode');
  stage.innerHTML = `<div class="stage-tools tv-tools">
      <span class="tv-tools-label">标签</span>
      <input id="tvTagInput" class="tv-tag-input" type="text" placeholder="筛选标签，回车选中" autocomplete="off" value="${esc(tagViewQuery)}">
      <div class="tv-cloud" id="tvCloud">${tagCloudChipsHtml(counts, selection, tagViewQuery)}</div>
      <div class="tv-actions">
        <button type="button" class="tv-mini${selection.mode === 'or' ? ' active' : ''}" data-action="tags-mode" title="切换多标签匹配方式">${selection.mode === 'and' ? '同时包含' : '任一包含'}</button>
        <button type="button" class="tv-mini" data-action="tags-clear"${selection.tags.length ? '' : ' disabled'}>清空</button>
      </div>
    </div>
    <div class="stage-scroll"><div class="tv-list" id="tvList">${tagListHtml(entries, target)}</div></div>`;
  sidebar.innerHTML = `<div class="side-title">标签视图</div>
    <div class="side-empty">${entries.length ? `共 ${entries.length} 个带标签的目录` : '还没有带标签的目录'}</div>
    <div id="tvTagSide"></div>`;
  const input = document.getElementById('tvTagInput');
  if (input) {
    input.addEventListener('input', () => {
      tagViewQuery = input.value;
      const cloud = document.getElementById('tvCloud');
      if (cloud) cloud.innerHTML = tagCloudChipsHtml(counts, tagViewSelection(current()), tagViewQuery);
      paintTagSideList(counts, tagViewSelection(current()), tagViewQuery);
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        tagViewQuery = '';
        input.value = '';
        render(current()).catch(showError);
        return;
      }
      if (event.key !== 'Enter') return;
      event.preventDefault();
      const query = input.value.trim();
      if (!query) return;
      const { pick, matches, exact } = pickTagForQuery(counts, query);
      if (!pick) {
        status(`没有标签「${query}」`, true);
        return;
      }
      tagViewFocus = true;
      if (!exact && matches > 1) status(`匹配到 ${matches} 个标签，已选中「${pick}」`);
      toggleTagSelection(pick);
    });
    if (tagViewFocus) {
      tagViewFocus = false;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }
  paintTagSideList(counts, selection, tagViewQuery);
}

function paintTagSideList(counts, selection, query) {
  const side = document.getElementById('tvTagSide');
  if (!side) return;
  const visible = filterTagCounts(counts, query);
  const keyword = String(query || '').trim();
  side.innerHTML = `${counts.length ? '<div class="side-title side-sub">全部标签</div>' : ''}
    ${visible.length ? visible.map((item) => `<div class="side-item${selection.tags.includes(item.tag) ? ' active' : ''}" data-action="tags-pick" data-tag="${esc(item.tag)}">${selection.tags.includes(item.tag) ? '· ' : ''}${esc(item.tag)} <span class="anno-count">${item.count}</span></div>`).join('') : (keyword ? '<div class="side-empty">没有匹配的标签</div>' : '')}`;
}

function toggleTagSelection(tag) {
  const target = current();
  if (!target || target.kind !== 'tags' || !tag) return;
  const tags = tagViewSelection(target).tags.slice();
  const index = tags.indexOf(tag);
  if (index >= 0) tags.splice(index, 1);
  else tags.push(tag);
  target.tags = tags;
  syncLocation(false);
  render(current()).catch(showError);
}

function toggleTagMode() {
  const target = current();
  if (!target || target.kind !== 'tags') return;
  target.mode = tagViewSelection(target).mode === 'or' ? 'and' : 'or';
  syncLocation(false);
  render(current()).catch(showError);
}

/**
 * 本机目录不存在但数据组里可能有它的清单：按盘符 + 相对路径在 struct 卷树里找回
 * 只读位置（/tree/<volumeId>/<相对路径>）。找不到返回 null，调用方仍显示原错误。
 */
async function treePathForLocalPath(localPath) {
  const match = /^([A-Za-z]):\\(.*)$/.exec(String(localPath || '').trim());
  if (!match) return null;
  const letter = `${match[1].toUpperCase()}:`;
  const segments = match[2].split('\\').filter(Boolean);
  const live = await loadHostDisksDoc();
  const volumes = Array.isArray(live.doc?.volumes) ? live.doc.volumes : [];
  const sameLetter = volumes.filter((vol) => {
    const drive = String(vol.drive || vol.letter || '').toUpperCase();
    return drive === letter || drive === letter.slice(0, 1);
  });
  const candidates = sameLetter.length ? sameLetter : volumes.slice(0, 8);
  for (const vol of candidates) {
    const volumeId = vol.volumeId || vol.id;
    if (!volumeId) continue;
    const loaded = await loadVolumeTree(volumeId).catch(() => null);
    if (loaded?.ok && findTreeNode(loaded.tree || [], segments)) {
      return treePath(volumeId, segments.join('/'));
    }
  }
  return null;
}

/** 在浏览器里打开这一项所在的目录：本机行去父目录，卷树行去父层的只读结构。 */
function openTagRowDir(target) {
  if (target.volumeId) {
    navigate({ kind: 'hd', path: treePath(target.volumeId, parentRel(target.rel)) });
    return;
  }
  const parent = parentDir(target.localPath);
  if (!parent) {
    status(`算不出 ${target.localPath} 的所在目录`, true);
    return;
  }
  navigate({ kind: 'dir', path: parent });
}

/** 放行 + 调起资源管理器；ex-open 和标签视图子行共用。 */
async function openPathInExplorer(path) {
  // UFS 快照里的路径是持久化的，但服务端「本次会话已打开」白名单是内存态：
  // 服务重启 / 从快照直达详情页时该路径没被授权。点「打开位置」是用户显式
  // 意图，先按发布同样的口径放行真实存在的路径，再调资源管理器。
  const auth = await api('/api/fs/allow', {
    method: 'POST',
    body: JSON.stringify({ paths: [path] }),
  });
  const denied = (auth.results || []).find((item) => !item?.ok);
  if (denied) throw new Error(`源路径不可访问：${denied.reason || '不存在'}`);
  return api('/api/explorer/open', {
    method: 'POST',
    body: JSON.stringify({ path }),
  });
}

async function toggleTagExpand(key) {
  if (!key) return;
  const expand = tagExpandState.get(key) || { open: false, items: null, error: '', loading: false };
  if (expand.open) {
    expand.open = false;
    tagExpandState.set(key, expand);
    paintTagList();
    return;
  }
  expand.open = true;
  tagExpandState.set(key, expand);
  if (!expand.items && !expand.loading) {
    expand.loading = true;
    paintTagList();
    try {
      if (String(key).startsWith('vol:')) {
        const match = /^vol:([^/]+)(\/.*)?$/.exec(key);
        const volumeId = match?.[1] || '';
        const rel = match?.[2] || '';
        const loaded = await loadVolumeTree(volumeId);
        if (!loaded.ok) throw new Error(loaded.error || '读不到这个卷的目录树');
        const node = findTreeNode(loaded.tree, rel.split('/').filter(Boolean));
        if (!node) throw new Error(`卷里找不到目录 ${rel || '/'}`);
        expand.items = (node.children || []).map((child) => ({
          name: child.name,
          key: `${key}/${child.name}`,
          path: `${rel}/${child.name}`,
          dir: child.type !== 'file',
          size: child.size,
        }));
      } else {
        // annotations 的 key 是 fs:<本地路径> 这类目标键，不是可直接给 /api/list 的路径；
        // 本机目录要用条目上的 path 去列目录，否则服务端会报 invalid windows path。
        const entry = tagEntries(tagViewSnapshot()).find((item) => item.key === key);
        const localPath = entry?.path || key;
        const result = await api(`/api/list?path=${encodeURIComponent(localPath)}`);
        expand.items = (Array.isArray(result.items) ? result.items : [])
          .map((item) => ({ ...item, key: item.path }));
      }
      expand.error = '';
    } catch (err) {
      expand.items = [];
      const msg = err?.message || String(err);
      // 本机没有这个目录（常见于别的机器打了标签后同步过来）：如果数据组 struct
      // 里有对应路径，直接切到只读卷树，而不是只给一行 ENOENT。
      if (/ENOENT|no such file/i.test(msg) && !String(key).startsWith('vol:')) {
        const entry = tagEntries(tagViewSnapshot()).find((item) => item.key === key);
        const localPath = entry?.path || key;
        const virtual = await treePathForLocalPath(localPath).catch(() => null);
        if (virtual) {
          expand.open = false;
          expand.loading = false;
          tagExpandState.set(key, expand);
          status(`本机没有 ${localPath}，已切到数据组只读结构`);
          navigate({ kind: 'hd', path: virtual });
          return;
        }
      }
      expand.error = `读取失败：${msg}`;
    }
    expand.loading = false;
    tagExpandState.set(key, expand);
  }
  paintTagList();
}

function removeTagInView(key, tag) {
  const store = getAnnotationStore();
  if (!store || !key || !tag) return;
  store.mutate((data) => removeTag(data, key, tag));
  status(`已移除标签：${tag}`);
  render(current()).catch(showError);
}

function describeKeyForTags(key) {
  const entry = tagEntries(tagViewSnapshot()).find((item) => item.key === key);
  if (!entry || entry.kind !== 'zip' || !entry.zipPath) return null;
  return { kind: 'zip', zipPath: entry.zipPath, entry: entry.entry, label: entry.label };
}

let ufsView = { path: UFS_ROOT, entries: [], bundles: [] };
// 结构清单（/ufs/struct）最近一次的卷列表：面包屑要拿它把 volumeId 显示成「D: · <id>」。
let ufsStructView = null;
let publicTargets = new Set();
// 网盘标签缓存：dir -> string[]。publicTargets 是它的派生视图，给发布流程和快捷按钮用。
const netDriveTagsCache = new Map();

/** 从数据组重放每个网盘的全部标签；未就绪时按空处理。 */
async function refreshNetDriveTags(entries) {
  netDriveTagsCache.clear();
  const connected = getConnectedFs();
  if (!connected?.fp) return;
  const list = Array.isArray(entries) ? entries : await api('/api/drives').then((data) => data.networkDrives || []).catch(() => []);
  for (const entry of list) {
    const dir = String(entry?.dir || '');
    if (!dir) continue;
    try {
      netDriveTagsCache.set(dir, [...(await readNetDriveTags(connected, dir))]);
    } catch {
      netDriveTagsCache.set(dir, []);
    }
  }
}

function syncPublicTargets() {
  publicTargets = new Set([...netDriveTagsCache]
    .filter(([, tags]) => tags.includes(PUBLIC_TARGET_TAG))
    .map(([dir]) => dir));
}
let ufsTreeView = null;
// UFS 页「发布历史」面板状态；面板挂在 #ufsPublishHistory，重绘 UFS 页不会丢失展开项。
let publishHistoryState = { open: false, loaded: false, loading: false, error: '', rows: [], expanded: new Set() };
// UFS 页「待发布」清单状态：行来自 readPublishQueue，树在渲染时现摆。
let publishQueueState = { open: false, loaded: false, loading: false, error: '', rows: [], skipped: {}, expanded: new Set(), targetFilter: '', credential: null };
let ufsFilterQuery = '';
/** setUfsRootTags 上次失败的原因，用来把「标签没写进去」说清楚而不是静默。 */
let ufsTagError = '';

function ufsYearPath(year) {
  return `${UFS_ROOT}/${year}`;
}

// 数据组后端掉线时 repo.getAppDataGroup() / group.flush() 可能一直不 settle。
// 催同步只是尽力而为，不能让它把 archive / 打标签整条链路卡死，所以都限时；
// 一次超时就当这一分钟内后端不可用，后面的写入不再在这里空等。
const UFS_FLUSH_TIMEOUT = 3000;
let ufsFlushDownUntil = 0;

function ufsTimeout(promise, ms) {
  return Promise.race([
    Promise.resolve(promise).catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

async function flushUfs() {
  if (Date.now() < ufsFlushDownUntil) return;
  const group = await ufsTimeout(getActiveDataGroup(), UFS_FLUSH_TIMEOUT);
  if (!group || typeof group.flush !== 'function') {
    ufsFlushDownUntil = Date.now() + 60_000;
    return;
  }
  const done = await ufsTimeout(group.flush().then(() => true), UFS_FLUSH_TIMEOUT);
  if (!done) ufsFlushDownUntil = Date.now() + 60_000;
}

function ufsLocalStateText(state, type = 'dir') {
  const isFile = type === 'file';
  if (!state || state.kind === 'checking') return isFile ? '正在检查本地文件…' : '正在检查本地目录…';
  if (state.kind === 'ok') return isFile ? '本地文件可访问' : '本地目录可访问';
  if (state.kind === 'missing') return isFile ? '本地文件已删除' : '本地目录已删除';
  if (state.kind === 'volume-missing') return '本机无此卷';
  return '本地状态未知';
}

function ufsLocalStateBadge(state, type = 'dir') {
  const kind = state?.kind || 'unknown';
  const color = kind === 'ok' ? '#1f8f4e' : (kind === 'missing' ? '#c0392b' : 'var(--text-3)');
  const bg = kind === 'ok' ? 'rgba(31,143,78,.12)' : (kind === 'missing' ? 'rgba(192,57,43,.12)' : 'rgba(128,128,128,.12)');
  return `<span class="ufs-local-badge" style="font-size:10px;color:${color};background:${bg};border-radius:9px;padding:2px 7px;white-space:nowrap">${esc(ufsLocalStateText(state, type))}</span>`;
}

/**
 * 批量探测 UFS 目录来源在本机是否可用。
 * 年份页只对当前显示的目录根发一条 /api/local/state，不逐行请求。
 */
async function ufsLocalStatesForSources(sources) {
  const info = await localHostInfoFor().catch(() => null);
  const volumes = info?.volumes || {};
  const rows = (Array.isArray(sources) ? sources : []).map((source) => {
    const src = source || {};
    if (src.kind === 'local' && src.path) return { kind: 'checking', localPath: src.path };
    if (src.kind !== 'volume' || !src.volumeId) return { kind: 'unknown', localPath: null };
    const letter = Object.keys(volumes).find((key) => volumes[key] === src.volumeId);
    if (!letter) return { kind: 'volume-missing', localPath: null };
    const parts = String(src.rel || '').split('/').filter(Boolean);
    return { kind: 'checking', localPath: `${letter}:\\${parts.join('\\')}` };
  });
  const paths = rows.map((row) => row.localPath).filter(Boolean);
  if (!paths.length) return rows;
  let states = [];
  try {
    const data = await api('/api/local/state', {
      method: 'POST',
      body: JSON.stringify({ paths }),
    });
    states = Array.isArray(data.states) ? data.states : [];
  } catch {
    return rows.map((row) => (row.localPath ? { ...row, kind: 'unknown' } : row));
  }
  const byPath = new Map(states.map((item) => [String(item.path || '').toLowerCase(), item]));
  return rows.map((row) => {
    if (!row.localPath) return row;
    const hit = byPath.get(String(row.localPath).toLowerCase());
    if (!hit) return { ...row, kind: 'unknown' };
    return {
      ...row,
      kind: hit.exists ? 'ok' : 'missing',
      isDir: hit.isDir === true,
      mtime: hit.mtime || null,
    };
  });
}

function ufsSourceWhere(src) {
  if (!src || typeof src !== 'object') return '';
  if (src.kind === 'volume') return src.path || `卷 ${src.volumeId || ''}${src.rel ? `/${src.rel}` : ''}`;
  if (src.kind === 'zip') return `${src.zipPath || ''}${src.entry ? ` / ${src.entry}` : ''}`;
  return src.path || '';
}

function ufsRowHtml(entry) {
  const icon = entry.type === 'dir' ? 'icon-dir' : 'icon-file';
  const meta = [
    ufsSourceWhere(entry.source),
    entry.size != null ? formatSize(entry.size) : null,
    entry.addedAt ? `加入 ${new Date(entry.addedAt).toLocaleDateString('zh-CN')}` : null,
  ].filter(Boolean).join(' · ');
  return `<div class="ufs-row" data-action="ufs-entry" data-id="${esc(entry.id)}" style="display:flex;align-items:center;gap:8px;padding:7px 4px;border-bottom:1px solid var(--border);cursor:pointer">
    <span class="icon ${icon}"></span>
    <span class="ufs-name" style="font-size:13px">${esc(entry.name)}</span>
    <span class="ufs-meta" style="flex:1;min-width:0;font-size:10px;color:var(--text-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(meta)}">${esc(meta)}</span>
    <button type="button" data-action="ufs-remove" data-id="${esc(entry.id)}" title="只删除 /ufs/ 里的这条登记，不碰原文件">移出</button>
  </div>`;
}

function ufsBundleRowHtml(bundle, state, tags = []) {
  const summary = bundle.summary || {};
  const meta = [
    ufsSourceWhere(bundle.source),
    `${Number(summary.files) || 0} 个文件`,
    `${Number(summary.dirs) || 0} 个目录`,
    formatSize(Number(summary.size) || 0),
    bundle.addedAt ? `加入 ${new Date(bundle.addedAt).toLocaleDateString('zh-CN')}` : null,
    summary.partial ? '部分不可读' : null,
  ].filter(Boolean).join(' · ');
  return `<div class="ufs-row ufs-bundle-row" data-action="ufs-bundle" data-path="${esc(bundle.bundlePath)}" style="display:flex;align-items:center;gap:8px;padding:8px 4px;border-bottom:1px solid var(--border);cursor:pointer">
    <span class="icon ${bundle.type === 'file' ? 'icon-file' : 'icon-dir'}"></span>
    <span class="ufs-name" style="font-size:13px">${esc(bundle.name)}</span>
    ${ufsListTagChips(tags)}
    ${ufsLocalStateBadge(state, bundle.type)}
    <span class="ufs-meta" style="flex:1;min-width:0;font-size:10px;color:var(--text-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(meta)}">${esc(meta)}</span>
    <button type="button" data-action="ufs-bundle-remove" data-path="${esc(bundle.bundlePath)}" title="只删除这个 UFS bundle，不碰原目录">移出</button>
  </div>`;
}

/** 年份页行上的标签只读展示（archive / public …），不加 × 按钮，点行照样进快照树。 */
function ufsListTagChips(tags) {
  const list = Array.isArray(tags) ? tags : [];
  if (!list.length) return '';
  const chips = list.map((tag) => {
    const cls = tag === PUBLIC_TAG ? 'tz-manual tz-public' : 'tz-manual';
    return `<span class="${cls}">${esc(tag)}</span>`;
  }).join('');
  return `<span class="row-tags ufs-list-tags" title="整份快照标签：${esc(list.join('、'))}">${chips}</span>`;
}

/**
 * 年份页要显示每个 bundle 根节点的标签（archive / public …）。
 * 标签一个 bundle 一片，读不到就当没有，绝不阻断列表；返回 null 表示整层读不到。
 */
async function ufsTagsForBundles(bundles) {
  const connected = getConnectedFs();
  if (!connected?.fp) return null;
  const out = new Map();
  if (!bundles.length) return out;
  const limit = 6;
  let cursor = 0;
  const worker = async () => {
    while (cursor < bundles.length) {
      const bundle = bundles[cursor];
      cursor += 1;
      // eslint-disable-next-line no-await-in-loop -- 手写并发池，顺序无关
      const tags = await readUfsTags(connected, bundle.id).then((map) => map.get('') || []).catch(() => []);
      if (tags.length) out.set(bundle.id, tags);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, bundles.length) }, worker));
  return out;
}

/**
 * UFS 页面可能直接从 URL 恢复（刷新/前进后退），这时数据同步组还在连接。
 * 先等一下，避免把首屏渲染成「还没就绪」的假空态。
 */
async function waitUfsFs() {
  let fs = getDataGroupFs();
  if (fs) return fs;
  const reason = String(syncState()?.reason || '');
  // 没有配置数据组时不用等：直接返回 null，让页面把原因写出来。
  if (reason.includes('未找到')) {
    ufsBlockedReason = reason;
    return null;
  }
  status('等待数据同步组就绪…');
  fs = await waitForDataGroupFs(5000).catch(() => null);
  if (!fs) ufsBlockedReason = String(syncState()?.reason || '');
  return fs;
}

async function renderUfs(target) {
  const path = target.path || UFS_ROOT;
  stage.classList.remove('list-mode');
  // /ufs 下有两类来源：年份里的归档 bundle，以及数据组 struct/ 的目录清单。
  // 后者的路径是 /ufs/struct…，先分流，免得被当成「无效的 /ufs/ 路径」。
  const structTarget = parseStructPath(path);
  if (structTarget.view === 'root') { await renderStructList(); return; }
  if (structTarget.view === 'dir') { await renderStructDir(structTarget); return; }
  stage.innerHTML = `<h2 class="stage-title">UFS · 虚拟网盘</h2><p class="stage-hint">正在连接数据同步组…</p>`;
  const fs = await waitUfsFs();
  if (!fs) {
    ufsView = { path, entries: [], bundles: [] };
    stage.innerHTML = `<h2 class="stage-title">UFS · 虚拟网盘</h2>
      <p class="stage-hint">/ufs/ 读不到：${esc(ufsBlockedReason || '数据同步组未就绪')}。在「更多 → 同步收藏」里连上数据组后刷新本页。</p>`;
    status(ufsBlockedReason ? `UFS 读不到：${ufsBlockedReason}` : '数据同步组还没就绪', true);
    return;
  }
  if (path === UFS_ROOT || path === '/ufs/') {
    const years = await listUfsBundleYears(fs);
    const structData = await listStructVolumes().catch(() => null);
    ufsStructView = structData;
    ufsView = { path: UFS_ROOT, entries: [], bundles: [] };
    const structRow = `<div class="ufs-year ufs-struct-entry" data-action="ufs-struct-open" data-path="${STRUCT_ROOT}" style="display:flex;align-items:center;gap:8px;padding:10px 4px;border-bottom:1px solid var(--border);cursor:pointer">
      <span class="icon icon-dir"></span>
      <span style="font-size:13px">结构清单</span>
      <span style="font-size:10px;color:var(--text-3)">${esc(structSummaryText(structData))}</span>
    </div>`;
    const rows = years.map((row) => `<div class="ufs-year" data-action="ufs-year" data-path="${esc(ufsYearPath(row.year))}" style="display:flex;align-items:center;gap:8px;padding:10px 4px;border-bottom:1px solid var(--border);cursor:pointer">
      <span class="icon icon-dir"></span>
      <span style="font-size:13px">${esc(row.year)}</span>
      <span style="font-size:10px;color:var(--text-3)">${row.bundles} 个 bundle${row.legacy ? ` · ${row.legacy} 份旧分片` : ''}</span>
    </div>`);
    stage.innerHTML = `<h2 class="stage-title">UFS · 虚拟网盘</h2>
      <p class="stage-hint">「结构清单」是数据组 <code>struct/</code> 里各盘的目录清单（只读、可一直更新，不含文件内容）；年份目录里是每次加入生成的归档 bundle（一次性快照）。进入目录后可直接查看完整目录树。</p>
      ${ufsPublishControlsHtml()}
      ${structRow}
      ${rows.length ? rows.join('') : '<p class="stage-hint">还没有任何归档 bundle。在目录/文件行上点「+ufs」加入。</p>'}`;
    renderPublishHistoryPanel();
    return;
  }
  const match = /^\/ufs\/(\d{4})\/?$/.exec(path);
  const year = match?.[1];
  if (!year) throw new Error(`无效的 /ufs/ 路径：${path}`);
  const [legacy, bundleInfo] = await Promise.all([
    readUfsYear(fs, year),
    listUfsBundles(fs, year),
  ]);
  const states = await ufsLocalStatesForSources(bundleInfo.bundles.map((bundle) => bundle.source));
  const bundles = bundleInfo.bundles.map((bundle, index) => ({ ...bundle, localState: states[index] }));
  const bundleTags = await ufsTagsForBundles(bundles);
  ufsView = { path, entries: legacy.entries, bundles };
  const total = bundles.length + legacy.entries.length;
  const tagHint = bundleTags === null
    ? ' · 标签读不到（数据同步组未连接）'
    : '';
  const untagged = bundleTags
    ? bundles.filter((bundle) => !(bundleTags.get(bundle.id) || []).some((tag) => String(tag).toLowerCase() === 'archive')).length
    : 0;
  const backfill = untagged
    ? `<p class="stage-hint"><button type="button" data-action="ufs-backfill-archive" data-year="${esc(year)}" title="早期 archive 因为同步卡住没写上 archive 标签；这里只补 /ufs 里的标签，已有标签保留，不动本地文件">给本页 ${untagged} 个没有 archive 标签的 bundle 补上</button></p>`
    : '';
  stage.innerHTML = `<h2 class="stage-title">UFS · ${esc(year)}</h2>
    <p class="stage-hint">${bundles.length} 个 bundle${legacy.entries.length ? ` · ${legacy.entries.length} 条旧分片条目` : ''}${bundleInfo.broken ? ` · ${bundleInfo.broken} 份 bundle 读取失败` : ''}${tagHint}。bundle 点开是只读快照树；本机来源可用时可从树页打开实时位置。</p>
    ${ufsPublishControlsHtml()}${backfill}
    ${total ? `${bundles.map((bundle) => ufsBundleRowHtml(bundle, bundle.localState, bundleTags?.get(bundle.id) || [])).join('')}${legacy.entries.map((entry) => ufsRowHtml(entry)).join('')}` : '<p class="stage-hint">这一年还没有条目。</p>'}`;
  renderPublishQueuePanel();
  renderPublishHistoryPanel();
}

/**
 * UFS · 结构清单：数据组 struct/ 的卷列表。
 * 只读主机索引，不解析整棵树（进入某卷时才由 loadVolumeTree 合并分片）。
 */
async function renderStructList() {
  stage.classList.remove('list-mode');
  stage.innerHTML = `<h2 class="stage-title">UFS · 结构清单</h2><p class="stage-hint">正在读取数据组 struct/…</p>`;
  const data = await listStructVolumes().catch((err) => ({
    ok: false, volumes: [], orphans: 0, error: err?.message || String(err),
  }));
  ufsStructView = data;
  const info = await localHostInfoFor().catch(() => null);
  const mounted = new Map();
  for (const [letter, volumeId] of Object.entries(info?.volumes || {})) {
    if (volumeId) mounted.set(String(volumeId).toLowerCase(), String(letter).replace(/:$/, '').toUpperCase());
  }
  // bundle 引用数：bundle id 形如 `vol:<volumeId>/<base>/<rel>`，按量级即可。
  const bundleCount = new Map();
  const fs = await waitUfsFs().catch(() => null);
  if (fs) {
    const index = await loadUfsBundleIndex(fs).catch(() => null);
    for (const id of (index ? index.keys() : [])) {
      const match = /^vol:([^/]+)\//.exec(String(id));
      if (!match) continue;
      const key = match[1].toLowerCase();
      bundleCount.set(key, (bundleCount.get(key) || 0) + 1);
    }
  }
  const rows = structVolumeRowsHtml(data.volumes, { mounted, bundleCount });
  const body = data.ok
    ? (rows || '<p class="stage-hint">数据组里还没有目录清单。在目录树生成器里上传一次，或先确认「同步收藏」连的是同一个数据组。</p>')
    : `<p class="stage-hint">读不到结构清单：${esc(data.error || '未知原因')}</p>`;
  stage.innerHTML = `<h2 class="stage-title">UFS · 结构清单</h2>
    <p class="stage-hint">数据组 <code>struct/</code> 里各盘的目录清单，同一卷的多份分片已按规则合并。只读：文件行只是占位（体积来自 file-list），内容仍在原盘上。</p>
    ${body}
    ${data.ok && data.orphans ? `<p class="stage-hint">另有 ${data.orphans} 份分片没挂在任何主机索引上（索引可能被删过）：按文件名前缀仍能并入对应卷，这里不单列。</p>` : ''}
    ${data.ok ? '<p class="stage-hint"><button type="button" data-action="ufs-struct-refresh">重新读取</button></p>' : ''}`;
  status('就绪 · 只读结构清单');
}

/** UFS · 结构清单的某一层目录：复用 describeTreePath 的合并结果与措辞，只换外壳。 */
async function renderStructDir(target) {
  const volumeId = target.volumeId;
  const rel = target.rel || '';
  stage.classList.remove('list-mode');
  stage.innerHTML = `<h2 class="stage-title">UFS · 结构清单</h2><p class="stage-hint">正在合并 ${esc(volumeId)} 的分片…</p>`;
  const loaded = await loadHostDisksDoc().catch(() => ({ doc: null }));
  const tree = treePath(volumeId, rel);
  const view = await describeTreePath(loaded?.doc || {}, tree).catch((err) => ({
    title: rel.split('/').filter(Boolean).pop() || volumeId,
    sections: [], notes: [], crumbs: [], empty: `读不到目录树：${err?.message || String(err)}`,
  }));
  const rowsOf = (pattern) => ((view.sections || []).find((section) => pattern.test(String(section.title || '')))?.rows || []);
  const folders = rowsOf(/^目录/).map((row) => structDirRowHtml({ name: row.label, meta: row.meta, path: structPathFromTreePath(row.path), kind: 'folder' }));
  const files = rowsOf(/^文件/).map((row) => structDirRowHtml({ name: row.label, meta: row.meta, kind: 'file' }));
  const body = [...folders, ...files].join('');
  const notes = (view.notes || []).map(String).filter(Boolean);
  const heading = rel.split('/').filter(Boolean).pop() || volumeId;
  stage.innerHTML = `<h2 class="stage-title">结构清单 · ${esc(heading)}</h2>
    <p class="stage-hint">只读目录清单：目录来自 struct 分片合并，文件行是占位——体积来自 file-list，没导出就只显示名字，点不开内容。</p>
    ${body || `<p class="stage-hint">${esc(view.empty || '这个目录下没有清单子项。')}</p>`}
    ${notes.length ? `<p class="stage-hint">${notes.map((note) => esc(note)).join('；')}</p>` : ''}
    <p class="stage-hint">
      <button type="button" data-action="ufs-struct-refresh">重新读取</button>
      <button type="button" data-action="ufs-struct-tree" data-path="${esc(tree)}">在磁盘管理里看</button>
    </p>`;
  status('就绪 · 只读结构清单');
}

function publishHistoryHtml() {
  const state = publishHistoryState;
  let detail = '';
  if (state.open) {
    if (state.loading) detail = '<p class="stage-hint">正在读取发布历史…</p>';
    else if (state.error) detail = `<p class="stage-hint">读取失败：${esc(state.error)}</p>`;
    else if (!state.rows.length) detail = '<p class="stage-hint">还没有发布记录。点「发布 public 文件」后，每次运行都会记一片。</p>';
    else detail = state.rows.map((row) => {
      const counts = row.counts;
      const expanded = state.expanded.has(row.shard);
      const preflight = row.preflight?.reason
        ? `<div class="ph-preflight">预检失败：${esc(row.preflight.reason)}</div>` : '';
      // v2 每次运行一行一条 items[]；v1 是 results 对象，两种都渲染。
      const entries = Array.isArray(row.items) && row.items.length
        ? row.items.map((item, index) => [item.remotePath || item.destRel || `${row.run}-${index}`, item])
        : Object.entries(row.results || {});
      const detailRows = expanded ? `<div class="ph-detail">${entries.map(([name, item]) => {
        const action = String(item?.action || 'unknown');
        // uploaded = 已 PUT 到远端 WebDAV，和本机中转一样算成功。
        const kind = ['linked', 'copied', 'uploaded', 'overwritten', 'updated'].includes(action) ? 'ok'
          : action === 'skipped' ? 'skip' : 'bad';
        const label = {
          linked: '链接', copied: '复制', uploaded: '上传', overwritten: '覆盖', updated: '更新',
          skipped: '跳过', conflict: '冲突', failed: '失败',
        }[action] || action;
        const reason = item?.reason ? `<div class="ph-reason">原因：${esc(String(item.reason))}</div>` : '';
        return `<div class="ph-detail-row">
          <span class="ph-act ph-act-${kind}">${esc(label)}</span>
          <span class="ph-detail-name" title="${esc(name)}">${esc(name)}</span>
          <span class="ph-detail-meta">${esc(String(item?.remotePath || item?.destRel || item?.method || ''))}</span>
        </div>${reason}`;
      }).join('') || '<div class="ph-detail-row">这条记录没有逐条结果</div>'}</div>` : '';
      const conflicts = counts.conflict ? ` · 冲突 ${counts.conflict}` : '';
      return `<div class="ph-run">
        <div class="ph-run-head" data-action="ufs-publish-history-toggle" data-shard="${esc(row.shard)}">
          <span class="ph-arrow">${expanded ? '▾' : '▸'}</span>
          <span class="ph-time">${esc(new Date(row.at).toLocaleString())}</span>
          <span class="ph-counts">成功 ${counts.linked + counts.copied + (counts.uploaded || 0) + (counts.overwritten || 0) + (counts.updated || 0)} · 上传 ${counts.uploaded || 0} · 覆盖 ${(counts.overwritten || 0) + (counts.updated || 0)} · 跳过 ${counts.skipped}${conflicts} · 失败 ${counts.failed}</span>
          <span class="ph-meta">${esc(row.host || '未知主机')} · ${esc(row.targets.join('、') || '无目标')} · ${counts.total} 个文件</span>
        </div>${preflight}${detailRows}</div>`;
    }).join('');
  }
  return `<div class="publish-history">
    <div class="publish-history-bar">
      <button type="button" data-action="ufs-publish-history">${state.open ? '收起发布历史' : '发布历史'}</button>
      ${state.open ? '<button type="button" data-action="ufs-publish-history-refresh">刷新</button>' : ''}
    </div>${detail}</div>`;
}

function renderPublishHistoryPanel() {
  const host = $('ufsPublishHistory');
  if (host) host.innerHTML = publishHistoryHtml();
}

/** UFS 首页 / 年份页 / 目录树页共用的发布入口与历史挂载点。 */
function ufsPublishControlsHtml() {
  return `<div class="ufs-publish-controls">
    <button type="button" data-action="ufs-publish">发布 public 文件…</button>
    <button type="button" data-action="ufs-publish-queue">待发布清单</button>
    <div id="ufsPublishQueue"></div>
    <div id="ufsPublishHistory"></div>
  </div>`;
}

/** 待发布清单：bundle → 子目录 → 文件，组级别和单文件级别都能单独发布。 */
function publishQueueHtml() {
  const state = publishQueueState;
  if (!state.open) return '';
  let body = '';
  if (state.loading) body = '<p class="stage-hint">正在扫描待发布文件…</p>';
  else if (state.error) body = `<p class="stage-hint">读取失败：${esc(state.error)}</p>`;
  else {
    // 已记账的不进树：它们是「已经传过」的，铺出来只会把真正要看的几条埋掉。
    const targetMap = new Map();
    for (const row of state.rows) {
      if (!targetMap.has(row.targetId)) targetMap.set(row.targetId, row.targetName || row.targetId);
    }
    const active = state.targetFilter;
    const rows = state.rows.filter((row) => row.status !== 'known'
      && (!active || row.targetId === active));
    const knownCount = state.rows.filter((row) => row.status === 'known'
      && (!active || row.targetId === active)).length;
    const tree = buildQueueTree(rows);
    const sum = summarizeQueue(tree);
    const chips = targetMap.size > 1
      ? `<div class="pq-bar">${[['', '全部目标'], ...targetMap].map(([id, name]) => `<button type="button"
          class="pq-mini${(id || '') === active ? ' pq-active' : ''}"
          data-action="ufs-publish-queue-target" data-pq-target="${esc(id || '')}">${esc(name)}</button>`).join('')}</div>`
      : '';
    const skippedZip = Number(state.skipped?.zip || 0);
    const skippedLegacy = Number(state.skipped?.legacy || 0);
    const skippedNoSource = Number(state.skipped?.noSource || 0);
    const skipText = [
      skippedZip ? `zip 源 ${skippedZip} 个` : '',
      skippedLegacy ? `旧分片 ${skippedLegacy} 个` : '',
      skippedNoSource ? `源不可用 ${skippedNoSource} 个` : '',
    ].filter(Boolean).join('、');
    body = `<div class="pq-sum">${sum.bundles} 个 bundle · ${sum.files} 条文件×目标 · ${formatSize(sum.bytes)} · <b>可发布 ${sum.publishable}</b>${knownCount ? ` · 另有 ${knownCount} 条已记账（不显示）` : ''}${skipText ? ` · 已跳过 ${skipText}` : ''}</div>`
      + publishCredentialBannerHtml()
      + chips
      + publishDestBoardHtml(buildQueueDestinations(rows))
      + (sum.publishable
        ? `<div class="pq-bar"><button type="button" data-action="ufs-publish-queue-all">发布全部可发布（${sum.publishable}）</button><button type="button" data-action="ufs-publish-queue-expand">全展开</button></div>`
        : '')
      + (sum.files
        ? tree.map((node) => queueNodeHtml(node, 0)).join('')
        : '<p class="stage-hint">没有待发布文件：public 标签的文件都已记账，或者还没给节点打 public 标签。</p>');
  }
  return `<div class="publish-queue">
    <div class="pq-bar">
      <button type="button" data-action="ufs-publish-queue-refresh">刷新清单</button>
      <button type="button" data-action="ufs-publish-queue">收起</button>
    </div>${body}</div>`;
}

/**
 * 凭据问题提示条：把「密码库里找不到条目 / 密码被网盘拒绝」摆到发布按钮上方，
 * 并直接给一个能跳去改登记的按钮——比一条失败记录更能让人知道下一步做什么。
 */
function publishCredentialBannerHtml() {
  const issue = publishQueueState.credential;
  if (!issue) return '';
  const name = issue.targetName || issue.targetId || '目标网盘';
  return `<div class="pq-cred">
    <div class="pq-cred-text"><b>${esc(name)} 的凭据需要处理</b><br>${esc(issue.message || '')}</div>
    <button type="button" class="pq-mini" data-action="net-drive-edit" data-dir="${esc(issue.targetId || '')}">去设置凭据</button>
    <button type="button" class="pq-mini" data-action="ufs-publish-queue-credential-clear">知道了</button>
  </div>`;
}

/**
 * 「发布落点」看板：发布按钮上方先说清「这些文件会写到哪个远端目录」。
 * 服务端会在 destRel 前再套一层 `public/`，所以这里展示的路径以 public/ 开头。
 */
function publishDestBoardHtml(dests = []) {
  if (!dests.length) return '';
  const maxDirs = 6;
  const blocks = dests.map((target) => {
    const shown = target.dirs.slice(0, maxDirs);
    const rest = target.dirs.length - shown.length;
    const lines = shown.map((dir) => `<div class="pq-board-dir">
        <code title="${esc(`public/${dir.dir}`)}">${esc(`public/${dir.dir}`)}</code>
        <span class="pq-meta">${dir.files} 条 · ${esc(formatSize(dir.bytes))}</span>
      </div>`).join('');
    return `<div class="pq-board-target">
      <div class="pq-board-line"><b>${esc(target.targetName)}</b>
        <span class="pq-meta">${target.files} 条 · ${esc(formatSize(target.bytes))} · ${target.dirs.length} 个目录</span>
      </div>${lines}${rest > 0 ? `<div class="pq-reason">还有 ${rest} 个目录未列出</div>` : ''}
    </div>`;
  }).join('');
  return `<div class="pq-board">
    <div class="pq-board-head">发布落点（远端 public 目录）</div>${blocks}
  </div>`;
}

function queueNodeHtml(node, depth) {
  const pad = 10 + depth * 12;
  if (node.kind === 'file') {
    const row = node.row;
    const ok = isPublishable(row);
    const chip = row.status === 'known' ? '已记账'
      : row.status === 'conflict' ? '冲突'
        : row.status === 'blocked' ? '不可发布' : '待发布';
    const kind = ok ? 'ok' : row.status === 'known' ? 'skip' : 'bad';
    const button = ok
      ? `<button type="button" class="pq-mini" data-action="ufs-publish-queue-file" data-pq-key="${esc(queueRowKey(row))}"
          title="只发布这一个文件到 ${esc(row.targetName || row.targetId || '')}">发布</button>` : '';
    return `<div class="pq-row" style="padding-left:${pad}px">
      <span class="ph-act ph-act-${kind}">${esc(chip)}</span>
      <span class="pq-name" title="${esc(row.destRel || row.rel)}">${esc(node.name)}</span>
      <span class="pq-meta">${esc(formatSize(Number(row.size) || 0))} · ${esc(row.targetName || row.targetId || '')}</span>
      ${button}
    </div>${row.reason ? `<div class="pq-reason" style="padding-left:${pad + 6}px">${esc(row.reason)}</div>` : ''}`;
  }
  const id = node.kind === 'bundle' ? `b:${node.id}` : `d:${node.bundleId}:${node.path}`;
  const open = publishQueueState.expanded.has(id);
  const inner = open
    ? `${(node.children || []).map((child) => queueNodeHtml(child, depth + 1)).join('')}`
      + `${(node.files || []).map((file) => queueNodeHtml(file, depth + 1)).join('')}`
    : '';
  const button = node.publishable > 0
    ? `<button type="button" class="pq-mini" data-action="ufs-publish-queue-group"
        data-pq-bundle="${esc(node.kind === 'bundle' ? node.id : node.bundleId)}"
        data-pq-path="${esc(node.kind === 'bundle' ? '' : node.path)}"
        title="发布这${node.kind === 'bundle' ? '个 bundle' : '个目录'}下所有可发布的文件（${node.publishable} 个）">发布这组</button>`
    : '';
  return `<div class="pq-row pq-group" style="padding-left:${pad}px">
    <span class="ph-arrow" data-action="ufs-publish-queue-toggle" data-pq-id="${esc(id)}">${open ? '▾' : '▸'}</span>
    <span class="pq-name" data-action="ufs-publish-queue-toggle" data-pq-id="${esc(id)}" style="cursor:pointer">${esc(node.name)}${node.kind === 'bundle' ? '' : '/'}</span>
    <span class="pq-meta">${node.count} 个 · ${esc(formatSize(node.bytes))} · 可发布 ${node.publishable}</span>
    ${button}
  </div>${inner}`;
}

function renderPublishQueuePanel() {
  const host = $('ufsPublishQueue');
  if (host) host.innerHTML = publishQueueHtml();
}

async function loadPublishQueue() {
  publishQueueState.loading = true;
  publishQueueState.error = '';
  renderPublishQueuePanel();
  try {
    const data = await readPublishQueue();
    publishQueueState.rows = Array.isArray(data.rows) ? data.rows : [];
    publishQueueState.skipped = data.skipped || {};
    publishQueueState.loaded = true;
    if (!data.ok) publishQueueState.error = '没有可发布的目标网盘：先给网盘登记打上 public_target 标签';
  } catch (err) {
    publishQueueState.error = String(err?.message || err);
  } finally {
    publishQueueState.loading = false;
    renderPublishQueuePanel();
  }
}

/** 按 bundle(+目录前缀) 收集可发布的行键。 */
function queueKeysFor(bundleId, prefix) {
  const keys = new Set();
  for (const row of publishQueueState.rows) {
    if (String(row.bundleId || '') !== String(bundleId || '')) continue;
    const rel = String(row.rel || '');
    if (prefix && !(rel === prefix || rel.startsWith(`${prefix}/`))) continue;
    if (!isPublishable(row)) continue;
    keys.add(queueRowKey(row));
  }
  return keys;
}

async function publishQueueKeys(keys) {
  if (!keys || !keys.size) { status('这一组没有可发布的文件'); return; }
  try {
    const result = await runPublicPublish({
      onProgress: status,
      only: { files: filesFilterOfKeys(keys), targets: targetsFilterOfKeys(keys) },
      onlyPairs: keys,
    });
    if (result && result.reason === 'cancelled') status('已取消发布');
    // 凭据没配好：不进逐文件失败，直接在清单顶部给一条带「去设置凭据」的提示。
    if (result && result.reason === 'credential') {
      const target = result.credentialTarget || {};
      publishQueueState.credential = {
        targetId: target.targetId || '',
        targetName: target.targetName || target.targetId || '',
        code: target.code || '',
        message: String(result.message || '网盘凭据需要处理'),
      };
      renderPublishQueuePanel();
    } else if (result && (result.ok || result.runId)) {
      publishQueueState.credential = null;
    }
    if (result && (result.ok || result.runId)) {
      await loadPublishQueue();
      if (publishHistoryState.open) await refreshPublishHistory();
    }
  } catch (err) {
    showError(err);
  }
}

async function refreshPublishHistory() {
  publishHistoryState.loading = true;
  publishHistoryState.error = '';
  renderPublishHistoryPanel();
  try {
    publishHistoryState.rows = await readPublishHistory();
    publishHistoryState.loaded = true;
  } catch (err) {
    publishHistoryState.error = String(err?.message || err);
  } finally {
    publishHistoryState.loading = false;
    renderPublishHistoryPanel();
  }
}

/**
 * 本机路径 → 全局卷路径（volumeId + 卷内相对路径）。
 * /ufs/ 只存这种跨设备稳定的地址，不把 C:\ 这类本机盘符写进索引。
 */
function relInVolume(abs) {
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(String(abs || '').trim());
  if (!match) return null;
  return {
    letter: `${match[1].toUpperCase()}:`,
    rel: match[2].split(/[\\/]+/).filter(Boolean).join('/'),
  };
}

async function localVolumeForPath(abs) {
  const parsed = relInVolume(abs);
  if (!parsed) return null;
  const info = await localHostInfoFor().catch(() => null);
  const volumeId = info?.volumes?.[parsed.letter[0]];
  if (!volumeId) return null;
  return { volumeId, rel: parsed.rel };
}

async function localPathForVolume(volumeId, rel) {
  const info = await localHostInfoFor().catch(() => null);
  for (const [letter, id] of Object.entries(info?.volumes || {})) {
    if (id !== volumeId) continue;
    const parts = String(rel || '').split('/').filter(Boolean);
    return `${letter}:\\${parts.join('\\')}`;
  }
  return null;
}

function volumeSource(volumeId, rel) {
  return { kind: 'volume', volumeId, rel, path: treePath(volumeId, rel) };
}

/**
 * 一次请求递归采集目录：服务端流式返回目录/文件节点和文件 SHA-256。
 * 不再对每个子目录调用 /api/list，避免大目录产生请求爆炸。
 * hash 默认关闭：采集只要目录树与体积，内容 hash 留到发布阶段按需补算。
 */
async function collectUfsTreeFromServer(root, onProgress, { hash = false } = {}) {
  const nodes = [];
  const seen = new Set();
  let summary = null;
  let failure = null;
  await apiPostNdjson('/api/ufs/scan', { path: root, hash }, {
    onEvent(event) {
      if (!event || typeof event !== 'object') return;
      if (event.type === 'dirs' || event.type === 'files') {
        for (const row of Array.isArray(event.rows) ? event.rows : []) {
          const key = `${row?.type === 'file' ? 'file' : 'dir'}:${String(row?.rel || '')}`;
          if (seen.has(key)) continue;
          seen.add(key);
          nodes.push(row);
        }
        return;
      }
      if (event.type === 'progress') {
        onProgress?.(event);
        return;
      }
      if (event.type === 'done') {
        summary = event.summary || null;
        return;
      }
      if (event.type === 'error') failure = new Error(event.error || 'UFS 采集失败');
    },
  });
  if (failure) throw failure;
  if (!summary) throw new Error('UFS 采集没有返回完成摘要');
  if (!nodes.some((node) => node?.type !== 'file' && String(node?.rel || '') === '')) {
    nodes.unshift({ type: 'dir', rel: '', name: root.split(/[\\/]/).filter(Boolean).pop() || root, mtime: null });
  }
  return { nodes, summary };
}

async function hashUfsFile(path, { hash = true } = {}) {
  return api('/api/ufs/hash', {
    method: 'POST',
    body: JSON.stringify({ path, hash }),
  });
}

/** 取写 /ufs/ 用的数据组连接；首屏还没连上时等一会儿，别直接丢一次写入。 */
async function ufsWriteFs() {
  let fs = getDataGroupFs();
  if (fs) return fs;
  const reason = String(syncState()?.reason || '');
  // 压根没有数据组时等多久都不会变：直接带着原因返回，别让界面停在「等待」上。
  if (reason.includes('未找到')) {
    ufsBlockedReason = reason;
    return null;
  }
  status('等待数据同步组就绪…');
  fs = await waitForDataGroupFs(5000);
  if (!fs) ufsBlockedReason = String(syncState()?.reason || '');
  return fs;
}

/** 上一次取数据组失败的原因，给状态栏拼提示用。 */
let ufsBlockedReason = '';

/** 数据组不可用时的统一提示文案：说清为什么、去哪儿连。 */
function ufsBlockedText(action) {
  const reason = ufsBlockedReason || String(syncState()?.reason || '数据同步组未连接');
  return `${action}没有执行：${reason}（「更多 → 同步收藏」里连接一个数据组）`;
}

/**
 * 已经存在的 bundle 索引（entryId → 年份/路径）。
 * 打标签时先查这里：对象已经在 UFS 里就只补标签，不重新 hash 一遍整棵树。
 * 会话内建一次，新写入的 bundle 会即时登记，避免同一批操作里重复扫描。
 */
let ufsBundleIndex = null;

async function loadUfsBundleIndex(fs) {
  if (ufsBundleIndex) return ufsBundleIndex;
  const map = new Map();
  const years = await listUfsBundleYears(fs).catch(() => []);
  for (const row of Array.isArray(years) ? years : []) {
    const listed = await listUfsBundles(fs, row.year).catch(() => null);
    for (const bundle of listed?.bundles || []) {
      if (!bundle?.id) continue;
      map.set(bundle.id, { year: row.year, path: bundle.bundlePath || null });
    }
  }
  ufsBundleIndex = map;
  return map;
}

/** 写 bundle 根节点的标签片：并集追加，remove 里的按不区分大小写删掉。 */
async function setUfsRootTags(bundleId, { add = [], remove = [] } = {}) {
  const connected = getConnectedFs();
  if (!connected?.fp || !bundleId) {
    ufsTagError = connected?.blockReason || '数据同步组未连接';
    return false;
  }
  try {
    const existing = await readUfsTags(connected, bundleId);
    const { tags, changed } = mergeNodeTags(existing.get('') || [], { add, remove });
    if (!changed) {
      ufsTagError = '';
      return true;
    }
    await setUfsNodesTags(connected, bundleId, [{ rel: '', tags }], {
      host: String(HOST.host || 'zip-browser'),
    });
    ufsRootTagsCache.delete(bundleId);
    // 本地行上的展示也失效，下次渲染重新从 /ufs/ 拉。
    ufsLocalTagsByPath.clear();
    ufsTagError = '';
    return true;
  } catch (err) {
    ufsTagError = String(err?.message || err || '写标签片失败');
    return false;
  }
}

/**
 * 把一个本地文件/目录放进 /ufs/，再把标签并到 bundle 根节点。
 * 已有 bundle 就复用（不重复扫描），没有才按归档口径新建；打标签和 archive 共用。
 */
async function ensureUfsForPath(fs, { path, name, dir, mtime = null, btime = null, size = null, tags = [] }) {
  if (!fs) throw new Error('数据同步组未就绪');
  const global = await localVolumeForPath(path);
  if (!global) throw new Error(`无法生成全局路径：${path} 所在磁盘没有卷 ID`);
  const now = Date.now();
  const entry = makeUfsEntry({
    name,
    type: dir ? 'dir' : 'file',
    source: volumeSource(global.volumeId, global.rel),
    addedAt: now,
    mtime: dir ? null : mtime,
    size: dir ? null : (Number.isFinite(Number(size)) ? Number(size) : null),
  }, now);

  const index = await loadUfsBundleIndex(fs);
  let result = null;
  let summary = null;
  if (!index.has(entry.id)) {
    const collected = await collectUfsPayload({ path, name, dir, mtime, size });
    summary = collected.summary;
    const year = ufsArchiveYear(entry, collected.birthtime || btime);
    status(`正在把 ${name} 放入 /ufs/${year}/…`);
    result = await writeUfsBundle(fs, entry, collected.nodes, { now, summary, year });
    index.set(entry.id, { year: result.year, path: result.path });
  }
  const tagged = await setUfsRootTags(entry.id, { add: tags });
  if (result) await flushUfs();
  return { entry, result, summary, created: Boolean(result), tagged };
}

/**
 * 打标签顺带放进 /ufs/。`hide` 是本地显示用的标签，不写进 UFS。
 * 数据组没连上就不硬等，返回 no-fs 让调用方明确提示「只存在本地」。
 */
async function syncTagsIntoUfs(path, tags, { dir = false } = {}) {
  const list = (Array.isArray(tags) ? tags : [])
    .map((tag) => String(tag ?? '').trim())
    .filter((tag) => tag && !isHideTag(tag));
  if (!path || !list.length) return { ok: true, skipped: true };
  const fs = getDataGroupFs();
  if (!fs) return { ok: false, reason: String(syncState()?.reason || '数据同步组未连接') };
  try {
    const res = await ensureUfsForPath(fs, { path, name: winBasename(path) || path, dir, tags: list });
    if (!res?.tagged) return { ...res, ok: false, reason: '标签片没写进去（数据组未连接）' };
    return { ...res, ok: true };
  } catch (err) {
    return { ok: false, reason: String(err?.message || err) };
  }
}

/** 从 /ufs/ 的 bundle 根节点摘掉标签；对象不在 UFS 里就直接跳过。 */
async function removeTagsFromUfs(path, tags) {
  const list = (Array.isArray(tags) ? tags : []).map((tag) => String(tag ?? '').trim()).filter(Boolean);
  if (!path || !list.length) return false;
  const fs = getDataGroupFs();
  if (!fs) return false;
  const global = await localVolumeForPath(path).catch(() => null);
  if (!global) return false;
  const bundleId = makeUfsEntry({
    name: winBasename(path) || path,
    type: 'file',
    source: volumeSource(global.volumeId, global.rel),
  }).id;
  const index = await loadUfsBundleIndex(fs).catch(() => null);
  if (!index?.has(bundleId)) return false;
  return setUfsRootTags(bundleId, { remove: list });
}

/**
 * 采集一个本地文件/目录的 UFS 节点。
 * 目录走流式扫描（不读内容）；文件默认算 hash，hash=false 只 stat、节点留成「待补算」。
 */
async function collectUfsPayload({ path, name, dir, mtime, size }, { hash = true } = {}) {
  if (dir) {
    status(`正在采集 ${name} 的目录树与体积（不读文件内容）…`);
    const collected = await collectUfsTreeFromServer(path, (event) => {
      const pieces = [
        `${Number(event.dirs) || 0} 个目录`,
        `${Number(event.files) || 0} 个文件`,
        formatSize(Number(event.bytes) || 0),
      ];
      status(`正在采集 ${name}：${pieces.join(' · ')}`);
    }, { hash: false });
    return { nodes: collected.nodes, summary: collected.summary, birthtime: null };
  }
  status(hash ? `正在计算 ${name} 的 SHA-256…` : `正在读取 ${name} 的文件信息（不算 hash）…`);
  const hashed = await hashUfsFile(path, { hash });
  return {
    nodes: [{
      type: 'file',
      rel: '',
      name,
      size: Number(hashed.size) || (Number.isFinite(size) ? size : 0),
      mtime: Number(hashed.mtime) || mtime,
      // 明确要求不算 hash 时丢弃返回值里的 hash：旧版服务可能仍会算，前端不认它。
      hash: hash ? (hashed.hash || null) : null,
    }],
    summary: {
      dirs: 0,
      files: 1,
      size: Number(hashed.size) || (Number.isFinite(size) ? size : 0),
      partial: false,
      hashFailed: 0,
    },
    // 服务端 stat 的创建时间；缺失时返回 null，由 archiveYearOf 逐级退回。
    birthtime: Number(hashed.birthtime) || null,
  };
}

/**
 * 单个对象加入 /ufs/ 的核心：采集 → 写 bundle（年份取加入年，不打 archive 标签）。
 * 行内菜单与批量按钮共用这一份逻辑；zip 内条目由调用方先挡掉。
 * hash=false 表示只 stat 不读内容，节点落成 hashPending。
 */
async function addUfsOne(fs, { path, name, dir, mtime = null, size = null }, { hash = true } = {}) {
  const global = await localVolumeForPath(path);
  if (!global) throw new Error(`无法生成全局路径：${path} 所在磁盘没有卷 ID`);
  const now = Date.now();
  const entry = makeUfsEntry({
    name,
    type: dir ? 'dir' : 'file',
    source: volumeSource(global.volumeId, global.rel),
    addedAt: now,
    mtime: dir ? null : mtime,
    size: dir ? null : (Number.isFinite(size) ? size : null),
  }, now);
  const { nodes, summary } = await collectUfsPayload({ path, name, dir, mtime, size }, { hash });
  const result = await writeUfsBundle(fs, entry, nodes, { now, summary });
  return { entry, result, nodes, summary };
}

async function addUfsFromElement(element, { hash = true } = {}) {
  const fs = await ufsWriteFs();
  if (!fs) {
    status(ufsBlockedText('加入 /ufs/'), true);
    return;
  }
  const path = element.dataset.path || '';
  const name = element.dataset.name || winBasename(path);
  const dir = element.dataset.dir === '1';
  const mtime = Number(element.dataset.mtime) || null;
  const size = element.dataset.size === '' ? null : Number(element.dataset.size);
  if (String(path).startsWith('zip:')) {
    status('压缩包内的条目不能单独加入 /ufs/：请先解压，或把整份压缩包加入', true);
    return;
  }

  status(dir
    ? `正在写入 /ufs/：${name}…`
    : `正在写入 /ufs/：${String(name)}…`);
  const { result, nodes, summary } = await addUfsOne(fs, { path, name, dir, mtime, size }, { hash });
  await flushUfs();
  const text = dir
    ? `已加入 /ufs/${result.year}/${name}：${summary.dirs} 个目录 / ${summary.files} 个文件 / ${formatSize(summary.size)}${summary.partial ? '（部分不可读）' : ''}`
    : `已加入 /ufs/${result.year}/${name}：${hash ? String(nodes[0]?.hash || '') : '未算 hash（发布时补算）'}`;
  status(text, Boolean(summary.partial));
  if (current().kind === 'ufs' || current().kind === 'ufs-tree') render(current()).catch(showError);
}

/** 批量加入 /ufs/：逐个写 bundle，单项失败不连累后面；zip 内条目跳过并计数。 */
async function addSelectedToUfs(element, { hash = true } = {}) {
  const items = selectedItems();
  if (!items.length) {
    status('没有选中项');
    return;
  }
  const fs = await ufsWriteFs();
  if (!fs) {
    status(ufsBlockedText('加入 /ufs/'), true);
    return;
  }
  if (element) element.disabled = true;
  let done = 0;
  let skipped = 0;
  const failed = [];
  try {
    for (const item of items) {
      if (String(item.path || '').startsWith('zip:')) {
        skipped += 1;
        continue;
      }
      status(`正在加入 /ufs/ ${done + failed.length + 1}/${items.length}：${item.name}${hash ? '…' : '（不算 hash）…'}`);
      try {
        // eslint-disable-next-line no-await-in-loop -- 逐项写入，进度要能看见，失败也不连累后面
        await addUfsOne(fs, {
          path: item.path,
          name: item.name,
          dir: Boolean(item.dir),
          mtime: Number(item.mtime) || null,
          size: Number.isFinite(Number(item.size)) ? Number(item.size) : null,
        }, { hash });
        done += 1;
      } catch (err) {
        failed.push(`${item.name}：${err?.message || err}`);
      }
    }
  } finally {
    resetTrashSelection();
  }
  await flushUfs().catch(() => {});
  const notes = [];
  if (skipped) notes.push(`压缩包内 ${skipped} 项跳过（zip 条目无法单独加入）`);
  if (failed.length) notes.push(`${failed.length} 项失败：${failed[0]}`);
  status(done
    ? `已加入 /ufs/ ${done} 项（年份取加入年，未打 archive 标签${hash ? '' : '，未算 hash（发布时补算）'}）${notes.length ? `；${notes.join('；')}` : ''}`
    : `加入 /ufs/ 失败：${notes[0] || '没有可处理的项'}`, failed.length > 0);
  // 批量结束后整列重绘：UFS 里多了 bundle，行上也可能出现对应提示。
  render(current()).catch(showError);
}

/**
 * 单个对象的 archive 核心：采集 → 按口径定年份 → 写 bundle → 打 archive 标签。
 * 文件按自己的创建时间落年份目录；目录整棵子树仍留在一个 bundle 里，年份用加入年。
 * 行内菜单和批量 archive 共用这一份逻辑。
 */
async function archiveOne(fs, { path, name, dir, mtime = null, btime = null, size = null }) {
  const global = await localVolumeForPath(path);
  if (!global) throw new Error(`无法生成全局路径：${path} 所在磁盘没有卷 ID`);
  const now = Date.now();
  const entry = makeUfsEntry({
    name,
    type: dir ? 'dir' : 'file',
    source: volumeSource(global.volumeId, global.rel),
    addedAt: now,
    mtime: dir ? null : mtime,
    size: dir ? null : (Number.isFinite(size) ? size : null),
  }, now);

  const { nodes, summary, birthtime } = await collectUfsPayload({ path, name, dir, mtime, size });
  const year = ufsArchiveYear(entry, birthtime || btime);

  status(dir
    ? `正在 archive 到 /ufs/${year}/：${summary.dirs} 个目录 / ${summary.files} 个文件 / ${formatSize(summary.size)}…`
    : `正在 archive 到 /ufs/${year}/：${String(nodes[0]?.hash || name)}…`);
  const result = await writeUfsBundle(fs, entry, nodes, { now, summary, year });
  if (ufsBundleIndex) ufsBundleIndex.set(entry.id, { year: result.year, path: result.path });
  // 归档时把本地已有的标签一起带进 bundle（hide 只是本机显示用，不写）。
  const localTags = manualTagsForDir(path).filter((tag) => !isHideTag(tag));
  // 先写标签再催同步：flush 只是尽力而为，卡住在它上面会连标签都写不进去。
  const tagged = await tagArchivedBundle(entry.id, localTags);
  await flushUfs();
  return { entry, result, nodes, summary, tagged };
}

/** 行内「⋯ → archive」：读 dataset，转给 archiveOne，再把结果写进状态栏。 */
async function archiveFromElement(element) {
  const fs = await ufsWriteFs();
  if (!fs) {
    status(ufsBlockedText('archive'), true);
    return;
  }
  const path = element.dataset.path || '';
  const name = element.dataset.name || winBasename(path);
  const dir = element.dataset.dir === '1';
  const mtime = Number(element.dataset.mtime) || null;
  const btime = Number(element.dataset.btime) || null;
  const size = element.dataset.size === '' ? null : Number(element.dataset.size);
  try {
    const { result, nodes, summary, tagged } = await archiveOne(fs, {
      path, name, dir, mtime, btime, size,
    });
    const text = dir
      ? `已 archive 到 /ufs/${result.year}/${name}：${summary.dirs} 个目录 / ${summary.files} 个文件 / ${formatSize(summary.size)}${summary.partial ? '（部分不可读）' : ''}`
      : `已 archive 到 /ufs/${result.year}/${name}：${String(nodes[0]?.hash || '')}`;
    status(`${text}${tagged ? '，已打 archive 标签' : `，archive 标签未写入${ufsTagError ? `（${ufsTagError}）` : '（数据组未连接）'}`}`, Boolean(summary.partial));
  } catch (err) {
    status(`archive 失败：${err?.message || err}`, true);
    return;
  }
  if (current().kind === 'ufs' || current().kind === 'ufs-tree') render(current()).catch(showError);
  else refreshRowTags(path);
}

/**
 * 批量 archive：勾选里的每一项各自成一个 bundle（一个对象一个 bundle，不合并）。
 * 串行执行并在状态栏报进度；单项失败不影响后面的项。
 */
async function archiveSelectedItems(element) {
  const items = selectedItems();
  if (!items.length) {
    status('没有选中项');
    return;
  }
  const fs = await ufsWriteFs();
  if (!fs) {
    status(ufsBlockedText('archive'), true);
    return;
  }
  if (element) element.disabled = true;
  let done = 0;
  const failed = [];
  try {
    for (const item of items) {
      status(`正在 archive ${done + failed.length + 1}/${items.length}：${item.name}…`);
      try {
        // eslint-disable-next-line no-await-in-loop -- 逐项写入，进度要能看见，失败也不连累后面
        await archiveOne(fs, {
          path: item.path,
          name: item.name,
          dir: Boolean(item.dir),
          mtime: Number(item.mtime) || null,
          size: Number.isFinite(Number(item.size)) ? Number(item.size) : null,
        });
        done += 1;
      } catch (err) {
        failed.push(`${item.name}：${err?.message || err}`);
      }
    }
  } finally {
    resetTrashSelection();
  }
  status(done
    ? `已 archive ${done} 项到 /ufs/（文件按创建年、目录按加入年，均打 archive 标签）${failed.length ? `；${failed.length} 项失败：${failed[0]}` : ''}`
    : `archive 失败：${failed[0] || '没有可处理的项'}`, failed.length > 0);
  // 批量结束后整页重列：行上的 archive chip 要跟着出现。
  render(current()).catch(showError);
}

/** 给 bundle 根节点补标签（archive 固定带上，另可带本地已有标签），已有标签原样保留。 */
async function tagArchivedBundle(bundleId, extra = []) {
  return setUfsRootTags(bundleId, { add: [...(Array.isArray(extra) ? extra : []), 'archive'] });
}

/**
 * 早期 archive 因为 flush 卡住没写上 archive 标签：把本页缺这个标签的 bundle 补上。
 * 已有其它标签（比如从本地带过来的 public）一律保留，只做并集；
 * 只动 /ufs 里的标签，不碰本地文件，也不改 bundle 内容。
 */
async function backfillArchiveTags(year) {
  const bundles = Array.isArray(ufsView?.bundles) ? ufsView.bundles : [];
  const list = bundles.filter((bundle) => !String(year) || String(bundle.year ?? year) === String(year));
  const connected = getConnectedFs();
  if (!connected?.fp) {
    status('标签补不上：数据同步组未连接', true);
    return;
  }
  let done = 0;
  let kept = 0;
  let failed = 0;
  for (const bundle of list) {
    try {
      // eslint-disable-next-line no-await-in-loop -- 逐项读写标签片，进度可见
      const existing = await readUfsTags(connected, bundle.id);
      const current = existing.get('') || [];
      if (current.some((tag) => String(tag).toLowerCase() === 'archive')) {
        kept += 1;
        continue;
      }
      // eslint-disable-next-line no-await-in-loop -- 同上
      const ok = await tagArchivedBundle(bundle.id);
      if (ok) done += 1;
      else failed += 1;
    } catch {
      failed += 1;
    }
  }
  await flushUfs();
  status(`已补 archive 标签 ${done} 个${kept ? `，本来就有 ${kept} 个` : ''}${failed ? `，${failed} 个失败${ufsTagError ? `（${ufsTagError}）` : ''}` : ''}`, failed > 0);
  if (current().kind === 'ufs') render(current()).catch(showError);
}

async function openUfsEntry(entry) {
  if (!entry) return;
  if (entry.bundlePath) {
    navigate({ kind: 'ufs-tree', path: entry.bundlePath, id: entry.id });
    return;
  }
  const src = entry.source || {};
  if (entry.type === 'dir') {
    if (src.kind === 'volume' && src.volumeId) {
      const local = await localPathForVolume(src.volumeId, src.rel || '');
      if (local) {
        try {
          await api(`/api/list?path=${encodeURIComponent(local)}`);
          navigate({ kind: 'dir', path: local });
          return;
        } catch { /* 本机没有这个卷或目录，退回只读卷树 */ }
      }
      navigate({ kind: 'hd', path: treePath(src.volumeId, src.rel || '') });
      return;
    }
    if (src.kind === 'local' && src.path) {
      try {
        await api(`/api/list?path=${encodeURIComponent(src.path)}`);
        navigate({ kind: 'dir', path: src.path });
      } catch {
        const virtual = await treePathForLocalPath(src.path).catch(() => null);
        if (virtual) {
          status(`本机没有 ${src.path}，已切到数据组只读结构`);
          navigate({ kind: 'hd', path: virtual });
          return;
        }
        throw new Error(`来源目录不可用：${src.path}`);
      }
      return;
    }
    throw new Error('这个目录没有可用的来源');
  }
  if (src.kind === 'zip' && src.zipPath) {
    await openZipBookmark({ zipPath: src.zipPath, entry: src.entry || '', label: entry.name });
    return;
  }
  if (src.kind === 'volume' && src.volumeId) {
    const local = await localPathForVolume(src.volumeId, src.rel || '');
    if (local) {
      await previewFile(local, entry.name, winDirname(local));
      return;
    }
    const parent = String(src.rel || '').split('/').filter(Boolean).slice(0, -1).join('/');
    navigate({ kind: 'hd', path: treePath(src.volumeId, parent) });
    status('这个文件所在的卷不在本机，已显示所在目录的只读结构');
    return;
  }
  if (src.kind === 'local' && src.path) {
    await previewFile(src.path, entry.name, winDirname(src.path));
    return;
  }
  throw new Error('这个文件没有可用的来源');
}

function ufsParentRel(rel) {
  const parts = String(rel || '').split('/').filter(Boolean);
  return parts.slice(0, -1).join('/');
}

function ufsFormatTime(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '—';
  return new Date(n).toLocaleString('zh-CN', { hour12: false });
}

function buildUfsTree(meta, nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  const byId = new Map();
  for (const node of list) {
    if (node?.id) byId.set(node.id, { ...node, children: [] });
  }
  const rootId = meta.rootNodeId || byId.keys().next().value;
  let root = byId.get(rootId);
  if (!root) {
    root = {
      type: meta.type === 'file' ? 'file' : 'dir',
      id: rootId,
      rel: '',
      name: meta.name,
      parentId: null,
      children: [],
    };
    byId.set(root.id, root);
  }
  for (const node of byId.values()) {
    if (node.id === root.id) continue;
    let parentId = node.parentId;
    if (!parentId && node.rel) parentId = ufsNodeId('dir', ufsParentRel(node.rel));
    if (!parentId || !byId.has(parentId)) parentId = root.id;
    if (node.type === 'dir' && node.id === parentId) continue;
    byId.get(parentId).children.push(node);
  }
  const sortRows = (rows) => rows.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return String(a.name).localeCompare(String(b.name), 'zh-CN', { numeric: true });
  });
  for (const node of byId.values()) sortRows(node.children);
  root.children = sortRows(root.children);
  return { root, byId };
}

function ufsRootTagsInner(view) {
  const rel = '';
  const tags = (view.tags && view.tags.get(rel)) || [];
  return tags.map((tag) => ufsTagChip(tag, rel)).join('')
    + `<button type="button" class="tz-add" data-action="ufs-tag-add" data-rel="${rel}" title="给整份快照打标签（public 表示发布整份）">+标签</button>`;
}

/** 快照里「待补算 hash」的文件节点数（含单文件 bundle 的根节点）。 */
function ufsPendingHashCount(view) {
  let count = 0;
  for (const node of view?.byId?.values() || []) {
    if (node && node.type === 'file' && !node.hash && !node.hashError) count += 1;
  }
  return count;
}

function ufsTreeHeaderHtml(view) {
  const meta = view.meta || {};
  const summary = meta.summary || {};
  const isFile = meta.type === 'file';
  const badge = ufsLocalStateBadge(view.localState, meta.type);
  // 单个文件快照：能打开文件，也要能打开它所在的本机目录。
  const localButton = view.localState?.kind === 'ok'
    ? `<button type="button" data-action="ufs-open-local" style="margin-left:8px">${isFile ? '打开本地文件' : '打开本地目录'}</button>`
      + (isFile ? '<button type="button" data-action="ufs-open-local-parent" style="margin-left:6px">打开所在目录</button>' : '')
    : '';
  const partial = summary.partial ? `<span style="color:#c0392b;margin-left:8px">部分不可读</span>` : '';
  const hashFailedCount = Number(summary.hashFailed) || 0;
  const hashFailed = hashFailedCount > 0
    ? `<button type="button" data-action="ufs-hash-failed" title="查看是哪几个文件失败、失败原因" style="margin-left:8px;padding:0;border:0;background:none;color:#c0392b;text-decoration:underline;cursor:pointer;font:inherit">${hashFailedCount} 个文件 hash 失败</button>`
    : '';
  // 采集默认不读内容，所以「待补算」是常态，不是异常。
  // 数量按树里的节点实算，不用 meta.summary.hashPending：summary 口径把根节点排除在外，
  // 而「单个文件的快照」整个 bundle 就一个根文件，用它算会永远是 0、按钮不出现。
  const hashPendingCount = ufsPendingHashCount(view);
  // 补算是按整份 bundle 做的：源文件在本机的才算，算完写回这份 bundle（写一次，不多次写数据组）。
  const hashPending = hashPendingCount > 0
    ? `<button type="button" data-action="ufs-hash-backfill" title="给这份快照里「待补算」的文件补 SHA-256：源文件在本机（同一块卷、文件还在）的才算，算完写回这份 bundle；源文件不在本机的保持待补算" style="margin-left:8px;padding:0;border:0;background:none;color:var(--accent);text-decoration:underline;cursor:pointer;font:inherit">${hashPendingCount} 个文件待补算 hash · 补算</button>`
    : '';
  const hint = isFile
    ? '这是 UFS 快照；本机来源文件可用时可打开实时文件。'
    : '这是 UFS 快照；本机源目录可用时可额外打开实时目录。';
  // 副本账读没读到要说清：「副本 0」和「副本 ?」是两件事。
  const copyLine = view.copyIndex
    ? `<p class="stage-hint">副本账已读到 ${view.copyIndex.byId?.size || 0} 条事实，行上「副本 N · 盘符」就是这份文件的 active 副本</p>`
    : `<p class="stage-hint" style="color:#c0392b">副本账没读到${(view.copyIssues || []).length ? `：${esc(view.copyIssues.join('；'))}` : '（数据同步组未就绪）'}——行上的「副本 ?」不代表没有副本</p>`;
  return `<h2 class="stage-title">UFS · ${esc(meta.name)}</h2>
    <p class="stage-hint">${esc(ufsSourceWhere(meta.source))} · 加入 ${meta.addedAt ? new Date(meta.addedAt).toLocaleString('zh-CN', { hour12: false }) : '—'}</p>
    <p class="stage-hint">${Number(summary.dirs) || 0} 个目录 · ${Number(summary.files) || 0} 个文件 · ${formatSize(Number(summary.size) || 0)}${partial}${hashFailed}${hashPending}</p>
    <p class="stage-hint">整份快照标签：<span class="row-tags ufs-row-tags" id="ufsRootTags" data-ufs-rel="">${ufsRootTagsInner(view)}</span></p>
    ${copyLine}
    <p class="stage-hint" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">${badge}${localButton}
      <span style="color:var(--text-3)">${hint}</span>
    </p>`;
}

/** 快照里 hash 读取失败的节点：扫描时把 node.hashError 写进了 bundle，这里直接取出来展示。 */
function ufsHashFailedNodes(view) {
  const rows = [];
  for (const node of view?.byId?.values() || []) {
    if (node && node.hashError) rows.push(node);
  }
  return rows.sort((a, b) => String(a.rel || '').localeCompare(String(b.rel || ''), 'zh-CN', { numeric: true }));
}

function openUfsHashFailedDialog() {
  const view = ufsTreeView;
  if (!view) return;
  const rows = ufsHashFailedNodes(view);
  let modal = document.getElementById('ufsHashFailedModal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'ufsHashFailedModal';
    modal.className = 'modal hidden';
    modal.innerHTML = `<div class="modal-card">
      <div class="modal-head"><h2>hash 失败的文件</h2>
        <button type="button" class="modal-x" data-hf-close="1" aria-label="关闭">×</button></div>
      <p class="stage-hint" data-hf-summary></p>
      <div data-hf-body style="max-height:50vh;overflow:auto;font-size:12px"></div>
      <p class="stage-hint" style="margin-top:8px">这些文件在快照里仍然有效（有大小和时间），只是没有 hash，发布时会被判为内容不可比对。</p>
      <div class="modal-actions">
        <button type="button" data-hf-copy="1">复制清单</button>
        <button type="button" class="primary" data-hf-close="1">关闭</button>
      </div>
    </div>`;
    document.body.appendChild(modal);
    modal.addEventListener('click', async (event) => {
      if (event.target === modal || event.target.closest('[data-hf-close]')) {
        modal.classList.add('hidden');
        return;
      }
      if (event.target.closest('[data-hf-copy]')) {
        const list = ufsHashFailedNodes(ufsTreeView);
        const text = list.map((node) => `${node.rel || node.name}\t${node.hashError}`).join('\n');
        await copyUfsText(text);
        return;
      }
    });
  }
  modal.querySelector('[data-hf-summary]').textContent = rows.length
    ? `${rows.length} 个文件读取失败，原因即扫描时的报错原文（来自 bundle 里的 hashError 字段）。`
    : '这份快照没有 hash 失败的记录。';
  modal.querySelector('[data-hf-body]').innerHTML = rows.length
    ? rows.map((node) => `<div style="padding:7px 0;border-bottom:1px solid var(--border)">
        <div style="word-break:break-all">${esc(node.rel || node.name)}</div>
        <div style="color:#c0392b;word-break:break-all;margin-top:2px">${esc(node.hashError)}</div>
      </div>`).join('')
    : '<div style="color:var(--text-3)">无</div>';
  modal.classList.remove('hidden');
}

function ufsTagChip(tag, rel) {
  const cls = tag === PUBLIC_TAG ? 'tz-manual tz-public' : 'tz-manual';
  return `<span class="${cls}">${esc(tag)}<button type="button" class="tz-x" data-action="ufs-tag-remove" data-rel="${esc(rel)}" data-tag="${esc(tag)}" title="移除这个标签">×</button></span>`;
}

/** 把 UFS 标签写回数据组（追加事件片，不改旧片），然后就地刷新标签区。 */
async function commitUfsNodeTags(rel, tags) {
  const view = ufsTreeView;
  if (!view) return;
  const connected = getConnectedFs();
  if (!connected?.fp) {
    status('数据同步组还没就绪，标签未保存', true);
    return;
  }
  const clean = [];
  const seen = new Set();
  for (const tag of tags) {
    const value = String(tag ?? '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    clean.push(value);
  }
  await setUfsNodeTags(connected, view.meta.id, rel, clean, {
    host: String(HOST.host || 'zip-browser'),
  });
  if (!view.tags) view.tags = new Map();
  view.tags.set(String(rel || ''), clean);
  refreshUfsTags(String(rel || ''));
  status(`已保存标签${clean.length ? `：${clean.join('、')}` : '（已清空）'}`);
}

function refreshUfsTags(rel) {
  const view = ufsTreeView;
  if (!view) return;
  document.querySelectorAll('.ufs-row-tags[data-ufs-rel]').forEach((node) => {
    if ((node.dataset.ufsRel || '') !== rel) return;
    if (node.querySelector('.row-tag-input')) return; // 这行正在输入，别重写它的 DOM
    const tags = (view.tags && view.tags.get(rel)) || [];
    node.innerHTML = tags.map((tag) => ufsTagChip(tag, rel)).join('')
      + `<button type="button" class="tz-add" data-action="ufs-tag-add" data-rel="${esc(rel)}" title="给这个节点打标签">+标签</button>`;
  });
  const rootSlot = $('ufsRootTags');
  if (rootSlot && rel === '' && !rootSlot.querySelector('.row-tag-input')) {
    rootSlot.innerHTML = ufsRootTagsInner(view);
  }
}

/** UFS 树行内就地输入标签（逗号/顿号分隔），回车确认、Esc 取消。 */
function openUfsTagInput(button) {
  const host = button.closest('.ufs-row-tags');
  if (!host || host.querySelector('.row-tag-input')) return;
  const rel = button.dataset.rel || host.dataset.ufsRel || '';
  const view = ufsTreeView;
  const current = (view?.tags?.get(rel) || []).join('、');
  button.classList.add('hidden');
  const input = document.createElement('input');
  input.className = 'row-tag-input';
  input.maxLength = 128;
  input.placeholder = current ? `${current}，追加…` : '标签名，回车确认';
  input.autocomplete = 'off';
  host.appendChild(input);
  input.focus();
  let done = false;
  let onKeydown;
  let onBlur;
  const finish = async (commit) => {
    if (done) return;
    done = true;
    const value = input.value.trim();
    // 先解绑事件，避免 remove() 引发的 blur 再次进入 finish。
    input.removeEventListener('keydown', onKeydown);
    input.removeEventListener('blur', onBlur);
    if (input.parentNode) input.parentNode.removeChild(input);
    button.classList.remove('hidden');
    if (!commit || !value) return;
    const extra = value.split(/[,，、]+/).map((tag) => tag.trim()).filter(Boolean);
    const base = (view?.tags?.get(rel) || []);
    await commitUfsNodeTags(rel, [...base, ...extra]);
  };
  onKeydown = (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      finish(true).catch(showError);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      finish(false);
    }
  };
  onBlur = () => finish(true).catch(showError);
  input.addEventListener('keydown', onKeydown);
  input.addEventListener('blur', onBlur);
}

function ufsTagsHtml(view, rel) {
  const tags = (view.tags && view.tags.get(String(rel || ''))) || [];
  const chips = tags.map((tag) => ufsTagChip(tag, rel)).join('');
  return `<span class="row-tags ufs-row-tags" data-ufs-rel="${esc(rel || '')}">${chips}<button type="button" class="tz-add" data-action="ufs-tag-add" data-rel="${esc(rel || '')}" title="给这个节点打标签">+标签</button></span>`;
}

/**
 * 分层副本槽：这个文件在 `copies/` 账里有几份 active、分别落在哪块盘。
 * 渲染在 file-copy-ui（有单测），这里只把当前页面的视图状态递进去。
 */
function ufsCopyFactSlotHtml(view, node) {
  if (!view) return '';
  // 这个节点在副本账里的坐标：绑定型记录的 fileKey 是本地文件的，只能靠
  // (目标卷 + 卷内路径) 从 byRemote 反查，否则「增加 UFS 副本」在 UFS 里看不到。
  const remote = view.copyTarget
    ? { targetId: view.copyTarget.targetId, remotePath: remotePathUnder(view.copyTarget.rel, node.rel) }
    : null;
  const badge = ufsCopyFactBadgeHtml({
    index: view.copyIndex,
    meta: view.meta,
    node,
    letters: view.letters,
    remote,
  });
  if (!badge) return '';
  // 徽标单独可点：进「快照文件详情」看副本明细。stopPropagation 在点击处理里做，
  // 否则会冒泡到行上变成「打开文件」。
  return `<button type="button" class="ufs-copy-fact-btn" data-action="ufs-node-detail" data-id="${esc(node.id)}">${badge}</button>`;
}

function ufsTreeNodeRowHtml(view, node, depth) {
  const indent = Math.max(0, Number(depth) || 0) * 18;
  const tagSlot = ufsTagsHtml(view, node.rel);
  if (node.type === 'dir') {
    const children = node.children || [];
    const expanded = view.expanded.has(node.id);
    const caret = children.length ? (expanded ? '▾' : '▸') : '·';
    const childMeta = children.length ? `${children.length} 项` : '空目录';
    return `<div class="ufs-tree-row" data-action="ufs-tree-toggle" data-id="${esc(node.id)}" style="display:flex;align-items:center;gap:7px;padding:5px 4px 5px ${indent + 4}px;border-bottom:1px solid var(--border);cursor:pointer">
      <span style="width:14px;color:var(--text-3);text-align:center">${caret}</span>
      <span class="icon icon-dir"></span>
      <span style="font-size:13px">${esc(node.name)}</span>
      ${tagSlot}
      <span style="flex:1;min-width:0;font-size:10px;color:var(--text-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(childMeta)}${node.partial ? ' · 不可读' : ''}</span>
      <span style="font-size:10px;color:var(--text-3)">${esc(ufsFormatTime(node.mtime))}</span>
    </div>${expanded ? ufsTreeChildrenHtml(view, node, depth + 1) : ''}`;
  }
  const hash = node.hash || '';
  // 已 esc 的 HTML：hash 正常显示前缀；失败标红，鼠标悬停可看报错原文
  const hashHtml = hash
    ? esc(`${hash.slice(0, 19)}…`)
    : (node.hashError
      ? '<span style="color:#c0392b">hash 失败</span>'
      : (node.hashPending ? '<span class="ufs-hash-pending">待补算</span>' : '—'));
  const factSlot = ufsCopyFactSlotHtml(view, node);
  return `<div class="ufs-tree-row" data-action="ufs-node-open" data-id="${esc(node.id)}" style="display:flex;align-items:center;gap:7px;padding:5px 4px 5px ${indent + 4}px;border-bottom:1px solid var(--border);cursor:pointer">
    <span style="width:14px"></span>
    <span class="icon icon-file"></span>
    <span style="font-size:12px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(node.rel)}">${esc(node.name)}</span>
    ${tagSlot}
    ${factSlot}
    <span style="flex:1;min-width:0;font-size:10px;color:var(--text-3);text-align:right">${formatSize(Number(node.size) || 0)} · ${esc(ufsFormatTime(node.mtime))}</span>
    <button type="button" data-action="ufs-copy" data-text="${esc(hash || node.rel)}" title="${esc(node.hashError || hash || node.rel)}" style="font-size:10px;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${hashHtml}</button>
  </div>`;
}

function ufsTreeChildrenHtml(view, node, depth) {
  const children = node.children || [];
  if (!children.length) return '';
  const limit = Number(view.limits.get(node.id)) || 200;
  const shown = children.slice(0, limit);
  const more = children.length > shown.length
    ? `<button type="button" data-action="ufs-tree-more" data-id="${esc(node.id)}" style="margin:5px 4px 8px ${depth * 18 + 24}px">显示更多（剩余 ${children.length - shown.length} 项）</button>`
    : '';
  return shown.map((child) => ufsTreeNodeRowHtml(view, child, depth)).join('') + more;
}

/**
 * UFS 过滤：按文件名或卷内相对路径做子串匹配。
 * 大小写不敏感（纯 UI 便利，不改变标签/路径存储的大小写敏感语义）。
 */
function ufsFilterMatches(view, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const rows = [];
  for (const node of view.byId.values()) {
    if (!node || node.id === view.rootId) continue;
    if (String(node.name || '').toLowerCase().includes(q)
      || String(node.rel || '').toLowerCase().includes(q)) rows.push(node);
  }
  rows.sort((a, b) => String(a.rel || '').localeCompare(String(b.rel || ''), 'zh-CN', { numeric: true }));
  return rows;
}

/** 过滤结果按相对路径平铺，命中项在哪个深层目录都能直接看到。 */
function ufsFilterRowHtml(view, node) {
  const isDir = node.type === 'dir';
  const hash = node.hash || '';
  // 已 esc 的 HTML：hash 正常显示前缀；失败标红，鼠标悬停可看报错原文
  const hashHtml = hash
    ? esc(`${hash.slice(0, 19)}…`)
    : (node.hashError
      ? '<span style="color:#c0392b">hash 失败</span>'
      : (node.hashPending ? '<span class="ufs-hash-pending">待补算</span>' : '—'));
  const picked = view.selected?.has(node.id) ? ' checked' : '';
  // 过滤结果是多选列表：点整行切换勾选，打开/定位走独立的「打开」按钮。
  return `<div class="ufs-filter-row${picked ? ' is-picked' : ''}${isDir ? ' is-dir' : ''}" data-action="ufs-pick-row" data-id="${esc(node.id)}" title="${esc(node.rel || node.name)}">
    <input type="checkbox" class="ufs-pick" data-pick="${esc(node.id)}" aria-label="选择 ${esc(node.name)}"${picked}>
    <span class="icon ${isDir ? 'icon-dir' : 'icon-file'}"></span>
    <span class="ufs-filter-path">${esc(node.rel || node.name)}</span>
    ${ufsTagsHtml(view, node.rel)}
    ${isDir ? '' : ufsCopyFactSlotHtml(view, node)}
    <span class="ufs-filter-meta">${isDir ? '目录' : formatSize(Number(node.size) || 0)} · ${esc(ufsFormatTime(node.mtime))}</span>
    ${isDir ? '' : `<button type="button" data-action="ufs-copy" data-text="${esc(hash || node.rel)}" title="${esc(node.hashError || hash || node.rel)}" style="font-size:10px;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${hashHtml}</button>`}
    <button type="button" class="ufs-filter-open" data-action="ufs-filter-open" data-id="${esc(node.id)}" title="${isDir ? '在目录树中定位这个目录' : '打开这个文件'}">打开</button>
  </div>`;
}

/** 当前过滤词下的已显示结果（与列表渲染同一上限），供「全选当前结果」使用。 */
function ufsShownFilterRows() {
  const view = ufsTreeView;
  if (!view) return [];
  const query = String(view.filter || '').trim();
  return query ? ufsFilterMatches(view, query).slice(0, 500) : [];
}

function ufsSelectedNodes() {
  const view = ufsTreeView;
  if (!view) return [];
  return [...(view.selected || [])].map((id) => view.byId.get(id)).filter(Boolean);
}

/** 勾选状态是唯一事实源；整行点击和复选框点击都走这里，再统一重绘结果列表。 */
function ufsTogglePicked(id) {
  const view = ufsTreeView;
  if (!view || !id) return;
  if (!view.selected) view.selected = new Set();
  if (view.selected.has(id)) view.selected.delete(id);
  else view.selected.add(id);
  renderUfsTreeBody();
}

/** 过滤结果里的「打开」：目录展开到可见，文件沿用原来的打开逻辑。 */
async function ufsOpenFilterNode(id) {
  const view = ufsTreeView;
  if (!view) return;
  const node = view.byId.get(id);
  if (!node) return;
  if (node.type === 'dir') {
    let cursor = node;
    while (cursor) {
      view.expanded.add(cursor.id);
      if (!view.limits.has(cursor.id)) view.limits.set(cursor.id, 200);
      cursor = cursor.parentId ? view.byId.get(cursor.parentId) : null;
    }
    const input = $('ufsTreeFilter');
    if (input) input.value = '';
    view.filter = '';
    ufsFilterQuery = '';
    renderUfsTreeBody();
    const row = [...document.querySelectorAll('.ufs-tree-row')].find((item) => item.dataset.id === id);
    row?.scrollIntoView({ block: 'center' });
    return;
  }
  await ufsOpenFileNode(id);
}

function renderUfsSelectionCount() {
  const count = $('ufsSelectionCount');
  if (count) count.textContent = `已选 ${ufsSelectedNodes().length} 项`;
}

/** 勾选后批量写标签：一片事件写多个节点，标签大小写原样保留。 */
async function applyUfsBatchTags(mode) {
  const view = ufsTreeView;
  if (!view) return;
  const nodes = ufsSelectedNodes();
  if (!nodes.length) {
    status('请先在过滤结果里勾选节点', true);
    return;
  }
  const input = $('ufsBatchTagInput');
  const values = String(input?.value || '').split(/[,，、]+/).map((tag) => tag.trim()).filter(Boolean);
  if (!values.length) {
    status('请先输入标签名，多个用逗号或顿号分隔', true);
    return;
  }
  const connected = getConnectedFs();
  if (!connected?.fp) {
    status('数据同步组还没就绪，标签未保存', true);
    return;
  }
  const changes = nodes.map((node) => {
    const rel = String(node.rel || '');
    const base = view.tags?.get(rel) || [];
    const tags = mode === 'remove'
      ? base.filter((tag) => !values.includes(tag))
      : [...new Set([...base, ...values])];
    return { rel, tags };
  });
  await setUfsNodesTags(connected, view.meta.id, changes, {
    host: String(HOST.host || 'zip-browser'),
  });
  if (!view.tags) view.tags = new Map();
  for (const change of changes) view.tags.set(change.rel, change.tags);
  if (input) input.value = '';
  renderUfsTreeBody();
  status(`已给 ${nodes.length} 个节点${mode === 'remove' ? '移除' : '添加'}标签：${values.join('、')}`);
}

function renderUfsTreeBody() {
  const body = $('ufsTreeBody');
  if (!body || !ufsTreeView) return;
  const view = ufsTreeView;
  const query = String(view.filter || '').trim();
  const count = $('ufsFilterCount');
  if (query) {
    const matches = ufsFilterMatches(view, query);
    const shown = matches.slice(0, 500);
    if (count) count.textContent = matches.length
      ? `匹配 ${matches.length} 项${matches.length > shown.length ? `，显示前 ${shown.length} 项` : ''}`
      : '没有匹配项';
    body.innerHTML = shown.length
      ? shown.map((node) => ufsFilterRowHtml(view, node)).join('')
      : `<p class="stage-hint">没有匹配「${esc(query)}」的节点。</p>`;
    renderUfsSelectionCount();
    return;
  }
  if (count) count.textContent = '';
  body.innerHTML = view.root
    ? ufsTreeNodeRowHtml(view, view.root, 0)
    : '<p class="stage-hint">bundle 里没有可显示的节点。</p>';
  renderUfsSelectionCount();
}

async function renderUfsTree(target) {
  stage.classList.remove('list-mode');
  stage.innerHTML = `<h2 class="stage-title">UFS · 目录树</h2><p class="stage-hint">正在连接数据同步组…</p>`;
  const fs = await waitUfsFs();
  if (!fs) {
    stage.innerHTML = `<h2 class="stage-title">UFS · 目录树</h2><p class="stage-hint">这个 bundle 读不到：${esc(ufsBlockedReason || '数据同步组未就绪')}。在「更多 → 同步收藏」里连上数据组后刷新。</p>`;
    return;
  }
  const bundle = await readUfsBundle(fs, target.path);
  if (!bundle?.meta) throw new Error('UFS bundle 读取失败或格式不正确');
  const tree = buildUfsTree(bundle.meta, bundle.nodes);
  const connected = getConnectedFs();
  const tags = connected?.fp
    ? await readUfsTags(connected, bundle.meta.id).catch(() => new Map())
    : new Map();
  // 把节点还原成本机绝对路径所需的盘符映射；副本引用以本机路径为 key。
  // hostInfo 的卷身份由服务端异步探测，首帧可能缺盘符；缺关键卷时短暂重试。
  let letters = await ufsVolumeLetters().catch(() => new Map());
  const sourceVolume = String(bundle.meta?.source?.volumeId || '');
  if (sourceVolume && bundle.meta?.source?.kind === 'volume' && !letters.has(sourceVolume)) {
    for (let attempt = 0; attempt < 5 && !letters.has(sourceVolume); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      // 重试必须绕过缓存：缓存里的空映射会让重试白跑。
      letters = await ufsVolumeLetters({ force: true }).catch(() => letters);
    }
  }
  ufsTreeView = {
    target,
    meta: bundle.meta,
    nodes: bundle.nodes,
    root: tree.root,
    byId: tree.byId,
    rootId: tree.root.id,
    expanded: new Set([tree.root.id]),
    limits: new Map([[tree.root.id, 200]]),
    tags,
    letters,
    // 分层副本事实：与分层页同一份账。读不到就是 null（行上显示「副本 ?」）。
    copyIndex: null,
    // 这个 bundle 在副本账里的目标坐标（vol:<id> + 基准目录），行徽标靠它反查绑定。
    copyTarget: null,
    copyIssues: [],
    selected: new Set(),
    filter: ufsFilterQuery,
    localState: { kind: 'checking', localPath: null },
  };
  // 从别处（分层页的退役行）跳进来时会带一句过滤词：直接落到那份文件上，
  // 不用人到过滤框里再敲一遍路径。只是定位，不改任何数据。
  const incomingFilter = String(target?.q ?? '').trim();
  if (incomingFilter) {
    ufsFilterQuery = incomingFilter;
    ufsTreeView.filter = incomingFilter;
  }
  // 副本事实：与分层页读同一份账（copies/），按 fileKey 落到每个文件行上。
  // 读不到就保持 null，行上显示「副本 ?」——不能显示 0，那是在断言「一份都没有」。
  const copies = await readCopiesAll({ config: null }).catch(() => null);
  ufsTreeView.copyIndex = copies?.index || null;
  ufsTreeView.copyTarget = await bundleTargetBase(bundle.meta).catch(() => null);
  ufsTreeView.copyIssues = (copies?.errors || []).map((error) => `组 ${error.id || '当前'}：${error.message}`);
  // 这一页是「工具条 + 一个可滚动列表」：和外层列表一样进 list-mode，
  // 由 .stage-scroll 自己接管高度。只靠 .stage 的 overflow 在 WebView /
  // 内容很高的 bundle 里会拿不到受限高度，表现就是右侧没有滚动条。
  stage.classList.add('list-mode');
  stage.innerHTML = `<div class="stage-scroll" id="ufsTreeScroll">
    <div id="ufsTreeHead">${ufsTreeHeaderHtml(ufsTreeView)}</div>
    ${bundle.broken ? `<p class="stage-hint" style="color:#c0392b">${bundle.broken} 行节点读取失败，已跳过。</p>` : ''}
    ${ufsPublishControlsHtml()}
    <div class="ufs-filter-bar">
      <input id="ufsTreeFilter" class="ufs-filter-input" type="search" placeholder="过滤文件名或路径，例如 .APK" autocomplete="off" spellcheck="false" value="${esc(ufsFilterQuery)}">
      <span id="ufsFilterCount" class="ufs-filter-count"></span>
      <button type="button" data-action="ufs-filter-clear">清除</button>
    </div>
    <div class="ufs-batch-bar">
      <span class="ufs-filter-count">点结果行切换勾选；要查看文件点行尾「打开」</span>
      <button type="button" data-action="ufs-select-all">全选当前结果</button>
      <button type="button" data-action="ufs-selection-clear">清空选择</button>
      <span id="ufsSelectionCount" class="ufs-filter-count"></span>
      <input id="ufsBatchTagInput" class="ufs-batch-tag-input" type="text" maxlength="128" placeholder="标签名，多个用逗号分隔" autocomplete="off" spellcheck="false">
      <button type="button" data-action="ufs-batch-tag-add" title="给勾选的节点追加标签（public 可用于发布）">加标签</button>
      <button type="button" data-action="ufs-batch-tag-remove" title="从勾选的节点移除这些标签">移除标签</button>
    </div>
    <div id="ufsTreeBody"></div>
  </div>`;
  renderUfsTreeBody();
  renderPublishHistoryPanel();
  const filterInput = $('ufsTreeFilter');
  if (filterInput) {
    filterInput.addEventListener('input', () => {
      if (!ufsTreeView || ufsTreeView.target?.path !== target.path) return;
      ufsTreeView.filter = filterInput.value;
      ufsFilterQuery = filterInput.value;
      renderUfsTreeBody();
    });
    filterInput.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      filterInput.value = '';
      if (ufsTreeView) ufsTreeView.filter = '';
      ufsFilterQuery = '';
      renderUfsTreeBody();
    });
  }
  ufsLocalStatesForSources([bundle.meta.source]).then((states) => {
    if (!ufsTreeView || ufsTreeView.target?.path !== target.path) return;
    ufsTreeView.localState = states[0] || { kind: 'unknown', localPath: null };
    const head = $('ufsTreeHead');
    if (head) head.innerHTML = ufsTreeHeaderHtml(ufsTreeView);
  }).catch(() => {});
}

/** 副本记录状态的中文说法：账里的状态是事实，不要用「未知」糊过去。 */
const UFS_COPY_STATUS_TEXT = {
  active: '在盘上',
  skipped: '远端已有（未再上传）',
  conflict: '路径冲突',
  missing: '盘上找不到',
  deleted: '已删除',
  failed: '失败',
};

/**
 * 快照文件详情页：按「bundle 路径 + 节点 rel」的身份渲染，不依赖本机路径。
 * 主文件列表的文件详情是按本机绝对路径做的，UFS 节点没有那个路径，套不上。
 */
async function renderUfsNodeDetail(target) {
  stage.classList.remove('list-mode');
  const bundlePath = String(target.path || '');
  const rel = String(target.rel || '');
  const title = target.name || winBasename(rel) || 'UFS 快照文件';
  stage.innerHTML = `<h2 class="stage-title">${esc(title)}</h2><p class="stage-hint">正在读取快照…</p>`;
  const fs = await waitUfsFs();
  if (!fs) {
    stage.innerHTML = `<h2 class="stage-title">${esc(title)}</h2><p class="stage-hint">这个快照读不到：${esc(ufsBlockedReason || '数据同步组未就绪')}。在「更多 → 同步收藏」里连上数据组后刷新。</p>`;
    return;
  }
  const bundle = await readUfsBundle(fs, bundlePath).catch(() => null);
  if (!bundle?.meta) {
    stage.innerHTML = `<h2 class="stage-title">${esc(title)}</h2><p class="stage-hint">读不到这个 bundle：${esc(bundlePath || '(空路径)')}</p>`;
    return;
  }
  const node = (bundle.nodes || []).find((item) => item?.type === 'file' && String(item.rel) === rel);
  if (!node) {
    stage.innerHTML = `<h2 class="stage-title">${esc(title)}</h2><p class="stage-hint">这份快照里没有 ${esc(rel)} 这个文件了（bundle 可能被重写过）。</p>`;
    return;
  }
  const facts = await ufsNodeFacts({ meta: bundle.meta, node });
  const connected = getConnectedFs();
  const tagMap = connected?.fp
    ? await readUfsTags(connected, bundle.meta.id).catch(() => new Map())
    : new Map();
  const ownTags = tagMap.get(rel) || [];
  // 上级目录上的标签在发布时也算命中（与 publisher 的 isTagged 同口径），单独列出来。
  const inherited = [];
  const segments = rel.split('/').filter(Boolean);
  for (let i = 1; i < segments.length; i += 1) {
    const prefix = segments.slice(0, i).join('/');
    for (const tag of tagMap.get(prefix) || []) {
      if (!ownTags.includes(tag) && !inherited.includes(tag)) inherited.push(tag);
    }
  }
  const source = bundle.meta.source || {};
  const sourceVolume = String(source.volumeId || '');
  const sourceLetter = sourceVolume ? (facts.letters.get(sourceVolume) || '') : '';
  const sourceText = source.kind === 'volume'
    ? `卷 ${sourceVolume}${sourceLetter ? `（${sourceLetter}:）` : '（本机没有这个盘符）'}${source.rel ? ` · 基准目录 ${source.rel}` : ''}`
    : (source.kind === 'local' ? `本机目录 ${source.path || ''}${source.rel ? `\\${source.rel}` : ''}` : (source.kind || '未知来源'));
  const year = /^\/ufs\/(\d{4})/.exec(bundlePath)?.[1] || '';
  const hash = String(node.hash || '');
  const records = facts.records;
  // 徽标数「还在的副本」：deleted / failed 是历史事实，也算记录但不算份数。
  const liveCount = records.filter((record) => record.status === 'active' || record.status === 'skipped').length;
  const copyRows = records.map((record) => {
    const targetId = String(record.targetId || '');
    const volume = targetId.replace(/^vol:/i, '');
    const letter = facts.letters.get(volume) || '';
    const localPath = hostPathForFileKey(record.fileKey, facts.letters);
    const where = localPath
      ? `<code>${esc(localPath)}</code> ${FEATURES.explorer ? `<button type="button" data-action="ex-open" data-path="${esc(localPath)}">定位</button>` : ''}`
      : `<code>${esc(record.fileKey || '?')}</code>（本机还原不出路径）`;
    return `<div class="ufs-fd-copy-row">
      <div><strong>${esc(targetId || '?')}${letter ? `（${esc(letter)}:）` : ''}</strong> <code>${esc(record.remotePath || '')}</code></div>
      <div>${esc(UFS_COPY_STATUS_TEXT[record.status] || record.status || '?')}${isBoundCopy(record) ? ' · 绑定（远端本来就有）' : ''}${record.source === 'ufs' ? ' · 来自 UFS' : ''}</div>
      <div>${where}</div>
    </div>`;
  }).join('') || `<p class="builder-hint">副本账里这个文件没有记录。</p>`;
  const localHint = facts.snapshotPath
    ? `<code>${esc(facts.snapshotPath)}</code>`
    : (facts.copyPaths.length
      ? `来源盘不在本机，可用副本：<code>${esc(facts.copyPaths[0])}</code>${facts.copyPaths.length > 1 ? `（共 ${facts.copyPaths.length} 份）` : ''}`
      : '来源盘不在本机，副本账里也还原不出本机路径');
  stage.innerHTML = `<div class="file-detail">
    <h2 class="stage-title">${esc(node.name || rel)} <span class="copy-badge-static">副本 ${liveCount}</span></h2>
    <div class="fd-card">
      <div class="fd-meta">
        <div><span>快照</span><code>${esc(bundle.meta.name || bundlePath)}${year ? ` · ${esc(year)}` : ''}</code></div>
        <div><span>来源</span><code>${esc(sourceText)}</code></div>
        <div><span>快照内路径</span><code>${esc(rel || '/')}</code></div>
        <div><span>大小</span><strong>${formatSize(Number(node.size) || 0)}</strong></div>
        <div><span>修改时间</span><strong>${esc(ufsFormatTime(node.mtime))}</strong></div>
        <div><span>内容 hash</span>${hash ? `<code>${esc(hash)}</code> <button type="button" data-action="ufs-copy" data-text="${esc(hash)}">复制</button>` : (node.hashError ? '<span style="color:#c0392b">hash 失败</span>' : '—')}</div>
        <div><span>本机原文件</span>${localHint}</div>
        <div><span>标签</span>${ownTags.length ? ufsTagChipsHtml(ownTags) : '（无）'}${inherited.length ? ` <span title="来自上级目录，发布时同样命中">继承：${ufsTagChipsHtml(inherited)}</span>` : ''}</div>
      </div>
      <div class="fd-actions">
        <button type="button" class="primary" data-action="ufs-node-open-rel" data-path="${esc(bundlePath)}" data-rel="${esc(rel)}">打开文件</button>
        ${facts.snapshotPath ? `<button type="button" data-action="ex-open" data-path="${esc(facts.snapshotPath)}">打开位置</button>` : ''}
        <button type="button" data-action="ufs-bundle" data-path="${esc(bundlePath)}">返回目录树</button>
      </div>
    </div>
    <section class="fd-section">
      <h3>副本（${liveCount}${records.length > liveCount ? ` · 历史 ${records.length - liveCount}` : ""}）</h3>
      <p class="builder-hint">事实源是数据组 <code>/copies/</code>：只列这个快照文件自己的记录（它作为源，或别的本机文件把它认成副本）。</p>
      ${copyRows}
    </section>
  </div>`;
  const sidebarTitle = '快照文件详情';
  sidebar.innerHTML = `<div class="side-title">${sidebarTitle}</div>
    <div class="side-item" data-action="ufs-bundle" data-path="${esc(bundlePath)}">↰ 返回目录树</div>
    <div class="side-empty">${esc(node.name || rel)}<br>副本 ${liveCount} 个</div>`;
}

/**
 * 补算这份 bundle 里「待补算」的 hash（bundle 树页头部的按钮）。
 * 只算本机能对上源文件的那些；算完整份写回同一路径——一次写，不对数据组反复写。
 * 源文件不在本机（卷不在这台机 / 文件已删）只跳过，不标 hashError：换台机器还该能算。
 */
async function backfillUfsHashes() {
  const view = ufsTreeView;
  const bundlePath = String(view?.target?.path || '');
  if (!bundlePath) {
    status('这份快照没有可写回的路径', true);
    return;
  }
  const fs = await ufsWriteFs();
  if (!fs) {
    status(ufsBlockedText('补算 hash'), true);
    return;
  }
  let text = '';
  try {
    text = await readUfsBundleText(fs, bundlePath);
  } catch (err) {
    status(`读 bundle 失败：${err?.message || err}`, true);
    return;
  }
  const parsed = parseUfsBundleText(text);
  if (!parsed.meta) {
    status('bundle 首行读不出来，不写回（免得把整份快照写坏）', true);
    return;
  }
  const source = parsed.meta.source || null;
  const letters = view.letters instanceof Map ? view.letters : await ufsVolumeLetters().catch(() => new Map());
  status('正在补算 hash…');
  let out;
  try {
    out = await backfillBundleHashes({
      meta: parsed.meta,
      nodes: parsed.nodes,
      // 本机路径解析复用发布器那一份：按卷 ID 反查盘符，解析不出就是「本机没有这个卷」。
      resolve: (node) => ufsResolveSource(source, node.rel, letters),
      allow: (paths) => api('/api/fs/allow', { method: 'POST', body: JSON.stringify({ paths }) }),
      hashLocal: (path) => api('/api/ufs/hash', { method: 'POST', body: JSON.stringify({ path }) }),
      onProgress: ({ index, total, node }) => status(`补算 hash ${index}/${total}：${node?.name || node?.rel || ''}`),
    });
  } catch (err) {
    status(`补算 hash 失败：${err?.message || err}`, true);
    return;
  }
  const notes = [];
  if (out.skipped.length) notes.push(`跳过 ${out.skipped.length} 项（源文件不在本机或已删，保持待补算）`);
  if (out.failed.length) notes.push(`失败 ${out.failed.length} 项（行上标「hash 失败」）`);
  if (parsed.broken) notes.push(`${parsed.broken} 行坏行原样保留`);
  if (!out.written) {
    status(`没有补到 hash${notes.length ? `：${notes.join('；')}` : ''}`, true);
    return;
  }
  try {
    // 写回必须用「解析出来的那一份节点」：backfill 只改 hash 字段、不增删行。
    // 行数对不上就说明数据在中间被动了，宁可不写，也不能把快照写成只剩 meta 的空壳。
    const nextNodes = Array.isArray(out.nodes) ? out.nodes : parsed.nodes;
    if (!Array.isArray(nextNodes) || nextNodes.length !== parsed.nodes.length) {
      status('节点行数与解析结果对不上，不写回（免得把整份快照写坏）', true);
      return;
    }
    await writeUfsBundleText(fs, bundlePath, buildUfsBundleText({ ...parsed.meta, summary: out.summary }, nextNodes));
  } catch (err) {
    status(`hash 算好了但写回失败：${err?.message || err}`, true);
    return;
  }
  status(`已补算 hash：写回 ${out.written} 项${notes.length ? `；${notes.join('；')}` : ''}`, out.failed.length > 0);
  // 重新读一遍再画：树上是新 hash，头部「待补算」计数也会跟着掉。
  await renderUfsTree(view.target).catch(showError);
}

async function ufsOpenLocalDirectory() {
  const view = ufsTreeView;
  if (!view) return;
  if (view.localState?.kind !== 'ok' || !view.localState.localPath) {
    status('本地来源不可用，只能查看 UFS 快照树', true);
    return;
  }
  if (view.meta?.type === 'file') {
    await previewFile(view.localState.localPath, view.meta.name, winDirname(view.localState.localPath));
    return;
  }
  navigate({ kind: 'dir', path: view.localState.localPath });
}

/**
 * 单个文件快照：在应用里打开它所在的本机目录。
 * 服务端的「本次会话已打开」白名单只在内存里，服务重启后快照路径不再放行，
 * 所以先像「打开位置」一样显式放行目录，再导航，避免直接撞 403。
 */
async function ufsOpenLocalParentDirectory() {
  const view = ufsTreeView;
  const localPath = view?.localState?.kind === 'ok' ? view.localState.localPath : '';
  if (!localPath) {
    status('本地来源不可用，只能查看 UFS 快照信息', true);
    return;
  }
  const dir = winDirname(localPath);
  try {
    const auth = await api('/api/fs/allow', { method: 'POST', body: JSON.stringify({ paths: [dir] }) });
    const denied = (auth.results || []).find((item) => !item?.ok);
    if (denied) throw new Error(denied.reason || '目录不存在');
  } catch (err) {
    status(`打开所在目录失败：${err.message}`, true);
    return;
  }
  navigate({ kind: 'dir', path: dir });
}

async function ufsOpenFileNode(nodeIdValue) {
  const view = ufsTreeView;
  const node = view?.byId.get(nodeIdValue);
  if (!view || !node || node.type !== 'file') return;
  await openUfsFileNode({ meta: view.meta, node });
}

/** 详情页里的「打开文件」：只有 bundle 路径 + rel，现读快照再开。 */
async function ufsOpenRel(bundlePath, rel) {
  const fs = await waitUfsFs();
  if (!fs) {
    status(`读不到数据同步组：${ufsBlockedReason || '数据组未就绪'}`, true);
    return;
  }
  const bundle = await readUfsBundle(fs, bundlePath).catch(() => null);
  const node = (bundle?.nodes || []).find((item) => item?.type === 'file' && String(item.rel) === String(rel));
  if (!bundle?.meta || !node) {
    status('这个文件已经不在快照里了（bundle 可能被重写过）', true);
    return;
  }
  await openUfsFileNode({ meta: bundle.meta, node });
}

/**
 * 一个快照文件在这里能查到的全部事实：盘符映射、副本账、目标坐标、能还原出的本机路径。
 * 目录树和详情页共用，免得两处各算一套、结论不一致。
 */
async function ufsNodeFacts({ meta, node }) {
  // 现取而不是用页面缓存：盘刚插上 / 数据组刚连上时，缓存里的映射会缺。
  let letters = new Map();
  try {
    letters = (await ufsVolumeLetters({ force: true })) || letters;
  } catch {
    // 探测失败就按空映射走，下面会显示「还原不出路径」。
  }
  const copies = await readCopiesAll({ config: null }).catch(() => null);
  const index = copies?.index || null;
  const target = await bundleTargetBase(meta).catch(() => null);
  // 来源路径：volume 按卷 ID 换盘符，local 直接拼快照记录的目录。
  const snapshotPath = ufsResolveSource(meta?.source || {}, node.rel || '', letters);
  // 来源盘没插时不能就此认定「打不开」：副本是本地事实，账里绑到这条远端路径的
  // 记录各自有本机 fileKey，还原成路径就能直接开。
  const copyPaths = localCopyPaths({
    index,
    letters,
    targetId: target?.targetId,
    baseRel: target?.rel,
    rel: node.rel || '',
  });
  const records = ufsCopyRecordsForNode({ index, meta, node, target });
  return { letters, index, target, snapshotPath, copyPaths, records };
}

/**
 * 这个节点在副本账里的全部记录，两种身份都算：
 * ① 快照文件自己就是被复制的源（fileKey 一致）；
 * ② 别的本机文件把这份快照当副本（按目标坐标反查）。
 */
function ufsCopyRecordsForNode({ index, meta, node, target }) {
  if (!index) return [];
  const out = [];
  const seen = new Set();
  const push = (record) => {
    if (!record?.id || seen.has(record.id)) return;
    seen.add(record.id);
    out.push(record);
  };
  const ownKey = fileKeyForNode(meta, node.rel);
  for (const record of (ownKey && index.byFileKey?.get?.(ownKey)) || []) push(record);
  if (target?.targetId) {
    const remote = normalizeRel(remotePathUnder(target.rel, node.rel || ''));
    for (const record of index.byId?.values?.() || []) {
      if (String(record?.targetId || '') !== target.targetId) continue;
      if (normalizeRel(record.remotePath) !== remote) continue;
      push(record);
    }
  }
  return out;
}

/** 快照文件 → 本机文件：来源路径优先，其次账里能还原出来的本机副本。 */
async function openUfsFileNode({ meta, node }) {
  const facts = await ufsNodeFacts({ meta, node });
  const local = facts.snapshotPath || facts.copyPaths[0] || '';
  if (!local) {
    console.debug('[ufs-open] 打不开这个节点', {
      node: node.rel,
      source: meta?.source || null,
      snapshotPath: facts.snapshotPath || null,
      copyIndex: facts.index ? 'ok' : 'missing',
      targetId: facts.target?.targetId || null,
      baseRel: facts.target?.rel ?? null,
      remotePath: facts.target?.targetId ? remotePathUnder(facts.target.rel, node.rel || '') : null,
      letters: [...facts.letters.entries()],
      copyPaths: facts.copyPaths,
    });
    status(ufsOpenFailureHint({ source: meta?.source || {}, index: facts.index, target: facts.target }), true);
    return;
  }
  if (!facts.snapshotPath) {
    status(`来源盘不在本机，改用本机副本打开：${local}${facts.copyPaths.length > 1 ? `（账上有 ${facts.copyPaths.length} 份）` : ''}`);
  }
  await previewFile(local, node.name, winDirname(local));
}

/** 点文件行打不开时，把「缺哪一环」说清楚，别一律说「卷不在本机」。 */
function ufsOpenFailureHint({ source, index, target }) {
  if (!target?.targetId) return '这个快照对不上目标卷（bundle 没记录来源卷，或本机认不出它所在的卷）';
  if (!index) return '副本账没读到（数据同步组未就绪，或 copies/ 读取失败）';
  if (source.kind === 'volume') {
    return '快照来源盘不在本机，副本账里也没有能还原成本机路径的副本（副本那块盘的盘符没映射出来）';
  }
  return '这个快照没有记录来源路径，副本账里也没有可用的本机副本';
}

async function copyUfsText(text) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(String(text));
  } catch {
    const input = document.createElement('textarea');
    input.value = String(text);
    document.body.appendChild(input);
    input.select();
    document.execCommand('copy');
    input.remove();
  }
  status('已复制');
}

async function removeUfsBundleByPath(path) {
  const fs = getDataGroupFs();
  if (!fs || !path) return;
  const removed = await removeUfsBundle(fs, path);
  await flushUfs();
  // bundle 没了，索引里的登记也要失效，否则后面打标签会以为它还在 UFS 里。
  if (removed) ufsBundleIndex = null;
  status(removed ? '已从 /ufs/ 移出这个目录 bundle' : '没有找到对应的 bundle');
  if (current().kind === 'ufs-tree') {
    const year = /^\/ufs\/(\d{4})\//.exec(path)?.[1];
    navigate({ kind: 'ufs', path: year ? ufsYearPath(year) : UFS_ROOT });
    return;
  }
  if (current().kind === 'ufs') render(current()).catch(showError);
}

async function removeUfsById(id) {  const fs = getDataGroupFs();
  if (!fs || !id) return;
  const removed = await removeUfsEntry(fs, id);
  await flushUfs();
  status(removed ? `已从 /ufs/ 移出（删除 ${removed} 份分片）` : '没有找到对应分片');
  if (current().kind === 'ufs') render(current()).catch(showError);
}

async function renderDrives(seq) {
  hiddenDirItemsHere = []; // 磁盘视图没有当前目录可打开
  const [{ drives, networkDrives }, hdState, metaState] = await Promise.all([
    api('/api/drives'),
    loadHostDisksDoc(),
    // 主机磁盘管理页打的标签在 storage-meta 里：此电脑也读同一份，两页看到的是一套。
    loadStorageMeta().catch(() => ({ map: {} })),
  ]);
  const driveMeta = metaState?.map || {};
  // 本机卷身份不参与这个 await：/api/hostinfo 要跑 PowerShell + vol，慢的时候能把「此电脑」拖住几秒。
  // 先用缓存里的值渲染，取到之后再补到卡片/侧栏上（冷启动时预热点已经在后台拉过一次）。
  const hostInfo = localHostCache.value;
  const hostInfoPending = localHostInfoFor();
  const volumeTagOf = (id) => (id
    ? `<br><span class="drive-volume" title="卷根的 .dir-struct-id；没有标记文件时回退 Windows 卷序列号">卷 ID <code>${esc(id)}</code></span>`
    : '');
  const registered = Array.isArray(networkDrives) ? networkDrives : [];
  await refreshNetDriveTags(registered).catch(() => {});
  syncPublicTargets();
  // 主机磁盘管理页里的标签 / 笔记（storage-meta）：此电脑只显示标签，笔记放 title 里，不占版面。
  const driveMetaTagsHtml = (key, existing = []) => {
    const entry = driveMeta[key];
    const tags = (Array.isArray(entry?.tags) ? entry.tags : [])
      .filter((tag) => !(existing || []).includes(tag));
    if (!tags.length) return '';
    const title = entry?.note ? ` title="${esc(entry.note)}"` : '';
    const chips = tags.map((tag) => `<span class="drive-meta-tag${tag === PUBLIC_TARGET_TAG ? ' public' : ''}">${esc(tag)}</span>`).join('');
    return `<div class="drive-meta-tags"${title}>${chips}</div>`;
  };
  const mounts = HOST.drivesMode === 'mounts';
  // 卷标签在数据组里，先等它们读到再决定是否隐藏；否则首屏会闪一下再消失。
  const volumeIdOf = (drive) => drive?.volumeId
    || hostInfo?.volumes?.[String(drive?.letter || '').toUpperCase()]
    || null;
  const localVolumeIds = [...new Set(drives.map(volumeIdOf).filter(Boolean))];
  if (localVolumeIds.length) await loadVolumeTags(localVolumeIds).catch(() => {});
  const hiddenDrives = drives.filter((drive) => hasHideTagOnVolume(volumeIdOf(drive)));
  const shownDrives = showHiddenItems
    ? drives
    : drives.filter((drive) => !hasHideTagOnVolume(volumeIdOf(drive)));
  const cards = shownDrives.map((drive) => {
    // 容量未知时不给百分比：显示 0% 会误导读成空盘。
    const used = drive.total ? Math.round(((drive.total - drive.free) / drive.total) * 100) : null;
    const usedText = used == null ? null : `占用 ${used}%`;
    // 剩余空间不足 10% 标红（严格小于，剩余正好 10% 不算）。
    const lowSpace = Boolean(drive.total) && (drive.free / drive.total) < 0.1;
    // 本机卷身份：与「主机磁盘」归并里用的同一个 volumeId（.dir-struct-id / Windows 卷序列号）。
    const letter = String(drive.letter || '').toUpperCase();
    const localVolumeId = hostInfo?.volumes?.[letter] || null;
    const volumeTag = volumeTagOf(localVolumeId);
    if (mounts) {
      const label = drive.label || drive.path || '存储';
      const volumeID = volumeTagOf(drive.volumeId || localVolumeId);
      return `<div class="drive-card${lowSpace ? ' drive-low' : ''}" data-action="drive" data-path="${esc(drive.path)}" data-name="${esc(label)}">
        <div class="drive-head"><span class="drive-letter"><span class="icon icon-dir"></span></span><span class="drive-name">${esc(label)}</span></div>
        <div class="drive-bar"><div style="width:${used ?? 0}%"></div></div>
        <div class="drive-meta">${drive.total ? `${formatSize(drive.free)} 可用 / ${formatSize(drive.total)}` : '容量未知'}${usedText ? ` · <span class="drive-used">${usedText}</span>` : ''} · ${esc(drive.kind || '存储')}<br><code>${esc(drive.path || '')}</code>${volumeID}${driveMetaTagsHtml(`vol:${String(drive.volumeId || localVolumeId || '').trim()}`)}</div>
      </div>`;
    }
    const kindClass = drive.kind === '可移动' ? ' removable' : (drive.kind === '网络映射' ? ' network' : '');
    const label = drive.label || drive.kind;
    // 悬浮提示带上物理盘 SN：/api/hostinfo 已按盘符读到 SerialNumber，卡片版面保持原样不占一行。
    const localSerial = hostInfo?.disks?.[letter]?.serial || '';
    const titleBits = [`${drive.letter}:`];
    if (localVolumeId) titleBits.push(`卷 ID ${localVolumeId}`);
    if (localSerial) titleBits.push(`磁盘 SN ${localSerial}`);
    const cardTitle = titleBits.length > 1 ? ` title="${esc(titleBits.join(' · '))}"` : '';
    return `<div class="drive-card${lowSpace ? ' drive-low' : ''}" data-action="drive" data-path="${esc(drive.path)}" data-name="${esc(label)}" data-drive-letter="${esc(letter)}"${cardTitle}>
      <div class="drive-head"><span class="drive-letter${kindClass}">${drive.letter}:</span><span class="drive-name">${esc(label)}</span></div>
      <div class="drive-bar"><div style="width:${used ?? 0}%"></div></div>
      <div class="drive-meta">${drive.total ? `${formatSize(drive.free)} 可用 / ${formatSize(drive.total)}` : '容量未知'}${usedText ? ` · <span class="drive-used">${usedText}</span>` : ''} · ${esc(drive.kind)}${volumeTag}${driveMetaTagsHtml(`vol:${String(drive.volumeId || localVolumeId || '').trim()}`)}</div>
    </div>`;
  }).join('');

  // 网络存储只有登记信息、没有本地路径，因此渲染成不可进入的只读卡片。
  const networkCards = registered.map((item) => {
    const name = item.label || item.backend || item.dir;
    const fields = [
      ['总容量', item.total],
      ['剩余', item.free],
      ['上行/月', item.upQuota],
      ['下行/月', item.downQuota],
      ['剩余上行', item.upRemaining],
      ['剩余下行', item.downRemaining],
    ].filter(([, value]) => value);
    const meta = fields.length
      ? fields.map(([key, value]) => `${esc(key)} ${esc(value)}`).join('<br>')
      : '未填写容量信息';
    // 点卡片进「远端索引」（副本账上的远端目录树）；本地缓存目录仍从卡片上的小按钮进，
    // 那里才是这台机器上真的缓存下来的内容。
    const canOpenCache = Boolean(item.path);
    const canIndex = Boolean(item.dir);
    return `<div class="drive-card network-storage${canIndex ? '' : ' net-static'}"${canIndex ? ` data-action="net-index" data-dir="${esc(item.dir)}"` : ''} title="${canIndex ? '点击查看这个网盘的远端索引：副本账里记着它上面有哪些文件、摆在什么路径' : '登记的网络存储信息'}">
      <div class="drive-head"><span class="drive-letter net">网</span><span class="drive-name" title="${esc(name)}">${esc(name)}</span><button type="button" class="net-edit dc-mini" data-action="net-drive-edit" data-dir="${esc(item.dir)}" title="编辑这个网盘的信息">编辑</button><button type="button" class="dc-mini" data-action="net-drive-tag" data-dir="${esc(item.dir)}" title="切换 public_target 标签">${publicTargets.has(item.dir) ? '取消 public_target' : '设为 public_target'}</button></div>
      <div class="drive-meta net-meta"><span class="net-type">${esc(item.backend || '未知后端')}</span> #${esc(item.seq)}<br>${meta}${item.hasInfo === false ? '<br><span class="dc-warn">info.json 缺失或损坏</span>' : ''}</div>
      <div class="drive-actions">${canIndex ? `<button type="button" class="dc-mini" data-action="net-index" data-dir="${esc(item.dir)}" title="按副本账看这个网盘远端的目录结构">远端索引</button>` : ''}${canOpenCache ? `<button type="button" class="dc-mini" data-action="drive" data-path="${esc(item.path)}" data-name="${esc(name)}" title="这台机器上缓存下来的内容目录">本地缓存</button>` : ''}</div>
      ${item.dir ? netDriveTagsHtml(item.dir) : ''}${item.dir ? driveMetaTagsHtml(`net:${item.dir}`, netDriveTagsCache.get(item.dir) || []) : ''}
    </div>`;
  }).join('');

  // 虚拟挂载点：读数据组写回的 host-disks.json，不是本机真实磁盘。
  // 这里不再单独出卡片：主机磁盘只有「主机磁盘管理」一个入口，目录树从那一页点进去。
  // /ufs/ 虚拟网盘：只登记目录/文件指针，索引分片也在数据组里。
  const ufsCard = `<div class="drive-card network-storage" data-action="ufs" data-path="/ufs" title="虚拟网盘：按年份归档已加入的目录与文件">
    <div class="drive-head"><span class="drive-letter net">U</span><span class="drive-name">UFS · 虚拟网盘</span></div>
    <div class="drive-meta net-meta">/ufs/ · 目录按加入年 / 文件按 archive 的创建年</div>
  </div>`;

  // 分层落点：`<盘符>:\ufs` 的目录结构。和上面两张卡一样是「不是真磁盘」的入口。
  const layoutCard = `<div class="drive-card network-storage" data-action="layout" data-path="" title="每块磁盘上 \\ufs 的目录结构，只读；数据组没连上也能看">
    <div class="drive-head"><span class="drive-letter net">落</span><span class="drive-name">分层落点（盘上结构）</span></div>
    <div class="drive-meta net-meta">\\ufs\\&lt;层&gt;\\&lt;年&gt;\\vol_&lt;源卷&gt;\\…<br>块数 / 份数 / 体积 · 与副本账对差</div>
  </div>`;

  // 分层配置：层位 / 规则 / 标签 / 别名，读写数据组里的 tier-config.json。
  const tierConfigCard = `<div class="drive-card network-storage" data-action="tier-config" data-path="" title="层位设置、规则矩阵、矩阵标签、标签取值、标签别名；改完写回数据同步组">
    <div class="drive-head"><span class="drive-letter net">配</span><span class="drive-name">分层配置（规则与层位）</span></div>
    <div class="drive-meta net-meta">tier/config/tier-config.json<br>点选即保存 · 写回数据同步组</div>
  </div>`;

  const title = LABELS.drivesTitle || '此电脑 · 磁盘';
  const unit = LABELS.drivesUnit || '磁盘';
  const empty = LABELS.drivesEmpty || '没有检测到可用磁盘';
  const hint = LABELS.drivesHint || '';
  if (staleRender(seq)) return;
  stage.classList.remove('list-mode');
  const localHint = hostInfo?.host
    ? `本机 ${esc(hostInfo.host)} · 卷 ID 取卷根的 <code>.dir-struct-id</code>，没有标记文件时为 Windows 卷序列号`
    : '';
  const hiddenSwitch = `<div class="stage-tools"><div class="view-switch"><button type="button" data-action="hidden-show-all" class="sort-toggle${showHiddenItems ? ' active' : ''}" title="切换显示/隐藏所有被隐藏的磁盘、目录和文件（本次浏览有效）">${showHiddenItems ? '隐藏已隐藏项' : `显示隐藏项 (${hiddenDrives.length})`}</button></div></div>`;
  stage.innerHTML = `<h2 class="stage-title">${esc(title)}（${shownDrives.length + registered.length + 4}）</h2>
    ${hiddenSwitch}
    <div class="drive-grid">${ufsCard}${layoutCard}${tierConfigCard}${cards}${networkCards || (shownDrives.length ? '' : `<div class="empty">${esc(empty)}</div>`)}</div>
    ${hint ? `<p class="stage-hint">${esc(hint)}</p>` : ''}<p class="stage-hint" id="driveLocalHint"${localHint ? '' : ' hidden'}>${localHint}</p>`;
  const sidebarRoot = LABELS.sidebarRoot || LABELS.root || '此电脑';
  const localSidebar = shownDrives.map((drive) => {
    const label = mounts ? (drive.label || drive.path || '存储') : `${drive.letter}: ${drive.label || drive.kind}`;
    const letter = String(drive.letter || '').toUpperCase();
    const vid = hostInfo?.volumes?.[letter] || null;
    const title = vid ? ` title="${esc(`${drive.letter}: · 卷 ID ${vid}`)}"` : '';
    return `<div class="side-item" data-action="drive" data-path="${esc(drive.path)}"${letter ? ` data-drive-letter="${esc(letter)}"` : ''}${title}><span class="icon icon-dir"></span>${esc(label)}</div>`;
  }).join('');
  const networkSidebar = registered.length
    ? `<div class="side-title side-sub">网络存储</div>${registered.map((item) => {
      const name = item.label || item.backend || item.dir;
      const nameTip = `${name}（${item.backend || ''}）`;
      return item.dir
        ? `<div class="side-item net-side-item" data-action="net-index" data-dir="${esc(item.dir)}" title="${esc(`${nameTip} · 点开看远端索引`)}"><span class="icon icon-dir"></span>${esc(name)}</div>`
        : `<div class="side-item net-side-item" title="${esc(nameTip)}">网 ${esc(name)}</div>`;
    }).join('')}`
    : '';
  const hdSidebar = `<div class="side-title side-sub">数据组视图</div>
    <div class="side-item" data-action="ufs" data-path="/ufs"><span class="icon icon-dir"></span>UFS 虚拟网盘</div>
    <div class="side-item" data-action="layout" data-path=""><span class="icon icon-dir"></span>分层落点（盘上结构）</div>
    <div class="side-item" data-action="tier-config" data-path=""><span class="icon icon-dir"></span>分层配置（规则与层位）</div>
    <div class="side-item" data-action="host-disks" data-path=""><span class="icon icon-dir"></span>主机磁盘管理（盘 / 卷 / 别名）</div>
    <div class="side-item" data-action="hd-disks" data-path=""><span class="icon icon-dir"></span>磁盘（按盘看卷）</div>`;
  const taggedCount = tagEntries(getAnnotationStore()?.snapshot() || { tags: {}, paths: {} }).length;
  const tagSidebar = `<div class="side-title side-sub">标签</div><div class="side-item" data-action="tags-view"><span class="icon icon-dir"></span>标签视图${taggedCount ? ` <span class="anno-count">${taggedCount}</span>` : ''}</div>`;
  sidebar.innerHTML = `<div class="side-title">${esc(sidebarRoot)}</div>${localSidebar}${networkSidebar}${hdSidebar}${tagSidebar}`;
  // 卷身份晚到也不阻塞首屏：拿到之后直接补进对应卡片/侧栏，不重绘整页。
  void hostInfoPending.then((info) => {
    if (!info || current().kind !== 'drives') return;
    fillDriveVolumeIds(info);
  });
}

/** 把本机卷身份补进已渲染的磁盘卡片与侧栏（慢接口后到，避免整页重排）。 */
function fillDriveVolumeIds(hostInfo) {
  const hint = stage.querySelector('#driveLocalHint');
  if (hint && hostInfo?.host && hint.hidden) {
    hint.hidden = false;
    hint.innerHTML = `本机 ${esc(hostInfo.host)} · 卷 ID 取卷根的 <code>.dir-struct-id</code>，没有标记文件时为 Windows 卷序列号`;
  }
  const volumeIds = new Set();
  for (const card of stage.querySelectorAll('.drive-card[data-drive-letter]')) {
    const letter = card.dataset.driveLetter;
    const id = hostInfo?.volumes?.[letter];
    const serial = hostInfo?.disks?.[letter]?.serial || '';
    if (!id && !serial) continue;
    const meta = card.querySelector('.drive-meta');
    if (meta && id && !meta.querySelector('.drive-volume')) {
      meta.insertAdjacentHTML('beforeend', `<br><span class="drive-volume" title="卷根的 .dir-struct-id；没有标记文件时回退 Windows 卷序列号">卷 ID <code>${esc(id)}</code></span>`);
    }
    // 卷标签挂在卡片底部；卷身份晚到，所以只在这里补，首屏不渲染空壳。
    if (id) {
      volumeIds.add(id);
      if (!card.querySelector('.drive-tags')) {
        card.insertAdjacentHTML('beforeend', volumeTagsHtml(id));
      }
    }
    const bits = [`${letter}:`];
    if (id) bits.push(`卷 ID ${id}`);
    if (serial) bits.push(`磁盘 SN ${serial}`);
    card.title = bits.join(' · ');
  }
  for (const item of sidebar.querySelectorAll('.side-item[data-drive-letter]')) {
    const letter = item.dataset.driveLetter;
    const id = hostInfo?.volumes?.[letter];
    const serial = hostInfo?.disks?.[letter]?.serial || '';
    if (!id && !serial) continue;
    const bits = [`${letter}:`];
    if (id) bits.push(`卷 ID ${id}`);
    if (serial) bits.push(`磁盘 SN ${serial}`);
    item.title = bits.join(' · ');
  }
  if (volumeIds.size) void loadVolumeTags([...volumeIds]);
}

// 卷标签：缓存在内存里，卡片渲染是同步的，数据到了再替换那一段 DOM。
const volumeTagsCache = new Map();

function volumeTagsHtml(volumeId) {
  const tags = volumeTagsCache.get(volumeId) || [];
  const chips = tags.map((tag) => `<span class="tz-manual">${esc(tag)}<button type="button" class="tz-x" data-action="vol-tag-remove" data-volume-id="${esc(volumeId)}" data-tag="${esc(tag)}" title="移除这个标签">×</button></span>`).join('');
  return `<div class="drive-tags" data-volume-id="${esc(volumeId)}">${chips}<button type="button" class="tz-add" data-action="vol-tag-add" data-volume-id="${esc(volumeId)}" title="给这个卷加标签（跟着卷走，换机器换盘符都还在）">+标签</button></div>`;
}

function refreshDriveTagRow(volumeId) {
  document.querySelectorAll('.drive-tags[data-volume-id]').forEach((node) => {
    if (node.dataset.volumeId !== volumeId) return;
    node.outerHTML = volumeTagsHtml(volumeId);
  });
}

async function loadVolumeTags(volumeIds) {
  const connected = getConnectedFs();
  if (!connected?.fp) return;
  const missing = volumeIds.filter((id) => !volumeTagsCache.has(id));
  if (!missing.length) return;
  await Promise.all(missing.map(async (id) => {
    try {
      volumeTagsCache.set(id, await readVolumeTags(connected, id));
    } catch {
      volumeTagsCache.set(id, []);
    }
  }));
  missing.forEach(refreshDriveTagRow);
}

function commitVolumeTag(volumeId, value) {
  const tags = String(value || '').split(/[,，、]+/).map((tag) => tag.trim()).filter(Boolean).slice(0, 8);
  const connected = getConnectedFs();
  if (!connected?.fp) {
    showError(new Error('数据同步组尚未就绪，无法写入卷标签'));
    return;
  }
  if (!volumeId || !tags.length) return;
  const next = [...(volumeTagsCache.get(volumeId) || [])];
  for (const tag of tags) if (!next.includes(tag)) next.push(tag);
  const capped = next.slice(0, 8);
  volumeTagsCache.set(volumeId, capped);
  refreshDriveTagRow(volumeId);
  if (tags.some(isHideTag)) void render(current()).catch(showError);
  setVolumeTags(connected, volumeId, capped, { host: String(window.ZB_HOST?.host || 'pc') })
    .then(() => status(`已给卷加标签：${tags.join('、')}`))
    .catch((err) => {
      volumeTagsCache.delete(volumeId);
      refreshDriveTagRow(volumeId);
      if (tags.some(isHideTag)) void render(current()).catch(showError);
      showError(err);
    });
}

function removeVolumeTag(volumeId, tag) {
  const connected = getConnectedFs();
  if (!connected?.fp) {
    showError(new Error('数据同步组尚未就绪，无法写入卷标签'));
    return;
  }
  if (!volumeId || !tag) return;
  const next = (volumeTagsCache.get(volumeId) || []).filter((item) => item !== tag);
  volumeTagsCache.set(volumeId, next);
  refreshDriveTagRow(volumeId);
  if (isHideTag(tag)) void render(current()).catch(showError);
  setVolumeTags(connected, volumeId, next, { host: String(window.ZB_HOST?.host || 'pc') })
    .then(() => status(`已移除标签：${tag}`))
    .catch((err) => {
      volumeTagsCache.delete(volumeId);
      refreshDriveTagRow(volumeId);
      if (isHideTag(tag)) void render(current()).catch(showError);
      showError(err);
    });
}

function openVolumeTagInput(button) {
  const host = button.closest('.drive-tags');
  if (!host || host.querySelector('.row-tag-input')) return;
  button.classList.add('hidden');
  const input = document.createElement('input');
  input.className = 'row-tag-input';
  input.maxLength = 32;
  input.placeholder = '标签名，回车确认';
  input.autocomplete = 'off';
  host.appendChild(input);
  input.focus();
  const finish = (commit) => {
    if (!input.isConnected) return;
    const value = input.value;
    input.remove();
    button.classList.remove('hidden');
    if (commit) commitVolumeTag(host.dataset.volumeId, value);
  };
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      finish(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
}

// 网盘标签：与卷标签同一套分片，public_target 只是其中一个普通标签。
function netDriveTagsHtml(dir) {
  const tags = netDriveTagsCache.get(dir) || [];
  const chips = tags.map((tag) => {
    const cls = tag === PUBLIC_TARGET_TAG ? 'tz-manual tz-public' : 'tz-manual';
    return `<span class="${cls}">${esc(tag)}<button type="button" class="tz-x" data-action="net-tag-remove" data-dir="${esc(dir)}" data-tag="${esc(tag)}" title="移除这个标签">×</button></span>`;
  }).join('');
  return `<div class="drive-tags" data-net-dir="${esc(dir)}">${chips}<button type="button" class="tz-add" data-action="net-tag-add" data-dir="${esc(dir)}" title="给这个网盘加标签">+标签</button></div>`;
}

function syncNetTagButton(dir) {
  const btn = document.querySelector(`[data-action="net-drive-tag"][data-dir="${CSS.escape(dir)}"]`);
  if (btn) btn.textContent = publicTargets.has(dir) ? '取消 public_target' : '设为 public_target';
}

function refreshNetTagRow(dir) {
  document.querySelectorAll('.drive-tags[data-net-dir]').forEach((node) => {
    if (node.dataset.netDir !== dir) return;
    node.outerHTML = netDriveTagsHtml(dir);
  });
  syncPublicTargets();
  syncNetTagButton(dir);
}

async function commitNetTags(dir, nextTags) {
  const connected = getConnectedFs();
  if (!connected?.fp) {
    showError(new Error('数据同步组尚未就绪，无法写入网盘标签'));
    return;
  }
  netDriveTagsCache.set(dir, nextTags);
  refreshNetTagRow(dir);
  try {
    await setNetDriveTags(connected, dir, nextTags, { host: String(window.ZB_HOST?.host || 'pc') });
  } catch (err) {
    showError(err);
    // 写失败：从远端恢复真实标签，别把乐观值留在界面上。
    try {
      netDriveTagsCache.set(dir, [...(await readNetDriveTags(connected, dir))]);
    } catch {
      netDriveTagsCache.delete(dir);
    }
    refreshNetTagRow(dir);
    return;
  }
  // 写完整组再读一次，避免本地缓存与远端分叉；读失败就保留乐观值。
  try {
    netDriveTagsCache.set(dir, [...(await readNetDriveTags(connected, dir))]);
    refreshNetTagRow(dir);
  } catch { /* 保留乐观值 */ }
}

function removeNetTag(dir, tag) {
  if (!dir || !tag) return;
  const next = (netDriveTagsCache.get(dir) || []).filter((item) => item !== tag);
  void commitNetTags(dir, next).then(() => status(`已移除标签：${tag}`));
}

function openNetTagInput(button) {
  const host = button.closest('.drive-tags');
  if (!host || host.querySelector('.row-tag-input')) return;
  button.classList.add('hidden');
  const input = document.createElement('input');
  input.className = 'row-tag-input';
  input.maxLength = 32;
  input.placeholder = '标签名，回车确认';
  input.autocomplete = 'off';
  host.appendChild(input);
  input.focus();
  const finish = (commit) => {
    if (!input.isConnected) return;
    const value = input.value;
    input.remove();
    button.classList.remove('hidden');
    if (!commit) return;
    const tags = String(value || '').split(/[,，、]+/).map((tag) => tag.trim()).filter(Boolean).slice(0, 8);
    if (!tags.length) return;
    const next = [...(netDriveTagsCache.get(host.dataset.netDir) || [])];
    for (const tag of tags) if (!next.includes(tag)) next.push(tag);
    void commitNetTags(host.dataset.netDir, next.slice(0, 8))
      .then(() => status(`已给网盘加标签：${tags.join('、')}`));
  };
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      finish(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
}

async function renderHostDisks(target) {
  // 连接建立、本机身份晚到、面板写回都会触发重渲染；先发起的渲染可能后返回，
  // 直接写会把较新的结果盖掉（表现为一直停在「同步组未连接」）。用序号丢弃过期结果。
  const seq = (hdRenderSeq += 1);
  const live = await loadHostDisksDoc();
  let doc = live.doc;
  let error = live.error;
  let from = live.from;
  // 数据组读不到（多半是刷新后连接还在建立）时，先用本机快照把内容画出来：
  // 用户看到的是已知的归并结果，而不是「未连接」这张空页面；连接就绪后自动换成实时数据。
  let snapshotAt = 0;
  if (!doc) {
    const snap = hostDisksCachedDoc();
    if (snap?.doc) {
      doc = snap.doc;
      from = 'cache';
      snapshotAt = snap.at;
    }
  }
  // openlist 扫出来的卷（openlist-xxxx-0/1/2/3）没有磁盘信息时，用 ID 中间那段当物理盘 SN，
  // 能对上磁盘的直接挂到该盘下。只在渲染时算，不写文档：任何端都算出同样结果。
  if (doc) doc = applyDerivedSerials(doc);
  if (live.doc) {
    hdConnectRetry = { path: '', count: 0 };
    cacheHostDisksDoc(live.doc);
    // 连接就绪后把「连接未就绪时填的手工 SN」补写进数据组（有冷却，避免反复重写）。
    if (readPendingSerials().length && Date.now() - hdPendingFlushAt > 8000) {
      hdPendingFlushAt = Date.now();
      void flushPendingSerials(live.doc).then((ok) => {
        if (!ok) return;
        const now = current();
        if (now?.kind === 'hd') render(now);
      }).catch(() => {});
    }
  }
  const hideNoDisk = readHideNoDisk();
  // 本机卷身份同样不阻塞：先用缓存值判定「能不能直接落本地」，取到后再补一次渲染。
  const localHost = localHostCache.value;
  if (!localHost) {
    void localHostInfoFor().then((info) => {
      const now = current();
      if (info && now?.kind === 'hd' && (now.path || '') === (target.path || '')) renderHostDisks(target);
    });
  }
  let view = doc ? await describeTreePath(doc, target.path || '') : null;
  if (!view) view = describeVirtual(doc, target.path || '', { hideNoDiskHosts: hideNoDisk, local: localHost, volumeAliases: volumeAliasesFor(doc) });
  hdLastDoc = doc;
  if (seq !== hdRenderSeq) return;
  // 这一页已经收进「主机磁盘管理」下面，名字统一成「按树看」：旧的「主机磁盘（数据组）」
  // 会让人以为还有第二个入口。
  if (view.title === '主机磁盘（数据组）') view.title = '按树看';
  const crumbs = Array.isArray(view.crumbs) ? view.crumbs : [];
  if (crumbs[0]?.label === '主机磁盘（数据组）') crumbs[0] = { ...crumbs[0], label: '按树看' };
  hdCrumbParts = view.crumbs;
  const openAttrs = (path, extra = '') => (path !== undefined && path !== null
    ? ` data-action="hd" data-path="${esc(path)}"${extra} style="cursor:pointer"` : '');
  const rowsHtml = (section) => {
    if (!section.rows.length) return `<tr><td colspan="2" class="dc-empty">${esc(section.placeholder || '无')}</td></tr>`;
    return section.rows.map((item) => {
      const label = esc(item.label);
      const meta = esc(item.meta || '');
      if (item.aliasEdit) {
        // volumeId / 逻辑分区：别名就在这一行直接加/改，不另开页面。
        const vid = item.aliasEdit;
        const kind = item.aliasKind || 'volume';
        const hint = kind === 'partition'
          ? '给这个逻辑分区加一个便于识别的名字（存数据组文档，跨端可见）'
          : '给这个卷加一个便于识别的名字（存数据组文档，跨端可见）';
        return `<tr class="hd-alias-row" data-alias-id="${esc(vid)}" data-alias-kind="${esc(kind)}"><td>${label}</td>
          <td><span class="hd-alias-value">${meta}</span>
          <button type="button" class="hd-part-detail" data-action="hd-alias-edit" data-path="${esc(vid)}" data-kind="${esc(kind)}"
            title="${hint}">${item.aliasSet ? '修改别名' : '＋增加别名'}</button></td>
        </tr>`;
      }
      if (item.serialEdit) {
        // 所属磁盘为空时的兜底：手工填物理盘 SN，保存后卷挂到该盘下。
        const vid = item.serialEdit;
        return `<tr class="hd-serial-row" data-serial-id="${esc(vid)}"><td>${label}</td>
          <td><span class="hd-alias-value">${meta}</span>
          <button type="button" class="hd-part-detail" data-action="hd-serial-edit" data-path="${esc(vid)}"
            title="手工指定物理磁盘 SN；保存后会写回数据组文档，并记住这条映射">${item.serialSet ? '修改 SN' : '＋填写 SN'}</button></td>
        </tr>`;
      }
      if (item.kind === 'partition') {
        const localPath = item.localPath || '';
        const singlePath = item.singlePath || '';
        const detailPath = item.detailPath || item.path || '';
        const letter = String(item.label || '').slice(0, 1).toUpperCase();
        const volumeIds = Array.isArray(item.volumeIds) ? item.volumeIds : [];
        // 主点击：本机 → 本地目录；非本机单卷 → 直接进卷树；其余 → 分区详情。
        return `<tr class="hd-partition" data-action="hd-part" data-path="${esc(detailPath)}"
          data-local-path="${esc(localPath)}" data-single-path="${esc(singlePath)}"
          data-host-local="${item.hostLocal ? '1' : ''}" data-letter="${esc(letter)}" style="cursor:pointer"
          data-hd-volumes="${esc(volumeIds.join('|'))}" data-hd-drive="${esc(letter ? `${letter}:` : '')}"
          title="${esc(item.hostLocal ? '本机分区：点击直接打开本地盘符' : '非本机分区：点击进入关联卷的只读目录树')}">
          <td>${label}</td>
          <td>${meta}${detailPath ? ` <button type="button" class="hd-part-detail" data-action="hd-part-detail" data-path="${esc(detailPath)}" title="分区详情：信息与全部关联卷">详情</button>` : ''}</td>
        </tr>`;
      }
      if (item.kind === 'tree-file') return `<tr class="hd-file"><td>${label}</td><td>${meta}</td></tr>`;
      if (item.kind === 'volume' && item.volumeId) {
        // 分区详情里的关联卷：本机卷主点击进本地，同时保留「只读结构」入口，数据组里的结构/文件列表不会被藏起来。
        const localPath = item.localPath || '';
        const tree = item.path || '';
        return `<tr class="hd-volume-row" data-action="hd-open" data-path="${esc(tree)}" data-local-path="${esc(localPath)}"
          data-hd-volume="${esc(item.volumeId)}" data-hd-drive="${esc(item.volumeDrive || '')}" style="cursor:pointer"
          title="${esc(localPath ? `本机卷：点击打开 ${localPath}；数据组里的结构/文件列表点右侧「只读结构」` : '清单卷：点击只读浏览目录结构')}">
          <td>${label}</td>
          <td>${meta}${tree ? ` <button type="button" class="hd-part-detail" data-action="hd-tree" data-path="${esc(tree)}" title="只读浏览数据组里的目录结构与文件列表">只读结构</button>` : ''}</td>
        </tr>`;
      }
      if (item.localPath !== undefined && item.localPath !== null && item.localPath !== '') {
        // 卷行带本机路径时同样直达本地目录（本机卷 ID 命中才给这个字段）。
        return `<tr data-action="hd-open" data-path="${esc(item.path || '')}" data-local-path="${esc(item.localPath)}" style="cursor:pointer"><td>${label}</td><td>${meta}</td></tr>`;
      }
      return `<tr${openAttrs(item.path)}><td>${label}</td><td>${meta}</td></tr>`;
    }).join('');
  };
  const sections = view.sections.map((section) => {
    const rows = rowsHtml(section);
    return `<details class="hd-host hd-fold" open><summary class="hd-host-title">${esc(section.title)}</summary><table class="file-table"><tbody>${rows}</tbody></table></details>`;
  }).join('');
  stage.classList.add('list-mode');
  // 「隐藏无磁盘的主机」只作用于根视图的主机列表，下钻后的磁盘/卷层级不受影响。
  const hiddenCount = view.hostStats?.hidden || 0;
  const filter = doc && view.view === 'root'
    ? `<label class="hd-filter" title="只影响这里列出的主机，不改变数据组里已写回的归并结果">
        <input id="hdVirtualHideNoDisk" type="checkbox"${hideNoDisk ? ' checked' : ''}>
        <span>隐藏无磁盘的主机</span>
        <span id="hdVirtualHideNoDiskHint" class="hd-filter-hint">${hideNoDisk ? `（已隐藏 ${hiddenCount} 台）` : ''}</span>
      </label>`
    : '';
  const notes = Array.isArray(view.notes) && view.notes.length
    ? `<ul class="stage-hint hd-notes">${view.notes.map((note) => `<li>${esc(note)}</li>`).join('')}</ul>`
    : '';
  // 读到的是旧路径/镜像时明确标出来，不假装一切正常。
  const mirrorNote = doc && from === 'mirror'
    ? `<p class="stage-hint">主文件缺失，当前内容来自镜像 /host-disks/host-disks.mirror.json；点顶部「主机磁盘 → 写回」可把主文件重建。</p>`
    : doc && from === 'canonical'
      ? `<p class="stage-hint">当前读的是旧文件 /host-disks/host-disks.json；点顶部「主机磁盘 → 写回」会升级写到 /host-disks/host-disks.v2.json。</p>`
      : '';
  // 快照模式：内容是本机上次读到的归并结果，连接就绪后会自动换成实时数据。
  const cacheNote = doc && from === 'cache'
    ? `<p class="stage-hint">当前显示本机快照${snapshotAt ? `（${esc(new Date(snapshotAt).toLocaleString())}）` : ''}：同步组连接/读取就绪后会自动换成数据组里的最新内容，卷的「结构 / 文件列表」提示也会在那时补齐。
      <button type="button" class="hd-part-detail" data-action="hd-reload">立即重新读取</button></p>`
    : '';
  const footer = view.view === 'tree'
    ? '只读浏览：目录结构来自数据组 struct/，文件大小/时间来自 file-list/；不会访问本机磁盘。'
    : '此视图只读，数据来自数据组里的 host-disks 文档（host-disks.v2.json → 旧路径 → 镜像）；刷新本地缓存不会重新拉取 RS 遥测。';
  let html;
  // 实时文档没读到时定时重试。连接是异步建立的，重试让连接就绪后自动换成真实内容；
  // 有本机快照占位时页面不空，可以等得更久（60 次 ≈ 2 分钟），没快照就只重试 8 次。
  if (!live.doc) {
    const key = target.path || '';
    if (hdConnectRetry.path === key) hdConnectRetry.count += 1;
    else hdConnectRetry = { path: key, count: 1 };
    const maxTry = snapshotAt ? 60 : 8;
    if (hdConnectRetry.count <= maxTry) {
      setTimeout(() => {
        const now = current();
        if (now?.kind === 'hd' && (now.path || '') === key) renderHostDisks(target);
      }, 2000);
    }
  }
  if (!doc) {
    // 文件被别的端按残留墓碑删掉时给出无损恢复入口：本机缓存的文档就是刚归并出的完整结果。
    const cached = hostDisksCacheInfo();
    let autoHtml = '';
    // 缓存可用时自动恢复一次（30 秒冷却，避免和别的端互相删写形成死循环）；失败再让用户手动点。
    if (cached && !/未连接/.test(error || '') && Date.now() - hdAutoRestoreAt > 30000) {
      hdAutoRestoreAt = Date.now();
      autoHtml = `<div class="stage-hint">数据组里的文件不见了，正在用本机缓存自动恢复…</div>`;
      void restoreHostDisksFromCache().then(() => {
        const now = current();
        if (now?.kind === 'hd' && (now.path || '') === (target.path || '')) return render(current());
      }).catch(() => {});
    }
    const cacheHtml = cached
      ? `<div class="stage-hint">本机缓存：${cached.volumes} 卷 / ${cached.hosts} 主机 · ${cached.at ? esc(new Date(cached.at).toLocaleString()) : '时间未知'}，可直接写回数据组。</div>
        <button type="button" class="primary" data-action="hd-restore">用本机缓存恢复写回</button>`
      : '';
    html = `<h2 class="stage-title">${esc(view.title)}</h2>
      <div class="empty">${esc(error || '数据组中没有主机磁盘文件')}
        <div class="stage-hint">请先点顶部「主机磁盘」读取遥测，再点「写回同步组数据组」，然后回到本页。</div>
        ${autoHtml}
        <button type="button" class="primary" data-action="hd-reload">重新读取</button>
        ${cacheHtml}
      </div>`;
  } else {
    html = `<h2 class="stage-title">${esc(view.title)}</h2>
      ${cacheNote}
      ${filter}
      ${mirrorNote}
      ${view.empty ? `<div class="empty">${esc(view.empty)}</div>` : ''}
      ${notes}
      ${sections}
      <p class="stage-hint">${esc(footer)}</p>`;
  }
  stage.innerHTML = `<div class="hd-virtual-scroll">${html}</div>`;
  // 快照模式下数据组还没读到，探测结构/文件列表只会白跑一轮，等实时数据回来再补。
  if (from !== 'cache') void fillVolumeSourceHints();
  const side = view.crumbs.map((part, index) => {
    const active = index === view.crumbs.length - 1;
    return `<div class="side-item${active ? ' active' : ''}" data-action="hd" data-path="${esc(part.path)}">${active ? '· ' : '<span class="icon icon-dir"></span>'}${esc(part.label)}</div>`;
  }).join('');
  sidebar.innerHTML = `<div class="side-title">按树看</div>${side}`;
}

/** 把卷 / 逻辑分区详情的那一行切成行内别名编辑器（Enter 保存 / Esc 取消）。 */
function openVolumeAliasEditor(button) {
  const rowEl = button.closest('tr.hd-alias-row');
  if (!rowEl) return;
  const key = rowEl.dataset.aliasId || '';
  const kind = button.dataset.kind || rowEl.dataset.aliasKind || 'volume';
  const cell = rowEl.querySelector('td:nth-child(2)');
  if (!cell || !key) return;
  if (cell.querySelector('#hdAliasInput')) { cell.querySelector('#hdAliasInput').focus(); return; }
  const aliases = kind === 'partition' ? partitionAliasesFor(hdLastDoc) : volumeAliasesFor(hdLastDoc);
  const alias = aliases[key] || '';
  cell.innerHTML = `<span class="hd-alias-edit">
      <input id="hdAliasInput" class="hd-alias-input" value="${esc(alias)}" placeholder="例如 系统盘、备份盘" maxlength="40">
      <button type="button" class="hd-part-detail" data-action="hd-alias-save" data-path="${esc(key)}" data-kind="${esc(kind)}">保存</button>
      <button type="button" class="hd-part-detail" data-action="hd-alias-cancel">取消</button>
      <span class="stage-hint">留空＝清除别名</span>
    </span>`;
  const input = cell.querySelector('#hdAliasInput');
  if (!input) return;
  input.focus();
  input.select();
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      cell.querySelector('[data-action="hd-alias-save"]')?.click();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      render(current());
    }
  });
}

/**
 * 保存别名（卷 / 逻辑分区）：先落本机（立刻可见、连接未就绪也不丢），再写进数据组文档（跨端共享）。
 * 写回失败不算白改：别名仍在本机，页面照旧显示，状态栏说明没写进数据组。
 */
async function saveVolumeAlias(key, value, kind = 'volume') {
  const alias = String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
  const isPart = kind === 'partition';
  const label = isPart ? (() => {
    try { return decodeURIComponent(String(key).split('/').filter(Boolean).pop() || key); } catch { return key; }
  })() : key;
  if (isPart) setLocalPartitionAlias(key, alias);
  else setLocalVolumeAlias(key, alias);
  status(alias ? `${label} 的别名：${alias}` : `已清除 ${label} 的别名`);
  await render(current());
  const live = await loadHostDisksDoc({ force: true });
  const doc = live.doc;
  if (!doc) {
    status(`别名已存在本机；同步组未连接或文档缺失，暂未写入数据组`, true);
    return;
  }
  // 卷与分区的别名各管一张表：先按本次操作落定（清除时要从文档里真的删掉，
  // 否则「本机 ∪ 文档」的合并会把清掉的别名又带回来），再把本机别名并进去。
  const patched = { ...doc };
  if (isPart) {
    const parts = { ...(doc.partitionAliases || {}) };
    if (alias) parts[key] = alias; else delete parts[key];
    patched.partitionAliases = parts;
  } else {
    const vols = { ...(doc.volumeAliases || {}) };
    if (alias) vols[key] = alias; else delete vols[key];
    patched.volumeAliases = vols;
  }
  const finalDoc = attachVolumeAliases(patched);
  try {
    await writeHostDisksDoc(finalDoc);
    status(`已写回数据组 · ${label} ${alias ? `别名「${alias}」` : '别名已清除'}`);
  } catch (err) {
    status(`别名已存在本机，写回数据组失败：${err?.message || err}`, true);
  }
  invalidateHostDisksDoc();
  await render(current());
}

/** 所属磁盘为空时，行内填写/修改该卷的物理磁盘 SN。 */
function openManualSerialEditor(button) {
  const rowEl = button.closest('tr.hd-serial-row');
  if (!rowEl) return;
  const volumeId = rowEl.dataset.serialId || '';
  const cell = rowEl.querySelector('td:nth-child(2)');
  if (!cell || !volumeId) return;
  if (cell.querySelector('#hdSerialInput')) { cell.querySelector('#hdSerialInput').focus(); return; }
  const currentValue = hdVolumeManualSerial(volumeId);
  const hasValue = Boolean(currentValue);
  cell.innerHTML = `<span class="hd-alias-edit">
      <input id="hdSerialInput" class="hd-alias-input" value="${esc(currentValue)}" placeholder="物理磁盘 SN，如 001B_448B_48B6_F5C2." maxlength="80">
      <button type="button" class="hd-part-detail" data-action="hd-serial-save" data-path="${esc(volumeId)}">保存</button>
      ${hasValue ? `<button type="button" class="hd-part-detail" data-action="hd-serial-clear" data-path="${esc(volumeId)}">清除</button>` : ''}
      <button type="button" class="hd-part-detail" data-action="hd-serial-cancel">取消</button>
      <span class="stage-hint">保存后把这个卷挂到该 SN 的磁盘下，并记住这条映射</span>
    </span>`;
  const input = cell.querySelector('#hdSerialInput');
  if (!input) return;
  input.focus();
  input.select();
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      cell.querySelector('[data-action="hd-serial-save"]')?.click();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      render(current());
    }
  });
}

/** 取当前文档里该卷已记录的手工磁盘 SN（没有则退回按 ID 推断的 SN，没有则空串）。 */
function hdVolumeManualSerial(volumeId) {
  const key = String(volumeId || '').toLowerCase();
  const volume = (hdLastDoc?.volumes || []).find((v) => String(v?.volumeId || '').toLowerCase() === key);
  return String(volume?.manualSerial || volume?.derivedSerial || '');
}

/**
 * 保存手工磁盘 SN：注册表里先记一条「卷 → SN」映射（下次归并也认），
 * 再把这条关联直接打进当前文档并写回，页面立刻能看到所属磁盘。
 * 若此刻同步组还没连上（刷新后很常见），把补丁挂起，连接就绪后自动补写——不让用户重填。
 */
async function saveManualDiskSerial(volumeId, value) {
  const serial = String(value ?? '').trim();
  try {
    await rememberManualSerial(volumeId, serial);
  } catch (err) {
    status(`SN 未保存：${err?.message || err}`, true);
    return;
  }
  const live = await loadHostDisksDoc({ force: true });
  if (!live.doc) {
    addPendingSerial(volumeId, serial);
    // 本机快照也打上补丁，页面立刻反映；连接就绪后由 renderHostDisks 统一补写数据组。
    const snap = hostDisksCachedDoc();
    if (snap?.doc) cacheHostDisksDoc(applyManualDiskSerial(snap.doc, volumeId, serial).doc);
    status(`已记住 ${volumeId} 的磁盘 SN${serial ? `：${serial}` : '（已清除）'}；同步组还没连上，连接就绪后会自动写进数据组`);
    await render(current());
    return;
  }
  const { doc, matched } = applyManualDiskSerial(live.doc, volumeId, serial);
  try {
    await writeHostDisksDoc(doc);
    clearPendingSerial(volumeId, serial);
    status(matched
      ? `已把 ${volumeId} 挂到磁盘 ${matched.serial}`
      : (serial ? `已记住 ${volumeId} 的磁盘 SN：${serial}（数据组里还没有这块盘，等遥测补到后会自动对上）` : `已取消 ${volumeId} 的手工磁盘关联`));
  } catch (err) {
    status(`已记住该 SN，但写回数据组失败：${err?.message || err}`, true);
  }
  invalidateHostDisksDoc();
  await render(current());
}

/**
 * 把挂起的手工 SN 补丁统一写进数据组：连接就绪、读到实时文档后调用。
 * 成功后清补丁并重渲染一次；失败保留补丁，等下一轮渲染再试（有冷却，不会打转）。
 */
async function flushPendingSerials(doc) {
  const pending = readPendingSerials();
  if (!pending.length || !doc) return false;
  let working = doc;
  for (const item of pending) working = applyManualDiskSerial(working, item.volumeId, item.serial).doc;
  await writeHostDisksDoc(working);
  for (const item of pending) clearPendingSerial(item.volumeId, item.serial);
  invalidateHostDisksDoc();
  return true;
}

let hdRenderSeq = 0;
// 当前渲染用的文档（快照模式时也是快照），给别名/SN 编辑取「已有什么」用。
let hdLastDoc = null;
// 自动恢复冷却：文件被别的端删除时用缓存重建，但避免两端互删互写打成死循环。
let hdAutoRestoreAt = 0;
// 挂起的手工 SN 补写冷却（连接建立后统一补写，避免每轮渲染都重写文档）。
let hdPendingFlushAt = 0;
let hdConnectRetry = { path: '', count: 0 };
/** 探测数据组里每块卷的目录结构 / 文件列表是否可浏览，补到当前行（只补不重绘）。 */
async function fillVolumeSourceHints() {
  const seq = hdRenderSeq;
  const rows = [...stage.querySelectorAll('tr[data-hd-volume], tr[data-hd-volumes]')];
  if (!rows.length) return;
  await Promise.all(rows.map(async (rowEl) => {
    const ids = rowEl.dataset.hdVolume
      ? [rowEl.dataset.hdVolume]
      : String(rowEl.dataset.hdVolumes || '').split('|').filter(Boolean);
    if (!ids.length) return;
    const drive = rowEl.dataset.hdDrive || (rowEl.dataset.letter ? `${rowEl.dataset.letter}:` : '');
    const probes = await Promise.all(ids.map((id) => probeVolumeSources(id, drive).catch(() => null)));
    if (seq !== hdRenderSeq || !rowEl.isConnected) return;
    const cell = rowEl.querySelector('td:nth-child(2)');
    if (!cell) return;
    let hint;
    let tips;
    if (ids.length === 1) {
      const p = probes[0];
      if (!p) return;
      hint = `${p.tree.ok ? `结构 ${p.tree.count} 项` : '无目录结构'} · ${p.files.ok ? `文件列表 ${p.files.count} 个` : (p.files.error ? '文件列表不可读' : '无文件列表')}`;
      tips = [p.tree.error, p.files.error, p.files.note].filter(Boolean).join('；');
    } else {
      const trees = probes.filter((p) => p?.tree.ok).length;
      const fileLists = probes.filter((p) => p?.files.ok).length;
      hint = `数据组：结构 ${trees}/${ids.length} · 文件列表 ${fileLists}/${ids.length}`;
      tips = probes.filter(Boolean).flatMap((p) => [p.tree.error, p.files.error, p.files.note].filter(Boolean)).slice(0, 3).join('；');
    }
    const existing = cell.querySelector('.hd-src');
    if (existing) { existing.textContent = ` · ${hint}`; existing.title = tips; return; }
    cell.insertAdjacentHTML('beforeend', `<span class="hd-src" title="${esc(tips)}"> · ${esc(hint)}</span>`);
  }));
}

function parentOf(abs) {
  if (POSIX) {
    const segments = String(abs || '').split('/').filter(Boolean);
    if (!segments.length) return null;
    segments.pop();
    return segments.length ? `/${segments.join('/')}` : null;
  }
  const match = /^([A-Za-z]):\\(.*)$/.exec(abs);
  if (!match) return null;
  const segments = match[2].split('\\').filter(Boolean);
  segments.pop();
  return `${match[1]}:\\${segments.join('\\')}`;
}

// 目录始终在前；有已缓存体积的目录按真实体积排序，未知体积的目录保持原顺序并排在后面。
// 文件按 size / mtime 升或降序，取值相同则保持原顺序（JS sort 稳定）。
// 两种排序都为 none 时原样返回，保持服务端既有的目录/名称顺序。
function sortedDirItems(items) {
  if (sizeSort === 'none' && mtimeSort === 'none') return items;
  const byMtime = mtimeSort !== 'none';
  const mode = byMtime ? mtimeSort : sizeSort;
  const sign = mode === 'asc' ? 1 : -1;
  const valueOf = (item) => {
    if (byMtime) {
      const raw = Number(item.mtime);
      return Number.isFinite(raw) && raw > 0 ? raw : null;
    }
    if (item.dir) {
      const cached = cachedDirSize(item.path);
      if (cached && typeof cached === 'object') return Number(cached.totalSize) || 0;
      const raw = Number(item.size);
      return Number.isFinite(raw) && raw > 0 ? raw : null;
    }
    return Number(item.size) || 0;
  };
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      // 目录永远在前；两边都是目录时才参与同列比较
      if (a.item.dir || b.item.dir) {
        if (!(a.item.dir && b.item.dir)) return a.item.dir ? -1 : 1;
      }
      const aValue = valueOf(a.item);
      const bValue = valueOf(b.item);
      // 取不到值（目录无缓存体积 / 无 mtime）：沉到最后，保持原顺序
      if (aValue === null || bValue === null) {
        if (aValue !== null) return -1;
        if (bValue !== null) return 1;
        return a.index - b.index;
      }
      const diff = aValue - bValue;
      return diff ? diff * sign : a.index - b.index;
    })
    .map((entry) => entry.item);
}

function sizeSortLabel() {
  if (sizeSort === 'desc') return '大小 ↓';
  if (sizeSort === 'asc') return '大小 ↑';
  return '按大小';
}

function mtimeSortLabel() {
  if (mtimeSort === 'desc') return '修改时间 ↓';
  if (mtimeSort === 'asc') return '修改时间 ↑';
  return '修改时间';
}

function persistSorts() {
  try {
    localStorage.setItem('zb-size-sort', sizeSort);
    localStorage.setItem('zb-mtime-sort', mtimeSort);
  } catch {
    // 隐私模式/存储被禁用时只影响记忆，不影响本次排序
  }
}

async function cycleSizeSort() {
  sizeSort = sizeSort === 'none' ? 'desc' : (sizeSort === 'desc' ? 'asc' : 'none');
  if (sizeSort !== 'none') mtimeSort = 'none';
  persistSorts();
  await render(current());
}

async function cycleMtimeSort() {
  mtimeSort = mtimeSort === 'none' ? 'desc' : (mtimeSort === 'desc' ? 'asc' : 'none');
  if (mtimeSort !== 'none') sizeSort = 'none';
  persistSorts();
  await render(current());
}

// 文件列表过滤：只按名称子串隐藏已渲染的行/卡片，不重建 DOM，
// 勾选、缩略图、行内 archive 按钮都原样保留，过滤结果可直接操作。
let dirFilterQuery = '';
let dirFilterPath = '';

function applyDirFilter() {
  const scroll = $('dirScroll');
  if (!scroll) return;
  const query = String(dirFilterQuery || '').trim().toLowerCase();
  const nodes = scroll.querySelectorAll('tr[data-path], .thumb-card[data-path], .folder-chip[data-path]');
  let shown = 0;
  for (const node of nodes) {
    const name = String(node.dataset.name || '');
    const hit = !query || name.toLowerCase().includes(query);
    node.classList.toggle('filtered-out', !hit);
    if (hit) shown += 1;
  }
  const count = $('dirFilterCount');
  if (count) count.textContent = query ? `匹配 ${shown} / ${nodes.length} 项` : '';
}

async function renderDir(abs, seq) {
  const data = await api(`/api/list?path=${encodeURIComponent(abs)}`);
  if (staleRender(seq)) return;
  // 每次重列目录都清空勾选，避免上一目录的选中项被误删
  resetTrashSelection();
  // 过滤只对当前目录有效：换目录就清空，留在同一目录时保留（切视图、刷新都不丢）。
  if (dirFilterPath !== abs) {
    dirFilterQuery = '';
    dirFilterPath = abs;
  }
  // 隐藏只作用于当前目录的直接子项：命中名字规则或带 hide 标签都算。
  // 隐藏项仍计入计数，便于工具栏提示与管理面板里直接打开。
  dirTagAnnoData = getAnnotationStore() ? getAnnotationStore().snapshot() : null;
  const hiddenPatterns = hiddenDirPatterns();
  const isItemHidden = (item) => (item.dir && isHiddenDirName(item.name, hiddenPatterns))
    || hasHideTagOnPath(item.path);
  const hiddenHere = data.items.filter(isItemHidden);
  hiddenDirItemsHere = hiddenHere;
  const visibleItems = showHiddenItems ? data.items : data.items.filter((item) => !isItemHidden(item));
  const items = sortedDirItems(visibleItems);
  // 自动标签随 /api/list 一起回来：子目录行显示自己的标签，当前目录的标签显示在工具栏。
  lastDirAutoTags = new Map(items.filter((item) => item.dir).map((item) => [item.path, item.tags || []]));
  const currentAutoTags = Array.isArray(data.tags) ? data.tags : [];
  const images = items.filter((item) => !item.dir && isImageName(item.name));
  const zips = items.filter((item) => item.zip);
  const vsid = getVaultSessionId() || undefined;
  const defpw = getDefaultPassword() || undefined;
  const thumbsCount = images.length + zips.length;
  const switcher = `<div class="view-switch">
    <button type="button" data-action="view" data-view="list" class="${viewMode === 'list' ? 'active' : ''}">列表</button>
    <button type="button" data-action="view" data-view="thumbs" class="${viewMode === 'thumbs' ? 'active' : ''}">缩略图${thumbsCount ? ` (${thumbsCount})` : ''}</button>
    <button type="button" data-action="sort-size" class="sort-toggle${sizeSort === 'none' ? '' : ' active'}" title="按文件大小排序：第一次从大到小，再点从小到大，再点恢复默认">${sizeSortLabel()}</button>
    <button type="button" data-action="sort-mtime" class="sort-toggle${mtimeSort === 'none' ? '' : ' active'}" title="按修改时间排序：第一次从新到旧，再点从旧到新，再点恢复默认">${mtimeSortLabel()}</button>
    <button type="button" data-action="hidden-show-all" class="sort-toggle${showHiddenItems ? ' active' : ''}" title="切换显示/隐藏所有被隐藏的磁盘、目录和文件（本次浏览有效）">${showHiddenItems ? '隐藏已隐藏项' : `显示隐藏项 (${hiddenHere.length})`}</button>
    <button type="button" data-action="hidden-dirs" class="sort-toggle" title="管理隐藏目录规则；当前目录隐藏了 ${hiddenHere.length} 项">隐藏目录 (${hiddenHere.length})</button>
  </div>`;
  let body;
  if (viewMode === 'thumbs') {
    const folders = items.filter((item) => item.dir);
    const imageCards = images.map((item) => `<div class="thumb-card" data-action="file" data-path="${esc(item.path)}" data-name="${esc(item.name)}" data-size="${Number(item.size) || 0}" data-mtime="${Number(item.mtime) || 0}" data-btime="${Number(item.birthtime) || 0}">
      ${trashCardControls(item)}
      ${rowMenuButton(item)}
      ${flControls(item)}
      ${copyControls(item, false)}
      ${itemTagsHtml(item)}
      <div class="thumb-box"><img src="${esc(localThumbUrlFront(item.path))}" loading="lazy" alt="${esc(item.name)}"></div>
      <div class="thumb-name" title="${esc(item.name)}">${esc(item.name)}</div>
      <div class="thumb-meta">${formatSize(item.size)}</div>
    </div>`).join('');
    const zipCards = zips.map((item) => `<div class="thumb-card" data-action="zip" data-path="${esc(item.path)}" data-name="${esc(item.name)}" data-size="${Number(item.size) || 0}" data-mtime="${Number(item.mtime) || 0}" data-btime="${Number(item.birthtime) || 0}">
      ${trashCardControls(item)}
      ${rowMenuButton(item)}
      ${flControls(item)}
      ${copyControls(item, false)}
      ${itemTagsHtml(item)}
      <div class="thumb-box"><img src="${esc(fsCoverUrlFront(item.path, vsid, defpw))}" loading="lazy" alt="${esc(item.name)}">${encBadge(item, true)}</div>
      <div class="thumb-name" title="${esc(item.name)}">${esc(item.name)}</div>
      <div class="thumb-meta">${formatSize(item.size)}</div>
    </div>`).join('');
    const allCards = imageCards + zipCards;
    body = `<div class="thumb-head">图片/压缩包 · ${thumbsCount} 项<span>仅当前目录 · 点击缩略图查看原图或打开压缩包</span></div>
${folders.length ? `<div class="folder-chips">${folders.map((item) => `<span class="folder-chip" data-action="dir" data-path="${esc(item.path)}" data-name="${esc(item.name)}" data-size="0" data-mtime="${Number(item.mtime) || 0}" data-btime="${Number(item.birthtime) || 0}">${esc(item.name)}${dirTagsHtml({ ...item, dir: true })}${trashChipControls({ ...item, dir: true })}${flControls({ ...item, dir: true })}${rowMenuButton({ ...item, dir: true })}</span>`).join('')}</div>` : ''}
      <div class="thumb-grid">${allCards || '<div class="thumb-empty">当前目录没有图片或压缩包，可切换到列表视图</div>'}</div>`;
  } else {
    const rows = items.map((item) => {
      const isZip = item.zip;
      const icon = item.dir ? 'icon-dir' : (isZip ? '' : 'icon-file');
      const action = item.dir ? 'dir' : (isZip ? 'zip' : 'file');
      const ext = (item.name.match(/\.[^.]+$/) || [''])[0].toLowerCase();
      const hint = isZip ? '<span class="tag">可进入</span>' : (!item.dir && !PREVIEW_EXT.has(ext) ? '<span class="tag">点击下载</span>' : '');
      const thumb = isZip
        ? `<img class="file-thumb" src="${esc(fsCoverUrlFront(item.path, vsid, defpw))}" loading="lazy" alt="">`
        : `<span class="icon ${icon}"></span>`;
      const hiddenTag = item.dir && isHiddenDirName(item.name, hiddenPatterns)
        ? '<span class="tag tag-hidden" title="这个目录在隐藏列表里，可从「⋯」菜单恢复">已隐藏</span>'
        : '';
      return `<tr class="${manifestRowClass(item)}" data-action="${action}" data-path="${esc(item.path)}" data-name="${esc(item.name)}" data-size="${Number(item.size) || 0}" data-mtime="${Number(item.mtime) || 0}" data-btime="${Number(item.birthtime) || 0}">
        ${trashRowStart(item)}
        <td><span class="file-name"><span class="sel-state">${manifestSelectionBadge(item)}</span>${thumb}${esc(item.name)}${hint}${hiddenTag}${encBadge(item)}${itemTagsHtml(item)}${flControls(item)}${copyControls(item, false)}${rowMenuButton(item)}</span></td>
        <td class="file-size${item.dir ? ' dir-size-cell' : ''}"${item.dir ? ` data-size-path="${esc(item.path)}"` : ''}>${item.dir ? '文件夹' : formatSize(item.size)}</td>
        <td class="file-time">${formatTime(item.mtime)}</td>
        ${trashRowEnd(item)}
      </tr>`;
    }).join('');
    body = `<table class="file-table"><thead><tr>${trashHeadStart()}<th>名称</th><th style="width:110px"><button type="button" class="sort-th" data-action="sort-size" title="按文件大小排序：第一次从大到小，再点从小到大，再点恢复默认">大小${sizeSort === 'none' ? '' : (sizeSort === 'desc' ? ' ↓' : ' ↑')}</button></th><th style="width:170px"><button type="button" class="sort-th" data-action="sort-mtime" title="按修改时间排序：第一次从新到旧，再点从旧到新，再点恢复默认">修改时间${mtimeSort === 'none' ? '' : (mtimeSort === 'desc' ? ' ↓' : ' ↑')}</button></th>${trashHeadEnd()}</tr></thead>
      <tbody>${rows || '<tr><td colspan="5" class="empty">此目录为空</td></tr>'}</tbody></table>`;
  }
  // 当前路径只由顶部面包屑显示；这里不再重复一条完整路径标题。
  stage.classList.add('list-mode');
  const autoStrip = currentAutoTags.length
    ? `<div class="auto-tag-strip" title="自动标签按本目录的直接子项名识别，只读；子目录的标签显示在各自行上"><span class="auto-tag-label">自动标签</span>${currentAutoTags.map((tag) => autoTagChip(tag)).join('')}</div>`
    : '';
  const filterBar = `<div class="ufs-filter-bar dir-filter-bar">
    <input id="dirFilter" class="ufs-filter-input" type="search" placeholder="过滤当前目录的文件名，例如 .apk" autocomplete="off" spellcheck="false" value="${esc(dirFilterQuery)}">
    <span id="dirFilterCount" class="ufs-filter-count"></span>
    <button type="button" data-action="dir-filter-clear">清除</button>
  </div>`;
  stage.innerHTML = `<div class="stage-tools">${switcher}${trashToolbarHtml()}${autoStrip}</div>${filterBar}<div class="stage-scroll" id="dirScroll">${body}</div>`;
  // 新工具栏插入后再同步一次数量/按钮状态（勾选状态已由行模板带出）。
  resetTrashSelection();
  applyDirSizeCache();
  applyDirFilter();
  // 缓存里已有的先立刻画上，剩下的异步补，不挡住列表首帧。
  applyUfsTagSlots();
  void fillUfsTagsForRows(items);
  const dirFilterInput = $('dirFilter');
  if (dirFilterInput) {
    dirFilterInput.addEventListener('input', () => {
      dirFilterQuery = dirFilterInput.value;
      applyDirFilter();
    });
    dirFilterInput.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      dirFilterInput.value = '';
      dirFilterQuery = '';
      applyDirFilter();
    });
  }
  const upper = parentOf(abs);
  const dirs = items.filter((item) => item.dir);
  const sidebarRoot = LABELS.sidebarRoot || LABELS.root || '此电脑';
  sidebar.innerHTML = `<div class="side-title">当前目录</div>
    ${upper ? `<div class="side-item" data-action="dir" data-path="${esc(upper)}">↰ 上一级</div>` : `<div class="side-item" data-action="crumb" data-index="0">↰ ${esc(sidebarRoot)}</div>`}
    ${dirs.map((item) => `<div class="side-item" data-action="dir" data-path="${esc(item.path)}"><span class="icon icon-dir"></span>${esc(item.name)}</div>`).join('')}
    ${dirs.length ? '' : '<div class="side-empty">没有子文件夹</div>'}`;
}

function buildTree(entries) {
  const root = { dirs: new Map(), files: [] };
  for (const item of entries) {
    if (item.dir) continue;
    const parts = item.path.split('/');
    let node = root;
    for (let index = 0; index < parts.length - 1; index += 1) {
      const key = parts[index];
      if (!node.dirs.has(key)) node.dirs.set(key, { dirs: new Map(), files: [] });
      node = node.dirs.get(key);
    }
    node.files.push({ name: parts[parts.length - 1], path: item.path });
  }
  return root;
}

function treeHtml(node, id) {
  let html = '';
  for (const [name, child] of node.dirs) {
    html += `<details open><summary>${esc(name)}</summary><div class="side-tree">${treeHtml(child, id)}</div></details>`;
  }
  for (const file of node.files) {
    html += `<div class="side-item" data-action="zip-entry" data-id="${id}" data-path="${esc(file.path)}">${esc(file.name)}</div>`;
  }
  return html;
}

function viewerHtml(url, target) {
  const thumbs = url.includes('view=thumbs');
  const zipSwitch = target.kind === 'zip'
    ? `<button type="button" data-action="zip-view" data-view="list" class="${thumbs ? '' : 'primary'}">列表</button>
       <button type="button" data-action="zip-view" data-view="thumbs" class="${thumbs ? 'primary' : ''}">缩略图</button>`
    : '';
  return `<div class="viewer">
    <div class="viewer-bar">
      <span class="viewer-url" id="viewerUrl">${esc(url)}</span>
      ${zipSwitch}
      <button type="button" data-action="viewer-new" data-url="${esc(withBase(url))}">新窗口打开</button>
      <button type="button" data-action="viewer-home">返回入口</button>
    </div>
    <iframe id="frame" src="${esc(withBase(url))}" sandbox="allow-scripts allow-same-origin allow-forms allow-popups"></iframe>
  </div>`;
}

// iframe 内部点击链接后，把实际地址写回当前位置；刷新时才能停在那一页。
function syncFrameLocation(href) {
  const target = current();
  if (!target || (target.kind !== 'zip' && target.kind !== 'preview')) return;
  let parsed;
  try {
    parsed = new URL(href, location.href);
  } catch {
    return;
  }
  if (parsed.origin !== location.origin) return;
  const basePath = BASE && parsed.pathname.startsWith(`${BASE}/`) ? parsed.pathname.slice(BASE.length) : parsed.pathname;
  const path = `${basePath}${parsed.search}${parsed.hash}`;
  if (target.kind === 'zip') {
    if (!path.startsWith(`/zip/${target.id}/`) || target.current === path) return;
    target.current = path;
    const thumbs = path.includes('view=thumbs');
    document.querySelectorAll('[data-action="zip-view"]').forEach((button) => {
      button.classList.toggle('primary', (button.dataset.view === 'thumbs') === thumbs);
    });
  } else {
    if (!path.startsWith('/fs/') || target.url === path || target.url === withBase(path)) return;
    const abs = absFromFsUrl(parsed.pathname);
    target.url = path;
    if (abs) {
      target.path = abs;
      target.dir = winDirname(abs);
      target.label = winBasename(abs) || target.label;
    }
  }
  syncLocation(false);
}

function bindViewer(url) {
  const frame = $('frame');
  if (!frame) return;
  frame.addEventListener('load', () => {
    if (frame !== $('frame')) return;
    let href;
    try {
      href = frame.contentWindow.location.href;
    } catch {
      href = url;
    }
    $('viewerUrl').textContent = href;
    syncFrameLocation(href);
  });
}

function renderZip(target) {
  const url = target.current || `/zip/${target.id}/`;
  stage.classList.remove('list-mode');
  stage.innerHTML = viewerHtml(url, target);
  bindViewer(url);
  sidebar.innerHTML = `<div class="side-title">压缩包内 · ${target.entries.filter((item) => !item.dir).length} 个文件</div>
    <div class="side-item ${(target.current || `/zip/${target.id}/`).split('?')[0] === `/zip/${target.id}/` ? 'active' : ''}" data-action="zip-root" data-id="${target.id}">入口 / 目录列表</div>
    <div class="side-tree">${treeHtml(buildTree(target.entries), target.id)}</div>`;
}

function renderPreview(target) {
  stage.classList.remove('list-mode');
  stage.innerHTML = viewerHtml(target.url, target);
  bindViewer(target.url);
  const upper = target.dir;
  sidebar.innerHTML = `<div class="side-title">本地预览</div>
    <div class="side-item" data-action="dir" data-path="${esc(upper)}">↰ 返回目录</div>
    <div class="side-empty">${esc(target.label)}<br>相对引用按本地路径解析</div>`;
}

/** 文件详情页：本机文件信息 + 数据组里的网络副本引用（只读展示，编辑仍走原有副本弹窗）。 */
function renderFileDetail(target) {
  const refs = copyRefsFor(copyViewState(), target.path);
  const name = target.name || winBasename(target.path) || target.path;
  const dir = /[:\\/]/.test(target.dir || '') ? target.dir : winDirname(target.path);
  // 本机卷 / 磁盘信息可能还没到：先用缓存渲染，到了再补「存在哪块盘」，补一次就够。
  const hostInfo = localHostCache.value;
  const hostPending = hostInfo ? null : localHostInfoFor();
  stage.dataset.fileDetailPath = target.path;
  stage.classList.remove('list-mode');
  stage.innerHTML = `<div class="file-detail">
    <h2 class="stage-title">${esc(name)} <span class="copy-badge-static">副本 ${refs.length}</span></h2>
    <div class="fd-card">
      <div class="fd-meta">
        <div><span>原文件</span><code>${esc(target.path)}</code></div>
        <div><span>所在目录</span><code>${esc(dir)}</code></div>
        <div><span>大小</span><strong>${formatSize(Number(target.size) || 0)}</strong></div>
        <div><span>修改时间</span><strong>${formatTime(Number(target.mtime) || 0)}</strong></div>
      </div>
      <div class="fd-actions">
        <button type="button" class="cr-add-btn" data-action="cr-add"
          data-path="${esc(target.path)}" data-name="${esc(name)}">+ 副本</button>
        <button type="button" class="ex-open" data-action="ex-open"
          data-path="${esc(target.path)}" data-name="${esc(name)}">打开位置</button>
        <button type="button" data-action="dir" data-path="${esc(dir)}">返回目录</button>
      </div>
    </div>
    <section class="fd-section">
      <h3>网络副本（${refs.length}）</h3>
      <p class="builder-hint">副本引用保存在数据组 <code>/file-copy-refs</code>；点击链接只打开外部网盘，不会读取本机文件。</p>
      ${copyRefsHtml(refs, { hostInfo })}
    </section>
  </div>`;
  sidebar.innerHTML = `<div class="side-title">文件详情</div>
    <div class="side-item" data-action="dir" data-path="${esc(dir)}">↰ 返回目录</div>
    <div class="side-empty">${esc(name)}<br>网络副本 ${refs.length} 个</div>`;
  // 卷 / 磁盘映射晚到时只补这一次：还停在同一份文件的详情页才重画，避免打断用户。
  if (hostPending) {
    hostPending.then((info) => {
      if (!info || stage.dataset.fileDetailPath !== target.path) return;
      if (stage.querySelector('.file-detail')) renderFileDetail(target);
    }).catch(() => {});
  }
}

// 渲染序号：首屏 restore() 的渲染可能比用户点击慢，先发起、后返回的那次会把
// 已经切走的视图盖回首页。每次 render 取一个更大的序号，各 renderXxx 在拿到
// 数据、写 DOM 之前比对序号，过期就放弃。
let renderSeq = 0;
function staleRender(seq) {
  return seq !== undefined && seq !== renderSeq;
}

/**
 * 从别处（分层页退役行）点进来：那边只有 bundleId，路径要现查。
 * bundle id 形如 `vol:<volumeId>/<卷内路径>`，对应路径在 UFS 的年份索引里
 * （`loadUfsBundleIndex` 会话内建一次，新归档的 bundle 会即时登记）。
 * 查到就换成正常的 ufs-tree 目标、带上过滤词，并替换当前历史条目——
 * 否则「返回」会先回到这个只做转发的空壳。
 */
async function openUfsBundleFor(target) {
  const id = String(target?.id || '');
  const q = String(target?.q || '');
  const fs = await waitUfsFs().catch(() => null);
  if (!fs) throw new Error(ufsBlockedText('打开 UFS'));
  const index = await loadUfsBundleIndex(fs).catch(() => null);
  const hit = index?.get(id);
  if (!hit?.path) {
    throw new Error(`UFS 里没有这份 bundle（${id}）：可能还没归档，或年份索引是旧的。去「UFS · 目录树」重新读一次再进来`);
  }
  navigate({ kind: 'ufs-tree', path: hit.path, q }, false);
}

// 由 tier-dashboard 接管 stage 的那几页：它们进来时自己设 pageMode，不用外面清。
const TIER_PAGE_KINDS = new Set(['tier', 'retire', 'tier-config', 'layout', 'host-disks', 'hd-disks']);

async function render(target) {
  const seq = (renderSeq += 1);
  // 分层那几页自己会设 pageMode；进别的页就要说一声「stage 不归你了」，
  // 否则后台核对完成时 patch 失败会整页 paint，把用户正在看的别的页盖成分层页。
  if (!TIER_PAGE_KINDS.has(target.kind)) leaveTierPages();
  // 导航 / 刷新 / 前进后退后自动收起手机端的菜单与抽屉。
  closeMobileChrome();
  status('正在加载…');
  try {
    if (target.kind === 'drives') await renderDrives(seq);
    else if (target.kind === 'ufs') await renderUfs(target);
    else if (target.kind === 'ufs-bundle-open') await openUfsBundleFor(target);
    else if (target.kind === 'ufs-tree') await renderUfsTree(target);
    else if (target.kind === 'ufs-node') await renderUfsNodeDetail(target);
    else if (target.kind === 'tags') renderTagView(target);
    else if (target.kind === 'tier') await renderTierDashboard(target);
    else if (target.kind === 'retire') await renderRetirePage(target);
    else if (target.kind === 'net-index') await renderNetIndexPage(target);
    else if (target.kind === 'tier-config') await renderConfigPage(target);
    else if (target.kind === 'layout') await renderLayoutPage(target);
    else if (target.kind === 'host-disks') await renderHostDisksPage();
    else if (target.kind === 'host-panel') {
      await renderHostDisksPanelPage();
      // 这页不归 tier-dashboard 管，侧栏得自己铺：不铺就只剩「书签」那一块。
      const sb = $('sidebar');
      if (sb) sb.innerHTML = hostDisksPanelSidebarHtml();
    }
    else if (target.kind === 'hd-disks') await renderDisksPage();
    else if (target.kind === 'hd') await renderHostDisks(target);
    else if (target.kind === 'dir') await renderDir(target.path, seq);
    else if (target.kind === 'zip') renderZip(target);
    else if (target.kind === 'preview') renderPreview(target);
    else if (target.kind === 'file-detail') renderFileDetail(target);
    if (staleRender(seq)) return;
    renderCrumbs(target);
    onRender(target);
    status('就绪 · 只读浏览');
  } catch (err) {
    if (staleRender(seq)) return;
    showError(err);
  }
}

// 同步组是晚于首屏建立的：连接就绪会派发 zb:host-disks-change，UFS 视图借此自动重读，
// 不必让用户手动刷新。
window.addEventListener('zb:host-disks-change', () => {
  if (current()?.kind === 'ufs') render(current()).catch(showError);
});

async function downloadFile(abs, name) {
  status(`正在下载 ${name}…`);
  const response = await fetch(apiUrl(`/api/download?path=${encodeURIComponent(abs)}`), {
    headers: authHeaders(),
    credentials: AUTH_MODE ? 'same-origin' : undefined,
  });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `HTTP ${response.status}`);
  const blob = await response.blob();
  const link = document.createElement('a');
  const objectUrl = URL.createObjectURL(blob);
  link.href = objectUrl;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  status('就绪 · 只读浏览');
}

function previewFile(abs, name, dir) {
  const ext = (name.match(/\.[^.]+$/) || [''])[0].toLowerCase();
  if (!PREVIEW_EXT.has(ext)) return downloadFile(abs, name);
  return navigate({ kind: 'preview', scope: 'local', path: abs, dir, label: name, url: localToUrl(abs) });
}

// 解密 zip 成功后，如果密码库处于已解锁状态，把这次用到的密码按 zip 路径指纹存进库（用户已确认自动保存）。
async function tryAutoSaveVaultPassword(abs, name, password) {
  if (!abs) return;
  try {
    const saved = await saveZipPassword(abs, name, password);
    if (saved) status('密码已保存到密码库');
  } catch (err) {
    console.warn('自动保存密码失败（不影响浏览）', err);
  }
}

function askPassword(id, name, abs) {
  return new Promise((resolve) => {
    const modal = $('modal');
    const input = $('passwordInput');
    const okButton = $('modalOk');
    const cancelButton = $('modalCancel');
    const vaultButton = $('modalVault');
    $('modalHint').textContent = `${name} 已加密，输入密码后可以像普通目录一样浏览`;
    $('modalError').textContent = '';
    input.value = '';
    modal.classList.remove('hidden');
    input.focus();
    let settled = false;

    const cleanup = (value) => {
      if (settled) return;
      settled = true;
      okButton.removeEventListener('click', submit);
      cancelButton.removeEventListener('click', abort);
      input.removeEventListener('keydown', onKey);
      if (vaultButton) vaultButton.removeEventListener('click', fromVault);
      modal.classList.add('hidden');
      resolve(value);
    };
    const abort = () => cleanup(null);
    const onKey = (event) => {
      if (event.key === 'Enter') submit();
      if (event.key === 'Escape') abort();
    };
    const fromVault = () => {
      openVaultForPassword((password) => {
        input.value = password;
        submit();
      });
    };
    const submit = async () => {
      const password = input.value;
      if (!password || settled) return;
      okButton.disabled = true;
      let result;
      try {
        result = await api('/api/zip/unlock', {
          method: 'POST',
          body: JSON.stringify({ id, password }),
        });
      } catch (err) {
        result = { error: err.message };
      }
      okButton.disabled = false;
      if (result.ok) {
        cleanup(true);
        tryAutoSaveVaultPassword(abs, name, password);
      } else {
        $('modalError').textContent = result.error || '密码不正确';
        input.select();
      }
    };

    okButton.addEventListener('click', submit);
    cancelButton.addEventListener('click', abort);
    input.addEventListener('keydown', onKey);
    if (vaultButton) vaultButton.addEventListener('click', fromVault);
  });
}

// 加密压缩包需要密码时：若设置了缺省密码，先用它静默尝试；失败或不设置才弹出输入框。
async function attemptDefaultThenAsk(id, name, abs) {
  const def = getDefaultPassword();
  if (def) {
    try {
      const result = await api('/api/zip/unlock', {
        method: 'POST',
        body: JSON.stringify({ id, password: def }),
      });
      if (result.ok) {
        tryAutoSaveVaultPassword(abs, name, def);
        return true;
      }
    } catch {
      // 缺省密码不对，落到手动输入
    }
  }
  return askPassword(id, name, abs);
}

async function openZipFile(abs, name, dir) {
  status(`正在读取 ${name}…`);
  const encoding = FEATURES.encoding ? $('encoding')?.value : undefined;
  const info = await api('/api/zip/open', {
    method: 'POST',
    body: JSON.stringify({ path: abs, ...(encoding ? { encoding } : {}) }),
  });
  if (info.needsPassword) {
    const ok = await attemptDefaultThenAsk(info.id, name, abs);
    if (!ok) {
      await api('/api/zip/close', { method: 'POST', body: JSON.stringify({ id: info.id }) }).catch(() => {});
      status('已取消 · 只读浏览');
      return;
    }
  }
  navigate({
    kind: 'zip',
    id: info.id,
    zipName: name,
    zipDir: dir,
    zipPath: abs,
    entries: info.entries,
    current: `/zip/${info.id}/`,
  });
}

// 书签存的是「zip 磁盘路径 + 包内目录」，不存会话 id；跳转时重新开包再定位。
async function openZipBookmark({ zipPath, entry, label }) {
  status(`正在打开书签 ${label}…`);
  const name = winBasename(zipPath);
  const dir = winDirname(zipPath);
  const encoding = FEATURES.encoding ? $('encoding')?.value : undefined;
  const info = await api('/api/zip/open', {
    method: 'POST',
    body: JSON.stringify({ path: zipPath, ...(encoding ? { encoding } : {}) }),
  });
  if (info.needsPassword) {
    const ok = await attemptDefaultThenAsk(info.id, name, zipPath);
    if (!ok) {
      await api('/api/zip/close', { method: 'POST', body: JSON.stringify({ id: info.id }) }).catch(() => {});
      status('已取消 · 只读浏览');
      return;
    }
  }
  const suffix = entry ? `${entry.split('/').filter(Boolean).map(encodeURIComponent).join('/')}/` : '';
  navigate({
    kind: 'zip',
    id: info.id,
    zipName: name,
    zipDir: dir,
    zipPath,
    entries: info.entries,
    current: `/zip/${info.id}/${suffix}`,
  });
}

document.addEventListener('click', async (event) => {
  // 过滤结果的勾选框优先处理，避免 closest 落到整行触发打开/导航。
  const pick = event.target.closest?.('.ufs-pick');
  if (pick && pick.dataset.pick) {
    event.preventDefault();
    event.stopPropagation();
    ufsTogglePicked(pick.dataset.pick);
    return;
  }
  // 行内标签区（含就地输入框、+ufs 两个入口）没有要导航的动作，避免 closest 落到行上触发目录导航。
  const tagHost = event.target.closest?.('.row-tags, .drive-tags');
  if (tagHost && !event.target.closest?.('[data-action="row-tag-add"], [data-action="row-tag-remove"], [data-action="ufs-add"], [data-action="ufs-add-nohash"], [data-action="ufs-tag-add"], [data-action="ufs-tag-remove"], [data-action="vol-tag-add"], [data-action="vol-tag-remove"], [data-action="net-tag-add"], [data-action="net-tag-remove"]')) return;
  const element = event.target.closest('[data-action]');
  if (!element) return;
  const action = element.dataset.action;
  if (action === 'vol-tag-add') {
    event.preventDefault();
    event.stopPropagation();
    openVolumeTagInput(element);
    return;
  }
  if (action === 'vol-tag-remove') {
    event.preventDefault();
    event.stopPropagation();
    removeVolumeTag(element.dataset.volumeId, element.dataset.tag);
    return;
  }
  if (action === 'net-tag-add') {
    event.preventDefault();
    event.stopPropagation();
    openNetTagInput(element);
    return;
  }
  if (action === 'net-tag-remove') {
    event.preventDefault();
    event.stopPropagation();
    removeNetTag(element.dataset.dir, element.dataset.tag);
    return;
  }
  if (action === 'row-tag-add') {
    openRowTagInput(element);
    return;
  }
  if (action === 'row-tag-remove') {
    removeRowTag(element.dataset.path, element.dataset.tag);
    return;
  }
  if (action === 'ufs-tag-add') {
    event.preventDefault();
    event.stopPropagation();
    openUfsTagInput(element);
    return;
  }
  if (action === 'ufs-tag-remove') {
    event.preventDefault();
    event.stopPropagation();
    const rel = element.dataset.rel || '';
    const tag = element.dataset.tag || '';
    const view = ufsTreeView;
    if (!view) return;
    const next = ((view.tags?.get(rel) || [])).filter((item) => item !== tag);
    commitUfsNodeTags(rel, next).catch(showError);
    return;
  }
  if (action === 'ufs-publish-history') {
    event.preventDefault();
    event.stopPropagation();
    publishHistoryState.open = !publishHistoryState.open;
    if (publishHistoryState.open && !publishHistoryState.loaded) await refreshPublishHistory();
    else renderPublishHistoryPanel();
    return;
  }
  if (action === 'ufs-publish-history-refresh') {
    event.preventDefault();
    event.stopPropagation();
    await refreshPublishHistory();
    return;
  }
  if (action === 'ufs-publish-history-toggle') {
    event.preventDefault();
    event.stopPropagation();
    const key = element.dataset.shard || '';
    if (publishHistoryState.expanded.has(key)) publishHistoryState.expanded.delete(key);
    else publishHistoryState.expanded.add(key);
    renderPublishHistoryPanel();
    return;
  }
  if (action === 'ufs-publish-queue') {
    event.preventDefault();
    event.stopPropagation();
    publishQueueState.open = !publishQueueState.open;
    renderPublishQueuePanel();
    if (publishQueueState.open && !publishQueueState.loaded) await loadPublishQueue();
    return;
  }
  if (action === 'ufs-publish-queue-refresh') {
    event.preventDefault();
    event.stopPropagation();
    await loadPublishQueue();
    return;
  }
  if (action === 'ufs-publish-queue-credential-clear') {
    event.preventDefault();
    event.stopPropagation();
    publishQueueState.credential = null;
    renderPublishQueuePanel();
    return;
  }
  if (action === 'ufs-publish-queue-toggle') {
    event.preventDefault();
    event.stopPropagation();
    const id = element.dataset.pqId || '';
    if (publishQueueState.expanded.has(id)) publishQueueState.expanded.delete(id);
    else publishQueueState.expanded.add(id);
    renderPublishQueuePanel();
    return;
  }
  if (action === 'ufs-publish-queue-target') {
    event.preventDefault();
    event.stopPropagation();
    publishQueueState.targetFilter = element.dataset.pqTarget || '';
    renderPublishQueuePanel();
    return;
  }
  if (action === 'ufs-publish-queue-expand') {
    event.preventDefault();
    event.stopPropagation();
    const walk = (node) => {
      if (node.kind === 'file') return;
      publishQueueState.expanded.add(node.kind === 'bundle' ? `b:${node.id}` : `d:${node.bundleId}:${node.path}`);
      for (const child of node.children || []) walk(child);
    };
    for (const node of buildQueueTree(publishQueueState.rows)) walk(node);
    renderPublishQueuePanel();
    return;
  }
  if (action === 'ufs-publish-queue-group') {
    event.preventDefault();
    event.stopPropagation();
    const bundleId = element.dataset.pqBundle || '';
    const prefix = element.dataset.pqPath || '';
    await publishQueueKeys(queueKeysFor(bundleId, prefix));
    return;
  }
  if (action === 'ufs-publish-queue-file') {
    event.preventDefault();
    event.stopPropagation();
    const key = element.dataset.pqKey || '';
    await publishQueueKeys(new Set(key ? [key] : []));
    return;
  }
  if (action === 'ufs-publish-queue-all') {
    event.preventDefault();
    event.stopPropagation();
    const keys = new Set();
    for (const row of publishQueueState.rows) if (isPublishable(row)) keys.add(queueRowKey(row));
    await publishQueueKeys(keys);
    return;
  }
  if (action === 'ufs-publish') {
    event.preventDefault();
    event.stopPropagation();
    try {
      const result = await runPublicPublish({ onProgress: status });
      // 进度回调已覆盖各阶段（含完成/失败）；这里只在取消时兜底一次，避免重复刷状态。
      if (result.reason === 'cancelled') status('已取消发布');
      if ((result.ok || result.runId) && publishHistoryState.open) await refreshPublishHistory();
    } catch (err) {
      showError(err);
    }
    return;
  }
  if (action === 'net-drive-tag') {
    event.preventDefault();
    event.stopPropagation();
    const dir = element.dataset.dir;
    const tags = netDriveTagsCache.get(dir) || [];
    const on = tags.includes(PUBLIC_TARGET_TAG);
    const next = on ? tags.filter((tag) => tag !== PUBLIC_TARGET_TAG) : [...tags, PUBLIC_TARGET_TAG];
    try {
      await commitNetTags(dir, next);
      status(on ? `已取消 ${dir} 的 public_target` : `已设置 ${dir} 为 public_target`);
    } catch (err) {
      showError(err);
    }
    return;
  }
  if (action === 'archive-add') {
    event.preventDefault();
    event.stopPropagation();
    try {
      await archiveFromElement(element);
    } catch (err) {
      showError(err);
      status(`archive 失败：${err?.message || err}`, true);
    }
    return;
  }
  if (action === 'ufs-add') {
    event.preventDefault();
    event.stopPropagation();
    try {
      await addUfsFromElement(element);
    } catch (err) {
      showError(err);
      status(`加入 /ufs/ 失败：${err?.message || err}`, true);
    }
    return;
  }
  if (action === 'ufs-add-nohash') {
    event.preventDefault();
    event.stopPropagation();
    try {
      await addUfsFromElement(element, { hash: false });
    } catch (err) {
      showError(err);
      status(`加入 /ufs/（不算 hash）失败：${err?.message || err}`, true);
    }
    return;
  }
  if (action === 'layout') {
    navigate({ kind: 'layout' });
    return;
  }
  if (action === 'tier-config') {
    navigate({ kind: 'tier-config' });
    return;
  }
  if (action === 'host-disks') {
    navigate({ kind: 'host-disks' });
    return;
  }
  if (action === 'hd-disks') {
    navigate({ kind: 'hd-disks' });
    return;
  }
  if (action === 'ufs') {
    navigate({ kind: 'ufs', path: UFS_ROOT });
    return;
  }
  if (action === 'ufs-year') {
    navigate({ kind: 'ufs', path: element.dataset.path || UFS_ROOT });
    return;
  }
  if (action === 'ufs-struct-open') {
    event.preventDefault();
    navigate({ kind: 'ufs', path: element.dataset.path || STRUCT_ROOT });
    return;
  }
  if (action === 'ufs-struct-refresh') {
    event.preventDefault();
    // 结构清单/卷树都是缓存读的；用户点「重新读取」就是要绕开缓存。
    invalidateVolumeTree();
    render(current()).catch(showError);
    return;
  }
  if (action === 'ufs-struct-tree') {
    event.preventDefault();
    navigate({ kind: 'hd', path: element.dataset.path || '' });
    return;
  }
  if (action === 'ufs-entry') {
    event.preventDefault();
    const entry = ufsView.entries.find((item) => item.id === element.dataset.id);
    await openUfsEntry(entry);
    return;
  }
  if (action === 'ufs-bundle') {
    event.preventDefault();
    const path = element.dataset.path || '';
    if (path) navigate({ kind: 'ufs-tree', path });
    return;
  }
  if (action === 'ufs-bundle-remove') {
    event.preventDefault();
    event.stopPropagation();
    await removeUfsBundleByPath(element.dataset.path || '');
    return;
  }
  if (action === 'ufs-open-local') {
    event.preventDefault();
    await ufsOpenLocalDirectory();
    return;
  }
  if (action === 'ufs-open-local-parent') {
    event.preventDefault();
    await ufsOpenLocalParentDirectory();
    return;
  }
  if (action === 'ufs-select-all') {
    event.preventDefault();
    if (!ufsTreeView) return;
    if (!ufsTreeView.selected) ufsTreeView.selected = new Set();
    const rows = ufsShownFilterRows();
    for (const node of rows) ufsTreeView.selected.add(node.id);
    renderUfsTreeBody();
    status(rows.length ? `已选中当前结果 ${rows.length} 项` : '当前没有可选择的过滤结果', rows.length ? undefined : true);
    return;
  }
  if (action === 'ufs-selection-clear') {
    event.preventDefault();
    if (!ufsTreeView) return;
    ufsTreeView.selected = new Set();
    renderUfsTreeBody();
    return;
  }
  if (action === 'ufs-batch-tag-add' || action === 'ufs-batch-tag-remove') {
    event.preventDefault();
    try {
      await applyUfsBatchTags(action === 'ufs-batch-tag-add' ? 'add' : 'remove');
    } catch (err) {
      showError(err);
    }
    return;
  }
  if (action === 'ufs-filter-clear') {
    event.preventDefault();
    const input = $('ufsTreeFilter');
    if (input) input.value = '';
    if (ufsTreeView) ufsTreeView.filter = '';
    ufsFilterQuery = '';
    renderUfsTreeBody();
    return;
  }
  if (action === 'dir-filter-clear') {
    event.preventDefault();
    dirFilterQuery = '';
    const input = $('dirFilter');
    if (input) input.value = '';
    applyDirFilter();
    return;
  }
  if (action === 'ufs-pick-row') {
    event.preventDefault();
    ufsTogglePicked(element.dataset.id || '');
    return;
  }
  if (action === 'ufs-filter-open' || action === 'ufs-filter-goto') {
    event.preventDefault();
    event.stopPropagation();
    try {
      await ufsOpenFilterNode(element.dataset.id || '');
    } catch (err) {
      showError(err);
    }
    return;
  }
  if (action === 'ufs-tree-toggle') {
    event.preventDefault();
    if (!ufsTreeView) return;
    const id = element.dataset.id || '';
    if (ufsTreeView.expanded.has(id)) ufsTreeView.expanded.delete(id);
    else {
      ufsTreeView.expanded.add(id);
      if (!ufsTreeView.limits.has(id)) ufsTreeView.limits.set(id, 200);
    }
    renderUfsTreeBody();
    return;
  }
  if (action === 'ufs-tree-more') {
    event.preventDefault();
    event.stopPropagation();
    if (!ufsTreeView) return;
    const id = element.dataset.id || '';
    ufsTreeView.limits.set(id, (Number(ufsTreeView.limits.get(id)) || 200) + 200);
    renderUfsTreeBody();
    return;
  }
  if (action === 'ufs-node-open') {
    event.preventDefault();
    await ufsOpenFileNode(element.dataset.id || '');
    return;
  }
  if (action === 'ufs-node-detail') {
    // 副本徽标单独可点：看这个快照文件的详情与副本明细，不冒泡去打开文件。
    event.preventDefault();
    event.stopPropagation();
    const node = ufsTreeView?.byId.get(element.dataset.id || '');
    const bundlePath = ufsTreeView?.target?.path || '';
    if (!node || !bundlePath) return;
    navigate({ kind: 'ufs-node', path: bundlePath, rel: node.rel, name: node.name });
    return;
  }
  if (action === 'ufs-node-open-rel') {
    event.preventDefault();
    event.stopPropagation();
    await ufsOpenRel(element.dataset.path || '', element.dataset.rel || '');
    return;
  }
  if (action === 'ufs-copy') {
    event.preventDefault();
    event.stopPropagation();
    await copyUfsText(element.dataset.text || '');
    return;
  }
  if (action === 'ufs-hash-failed') {
    event.preventDefault();
    event.stopPropagation();
    openUfsHashFailedDialog();
    return;
  }
  if (action === 'ufs-hash-backfill') {
    event.preventDefault();
    event.stopPropagation();
    // 重入保护：一次补算可能跑几分钟，重复点会并发写同一份 bundle。
    if (element.dataset.busy === '1') return;
    element.dataset.busy = '1';
    element.disabled = true;
    try {
      await backfillUfsHashes();
    } finally {
      // 写回失败时页面可能没重绘，按钮要自己恢复可点。
      if (element.isConnected) {
        element.dataset.busy = '';
        element.disabled = false;
      }
    }
    return;
  }
  if (action === 'ufs-remove') {
    event.preventDefault();
    event.stopPropagation();
    await removeUfsById(element.dataset.id || '');
    return;
  }
  if (action === 'tags-view') {
    navigate({ kind: 'tags', tags: [], mode: 'and' });
    return;
  }
  if (action === 'tags-pick') {
    toggleTagSelection(element.dataset.tag || '');
    return;
  }
  if (action === 'tags-mode') {
    toggleTagMode();
    return;
  }
  if (action === 'tags-clear') {
    const tagTarget = current();
    if (tagTarget?.kind === 'tags') {
      tagTarget.tags = [];
      syncLocation(false);
      render(current()).catch(showError);
    }
    return;
  }
  if (action === 'tags-remove') {
    removeTagInView(element.dataset.key || '', element.dataset.tag || '');
    return;
  }
  if (action === 'tv-open-dir') {
    const target = tagRowTarget(element.dataset);
    if (!target) {
      status('这一行没有可定位的本机路径', true);
      return;
    }
    openTagRowDir(target);
    return;
  }
  if (action === 'tv-open-explorer') {
    const target = tagRowTarget(element.dataset);
    if (!target) {
      status('这一行没有可定位的本机路径', true);
      return;
    }
    const path = target.localPath
      || await localPathForVolume(target.volumeId, target.rel).catch(() => null);
    if (!path) {
      status('这块卷不在本机（没有盘符），打不开资源管理器', true);
      return;
    }
    try {
      const result = await openPathInExplorer(path);
      status(result.kind === 'dir'
        ? `已在资源管理器打开 ${result.path}`
        : `已在资源管理器中定位 ${result.path}`);
    } catch (err) {
      status(`打开资源管理器失败：${err.message}`, true);
    }
    return;
  }
  if (action === 'tags-expand') {
    await toggleTagExpand(element.dataset.key || element.dataset.path || '');
    return;
  }
  if (action === 'tags-file') {
    const filePath = element.dataset.path || '';
    if (!filePath) {
      status('这个标签条目缺少路径信息', true);
      return;
    }
    const name = element.dataset.name || winBasename(filePath);
    // 压缩包直接进包内浏览（与目录列表里点 .zip 一致），其它文件走预览/下载。
    if (/\.(zip|7z)$/i.test(name) || /\.(zip|7z)$/i.test(filePath)) {
      await openZipFile(filePath, name, winDirname(filePath));
      return;
    }
    await previewFile(filePath, name, winDirname(filePath));
    return;
  }
  if (action === 'tags-open-zip') {
    const key = element.dataset.key || '';
    const desc = describeKeyForTags(key);
    if (!desc) {
      status('这个标签条目缺少路径信息，无法打开压缩包', true);
      return;
    }
    await openZipBookmark(desc);
    return;
  }
  // 行内勾选/删除控件优先处理，否则 closest 会落到带 data-action 的行上触发导航
  if (action === 'net-drive-edit') {
    driveCache?.edit(element.dataset.dir);
    return;
  }
  if (action === 'hd-alias-edit') {
    openVolumeAliasEditor(element);
    return;
  }
  if (action === 'hd-alias-save') {
    const rowEl = element.closest('tr.hd-alias-row');
    await saveVolumeAlias(element.dataset.path || '', rowEl?.querySelector('#hdAliasInput')?.value ?? '', element.dataset.kind || rowEl?.dataset.aliasKind || 'volume');
    return;
  }
  if (action === 'hd-alias-cancel') {
    await render(current());
    return;
  }
  if (action === 'hd-serial-edit') {
    openManualSerialEditor(element);
    return;
  }
  if (action === 'hd-serial-save') {
    const rowEl = element.closest('tr.hd-serial-row');
    await saveManualDiskSerial(element.dataset.path || '', rowEl?.querySelector('#hdSerialInput')?.value ?? '');
    return;
  }
  if (action === 'hd-serial-clear') {
    await saveManualDiskSerial(element.dataset.path || '', '');
    return;
  }
  if (action === 'hd-serial-cancel') {
    await render(current());
    return;
  }
  if (action.startsWith('trash-')) {
    await handleTrashAction(action, element, event);
    // 全选后把每个目录都算上体积，但排队逐个跑。
    if (action === 'trash-all' && element.checked) requestDirSizeForAllDirs();
    return;
  }
  if (action === 'selection-add-files') {
    await addSelectedToFileList();
    return;
  }
  if (action === 'selection-add-dirs') {
    addSelectedToDirList();
    return;
  }
  if (action === 'selection-archive') {
    await archiveSelectedItems(element);
    return;
  }
  if (action === 'selection-ufs') {
    await addSelectedToUfs(element);
    return;
  }
  // 批量「免 hash」：只 stat 不读内容，节点标待补算；目录本来就不算 hash，行为与 +UFS 相同。
  if (action === 'selection-ufs-nohash') {
    await addSelectedToUfs(element, { hash: false });
    return;
  }
  if (action === 'copy-ufs-pick') {
    event.preventDefault();
    event.stopPropagation();
    await openUfsCopyPickerForForm();
    return;
  }
  if (action === 'ufs-dir-copies') {
    event.preventDefault();
    event.stopPropagation();
    await openUfsDirCopies();
    return;
  }
  if (action === 'open-volume') {
    event.preventDefault();
    event.stopPropagation();
    const volumeId = String(element.dataset.volume || '').trim();
    if (volumeId) navigate({ kind: 'hd', path: volumePath(volumeId) });
    return;
  }
  if (action === 'open-ufs-ref') {
    event.preventDefault();
    event.stopPropagation();
    const bundlePath = String(element.dataset.path || '');
    if (bundlePath) navigate({ kind: 'ufs-tree', path: bundlePath });
    return;
  }
  if (action === 'ufs-backfill-archive') {
    await backfillArchiveTags(element.dataset.year || '');
    return;
  }
  if (action === 'selection-tag-add') {
    await tagSelectedItems();
    return;
  }
  if (action === 'selection-clear') {
    clearSelection();
    return;
  }
  if (action === 'manifest-clear') {
    const dirSelNow = selectionStore.get('dirs');
    const fileSelNow = selectionStore.get('files');
    const dirCount = (dirSelNow.dirs || []).length;
    const fileCount = (fileSelNow.dirs || []).length + (fileSelNow.files || []).length;
    if (!dirCount && !fileCount) {
      status('当前没有目录清单或文件列表选择');
      return;
    }
    const message = `清空 ${dirCount} 个目录清单目录和 ${fileCount} 个文件列表项？`;
    if (typeof window.confirm === 'function' && !window.confirm(message)) return;
    selectionStore.set('dirs', { ...dirSelNow, dirs: [] });
    selectionStore.set('files', { ...fileSelNow, dirs: [], files: [] });
    status(`已清空目录清单和文件列表选择（${dirCount} 个目录 / ${fileCount} 个文件列表项）`);
    return;
  }
  if (action === 'manifest-remove') {
    const kind = element.dataset.kind;
    const path = element.dataset.path;
    if (kind === 'dir') {
      selectionStore.set('dirs', removeDirSelection(selectionStore.get('dirs'), path));
      status(`已从目录清单移出：${path}`);
    } else if (element.dataset.itemDir === '1') {
      selectionStore.set('files', removeFileDirSelection(selectionStore.get('files'), path));
      status(`已从文件列表移出：${path}`);
    } else {
      selectionStore.set('files', removePickedFile(selectionStore.get('files'), path));
      status(`已从文件列表移出：${path}`);
    }
    return;
  }
  if (action === 'row-menu') {
    openRowMenu(element);
    return;
  }
  if (action === 'hidden-dirs') {
    openHiddenDirsModal();
    return;
  }
  if (action === 'hidden-show-all') {
    showHiddenItems = !showHiddenItems;
    await render(current());
    status(showHiddenItems ? '本次浏览显示所有隐藏项' : '隐藏项已重新收起');
    return;
  }
  if (action === 'hidden-toggle') {
    const name = element.dataset.name || '';
    if (isHiddenDirName(name)) {
      removeHiddenDirName(name);
      status(`已恢复显示：${name}`);
    } else {
      addHiddenDirName(name);
      status(`已隐藏目录：${name}`);
    }
    await render(current());
    return;
  }
  if (action === 'row-menu-select') {
    const box = rowMenuHost?.querySelector('.trash-check');
    if (box) {
      box.click(); // 触发原有 trash-check 分支，保持批量选择集同步
      element.textContent = box.checked ? '✓ 已选中 · 点此取消' : '选中这个条目';
    }
    return;
  }
  if (action === 'sort-size') {
    await cycleSizeSort();
    return;
  }
  if (action === 'sort-mtime') {
    await cycleMtimeSort();
    return;
  }
  if (action === 'fl-add') {
    const item = {
      path: element.dataset.path,
      name: element.dataset.name,
      size: Number(element.dataset.size) || 0,
      mtime: Number(element.dataset.mtime) || 0,
      dir: element.dataset.dir === '1',
    };
    if (item.dir) await addFileListDir(item.path);
    else addPickedFromItem(item);
    return;
  }
  if (action === 'dl-add') {
    openDirListForItem({ path: element.dataset.path, name: element.dataset.name });
    return;
  }
  if (action === 'cr-add') {
    openCopyRefForItem({ path: element.dataset.path, name: element.dataset.name });
    return;
  }
  if (action === 'file-detail') {
    navigate({
      kind: 'file-detail',
      path: element.dataset.path,
      name: element.dataset.name || winBasename(element.dataset.path),
      dir: /[:\\/]/.test(element.dataset.dir || '') ? element.dataset.dir : winDirname(element.dataset.path),
      size: Number(element.dataset.size) || 0,
      mtime: Number(element.dataset.mtime) || 0,
    });
    return;
  }
  if (action === 'ex-open') {
    const path = element.dataset.path;
    try {
      const result = await openPathInExplorer(path);
      status(result.kind === 'dir'
        ? `已在资源管理器打开 ${result.path}`
        : `已在资源管理器中定位 ${result.path}`);
    } catch (err) {
      status(`打开资源管理器失败：${err.message}`, true);
    }
    return;
  }
  const target = current();
  const dir = target.kind === 'dir' ? target.path : (target.dir || target.zipDir);
  try {
    if (action === 'hd') {
      navigate({ kind: 'hd', path: element.dataset.path || '' });
    } else if (action === 'hd-open') {
      // 卷行：本机卷直达本地目录，清单卷进只读树。
      const localPath = element.dataset.localPath || '';
      navigate(localPath ? { kind: 'dir', path: localPath } : { kind: 'hd', path: element.dataset.path || '' });
    } else if (action === 'hd-part-detail') {
      navigate({ kind: 'hd', path: element.dataset.path || '' });
    } else if (action === 'hd-tree') {
      // 本地卷也能从「只读结构」进数据组里的 struct / file-list 浏览，不被本地路径挡住。
      navigate({ kind: 'hd', path: element.dataset.path || '' });
    } else if (action === 'hd-part') {
      // 逻辑分区主点击：本机 → 本地盘符；非本机单卷 → 该卷目录树；多卷/无卷 → 分区详情。
      const localPath = element.dataset.localPath || '';
      if (localPath) { navigate({ kind: 'dir', path: localPath }); return; }
      const letter = String(element.dataset.letter || '').toUpperCase();
      const hostLocal = element.dataset.hostLocal === '1';
      let resumedLocal = '';
      if (hostLocal && /^[A-Z]$/.test(letter)) {
        const cached = localHostCache.value;
        // 主机就是本机时盘符必定指本机盘；已缓存的卷清单里没有该盘符 → 现在拔掉了，退回只读视图。
        if (!cached) resumedLocal = `${letter}:\\`;
        else if (cached.volumes?.[letter]) resumedLocal = `${letter}:\\`;
      }
      if (resumedLocal) { navigate({ kind: 'dir', path: resumedLocal }); return; }
      const single = element.dataset.singlePath || '';
      navigate({ kind: 'hd', path: single || element.dataset.path || '' });
    } else if (action === 'hd-reload') {
      await loadHostDisksDoc({ force: true });
      await render(current());
    } else if (action === 'hd-restore') {
      // 数据组里的文档被别的端按墓碑删掉：用本机缓存重建，不必再等十几秒的 RS 遥测。
      const info = await restoreHostDisksFromCache();
      status(`已用 ${new Date(info.at).toLocaleString()} 的缓存写回 · ${info.volumes} 卷 / ${info.hosts} 主机`);
      await loadHostDisksDoc({ force: true });
      await render(current());
    } else if (action === 'drive' || action === 'dir') {
      navigate({ kind: 'dir', path: element.dataset.path });
    } else if (action === 'net-index') {
      // 网盘卡片的主入口：远端索引（副本账上的目录树），不是本地缓存目录。
      const dir = String(element.dataset.dir || '').trim();
      if (!dir) { status('这张卡片没带上网盘登记名，刷新页面后再点', true); return; }
      navigate({ kind: 'net-index', dir, path: dir });
    } else if (action === 'net-index-cache') {
      const cachePath = element.dataset.path || '';
      if (cachePath) navigate({ kind: 'dir', path: cachePath });
    } else if (action === 'net-index-refresh') {
      await render(current());
    } else if (action === 'crumb') {
      const crumbTarget = crumbTargets[Number(element.dataset.index)];
      if (crumbTarget) navigate(crumbTarget);
    } else if (action === 'zip') {
      await openZipFile(element.dataset.path, element.dataset.name, dir);
    } else if (action === 'file') {
      await previewFile(element.dataset.path, element.dataset.name, dir);
    } else if (action === 'zip-entry') {
      const id = element.dataset.id;
      navigate({ ...target, current: zipToUrl(id, element.dataset.path) });
    } else if (action === 'view') {
      viewMode = element.dataset.view === 'thumbs' ? 'thumbs' : 'list';
      syncLocation(false);
      render(current());
    } else if (action === 'zip-view') {
      const base = `/zip/${target.id}/`;
      navigate({ ...target, current: element.dataset.view === 'thumbs' ? `${base}?view=thumbs` : base });
    } else if (action === 'zip-root') {
      navigate({ ...target, current: `/zip/${element.dataset.id}/` });
    } else if (action === 'viewer-home') {
      if (target.kind === 'zip') navigate({ ...target, current: `/zip/${target.id}/` });
      else if (target.dir) navigate({ kind: 'dir', path: target.dir });
    } else if (action === 'viewer-new') {
      window.open(element.dataset.url, '_blank');
    }
  } catch (err) {
    showError(err);
  }
});

document.addEventListener('change', (event) => {
  if (event.target?.id === 'hdVirtualHideNoDisk') {
    writeHideNoDisk(event.target.checked);
    render(current()).catch(showError);
    return;
  }
  const box = event.target.closest?.('.trash-check');
  if (!box || !box.checked || box.dataset.dir !== 'true') return;
  requestDirSize(box.dataset.path, box.dataset.name, true);
});

$('back').addEventListener('click', () => {
  if (!$('back').disabled) history.back();
});

$('forward').addEventListener('click', () => {
  if (!$('forward').disabled) history.forward();
});

$('refresh').addEventListener('click', () => render(current()));

$('encoding')?.addEventListener('change', () => {
  syncLocation(false);
  status('文件名编码设置将在下次打开压缩包时生效');
});

window.addEventListener('popstate', async (event) => {
  const snap = decodeLocation(location.hash);
  viewMode = snap?.view === 'thumbs' ? 'thumbs' : 'list';
  applyEncoding(snap?.enc);
  const saved = event.state;
  state.index = Number(saved?.index) || 0;
  // 后退时不能缩小已知的最大深度，否则「前进」会被误禁用
  state.depth = Math.max(state.depth, Number(saved?.depth) || 0, state.index);
  const target = (saved && saved.sig === location.hash && saved.target)
    ? saved.target
    : await buildTarget(snap?.t);
  state.target = target;
  syncLocation(false);
  updateNavButtons();
  render(target);
});

// 手动把别处复制来的位置粘到地址栏时，也要跟着切过去
window.addEventListener('hashchange', () => {
  if (history.state?.sig === location.hash) return;
  restore().catch(showError);
});

// 选择草稿只在本机：不进同步组（data-model-v2 §10 D1-A）。
// 历史上的数据组 /selection.json 由 adoptLegacySelection() 搬一次再删掉；
// 副本记录早已独立到 /copies，这里不再读 selection 的 copies 段。
const selectionStore = createSelectionStore({
  localOnly: true,
  readFs: () => getDataGroupFs(),
  onChange: () => {
    refreshManifestBadges();
    refreshCopyBadges();
  },
});
selectionStore.init()
  .then(() => {
    refreshManifestBadges();
    refreshCopyBadges();
    void refreshCopyView();
    void adoptLegacySelection();
  })
  .catch((err) => console.warn('selection store unavailable', err));

// 迁移：数据组 /selection.json → 本机草稿，成功后删旧文件；顺带删配置仓里早年那份副本引用。
async function adoptLegacySelection() {
  let result = null;
  try {
    result = await selectionStore.adoptLegacyFile();
  } catch (err) {
    console.warn('selection migration failed', err);
    return;
  }
  if (!result?.consumed) {
    if (result?.reason === 'no-fs') {
      // 数据组晚就绪时补一次，别把「fs 没好」当成「没有旧文件」。
      const fs = await waitForDataGroupFs(15000).catch(() => null);
      if (!fs) return;
      try { result = await selectionStore.adoptLegacyFile(); } catch { return; }
      if (!result?.consumed) return;
    } else {
      return;
    }
  }
  const fs = getDataGroupFs();
  if (fs && typeof fs.unlink === 'function') {
    try {
      await fs.unlink(DATA_PATH);
      const group = await getActiveDataGroup();
      if (group && typeof group.flush === 'function') await group.flush();
    } catch (err) {
      console.warn('删除旧 /selection.json 失败', err);
    }
  }
  await migrateLegacyCopyRefs();
  status(result.adopted
    ? `选择草稿已转为本机存储（迁移 ${result.adopted} 组），旧的 /selection.json 已清理`
    : '选择草稿已转为本机存储，旧的 /selection.json 已清理');
}

// 配置仓比数据组晚就绪时，补一次旧副本文件的清理。
onConfigRepo(() => void migrateLegacyCopyRefs());

initAnnotations({
  navigate, openZipBookmark, status,
  openTagView: () => navigate({ kind: 'tags', tags: [], mode: 'and' }),
  // 收藏（含多标签页同步过来的变更）一变，就把 v2 清单重导一次。
  onMutate: () => {
    dirTagAnnoData = null; // 行上自定义标签的缓存跟着失效，下次渲染/刷新重取
    scheduleSync();
  },
}).catch((err) => {
  console.warn('annotations store unavailable', err);
});

// 分层存储看板：只读，点顶部「分层」进入；不自带定时器，必须人工刷新。
initTierDashboard({ navigate, status, api });

// 网盘「远端索引」：拿副本账建远端目录树，不发远程请求。
initNetIndex({ navigate, status, api });

initManifestSync({
  getSnapshot: () => getAnnotationStore()?.snapshot() || null,
  getFileSelection: () => selectionStore.get('files'),
  getCopyRefs: () => copyViewState(),
});

let confirmWaiter = null;

function settleConfirm(value) {
  const waiter = confirmWaiter;
  confirmWaiter = null;
  const modal = document.getElementById('confirmModal');
  if (modal) modal.classList.add('hidden');
  if (waiter) waiter(value);
}

/** 页面内确认框：内嵌预览里 window.confirm 不渲染会卡死，发布等操作统一走这里。 */
function confirmDialog(message, options = {}) {
  let modal = document.getElementById('confirmModal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'confirmModal';
    modal.className = 'modal hidden';
    modal.innerHTML = `<div class="modal-card">
      <div class="modal-head"><h2>${esc(options.title || '确认操作')}</h2>
        <button type="button" class="modal-x" data-confirm="cancel" data-confirm-x="1" aria-label="取消">×</button></div>
      <p data-confirm-message style="white-space:pre-wrap;max-height:50vh;overflow:auto"></p>
      <div class="modal-actions">
        <button type="button" data-confirm="cancel">取消</button>
        <button type="button" class="primary" data-confirm="ok">确定</button>
      </div>
    </div>`;
    document.body.appendChild(modal);
    modal.addEventListener('click', (event) => {
      const hit = event.target.closest('[data-confirm]');
      if (hit) { settleConfirm(hit.dataset.confirm === 'ok'); return; }
      if (event.target === modal) settleConfirm(false);
    });
    document.addEventListener('keydown', (event) => {
      if (modal.classList.contains('hidden') || event.key !== 'Escape') return;
      event.preventDefault();
      settleConfirm(false);
    });
  }
  modal.querySelector('[data-confirm-message]').textContent = String(message || '');
  modal.querySelector('[data-confirm="ok"]').textContent = options.okText || '确定';
  modal.querySelectorAll('[data-confirm="cancel"]').forEach((el) => {
    if (el.tagName === 'BUTTON' && !el.hasAttribute('data-confirm-x')) el.textContent = options.cancelText || '取消';
  });
  modal.classList.remove('hidden');
  return new Promise((resolve) => { confirmWaiter = resolve; });
}

if (window.ZB) window.ZB.confirmDialog = confirmDialog;

installPublisherCommand();
// 副本的唯一事实源是数据组 /copies：发布器写完直接派发事件，界面按记录重建徽标。
initCopyView({
  api,
  onChange: () => {
    refreshCopyBadges();
  },
});
// 选择集里的副本引用一变就同步给副本视图：不然「+ 副本」保存后要刷新页面才看得到徽标。
initUfsCopyPicker({
  getFs: () => getDataGroupFs(),
  readLocalFiles: async (dir) => {
    const data = await api(`/api/list?path=${encodeURIComponent(dir)}`);
    return (Array.isArray(data?.items) ? data.items : []).filter((item) => !item.dir && item.path);
  },
});
window.addEventListener('zb:copies-change', () => {
  void refreshCopyView();
});

// 历史副本回填（一次性工具）：注入 IO 依赖 + 暴露手动入口 + URL 参数自动跑。
// ?backfill=dry  只读生成报告；?backfill=write 真写 /copies。用后请去掉 URL 参数。
async function readUfsBundlesForBackfill() {
  const fs = getDataGroupFs();
  if (!fs) return [];
  const bundles = [];
  const years = await listUfsBundleYears(fs).catch(() => []);
  for (const row of years) {
    const listed = await listUfsBundles(fs, row.year).catch(() => ({ bundles: [] }));
    for (const meta of listed.bundles || []) {
      const bundle = await readUfsBundle(fs, meta.bundlePath).catch(() => null);
      if (bundle?.meta?.id && Array.isArray(bundle.nodes)) bundles.push(bundle);
    }
  }
  return bundles;
}
configureBackfillIO({
  getConnectedFs,
  getDataGroupFs,
  // 分享链接现在在数据组 /selection.json，不在配置组 /file-copy-refs。
  getLegacyRefs: () => selectionStore.get('copies'),
  readPublishHistory,
  readAllCopyRecords,
  appendCopyRecords,
  volumeLetters: ufsVolumeLetters,
  readUfsBundles: readUfsBundlesForBackfill,
  sanitizeCopyRefs,
  api,
});
async function backfillCopies(dryRun = true) {
  try { document.title = 'BACKFILL: running'; } catch { /* ignore */ }
  const plan = await runBackfill({ dryRun });
  showBackfillReport(plan, dryRun);
  if (!dryRun && plan.written > 0) {
    window.dispatchEvent(new CustomEvent('zb:copies-change', { detail: { backfill: true } }));
  }
  return plan;
}
if (window.ZB) window.ZB.backfillCopies = backfillCopies;
try {
  const backfillMode = new URLSearchParams(location.search).get('backfill');
  if (backfillMode === 'dry' || backfillMode === 'write') {
    document.title = 'BACKFILL: starting';
    const run = () => backfillCopies(backfillMode === 'dry')
      .catch((err) => showBackfillReport({ records: [], skipped: [], duplicates: [], written: 0, writeErrors: [], error: String(err?.message || err) }, false));
    const fs = waitForDataGroupFs(30000);
    if (typeof fs?.then === 'function') void fs.then(run, run);
    else void Promise.resolve(fs).then(run);
  }
} catch (err) {
  console.warn('backfill trigger failed', err);
  showBackfillReport({ records: [], skipped: [], duplicates: [], written: 0, writeErrors: [], error: `trigger: ${err?.message || err}` }, false);
}

const driveCache = initDriveCache({ api, status });
initManifestVolumeImport({ api, status });
initHostDisksPanel({ status });
// 顶栏「主机磁盘」进的是独立页（原弹窗）；入口路由归 app，面板模块自己不再绑这个按钮。
$('hostDiskBtn')?.addEventListener('click', () => navigate({ kind: 'host-panel' }));
// 主机磁盘管理页顶部「打开完整面板」走事件，避免面板模块反向依赖路由。
window.addEventListener('zb:open-host-panel', () => navigate({ kind: 'host-panel' }));

// 预热本机卷身份：/api/hostinfo 要跑 PowerShell + 逐个盘 vol，先取一次，打开「此电脑」时卷 ID 直接就有。
void localHostInfoFor().then(() => {
  // 标签视图的副本徽标要用这份映射把卷内相对路径换成本机路径；先画出来的行这里补一次。
  if (current()?.kind === 'tags') paintTagList();
});

// 文本选择保护按需加载：未重启的旧服务没有该模块白名单时也不影响主程序。
import('./text-selection-guard.js')
  .then((m) => m.installTextSelectionGuard())
  .catch((err) => console.warn('text selection guard unavailable', err));

// 网盘登记增删后，磁盘列表里的「网络存储」卡片要立即跟着变。
window.addEventListener('zb:drive-cache-change', () => {
  if (current().kind === 'drives') render(current());
});

// 主机磁盘面板写回后，此电脑的虚拟挂载点 / 当前虚拟视图立即刷新。
window.addEventListener('zb:host-disks-change', () => {
  // 数据组连上/同步完成后，副本记录与标签从组内文件重读；选择草稿只在本机，
  // reload() 只重读 localStorage，不碰同步组。
  void selectionStore.reload().then(() => migrateLegacyCopyRefs()).catch(() => {});
  void refreshCopyView();
  void loadHiddenDirsFromDataGroup();
  const kind = current().kind;
  if (kind === 'drives' || kind === 'hd') render(current());
  // 标签视图的副本徽标要盘符映射才能把卷内相对路径换成 C:\…；映射就绪后重画一次。
  if (kind === 'tags') paintTagList();
  // hostInfo 是异步预热的：UFS 树首帧可能拿不到完整盘符映射，副本槽因此空缺。
  // 就绪后只更新映射并重绘列表体，保留展开/过滤/勾选状态。
  if (kind === 'ufs-tree' && ufsTreeView) {
    void ufsVolumeLetters().then((letters) => {
      ufsTreeView.letters = letters;
      renderUfsTreeBody();
    }).catch(() => {});
  }
});

// 标签数据从数据组重读后，标签视图用新快照重画，不能停留在首帧的空状态。
window.addEventListener('zb:annotations-change', () => {
  if (current().kind === 'tags') render(current()).catch(() => {});
});

initManifestBuilder({
  api,
  status,
  store: selectionStore,
  saveCopyRefRecord,
  removeCopyRefRecord,
  getSnapshot: () => getAnnotationStore()?.snapshot() || null,
  getCurrentDir: () => {
    const target = current();
    return target.kind === 'dir' ? target.path : (target.dir || target.zipDir || '');
  },
});

initTrash({
  api,
  getDir: () => (current().kind === 'dir' ? current().path : ''),
  refresh: () => render(current()),
  status,
});

let prevVaultUnlocked = false;
initVault((snap) => {
  const btn = $('vaultBtn');
  if (!btn) return;
  if (snap.hasVault && !snap.locked) {
    btn.textContent = `密码库·已解锁`;
    btn.title = `密码库已解锁 · 共 ${snap.entries.length} 条（15 分钟或切后台后自动锁定）`;
  } else {
    btn.textContent = '密码库';
    btn.title = '打开密码库（KeePass 格式）';
  }
  // 解锁/锁定状态变化时，刷新当前目录或压缩包的封面（带/不带 vsid），让记录的密码即时生效或退出。
  const unlocked = snap.hasVault && !snap.locked;
  if (unlocked !== prevVaultUnlocked) {
    prevVaultUnlocked = unlocked;
    const t = current();
    if (t.kind === 'dir' || t.kind === 'zip') render(t);
  }
}).catch((err) => console.warn('vault init failed', err));

$('vaultBtn').addEventListener('click', () => openVault());

$('defPwBtn').addEventListener('click', () => openDefaultPasswordModal());

function applyHostUi() {
  const title = HOST.siteTitle || '文件浏览器';
  const brand = $('brandTitle');
  if (brand) brand.textContent = title;
  if (!location.hash) document.title = title;

  const encodingLabel = $('encoding')?.closest('label');
  if (encodingLabel && !FEATURES.encoding) encodingLabel.classList.add('hidden');

  const loginBtn = $('loginBtn');
  if (loginBtn) {
    // 已有登录态时（OpenList 在 index 注入 user）不再显示登录入口。
    loginBtn.classList.toggle('hidden', !FEATURES.login || !!HOST.user);
    if (HOST.user) loginBtn.title = `已登录：${HOST.user}`;
  }
  const adminBtn = $('adminBtn');
  if (adminBtn) adminBtn.classList.toggle('hidden', !FEATURES.admin);

  const bindHint = $('bindHint');
  if (bindHint) bindHint.textContent = HOST.user || '';
  const desc = $('statusDesc');
  if (desc) desc.textContent = LABELS.trashStatus || '浏览 · ';

  const warning = document.querySelector('#trashModal .trash-warning');
  if (warning && LABELS.trashWarning) warning.textContent = LABELS.trashWarning;
  const note = document.querySelector('#trashModal .modal-note');
  if (note && LABELS.trashNote) note.textContent = LABELS.trashNote;
  const confirm = $('trashConfirm');
  if (confirm && LABELS.trashAction) confirm.textContent = LABELS.trashAction;
}

applyHostUi();

$('loginBtn')?.addEventListener('click', () => showLogin(''));
$('loginClose')?.addEventListener('click', hideLogin);
$('loginCancel')?.addEventListener('click', hideLogin);
$('loginSubmit')?.addEventListener('click', () => { submitLogin().catch(() => {}); });
['loginUser', 'loginPass'].forEach((id) => {
  $(id)?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      submitLogin().catch(() => {});
    }
  });
});
$('adminBtn')?.addEventListener('click', () => {
  // 管理后台挂在站点根，不在宿主前缀之下。
  const root = String(BASE || '').replace(/\/zb$/, '');
  window.open(`${root || ''}/@manage`, '_blank', 'noopener');
});

restore().catch(showError);


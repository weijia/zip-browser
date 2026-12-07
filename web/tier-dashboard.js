// 分层存储状态看板（只读）的 IO 与挂载层。
//
// 所有数字都从「已经在同步组里的结构」现算：ufs 节点快照 + ufs-tags + copies + /api/hostinfo。
// 不写任何新文件、不发写请求、不缓存结论 —— 刷新一次就是一次重新评估。
// 算不出来就明说「降级」，绝不用 0 冒充「一切正常」。
//
// 分工：tier-model 负责算（纯函数），tier-view 负责拼 HTML（纯字符串），本文件只负责取数与挂载。

import { getDataGroupFs, getConnectedFs } from './manifest-sync.js';
import { listBundleYears, listBundles, readBundle } from './ufs-store.js';
import { readUfsTags } from './tags-sharded.js';
import { readCopyRecordsFromGroups, buildCopyIndex, TIER_ROOT_DIRNAME } from './copy-store.js';
import { readCopiesAll } from './copies-lookup.js';
import { hostDisksCachedDoc } from './host-disks-panel.js';
import { createDeviceRegistryStore } from './device-registry-store.js';
import { composeTierView, resolveNodeTags, fileKeyForNode, matrixModel, subtreeGroups, layoutModel, volumeAbsolutePath } from './tier-model.js';
import {
  runCopyAction,
  runCopyGroup,
  runCopySubtree,
  buildDraftConfig,
  writeTierConfig,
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
  runDropDisk,
  runRebalanceDisk,
  runMigrateDir,
  runReconcileDisk,
} from './tier-actions.js';
import { renderTierHtml, tierSidebarHtml, tierBlocks, layoutHtml, esc, when, formatBytes, TIER_CONFIG_PATH, TIER_CONFIG_LEGACY_PATH } from './tier-view.js';
import { describeMove, describeMoves } from './tier-placement.js';
import {
  patchTierStage,
  syncDirRows as applyDirRows,
  syncRuleCells as applyRuleCells,
  createDirState,
  TIER_BLOCK_ORDER,
} from './tier-dom.js';

const CONFIG_FALLBACKS = [TIER_CONFIG_PATH, TIER_CONFIG_LEGACY_PATH];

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

export function initTierDashboard(options = {}) {
  hooks = options;
  document.getElementById('tierBtn')?.addEventListener('click', () => {
    if (typeof hooks.navigate === 'function') hooks.navigate({ kind: 'tier', path: '/' });
  });
  // 一次性委托：stage 每次渲染都会换内容，但 stage 元素本身不变。
  document.addEventListener('click', (event) => {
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
    const dirToggle = event.target?.closest?.('[data-action="tier-dir-toggle"]');
    if (dirToggle) {
      event.preventDefault();
      toggleDirRow(dirToggle);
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
    const retireDirButton = event.target?.closest?.('[data-action="tier-retire-dir"]');
    if (retireDirButton) {
      event.preventDefault();
      runSingleRetireDir(retireDirButton).catch((error) => {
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
  if (!confirmDestructive(`退役 ${letter}: 上的整棵 ${dir}？\n\n这棵树里 ${files} 个文件分别送进回收站（可还原），腾空的目录一并摘掉；归档层的副本一份不动。`)) return;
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
    const written = await writeTierConfig(config);
    if (typeof hooks.status === 'function') hooks.status(`已写入 ${written}：${notes.join('；')}`);
    // 写完立刻重算：能算出动作就直接列出来，算不出来（层位留空）也会说明原因。
    lastRawConfig = config;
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

/** 点一下层位按钮：改 tiers[].disks → 立刻写回数据组 → 重算。 */
async function toggleDisk(chip) {
  if (chip.dataset.running === '1') return;
  const tier = chip.dataset.tier;
  const volumeId = chip.dataset.volume;
  const wantOn = chip.dataset.on !== '1';
  if (!lastRawConfig) {
    if (typeof hooks.status === 'function') hooks.status('还没有配置，先点「生成草稿配置」', true);
    return;
  }
  chip.dataset.running = '1';
  chip.disabled = true;
  try {
    const { config, changed } = toggleTierDisk(lastRawConfig, tier, volumeId, wantOn);
    if (!changed) {
      if (typeof hooks.status === 'function') hooks.status('这一层已经就是这个状态了');
      return;
    }
    await writeTierConfig(config);
    if (typeof hooks.status === 'function') hooks.status(`${tier} ${wantOn ? '挂上' : '摘掉'} ${volumeId}：已写回配置`);
    lastRawConfig = config;
    // 层位只改配置，事实没变：就地重算，不重扫 ufs，也不重建整个页面。
    const view = await refreshInPlace({ config, message: `${tier} ${wantOn ? '挂上' : '摘掉'} ${volumeId}，已写回配置` });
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
  const before = queueStats(cache);
  await writeTierConfig(config);
  lastRawConfig = config;
  // 只换了配置：复用上次读到的事实重算，整页不动，改完只看见这一块和状态栏变了。
  let view = await refreshInPlace({ config });
  if (!view) {
    cache = null;
    await renderTierDashboard({ rawConfig: config });
    view = cache;
  }
  const after = queueStats(view);
  if (typeof hooks.status === 'function') {
    hooks.status(`${message}：队列 ${before.rows} → ${after.rows} 条，待写 ${formatBytes(before.bytes)} → ${formatBytes(after.bytes)}`);
  }
  flash(`已保存 · ${message} · 队列 ${before.rows} → ${after.rows} 条，待写 ${formatBytes(before.bytes)} → ${formatBytes(after.bytes)}`);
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
async function probeCopyExistence(records, hostInfo, { maxDirs = 300 } = {}) {
  const existence = new Map();
  const letterByVolume = new Map();
  for (const [letter, volumeId] of Object.entries(hostInfo?.volumes || {})) {
    if (volumeId) letterByVolume.set(String(volumeId).replace(/^vol:/i, '').toLowerCase(), letter);
  }
  const groups = new Map();
  const roots = new Set();
  for (const record of records) {
    if (!record || record.status !== 'active' || !record.remotePath) continue;
    const bare = String(record.targetId || '').replace(/^vol:/i, '').toLowerCase();
    const letter = letterByVolume.get(bare);
    if (!letter) {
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
  if (!groups.size) return existence;
  try {
    await hooks.api('/api/fs/allow', { method: 'POST', body: JSON.stringify({ paths: [...roots] }) });
  } catch {
    // 放行失败下面会逐目录报错，全部落 unknown，不动任何判断。
  }
  const dirs = [...groups.values()].slice(0, maxDirs);
  const listing = new Map();
  await Promise.allSettled(dirs.map(async (group) => {
    try {
      const res = await hooks.api(`/api/list?path=${encodeURIComponent(group.dir)}`);
      listing.set(group.dir.toLowerCase(), Array.isArray(res?.items) ? res.items : null);
    } catch {
      listing.set(group.dir.toLowerCase(), null);
    }
  }));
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
async function probeSourceExistence(rows, { maxDirs = 300 } = {}) {
  const existence = new Map();
  const groups = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const key = String(row?.fileKey || '');
    if (!key) continue;
    const abs = String(row?.path || '');
    const cut = abs.lastIndexOf('\\');
    if (!abs || cut <= 2) {
      existence.set(key, 'unknown');
      continue;
    }
    const dir = abs.slice(0, cut);
    const groupKey = dir.toLowerCase();
    if (!groups.has(groupKey)) groups.set(groupKey, { dir, items: [] });
    groups.get(groupKey).items.push({ id: key, name: abs.slice(cut + 1), size: row.size });
  }
  if (!groups.size) return existence;
  const dirs = [...groups.values()].slice(0, maxDirs);
  try {
    await hooks.api('/api/fs/allow', { method: 'POST', body: JSON.stringify({ paths: dirs.map((group) => group.dir) }) });
  } catch {
    // 放行失败下面会逐目录报错，全部落 unknown，不动任何判断。
  }
  const listing = new Map();
  await Promise.allSettled(dirs.map(async (group) => {
    try {
      const res = await hooks.api(`/api/list?path=${encodeURIComponent(group.dir)}`);
      listing.set(group.dir.toLowerCase(), Array.isArray(res?.items) ? res.items : null);
    } catch {
      listing.set(group.dir.toLowerCase(), null);
    }
  }));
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

async function loadSnapshot({ configOverride = null } = {}) {
  const degraded = [];
  const connected = getConnectedFs();
  const fs = getDataGroupFs();

  let rawConfig = configOverride;
  if (!connected?.fp) {
    degraded.push('数据同步组未就绪，读不到配置与副本事实');
  } else if (!rawConfig) {
    rawConfig = await readRawConfigBestEffort(degraded);
  }

  const files = [];
  const bundles = [];
  if (!fs) {
    degraded.push('数据同步组文件系统未就绪，读不到 ufs 快照');
  } else {
    try {
      for (const row of await listBundleYears(fs)) {
        const listed = await listBundles(fs, row.year);
        for (const bundle of listed.bundles || []) {
          const read = await readBundle(fs, bundle.bundlePath).catch(() => null);
          if (!read?.meta) {
            degraded.push(`bundle 读不出来：${bundle.bundlePath || bundle.id}`);
            continue;
          }
          const tags = connected?.fp ? await readUfsTags(connected, read.meta.id).catch(() => new Map()) : new Map();
          let count = 0;
          for (const node of read.nodes || []) {
            if (node?.type !== 'file') continue;
            count += 1;
            const rel = String(node.rel || '');
            const fileKey = fileKeyForNode(read.meta, rel);
            if (!fileKey) continue;
            const hash = String(node.hash || '');
            files.push({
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
          bundles.push({ id: read.meta.id, files: count, partial: read.meta?.summary?.partial === true });
        }
      }
    } catch (error) {
      degraded.push(`扫描 ufs 快照失败：${error?.message || error}`);
    }
  }

  let copyIndex = null;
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
  }

  let hostInfo = null;
  if (typeof hooks.api === 'function') {
    try {
      hostInfo = await hooks.api('/api/hostinfo');
    } catch (error) {
      degraded.push(`取 /api/hostinfo 失败：${error?.message || error}`);
    }
  }
  if (!hostInfo) {
    const cached = hostDisksCachedDoc();
    const doc = cached?.doc;
    if (doc?.localHost?.volumes) {
      const volumes = { ...doc.localHost.volumes };
      const byId = new Map((doc.volumes || []).map((volume) => [volume.volumeId, volume]));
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
      hostInfo = { volumes, volumeUsage, source: '主机磁盘面板缓存' };
      degraded.push(`/api/hostinfo 不可用，水位与在线状态取自 ${when(cached.at)} 的面板缓存`);
    }
  }

  // 身份注册表：谁是谁、哪块盘属于哪台机。读合并后的全部分片，只读不写。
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

  lastHostInfo = hostInfo;
  lastRawConfig = rawConfig;
  // 落点结构最后读：它依赖 hostInfo 的「卷 → 盘符」才知道每块层盘的根路径。
  const layouts = await loadTierLayouts({ rawConfig, hostInfo });
  degraded.push(...layouts.degraded);
  // 冗余副本要先知道「这一份到底还在不在盘上」，否则账上多一份就会去撤一份真的。
  let redundancyExistence = null;
  if (copyIndex?.byId instanceof Map) {
    try {
      redundancyExistence = await probeCopyExistence([...copyIndex.byId.values()], hostInfo);
    } catch (error) {
      degraded.push(`核对副本是否还在盘上失败：${error?.message || error}（冗余判断只算账面，不给撤）`);
    }
  }
  // 原版也要核：不核的话，源在不在全凭 bundle 一句话，删了源系统还当它在。
  // 只核候选——先按账面算一遍，拿到「错层原版」那几条的源绝对路径，再去盘上逐个核；
  // 全部 800+ 文件的父目录都 list 一遍又慢又会把服务压住，真需要判断的只有这一小撮。
  let sourceExistence = null;
  try {
    const preview = buildView({ rawConfig, files, bundles, copyIndex, hostInfo, identity, degraded, layoutByLetter: layouts.byLetter, redundancyExistence, sourceExistence: null });
    const candidates = preview.redundancy?.retire || [];
    if (candidates.length) sourceExistence = await probeSourceExistence(candidates);
  } catch (error) {
    degraded.push(`核对原版是否还在源盘失败：${error?.message || error}（原版一律按未知处理，不给退役）`);
  }
  return { rawConfig, files, bundles, copyIndex, hostInfo, identity, degraded, layoutByLetter: layouts.byLetter, redundancyExistence, sourceExistence };
}

export async function renderTierDashboard(options = {}) {
  const stage = document.getElementById('stage');
  if (cache) {
    paint(cache);
    return;
  }
  if (stage) {
    stage.innerHTML = `<div class="stage-tools tier-tools"><span class="tier-tools-title">分层存储</span><span class="tier-tools-sub">正在读取同步组…</span></div>
      <div class="stage-scroll tier-scroll"><div class="tier-block"><p class="tier-note">正在读 ufs 快照、标签、副本记录与主机遥测。</p></div></div>`;
  }
  if (!loading) {
    loading = loadSnapshot({ configOverride: options.rawConfig })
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
  paint(await loading);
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
  const stage = document.getElementById('stage');
  if (stage) {
    stage.innerHTML = `<div class="stage-tools tier-tools"><span class="tier-tools-title">落点结构</span><span class="tier-tools-sub">正在读每块盘的 \\${TIER_ROOT_DIRNAME}…</span></div>
      <div class="stage-scroll tier-scroll"><div class="tier-block"><p class="tier-note">逐盘列 <span class="mono">&lt;盘符&gt;:\\${TIER_ROOT_DIRNAME}</span>：只读目录，不 hash、不读文件内容。</p></div></div>`;
  }
  const view = await loadLayoutFacts();
  view.generatedAt = Date.now();
  paintLayoutPage(view);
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
  // 层位编辑面板只依赖「已有配置 + 本机卷」，缺配置时不渲染。
  view.editor = tierEditorModel({ rawConfig: snapshot.rawConfig, hostInfo: snapshot.hostInfo });
  // 规则矩阵面板：行/列取自 labels，格子取自 baseMatrix，缺格要显式标出来。
  view.matrix = snapshot.rawConfig ? matrixModel({ rawConfig: snapshot.rawConfig }) : null;
  return view;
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
  if (!patchStage(view)) {
    paint(view);
  }
  if (message) {
    if (typeof hooks.status === 'function') hooks.status(message, bad === true);
    flash(message, bad === true);
  }
  return view;
}

export function resetTierCache() {
  cache = null;
}
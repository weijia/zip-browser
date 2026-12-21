// 分层页的「就地换块」：纯 DOM，不取数、不拼 HTML、不碰配置。
//
// 单独一个文件是为了能脱离整个应用验证：harness 只 import 这个 + tier-view 就能
// 在真浏览器里跑一遍「改一块、别的块和用户状态都留着」。dashboard 那边只管调用。

/** 页面上的块，按这个顺序决定「新出现的一块该插在哪」。 */
export const TIER_BLOCK_ORDER = ['cards', 'fleet', 'alerts', 'groups', 'rebalance', 'redundancy', 'reconcile', 'retire', 'layout', 'queue', 'devices', 'config'];

/**
 * 配置页的块顺序。
 *
 * 层位、规则、矩阵标签、取值、别名已经独立成页，块名与看板不共用同一张表：
 * 看一眼就知道这块属于哪一页，也不会因为看板多一块就把配置页的顺序带偏。
 */
export const CONFIG_BLOCK_ORDER = ['sync', 'editor', 'rules', 'legend', 'labels', 'alias'];

/** 折叠状态按「路径」记，不按 d1/d2 这种序号：规则一改行序就变，序号会串味。 */
export function createDirState() {
  return new Map();
}

/**
 * 按「谁折着」重算哪些行该露出来。
 *
 * 每个目录行记 `data-dir-key`（路径）与 `data-parent-key`（父目录），文件行只记父目录；
 * 一行可见 = 从它的父目录一路往上，没有任何一层是折叠的。
 */
export function syncDirRows(table, dirState) {
  if (!table) return;
  const toggles = new Map();
  // 「原版该退役」那张表用 tier-dir-toggle；「没进列表」的目录行用 tier-retire-blocked-toggle
  // （它还要负责点开时才生成文件行）。折叠语义一样，这里一并收进来。
  for (const toggle of table.querySelectorAll('[data-action="tier-dir-toggle"], [data-action="tier-retire-blocked-toggle"]')) {
    const key = toggle.dataset.dirKey;
    if (!key) continue;
    toggles.set(key, toggle);
    // 用户点过的状态优先于默认折叠：重画之后还是他刚才看到的样子。
    if (dirState?.has(key)) {
      const collapsed = dirState.get(key) === true;
      toggle.dataset.collapsed = collapsed ? '1' : '0';
      toggle.classList.toggle('collapsed', collapsed);
      toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    }
  }
  for (const row of table.querySelectorAll('tr[data-parent-key]')) {
    let parent = row.dataset.parentKey || '';
    let visible = true;
    let guardDepth = 0;
    while (parent && guardDepth < 64) {
      guardDepth += 1;
      const toggle = toggles.get(parent);
      // 找不到父级就按可见处理：宁可多显示，不把内容藏起来。
      if (!toggle) break;
      if (toggle.dataset.collapsed === '1') {
        visible = false;
        break;
      }
      parent = toggle.closest('tr')?.dataset.parentKey || '';
    }
    row.hidden = !visible;
  }
}

/** 把「哪几格矩阵开着」套到当前格子上：整页重画和就地换块都走这一条。 */
export function syncRuleCells(root, openCells) {
  if (!root) return;
  for (const cell of root.querySelectorAll('.tier-rule-cell')) {
    const edit = cell.querySelector('.tier-rule-edit');
    if (!edit) continue;
    const open = openCells?.has(`${cell.dataset.ret}.${cell.dataset.use}`) === true;
    edit.hidden = !open;
    cell.classList.toggle('open', open);
  }
}

/**
 * 记下「现在光标在哪个控件上」。就地换块会把控件换成新节点，焦点会掉到 body，
 * 用户接着敲键盘就落到别处去了。换完按这串选择器找回来。
 */
export function focusKey(root) {
  const doc = root?.ownerDocument || root;
  const active = doc?.activeElement;
  if (!active || active === doc.body) return '';
  const action = active.dataset?.action;
  if (!action) return '';
  const parts = [];
  const cell = active.closest?.('.tier-rule-cell');
  if (cell) parts.push(`.tier-rule-cell[data-ret="${cell.dataset.ret}"][data-use="${cell.dataset.use}"]`);
  parts.push(`[data-action="${action}"]`);
  // dirKey 一定要带上：页面上有两棵树（组树与明细树），不带的话换块后焦点会落到另一棵树的第一行。
  for (const field of ['idx', 'dim', 'alias', 'tier', 'volume', 'dirKey']) {
    if (active.dataset[field]) parts.push(`[data-${field}="${active.dataset[field]}"]`);
  }
  return parts.join(' ');
}

export function restoreFocus(root, key) {
  if (!key) return;
  const doc = root?.ownerDocument || root;
  try {
    doc?.querySelector(key)?.focus?.();
  } catch {
    // 选择器里带了引号之类的脏字符就放弃，不影响别的。
  }
}

/**
 * 就地换块：只替换内容变了的几块，页面不重建。
 *
 * 换的是块级 HTML，滚动位置、侧栏、用户手动折叠的目录与展开的矩阵格都留在原处；
 * 块不存在（比如告警消失）就摘掉，块第一次出现则按固定顺序插到它该在的位置。
 */
export function patchTierStage({ stage, html, order = TIER_BLOCK_ORDER, dirState, openCells, names = order } = {}) {
  if (!stage || !html) return false;
  const scroll = stage.querySelector('.tier-scroll');
  if (!scroll) return false;
  const doc = stage.ownerDocument || document;
  const focus = focusKey(stage);
  const scrollTop = scroll.scrollTop;

  for (const name of names) {
    if (!(name in html)) continue;
    const next = html[name];
    const current = stage.querySelector(`[data-tier-block="${name}"]`);
    if (!next) {
      current?.remove();
      continue;
    }
    const holder = doc.createElement('div');
    holder.innerHTML = next;
    const node = holder.firstElementChild;
    if (!node) continue;
    if (current) {
      current.replaceWith(node);
      continue;
    }
    // 这一块原来没有：插到它后面第一个已存在的块前面，保持页面顺序。
    let anchor = null;
    for (const later of order.slice(order.indexOf(name) + 1)) {
      const found = stage.querySelector(`[data-tier-block="${later}"]`);
      if (found) {
        anchor = found;
        break;
      }
    }
    scroll.insertBefore(node, anchor);
  }

  // 页面上有两棵树（按目录搬的组树、逐文件明细树），折叠状态共用一张 dirState。
  // 键有前缀（组树是 `g:`，明细是 bundle 路径），同一张表里不会撞。
  for (const table of stage.querySelectorAll('.tier-table')) syncDirRows(table, dirState);
  syncRuleCells(stage, openCells);
  // 内容高度可能变了，先把滚动位置放回去，再把焦点放回原来那个控件。
  scroll.scrollTop = scrollTop;
  restoreFocus(stage, focus);
  return true;
}
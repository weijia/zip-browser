// 「从 UFS 挑副本」选择器：文件模式（单文件挑同名快照）与目录模式（按名字批量挂副本）。
//
// 只读数据组里的 bundle：年份 → bundle → 节点。永远不遍历全部 bundle，
// 因为一个仓库可能有几百份 bundle，全量 readBundle 会把页面拖死。

import { listBundleYears, listBundles, readBundle } from './ufs-store.js';
import { matchUfsDirFiles, parseUfsRef, ufsRefId, ufsRefLabel, ufsRefValue } from './ufs-copy-model.js';

let deps = { getFs: () => null, readLocalFiles: async () => [] };
let state = null;

const $ = (id) => (typeof document === 'undefined' ? null : document.getElementById(id));

export function initUfsCopyPicker(options = {}) {
  deps = { ...deps, ...options };
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

function formatSize(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = value / 1024;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) { size /= 1024; index += 1; }
  return `${size < 10 ? size.toFixed(1) : Math.round(size)} ${units[index]}`;
}

function showError(message) {
  const box = $('ufsPickError');
  if (box) box.textContent = message || '';
}

function openModal(title, note) {
  if ($('ufsPickTitle')) $('ufsPickTitle').textContent = title;
  if ($('ufsPickNote')) $('ufsPickNote').textContent = note;
  showError('');
  $('ufsCopyPickerModal')?.classList.remove('hidden');
}

export function closeUfsCopyPicker() {
  state = null;
  $('ufsCopyPickerModal')?.classList.add('hidden');
}

function currentYear() {
  return $('ufsPickYear')?.value || '';
}

function currentBundlePath() {
  const bundle = state?.bundles?.find((item) => item.bundlePath === $('ufsPickBundle')?.value);
  return bundle?.bundlePath || '';
}

function currentDirRel() {
  return String($('ufsPickDir')?.value || '');
}

function renderYears(years) {
  const select = $('ufsPickYear');
  if (!select) return;
  select.innerHTML = years.map((row) => `<option value="${esc(row.year)}">${esc(row.year)}（${row.bundles} 个 bundle${row.legacy ? ` / ${row.legacy} 旧格式` : ''}）</option>`).join('');
  select.value = years[0]?.year || '';
}

function renderBundles(bundles) {
  const select = $('ufsPickBundle');
  if (!select) return;
  select.innerHTML = bundles.map((bundle) => {
    const when = bundle.addedAt ? new Date(Number(bundle.addedAt)).toLocaleDateString() : '';
    const files = Number(bundle.summary?.files);
    const type = bundle.type === 'dir' ? '目录' : '文件';
    return `<option value="${esc(bundle.bundlePath)}">${esc(bundle.name)} · ${type}${Number.isFinite(files) ? ` · ${files} 个文件` : ''}${when ? ` · ${esc(when)}` : ''}</option>`;
  }).join('');
}

async function loadBundles() {
  const fs = deps.getFs();
  if (!fs) throw new Error('数据同步组未连接，读不到 /ufs/');
  const year = currentYear();
  if (!year) {
    renderBundles([]);
    state.nodes = [];
    const list = $('ufsPickList');
    if (list) list.innerHTML = '<p class="stage-hint">/ufs/ 里还没有 bundle：先给文件或目录点「+ufs」或 archive。</p>';
    updateConfirm();
    return;
  }
  const { bundles } = await listBundles(fs, year);
  state.bundles = bundles;
  renderBundles(bundles);
  if (!bundles.length) {
    state.nodes = [];
    const list = $('ufsPickList');
    if (list) list.innerHTML = `<p class="stage-hint">${esc(year)} 年没有 /ufs/ bundle。</p>`;
    const preview = $('ufsPickPreview');
    if (preview) preview.innerHTML = '';
    updateConfirm();
    return;
  }
  await loadNodes();
}

function renderNodes() {
  if (!state) return;
  const nodes = state.nodes || [];
  if (state.mode === 'file') renderFileList(nodes);
  else renderDirPicker(nodes);
}

function renderFileList(nodes) {
  const list = $('ufsPickList');
  if (!list) return;
  const want = String(state.fileName || '').toLowerCase();
  const files = nodes
    .filter((node) => node.type === 'file' && String(node.name || '').toLowerCase() === want)
    .sort((a, b) => String(a.rel).localeCompare(String(b.rel)));
  if (!files.length) {
    list.innerHTML = `<p class="stage-hint">这个 bundle 里没有叫 “${esc(state.fileName)}” 的文件。换个年份或 bundle 试试。</p>`;
    updateConfirm();
    return;
  }
  list.innerHTML = `<div class="ufs-pick-rows">${files.map((node) => {
    const active = state.selectedRel === node.rel ? ' active' : '';
    const same = state.fileSize === null || Number(node.size) === Number(state.fileSize);
    return `<button type="button" class="ufs-pick-row${active}" data-ufs-pick-rel="${esc(node.rel)}">
      <span class="ufs-pick-name">${esc(node.name)}</span>
      <span class="ufs-pick-meta">${esc(node.rel)} · ${formatSize(node.size)} · ${node.hash ? '已算 hash' : '无 hash'}</span>
      ${same ? '' : '<span class="ufs-pick-warn">大小不一致</span>'}
    </button>`;
  }).join('')}</div>`;
  updateConfirm();
}

function renderDirPicker(nodes) {
  const dirSelect = $('ufsPickDir');
  if (!dirSelect) return;
  const dirs = nodes.filter((node) => node.type === 'dir');
  dirSelect.innerHTML = dirs
    .map((node) => `<option value="${esc(node.rel)}">${esc(node.rel || `（bundle 根：${state.bundleName || '根'}）`)}</option>`)
    .join('');
  const keep = state.dirRel;
  if (keep !== null && dirs.some((node) => node.rel === keep)) dirSelect.value = keep;
  state.dirRel = keep === null ? (dirs[0]?.rel ?? '') : dirSelect.value;
  renderDirPreview();
}

async function renderDirPreview() {
  const box = $('ufsPickPreview');
  if (!box) return;
  if (state?.mode !== 'dir') return;
  if (!state.localFiles) {
    try {
      state.localFiles = await deps.readLocalFiles(state.localDir);
    } catch (error) {
      box.innerHTML = `<p class="stage-hint">读本目录失败：${esc(error?.message || error)}</p>`;
      return;
    }
  }
  const rel = currentDirRel();
  state.dirRel = rel;
  const rows = matchUfsDirFiles({
    localFiles: state.localFiles,
    nodes: state.nodes || [],
    rel,
    bundlePath: currentBundlePath(),
  });
  state.rows = rows.map((row) => ({
    ...row,
    existing: state.existingValues?.has(row.value) === true,
    checked: !state.existingValues?.has(row.value) && row.sameSize,
  }));
  if (!rows.length) {
    box.innerHTML = '<p class="stage-hint">本目录和这个 UFS 目录里没有同名文件（只比本层，不含子目录）。</p>';
    updateConfirm();
    return;
  }
  const checked = state.rows.filter((row) => row.checked).length;
  box.innerHTML = `<div class="ufs-pick-head">
      <span>匹配 ${rows.length} 个同名文件 · 已勾 ${checked}</span>
      <button type="button" class="bt-add" data-ufs-pick-toggle="1">全选/全不选</button>
    </div>
    <div class="ufs-pick-rows">${state.rows.map((row, index) => `
      <label class="ufs-pick-row${row.existing ? ' is-existing' : ''}">
        <input type="checkbox" data-ufs-pick-row="${index}"${row.checked ? ' checked' : ''}${row.existing ? ' disabled' : ''}>
        <span class="ufs-pick-name">${esc(row.localName)}</span>
        <span class="ufs-pick-meta">${esc(row.rel)} · ${formatSize(row.localSize)} / ${formatSize(row.node.size)}</span>
        ${row.existing ? '<span class="ufs-pick-tag">已有</span>' : ''}
        ${row.sameSize ? '' : '<span class="ufs-pick-warn">大小不一致</span>'}
        ${row.duplicates > 1 ? `<span class="ufs-pick-warn">同名 ${row.duplicates} 个，取第一个</span>` : ''}
      </label>`).join('')}</div>`;
  updateConfirm();
}

function checkedRows() {
  return (state?.rows || []).filter((row) => row.checked);
}

function updateConfirm() {
  const button = $('ufsPickConfirm');
  if (!button) return;
  if (state?.mode === 'file') {
    button.disabled = !state.selectedRel;
    button.textContent = state.selectedRel ? '加入副本引用' : '请选择一个文件';
    return;
  }
  const count = checkedRows().length;
  button.disabled = count === 0;
  button.textContent = count ? `加为副本（${count}）` : '没有可加的项';
}

async function loadNodes() {
  const fs = deps.getFs();
  const path = currentBundlePath();
  const list = $('ufsPickList');
  if (!fs || !path) {
    state.nodes = [];
    renderNodes();
    return;
  }
  if (list) list.innerHTML = '<p class="stage-hint">正在读取 bundle 节点…</p>';
  showError('');
  // 换 bundle 后旧的选中 rel 已经没有意义，清掉免得按钮亮着却点不动。
  state.selectedRel = '';
  const { nodes, meta, broken } = await readBundle(fs, path);
  state.nodes = nodes;
  state.bundleMeta = meta || null;
  state.bundleName = path.split('/').pop() || '';
  if (broken) showError(`这个 bundle 有 ${broken} 行节点解析失败，已跳过`);
  renderNodes();
}

/** 单文件模式：给目标文件挑一份同名 UFS 快照。 */
export async function openUfsPickFile({ fileName = '', fileSize = null, onPick } = {}) {
  const fs = deps.getFs();
  if (!fs) {
    return { ok: false, reason: '数据同步组未连接，读不到 /ufs/' };
  }
  state = {
    mode: 'file',
    fileName,
    fileSize: Number.isFinite(Number(fileSize)) ? Number(fileSize) : null,
    years: [], bundles: [], nodes: [], selectedRel: '', onPick, dirRel: null,
  };
  openModal(`从 UFS 选择 ${fileName || '文件'} 的副本`,
    '只读 /ufs/ 里的 bundle 清单（不上传、不复制文件）。目录里同名文件很多，这里只列文件名完全相同的条目。');
  const dirRow = $('ufsPickDirRow');
  if (dirRow) dirRow.classList.add('hidden');
  const list = $('ufsPickList');
  if (list) list.innerHTML = '<p class="stage-hint">正在读取年份…</p>';
  const rows = await listBundleYears(fs);
  state.years = rows;
  renderYears(rows);
  await loadBundles();
  return { ok: true };
}

/** 目录模式：选一个 UFS 目录，把本层同名文件批量挂上副本引用。 */
export async function openUfsPickDir({ localDir = '', existingValues = null, onApply } = {}) {
  const fs = deps.getFs();
  if (!fs) {
    return { ok: false, reason: '数据同步组未连接，读不到 /ufs/' };
  }
  state = {
    mode: 'dir',
    localDir,
    existingValues: existingValues instanceof Set ? existingValues : new Set(),
    years: [], bundles: [], nodes: [], rows: [], localFiles: null,
    dirRel: null, onApply,
  };
  openModal('按名字给本目录挂 UFS 副本',
    '选一个 UFS 目录，把「本目录直接子文件」和「该 UFS 目录直接子文件」里同名（大小写不敏感）的配对。只看本层，不递归。');
  const dirRow = $('ufsPickDirRow');
  if (dirRow) dirRow.classList.remove('hidden');
  const preview = $('ufsPickPreview');
  if (preview) preview.innerHTML = '<p class="stage-hint">正在读取年份…</p>';
  const rows = await listBundleYears(fs);
  state.years = rows;
  renderYears(rows);
  await loadBundles();
  return { ok: true };
}

function pickSelectedFile() {
  const node = (state?.nodes || []).find((item) => item.type === 'file' && item.rel === state.selectedRel);
  const bundlePath = currentBundlePath();
  if (!node || !bundlePath) return;
  const value = ufsRefValue(bundlePath, node.rel);
  const parsed = parseUfsRef(value);
  const same = state.fileSize === null || Number(node.size) === Number(state.fileSize);
  state.onPick?.({
    value,
    id: ufsRefId(value),
    label: ufsRefLabel(parsed),
    hash: node.hash || '',
    node,
    bundlePath,
    bundleMeta: state.bundleMeta || null,
    rel: node.rel,
    sameSize: same,
  });
  closeUfsCopyPicker();
}

function applyDirRows() {
  const rows = checkedRows();
  if (!rows.length) return;
  const bundlePath = currentBundlePath();
  const parsed = parseUfsRef(ufsRefValue(bundlePath, rows[0].rel));
  state.onApply?.({
    bundlePath,
    bundleMeta: state.bundleMeta || null,
    bundleLabel: ufsRefLabel(parsed),
    dirRel: state.dirRel,
    rows: rows.map((row) => ({
      localPath: row.localPath,
      localName: row.localName,
      localSize: row.localSize,
      rel: row.rel,
      value: row.value,
      hash: row.node.hash || '',
      sameSize: row.sameSize,
    })),
  });
  closeUfsCopyPicker();
}

function bindOnce() {
  const modal = $('ufsCopyPickerModal');
  if (!modal || modal.dataset.bound === '1') return;
  modal.dataset.bound = '1';
  modal.addEventListener('click', (event) => {
    const target = event.target;
    const actionEl = target?.closest?.('[data-action]');
    const action = actionEl?.dataset?.action || '';
    // 选完就回填外层表单：这里吞掉事件，别让 app.js 的全局 click 代理再跑一遍。
    if (action === 'ufs-pick-close' || action === 'ufs-pick-cancel') {
      event.preventDefault();
      event.stopPropagation();
      closeUfsCopyPicker();
      return;
    }
    if (action === 'ufs-pick-confirm') {
      event.preventDefault();
      event.stopPropagation();
      if (state?.mode === 'file') pickSelectedFile();
      else applyDirRows();
      return;
    }
    const toggle = target?.closest?.('[data-ufs-pick-toggle]');
    if (toggle && state?.rows) {
      event.preventDefault();
      const next = state.rows.some((row) => !row.existing && !row.checked);
      for (const row of state.rows) if (!row.existing) row.checked = next;
      renderDirPreview();
      return;
    }
    const row = target?.closest?.('[data-ufs-pick-rel]');
    if (row && state?.mode === 'file') {
      event.preventDefault();
      state.selectedRel = row.dataset.ufsPickRel || '';
      renderFileList(state.nodes || []);
    }
  });
  modal.addEventListener('change', (event) => {
    const target = event.target;
    if (target?.id === 'ufsPickYear') {
      loadBundles().catch((error) => showError(error?.message || String(error)));
      return;
    }
    if (target?.id === 'ufsPickBundle') {
      loadNodes().catch((error) => showError(error?.message || String(error)));
      return;
    }
    if (target?.id === 'ufsPickDir') {
      state.dirRel = target.value;
      renderDirPreview().catch((error) => showError(error?.message || String(error)));
      return;
    }
    if (target?.dataset?.ufsPickRow !== undefined) {
      const index = Number(target.dataset.ufsPickRow);
      const row = state?.rows?.[index];
      if (row && !row.existing) {
        row.checked = Boolean(target.checked);
        updateHeadCount();
        updateConfirm();
      }
    }
  });
}

function updateHeadCount() {
  const head = $('ufsCopyPickerModal')?.querySelector('.ufs-pick-head span');
  if (head && state?.rows) head.textContent = `匹配 ${state.rows.length} 个同名文件 · 已勾 ${checkedRows().length}`;
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindOnce, { once: true });
  else bindOnce();
}
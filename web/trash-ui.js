/**
 * 行选择 + 批量动作（加入文件列表 / 加入目录清单 / 删除到回收站）。
 * 勾选不再是「删除专用」：切换目录后选择仍然保留，删除只作用于当前目录。
 * 所有交互都从 app.js 的全局 click 代理转进来，避免行内控件触发导航。
 */

/** 与服务端 MAX_TRASH_BATCH 一致：一次请求最多 10 项，超出则分批串行执行。 */
export const TRASH_BATCH = 10;

let deps = null;
let pending = [];
// 本次确认是「删到回收站」还是「用户已同意永久删除」。两种模式共用同一个弹窗。
let pendingPermanent = false;
let busy = false;
const selected = new Map(); // path -> { name, dir }

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

function $ (id) {
  return document.getElementById(id);
}

function hostLabels() {
  return (typeof window !== 'undefined' && window.ZB_HOST?.labels) || {};
}

function isPosixHost() {
  return typeof window !== 'undefined' && Boolean(window.ZB?.posix);
}

function trashHintText(batch) {
  return `勾选后可打标签、加入 /ufs/、archive、加入文件列表或目录清单；删除仅限本目录、移入回收站，每批最多 ${batch} 项`;
}

export function initTrash(options) {
  deps = options;
  document.addEventListener('keydown', (event) => {
    const modal = $('trashModal');
    if (event.key === 'Escape' && !busy && modal && !modal.classList.contains('hidden')) {
      closeModal();
    }
  });
}

export function resetTrashSelection() {
  // 切换目录时不再清空选择；只把当前行的勾选状态对齐到持久选择集。
  for (const box of document.querySelectorAll('.trash-check')) {
    box.checked = selected.has(box.dataset.path);
  }
  updateToolbar();
}

export function selectedItems() {
  return Array.from(selected.values());
}

export function clearSelection() {
  selected.clear();
  for (const box of document.querySelectorAll('.trash-check')) box.checked = false;
  updateToolbar();
}

function sameDir(a, b) {
  const norm = (value) => String(value || '').replace(/[\\/]+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

function currentSelection() {
  const dir = deps?.getDir?.() || '';
  return Array.from(selected.values()).filter((item) => sameDir(item.parent, dir));
}

/** 被文件名过滤隐藏的行不参与「全选」；测试用的假 DOM 没有 closest，按可见处理。 */
function isHiddenByFilter(box) {
  return typeof box?.closest === 'function' && Boolean(box.closest('.filtered-out'));
}

function updateToolbar() {
  const count = $('trashCount');
  const currentCount = $('trashCurrentCount');
  const dirCount = $('selectionDirCount');
  const archiveCount = $('selectionArchiveCount');
  const btn = $('trashSelectedBtn');
  const addFiles = $('selectionAddFilesBtn');
  const addDirs = $('selectionAddDirsBtn');
  const archiveBtn = $('selectionArchiveBtn');
  const ufsBtn = $('selectionUfsBtn');
  const ufsCount = $('selectionUfsCount');
  const ufsNohashBtn = $('selectionUfsNohashBtn');
  const ufsNohashCount = $('selectionUfsNohashCount');
  const tagBtn = $('selectionTagBtn');
  const clearBtn = $('selectionClearBtn');
  const all = $('trashAll');
  const current = currentSelection();
  const dirs = Array.from(selected.values()).filter((item) => item.dir).length;
  if (count) count.textContent = String(selected.size);
  if (currentCount) currentCount.textContent = String(current.length);
  if (dirCount) dirCount.textContent = String(dirs);
  if (archiveCount) archiveCount.textContent = String(selected.size);
  // zip 内的条目加不进 /ufs/，计数只算真正能加的；全员都是 zip 时按钮保持禁用。
  const addable = Array.from(selected.values()).filter((item) => !String(item.path || '').startsWith('zip:')).length;
  if (ufsCount) ufsCount.textContent = String(addable);
  if (ufsBtn) ufsBtn.disabled = busy || addable === 0;
  // 免 hash 版与 +UFS 同一个可加集合：目录本来就不算 hash，所以目录只看能不能写 bundle。
  if (ufsNohashCount) ufsNohashCount.textContent = String(addable);
  if (ufsNohashBtn) ufsNohashBtn.disabled = busy || addable === 0;
  if (btn) btn.disabled = busy || !canRemove() || current.length === 0;
  if (addFiles) addFiles.disabled = busy || selected.size === 0;
  if (addDirs) addDirs.disabled = busy || dirs === 0;
  if (archiveBtn) archiveBtn.disabled = busy || selected.size === 0;
  // 目录级动作，不依赖勾选；没有当前目录（回收站页）时禁用。
  const dirCopiesBtn = $('ufsDirCopiesBtn');
  if (dirCopiesBtn) dirCopiesBtn.disabled = busy || !deps?.getDir?.();
  if (tagBtn) tagBtn.disabled = busy || selected.size === 0;
  if (clearBtn) clearBtn.disabled = busy || selected.size === 0;
  if (all) {
    // 与「全选」口径一致：只统计当前可见（未被过滤隐藏）的行。
    const boxes = Array.from(document.querySelectorAll('.trash-check')).filter((box) => !isHiddenByFilter(box));
    all.checked = boxes.length > 0 && boxes.every((box) => selected.has(box.dataset.path));
    all.indeterminate = !all.checked && boxes.some((box) => selected.has(box.dataset.path));
  }
}

function canRemove() {
  if (typeof window === 'undefined') return true;
  const features = window.ZB_HOST?.features;
  return !features || features.remove !== false;
}

export function trashToolbarHtml() {
  return `<div class="trash-toolbar">
    <label class="trash-all-label"><input type="checkbox" id="trashAll" data-action="trash-all"> 全选</label>
    <span class="trash-selected-count">已选 <span id="trashCount">0</span> 项</span>
    <button id="selectionAddFilesBtn" type="button" class="selection-add-btn" data-action="selection-add-files" title="把选中的目录按下一层子目录、选中的文件直接加入文件列表" disabled>+ 文件列表</button>
    <button id="selectionAddDirsBtn" type="button" class="selection-add-btn" data-action="selection-add-dirs" title="把选中的目录加入目录清单" disabled>+ 目录清单（<span id="selectionDirCount">0</span>）</button>
    <button id="selectionUfsBtn" type="button" class="selection-add-btn" data-action="selection-ufs" title="把选中的文件/目录逐个加入 /ufs/：各自一个 bundle，年份取加入年，不打 archive 标签" disabled>+UFS（<span id="selectionUfsCount">0</span>）</button>
    <button id="selectionUfsNohashBtn" type="button" class="selection-add-btn" data-action="selection-ufs-nohash" title="把选中的文件/目录逐个加入 /ufs/，但文件不算 SHA-256：只 stat、节点标「待补算」，发布前再补 hash；年份取加入年，不打 archive 标签" disabled>+UFS 免hash（<span id="selectionUfsNohashCount">0</span>）</button>
    <button id="selectionArchiveBtn" type="button" class="selection-add-btn" data-action="selection-archive" title="把选中的文件/目录逐个 archive 到 /ufs/：文件按创建时间、目录按加入年，各自一个 bundle 并打 archive 标签" disabled>archive（<span id="selectionArchiveCount">0</span>）</button>
    <button id="ufsDirCopiesBtn" type="button" class="selection-add-btn" data-action="ufs-dir-copies" title="选一个 UFS 目录，把本目录里跟它同名的文件各挂一条 UFS 快照副本引用（只比本层，不上传不复制）">UFS 同名副本…</button>
    <input id="selectionTagInput" class="ufs-batch-tag-input" type="text" maxlength="128" placeholder="标签名，多个用逗号分隔" autocomplete="off" spellcheck="false">
    <button id="selectionTagBtn" type="button" class="selection-add-btn" data-action="selection-tag-add" title="给勾选的文件/目录批量加自定义标签（hide 可隐藏）" disabled>打标签</button>
    ${canRemove() ? '<button id="trashSelectedBtn" type="button" class="trash-selected-btn" data-action="trash-selected" disabled>删除（<span id="trashCurrentCount">0</span>）</button>' : ''}
    <button id="selectionClearBtn" type="button" class="selection-clear-btn" data-action="selection-clear" disabled>清空</button>
    <button id="manifestClearBtn" type="button" class="selection-clear-btn" data-action="manifest-clear" title="清空目录清单和文件列表的全部选择，不影响当前目录里的勾选">清空清单</button>
    <span class="trash-hint">${esc(trashHintText(TRASH_BATCH))}</span>
  </div>`;
}

export const trashHeadStart = () => '<th class="trash-col-check"></th>';
export const trashHeadEnd = () => (canRemove() ? '<th class="trash-col-action"></th>' : '');

function checkBoxHtml(item) {
  const checked = selected.has(item.path) ? ' checked' : '';
  return `<input type="checkbox" class="trash-check" data-action="trash-check" data-path="${esc(item.path)}" data-name="${esc(item.name)}" data-size="${Number(item.size) || 0}" data-mtime="${Number(item.mtime) || 0}" data-dir="${item.dir ? 'true' : 'false'}"${checked} title="选中这个条目，可批量加入文件列表 / 目录清单">`;
}

function deleteButtonHtml(item, className = 'trash-one', label = '删除') {
  return `<button type="button" class="${className}" data-action="trash-one" data-path="${esc(item.path)}" data-name="${esc(item.name)}" data-dir="${item.dir ? 'true' : 'false'}" title="${esc(item.name)} · 删除到回收站">${label}</button>`;
}

export const trashRowStart = (item) => `<td class="trash-col-check">${checkBoxHtml(item)}</td>`;
export const trashRowEnd = (item) => (canRemove() ? `<td class="trash-col-action">${deleteButtonHtml(item)}</td>` : '');

export function trashCardControls(item) {
  return `<div class="trash-card-controls">${checkBoxHtml(item)}${canRemove() ? deleteButtonHtml(item, 'trash-card-x', '×') : ''}</div>`;
}

export function trashChipControls(item) {
  return canRemove() ? deleteButtonHtml(item, 'trash-chip-x', '×') : '';
}

function openConfirm(items, { permanent = false } = {}) {
  if (!deps || !items.length || busy) return;
  pending = items;
  pendingPermanent = permanent;
  const list = $('trashList');
  const count = $('trashCountText');
  const modal = $('trashModal');
  if (!list || !modal) return;
  if (count) count.textContent = String(items.length);
  list.innerHTML = items.map((item) => `<div class="trash-item">
    <span class="trash-kind">${item.dir ? '文件夹' : '文件'}</span>
    <code>${esc(item.path)}</code>
  </div>`).join('');
  // 永久删除模式：换掉标题、警示与说明，按钮改成不可逆的措辞。
  const title = $('trashTitle');
  if (title) title.textContent = permanent ? '确认永久删除' : (title.dataset.default || '确认删除到回收站');
  $('trashWarning')?.classList.toggle('hidden', permanent);
  $('trashWarningPermanent')?.classList.toggle('hidden', !permanent);
  $('trashNote')?.classList.toggle('hidden', permanent);
  $('trashNotePermanent')?.classList.toggle('hidden', !permanent);
  const mode = $('trashModeText');
  if (mode) {
    mode.textContent = permanent
      ? '，会直接删除、不进回收站，删掉后无法还原'
      : '，删除后本工具不提供还原，请到 Windows 回收站操作';
  }
  const confirm = $('trashConfirm');
  if (confirm) {
    confirm.textContent = permanent ? '永久删除' : (confirm.dataset.default || '删除到回收站');
    confirm.disabled = false;
  }
  modal.classList.remove('hidden');
}

function closeModal() {
  const modal = $('trashModal');
  if (modal) modal.classList.add('hidden');
  pending = [];
  pendingPermanent = false;
  const btn = $('trashConfirm');
  if (btn) btn.disabled = false;
}

async function executeTrash() {
  if (!deps || !pending.length || busy) return;
  const items = pending.slice();
  const permanent = pendingPermanent;
  const dir = deps.getDir();
  busy = true;
  const confirmBtn = $('trashConfirm');
  if (confirmBtn) confirmBtn.disabled = true;
  updateToolbar();
  const results = [];
  let offerPermanent = [];
  let unsupportedReason = '';
  try {
    if (!dir) throw new Error(isPosixHost() ? '当前不在目录内，无法删除' : '当前不在磁盘目录，无法删除');
    for (let offset = 0; offset < items.length; offset += TRASH_BATCH) {
      const chunk = items.slice(offset, offset + TRASH_BATCH);
      // eslint-disable-next-line no-await-in-loop -- 分批必须串行，且每批失败即停
      const data = await deps.api('/api/trash', {
        method: 'POST',
        body: JSON.stringify({ dir, paths: chunk.map((item) => item.path), permanent }),
      });
      const rows = Array.isArray(data.results) ? data.results : [];
      results.push(...rows);
      if (data.unsupported) {
        // 盘上没有回收站：不硬删，回到确认框问一次，由用户决定是否永久删除。
        const flagged = new Set(rows.filter((row) => row.unsupported).map((row) => row.path));
        offerPermanent = chunk.filter((item) => flagged.has(item.path));
        unsupportedReason = String(data.reason || rows.find((row) => row.unsupported)?.error || '').trim();
        break;
      }
      if (!data.ok) break; // 有一项失败就停止后续批次，避免扩大影响面
    }
    const ok = results.filter((row) => row.ok).length;
    const failed = results.filter((row) => !row.ok);
    if (offerPermanent.length) {
      deps.status(`这些项目无法放入回收站${unsupportedReason ? `：${unsupportedReason}` : ''}，文件未被删除`, true);
    } else if (ok) {
      const failNote = failed.length ? `，${failed.length} 项失败：${failed[0].error || '未知原因'}` : '';
      deps.status(permanent
        ? `已永久删除 ${ok} 项，不进回收站、无法还原${failNote}`
        : (isPosixHost()
          ? `已删除 ${ok} 项${failNote || '（删除由服务端按存储能力执行）'}`
          : `已把 ${ok} 项移入回收站${failNote || '，可在 Windows 回收站还原'}`),
      failed.length > 0);
    } else {
      deps.status(permanent
        ? `永久删除未成功：${failed[0]?.error || '没有文件被删除'}`
        : `删除未成功：${failed[0]?.error || '回收站没有接受这些项目'}`, true);
    }
  } catch (err) {
    deps.status(`${permanent ? '永久删除' : '删除'}失败：${err.message || err}`, true);
  } finally {
    busy = false;
    closeModal();
    // 只清掉真正删掉的勾选；失败项留着，用户可以改走永久删除或重试。
    for (const row of results) if (row.ok) selected.delete(row.path);
    // 无论成功失败都重列目录，以磁盘真实状态为准（回收站可能已删掉部分项）
    deps.refresh();
    updateToolbar();
    if (offerPermanent.length) openConfirm(offerPermanent, { permanent: true });
  }
}

export async function handleTrashAction(action, element) {
  if (!deps) return;
  switch (action) {
    case 'trash-check': {
      const item = {
        path: element.dataset.path,
        name: element.dataset.name,
        size: Number(element.dataset.size) || 0,
        mtime: Number(element.dataset.mtime) || 0,
        dir: element.dataset.dir === 'true',
        parent: deps?.getDir?.() || '',
      };
      if (element.checked) selected.set(item.path, item);
      else selected.delete(item.path);
      updateToolbar();
      return;
    }
    case 'trash-all': {
      const check = element.checked;
      // 有过滤时「全选」只覆盖当前可见的结果，别把被过滤掉的行也勾上。
      const boxes = Array.from(document.querySelectorAll('.trash-check')).filter((box) => !isHiddenByFilter(box));
      for (const box of boxes) {
        box.checked = check;
        const item = {
          path: box.dataset.path,
          name: box.dataset.name,
          size: Number(box.dataset.size) || 0,
          mtime: Number(box.dataset.mtime) || 0,
          dir: box.dataset.dir === 'true',
          parent: deps?.getDir?.() || '',
        };
        if (check) selected.set(item.path, item);
        else selected.delete(item.path);
      }
      updateToolbar();
      return;
    }
    case 'trash-one': {
      openConfirm([{
        path: element.dataset.path,
        name: element.dataset.name,
        dir: element.dataset.dir === 'true',
      }]);
      return;
    }
    case 'trash-selected': {
      const items = currentSelection();
      if (!items.length) {
        deps.status('当前目录没有选中项；已选项目在其他目录，切换回去再删除', true);
        return;
      }
      openConfirm(items);
      return;
    }
    case 'trash-confirm': {
      await executeTrash();
      return;
    }
    case 'selection-clear': {
      clearSelection();
      return;
    }
    case 'trash-cancel':
    case 'trash-close': {
      if (!busy) closeModal();
      return;
    }
    default:
  }
}

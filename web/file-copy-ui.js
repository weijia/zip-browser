// 文件浏览页的「网络副本」展示组件。
// 只负责把 selectionStore 里已有的副本引用渲染成行内标记和详情页列表；
// 不读写文件、不上传内容，事实源仍是数据组的 /file-copy-refs。

import { copyRefsFor } from './manifest-selection.js';

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

function basename(value) {
  const text = String(value ?? '').replace(/[\\/]+$/, '');
  if (!text) return '';
  const parts = text.split(/[\\/]/);
  return parts[parts.length - 1] || text;
}

function detailData(item) {
  const path = String(item?.path ?? '');
  return {
    path,
    name: String(item?.name || basename(path) || path),
    dir: String(item?.dir ? '1' : '0'),
    size: Number(item?.size) || 0,
    mtime: Number(item?.mtime) || 0,
  };
}

function refTitle(ref) {
  return String(ref?.label || ref?.kind || '副本');
}

/** 文件行的「副本 N」按钮：点击进文件详情页，不直接打开外部链接。 */
export function copyBadgeHtml(item, refs = []) {
  if (!item || item.dir || !Array.isArray(refs) || !refs.length) return '';
  const target = detailData(item);
  const titles = refs.map((ref) => `${refTitle(ref)}：${ref?.value || ''}`).join('\n');
  return `<button type="button" class="copy-badge" data-action="file-detail"
    data-path="${esc(target.path)}" data-name="${esc(target.name)}" data-dir="0"
    data-size="${target.size}" data-mtime="${target.mtime}"
    title="查看 ${refs.length} 个网络副本&#10;${esc(titles)}">副本 ${refs.length}</button>`;
}

/** 行模板里的占位槽：数据组晚到时只替换槽内容，不重列整页。 */
export function copyBadgeSlotHtml(item, refs = []) {
  if (!item || item.dir) return '';
  const target = detailData(item);
  return `<span class="copy-badge-slot" data-copy-badge-path="${esc(target.path)}"
    data-copy-badge-name="${esc(target.name)}" data-copy-badge-size="${target.size}"
    data-copy-badge-mtime="${target.mtime}">${copyBadgeHtml(item, refs)}</span>`;
}

/**
 * 合并两份副本引用：按 (路径 key, ref.id) 去重，extra 不在 base 中才追加。
 * 用于把旧位置（配置仓 /file-copy-refs）的引用并入选择集的 copies，避免重复。
 */
/** 同一个副本只保留一条：按 id 和 URL 去重，先出现的优先。 */
export function mergeCopyRefLists(...lists) {
  const out = [];
  const seenIds = new Set();
  const seenUrls = new Set();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const ref of list) {
      if (!ref || typeof ref !== 'object') continue;
      const id = String(ref.id || '');
      const url = String(ref.value || '').trim().toLowerCase();
      if (id && seenIds.has(id)) continue;
      // 旧引用 id 是 cp_lanzou_xxx，/copies 记录 id 是内容 hash，
      // 但指向同一份远端文件时 URL 相同，必须按 URL 再排一次重。
      if (url && seenUrls.has(url)) continue;
      if (id) seenIds.add(id);
      if (url) seenUrls.add(url);
      out.push({ ...ref });
    }
  }
  return out;
}

export function mergeCopyRefs(base, extra) {
  const out = {};
  for (const [key, list] of Object.entries(base?.refs || {})) {
    const merged = mergeCopyRefLists(list);
    if (merged.length) out[key] = merged;
  }
  let added = 0;
  for (const [key, list] of Object.entries(extra?.refs || {})) {
    if (!Array.isArray(list) || !list.length) continue;
    const before = (out[key] || []).length;
    const merged = mergeCopyRefLists(out[key] || [], list);
    added += merged.length - before;
    if (merged.length) out[key] = merged;
  }
  return { doc: { v: 1, updatedAt: Date.now(), refs: out }, added };
}

/**
 * UFS 文件节点的副本槽：副本引用以本机绝对路径为 key。
 * localPath 由调用方用 resolveSource(bundle.source, node.rel, letters) 还原；
 * 还原不出来（zip 快照 / 取不到盘符映射）时传空串，返回空串不显示槽。
 */
export function ufsCopyBadgeSlotHtml(node, localPath, copies) {
  if (!node || node.type === 'dir' || !localPath) return '';
  const refs = copyRefsFor(copies, localPath);
  return copyBadgeSlotHtml({
    path: localPath,
    name: node.name || basename(localPath),
    dir: false,
    size: Number(node.size) || 0,
    mtime: Number(node.mtime) || 0,
  }, refs);
}

/** 详情页里的副本列表：URL 直接可点，非 URL 路径只展示文本。 */
export function copyRefsHtml(refs = []) {
  const list = Array.isArray(refs) ? refs : [];
  if (!list.length) {
    return '<p class="stage-hint">还没有网络副本。点「+ 副本」登记一个链接或远端路径。</p>';
  }
  const rows = list.map((ref, index) => {
    const value = String(ref?.value ?? '');
    const isLink = ref?.kind === 'url' && /^https?:\/\//i.test(value);
    const title = refTitle(ref);
    const link = isLink
      ? `<a class="cr-link" href="${esc(value)}" target="_blank" rel="noopener noreferrer" title="${esc(value)}">${esc(title)}</a>`
      : `<span class="cr-value" title="${esc(value)}">${esc(title)}</span>`;
    const note = ref?.note ? `<div class="fd-copy-note">${esc(ref.note)}</div>` : '';
    const at = Number(ref?.addedAt) || 0;
    const date = at ? new Date(at) : null;
    const validDate = date && !Number.isNaN(date.getTime());
    const when = validDate ? date.toLocaleString() : '';
    return `<div class="fd-copy-row">
      <span class="fd-copy-index">${index + 1}</span>
      <span class="cr-kind">${esc(ref?.kind || 'path')}</span>
      <div class="fd-copy-main">${link}<div class="fd-copy-value">${esc(value)}</div>${note}</div>
      ${validDate ? `<time class="fd-copy-time" datetime="${date.toISOString()}">${esc(when)}</time>` : ''}
    </div>`;
  }).join('');
  return `<div class="fd-copy-list">${rows}</div>`;
}

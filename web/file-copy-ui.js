// 文件浏览页的「网络副本」展示组件。
// 只负责把 selectionStore 里已有的副本引用渲染成行内标记和详情页列表；
// 不读写文件、不上传内容，事实源仍是数据组的 /file-copy-refs。

import { copyRefsFor } from './manifest-selection.js';
import { COPY_LIVE_STATUS, hostPathForFileKey, isBoundCopy, normalizeRel } from './copy-store.js';
import { fileKeyFromSource } from './file-key.js';
import { parseUfsRef } from './ufs-copy-model.js';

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

/**
 * 分层副本槽：这个文件在 `copies/` 账里有几份 active、分别落在哪块盘。
 *
 * 与分层页读的是同一份事实（`web/copies-lookup.js` 的 `readCopiesAll`），按 fileKey 查，
 * 所以两处份数不会打架。`index` 为空表示**账没读到**（同步组未就绪 / copies 读失败），
 * 显示「副本 ?」而不是「副本 0」——后者是在断言「一份副本都没有」。
 *
 * @param {object} input
 * @param {object|null} input.index  buildCopyIndex 的结果
 * @param {object} input.meta        bundle 元数据（fileKey 由它 + rel 得出）
 * @param {object} input.node        ufs 节点
 * @param {Map}    [input.letters]   卷 ID → 盘符
 * @param {{targetId?: string, remotePath?: string}|null} [input.remote]
 *        这个节点在副本账里的远端坐标（目标 + 卷内路径）。绑定型记录（本地文件把这份远端
 *        快照当成自己的副本）的 fileKey 是本地文件的，不等于快照自己的 fileKey，
 *        所以必须再用这个坐标从 byRemote 反查一遍，否则 UFS 里看不到「刚才加的副本」。
 */
export function ufsCopyFactBadgeHtml({ index = null, meta = null, node = null, letters = null, remote = null } = {}) {
  if (!node || node.type === 'dir') return '';
  if (!index) {
    return '<span class="ufs-copy-fact unknown" title="副本账没读到：数据同步组未就绪，或 copies/ 读取失败">副本 ?</span>';
  }
  const key = fileKeyFromSource(meta?.source || {}, node.rel);
  const own = (key && index.byFileKey?.get?.(key)) || [];
  // 远端坐标 → 谁把这份快照认成了自己的副本（绑定）。
  const remoteKey = remote?.targetId && remote?.remotePath
    ? `${remote.targetId}\u0000${normalizeRel(remote.remotePath)}`
    : '';
  // byRemote 存的是「这条路径上最新的那一条」，不是数组。
  const pointingRaw = remoteKey && index.byRemote?.get?.(remoteKey);
  const pointing = Array.isArray(pointingRaw) ? pointingRaw : (pointingRaw ? [pointingRaw] : []);
  const pointingIds = new Set(pointing.map((record) => record?.id).filter(Boolean));
  const seen = new Set();
  const records = [];
  for (const record of [...own, ...pointing]) {
    if (!record?.id || seen.has(record.id)) continue;
    seen.add(record.id);
    records.push(record);
  }
  const active = records.filter((record) => record?.status === 'active' || record?.status === 'skipped');
  // 绑定的副本（远端本来就有，不是我们传的）只多一个小标记，不另算一套。
  const bound = active.filter((record) => isBoundCopy(record)).length;
  const lookup = letters instanceof Map ? letters : new Map();
  const where = active.map((record) => {
    const target = String(record.targetId || '');
    const volume = target.replace(/^vol:/i, '');
    const letter = lookup.get(volume) || lookup.get(target) || '';
    // 有盘符就写 `D:`（一眼能对上「此电脑」里的盘），没有就退回卷 ID。
    return letter ? `${letter}:` : (volume || target || '?');
  });
  const title = active.length
    ? active.map((record) => {
      const line = `${record.targetId} → ${record.remotePath}${isBoundCopy(record) ? '（绑定）' : ''}`;
      // 这条记录是「别的本机文件把本快照当副本」，标出源文件更直观。
      return pointingIds.has(record.id) && record.fileKey !== key
        ? `${record.fileKey} 的副本 ← 本快照\n${line}`
        : line;
    }).join('\n')
    : 'copies/ 里这个文件没有副本';
  const label = active.length
    ? `副本 ${active.length}${where.length ? ` · ${where.join(' ')}` : ''}${bound ? ` · 绑定 ${bound}` : ''}`
    : '副本 0';
  return `<span class="ufs-copy-fact ${active.length ? 'ok' : 'none'}" title="${esc(title)}">${esc(label)}</span>`;
}

/**
 * 这个 UFS 节点在本机的副本落在哪：按 (目标, 基准目录 + rel) 对上账里的绑定记录，
 * 把每条记录自己的 fileKey 还原成本机路径。
 *
 * 为什么需要：快照来源盘不在本机时（卷没插），点文件行原本只能提示「卷不在本机」，
 * 但副本是本地事实——副本在盘上，就应该能直接打开。同一节点可能有多份副本，
 * 这里全返回，去重后由调用方决定用哪一份。
 */
export function localCopyPaths({ index = null, letters = null, targetId = '', baseRel = '', rel = '' } = {}) {
  const target = String(targetId || '');
  if (!index || !target) return [];
  const wanted = normalizeRel([baseRel, rel]
    .map((part) => String(part ?? '').trim())
    .filter((part) => part !== '')
    .join('/'));
  if (!wanted) return [];
  const lookup = letters instanceof Map ? letters : new Map();
  const out = [];
  const seen = new Set();
  for (const record of index.byId?.values?.() || []) {
    if (!record || String(record.targetId || '') !== target) continue;
    if (normalizeRel(record.remotePath) !== wanted) continue;
    // 只认「这份副本还在」的记录：deleted / failed / conflict 不当作可打开的本机文件。
    if (!COPY_LIVE_STATUS.has(String(record.status || ''))) continue;
    const path = hostPathForFileKey(record.fileKey, lookup);
    if (!path) continue;
    const key = path.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(path);
  }
  return out;
}

/**
 * 一条副本「存在哪块盘」：从引用值里认出卷 / 盘符，再用本机 hostinfo 补磁盘 SN。
 *
 * 认三种写法：`vol:<id>/...`（副本账里的目标卷）、`/vol/<id>/...`（卷内路径）、
 * `D:\...` 与 `/D/...`（本机盘符路径）。认不出来返回 null，不猜。
 *
 * @param {string} value 副本引用的值（路径 / 卷内路径）
 * @param {{volumes?: object, disks?: object}|null} hostInfo /api/hostinfo 的结果
 * @returns {{volumeId: string, letter: string, serial: string}|null}
 */
export function copyPlaceOf(value, hostInfo = null) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  let volumeId = '';
  const volMatch = /^vol:([^/]+)/i.exec(text) || /^\/?vol\/([^/]+)/i.exec(text);
  if (volMatch) volumeId = volMatch[1];
  const driveMatch = /^\s*([A-Za-z]):[\\/]/.exec(text) || /^\/([A-Za-z])\//.exec(text);
  let letter = driveMatch ? driveMatch[1].toUpperCase() : '';
  const volumes = hostInfo?.volumes && typeof hostInfo.volumes === 'object' ? hostInfo.volumes : {};
  if (!volumeId && letter && volumes[letter]) volumeId = String(volumes[letter]);
  if (!letter && volumeId) {
    const wanted = volumeId.toLowerCase();
    for (const [key, id] of Object.entries(volumes)) {
      if (String(id ?? '').trim().toLowerCase() === wanted) {
        letter = String(key).trim().toUpperCase();
        break;
      }
    }
  }
  const disk = letter ? (hostInfo?.disks?.[letter] || hostInfo?.disks?.[letter.toLowerCase()] || null) : null;
  const serial = disk ? String(disk.serial || '') : '';
  if (!letter && !volumeId) return null;
  return { volumeId, letter, serial };
}

/** 一行位置文案：`存在 D: · 盘 SN001`；只有卷 ID 时写卷。 */
export function copyPlaceText(place) {
  if (!place) return '';
  const bits = [];
  if (place.letter) bits.push(`存在 ${place.letter}:`);
  else if (place.volumeId) bits.push(`存在卷 ${String(place.volumeId).slice(0, 12)}`);
  if (place.serial) bits.push(`盘 ${place.serial}`);
  else if (place.letter && place.volumeId) bits.push(`卷 ${String(place.volumeId).slice(0, 12)}`);
  return bits.join(' · ');
}

/** 详情页里的副本列表：URL 直接可点，非 URL 路径只展示文本。 */
export function copyRefsHtml(refs = [], { hostInfo = null } = {}) {
  const list = Array.isArray(refs) ? refs : [];
  if (!list.length) {
    return '<p class="stage-hint">还没有网络副本。点「+ 副本」登记一个链接或远端路径。</p>';
  }
  const rows = list.map((ref, index) => {
    const value = String(ref?.value ?? '');
    const isLink = ref?.kind === 'url' && /^https?:\/\//i.test(value);
    // UFS 快照引用可以点：直接跳到那个 bundle 的节点树，看一眼快照里是什么。
    const ufs = ref?.kind === 'ufs' ? parseUfsRef(value) : null;
    const title = refTitle(ref);
    const link = ufs
      ? `<button type="button" class="cr-link cr-ufs-link" data-action="open-ufs-ref"
          data-path="${esc(ufs.bundlePath)}" title="在 UFS 里打开 ${esc(value)}">${esc(title)}</button>`
      : isLink
        ? `<a class="cr-link" href="${esc(value)}" target="_blank" rel="noopener noreferrer" title="${esc(value)}">${esc(title)}</a>`
        : `<span class="cr-value" title="${esc(value)}">${esc(title)}</span>`;
    const hash = ref?.hash ? `<div class="fd-copy-note">${esc(String(ref.hash).slice(0, 20))}…（UFS 快照记录的内容 hash）</div>` : '';
    // UFS 引用是快照，不占本机盘；其余引用能认出卷 / 盘符就把「存在哪块盘」写出来。
    const place = ufs ? null : copyPlaceOf(value, hostInfo);
    const placeText = copyPlaceText(place);
    // 认出是哪个卷的，就把这行做成按钮：点了进磁盘管理里那一卷（卷页里还有「只读结构」）。
    // 认不出卷（只有绝对路径、或路径里没有卷信息）时仍然只是文本，不猜一个卷出来。
    const placeHtml = placeText
      ? (place?.volumeId
        ? `<button type="button" class="fd-copy-place cr-vol-link" data-action="open-volume"
            data-volume="${esc(place.volumeId)}" title="在磁盘管理里打开卷 ${esc(place.volumeId)}">${esc(placeText)}</button>`
        : `<div class="fd-copy-place">${esc(placeText)}</div>`)
      : '';
    const note = ref?.note ? `<div class="fd-copy-note">${esc(ref.note)}</div>` : '';
    const at = Number(ref?.addedAt) || 0;
    const date = at ? new Date(at) : null;
    const validDate = date && !Number.isNaN(date.getTime());
    const when = validDate ? date.toLocaleString() : '';
    return `<div class="fd-copy-row">
      <span class="fd-copy-index">${index + 1}</span>
      <span class="cr-kind">${esc(ref?.kind || 'path')}</span>
      <div class="fd-copy-main">${link}<div class="fd-copy-value">${esc(value)}</div>${placeHtml}${hash}${note}</div>
      ${validDate ? `<time class="fd-copy-time" datetime="${date.toISOString()}">${esc(when)}</time>` : ''}
    </div>`;
  }).join('');
  return `<div class="fd-copy-list">${rows}</div>`;
}

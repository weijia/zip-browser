// UFS 下的「结构清单」：数据组 struct/ 的入口、路径解析与列表渲染。
//
// /ufs 本体是归档 bundle（用户主动加入的一次性快照，带标签、参与发布与副本账）；
// struct 是每块盘的目录清单（每轮扫描一份分片，同一卷多份分片合并成一棵树）。
// 两者语义不同：不把分片转成 bundle（会造出成千上万个「伪加入」、污染发布与副本账），
// 而是在 /ufs 根下并列一行「结构清单」，点进去按卷浏览合并后的目录树。

export const STRUCT_ROOT = '/ufs/struct';

function text(value) {
  if (value === null || value === undefined) return '';
  return String(value);
}

function esc(value) {
  return text(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function decodePart(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

/**
 * `/ufs/struct` → { view:'root' }
 * `/ufs/struct/<volumeId>[/<rel…>]` → { view:'dir', volumeId, segments, rel }
 * 其它路径返回 { view:'none' }，让调用方继续按 bundle 处理。
 */
export function parseStructPath(path) {
  const raw = text(path).replace(/\/+$/, '');
  if (raw === STRUCT_ROOT) return { view: 'root' };
  if (!raw.startsWith(`${STRUCT_ROOT}/`)) return { view: 'none' };
  const parts = raw.slice(STRUCT_ROOT.length + 1).split('/').filter(Boolean).map(decodePart);
  if (!parts.length) return { view: 'root' };
  const volumeId = parts[0];
  const segments = parts.slice(1);
  return { view: 'dir', volumeId, segments, rel: segments.join('/') };
}

/** 卷内相对路径 → `/ufs/struct/<volumeId>/<rel>`。 */
export function structPath(volumeId, rel = '') {
  const segments = text(rel).split('/').filter(Boolean).map(encodeURIComponent);
  return `${STRUCT_ROOT}/${encodeURIComponent(text(volumeId))}${segments.length ? `/${segments.join('/')}` : ''}`;
}

/**
 * `/tree/<volumeId>/<rel>`（磁盘管理里的只读结构）→ `/ufs/struct/<volumeId>/<rel>`。
 * 保留路径里已有的编码，避免「同一段路径两处编码不同、点进去 404」。
 */
export function structPathFromTreePath(value) {
  const match = /^\/tree\/([^/]+)(\/.*)?$/.exec(text(value));
  if (!match) return text(value);
  return `${STRUCT_ROOT}/${match[1]}${match[2] || ''}`;
}

/**
 * 索引里的 `letter` 只认「单个盘符」（`C` / `c:`）。
 * 网盘卷（openlist 之类）常把挂载标识写成 `/BAIDU-130:`，那不是盘符，
 * 拼进标题会变成「/BAIDU-130: · openlist-baidu-130」，所以只在真是盘符时当盘符用。
 */
export function driveOf(value) {
  const raw = text(value);
  const stripped = raw.replace(/:$/, '');
  return /^[A-Za-z]$/.test(stripped) ? `${stripped.toUpperCase()}:` : '';
}

/** 行的主标题：有盘符就「D: · <volumeId>」，没有就只写 volumeId。 */
export function structVolumeLabel(volume) {
  const drive = driveOf(volume?.drive) || driveOf(volume?.letter);
  const id = text(volume?.volumeId);
  return drive ? `${drive} · ${id}` : id;
}

/** 卷清单上的一行元信息：分片数、来源主机、最近生成时间。 */
export function structVolumeMeta(volume, { bundleCount = 0, mountedLetter = '' } = {}) {
  const at = Number(volume?.generatedAt) || 0;
  const raw = text(volume?.drive || volume?.letter);
  const mountId = raw && !driveOf(raw) ? `挂载标识 ${raw}` : '';
  return [
    volume?.shards ? `分片 ${volume.shards} 份` : '',
    Array.isArray(volume?.sources) && volume.sources.length ? `来源 ${volume.sources.join('、')}` : '',
    at ? `最近生成 ${new Date(at).toLocaleString()}` : '',
    mountedLetter ? `本机 ${mountedLetter}:` : '本机未挂载',
    mountId,
    bundleCount ? `${bundleCount} 个 bundle 引用此卷` : '',
  ].filter(Boolean).join(' · ');
}

/** 根页那一行的副标题：卷数 + 最近生成时间；读不到时给原因。 */
export function structSummaryText(data) {
  if (!data?.ok) return text(data?.error) || '读不到结构清单';
  const volumes = Array.isArray(data.volumes) ? data.volumes : [];
  if (!volumes.length) return '数据组里还没有目录清单';
  const latest = volumes.reduce((max, item) => Math.max(max, Number(item.generatedAt) || 0), 0);
  return [
    `${volumes.length} 块卷`,
    latest ? `最近生成 ${new Date(latest).toLocaleString()}` : '',
    data.orphans ? `${data.orphans} 份分片未挂在任何主机索引上` : '',
  ].filter(Boolean).join(' · ');
}

/**
 * 卷清单 HTML。rows 上带 `data-action="ufs-struct-open"` 与 `data-path`，由 app.js 的点击分发处理。
 */
export function structVolumeRowsHtml(volumes, { mounted = new Map(), bundleCount = new Map() } = {}) {
  const list = Array.isArray(volumes) ? volumes : [];
  if (!list.length) return '';
  return list.map((volume) => {
    const key = text(volume?.volumeId).toLowerCase();
    const letter = mounted instanceof Map ? mounted.get(key) : mounted?.[key];
    const bundles = bundleCount instanceof Map ? (bundleCount.get(key) || 0) : (bundleCount?.[key] || 0);
    return `<div class="ufs-struct-row" data-action="ufs-struct-open" data-path="${esc(structPath(volume?.volumeId))}" title="只读浏览这块盘的目录结构（数据组 struct/ 合并结果）">
      <span class="icon icon-dir"></span>
      <span class="ufs-struct-name">${esc(structVolumeLabel(volume))}</span>
      <span class="ufs-struct-meta">${esc(structVolumeMeta(volume, { bundleCount: bundles, mountedLetter: letter || '' }))}</span>
    </div>`;
  }).join('');
}

/** 目录页的一行：目录可点进去，文件只占位（清单里没有内容）。 */
export function structDirRowHtml({ name, meta = '', path = '', kind = 'folder' }) {
  const isDir = kind !== 'file';
  const attrs = isDir && path
    ? ` data-action="ufs-struct-open" data-path="${esc(path)}" style="cursor:pointer"`
    : '';
  return `<div class="ufs-struct-row${isDir ? '' : ' ufs-struct-file'}"${attrs}>
    <span class="icon ${isDir ? 'icon-dir' : 'icon-file'}"></span>
    <span class="ufs-struct-name">${esc(name)}</span>
    <span class="ufs-struct-meta">${esc(meta)}</span>
  </div>`;
}
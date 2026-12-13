// UFS 副本引用的纯数据规则：value 的构造与反解、同名匹配。
//
// 一条 UFS 副本引用描述「这个本机文件，在某个 UFS bundle 里有一份同名快照」。
// value 统一成 `/ufs/<年>/<bundle 文件名>.jsonl/<节点 rel>`：
// bundle 文件写完就不再变，文件名唯一；bundleId 会因同一目录重复 archive 出现多份，
// 只有文件名能定位到具体那一份。

import { normalizeRel } from './copy-store.js';

export const UFS_REF_KIND = 'ufs';
const BUNDLE_EXT = '.jsonl';

export function parentRelOf(rel) {
  const parts = String(rel ?? '').split('/').filter(Boolean);
  return parts.slice(0, -1).join('/');
}

/** `ufs/2026/ufs-20261207-101500-abc123.jsonl` + `Photos/a.jpg` → `/ufs/2026/…jsonl/Photos/a.jpg`。 */
export function ufsRefValue(bundlePath, rel = '') {
  const path = String(bundlePath ?? '').trim().replace(/^\/+/, '');
  const lower = path.toLowerCase();
  if (!lower.startsWith('ufs/') || !lower.endsWith(BUNDLE_EXT)) return '';
  const clean = normalizeRel(rel);
  return `/${path}${clean ? `/${clean}` : ''}`;
}

/** 反解；不是 UFS 引用返回 null。rel 为空表示整个 bundle。 */
export function parseUfsRef(value) {
  const text = String(value ?? '').trim().replace(/^\/+/, '');
  const lower = text.toLowerCase();
  if (!lower.startsWith('ufs/')) return null;
  const cut = lower.indexOf(BUNDLE_EXT);
  if (cut < 0) return null;
  const bundlePath = text.slice(0, cut + BUNDLE_EXT.length);
  const bundleName = bundlePath.split('/').pop() || '';
  return {
    bundlePath,
    bundleName,
    year: bundlePath.split('/')[1] || '',
    rel: normalizeRel(text.slice(cut + BUNDLE_EXT.length)),
  };
}

/** 引用 id 由 value 决定：同一份 UFS 快照重复加入是同一行，不靠随机 id 去重。 */
export function ufsRefId(value) {
  const text = String(value ?? '');
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `cp_ufs_${hash.toString(36)}`;
}

/** 显示用短标签：`UFS 2026 · 20261207-101500-abc123`。 */
export function ufsRefLabel(parsed) {
  if (!parsed?.bundleName) return 'UFS';
  const short = parsed.bundleName.replace(/^ufs-/i, '').replace(/\.jsonl$/i, '');
  return `UFS ${parsed.year || ''} · ${short}`.replace('UFS  · ', 'UFS ');
}

function nameOf(item) {
  const text = String(item?.name ?? '');
  if (text) return text;
  const path = String(item?.path ?? item?.rel ?? '');
  return path.split(/[\\/]/).pop() || '';
}

/**
 * 本层同名匹配：本地目录的直接子文件 × UFS 该目录的直接子文件，按文件名（大小写不敏感）。
 * 不做递归——多层里同名会一对多，容易挂错；递归应改成按相对路径匹配。
 *
 * @returns {Array<{localPath,localName,localSize,rel,node,sameSize,value,duplicates}>}
 */
export function matchUfsDirFiles({ localFiles = [], nodes = [], rel = '', bundlePath = '' } = {}) {
  const parent = normalizeRel(rel);
  const byName = new Map();
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (node?.type !== 'file') continue;
    const nodeRel = normalizeRel(node.rel);
    if (parentRelOf(nodeRel) !== parent) continue;
    const key = nameOf(node).toLowerCase();
    if (!key) continue;
    const list = byName.get(key) || [];
    list.push({ ...node, rel: nodeRel });
    byName.set(key, list);
  }
  const rows = [];
  const seen = new Set();
  for (const local of Array.isArray(localFiles) ? localFiles : []) {
    if (!local?.path || local.dir) continue;
    if (seen.has(local.path.toLowerCase())) continue;
    const key = nameOf(local).toLowerCase();
    const hits = byName.get(key);
    if (!hits?.length) continue;
    seen.add(local.path.toLowerCase());
    const node = hits[0];
    const localSize = Number(local.size);
    const nodeSize = Number(node.size);
    rows.push({
      localPath: local.path,
      localName: nameOf(local),
      localSize: Number.isFinite(localSize) ? localSize : 0,
      rel: node.rel,
      node,
      sameSize: Number.isFinite(localSize) && Number.isFinite(nodeSize) && localSize === nodeSize,
      duplicates: hits.length,
      value: ufsRefValue(bundlePath, node.rel),
    });
  }
  return rows;
}
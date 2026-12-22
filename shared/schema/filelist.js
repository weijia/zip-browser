// 文件列表文档的形状与校验（可变文档，整体覆盖）。
// 它是投影：权威在 copies/，任何时候都能重建，所以这里只查结构，不查与账本是否一致。

import { issue } from '../result.js';
import { normalizeRel } from './copy.js';

export const COPY_REF_KINDS = new Set(['url', 'path', 'other', 'ufs']);

/** 一条文件列表里的副本引用（预留位置，不表示副本已存在）。 */
export function normalizeDocCopyRef(ref) {
  const id = String(ref?.id || '');
  const value = String(ref?.value || '');
  if (!id || !value) return null;
  const kind = COPY_REF_KINDS.has(ref?.kind) ? ref.kind : 'other';
  const out = {
    id,
    kind,
    value,
    label: String(ref?.label || ''),
    note: String(ref?.note || ''),
    addedAt: Number(ref?.addedAt) || 0,
  };
  const hash = String(ref?.hash || '').toLowerCase();
  if (kind === 'ufs' && /^sha256:[0-9a-f]{64}$/.test(hash)) out.hash = hash;
  return out;
}

/** 汇总字段：引用覆盖了多少文件、共多少条。 */
export function copyRefsSummary(files) {
  let fileCount = 0;
  let refCount = 0;
  for (const file of Array.isArray(files) ? files : []) {
    const list = Array.isArray(file?.copies) ? file.copies : [];
    if (!list.length) continue;
    fileCount += 1;
    refCount += list.length;
  }
  return { files: fileCount, refs: refCount };
}

/** 文档校验：path 必填、files 是数组、每项的 path 合法。 */
export function validateFileListDoc(doc) {
  const out = [];
  if (!doc || typeof doc !== 'object') return [issue('io', { detail: '文件列表不是对象' })];
  const relPath = normalizeRel(doc.path || '');
  if (!relPath) out.push(issue('io', { detail: '缺 path' }));
  if (!Array.isArray(doc.files)) {
    out.push(issue('io', { path: relPath, detail: 'files 不是数组' }));
    return out;
  }
  doc.files.forEach((file, index) => {
    if (!normalizeRel(file?.path)) {
      out.push(issue('io', { path: relPath, detail: `files[${index}] 缺 path` }));
    }
    if (file?.copies !== undefined && !Array.isArray(file.copies)) {
      out.push(issue('io', { path: relPath, detail: `files[${index}].copies 不是数组` }));
    }
  });
  if (doc.copyRefs !== undefined) {
    if (!doc.copyRefs || typeof doc.copyRefs !== 'object') {
      out.push(issue('io', { path: relPath, detail: 'copyRefs 不是对象' }));
    }
  }
  return out;
}
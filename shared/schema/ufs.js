// UFS 对象的形状与校验：bundle 文档、标签批次。
// 构造逻辑仍留在 ufs-store（下一步再搬），这里先定字段与合法性口径。

import { issue } from '../result.js';
import { normalizeHash, normalizeRel } from './copy.js';

export const BUNDLE_TYPES = new Set(['dir', 'file']);
export const TAG_OPS = new Set(['set', 'remove']);

/** 标签列表：去空、去重、保序。 */
export function normalizeTagList(tags) {
  const out = [];
  const seen = new Set();
  for (const tag of Array.isArray(tags) ? tags : []) {
    const value = String(tag ?? '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/**
 * 一条标签变更：有标签是 set，空标签是 remove。
 * rel 规范化后为空则视为无效，返回 null。
 */
export function makeTagEvent(change = {}) {
  const rel = normalizeRel(change.rel);
  if (!rel) return null;
  const tags = normalizeTagList(change.tags);
  return tags.length ? { op: 'set', rel, tags } : { op: 'remove', rel };
}

/** 一批标签变更（一个批次一个文档）。 */
export function makeTagBatch({ bundleId, changes, events, at = Date.now(), host = 'zip-browser' } = {}) {
  const list = (Array.isArray(events) ? events : (Array.isArray(changes) ? changes.map(makeTagEvent) : []))
    .filter(Boolean)
    .filter((event) => TAG_OPS.has(event.op) && normalizeRel(event.rel));
  if (!bundleId || !list.length) return null;
  return { version: 1, at, host, bundleId: String(bundleId), events: list };
}

/** bundle 文档校验：只查形状，不查与磁盘/远端是否一致。 */
export function validateBundleDoc(doc) {
  const out = [];
  if (!doc || typeof doc !== 'object') return [issue('io', { detail: 'bundle 不是对象' })];
  if (!String(doc.id || '')) out.push(issue('io', { detail: '缺 id' }));
  if (!BUNDLE_TYPES.has(doc.type)) out.push(issue('io', { path: doc.id, detail: `未知 type: ${doc.type}` }));
  const source = doc.source || {};
  const kind = String(source.kind || '');
  if (kind !== 'volume' && kind !== 'local') {
    out.push(issue('io', { path: doc.id, detail: `未知 source.kind: ${kind}` }));
  }
  if (kind === 'volume' && !String(source.volumeId || '')) {
    out.push(issue('no-local-path', { path: doc.id, detail: 'volume 源缺 volumeId' }));
  }
  if (kind === 'local' && !String(source.path || '')) {
    out.push(issue('no-local-path', { path: doc.id, detail: 'local 源缺 path' }));
  }
  const hash = normalizeHash(doc.hash);
  if (hash && !/^[0-9a-f]{64}$/.test(hash)) {
    out.push(issue('hash-missing', { path: doc.id, detail: 'hash 不是 64 位十六进制' }));
  }
  return out;
}

/** 标签批次校验。 */
export function validateTagBatch(batch) {
  const out = [];
  if (!batch || typeof batch !== 'object') return [issue('io', { detail: 'tag batch 不是对象' })];
  if (!String(batch.bundleId || '')) out.push(issue('io', { detail: '缺 bundleId' }));
  if (!Array.isArray(batch.events) || !batch.events.length) {
    out.push(issue('io', { detail: 'events 为空' }));
    return out;
  }
  batch.events.forEach((event, index) => {
    if (!TAG_OPS.has(event?.op)) {
      out.push(issue('io', { detail: `events[${index}] 未知 op` }));
    }
    if (!normalizeRel(event?.rel)) {
      out.push(issue('io', { detail: `events[${index}] 缺 rel` }));
    }
    if (event?.op === 'set' && !normalizeTagList(event?.tags).length) {
      out.push(issue('io', { detail: `events[${index}] set 但 tags 为空` }));
    }
  });
  return out;
}
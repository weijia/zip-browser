// 实体标签的派生索引。
//
// `tag-index.json` 只存每个 binding 已经算好的最终视图，不重新合并标签。
// 读取永远不写；只有显式 save / rebuild 才更新它。

import { TAG_INDEX_PATH } from './paths.js';
import { cleanTags } from './values.js';

export const INDEXED_SCOPES = Object.freeze(['volume', 'net', 'disk', 'partition']);

export function shouldIndexScope(scope) {
  return INDEXED_SCOPES.includes(scope);
}

export function emptyTagIndex() {
  return { v: 2, rev: 0, updatedAt: '', items: {} };
}

function normalizeItem(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const scope = String(value.scope || '');
  if (!shouldIndexScope(scope)) return null;
  return {
    scope,
    tags: cleanTags(value.tags),
    note: String(value.note || ''),
    updatedAt: String(value.updatedAt || ''),
    authority: String(value.authority || ''),
  };
}

export function normalizeTagIndex(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyTagIndex();
  const items = {};
  const source = raw.items && typeof raw.items === 'object' && !Array.isArray(raw.items) ? raw.items : {};
  for (const [key, value] of Object.entries(source)) {
    const item = normalizeItem(value);
    if (key && item) items[key] = item;
  }
  return {
    v: 2,
    rev: Number(raw.rev) || 0,
    updatedAt: String(raw.updatedAt || ''),
    items,
  };
}

function missingIndex(reason) {
  return { ...emptyTagIndex(), indexState: reason };
}

export async function readTagIndex(connected) {
  if (!connected?.fp) return missingIndex('unavailable');
  try {
    const text = await connected.fp.readFile(connected.pathFor(TAG_INDEX_PATH), 'utf8');
    const doc = normalizeTagIndex(JSON.parse(text));
    return { ...doc, indexState: 'ok' };
  } catch (err) {
    if (/ENOENT|not found|不存在/i.test(String(err?.message || ''))) return missingIndex('missing');
    return missingIndex('invalid');
  }
}

async function writeTagIndex(connected, doc, options = {}) {
  if (!connected?.fp) throw new Error('数据同步组尚未就绪，无法写入标签索引');
  const at = options.at ?? Date.now();
  const next = {
    v: 2,
    rev: (Number(doc.rev) || 0) + 1,
    updatedAt: new Date(at).toISOString(),
    items: doc.items,
  };
  await connected.fp.mkdir(connected.pathFor('.'), { recursive: true }).catch(() => {});
  await connected.fp.writeFile(connected.pathFor(TAG_INDEX_PATH), `${JSON.stringify(next, null, 2)}\n`);
  return { path: TAG_INDEX_PATH, rev: next.rev, updatedAt: next.updatedAt };
}

/**
 * 显式更新一个实体条目的索引。非实体作用域直接跳过。
 * 索引缺失 / 损坏时从空索引开始，不从事实账反推。
 */
export async function updateTagIndexEntry(connected, binding, view, options = {}) {
  if (!shouldIndexScope(binding?.scope)) return { skipped: true, path: TAG_INDEX_PATH };
  const current = await readTagIndex(connected);
  const items = { ...current.items };
  items[binding.key] = {
    scope: binding.scope,
    tags: cleanTags(view?.tags),
    note: String(view?.note || ''),
    updatedAt: String(view?.updatedAt || ''),
    authority: String(view?.authority || ''),
  };
  return writeTagIndex(connected, { ...current, items }, options);
}

/**
 * 显式重建索引：调用方给出已经算好的视图，不在这里读命名空间。
 * 索引是投影，不能反写事实账。
 */
export async function rebuildTagIndex(connected, views, options = {}) {
  const items = {};
  for (const view of Array.isArray(views) ? views : []) {
    if (!view?.key || !shouldIndexScope(view.scope)) continue;
    items[view.key] = {
      scope: view.scope,
      tags: cleanTags(view.tags),
      note: String(view.note || ''),
      updatedAt: String(view.updatedAt || ''),
      authority: String(view.authority || ''),
    };
  }
  return writeTagIndex(connected, { ...emptyTagIndex(), items }, options);
}

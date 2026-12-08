// 「所有存储」行上的人工标签与笔记。
//
// 存在数据同步组的 /host-disks/storage-meta.json，不塞进 host-disks.v2.json：
// 后者是遥测归并的产物，每次重新归并 / 写回都会整份重建，放在里面一定被冲掉。
// 本机再留一份 localStorage 副本：组没连上时照样能看、能改，连上后再补写。
//
// key 要跨次稳定：卷用 volumeId；分区没有 ID，用 主机名/磁盘SN/盘符；网盘用登记目录。
// 换机器、拔盘都不影响这些 key 指向同一条存储。

import { STORAGE_META_PATH } from './tags/paths.js';
import { storageMetaKey } from './tags/bindings.js';
import { cleanTags, parseTagText } from './tags/values.js';

export { STORAGE_META_PATH, storageMetaKey };

const LOCAL_KEY = 'zb:storage-meta';

const MAX_TAGS = 8;
const MAX_TAG_LEN = 16;
const MAX_NOTE_LEN = 200;

/** 标签文本：逗号 / 顿号 / 分号 / 空白都算分隔，去重、去空、限长。 */
export function parseTags(text) {
  return parseTagText(text, { maxCount: MAX_TAGS, maxLength: MAX_TAG_LEN });
}

function sanitizeTags(list) {
  return cleanTags(list, { maxCount: MAX_TAGS, maxLength: MAX_TAG_LEN });
}

/** 只认 tags / note；坏条目整条丢掉，不猜。 */
export function normalizeStorageMeta(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const items = source.items && typeof source.items === 'object' && !Array.isArray(source.items)
    ? source.items
    : source;
  const out = {};
  for (const [key, value] of Object.entries(items)) {
    if (!key || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    // 写坏的类型不猜：tags 给了却不是数组、note 给了却不是字符串，整条当没写过。
    if (value.tags !== undefined && !Array.isArray(value.tags)) continue;
    if (value.note !== undefined && typeof value.note !== 'string') continue;
    const tags = sanitizeTags(value.tags);
    const note = String(value.note ?? '').trim().slice(0, MAX_NOTE_LEN);
    if (!tags.length && !note) continue;
    out[key] = { tags, note, updatedAt: String(value.updatedAt || '') };
  }
  return out;
}

export function serializeStorageMeta(map) {
  return JSON.stringify({ v: 1, updatedAt: new Date().toISOString(), items: normalizeStorageMeta(map) }, null, 2);
}

function readLocal() {
  try { return normalizeStorageMeta(JSON.parse(localStorage.getItem(LOCAL_KEY) || 'null')); } catch { return {}; }
}
function writeLocal(map) {
  try { localStorage.setItem(LOCAL_KEY, JSON.stringify(normalizeStorageMeta(map))); } catch { /* 隐私模式 */ }
}

const isExists = (err) => /EEXIST|already exists|exists/i.test(String(err?.message || err));

async function ensureDir(fp, dir) {
  try { await fp.mkdir(dir, { recursive: true }); } catch (err) { if (!isExists(err)) throw err; }
}

/** 写文本（照 host-disks-panel 的口径：不用 unlink / rename，刷新目录后直接覆盖）。 */
async function writeText(fp, path, text) {
  const dir = path.slice(0, path.lastIndexOf('/')) || '/';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try { await fp.writeFile(path, text); return; } catch (err) {
      if (!isExists(err)) throw err;
      await fp.readdir(dir).catch(() => {});
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  throw new Error(`写入 ${path} 失败：同名文件一直无法覆盖`);
}

async function readRemote() {
  const { getConnectedFs } = await import('./manifest-sync.js');
  const connected = getConnectedFs();
  if (!connected?.fp) return { map: null, error: '同步组未连接' };
  try {
    const text = await connected.fp.readFile(connected.pathFor(STORAGE_META_PATH), 'utf8');
    const parsed = typeof text === 'string' ? JSON.parse(text) : null;
    return { map: normalizeStorageMeta(parsed), error: '' };
  } catch (err) {
    if (/ENOENT|not found|不存在/i.test(String(err?.message || err))) return { map: {}, error: '' };
    return { map: null, error: err?.message || String(err) };
  }
}

/**
 * 读标签：数据组优先，读不到用本机副本。
 * 返回 { map, from: 'group'|'local', error }，永远不抛。
 */
export async function loadStorageMeta() {
  const { map, error } = await readRemote();
  if (map) {
    // 数据组是权威：读到了就以它为准，同时刷新本机副本。
    writeLocal(map);
    return { map, from: 'group', error: '' };
  }
  return { map: readLocal(), from: 'local', error };
}

/** 改一条存储的标签 / 笔记：先写本机，再写数据组；组写失败不算白改。 */
export async function saveStorageMeta(key, { tags = [], note = '' } = {}) {
  const k = String(key || '').trim();
  if (!k) throw new Error('缺少存储 key');
  const { map } = await readRemote();
  const base = map || readLocal();
  const next = { ...base };
  const clean = { tags: sanitizeTags(tags), note: String(note || '').trim().slice(0, MAX_NOTE_LEN), updatedAt: new Date().toISOString() };
  if (!clean.tags.length && !clean.note) delete next[k];
  else next[k] = clean;
  writeLocal(next);

  const { getConnectedFs } = await import('./manifest-sync.js');
  const connected = getConnectedFs();
  if (!connected?.fp) return { map: next, saved: false, error: '同步组未连接：标签只存在本机' };
  try {
    const path = connected.pathFor(STORAGE_META_PATH);
    await ensureDir(connected.fp, path.slice(0, path.lastIndexOf('/')));
    await writeText(connected.fp, path, serializeStorageMeta(next));
    return { map: next, saved: true, error: '' };
  } catch (err) {
    return { map: next, saved: false, error: err?.message || String(err) };
  }
}

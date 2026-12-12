// 非本机卷的只读浏览数据层：数据组 /struct 的目录树（dir-struct-gen 的 folders）
// 与 /file-list 的文件列表。
//
// 读取口径：
//   * struct/<host>.json、struct/zip-browser.<host>.json 是主机索引（含 mounts[].files，
//     列出该卷在远端累积的全部分片基名）；struct/<volumeKey>.<时间戳>.json 是卷分片（children 树）。
//     同一 volumeId 的多份分片要合并成一棵树（目录取并集，文件属性按 updatedAt 取新）。
//   * file-list/<volumeKey>/<盘符>/<目录层级>/files.json 是该目录的文件列表（zip-browser 导出），
//     超长/非法路径会落到哈希回退片；读取时按 mirrorPathFor() 现算路径，再沿祖先目录找递归片。
//
// 这里只读数据组，不访问本地磁盘；解析结果有 2–5 分钟内存缓存。

import { getConnectedFs } from './manifest-sync.js';
import { readJson } from './data-group-fs.js';
import { sanitizeKey } from './manifest-export.js';
import { mirrorPathFor } from './file-list-export.js';

const SHARD_NAME_RE = /\.\d{10,}\.json$/i;
// 分片基名（去掉 .json 之后的 `<volumeKey>.<createdTime>`）里尾部的时间戳。
const SHARD_BASE_RE = /\.\d{10,}$/;
// 合并容差：多机时钟不同步，节点时间相差不超过这就是「同时」，改按 part.id 兜底。
const MERGE_TOLERANCE_MS = 5 * 60 * 1000;
const STRUCT_LIST_TTL_MS = 60 * 1000;
const TREE_TTL_MS = 5 * 60 * 1000;
const FILE_TTL_MS = 2 * 60 * 1000;
const RESOLVE_TTL_MS = 2 * 60 * 1000;
const treeCache = new Map();
const fileCache = new Map();
const indexCache = new Map(); // struct/<索引名>.json → { at, doc }：同一主机索引被多卷共用
const resolveCache = new Map(); // volumeId → { at, data }：分片基名/盘符解析结果
let structListCache = null;     // /struct 的卷清单（60 秒）

function text(value) {
  if (value === null || value === undefined) return '';
  return String(value);
}
function lower(value) {
  return text(value).trim().toLowerCase();
}
function baseName(file) {
  return text(file).replace(/\.json$/i, '');
}
function sortNodes(list) {
  return list.sort((a, b) => {
    const fa = a.type === 'file' ? 1 : 0;
    const fb = b.type === 'file' ? 1 : 0;
    if (fa !== fb) return fa - fb;
    return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN', { numeric: true });
  });
}

/** 目录树节点克隆（只保留渲染需要 + 合并需要的字段）。 */
function cloneNode(node) {
  const out = { name: text(node.name), type: node.type === 'file' ? 'file' : 'folder' };
  for (const key of ['size', 'sizeOnDisk', 'fileCount', 'totalSize', 'totalSizeOnDisk', 'updatedAt', 'leaf', 'sizePartial', 'volumeId', 'tags']) {
    if (node[key] !== undefined && node[key] !== null) out[key] = node[key];
  }
  if (out.type === 'folder') out.children = [];
  return out;
}

function epochOf(node) {
  const value = node?.updatedAt;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(text(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function keepMax(current, value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(Number(current) || 0, n) : current;
}

/** 同名节点合并：目录 children 取并集；文件属性取更新的那份（updatedAt 大的为准）。 */
function mergeNode(into, node) {
  const tags = [...new Set([...(into.tags || []), ...(node.tags || [])])];
  if (tags.length) into.tags = tags;
  else delete into.tags;
  if (!into.volumeId && node.volumeId) into.volumeId = node.volumeId;
  if (node.sizePartial === true) into.sizePartial = true;
  if (into.type === 'folder') {
    into.fileCount = keepMax(into.fileCount, node.fileCount);
    into.totalSize = keepMax(into.totalSize, node.totalSize);
    into.totalSizeOnDisk = keepMax(into.totalSizeOnDisk, node.totalSizeOnDisk);
    // leaf 只有在所有分片都说「没有子目录」时才成立
    if (into.leaf === undefined) into.leaf = node.leaf;
    else if (node.leaf === false) into.leaf = false;
    into.children = mergeChildren([into.children || [], Array.isArray(node.children) ? node.children : []]);
    return;
  }
  // 时间相差 ≤5 分钟不算「更新」：多机时钟不同步，这种差距说明两边的 updatedAt 不可比，
  // 谁赢由分片顺序（part.id 大者在前）决定，保证同一批分片永远合出同一棵树。
  const newer = epochOf(node) - epochOf(into) > MERGE_TOLERANCE_MS;
  if (newer) {
    if (node.size !== undefined) into.size = node.size;
    if (node.sizeOnDisk !== undefined) into.sizeOnDisk = node.sizeOnDisk;
    if (node.updatedAt !== undefined) into.updatedAt = node.updatedAt;
  } else {
    if (into.size === undefined && node.size !== undefined) into.size = node.size;
    if (into.sizeOnDisk === undefined && node.sizeOnDisk !== undefined) into.sizeOnDisk = node.sizeOnDisk;
    if (into.updatedAt === undefined && node.updatedAt !== undefined) into.updatedAt = node.updatedAt;
  }
}

/**
 * 纯函数：多组 children 数组 → 合并后的 children（目录优先 + 名字排序）。
 * 目录取并集（某台机没扫到某目录也不抹掉别人的），文件按 updatedAt 取新。
 */
export function mergeChildren(lists) {
  const map = new Map();
  for (const list of Array.isArray(lists) ? lists : []) {
    for (const node of Array.isArray(list) ? list : []) {
      if (!node || !text(node.name)) continue;
      const key = `${node.type === 'file' ? 'file' : 'folder'}\u0000${text(node.name).toLowerCase()}`;
      const existing = map.get(key);
      if (existing) mergeNode(existing, node);
      else {
        const clone = cloneNode(node);
        if (clone.type === 'folder') clone.children = mergeChildren([Array.isArray(node.children) ? node.children : []]);
        map.set(key, clone);
      }
    }
  }
  return sortNodes([...map.values()]);
}

/** 分片的合并优先级：generatedAt 新的先合，同时刻 part.id 大的先合（字典序）。 */
function rankOf(doc) {
  return { at: epochOf(doc), id: text(doc?.part?.id ?? doc?.id ?? '') };
}
function compareRankDesc(a, b) {
  const ra = rankOf(a);
  const rb = rankOf(b);
  if (ra.at !== rb.at) return rb.at - ra.at;
  return rb.id.localeCompare(ra.id);
}

/**
 * 规则 8：每个统计值取「分片给的整棵子树值」与「合并后可见子项之和」的较大者。
 * 两个口径都要，单独取任一都会错：子树值包含没在清单里列出的子项；
 * 而多机合并后可见子项之和可能超过某一台机统计到的值。
 */
function finalizeCounts(node) {
  if (!node || node.type === 'file') return node;
  const children = Array.isArray(node.children) ? node.children : [];
  for (const child of children) finalizeCounts(child);
  let files = 0;
  let size = 0;
  let onDisk = 0;
  let anyFiles = false;
  let anySize = false;
  let anyOnDisk = false;
  let partial = false;
  for (const child of children) {
    if (child.type === 'file') {
      files += 1;
      anyFiles = true;
      if (Number.isFinite(Number(child.size)) && child.size !== undefined && child.size !== null) {
        size += Number(child.size);
        anySize = true;
        onDisk += Number(child.sizeOnDisk ?? child.size);
        anyOnDisk = true;
      }
    } else {
      if (child.fileCount !== undefined && child.fileCount !== null) {
        files += Number(child.fileCount) || 0;
        anyFiles = true;
      }
      if (child.totalSize !== undefined && child.totalSize !== null) {
        size += Number(child.totalSize) || 0;
        anySize = true;
      }
      if (child.totalSizeOnDisk !== undefined && child.totalSizeOnDisk !== null) {
        onDisk += Number(child.totalSizeOnDisk) || 0;
        anyOnDisk = true;
      }
    }
    if (child.sizePartial === true) partial = true;
  }
  if (anyFiles) node.fileCount = Math.max(Number(node.fileCount) || 0, files);
  if (anySize) node.totalSize = Math.max(Number(node.totalSize) || 0, size);
  if (anyOnDisk) node.totalSizeOnDisk = Math.max(Number(node.totalSizeOnDisk) || 0, onDisk);
  if (partial && node.sizePartial !== true) node.sizePartial = true;
  return node;
}

/** 纯函数：把同一 volumeId 的多份 struct 分片合并成一棵卷根节点（可能为 null）。 */
export function mergeStructTrees(docs) {
  const roots = (Array.isArray(docs) ? docs : []).filter((doc) => doc && typeof doc === 'object'
    && Array.isArray(doc.children));
  if (!roots.length) return null;
  // 先按优先级排序再合并：mergeChildren 里「同时」保留先出现的那份，
  // 于是 part.id 大 / 生成时间新的分片自然成为取舍依据。
  const ordered = roots.slice().sort(compareRankDesc);
  const root = { name: '', type: 'folder', children: mergeChildren(ordered.map((doc) => doc.children)) };
  for (const doc of ordered) {
    if (!root.name && text(doc.name)) root.name = text(doc.name);
    if (!root.volumeId && doc.volumeId) root.volumeId = text(doc.volumeId);
    root.fileCount = keepMax(root.fileCount, doc.fileCount);
    root.totalSize = keepMax(root.totalSize, doc.totalSize);
    root.totalSizeOnDisk = keepMax(root.totalSizeOnDisk, doc.totalSizeOnDisk);
    if (doc.sizePartial === true) root.sizePartial = true;
    if (Array.isArray(doc.sources)) root.sources = [...new Set([...(root.sources || []), ...doc.sources.map(text).filter(Boolean)])];
    const at = epochOf(doc);
    if (at > epochOf(root)) root.updatedAt = doc.updatedAt;
  }
  return finalizeCounts(root);
}

/** 纯函数：按路径段（从卷根往下）找目录节点；找不到返回 null。 */
export function findTreeNode(children, segments) {
  let level = Array.isArray(children) ? children : [];
  let node = null;
  for (const segment of Array.isArray(segments) ? segments : []) {
    const hit = level.find((item) => item && item.type !== 'file' && text(item.name).toLowerCase() === lower(segment));
    if (!hit) return null;
    node = hit;
    level = Array.isArray(hit.children) ? hit.children : [];
  }
  return node || { name: '', type: 'folder', children: level, virtualRoot: true };
}

/** 读 struct/ 下的文件名；数据组未连接时抛错。 */
async function listStructNames(connected) {
  const names = await connected.fp.readdir(connected.pathFor('struct'));
  return (Array.isArray(names) ? names : []).map((name) => text(name).replace(/\/+$/, '')).filter((name) => /\.json$/i.test(name));
}

/** 读并缓存主机索引（多块卷共用同一个索引文件，避免逐卷重复读）。失败也缓存 null，短的 TTL 内不再重试。 */
async function readIndexDoc(connected, name) {
  const hit = indexCache.get(name);
  if (hit && Date.now() - hit.at < RESOLVE_TTL_MS) return hit.doc;
  let doc = null;
  try { doc = await readJson(connected.fp, connected.pathFor(`struct/${name}`)); } catch { doc = null; }
  indexCache.set(name, { at: Date.now(), doc });
  return doc;
}

/** 从主机索引里找该卷的分片基名；索引缺失时按文件名包含 volumeKey 回退。 */
export async function resolveShardBases(connected, names, volumeId) {
  const wanted = lower(volumeId);
  const key = sanitizeKey(volumeId);
  const bases = new Set();
  const sources = [];
  let drive = '';
  const indexNames = names.filter((name) => !SHARD_NAME_RE.test(name));
  for (const name of indexNames) {
    const doc = await readIndexDoc(connected, name);
    if (!Array.isArray(doc?.mounts)) continue;
    for (const mount of doc.mounts) {
      if (!mount || typeof mount !== 'object') continue;
      if (lower(mount.volumeId) !== wanted) continue;
      const files = Array.isArray(mount.files) ? mount.files : (mount.file ? [mount.file] : []);
      for (const file of files) {
        const base = baseName(typeof file === 'string' ? file : file?.file);
        if (base) bases.add(base);
      }
      if (text(mount.letter)) drive = text(mount.letter);
      if (text(doc.source)) sources.push(text(doc.source));
    }
  }
  if (!bases.size && key) {
    // 回退：分片/固定名里带 volumeKey 的都算（如 zip-browser.<host>.<key>.json）
    for (const name of names) {
      const base = baseName(name);
      if (base.toLowerCase().includes(key.toLowerCase())) bases.add(base);
    }
  }
  return { bases: [...bases].sort((a, b) => a.localeCompare(b)), sources: [...new Set(sources)], drive };
}

/**
 * 读某卷的目录树（合并全部分片）。
 * 返回 { ok, tree, name, drive, sources, bases, error }；tree 是卷根的子项数组。
 */
export async function loadVolumeTree(volumeId, { force = false } = {}) {
  const key = lower(volumeId);
  if (!key) return { ok: false, tree: [], error: '缺少 volumeId' };
  if (!force) {
    const hit = treeCache.get(key);
    if (hit && Date.now() - hit.at < TREE_TTL_MS) return hit.data;
  }
  const connected = getConnectedFs();
  if (!connected) return { ok: false, tree: [], error: '同步组未连接：请先在「同步收藏」面板连接数据组' };
  try {
    let resolved = resolveCache.get(key);
    if (!resolved || Date.now() - resolved.at >= RESOLVE_TTL_MS) {
      const names = await listStructNames(connected);
      resolved = { at: Date.now(), data: await resolveShardBases(connected, names, volumeId) };
      resolveCache.set(key, resolved);
    }
    const bases = resolved.data?.bases || [];
    const docs = [];
    for (const base of bases) {
      try {
        const doc = await readJson(connected.fp, connected.pathFor(`struct/${base}.json`));
        if (doc && typeof doc === 'object') docs.push(doc);
      } catch { /* 单个分片坏了不影响其它分片 */ }
    }
    const root = mergeStructTrees(docs);
    const data = {
      ok: Boolean(root),
      tree: root?.children || [],
      name: root?.name || '',
      drive: resolved.data?.drive || '',
      sources: resolved.data?.sources || [],
      bases,
      shardCount: docs.length,
      error: root ? '' : '数据组里没有这个卷的 struct 分片',
    };
    treeCache.set(key, { at: Date.now(), data });
    return data;
  } catch (err) {
    return { ok: false, tree: [], error: err?.message || String(err) };
  }
}

function normalizeRel(value) {
  return text(value).replace(/\\/g, '/').split('/').filter(Boolean).join('/');
}
function parentRel(hostRel) {
  const index = hostRel.lastIndexOf('/');
  return index < 0 ? '' : hostRel.slice(0, index);
}

/**
 * 读一个目录的 file-list 文件列表。
 * @param {object} options { volumeId, drive, rel }
 * rel 是卷根内的相对路径（不含盘符）。
 * 返回 { found, files, incomplete, truncated, dir, note }。
 */
export async function readDirFiles({ volumeId, drive, rel, force = false } = {}) {
  const key = `${lower(volumeId)}|${lower(drive)}|${normalizeRel(rel)}`;
  if (!force) {
    const hit = fileCache.get(key);
    if (hit && Date.now() - hit.at < FILE_TTL_MS) return hit.data;
  }
  const connected = getConnectedFs();
  if (!connected) return { found: false, files: [], note: '同步组未连接' };
  const volumeKey = text(volumeId);
  // 清单 / file-list 的 host-relative 路径都以「大写盘符 + 冒号」开头（C:/Users/...）。
  const driveLetter = text(drive).replace(/:$/, '').toUpperCase();
  if (!driveLetter || !/[A-Za-z]/.test(driveLetter)) return { found: false, files: [], note: '缺少盘符，无法定位 file-list' };
  const driveTag = `${driveLetter}:`;

  const segments = normalizeRel(rel).split('/').filter(Boolean);
  const wantedDir = `${driveTag}${segments.length ? `/${segments.join('/')}` : ''}`;
  const files = [];
  const seen = new Set();
  let found = false;
  let incomplete = false;
  let truncated = false;
  let dir = '';
  const warnings = [];

  // 先读当前目录自己的片，再沿祖先读递归导出的片（祖先片里也含本目录的直属文件）。
  for (let depth = segments.length; depth >= 0; depth -= 1) {
    const dirRel = segments.slice(0, depth).join('/');
    const hostRel = `${driveTag}${dirRel ? `/${dirRel}` : ''}`;
    const target = mirrorPathFor(hostRel, volumeKey);
    let doc;
    try {
      doc = await readJson(connected.fp, connected.pathFor(target.path));
    } catch {
      continue;
    }
    if (!doc || doc.removed) continue;
    found = true;
    dir = text(doc.dir);
    if (doc.incomplete === true) incomplete = true;
    if (doc.truncated === true) truncated = true;
    const want = wantedDir;
    for (const file of (Array.isArray(doc.files) ? doc.files : [])) {
      const path = text(file?.path);
      if (!path) continue;
      if (lower(parentRel(path)) !== lower(want)) continue;
      const id = lower(path);
      if (seen.has(id)) continue;
      seen.add(id);
      files.push({
        name: text(file.name) || path.split('/').pop(),
        path,
        size: Number(file.size) || 0,
        sizeOnDisk: Number(file.sizeOnDisk ?? file.size) || 0,
        mtime: Number(file.mtime) || 0,
        tags: Array.isArray(file.tags) ? file.tags : [],
      });
    }
    if (doc.fallbackPath === true) warnings.push('该目录文件列表落在哈希回退片');
  }

  // 卷根额外带一份手工加入的散文件。
  if (!segments.length) {
    try {
      const picked = await readJson(connected.fp, connected.pathFor(`file-list/${sanitizeKey(volumeKey)}/_picked.json`));
      if (picked && !picked.removed) {
        found = true;
        for (const file of (Array.isArray(picked.files) ? picked.files : [])) {
          const path = text(file?.path);
          if (!path) continue;
          const id = lower(path);
          if (seen.has(id)) continue;
          seen.add(id);
          files.push({
            name: text(file.name) || path.split('/').pop(),
            path,
            size: Number(file.size) || 0,
            sizeOnDisk: Number(file.sizeOnDisk ?? file.size) || 0,
            mtime: Number(file.mtime) || 0,
            tags: Array.isArray(file.tags) ? file.tags : [],
            picked: true,
          });
        }
      }
    } catch { /* 没有 _picked 片是常态 */ }
  }

  files.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
  const data = {
    found,
    files,
    incomplete,
    truncated,
    dir,
    note: found ? warnings.join('；') : '该目录没有导出文件列表，只有目录结构',
  };
  fileCache.set(key, { at: Date.now(), data });
  return data;
}

/**
 * 纯函数：从 `struct/` 的文件名与主机索引内容算出卷清单。
 * @param {string[]} names struct/ 下的全部文件名
 * @param {(name: string) => object|null} readIndex 取某个主机索引（非分片文件）的解析结果
 */
export function structVolumeIndex(names, readIndex) {
  const all = (Array.isArray(names) ? names : []).map((name) => text(name)).filter(Boolean);
  const indexNames = all.filter((name) => !SHARD_NAME_RE.test(name));
  const map = new Map();
  const indexedBases = new Set();
  for (const name of indexNames) {
    const doc = readIndex(name);
    if (!Array.isArray(doc?.mounts)) continue;
    const source = text(doc.source);
    const at = Number(doc.generatedAt) || 0;
    for (const mount of doc.mounts) {
      const volumeId = text(mount?.volumeId);
      if (!volumeId) continue;
      const key = lower(volumeId);
      const entry = map.get(key) || {
        volumeId, letter: '', bases: new Set(), sources: new Set(), indexes: new Set(), generatedAt: 0,
      };
      const files = Array.isArray(mount.files) ? mount.files : (mount.file ? [mount.file] : []);
      for (const file of files) {
        const base = baseName(typeof file === 'string' ? file : file?.file);
        if (!base) continue;
        entry.bases.add(base);
        indexedBases.add(lower(base));
      }
      if (text(mount.letter)) entry.letter = text(mount.letter);
      if (source) entry.sources.add(source);
      if (at > entry.generatedAt) entry.generatedAt = at;
      entry.indexes.add(name);
      map.set(key, entry);
    }
  }
  // 没被任何主机索引引用的分片：按 `<volumeKey>.` 前缀归到同名卷；归不上的只计数。
  const byKey = new Map();
  for (const entry of map.values()) byKey.set(lower(sanitizeKey(entry.volumeId)), entry);
  let orphans = 0;
  for (const name of all.filter((item) => SHARD_NAME_RE.test(item))) {
    const base = baseName(name);
    if (indexedBases.has(lower(base))) continue;
    const volumeKey = base.replace(SHARD_BASE_RE, '');
    const entry = byKey.get(lower(volumeKey));
    if (entry) entry.bases.add(base);
    else orphans += 1;
  }
  const volumes = [...map.values()].map((entry) => ({
    volumeId: entry.volumeId,
    letter: entry.letter,
    drive: entry.letter ? `${String(entry.letter).replace(/:$/, '').toUpperCase()}:` : '',
    shards: entry.bases.size,
    sources: [...entry.sources].sort(),
    indexes: [...entry.indexes].sort(),
    generatedAt: entry.generatedAt,
  })).sort((a, b) => {
    // 有盘符的在前，按盘符字母序（不能用 localeCompare：它会把 '~' 排到 'C:' 前面）。
    if (!a.drive !== !b.drive) return a.drive ? -1 : 1;
    if (a.drive !== b.drive) return a.drive < b.drive ? -1 : 1;
    return a.volumeId.localeCompare(b.volumeId);
  });
  return { volumes, orphans, files: all.length };
}

/**
 * 读数据组 `struct/` 的卷清单：只看主机索引（`mounts[].files`），不逐份解析整棵树。
 * 返回 { ok, volumes:[{volumeId, letter, drive, shards, sources, indexes, generatedAt}], orphans, error }。
 * orphans 是「文件名按前缀归不到任何已索引卷」的分片数——通常是主机索引被删了，卷树仍能靠前缀读到。
 */
export async function listStructVolumes({ force = false } = {}) {
  if (!force && structListCache && Date.now() - structListCache.at < STRUCT_LIST_TTL_MS) return structListCache.data;
  const connected = getConnectedFs();
  if (!connected) {
    return { ok: false, volumes: [], orphans: 0, error: '同步组未连接：请先在「同步收藏」面板连接数据组' };
  }
  let names = [];
  try {
    names = await listStructNames(connected);
  } catch (err) {
    return { ok: false, volumes: [], orphans: 0, error: err?.message || String(err) };
  }
  const docs = new Map();
  for (const name of names) {
    if (SHARD_NAME_RE.test(name)) continue;
    docs.set(name, await readIndexDoc(connected, name));
  }
  const data = { ok: true, ...structVolumeIndex(names, (name) => docs.get(name) || null) };
  structListCache = { at: Date.now(), data };
  return data;
}

/** 清空缓存（数据组切换 / 重新写回后调用）。 */
export function invalidateVolumeTree() {
  treeCache.clear();
  fileCache.clear();
  indexCache.clear();
  resolveCache.clear();
  structListCache = null;
}

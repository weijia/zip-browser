// 卷身份标记 `.dir-struct-id`：位置解析、写入降级、深扫候选、删除、审计。
//
// 规则（见 my-data/docs/formats/dir-struct-manifest-format.md「磁盘稳定身份」）：
//   候选位置固定三级：<盘根>/.dir-struct-id → <盘根>/codes/.dir-struct-id → <盘根>/archive/.dir-struct-id
//   codes / archive 只在目录已存在时才进候选，绝不代建目录（不许为了放 36 字节在别人盘上造目录）。
//   读侧只读：GET /api/hostinfo 走 readMarker，绝不顺手补写。
//   写侧只在显式动作里：POST /api/volume-marker（create / restore / delete）。
//
// 这里不判断「这盘是不是新盘」——那在记录层面判不出来。写入决策由调用方拿到
// candidates + claim + usage 之后交给人，本模块只提供事实：文件在哪、写不写得进去。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 卷身份标记文件名，与 dir-struct-gen 一致。 */
export const VOLUME_MARKER = '.dir-struct-id';

/** 与 dir-struct-gen 同口径：去掉首尾空白后只接受 uuid 形状（含卷序列号 `BEDE-7CA6` 之外的 uuid v4）。 */
export const MARKER_ID_RE = /^[0-9a-fA-F-]{8,}$/;

/** 盘根不可写时的降级目录，顺序即优先级。 */
export const MARKER_SUBDIRS = ['codes', 'archive'];

/** 深扫跳过：系统目录、包缓存、以及本工具自己的墓碑目录（里面不会有盘标记）。 */
export const SCAN_SKIP = new Set([
  'System Volume Information', '$RECYCLE.BIN', 'RECYCLER', 'RECYCLED',
  'node_modules', '.git', '.meta', '.Trash',
]);

export function parseMarkerId(text) {
  const value = String(text ?? '').trim();
  return MARKER_ID_RE.test(value) ? value : null;
}

function isDir(target) {
  try { return fs.statSync(target).isDirectory(); } catch { return false; }
}

function readOne(file, io = fs) {
  try { return parseMarkerId(io.readFileSync(file, 'utf8')); } catch { return null; }
}

/** 同步小睡：FUSE / 网络盘落盘有延迟，读回校验要给它几次机会。 */
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) { /* 退化自旋 */ }
  }
}

/**
 * 写完读回校验。
 *
 * 为的是这类盘：rclone / FUSE 的网络盘，`write` 走本地缓存直接返回成功，
 * 真正的上传在后台失败，文件根本没落到远端——不读回就会把「没写进去」报成成功。
 * 期间还允许几次重试，避免把「刚落盘但还没可见」误判成失败。
 */
function verifyWritten(file, id, { io = fs, tries = 3, delayMs = 120 } = {}) {
  for (let i = 0; i < tries; i += 1) {
    if (i > 0) sleepSync(delayMs);
    if (readOne(file, io) === id) return null;
  }
  const actual = (() => {
    try { return String(io.readFileSync(file, 'utf8')).trim().slice(0, 64); } catch (err) { return `读不到（${err?.code || 'ERROR'}）`; }
  })();
  return `ESILENT：写完读回不是刚写的值（实际 ${actual || '空'}），盘可能只读或远端写入失败`;
}

/**
 * 候选位置（盘根恒在；codes/archive 只在目录已存在时加入）。
 * @returns {{path: string, where: 'root'|'codes'|'archive', dir: string}[]}
 */
export function markerPositions(root, { subdirs = MARKER_SUBDIRS } = {}) {
  if (!root) return [];
  const base = String(root);
  const out = [{ path: path.join(base, VOLUME_MARKER), where: 'root', dir: base }];
  for (const name of subdirs) {
    const dir = path.join(base, name);
    if (!isDir(dir)) continue;
    out.push({ path: path.join(dir, VOLUME_MARKER), where: name, dir });
  }
  return out;
}

/**
 * 只读：按候选顺序找第一个合法标记。
 * 返回 { id, via, path, tried }；都没有时 { id: null, via: null, path: null }。
 * via 形如 `marker:root` / `marker:codes` / `marker:archive`，页面据此显示「身份来源」。
 */
export function readMarker(root) {
  const tried = [];
  for (const pos of markerPositions(root)) {
    tried.push(pos.path);
    const id = readOne(pos.path);
    if (id) return { id, via: `marker:${pos.where}`, path: pos.path, tried };
  }
  return { id: null, via: null, path: null, tried };
}

/**
 * 只读的异步版：判定顺序、返回值与 readMarker 完全一致。
 *
 * 为什么要两份：网络盘 / rclone-FUSE 盘上 `statSync`、`readFileSync` 会真等 IO，
 * 一条 X: 盘转两秒，同步版就把 Node 事件循环卡两秒——/api/hostinfo 冷启动时
 * 连静态文件请求都要陪等。异步版给 hostinfo 的卷身份探测用，同步版留给
 * 只写标记那类显式动作（本来就是人点一下等结果）。
 */
export async function readMarkerAsync(root) {
  if (!root) return { id: null, via: null, path: null, tried: [] };
  const tried = [];
  const positions = [{ path: path.join(String(root), VOLUME_MARKER), where: 'root', dir: String(root) }];
  for (const name of MARKER_SUBDIRS) {
    const dir = path.join(String(root), name);
    let dirOk = false;
    try { dirOk = (await fs.promises.stat(dir)).isDirectory(); } catch { dirOk = false; }
    if (dirOk) positions.push({ path: path.join(dir, VOLUME_MARKER), where: name, dir });
  }
  for (const pos of positions) {
    tried.push(pos.path);
    let id = null;
    try { id = parseMarkerId(await fs.promises.readFile(pos.path, 'utf8')); } catch { id = null; }
    if (id) return { id, via: `marker:${pos.where}`, path: pos.path, tried };
  }
  return { id: null, via: null, path: null, tried };
}

/**
 * 写标记：按顺序尝试，写不进（EPERM / EACCES / EROFS / 静默失败）就降级下一个已存在的候选目录。
 * 三个都写不进就不写——调用方按既有回退走卷序列号，不要编一个值。
 * @returns {{ok: boolean, path?: string, via?: string, attempts: {path: string, error: string}[], error?: string}}
 */
export function writeMarker(root, value, { overwrite = true, positions = null, io = fs } = {}) {
  const id = parseMarkerId(value);
  if (!id) return { ok: false, attempts: [], error: '标记内容不是合法的卷标识（uuid）' };
  const attempts = [];
  const list = positions || markerPositions(root);
  if (!list.length) return { ok: false, attempts, error: '没有可用位置（盘符为空）' };
  for (const pos of list) {
    if (!overwrite) {
      const existing = readOne(pos.path, io);
      if (existing) {
        attempts.push({ path: pos.path, error: `已存在 ${existing}，未覆盖` });
        continue;
      }
    }
    try {
      io.writeFileSync(pos.path, `${id}\n`, { encoding: 'utf8', flag: 'w' });
      const silent = verifyWritten(pos.path, id, { io });
      if (!silent) return { ok: true, path: pos.path, via: `marker:${pos.where}`, attempts };
      attempts.push({ path: pos.path, error: silent });
      // 静默失败可能留下一个空壳或旧值，别把残骸留在盘上。
      try { if (!readOne(pos.path, io)) io.unlinkSync?.(pos.path); } catch { /* 清不掉也不影响结论 */ }
    } catch (err) {
      attempts.push({ path: pos.path, error: `${err?.code || 'ERROR'}：${err?.message || '写入失败'}` });
    }
  }
  return { ok: false, attempts, error: '所有候选位置都写不进（盘根只读且无可写的子目录）' };
}

/** 撤销：删掉所有候选位置的标记。返回删了哪些、哪些删不掉。 */
export function removeMarker(root, { io = fs } = {}) {
  const removed = [];
  const attempts = [];
  for (const pos of markerPositions(root)) {
    const id = readOne(pos.path, io);
    if (!id) continue;
    try {
      io.unlinkSync(pos.path);
      // 同样的道理：网络盘上 unlink 也可能「返回成功但文件还在」。
      if (readOne(pos.path, io)) {
        attempts.push({ path: pos.path, error: 'ESILENT：删除返回成功但标记仍可读到' });
        continue;
      }
      removed.push({ path: pos.path, where: pos.where, id });
    } catch (err) {
      attempts.push({ path: pos.path, error: `${err?.code || 'ERROR'}：${err?.message || '删除失败'}` });
    }
  }
  return { removed, attempts };
}

/**
 * 深扫整棵树里的标记文件，给「用这个 ID」提供候选。
 * 有深度与目录数上限：盘上可能是几十万文件，扫描必须是有限且可预期的。
 * @returns {{found: {id, path, depth, where}[], visited: number, truncated: boolean}}
 */
export function scanMarkers(root, { maxDepth = 3, maxDirs = 2000, subdirs = MARKER_SUBDIRS } = {}) {
  const found = [];
  if (!root) return { found, visited: 0, truncated: false };
  const base = String(root);
  const standard = new Map();
  for (const name of subdirs) standard.set(path.join(base, name), name);
  const queue = [{ dir: base, depth: 0 }];
  let visited = 0;
  let truncated = false;
  while (queue.length) {
    if (visited >= maxDirs) { truncated = true; break; }
    const { dir, depth } = queue.shift();
    visited += 1;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isFile() || entry.name !== VOLUME_MARKER) continue;
      const file = path.join(dir, entry.name);
      const id = readOne(file);
      if (!id) continue;
      const where = dir === base ? 'root' : (standard.get(dir) || 'nested');
      found.push({ id, path: file, depth, where });
    }
    if (depth >= maxDepth) continue;
    for (const entry of entries) {
      if (!entry.isDirectory() || SCAN_SKIP.has(entry.name)) continue;
      queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
    }
  }
  return { found, visited, truncated };
}

/** 审计日志路径：LOCALAPPDATA/zip-browser/volume-marker-log.jsonl，可用 ZIPB_VOLUME_MARKER_LOG 覆盖（测试用）。 */
export function markerLogPath(env = process.env) {
  const custom = String(env.ZIPB_VOLUME_MARKER_LOG || '').trim();
  if (custom) return custom;
  const base = env.LOCALAPPDATA || env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(base, 'zip-browser', 'volume-marker-log.jsonl');
}

/**
 * 追加一行审计。写日志失败不影响主操作结果，但要把失败原因带回去——
 * 静默丢日志等于没有审计。
 */
export function appendMarkerLog(entry, { file = markerLogPath() } = {}) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${line}\n`, 'utf8');
    return { ok: true, file };
  } catch (err) {
    return { ok: false, file, error: `${err?.code || 'ERROR'}：${err?.message || '写日志失败'}` };
  }
}
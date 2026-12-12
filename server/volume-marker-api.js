// 卷身份标记的对外动作：preflight（只读、给页面看的事实清单）与 apply（唯一写入入口）。
//
// 分工：
//   本模块只负责「本机能查到的事实」——盘符、当前身份、候选标记位置与内容、写不进去的原因。
//   「这个 UUID 归属哪块盘」「名下挂了多少标签/副本」属于数据同步组里的记录，由前端读后合并，
//   服务端不猜，也不去解析别人的注册表。
//
// 写入前置条件是 confirm:true 且没有身份冲突：同一个 UUID 已经被本机另一块盘占用时直接拒，
// 因为两块盘同身份会让副本账、份数、退役判断全部算错，而且错得没有报错。

import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { listDrives } from './fs-service.js';
import { readVolumeIdDetailed } from './hostinfo.js';
import { HttpError } from './util.js';
import {
  MARKER_SUBDIRS, appendMarkerLog, markerPositions, parseMarkerId, readMarker, removeMarker, scanMarkers, writeMarker,
} from './volume-marker.js';

const LETTER_RE = /^[A-Za-z]$/;

/** 盘符 → 卷根。只接受单字母盘符：路径拼接不能靠用户输入。 */
export function rootOfLetter(letter) {
  const clean = String(letter || '').trim().replace(/:$/, '').toUpperCase();
  if (!LETTER_RE.test(clean)) throw new HttpError(400, `${letter || '(空)'} 不是有效盘符`, 'bad-letter');
  return { letter: clean, root: `${clean}:\\` };
}

/**
 * 测试与 POSIX 侧允许直接给 root：HTTP 路由只传盘符，root 不会来自请求体。
 */
function resolveRoot({ letter, root } = {}) {
  if (root) return { letter: String(letter || ''), root: String(root) };
  return rootOfLetter(letter);
}

function samePath(a, b) {
  return path.resolve(String(a || '')).toLowerCase() === path.resolve(String(b || '')).toLowerCase();
}

/**
 * 只读：这块盘的身份现状与所有候选标记。
 * 不写任何东西，也不判断该不该写——那是人看完 candidates 之后的事。
 */
export async function markerPreflight({ letter, root, deep = true, maxDepth = 3, maxDirs = 2000, occupied = false } = {}) {
  const target = resolveRoot({ letter, root });
  const clean = target.letter;
  const volumeRoot = target.root;
  const current = readVolumeIdDetailed(volumeRoot);
  const positions = markerPositions(volumeRoot).map((pos) => ({ path: pos.path, where: pos.where }));
  const blockers = [];
  const absent = MARKER_SUBDIRS.filter((name) => !positions.some((pos) => pos.where === name));
  if (absent.length) {
    blockers.push(`盘上不存在 ${absent.join(' / ')} 子目录：只能写盘根（不代建目录）`);
  }
  const scan = deep
    ? scanMarkers(volumeRoot, { maxDepth, maxDirs })
    : { found: [], visited: 0, truncated: false };
  const seen = new Set();
  const candidates = [];
  for (const item of scan.found) {
    const key = `${item.id}|${item.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({
      id: item.id,
      path: item.path,
      depth: item.depth,
      where: item.where,
      standard: item.where !== 'nested',
    });
  }
  if (scan.truncated) {
    blockers.push(`目录数超过上限（已扫 ${scan.visited} 个），深层的标记可能没扫到`);
  }
  // 占用检查要枚举本机所有盘并逐个读身份（每块盘一次 vol 子进程），
  // 只在打开抽屉时按需算，别放在页面加载的默认 preflight 里。
  if (occupied) {
    for (const item of candidates) {
      item.occupied = await identityConflict(item.id, volumeRoot);
    }
  }
  return {
    letter: clean,
    root: volumeRoot,
    current,
    positions,
    candidates,
    blockers,
    scan: { visited: scan.visited, truncated: scan.truncated },
  };
}

/** 本机其它盘是否已经用着这个身份（克隆盘、把别的盘整盘拷过来都会命中）。 */
export async function identityConflict(value, root) {
  if (!value) return [];
  const targets = value.toLowerCase();
  const out = [];
  for (const drive of await listDrives()) {
    if (!drive?.path || samePath(drive.path, root)) continue;
    const info = readVolumeIdDetailed(drive.path);
    if (info.id && String(info.id).toLowerCase() === targets) {
      out.push({ path: drive.path, letter: drive.letter || '', via: info.via });
    }
  }
  return out;
}

/**
 * 写入动作。action:
 *   create  —— 生成新 UUID 写入（唯一合法的新值来源）
 *   restore —— 按已知旧值回写（不生成新值，因此不会给同一块盘造第二个身份）
 *   delete  —— 撤销，删掉所有候选位置的标记
 */
export async function applyMarkerChange({ letter, root, action, value = '', confirm = false, note = '', checkConflict = true } = {}) {
  const target = resolveRoot({ letter, root });
  const clean = target.letter;
  const volumeRoot = target.root;
  const act = String(action || '').trim();
  if (!['create', 'restore', 'delete'].includes(act)) {
    throw new HttpError(400, 'action 只能是 create / restore / delete', 'bad-action');
  }
  if (!confirm) throw new HttpError(409, '写入标记需要显式确认（confirm:true）', 'confirm-required');

  const before = readMarker(volumeRoot);
  if (act === 'delete') {
    const result = removeMarker(volumeRoot);
    const log = appendMarkerLog({
      host: os.hostname(), letter: clean, root: volumeRoot, action: act, before: before.id || '', removed: result.removed.map((item) => item.path), note,
    });
    return { ok: result.removed.length > 0, action: act, removed: result.removed, attempts: result.attempts, log };
  }

  const id = act === 'create' ? randomUUID() : parseMarkerId(value);
  if (!id) throw new HttpError(400, 'restore 必须带 value（要回写的旧标识）', 'bad-value');
  const busy = checkConflict ? await identityConflict(id, volumeRoot) : [];
  if (busy.length) {
    throw new HttpError(409, `该标识已被本机 ${busy.map((item) => item.path).join('、')} 使用，写下去会让两块盘同身份`, 'identity-conflict');
  }
  const written = writeMarker(volumeRoot, id);
  const log = appendMarkerLog({
    host: os.hostname(), letter: clean, root: volumeRoot, action: act, value: id, before: before.id || '',
    path: written.path || '', via: written.via || '', ok: written.ok, attempts: written.attempts, note,
  });
  if (!written.ok) {
    // 把每个位置的失败原因带出去：只报「写入失败」会让人以为是自己点错了，
    // 而这里最常见的真实原因是「盘只读 / 网络盘远端拒绝 / 写完读回不到」。
    const detail = written.attempts.map((item) => `${item.path} → ${item.error}`).join('；');
    throw new HttpError(409, detail ? `${written.error}：${detail}` : (written.error || '写入失败'), 'marker-write-failed');
  }
  return {
    ok: true, action: act, value: id, path: written.path, via: written.via, before: before.id || '', attempts: written.attempts, log,
  };
}
// 跨平台路径工具：只做词法归一化，不碰文件系统。
// 缓存键统一用 posix 风格的相对路径；Windows 下折叠大小写，其他平台保留。
import path from 'node:path';
import os from 'node:os';

export const IS_WIN = process.platform === 'win32';

export function foldKey(value) {
  const text = String(value ?? '');
  return IS_WIN ? text.toLowerCase() : text;
}

export function slash(value) {
  return String(value ?? '').replace(/\\/g, '/');
}

/** 词法归一化成绝对路径；不调用 realpath，不做 I/O。 */
export function normalizeAbs(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new Error('dir-index: empty path');
  return path.resolve(raw);
}

/** 绝对路径 → 缓存键用的规范形式（去尾部斜杠）。 */
export function absKey(input) {
  const abs = normalizeAbs(input);
  const text = foldKey(slash(abs));
  return text.length > 1 ? text.replace(/\/+$/, '') : text;
}

/**
 * 绝对路径 → 相对 root 的 posix 键。
 * root 本身返回 ''；root 之外返回 null（调用方据此拒绝）。
 */
export function relKey(abs, root) {
  if (!abs || !root) return null;
  const rel = path.relative(root, abs);
  if (!rel) return '';
  if (path.isAbsolute(rel)) return null;
  const key = slash(rel);
  if (key === '..' || key.startsWith('../')) return null;
  return key;
}

/** posix 相对键 + root → 本机绝对路径。 */
export function joinRel(root, rel) {
  const parts = String(rel ?? '').split('/').filter(Boolean);
  return parts.length ? path.join(root, ...parts) : root;
}

/** child 是否等于或在 root 之内；大小写规则跟随平台。 */
export function isUnder(root, child) {
  let r;
  let c;
  try { r = foldKey(slash(normalizeAbs(root))); } catch { return false; }
  try { c = foldKey(slash(normalizeAbs(child))); } catch { return false; }
  if (r.length > 1) r = r.replace(/\/+$/, '');
  if (c.length > 1) c = c.replace(/\/+$/, '');
  if (!r || !c) return false;
  if (c === r) return true;
  return c.startsWith(r.endsWith('/') ? r : `${r}/`);
}

/** 用于文件名/分片名的安全段；不安全时退化为短哈希。 */
export function safeSegment(value) {
  const text = String(value ?? '').trim();
  if (text && text !== '.' && text !== '..' && /^[A-Za-z0-9_.-]{1,64}$/.test(text)) return text;
  let hash = 2166136261;
  for (const char of text) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return `x${(hash >>> 0).toString(36)}`;
}

/** 调用方可选的默认缓存根目录；Windows 用 LOCALAPPDATA，其他用 XDG_CACHE_HOME / ~/.cache。 */
export function defaultCacheDir(appName = 'dir-index') {
  const base = process.env.LOCALAPPDATA
    || process.env.XDG_CACHE_HOME
    || path.join(os.homedir(), '.cache');
  return path.join(base, safeSegment(appName));
}

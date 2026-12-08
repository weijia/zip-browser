// 文件浏览页的隐藏目录规则。
//
// 缺省名单按「目录名」匹配，不区分大小写；`*` 表示任意字符（用来盖住 FOUND.000、
// .Trash-1000 这类带编号的系统目录）。用户新增的名单也按名字匹配，因此同一个名字
// 出现在任何盘、任何层级都会被隐藏——和缺省名单的口径保持一致。
//
// 用户改动（新增的隐藏名 + 单独恢复显示的缺省项）写 localStorage 作为即时缓存，
// 同时可由 app.js 挂上 onChange 落到数据同步组的 /hidden-dirs.json，跨设备共享。
// 连接就绪/重连时按 updatedAt 决定谁赢：远端新则采用，本地新则推上去。
// 「本次浏览显示隐藏目录」是会话开关，不写 localStorage，也不进数据组。

import { HIDE_TAG } from './tags/constants.js';

export { HIDE_TAG };

const KEY_CUSTOM = 'zb-hidden-dirs:custom';
const KEY_DISABLED = 'zb-hidden-dirs:disabled';
const KEY_UPDATED = 'zb-hidden-dirs:updatedAt';

/** 数据同步组里隐藏规则的单一文件，和 /selection.json 同级。 */
export const HIDDEN_DIRS_DATA_PATH = '/hidden-dirs.json';

/** 特殊标签：打在磁盘（卷）、目录或文件上都按隐藏处理。 */

export function isHideTag(tag) {
  return String(tag ?? '').trim().toLowerCase() === HIDE_TAG;
}

export function hasHideTag(tags) {
  return Array.isArray(tags) && tags.some(isHideTag);
}

export const DEFAULT_HIDDEN_DIR_PATTERNS = Object.freeze([
  'System Volume Information',
  '$RECYCLE.BIN',
  'RECYCLER',
  'RECYCLED',
  'FOUND.*',
  '.Trash-*',
]);

let onChange = null;

/** 由 app.js 注入：每次本地规则变化后同步到数据组。 */
export function setHiddenDirsOnChange(handler) {
  onChange = typeof handler === 'function' ? handler : null;
}

function storage() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null; // 隐私模式 / 禁存储时只影响记忆，不影响本次浏览
  }
}

/** 目录名（或名单里的模式）去掉首尾空白与结尾的路径分隔符。 */
export function normalizePattern(value) {
  return String(value ?? '')
    .trim()
    .replace(/[\\/]+$/, '')
    .trim();
}

function keyOf(value) {
  return normalizePattern(value).toLowerCase();
}

function readNames(key) {
  const store = storage();
  if (!store) return [];
  try {
    const parsed = JSON.parse(store.getItem(key) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((value) => typeof value === 'string' && normalizePattern(value))
      .map(normalizePattern)
      .slice(0, 500);
  } catch {
    return [];
  }
}

function writeNames(key, values) {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(key, JSON.stringify(values.map(normalizePattern).filter(Boolean).slice(0, 500)));
  } catch {
    // 写不进去也不报错：本次内存里的规则仍然生效
  }
}

function readUpdatedAt() {
  const store = storage();
  if (!store) return 0;
  const value = Number(store.getItem(KEY_UPDATED));
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function writeUpdatedAt(value) {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(KEY_UPDATED, String(Number(value) || Date.now()));
  } catch {
    // 忽略
  }
}

function touch() {
  writeUpdatedAt(Date.now());
  if (typeof onChange === 'function') {
    try {
      onChange(hiddenDirDoc());
    } catch {
      // 数据组写失败不应阻断本地操作
    }
  }
}

/** 一条模式是否命中目录名；`*` 是唯一支持的通配符。 */
export function patternMatches(pattern, name, lowerName = String(name ?? '').toLowerCase()) {
  const raw = keyOf(pattern);
  const target = String(lowerName ?? '').trim().toLowerCase();
  if (!raw || !target) return false;
  if (!raw.includes('*')) return raw === target;
  const source = raw
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\\\*/g, '.*');
  return new RegExp(`^${source}$`).test(target);
}

/** 当前生效的全部模式：缺省 + 自定义，去掉被用户关掉的与重复的。 */
export function hiddenDirPatterns() {
  const disabled = new Set(readNames(KEY_DISABLED).map(keyOf));
  const seen = new Set();
  const result = [];
  for (const candidate of [...DEFAULT_HIDDEN_DIR_PATTERNS, ...readNames(KEY_CUSTOM)]) {
    const key = keyOf(candidate);
    if (!key || disabled.has(key) || seen.has(key)) continue;
    seen.add(key);
    result.push(candidate);
  }
  return result;
}

export function isHiddenDirName(name, patterns = hiddenDirPatterns()) {
  const target = String(name ?? '').toLowerCase();
  return patterns.some((pattern) => patternMatches(pattern, name, target));
}

/** 'default' / 'custom'：管理面板里用来标注来源。 */
export function hiddenDirKind(name) {
  const key = keyOf(name);
  return DEFAULT_HIDDEN_DIR_PATTERNS.some((pattern) => keyOf(pattern) === key) ? 'default' : 'custom';
}

/** 数据组文档：只存用户改动，缺省名单永远在代码里，不写进文档。 */
export function hiddenDirDoc() {
  return {
    v: 1,
    updatedAt: readUpdatedAt(),
    custom: readNames(KEY_CUSTOM),
    disabled: readNames(KEY_DISABLED),
  };
}

/** 采用远端文档：不触发 onChange，避免收到同步文档后又写回去。 */
export function applyHiddenDirDoc(doc) {
  writeNames(KEY_CUSTOM, Array.isArray(doc?.custom) ? doc.custom : []);
  writeNames(KEY_DISABLED, Array.isArray(doc?.disabled) ? doc.disabled : []);
  writeUpdatedAt(Number(doc?.updatedAt) || Date.now());
  return hiddenDirPatterns();
}

export function addHiddenDirName(name) {
  const clean = normalizePattern(name);
  if (!clean) return hiddenDirPatterns();
  const key = keyOf(clean);
  writeNames(KEY_CUSTOM, [...readNames(KEY_CUSTOM).filter((value) => keyOf(value) !== key), clean]);
  writeNames(KEY_DISABLED, readNames(KEY_DISABLED).filter((value) => keyOf(value) !== key));
  touch();
  return hiddenDirPatterns();
}

export function removeHiddenDirName(name) {
  const clean = normalizePattern(name);
  if (!clean) return hiddenDirPatterns();
  const key = keyOf(clean);
  writeNames(KEY_CUSTOM, readNames(KEY_CUSTOM).filter((value) => keyOf(value) !== key));
  const disabled = readNames(KEY_DISABLED).filter((value) => keyOf(value) !== key);
  disabled.push(clean);
  writeNames(KEY_DISABLED, disabled);
  touch();
  return hiddenDirPatterns();
}

export function resetHiddenDirs() {
  const store = storage();
  if (store) {
    try {
      store.removeItem(KEY_CUSTOM);
      store.removeItem(KEY_DISABLED);
      store.removeItem(KEY_UPDATED);
    } catch {
      // 忽略
    }
  }
  touch();
}

// 平台与路径风格：Windows 用盘符（C:\…），Android/Termux、Linux、macOS 用 POSIX 绝对路径
// （/storage/emulated/0/…）。前端靠 window.ZB_HOST.pathStyle 决定怎么拼路径，
// 服务端所有「路径是否合法 / 怎么拼 URL / 怎么比较」的判断都收敛到本模块。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VOLUME_MARKER, readMarker } from './volume-marker.js';

export const IS_POSIX = process.platform !== 'win32';
export const PATH_STYLE = IS_POSIX ? 'posix' : 'windows';

/**
 * 卷身份标记文件名。
 * 具体位置解析（盘根 → codes → archive）与读写都在 volume-marker.js；
 * 这里只做再导出，避免两处各写一份候选顺序。
 */
export { VOLUME_MARKER };
const VOLUME_ID_RE = /^[0-9a-fA-F-]{8,}$/;

// POSIX 侧默认可浏览的根。Android/Termux 下 /storage/emulated/0 需要先
// termux-setup-storage 授权；家目录与 /tmp 保证应用自身目录始终可用。
const DEFAULT_POSIX_ROOTS = ['/storage/emulated/0', '/sdcard', '/storage', '/tmp'];

/**
 * 解析 POSIX 侧允许浏览的根目录列表。
 * ZIP_BROWSER_ROOTS 用冒号分隔覆盖默认值，例如：
 *   ZIP_BROWSER_ROOTS=$HOME/storage/shared:/sdcard
 */
export function posixRoots(env = process.env, home = os.homedir()) {
  const raw = String(env.ZIP_BROWSER_ROOTS || '').trim();
  const source = raw ? raw.split(':') : [...DEFAULT_POSIX_ROOTS, home];
  const out = [];
  for (const item of source) {
    const value = String(item || '').trim();
    if (!value.startsWith('/')) continue;
    const normalized = value.length > 1 ? value.replace(/\/+$/, '') : value;
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

/** 路径是否落在某个允许的根内（POSIX 用前缀判定，Windows 恒为真）。 */
export function withinRoots(abs, roots) {
  const target = String(abs || '');
  return roots.some((root) => target === root || target.startsWith(root === '/' ? '/' : `${root}/`));
}

/** 只读卷根的标记文件（盘根 → codes → archive），取不到返回 null。 */
export function readVolumeMarker(root) {
  if (!root) return null;
  const marker = readMarker(root);
  return VOLUME_ID_RE.test(String(marker.id || '')) ? marker.id : null;
}

/** 路径错误：由调用方（fs-service）包成 HttpError，保持原有 400 语义。 */
export class PathError extends Error {}

/**
 * 按路径风格生成一组路径工具。posix 可显式指定，便于单测在 Windows 上验证 POSIX 分支。
 */
export function createPathTools({ posix = IS_POSIX } = {}) {
  const impl = posix ? path.posix : path.win32;

  function key(value) {
    const text = String(value ?? '');
    if (posix) {
      const collapsed = text.replace(/\/{2,}/g, '/');
      return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : '/';
    }
    return text.replace(/\//g, '\\').toLowerCase();
  }

  /** 归一化本机绝对路径；非法或越界抛 PathError。 */
  function normalize(input) {
    if (typeof input !== 'string' || !input.trim()) throw new PathError('path is required');
    const raw = input.trim();
    if (raw.includes('\0')) throw new PathError('invalid path');
    if (posix) {
      if (!raw.startsWith('/')) throw new PathError('invalid posix path');
      const resolved = impl.resolve(raw);
      if (!resolved.startsWith('/')) throw new PathError('path resolves outside root');
      return resolved.length > 1 ? resolved.replace(/\/+$/, '') : '/';
    }
    const winRaw = raw.replace(/\//g, '\\');
    if (!/^[A-Za-z]:(?:\\|$)/.test(winRaw)) throw new PathError('invalid windows path');
    const resolved = impl.resolve(winRaw);
    if (!/^[A-Za-z]:\\/.test(resolved)) throw new PathError('path resolves outside a drive');
    return resolved;
  }

  /** 本机绝对路径 → 站内 /fs/ 路径（只拼串，不做安全判定）。 */
  function toUrl(abs, prefix = '/fs') {
    const value = String(abs || '');
    if (posix) {
      const parts = value.split('/').filter(Boolean).map(encodeURIComponent);
      return parts.length ? `${prefix}/${parts.join('/')}` : `${prefix}/`;
    }
    const match = /^([A-Za-z]):\\(.*)$/.exec(value);
    if (!match) throw new PathError('cannot map path to url');
    const parts = match[2] ? match[2].split('\\').filter(Boolean).map(encodeURIComponent) : [];
    return `${prefix}/${match[1].toUpperCase()}/${parts.join('/')}`;
  }

  /** 站内 /fs/ 之后的路径段 → 本机绝对路径；非法抛 PathError。 */
  function fromUrl(rest) {
    const pieces = String(rest || '').split('/').filter(Boolean).map((piece) => {
      let value;
      try {
        value = decodeURIComponent(piece);
      } catch {
        throw new PathError('malformed url');
      }
      if (value === '.' || value === '..' || value.includes('\\') || value.includes('\0')) {
        throw new PathError('invalid path segment');
      }
      return value;
    });
    if (posix) return normalize(`/${pieces.join('/')}`);
    const letter = pieces.shift();
    if (!letter || !/^[A-Za-z]$/.test(letter)) throw new PathError('invalid drive letter');
    return normalize(`${letter}:\\${pieces.join('\\')}`);
  }

  return {
    posix,
    impl,
    sep: (posix ? '/' : '\\'),
    key,
    normalize,
    toUrl,
    fromUrl,
    join: (...args) => impl.join(...args),
    dirname: (value) => impl.dirname(value),
    basename: (value) => impl.basename(value),
    extname: (value) => impl.extname(value),
  };
}

/** 当前平台默认的路径工具。 */
export const paths = createPathTools({ posix: IS_POSIX });
/** 老的 path.win32 调用点统一改成 P，Windows 行为不变，POSIX 换成 path.posix。 */
export const P = paths.impl;
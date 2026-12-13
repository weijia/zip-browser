// 静态资源解析：只放行脚本/样式类扩展名，且必须落在允许的根目录内。
//
// 两个根：
// - webDir   页面与前端模块（/app.js、/tags/*）
// - sharedDir 领域/存储层（/shared/schema/copy.js），仓库根的 shared/
//
// 单独成模块是为了能单测：目录穿越、编码穿越、扩展名白名单都不依赖真实服务。

import path from 'node:path';

export const ASSET_EXT = new Set(['.js', '.css', '.svg', '.webmanifest', '.png', '.ico']);

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

/**
 * pathname → { name, full }；不合法返回 null。
 * 解析失败、含反斜杠/NUL、含 . 或 ..、扩展名不在白名单、解析后跑出根目录，一律 null。
 */
export function assetOfPath(pathname, { webDir, sharedDir }) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/')) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\\') || decoded.includes('\0')) return null;

  let rel = decoded.replace(/^\//, '');
  if (!rel) return null;

  let root = webDir;
  if (rel === 'shared' || rel.startsWith('shared/')) {
    if (!sharedDir) return null;
    root = sharedDir;
    rel = rel.slice('shared'.length).replace(/^\//, '');
    if (!rel) return null;
  }

  const segments = rel.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return null;
  const name = segments.pop();
  if (!ASSET_EXT.has(path.extname(name).toLowerCase())) return null;
  if (!segments.every((segment) => SAFE_SEGMENT.test(segment))) return null;

  const full = path.resolve(root, ...segments, name);
  if (!full.startsWith(`${path.resolve(root)}${path.sep}`)) return null;
  return { name, full };
}
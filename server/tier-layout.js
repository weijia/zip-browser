// 分层落点的目录结构：`<盘符>:\ufs\<层>\<年>\vol_<源卷>\<原相对路径>` 到底长成了什么形状。
//
// 这不是「逐文件清单」——那是 ufs 快照与待写队列的事，而且要不 hash、不读内容。
// 这里只回答四个问题：这块盘上有没有 ufs 根、每个目录堆了几份、占多少、最深的文件在哪。
// 一次请求走完整棵树（readdir + stat），不让前端逐目录打请求。
//
// 安全姿态与 /api/list 一致：只接受本会话已放行过的目录，避免变成任意路径的探测接口。

import fs from 'node:fs/promises';
import P from 'node:path';

import { HttpError } from './util.js';
import { isPathAllowed, normalizeLocalPath } from './fs-service.js';

/**
 * 默认下探 10 层。落点骨架是 `<层>/<年>/vol_<卷>/`（3 层），真实内容常在
 * `Users/<用户>/Documents/<目录>/<版本>/` 里，实测到文件要 8 层——
 * 设成 6 会把真正的文件全挡在外面，页面显示「0 份」，比不显示更误导。
 */
export const DEFAULT_LAYOUT_DEPTH = 10;
/** 单次最多带多少个文件条目回来（只用来跟账对上，不是给人逐个读的）。 */
export const DEFAULT_LAYOUT_FILES = 5000;
/** Windows 上这些目录不该被当成「落点内容」统计。 */
const SKIP_NAMES = new Set(['$RECYCLE.BIN', 'System Volume Information', 'node_modules', '.git']);

const baseName = (abs) => String(abs).split(/[\\/]/).filter(Boolean).pop() || String(abs);

/**
 * 读一棵落点目录树。
 *
 * 返回 `tree`（目录节点，`files`/`bytes` 是整棵子树的合计）与 `files`（摊平的相对路径清单）。
 * 目录节点里不放文件名：页面按目录看，具体文件在队列/对账里看。
 */
export async function readTierLayout(rawPath, { maxDepth = DEFAULT_LAYOUT_DEPTH, maxFiles = DEFAULT_LAYOUT_FILES } = {}) {
  const absRoot = normalizeLocalPath(rawPath);
  if (!isPathAllowed(absRoot)) throw new HttpError(403, '目录未在当前会话中打开');

  let stat;
  try {
    stat = await fs.stat(absRoot);
  } catch (err) {
    // 盘在、根不在：这是正常状态（这块盘还没被写过），不是错误。
    if (err?.code === 'ENOENT') return { path: absRoot, exists: false, truncated: false, tree: null, files: [], totals: { dirs: 0, files: 0, bytes: 0 } };
    throw new HttpError(err?.code === 'EACCES' ? 403 : 400, `读不到 ${absRoot}：${err?.message || err}`);
  }
  if (!stat.isDirectory()) throw new HttpError(400, '落点结构只接受目录');

  const depthLimit = Math.max(1, Math.min(16, Number(maxDepth) || DEFAULT_LAYOUT_DEPTH));
  const fileLimit = Math.max(0, Math.min(50000, Number(maxFiles) ?? DEFAULT_LAYOUT_FILES));
  const files = [];
  const totals = { dirs: 0, files: 0, bytes: 0 };
  let truncated = false;

  const walk = async (dirAbs, rel, depth) => {
    const node = { rel, name: depth === 0 ? baseName(absRoot) : baseName(dirAbs), depth, files: 0, bytes: 0, dirs: [] };
    totals.dirs += 1;
    let dirents;
    try {
      dirents = await fs.readdir(dirAbs, { withFileTypes: true });
    } catch {
      node.partial = true;
      return node;
    }
    const subdirs = [];
    const localFiles = [];
    for (const entry of dirents) {
      if (SKIP_NAMES.has(entry.name) || entry.isSymbolicLink()) continue;
      const full = P.join(dirAbs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) subdirs.push({ full, childRel, name: entry.name });
      else if (entry.isFile()) localFiles.push({ full, childRel, name: entry.name });
    }
    for (const file of localFiles) {
      let size = 0;
      try {
        size = Number((await fs.stat(file.full)).size) || 0;
      } catch {
        node.partial = true;
      }
      node.files += 1;
      node.bytes += size;
      totals.files += 1;
      totals.bytes += size;
      if (files.length < fileLimit) files.push({ rel: file.childRel, size });
      else truncated = true;
    }
    subdirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
    for (const sub of subdirs) {
      if (depth + 1 > depthLimit) {
        // 到深度上限不是错，但必须说出来：页面不能假装「下面没有了」。
        node.partial = true;
        truncated = true;
        continue;
      }
      const child = await walk(sub.full, sub.childRel, depth + 1);
      node.dirs.push(child);
      node.files += child.files;
      node.bytes += child.bytes;
    }
    return node;
  };

  const tree = await walk(absRoot, '', 0);
  return { path: absRoot, exists: true, truncated, tree, files, totals };
}
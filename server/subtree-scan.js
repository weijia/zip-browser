// 「这棵目录现在盘上到底有什么」——为「整目录进回收站」做一次新鲜核对。
//
// 为什么不能拿退役清单当依据：清单是评估那一刻的快照。评估之后目录里可能又进来
// 新文件、或者有人塞了一个压缩包，这些都不在清单里；照着清单把整个目录送进回收站
// 就会把它们一起删掉。所以整目录删除前必须现读一遍，逐条比对。
//
// 与 `/api/tier/layout` 的区别不是重复实现：layout 是给人看的统计，它按设计
// 跳过 node_modules / .git / $RECYCLE.BIN 和符号链接，这些「跳过」在删除判定里
// 恰恰是不能漏的——漏掉就意味着「没看见也一起删」。这里一个都不跳，只把
// 「看不全」如实报成 partial，让上层退回逐个文件。
//
// 只读：readdir + dirent，不 stat 内容、不读文件、不 hash。安全姿态同 /api/list，
// 只接受本会话已放行过的目录。

import fs from 'node:fs/promises';
import P from 'node:path';

import { HttpError } from './util.js';
import { isPathAllowed, normalizeLocalPath } from './fs-service.js';

/** 单次最多带回来多少个文件条目；超过就判「看不全」。 */
export const DEFAULT_SUBTREE_FILES = 20000;
/** 最大下探层数；超过判「看不全」——宁可退回逐个文件，也不赌下面还有什么。 */
export const DEFAULT_SUBTREE_DEPTH = 32;

const relOf = (base, abs) => {
  const rel = P.relative(base, abs);
  return rel.split(P.sep).join('/');
};

/**
 * 列出一棵目录树的全部条目（不跳过任何东西）。
 *
 * 返回 `files` / `dirs`（相对 root 的 posix 相对路径，root 自己是 ''）、
 * `links`（符号链接 / junction）、`others`（设备、FIFO 之类）。
 * `partial` 为 true 表示这棵树没看全，调用方**不能**据此决定整目录删除：
 * 原因是 `too-many-files` / `too-deep` / `unreadable` / `link` / `other`。
 */
export async function scanSubtree(rawPath, { maxFiles = DEFAULT_SUBTREE_FILES, maxDepth = DEFAULT_SUBTREE_DEPTH } = {}) {
  const absRoot = normalizeLocalPath(rawPath);
  if (!isPathAllowed(absRoot)) throw new HttpError(403, '目录未在当前会话中打开');

  let stat;
  try {
    stat = await fs.stat(absRoot);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { path: absRoot, exists: false, partial: false, reasons: [], files: [], dirs: [], links: [], others: 0 };
    }
    throw new HttpError(err?.code === 'EACCES' ? 403 : 400, `读不到 ${absRoot}：${err?.message || err}`);
  }
  if (!stat.isDirectory()) throw new HttpError(400, '只接受目录');

  const fileLimit = Math.max(1, Math.min(100000, Number(maxFiles) || DEFAULT_SUBTREE_FILES));
  const depthLimit = Math.max(1, Math.min(128, Number(maxDepth) || DEFAULT_SUBTREE_DEPTH));

  const files = [];
  const dirs = [];
  const links = [];
  let others = 0;
  let stopped = false;
  const reasons = new Set();

  const walk = async (dirAbs, depth) => {
    dirs.push(relOf(absRoot, dirAbs));
    let dirents;
    try {
      dirents = await fs.readdir(dirAbs, { withFileTypes: true });
    } catch {
      // 读不进去 = 看不见里面有什么。不要假装它是空的。
      reasons.add('unreadable');
      return;
    }
    for (const entry of dirents) {
      if (stopped) return;
      const full = P.join(dirAbs, entry.name);
      if (entry.isSymbolicLink()) {
        // junction / 符号链接指向别处，删它等于删一个我们没看过的位置。
        links.push(relOf(absRoot, full));
        reasons.add('link');
        continue;
      }
      if (entry.isDirectory()) {
        if (depth + 1 > depthLimit) {
          reasons.add('too-deep');
          continue;
        }
        await walk(full, depth + 1);
        continue;
      }
      if (entry.isFile()) {
        if (files.length >= fileLimit) {
          // 到上限就整体停下：已经「看不全」了，继续数下去只是更慢。
          reasons.add('too-many-files');
          stopped = true;
          return;
        }
        files.push(relOf(absRoot, full));
        continue;
      }
      others += 1;
      reasons.add('other');
    }
  };

  await walk(absRoot, 0);
  return {
    path: absRoot,
    exists: true,
    partial: reasons.size > 0,
    reasons: [...reasons],
    files,
    dirs,
    links,
    others,
  };
}

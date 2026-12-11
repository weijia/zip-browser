// UFS public 发布的服务端受控写入端。
// 只接受「本会话已打开的源路径」+「已登记网盘的缓存目录」，不做任意路径读写。
// 同卷硬链接、跨卷复制；逐文件返回，单文件失败不影响整批。

import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HttpError } from './util.js';
import { normalizeLocalPath, isPathAllowed } from './fs-service.js';
import { hashHexOf } from './index-service.js';
import { ensureCacheRoot, listEntries, DATA_DIRNAME, parseDirName } from './drive-cache.js';
import { ufsTagKey } from '../web/tags-sharded.js';

const YEAR_RE = /^\d{4}$/;
const DIGEST_RE = /^[0-9a-f]{8}$/;
const MAX_FILES = 500;

/**
 * 纯函数：destRel 里的 bundleKey 是否属于这个 bundle。
 * 允许两种形状：`<ufsTagKey(bundleId)>`（旧路径）与 `<ufsTagKey(bundleId)>-<8位内容指纹>`。
 * 指纹只接受小写十六进制，防止客户端借 bundleKey 跳到别人的目录。
 */
export function matchesBundleKey(segment, bundleId) {
  const base = ufsTagKey(bundleId);
  const value = String(segment || '');
  if (value === base) return true;
  if (!value.startsWith(`${base}-`)) return false;
  return DIGEST_RE.test(value.slice(base.length + 1));
}

/** destRel 里的 bundleKey 段（`<年>/<bundleKey>/<rel>` 的第二段）。 */
export function bundleKeyOf(destRel) {
  const raw = String(destRel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return raw.split('/')[1] || '';
}

/** 纯函数：校验 destRel 形状 <年>/<bundleKey>/<rel>，只返回规范化 rel 分段；年份与 bundleKey 由调用方拼进目标路径。 */
export function validateDestRel(destRel, bundleId, year) {
  const raw = String(destRel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const parts = raw.split('/');
  if (!YEAR_RE.test(String(year))) throw new HttpError(400, '无效的 bundle 年份');
  if (parts.length < 3) throw new HttpError(400, 'destRel 必须包含年、bundleKey 和相对路径');
  if (parts[0] !== String(year)) throw new HttpError(400, 'destRel 年份与 bundle 不一致');
  if (!matchesBundleKey(parts[1], bundleId)) throw new HttpError(400, 'destRel 的 bundleKey 与 bundleId 不一致');
  const rel = parts.slice(2);
  if (rel.some((seg) => !seg || seg === '.' || seg === '..' || /[<>:"|?*\x00-\x1f]/.test(seg)
    || /[.: ]$/.test(seg) || /^[A-Za-z]:$/.test(seg))) {
    throw new HttpError(400, 'destRel 含非法路径段');
  }
  return rel;
}

/** 纯函数：同卷（且同文件系统）优先硬链接。 */
export function sameVolume(sourceAbs, destAbs) {
  return path.parse(sourceAbs).root.toLowerCase() === path.parse(destAbs).root.toLowerCase();
}

/** 流式哈希。只用于校验「刚写下去的目标文件」，必须真读字节，不能走索引。 */
async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', resolve);
  });
  return hash.digest('hex');
}

/** 源文件没带 hash 时，在写入阶段补算并复用缓存，用于冲突比对。 */
async function expectedHash(source, supplied) {
  const given = String(supplied || '').replace(/^sha256:/i, '').toLowerCase();
  if (/^[0-9a-f]{64}$/.test(given)) return given;
  const stat = await fs.stat(source).catch(() => null);
  if (!stat?.isFile()) return '';
  const cached = await hashHexOf(source, { priority: 'publish' }).catch(() => '');
  if (cached) return cached;
  return sha256File(source).catch(() => '');
}

async function writeOne(source, destAbs, preferLink) {
  await fs.mkdir(path.dirname(destAbs), { recursive: true });
  // 中转站路径只写一次：先试硬链接（目标已存在会 EEXIST），再试独占复制。
  if (preferLink) {
    try {
      await fs.link(source, destAbs);
      return 'link';
    } catch (err) {
      const code = String(err?.code || '');
      if (code === 'EEXIST') return 'exists';
      if (!['EXDEV', 'EPERM', 'EMLINK', 'ENOSYS', 'EOPNOTSUPP'].includes(code)) throw err;
    }
  }
  try {
    await fs.copyFile(source, destAbs, fs.constants?.COPYFILE_EXCL || 1);
  } catch (err) {
    if (String(err?.code || '') === 'EEXIST') return 'exists';
    throw err;
  }
  return 'copy';
}

/** 提交一批文件的写入；target 必须是已登记网盘的缓存目录名。 */
export async function publishFiles(body) {
  const target = String(body?.target || '').trim();
  if (!parseDirName(target)) throw new HttpError(400, '无效的网盘登记名');
  const files = Array.isArray(body?.files) ? body.files : [];
  if (!files.length || files.length > MAX_FILES) throw new HttpError(400, `files 数量必须在 1..${MAX_FILES} 之间`);

  const { cacheRoot } = await ensureCacheRoot();
  const registered = await listEntries(cacheRoot);
  if (!registered.some((entry) => entry.dir === target)) throw new HttpError(404, '目标网盘未登记');
  const publicRoot = path.join(cacheRoot, target, DATA_DIRNAME, 'public');

  const results = [];
  for (const file of files) {
    // key 必须与前端 destByKey 一致（带目标），否则多目标时同文件的记录会互相覆盖、destRel 显示为空。
    const key = `${file?.bundleId || ''}|${file?.rel || ''}|${target}`;
    try {
      const source = normalizeLocalPath(file?.source);
      if (!isPathAllowed(source)) throw new HttpError(403, '源文件未在本次会话中打开');
      const stat = await fs.stat(source);
      if (!stat.isFile()) throw new HttpError(400, '源路径不是文件');
      const relParts = validateDestRel(file.destRel, file.bundleId, file.year);
      // destRel 是 <年>/<bundleKey>/<rel>：年份与 bundleKey 必须落成真实目录，
      // 否则不同 bundle 的同名 rel 会写进同一个扁平路径、互相覆盖（设计 §2 P0-4）。
      // bundleKey 里带内容指纹：内容变的 bundle 走新目录，不会撞上旧路径。
      const destAbs = path.join(publicRoot, String(file.year), bundleKeyOf(file.destRel), ...relParts);
      const inside = path.relative(publicRoot, destAbs);
      if (inside.startsWith('..') || path.isAbsolute(inside)) throw new HttpError(400, '目标路径越界');
      // 中转站路径 = 这份文件在中转站里的身份（年 + bundleId + rel 唯一决定）。
      // 内容一样 → skipped，重复发布不重复搬字节；
      // 内容变了 → 原地覆盖：同一个目录的副本就该在同一个位置，靠另开目录区分版本会把整包挪走。
      const expected = await expectedHash(source, file.hash);
      const hashText = expected ? `sha256:${expected}` : null;
      const destStat = await fs.stat(destAbs).catch(() => null);
      if (destStat?.isFile()) {
        const actual = expected ? await sha256File(destAbs).catch(() => null) : null;
        if (!expected || actual === expected) {
          results.push({ key, action: 'skipped', method: null, size: destStat.size, hash: hashText });
          continue;
        }
        // 先写临时文件再改名：上传器不会读到半个文件。临时名以点开头，尽量避开目录扫描。
        const tmp = path.join(path.dirname(destAbs), `.tmp-${process.pid}-${Date.now()}-${path.basename(destAbs)}`);
        try {
          await fs.copyFile(source, tmp);
          await fs.rename(tmp, destAbs);
        } catch (err) {
          await fs.rm(tmp, { force: true }).catch(() => {});
          throw err;
        }
        const after = await fs.stat(destAbs).catch(() => null);
        results.push({
          key, action: 'overwritten', method: 'copy', size: after?.size || 0, hash: hashText,
          reason: '同一路径的内容已更新，覆盖旧副本',
        });
        continue;
      }
      const method = await writeOne(source, destAbs, sameVolume(source, destAbs));
      if (method === 'exists') {
        results.push({
          key, action: 'conflict', method: null, size: 0, hash: hashText,
          reason: '目标路径在写入前已被占用，拒绝覆盖',
        });
        continue;
      }
      const destStatAfter = await fs.stat(destAbs);
      results.push({ key, action: method === 'link' ? 'linked' : 'copied', method, size: destStatAfter.size, hash: hashText });
    } catch (err) {
      results.push({
        key,
        action: 'failed',
        reason: String(err?.message || err),
        status: err?.status || 500,
      });
    }
  }
  return { target, results };
}

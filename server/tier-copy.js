/**
 * 分层搬运的受控写入（「算」之外唯一真正「搬」的地方）。
 *
 * 只做三件事：把源文件复制到目标卷的 `<destRoot>/<层>/<年>/<bundleKey>/<原相对路径>`、
 * 复制后重算 hash 校验、返回本次落点的相对路径让调用方去写 /copies 记账。
 *
 * 边界与 fs-service 同一套：源必须是本次会话已放行的路径；目标 root 必须是绝对路径，
 * 且最终 dest 必须仍在 root 之内（path.relative 防越界）；路径段一律拒绝 `..` 与盘符。
 * 不移动、不删除源文件——删源是另一件事，需要单独确认。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { HttpError } from './util.js';
import { normalizeLocalPath, isPathAllowed } from './fs-service.js';
import { bundleDestSegments, TIER_ROOT_DIRNAME } from '../web/copy-store.js';
import { openScanIndex, cachedFileHash, rememberFileHashes } from './dir-index-store.js';

/** 目标卷上的落脚目录名：一个层级一个子目录，不散落在盘根。 */
export { TIER_ROOT_DIRNAME };

const MAX_REL_DEPTH = 24;
const TIER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const YEAR = /^\d{4}$/;

/** 相对路径 → 路径段数组；形状不对直接 400，不做「尽力修复」。 */
export function sanitizeRel(rel) {
  const raw = String(rel || '').replace(/\\/g, '/');
  if (!raw.trim()) throw new HttpError(400, 'rel 不能为空');
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) throw new HttpError(400, `rel 必须是相对路径：${raw}`);
  const parts = raw.split('/');
  if (parts.length > MAX_REL_DEPTH) throw new HttpError(400, `rel 层级过深（>${MAX_REL_DEPTH}）：${raw}`);
  for (const part of parts) {
    if (!part || part === '.' || part === '..') throw new HttpError(400, `rel 含非法路径段：${raw}`);
    if (part.includes('\u0000')) throw new HttpError(400, 'rel 含空字符');
  }
  return parts;
}

export function sanitizeTierName(tier) {
  const value = String(tier || '').trim();
  if (!TIER_NAME.test(value)) throw new HttpError(400, `层名不合法：${tier || '(空)'}`);
  return value;
}

export function sanitizeYear(year) {
  const value = String(year || '').trim();
  if (!YEAR.test(value)) throw new HttpError(400, `年份不合法：${year || '(空)'}`);
  return value;
}

/** 目标绝对路径；destRoot 本身必须是绝对路径。 */
export function buildDestPath({ destRoot, tier, year, bundleId, rel }) {
  const root = normalizeLocalPath(destRoot);
  if (!path.isAbsolute(root)) throw new HttpError(400, `destRoot 必须是绝对路径：${destRoot}`);
  const segments = sanitizeRel(rel);
  const dest = path.join(
    root,
    sanitizeTierName(tier),
    sanitizeYear(year),
    ...bundleDestSegments(bundleId),
    ...segments,
  );
  const inside = path.relative(root, dest);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) {
    throw new HttpError(400, `目标路径越界：${dest}`);
  }
  return dest;
}

/** 目标相对路径（相对目标卷上 ufs 根），写 /copies 记录时用同一形状。 */
export function destRelFor({ tier, year, bundleId, rel }) {
  return [sanitizeTierName(tier), sanitizeYear(year), ...bundleDestSegments(bundleId), ...sanitizeRel(rel)].join('/');
}

/**
 * 按「已经算好的落点相对路径」定位目标文件。
 *
 * 再平衡用这条：把同一份副本从一块盘搬到另一块盘，落点相对路径必须**原样保留**，
 * 不能重算 —— 记录里的 remotePath 是事实，重算就会变成「同一内容两条不同路径」。
 */
export function buildDestPathFromRel({ destRoot, destRel }) {
  const root = normalizeLocalPath(destRoot);
  if (!path.isAbsolute(root)) throw new HttpError(400, `destRoot 必须是绝对路径：${destRoot}`);
  const segments = sanitizeRel(destRel);
  const dest = path.join(root, ...segments);
  const inside = path.relative(root, dest);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) {
    throw new HttpError(400, `目标路径越界：${dest}`);
  }
  return dest;
}

async function sha256File(abs) {
  const hash = createHash('sha256');
  const handle = await fs.open(abs, 'r');
  try {
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
  } finally {
    await handle.close().catch(() => {});
  }
  return hash.digest('hex');
}

/** 源文件 hash 优先吃本机索引；没命中才读文件，算完回填。 */
async function sourceHash(source, stat) {
  const index = await openScanIndex(path.dirname(source), { kind: 'tier-copy', hash: true }).catch(() => null);
  const hit = await cachedFileHash(index, source, stat);
  if (hit) return String(hit).replace(/^sha256:/i, '').toLowerCase();
  const value = await sha256File(source);
  await rememberFileHashes(index, [{
    path: source, type: 'file', size: Number(stat.size) || 0,
    mtime: Number(stat.mtimeMs) || 0, hash: `sha256:${value}`,
  }]);
  return value;
}

/**
 * 复制一个文件。
 * 返回 {ok, action, destPath, destRel, size, hash, reason}，`ok:false` 都带 action 说明卡在哪一步，
 * 调用方原样展示即可——不抛异常，避免一条失败把整张动作表打挂。
 */
export async function copyInto({
  sourcePath,
  destRoot,
  tier,
  year,
  bundleId,
  rel,
  destRel = '',
  dryRun = false,
} = {}) {
  const source = normalizeLocalPath(sourcePath);
  if (!path.isAbsolute(source)) throw new HttpError(400, `sourcePath 必须是绝对路径：${sourcePath}`);
  if (!isPathAllowed(source)) throw new HttpError(403, '源文件不在本次会话已放行的路径里');

  // 两种定位方式：按「层/年/bundle/rel」现算，或按调用方给的落点相对路径原样落（再平衡）。
  const fixedRel = destRel ? sanitizeRel(destRel).join('/') : '';
  const dest = fixedRel
    ? buildDestPathFromRel({ destRoot, destRel: fixedRel })
    : buildDestPath({ destRoot, tier, year, bundleId, rel });
  const finalRel = fixedRel || destRelFor({ tier, year, bundleId, rel });

  let stat;
  try {
    stat = await fs.stat(source);
  } catch {
    return { ok: false, action: 'missing-source', reason: `源文件不存在：${source}` };
  }
  if (!stat.isFile()) return { ok: false, action: 'not-a-file', reason: '源路径不是普通文件' };

  const existing = await fs.stat(dest).catch(() => null);
  if (existing) {
    if (!existing.isFile()) return { ok: false, action: 'conflict', destPath: dest, reason: '目标位置已存在同名目录' };
    if (existing.size !== stat.size) {
      return {
        ok: false,
        action: 'conflict',
        destPath: dest,
        reason: `目标已存在且大小不同（${existing.size} ≠ ${stat.size}）`,
      };
    }
    const [a, b] = [await sourceHash(source, stat), await sha256File(dest)];
    if (a !== b) return { ok: false, action: 'conflict', destPath: dest, reason: '目标已存在且内容不同' };
    return { ok: true, action: 'exists', destPath: dest, destRel: finalRel, size: stat.size, hash: a };
  }

  if (dryRun) return { ok: true, action: 'dry-run', destPath: dest, destRel: finalRel, size: stat.size };

  try {
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(source, dest, fs.constants.COPYFILE_EXCL);
  } catch (err) {
    if (err?.code === 'EEXIST') return { ok: false, action: 'conflict', destPath: dest, reason: '目标在复制过程中被创建' };
    return { ok: false, action: 'copy-failed', destPath: dest, reason: err?.message || String(err) };
  }

  const copied = await sha256File(dest);
  const original = await sourceHash(source, stat);
  if (copied !== original) {
    await fs.unlink(dest).catch(() => {});
    return { ok: false, action: 'verify-failed', destPath: dest, reason: '复制后 hash 与源不一致，已删除目标文件' };
  }
  return { ok: true, action: 'copied', destPath: dest, destRel: finalRel, size: stat.size, hash: copied };
}

/** 已存在且一致时也算成功（幂等重跑），但要把 action 透出来。 */
export function isCopySuccess(result) {
  return result?.ok === true && (result.action === 'copied' || result.action === 'exists' || result.action === 'dry-run');
}

/**
 * 按目录批量复制：一个请求把同目录下的一批文件搬过去。
 *
 * 逐文件仍然走 copyInto（同一套越界/hash/幂等规则），只是省掉 N 次请求；
 * 默认遇到第一个失败就停，返回已处理的部分——「成功 30、第 31 个失败」比「714 个都失败」有用。
 */
export async function copyMany({
  destRoot,
  tier,
  year,
  bundleId,
  items = [],
  dryRun = false,
  stopOnError = true,
} = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) throw new HttpError(400, 'items 不能为空');
  const results = [];
  let stopped = null;
  for (const item of list) {
    const rel = String(item?.rel || '');
    const sourcePath = String(item?.sourcePath || '');
    let result;
    try {
      result = await copyInto({ sourcePath, destRoot, tier, year, bundleId, rel, destRel: item?.destRel || '', dryRun });
    } catch (err) {
      // 放行/参数这类整批都会中的错，直接抛出去，不要逐条重试。
      if (err instanceof HttpError) throw err;
      result = { ok: false, action: 'copy-failed', reason: err?.message || String(err) };
    }
    results.push({ rel, sourcePath, ...result });
    if (!isCopySuccess(result) && stopOnError) {
      stopped = { rel, sourcePath, action: result?.action || 'failed', reason: result?.reason || '' };
      break;
    }
  }
  const copied = results.filter((row) => row.action === 'copied').length;
  const existed = results.filter((row) => row.action === 'exists').length;
  const failed = results.filter((row) => !isCopySuccess(row)).length;
  return { ok: failed === 0, total: list.length, copied, existed, failed, stopped, results };
}

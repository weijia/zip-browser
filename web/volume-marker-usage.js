// 「这个卷身份名下挂着什么」：写标记前要知道代价，所以把三类按 volumeId 记账的数据数出来。
//
//   文件标签   file-tags/<volumeId>/ 下的分片（replay 后按 rel 计数）
//   清单分片   struct/<volumeId>.<createdTime>.json
//   副本账     copies/*/ 里 fileKey（现行记录）或 bundleId（旧记录）以 `vol:<volumeId>/` 开头的记录
//
// 全部走数据同步组的 fs（zen-fs 的 readdir / readFile），不是本机磁盘；
// 每类单独 try，失败的那类带 error 返回而不是抛——抽屉里要能写「这一类读不到」，
// 不能因为副本账读失败就把「标签 12 条」也一起吞掉。

import { readFileTagState } from './tags-sharded.js';
import { readAllCopyRecords } from './copy-store.js';

const TAG_ROOT = 'file-tags';
const STRUCT_ROOT = 'struct';

function asNames(value) {
  return (Array.isArray(value) ? value : []).map(String);
}

/** `vol:<id>/...` → 是否属于这个卷身份。必须带 `/` 边界，否则 abc 会匹配到 abcd。 */
export function bundleBelongsVolume(bundleId, volumeId) {
  const id = String(volumeId || '').trim();
  if (!id) return false;
  const text = String(bundleId || '');
  return text === `vol:${id}` || text.startsWith(`vol:${id}/`);
}

/**
 * 一条副本记录算不算这个卷名下的：先看 `fileKey`（现行 makeCopyRecord 只写这个），
 * 再看 `bundleId`（2026 年以前的旧记录里才有）。两边都没有 `vol:` 前缀的记录（例如老的本机绝对路径）
 * 无法归卷，宁可不算，也不要猜。
 */
export function copyBelongsToVolume(record, volumeId) {
  return bundleBelongsVolume(record?.fileKey, volumeId) || bundleBelongsVolume(record?.bundleId, volumeId);
}

/**
 * @param {{connected: {fp: any, pathFor: (p: string) => string}, volumeIds?: string[]}} opts
 * @returns {Promise<{usage: Record<string, {tags: number, shards: number, copies: number, errors: string[]}>, at: number}>}
 */
export async function collectMarkerUsage({ connected, volumeIds = [] } = {}) {
  const at = Date.now();
  const ids = [...new Set((Array.isArray(volumeIds) ? volumeIds : []).map((id) => String(id || '').trim()).filter(Boolean))];
  const usage = {};
  for (const id of ids) usage[id] = { tags: 0, shards: 0, copies: 0, errors: [] };
  if (!ids.length) return { usage, at };
  if (!connected?.fp || typeof connected.pathFor !== 'function') {
    for (const id of ids) usage[id].errors.push('没有连上数据同步组');
    return { usage, at };
  }

  // 清单分片：目录名一次读完，按 `<id>.` 前缀分组，几条就能算完全部卷。
  let structNames = null;
  try {
    structNames = asNames(await connected.fp.readdir(connected.pathFor(STRUCT_ROOT)));
  } catch (error) {
    structNames = null;
    for (const id of ids) usage[id].errors.push(`读清单分片失败：${error?.message || error}`);
  }
  if (structNames) {
    for (const id of ids) {
      // 分片名是 `<volumeId>.<createdTime>.json`（createdTime 为毫秒 epoch）；
      // 不能只按 `<id>.` 前缀数，否则 `<id>.notes.json` 这类旁注文件也算成一个分片。
      const re = new RegExp(`^${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.\\d+\\.json$`);
      usage[id].shards = structNames.filter((name) => re.test(name)).length;
    }
  }

  // 文件标签：一个卷一份 replay，失败只影响这一卷。
  for (const id of ids) {
    try {
      const state = await readFileTagState(connected, id);
      let count = 0;
      for (const tags of state.tags.values()) {
        if (Array.isArray(tags) && tags.length) count += 1;
      }
      usage[id].tags = count;
    } catch (error) {
      usage[id].errors.push(`读文件标签失败：${error?.message || error}`);
    }
  }

  // 副本账：全量读一次再按 fileKey / bundleId 归位，避免每个卷各扫一遍。
  try {
    const byTarget = await readAllCopyRecords(connected);
    const records = [...(byTarget?.values?.() || [])].flat();
    for (const id of ids) {
      usage[id].copies = records.filter((record) => copyBelongsToVolume(record, id)).length;
    }
  } catch (error) {
    for (const id of ids) usage[id].errors.push(`读副本账失败：${error?.message || error}`);
  }

  return { usage, at };
}

/** 一行摘要文案：三类都为 0 时直说「名下没有记录」，读不到的单独标出来。 */
export function describeMarkerUsage(row) {
  if (!row) return '';
  const bits = [];
  if (row.tags) bits.push(`标签 ${row.tags} 条`);
  if (row.shards) bits.push(`清单分片 ${row.shards} 个`);
  if (row.copies) bits.push(`副本账 ${row.copies} 条`);
  const errors = Array.isArray(row.errors) ? row.errors.filter(Boolean) : [];
  if (errors.length) return `${bits.length ? `${bits.join(' · ')}；` : ''}${errors.join('；')}`;
  return bits.length ? bits.join(' · ') : '名下没有记录';
}
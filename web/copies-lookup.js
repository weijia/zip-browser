// 副本事实的唯一读入口。
//
// 分层页要看「这个文件几份」，UFS 树也要看「这个文件几份」——两处必须读同一份账，
// 否则同一份文件在两个页面显示不同份数，比看不到更糟。
//
// 读法有三条兜底（每一条都对应一个真实踩过的坑）：
// 1. 所有已加载的数据组都读一遍再合并：写回与读回可能不在同一个组；
// 2. 配置里已点名的目标按路径直接读，不依赖 `copies/` 的目录列举（新目标目录会列不到）；
// 3. 读失败如实冒出来，不当成「一个副本都没有」。

import { getConnectedFs, listDataGroupFs } from './manifest-sync.js';
import { readCopyRecordsFromGroups, buildCopyIndex, TIER_CONFIG_PATH, TIER_CONFIG_LEGACY_PATH } from './copy-store.js';
import { copyTargetsOfConfig } from './tier-model.js';

/** 静默读分层配置（只为了拿到已知目标列表，读不到就当没有）。 */
async function readConfigQuiet(connected) {
  if (!connected?.fp) return null;
  for (const candidate of [TIER_CONFIG_PATH, TIER_CONFIG_LEGACY_PATH]) {
    try {
      return JSON.parse(await connected.fp.readFile(candidate, 'utf8'));
    } catch {
      // 换下一个候选；都没有就当没配置。
    }
  }
  return null;
}

/**
 * 读副本事实。
 *
 * @param {object}  options
 * @param {object}  options.connected 已连接的数据组文件视图；省略则现取
 * @param {object}  options.config    分层配置（用于 known targets）；省略则自己读一份
 * @returns {Promise<{connected: boolean, records: object[], sources: object[], errors: object[], index: object|null}>}
 *          `connected=false` 时 `index` 为 null —— 调用方必须区分「没连组」与「一份副本都没有」。
 */
export async function readCopiesAll({ connected = null, config = null } = {}) {
  const conn = connected || getConnectedFs();
  if (!conn?.fp) return { connected: false, records: [], sources: [], errors: [], index: null };

  let groups = [];
  try {
    groups = await listDataGroupFs();
  } catch {
    groups = [];
  }
  if (!Array.isArray(groups) || !groups.length) {
    groups = [{ id: '', fp: conn.fp, pathFor: conn.pathFor }];
  }

  const cfg = config || await readConfigQuiet(conn);
  const result = await readCopyRecordsFromGroups(groups, { extraTargets: copyTargetsOfConfig(cfg) });
  return {
    connected: true,
    records: result.records,
    sources: result.sources,
    errors: result.errors,
    index: buildCopyIndex(result.records),
  };
}
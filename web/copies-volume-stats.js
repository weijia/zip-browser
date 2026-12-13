// 副本账按「卷」汇总：副本存在哪个卷、哪个卷的文件被复制出去了。
//
// 读的是数据组的 /copies/<targetId>/<年>/copies-*.json（readAllCopyRecords），
// 一条记录的归属看两个字段：
//   targetId  `vol:<id>`            → 副本「存在」这个卷上（网盘目标不是 vol:，归到 byNet）
//   fileKey   `vol:<id>/<rel>`      → 这份副本来自哪个卷（源卷，含复制到网盘的那部分）
//
// 只把 active / skipped / linked 算进「在」的副本与体积（linked 是 UFS 快照/指认的声明型副本，
// 单列在 row.linked / totals.linkedCopies 里，方便页面标「含声明 N」）；
// deleted / failed 单独计数，免得页面把已经删掉的副本也算成占地方。

import { readAllCopyRecords, COPY_COUNT_STATUS } from './copy-store.js';

const lower = (value) => String(value ?? '').trim().toLowerCase();
const bareVol = (value) => String(value ?? '').replace(/^vol:/, '').trim();

/** `vol:<id>` / `vol:<id>/rel` → 卷 ID；不是卷就返回空串。 */
export function volumeOfRef(value) {
  const text = String(value ?? '').trim();
  if (!/^vol:/i.test(text)) return '';
  return bareVol(text.split('/')[0]);
}

function emptyRow() {
  // `linked` 是「声明型副本」（UFS 快照 / 手工指认），计入份数但单独标出来，别冒充已核对。
  return { copies: 0, sizeBytes: 0, latestAt: 0, volumeId: '', linked: 0, linkedBytes: 0 };
}

function bump(row, record, linked = false) {
  row.copies += 1;
  row.sizeBytes += Number(record?.size) || 0;
  if (linked) {
    row.linked += 1;
    row.linkedBytes += Number(record?.size) || 0;
  }
  const at = Number(record?.publishedAt) || 0;
  if (at > row.latestAt) row.latestAt = at;
}

function bumpMap(map, key, record, { volumeId = '' } = {}) {
  if (!key) return;
  let row = map.get(key);
  if (!row) {
    row = emptyRow();
    map.set(key, row);
  }
  // 保留第一次看到的原始大小写：卷 ID 是给用户看的，别在这里改成小写。
  if (!row.volumeId && volumeId) row.volumeId = String(volumeId);
  bump(row, record, record?.status === 'linked');
}

/**
 * 纯函数：`readAllCopyRecords()` 的 Map<targetId, records[]> → 按目标卷 / 源卷 / 网盘三份汇总。
 *
 * @param {Map<string, Array>} byTarget
 * @returns {{byTargetVolume: Map, bySourceVolume: Map, byNet: Map, totals: object, dead: object}}
 */
export function aggregateCopyRecords(byTarget) {
  const byTargetVolume = new Map();
  const bySourceVolume = new Map();
  const byNet = new Map();
  const totals = { records: 0, copies: 0, sizeBytes: 0, volumeCopies: 0, netCopies: 0, deadCopies: 0, deadBytes: 0, linkedCopies: 0, linkedBytes: 0 };
  const dead = { copies: 0, sizeBytes: 0 };

  const entries = byTarget && typeof byTarget.entries === 'function' ? [...byTarget.entries()] : [];
  for (const [dirKey, records] of entries) {
    for (const record of Array.isArray(records) ? records : []) {
      totals.records += 1;
      const status = String(record?.status || 'active');
      const counted = COPY_COUNT_STATUS.has(status);
      const linked = status === 'linked';
      const size = Number(record?.size) || 0;
      if (!counted) {
        dead.copies += 1;
        dead.sizeBytes += size;
        continue;
      }
      totals.copies += 1;
      totals.sizeBytes += size;
      if (linked) {
        totals.linkedCopies += 1;
        totals.linkedBytes += size;
      }

      // 目标：记录里的 targetId 最准；老记录缺字段时退回目录名。
      const targetRef = String(record?.targetId || dirKey || '');
      const targetVolume = volumeOfRef(targetRef);
      if (targetVolume) {
        bumpMap(byTargetVolume, lower(targetVolume), record, { volumeId: targetVolume });
        totals.volumeCopies += 1;
      } else {
        bumpMap(byNet, targetRef || '(未标明目标)', record);
        totals.netCopies += 1;
      }

      // 源：fileKey 形如 `vol:<id>/<rel>`；不是卷的（例如 C:\ 绝对路径的老记录）无法归卷。
      const sourceVolume = volumeOfRef(record?.fileKey);
      if (sourceVolume) bumpMap(bySourceVolume, lower(sourceVolume), record);
    }
  }

  totals.deadCopies = dead.copies;
  totals.deadBytes = dead.sizeBytes;
  return { byTargetVolume, bySourceVolume, byNet, totals, dead };
}

/**
 * 读数据组里的全部副本账再汇总。读不到直接抛，由调用方决定「这一块读不到」怎么显示。
 *
 * @param {{fp: any, pathFor: Function}} connected 数据同步组
 * @param {{extraTargets?: string[]}} opts 额外已知目标（目录列表落后时也要读到）
 */
export async function collectVolumeCopyStats(connected, { extraTargets = [] } = {}) {
  if (!connected?.fp) throw new Error('数据同步组未就绪');
  const byTarget = await readAllCopyRecords(connected, { extraTargets });
  const agg = aggregateCopyRecords(byTarget);
  return { ...agg, at: Date.now() };
}
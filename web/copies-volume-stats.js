// 副本账按「卷」汇总：副本存在哪个卷、哪个卷的文件被复制出去了。
//
// 读的是数据组的 /copies/<targetId>/<年>/copies-*.json（readAllCopyRecords），
// 一条记录的归属看两个字段：
//   targetId  `vol:<id>`            → 副本「存在」这个卷上（网盘目标不是 vol:，归到 byNet）
//   fileKey   `vol:<id>/<rel>`      → 这份副本来自哪个卷（源卷，含复制到网盘的那部分）
//
// 只把 active / skipped 算进「在」的副本与体积（绑定的副本也是 skipped：远端本来就有同一内容）；
// deleted / failed 单独计数，免得页面把已经删掉的副本也算成占地方。

import { readAllCopyRecords, COPY_LIVE_STATUS } from './copy-store.js';

const lower = (value) => String(value ?? '').trim().toLowerCase();
const bareVol = (value) => String(value ?? '').replace(/^vol:/, '').trim();

/** `vol:<id>` / `vol:<id>/rel` → 卷 ID；不是卷就返回空串。 */
export function volumeOfRef(value) {
  const text = String(value ?? '').trim();
  if (!/^vol:/i.test(text)) return '';
  return bareVol(text.split('/')[0]);
}

// 明细只留一小撮：这一页要能点开看「副本落在哪个目录」，但不能把整本账搬进 DOM。
const MAX_DIRS_PER_VOLUME = 24;
const MAX_FILES_PER_DIR = 12;

/** `cold/2026/a.zip` → `cold/2026`；卷根上的副本返回空串。 */
export function dirOfRemotePath(remotePath) {
  const clean = String(remotePath ?? '').trim().replace(/^\/+/, '');
  if (!clean) return '';
  const parts = clean.split('/');
  parts.pop();
  return parts.join('/');
}

function emptyRow() {
  return { copies: 0, sizeBytes: 0, latestAt: 0, volumeId: '', dirs: new Map(), dirsMore: 0 };
}

function bump(row, record) {
  row.copies += 1;
  row.sizeBytes += Number(record?.size) || 0;
  const at = Number(record?.publishedAt) || 0;
  if (at > row.latestAt) row.latestAt = at;
}

/** 目标一侧才记目录：源卷的 remotePath 指的是别人盘上的位置，记到源卷上会说错话。 */
function bumpDirs(row, record) {
  const dir = dirOfRemotePath(record?.remotePath);
  const key = lower(dir);
  let bucket = row.dirs.get(key);
  if (!bucket) {
    if (row.dirs.size >= MAX_DIRS_PER_VOLUME) {
      row.dirsMore += 1;
      return;
    }
    bucket = { dir, copies: 0, sizeBytes: 0, latestAt: 0, files: [], more: 0 };
    row.dirs.set(key, bucket);
  }
  bucket.copies += 1;
  bucket.sizeBytes += Number(record?.size) || 0;
  const at = Number(record?.publishedAt) || 0;
  if (at > bucket.latestAt) bucket.latestAt = at;
  if (bucket.files.length < MAX_FILES_PER_DIR) {
    bucket.files.push({ path: String(record?.remotePath || ''), size: Number(record?.size) || 0, at });
  } else {
    bucket.more += 1;
  }
}


function bumpMap(map, key, record, { volumeId = '', withDirs = false } = {}) {
  if (!key) return;
  let row = map.get(key);
  if (!row) {
    row = emptyRow();
    map.set(key, row);
  }
  // 保留第一次看到的原始大小写：卷 ID 是给用户看的，别在这里改成小写。
  if (!row.volumeId && volumeId) row.volumeId = String(volumeId);
  bump(row, record);
  if (withDirs) bumpDirs(row, record);
}

/**
 * 账里的「一份副本一行」：同 id 取后写的那条（撤副本 = 追加一条 deleted），
 * 没有 id 的老记录按 (fileKey, targetId, remotePath) 认同一个身份，不静默丢。
 * 同一时刻两条都在时，deleted / failed 的结论优先——和 copy-store 的位置索引同一口径。
 */
function copyFacts(byTarget) {
  const out = new Map();
  const entries = byTarget && typeof byTarget.entries === 'function' ? [...byTarget.entries()] : [];
  for (const [, records] of entries) {
    for (const record of Array.isArray(records) ? records : []) {
      if (!record) continue;
      const key = record?.id
        ? `id:${record.id}`
        : `k:${record?.fileKey}\u0000${record?.targetId}\u0000${record?.contentHash}\u0000${record?.remotePath}`;
      const previous = out.get(key);
      if (!previous) {
        out.set(key, record);
        continue;
      }
      const before = Number(previous.publishedAt) || 0;
      const now = Number(record.publishedAt) || 0;
      if (now !== before) {
        if (now > before) out.set(key, record);
        continue;
      }
      // 同一时刻：删掉 / 失败的结论优先，别让先读到的 active 盖回去。
      if (!COPY_LIVE_STATUS.has(String(record.status || 'active'))) out.set(key, record);
    }
  }
  return [...out.values()];
}

/**
 * 纯函数：`readAllCopyRecords()` 的 Map<targetId, records[]> → 按目标卷 / 源卷 / 网盘三份汇总。
 *
 * 账是追加式的：撤掉一份副本是再写一条同 id、`status: deleted` 的记录，不是删掉旧那条。
 * 所以这里必须先按 id 去重、后写的为准（`buildCopyIndex` 的 byId 就是这条口径），
 * 否则「已删的副本」会跟着更早那条 active 一直算在份数里、还挂在目录明细上。
 *
 * @param {Map<string, Array>} byTarget
 * @returns {{byTargetVolume: Map, bySourceVolume: Map, byNet: Map, totals: object, dead: object}}
 */
export function aggregateCopyRecords(byTarget) {
  const byTargetVolume = new Map();
  const bySourceVolume = new Map();
  const byNet = new Map();
  // 已删 / 失败的副本单独按目标卷记一份：它不进「存了几份」，但要让卷行能说清「这 3 份是删掉的」。
  const deadByVolume = new Map();
  const totals = { records: 0, copies: 0, sizeBytes: 0, volumeCopies: 0, netCopies: 0, deadCopies: 0, deadBytes: 0 };
  const dead = { copies: 0, sizeBytes: 0 };

  const entries = byTarget && typeof byTarget.entries === 'function' ? [...byTarget.entries()] : [];
  // 原始条数照记（这是「账里有多少行」），份数按去重后的身份算。
  for (const [, records] of entries) {
    totals.records += Array.isArray(records) ? records.length : 0;
  }
  for (const record of copyFacts(byTarget)) {
    const live = COPY_LIVE_STATUS.has(String(record?.status || 'active'));
    const size = Number(record?.size) || 0;
    if (!live) {
      dead.copies += 1;
      dead.sizeBytes += size;
      const deadVolume = volumeOfRef(record?.targetId);
      if (deadVolume) {
        const key = lower(deadVolume);
        let row = deadByVolume.get(key);
        if (!row) {
          row = { volumeId: deadVolume, copies: 0, sizeBytes: 0 };
          deadByVolume.set(key, row);
        }
        row.copies += 1;
        row.sizeBytes += size;
      }
      continue;
    }
    totals.copies += 1;
    totals.sizeBytes += size;

    // 目标：记录里的 targetId 最准；老记录缺字段时退回目录名。
    const targetRef = String(record?.targetId || '');
    const targetVolume = volumeOfRef(targetRef);
    if (targetVolume) {
      bumpMap(byTargetVolume, lower(targetVolume), record, { volumeId: targetVolume, withDirs: true });
      totals.volumeCopies += 1;
    } else {
      bumpMap(byNet, targetRef || '(未标明目标)', record, { withDirs: true });
      totals.netCopies += 1;
    }

    // 源：fileKey 形如 `vol:<id>/<rel>`；不是卷的（例如 C:\ 绝对路径的老记录）无法归卷。
    const sourceVolume = volumeOfRef(record?.fileKey);
    if (sourceVolume) bumpMap(bySourceVolume, lower(sourceVolume), record);
  }

  totals.deadCopies = dead.copies;
  totals.deadBytes = dead.sizeBytes;
  return { byTargetVolume, bySourceVolume, byNet, deadByVolume, totals, dead };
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
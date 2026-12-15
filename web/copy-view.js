// 文件行「副本」徽标的唯一数据来源：数据组里的 /copies 记录。
//
// 记录只写事实（哪个文件内容 → 哪个远端路径），URL 是显示时用网盘登记现算的，
// 所以换了域名/前缀不用改历史记录。/selection.json 里的旧副本引用只读保留，
// 不再写回——副本从此只有 /copies 一个入口。

import { mergeCopyRefLists } from './file-copy-ui.js';
import { createFoldedKeys } from './folded-keys.js';
import { hostRelativePath } from './manifest-export.js';
import { emptyCopyRefs, sanitizeCopyRefs } from './manifest-selection.js';
import { buildCopyIndex, hostPathForFileKey, isBoundCopy, readAllCopyRecords, remoteUrlFor } from './copy-store.js';
import { getConnectedFs } from './manifest-sync.js';
import { volumeLetters } from './ufs-public-publisher.js';

let options = {};
let state = emptyCopyRefs();
let index = buildCopyIndex([]);
let legacy = emptyCopyRefs();
let derived = {};
let loading = null;

export function copyViewState() {
  return state;
}

export function copyViewIndex() {
  return index;
}

export function initCopyView(opts = {}) {
  options = opts;
}

/** 旧 /selection.json 里的副本引用：只显示，不参与写入，也不再回写。 */
export function setLegacyCopyRefs(refs) {
  legacy = sanitizeCopyRefs(refs);
  rebuild();
}

export function buildDerived(records, letters, entries) {
  const out = {};
  // 折叠表只做「大小写算同一条」的判定：key 用首次出现的写法，查回来是 O(1)。
  const folded = createFoldedKeys();
  for (const record of records) {
    if (!(record.status === 'active' || record.status === 'skipped')) continue;
    const hostPath = hostPathForFileKey(record.fileKey, letters);
    const rel = hostPath ? hostRelativePath(hostPath) : null;
    if (!rel) continue;
    const entry = entries.find((item) => item?.dir === record.targetId);
    // share 型（蓝奏云）直接读分享短链 + 提取码，不靠登记.url + remotePath 拼。
    const isShare = record.locator === 'share' && /^https?:\/\//i.test(record.share?.url || '');
    const url = isShare ? record.share.url : (entry ? remoteUrlFor(entry, record.remotePath) : '');
    // 目标卷（vol:<id>）不在网盘登记里，没有 URL：仍然要列出来，值用卷内路径，
    // 详情页再用 hostinfo 把卷换成盘符 / 磁盘 SN——否则「副本存在哪块盘」看不到。
    const targetId = String(record.targetId || '');
    const volumeId = /^vol:/i.test(targetId) ? targetId.replace(/^vol:/i, '') : '';
    const drive = volumeId ? (letters.get(volumeId) || letters.get(targetId) || '') : '';
    if (!url && !volumeId) continue;
    const key = folded.ensure(rel);
    const list = out[key] || (out[key] = []);
    if (list.some((ref) => ref.id === record.id)) continue;
    const code = isShare && record.share.code ? ` 提取码 ${record.share.code}` : '';
    const where = isShare ? (record.remotePath || '分享链接') : record.remotePath;
    list.push({
      id: record.id,
      kind: url ? 'url' : 'path',
      value: url || `vol:${volumeId}/${record.remotePath}`,
      label: url
        ? `${record.targetKind || '副本'} · ${entry?.name || record.targetId}`
        : `卷 ${drive ? `${drive}:` : String(volumeId).slice(0, 8)}`,
      note: `${record.status === 'active' ? '已上传' : isBoundCopy(record) ? '绑定（远端已有）' : '远端已存在'}${code} ${where}`,
      addedAt: Number(record.publishedAt) || 0,
    });
  }
  return out;
}

function rebuild() {
  const refs = {};
  const legacyMap = new Map(
    Object.entries(legacy?.refs || {}).map(([key, list]) => [key.toLowerCase(), list]),
  );
  const keys = [...new Set([...Object.keys(derived), ...legacyMap.keys()])];
  const folded = createFoldedKeys();
  for (const key of keys) {
    const target = folded.ensure(key);
    // /copies 记录排在前面：同一 URL 与 selection.json 旧引用重复时保留新记录。
    refs[target] = mergeCopyRefLists(refs[target] || [], derived[target] || [], legacyMap.get(key.toLowerCase()) || []);
  }
  state = sanitizeCopyRefs({ v: 1, updatedAt: Date.now(), refs });
  if (typeof options.onChange === 'function') options.onChange(state);
}

/** 重读全部副本记录并重建徽标视图；并发调用合并成一次。 */
export async function refreshCopyView() {
  if (loading) return loading;
  loading = (async () => {
    const connected = getConnectedFs();
    if (!connected?.fp) return;
    const letters = await volumeLetters().catch(() => new Map());
    let entries = [];
    try {
      const data = await options.api?.('/api/drives');
      entries = Array.isArray(data?.networkDrives) ? data.networkDrives : [];
    } catch { /* 登记读不到时只保留无链接的旧引用 */ }
    const grouped = await readAllCopyRecords(connected).catch(() => new Map());
    const records = [...grouped.values()].flat().sort((a, b) => (a.publishedAt || 0) - (b.publishedAt || 0));
    index = buildCopyIndex(records);
    derived = buildDerived(records, letters, entries);
    rebuild();
  })().catch((err) => {
    console.warn('copy view refresh failed', err);
  }).finally(() => {
    loading = null;
  });
  return loading;
}

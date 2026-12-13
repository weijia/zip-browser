// 副本对象的形状与校验（权威字段表见 docs/data-model.md §4.2）。
//
// 这里只做纯数据：构造、规范化、id 派生、状态判断。
// 不碰存储、不碰 DOM，浏览器与 Node 共用。

import { issue } from '../result.js';

export const COPIES_ROOT = 'copies';
export const COPY_KIND = 'copy';
export const COPY_BATCH_KIND = 'copy-batch';

/** 状态全集。active/skipped 是“这份副本在”，其余是异常或终态。 */
export const COPY_STATUS = new Set(['active', 'skipped', 'conflict', 'missing', 'deleted', 'failed']);

/** 还算「这份副本在」的状态。 */
export const COPY_LIVE_STATUS = new Set(['active', 'skipped']);

/** hash 的来源：本地实测 / 快照节点声明 / 拿不到。 */
export const HASH_SOURCES = new Set(['measured', 'declared', 'unknown']);

/** content hash 统一成裸小写十六进制；`sha256:` 前缀只是运算来源标记，不入库。 */
export function normalizeHash(value) {
  return String(value ?? '').trim().replace(/^sha256:/i, '').toLowerCase();
}

/** 相对路径规范化：NFC、`/` 分隔、去掉首尾与重复分隔符、拒绝 . 与 ..。 */
export function normalizeRel(value) {
  const parts = String(value ?? '')
    .normalize('NFC')
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part && part !== '.');
  if (parts.some((part) => part === '..')) return '';
  return parts.join('/');
}

/** 紧凑 SHA-1（无依赖，浏览器与 node 同结果），用于稳定 id。 */
export function sha1Hex(value) {
  const bytes = new TextEncoder().encode(String(value ?? ''));
  const total = (((bytes.length + 8) >> 6) + 1) * 64;
  const buffer = new Uint8Array(total);
  buffer.set(bytes);
  buffer[bytes.length] = 0x80;
  const view = new DataView(buffer.buffer);
  const bits = bytes.length * 8;
  view.setUint32(total - 8, Math.floor(bits / 0x100000000));
  view.setUint32(total - 4, bits >>> 0);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const rotl = (x, n) => ((x << n) | (x >>> (32 - n))) >>> 0;
  const w = new Uint32Array(80);

  for (let offset = 0; offset < total; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 80; i += 1) w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i += 1) {
      let f;
      let k;
      if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const next = (rotl(a, 5) + f + e + k + w[i]) >>> 0;
      e = d;
      d = c;
      c = rotl(b, 30);
      b = a;
      a = next;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }
  return [h0, h1, h2, h3, h4].map((value) => value.toString(16).padStart(8, '0')).join('');
}

/** 记录 id 只由 (fileKey, contentHash, targetId) 决定：同事实重复写入是同一行。 */
export function copyIdFor(fileKey, contentHash, targetId) {
  return `cp_${sha1Hex(`${fileKey}\u0000${normalizeHash(contentHash)}\u0000${targetId}`).slice(0, 20)}`;
}

/**
 * 拿不到 hash 时的兜底 id：多带 remotePath，避免“同文件同目标、不同远端路径”撞成一行。
 * 只在 hashSource: 'unknown' 时使用。
 */
export function copyIdFallback(fileKey, targetId, remotePath) {
  return `cp_${sha1Hex(`${fileKey}\u0000${targetId}\u0000${normalizeRel(remotePath)}`).slice(0, 20)}`;
}

/**
 * 定位方式：缺省 path（登记.url + remotePath 派生 URL，WebDAV 用）；
 * share 型（蓝奏云）存分享短链 + 提取码，URL 不参与拼接。
 */
export function normalizeLocator(value) {
  return value === 'share' ? 'share' : 'path';
}

/**
 * 组装一条记录。
 *
 * 有效条件：fileKey、targetId、remotePath 齐全，且 contentHash 非空；
 * 唯一例外是「绑定但拿不到 hash」：declared:true + hashSource:'unknown'，此时 id 走兜底。
 *
 * locator/share 只对分享型目标写入；path 型不落 locator，保持老数据形状不变。
 */
export function makeCopyRecord(input = {}) {
  const fileKey = String(input.fileKey || '');
  const contentHash = normalizeHash(input.contentHash);
  const targetId = String(input.targetId || '');
  const remotePath = normalizeRel(input.remotePath);
  const hashSource = HASH_SOURCES.has(input.hashSource) ? input.hashSource : 'measured';
  const unknownHash = !contentHash;
  const allowUnknown = unknownHash && input.declared === true && hashSource === 'unknown';
  if (!fileKey || !targetId || !remotePath) return null;
  if (unknownHash && !allowUnknown) return null;

  const status = COPY_STATUS.has(input.status) ? input.status : 'active';
  const id = contentHash
    ? copyIdFor(fileKey, contentHash, targetId)
    : copyIdFallback(fileKey, targetId, remotePath);

  const record = {
    v: 1,
    kind: COPY_KIND,
    id,
    fileKey,
    contentHash,
    hashSource,
    size: Number(input.size) || 0,
    targetId,
    targetKind: String(input.targetKind || ''),
    remoteDir: remotePath.split('/').slice(0, -1).join('/'),
    remoteName: remotePath.split('/').pop() || '',
    remotePath,
    runId: String(input.runId || ''),
    publishedAt: Number(input.publishedAt) || Date.now(),
    status,
    verifiedAt: Number(input.verifiedAt) || 0,
  };
  if (normalizeLocator(input.locator) === 'share') {
    const shareUrl = String(input.share?.url || '').trim();
    const code = String(input.share?.code || '').trim();
    if (/^https?:\/\//i.test(shareUrl)) {
      record.locator = 'share';
      record.share = { url: shareUrl };
      if (code) record.share.code = code;
    }
  }
  return record;
}

/**
 * 绑定的一份副本（不是我们传上去的，是把已有的远端文件认到本机文件头上）。
 * 它就是一条正常的 skipped 记录，只多 declared/source/boundAt 三个标记。
 */
export function makeBoundCopyRecord(input = {}) {
  const record = makeCopyRecord({ ...input, status: 'skipped', declared: true });
  if (!record) return null;
  record.declared = true;
  record.source = String(input.source || 'manual');
  record.boundAt = Number(input.boundAt) || Date.now();
  return record;
}

export function isBoundCopy(record) {
  return record?.declared === true;
}

export function isLiveCopy(record) {
  return COPY_LIVE_STATUS.has(record?.status);
}

export function isRemovedCopy(record) {
  return record?.status === 'deleted';
}

/** 一批副本的落盘文档（一片一批）。 */
export function makeCopyBatch({ targetId, records, at = Date.now(), runId = '', host = 'pc' } = {}) {
  const list = (Array.isArray(records) ? records : []).filter(Boolean);
  if (!targetId || !list.length) return null;
  return {
    v: 1,
    kind: COPY_BATCH_KIND,
    at,
    runId,
    host,
    targetId: String(targetId),
    records: list,
  };
}

/**
 * 校验一条记录，返回 issue 列表（空数组表示通过）。
 * 只查形状与一致性，不查远端是否存在。
 */
export function validateCopyRecord(record) {
  const out = [];
  if (!record || typeof record !== 'object') return [issue('io', { detail: 'record 不是对象' })];
  if (!String(record.fileKey || '')) out.push(issue('io', { detail: '缺 fileKey' }));
  if (!String(record.targetId || '')) out.push(issue('io', { detail: '缺 targetId' }));
  const remotePath = normalizeRel(record.remotePath);
  if (!remotePath) out.push(issue('io', { detail: '缺 remotePath' }));
  const hash = normalizeHash(record.contentHash);
  const hashSource = HASH_SOURCES.has(record.hashSource) ? record.hashSource : 'measured';
  if (!hash && !(record.declared === true && hashSource === 'unknown')) {
    out.push(issue('hash-missing', { path: record.fileKey, detail: '缺 contentHash' }));
  }
  if (hashSource === 'unknown' && record.status === 'active') {
    out.push(issue('conflict', { path: record.fileKey, detail: 'unknown hash 不能是 active' }));
  }
  if (!COPY_STATUS.has(record.status)) {
    out.push(issue('io', { path: record.fileKey, detail: `未知 status: ${record.status}` }));
  }
  return out;
}
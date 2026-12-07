// 记录的形状与校验：两个 Store 实现共用，保证落盘语义完全一致。
import { normalizeMtime } from './freshness.js';

const HASH_RE = /^sha256:[0-9a-f]{64}$/;

/** 返回不合法的原因；合法返回 null。 */
export function validateRecord(record) {
  if (!record || typeof record.key !== 'string' || !record.key.includes('|')) return 'key';
  if (record.kind !== 'file' && record.kind !== 'dir') return 'kind';
  if (normalizeMtime(record.mtimeMs) === null) return 'mtime';
  if (record.kind === 'file') {
    const size = Number(record.size);
    if (!Number.isFinite(size) || size < 0) return 'size';
    if (record.hash != null && !HASH_RE.test(String(record.hash))) return 'hash';
  }
  if (record.summary) {
    const { fileCount, totalSize, asOf } = record.summary;
    const ok = [fileCount, totalSize, asOf].every((value) => Number.isFinite(Number(value)));
    if (!ok) return 'summary';
  }
  return null;
}

/** 规范化时间戳：不合法的时间戳在这之前已经被 validateRecord 挡掉。 */
export function normalizeRecord(record) {
  const computedAt = Number(record.computedAt);
  return {
    ...record,
    mtimeMs: normalizeMtime(record.mtimeMs),
    computedAt: Number.isFinite(computedAt) && computedAt > 0 ? computedAt : Date.now(),
  };
}
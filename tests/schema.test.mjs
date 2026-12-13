import test from 'node:test';
import assert from 'node:assert/strict';

import {
  COPY_STATUS,
  copyIdFallback,
  copyIdFor,
  isBoundCopy,
  isLiveCopy,
  makeBoundCopyRecord,
  makeCopyBatch,
  makeCopyRecord,
  normalizeHash,
  normalizeRel,
  sha1Hex,
  validateCopyRecord,
} from '../shared/schema/copy.js';
import { makeTagBatch, makeTagEvent, validateBundleDoc, validateTagBatch } from '../shared/schema/ufs.js';
import { copyRefsSummary, normalizeDocCopyRef, validateFileListDoc } from '../shared/schema/filelist.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

test('copy：normalizeHash / normalizeRel 与老口径一致', () => {
  assert.equal(normalizeHash(' SHA256:' + 'A'.repeat(64)), 'a'.repeat(64));
  assert.equal(normalizeRel('\\a\\b//c/'), 'a/b/c');
  assert.equal(normalizeRel('a/../b'), '');
});

test('copy：sha1Hex 与 id 派生稳定', () => {
  assert.equal(sha1Hex('abc'), 'a9993e364706816aba3e25717850c26c9cd0d89d');
  assert.equal(copyIdFor('vol:1/a', HASH_A, 'D:\\Dav').length, 23);
  assert.equal(copyIdFor('vol:1/a', HASH_A, 'D:\\Dav'), copyIdFor('vol:1/a', `sha256:${HASH_A}`, 'D:\\Dav'));
});

test('copy：makeCopyRecord 老形状不变（不写 hashSource 之外的新字段）', () => {
  const record = makeCopyRecord({
    fileKey: 'vol:1/a.jpg',
    contentHash: HASH_A,
    targetId: 'D:\\Dav',
    targetKind: 'WebDav',
    remotePath: '2026/bundle/a.jpg',
    size: 10,
    publishedAt: 123,
  });
  assert.equal(record.status, 'active');
  assert.equal(record.hashSource, 'measured');
  assert.equal(record.remoteDir, '2026/bundle');
  assert.equal(record.remoteName, 'a.jpg');
  assert.equal(record.verifiedAt, 0);
});

test('copy：缺 hash 且不是 declared+unknown 时无效', () => {
  const base = { fileKey: 'vol:1/a', targetId: 'T', remotePath: 'a' };
  assert.equal(makeCopyRecord(base), null);
  assert.equal(makeCopyRecord({ ...base, declared: true }), null);
  assert.equal(makeCopyRecord({ ...base, hashSource: 'unknown' }), null);
});

test('copy：declared + unknown 允许，id 走兜底且含 remotePath', () => {
  const record = makeCopyRecord({
    fileKey: 'vol:1/a', targetId: 'T', remotePath: 'x/a', hashSource: 'unknown', declared: true,
  });
  assert.equal(record.contentHash, '');
  assert.equal(record.hashSource, 'unknown');
  assert.equal(record.id, copyIdFallback('vol:1/a', 'T', 'x/a'));
  assert.notEqual(record.id, copyIdFallback('vol:1/a', 'T', 'y/a'));
});

test('copy：绑定的记录是 skipped + declared，hashSource 透传', () => {
  const record = makeBoundCopyRecord({
    fileKey: 'vol:1/a', contentHash: HASH_A, targetId: 'T', remotePath: 'x/a', source: 'ufs', hashSource: 'declared',
  });
  assert.equal(record.status, 'skipped');
  assert.equal(record.declared, true);
  assert.equal(record.source, 'ufs');
  assert.equal(record.hashSource, 'declared');
  assert.equal(isBoundCopy(record), true);
  assert.equal(isLiveCopy(record), true);
});

test('copy：撤销记录仍可构造，status 进入终态', () => {
  const record = makeCopyRecord({
    fileKey: 'vol:1/a', contentHash: HASH_A, targetId: 'T', remotePath: 'x/a', status: 'deleted',
  });
  assert.equal(record.status, 'deleted');
  assert.equal(COPY_STATUS.has(record.status), true);
  assert.equal(isLiveCopy(record), false);
});

test('copy：share 型才写 locator/share', () => {
  const share = makeCopyRecord({
    fileKey: 'vol:1/a', contentHash: HASH_A, targetId: 'T', remotePath: 'x/a',
    locator: 'share', share: { url: 'https://lanzou.example/x', code: 'abcd' },
  });
  assert.equal(share.locator, 'share');
  assert.equal(share.share.code, 'abcd');

  const plain = makeCopyRecord({ fileKey: 'vol:1/a', contentHash: HASH_A, targetId: 'T', remotePath: 'x/a' });
  assert.equal('locator' in plain, false);

  const bad = makeCopyRecord({
    fileKey: 'vol:1/a', contentHash: HASH_A, targetId: 'T', remotePath: 'x/a',
    locator: 'share', share: { url: 'ftp://nope' },
  });
  assert.equal('share' in bad, false);
});

test('copy：validateCopyRecord 查形状与 unknown-active 冲突', () => {
  assert.deepEqual(validateCopyRecord(makeCopyRecord({
    fileKey: 'vol:1/a', contentHash: HASH_A, targetId: 'T', remotePath: 'a',
  })), []);

  const unknownActive = { fileKey: 'a', targetId: 'T', remotePath: 'a', contentHash: '', hashSource: 'unknown', status: 'active' };
  const codes = validateCopyRecord(unknownActive).map((item) => item.code);
  assert.ok(codes.includes('conflict'));
});

test('copy：makeCopyBatch 一片一批', () => {
  const record = makeCopyRecord({ fileKey: 'vol:1/a', contentHash: HASH_A, targetId: 'T', remotePath: 'a' });
  const batch = makeCopyBatch({ targetId: 'T', records: [record], at: 5, runId: 'r1' });
  assert.equal(batch.kind, 'copy-batch');
  assert.equal(batch.records.length, 1);
  assert.equal(makeCopyBatch({ targetId: 'T', records: [] }), null);
});

test('ufs：tag event 与批次', () => {
  assert.deepEqual(makeTagEvent({ rel: 'a/b', tags: ['x', 'x', ' '] }), { op: 'set', rel: 'a/b', tags: ['x'] });
  assert.deepEqual(makeTagEvent({ rel: 'a/b', tags: [] }), { op: 'remove', rel: 'a/b' });
  assert.equal(makeTagEvent({ rel: '', tags: ['x'] }), null);

  const batch = makeTagBatch({ bundleId: 'b1', changes: [{ rel: 'a', tags: ['x'] }, { rel: '', tags: [] }], at: 7 });
  assert.equal(batch.version, 1);
  assert.equal(batch.events.length, 1);
  assert.equal(makeTagBatch({ bundleId: 'b1', changes: [] }), null);
});

test('ufs：bundle / tag batch 校验', () => {
  assert.deepEqual(validateBundleDoc({
    id: 'b1', type: 'dir', source: { kind: 'volume', volumeId: 'v1', rel: 'a' }, hash: HASH_A,
  }), []);
  assert.ok(validateBundleDoc({ id: '', type: 'nope', source: {} }).length >= 3);
  assert.deepEqual(validateTagBatch(makeTagBatch({ bundleId: 'b1', changes: [{ rel: 'a', tags: ['x'] }] })), []);
  assert.ok(validateTagBatch({ bundleId: '', events: [{ op: 'set', rel: '', tags: [] }] }).length >= 2);
});

test('filelist：引用规范化与校验', () => {
  assert.deepEqual(normalizeDocCopyRef({ id: 'r1', kind: 'ufs', value: 'x', hash: `sha256:${HASH_B}` }), {
    id: 'r1', kind: 'ufs', value: 'x', label: '', note: '', addedAt: 0, hash: `sha256:${HASH_B}`,
  });
  assert.equal(normalizeDocCopyRef({ id: 'r1' }), null);

  assert.deepEqual(copyRefsSummary([{ copies: [{ id: 'a' }] }, { copies: [] }, { copies: [{ id: 'b' }, { id: 'c' }] }]), {
    files: 2, refs: 3,
  });

  assert.deepEqual(validateFileListDoc({ path: 'vol/1', files: [{ path: 'a' }] }), []);
  assert.ok(validateFileListDoc({ path: '', files: 'x' }).length >= 2);
});
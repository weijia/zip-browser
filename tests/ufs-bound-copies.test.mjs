// 绑定的副本：远端已经有一份（可能是单独传上去的），把本地这份认到它头上。
// 绑定就是同一份内容，所以记录带正经的 contentHash、走内容寻址 id，只多 declared 标记。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeBoundCopyRecord, isBoundCopy, copyIdFor, COPY_LIVE_STATUS,
} from '../web/copy-store.js';
import { aggregateCopyRecords } from '../web/copies-volume-stats.js';
import { copySummaryText } from '../web/host-disks-page.js';
import { ufsCopyFactBadgeHtml } from '../web/file-copy-ui.js';
import { fileKeyForNode } from '../web/tier-model.js';

const HASH = 'a'.repeat(64);
const base = {
  fileKey: 'vol:A401-6B8F/Photos/a.jpg',
  contentHash: HASH,
  targetId: 'vol:380D-086E',
  targetKind: 'volume',
  remotePath: 'Photos/a.jpg',
  size: 1024,
};

test('绑定副本就是一条正常记录：skipped、内容寻址 id、多两个标记', () => {
  const record = makeBoundCopyRecord({ ...base, source: 'ufs' });
  assert.equal(record.status, 'skipped');
  assert.equal(record.contentHash, HASH);
  assert.equal(record.id, copyIdFor(base.fileKey, HASH, base.targetId));
  assert.equal(record.declared, true);
  assert.equal(record.source, 'ufs');
  assert.equal(isBoundCopy(record), true);
  assert.equal(COPY_LIVE_STATUS.has(record.status), true, '绑定副本也算「这份副本在」');
});

test('同一份内容重复绑定是同一行；换了 hash 或目标才是另一行', () => {
  const a = makeBoundCopyRecord(base);
  const b = makeBoundCopyRecord({ ...base, publishedAt: 1, size: 999 });
  assert.equal(a.id, b.id);
  assert.notEqual(a.id, makeBoundCopyRecord({ ...base, contentHash: 'b'.repeat(64) }).id);
  assert.notEqual(a.id, makeBoundCopyRecord({ ...base, targetId: 'vol:OTHER' }).id);
});

test('没有 hash 的绑定直接拒绝：不伪造内容指纹', () => {
  assert.equal(makeBoundCopyRecord({ ...base, contentHash: '' }), null);
  assert.equal(makeBoundCopyRecord({ ...base, contentHash: undefined }), null);
  assert.equal(makeBoundCopyRecord({ ...base, fileKey: '' }), null);
});

test('按卷汇总把绑定副本计入份数与体积，且不算「已删」', () => {
  const bound = makeBoundCopyRecord(base);
  const deleted = { ...bound, id: 'cp_d', status: 'deleted' };
  const agg = aggregateCopyRecords(new Map([['vol:380D-086E', [bound, deleted]]]));
  assert.equal(agg.totals.copies, 1);
  assert.equal(agg.totals.sizeBytes, 1024);
  assert.equal(agg.totals.deadCopies, 1);
  const row = agg.byTargetVolume.get('380d-086e');
  assert.equal(row.copies, 1);
  assert.equal(row.volumeId, '380D-086E', '卷 ID 保留原始大小写');
  assert.match(copySummaryText({ stored: row }), /本卷存副本 1 份/);
});

test('文件徽标把小标记写上：副本 1 · C: · 绑定 1', () => {
  const meta = { source: { kind: 'volume', volumeId: '380D-086E', rel: 'Photos' }, id: 'u1' };
  const key = fileKeyForNode(meta, 'Photos/a.jpg');
  assert.ok(key, 'fileKeyForNode 要能拼出卷内路径');
  const index = { byFileKey: new Map([[key, [makeBoundCopyRecord({ ...base, fileKey: key })]]]) };
  const html = ufsCopyFactBadgeHtml({ index, meta, node: { type: 'file', rel: 'Photos/a.jpg' }, letters: new Map([['380D-086E', 'C']]) });
  assert.match(html, /副本 1/);
  assert.match(html, /C:/);
  assert.match(html, /绑定 1/);
  assert.match(html, /（绑定）/);
});
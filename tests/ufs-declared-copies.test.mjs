// 声明型副本（status: linked）：UFS 快照 / 手工指认的远端文件，没算内容 hash，
// 但要让它在副本账与统计里看得见，且明确标成「未核对」。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isCopyCounted, makeDeclaredCopyRecord, declaredCopyId, COPY_COUNT_STATUS, COPY_LIVE_STATUS,
} from '../web/copy-store.js';
import { aggregateCopyRecords } from '../web/copies-volume-stats.js';
import { copySummaryText } from '../web/host-disks-page.js';
import { ufsCopyFactBadgeHtml } from '../web/file-copy-ui.js';
import { fileKeyForNode } from '../web/tier-model.js';

const base = {
  fileKey: 'vol:A401-6B8F/Photos/a.jpg',
  targetId: 'vol:380D-086E',
  targetKind: 'volume',
  remotePath: 'Photos/a.jpg',
  size: 1024,
};

test('声明型副本：hash 可空、id 内容无关、状态是 linked', () => {
  const record = makeDeclaredCopyRecord(base);
  assert.equal(record.status, 'linked');
  assert.equal(record.contentHash, '');
  assert.equal(record.declared, true);
  assert.equal(record.source, 'manual');
  assert.match(record.id, /^cp_decl_[0-9a-f]{20}$/);
  assert.equal(record.remoteDir, 'Photos');
  assert.equal(record.remoteName, 'a.jpg');
});

test('声明型副本 id 按三元组稳定：同一绑定重复登记只有一条', () => {
  const a = makeDeclaredCopyRecord(base);
  const b = makeDeclaredCopyRecord({ ...base, publishedAt: 1, size: 999 });
  assert.equal(a.id, b.id);
  assert.notEqual(a.id, declaredCopyId(base.fileKey, base.targetId, 'Photos/b.jpg'));
  assert.notEqual(a.id, declaredCopyId(base.fileKey, 'vol:OTHER', base.remotePath));
});

test('缺 fileKey / targetId / remotePath 的声明直接拒绝', () => {
  assert.equal(makeDeclaredCopyRecord({ ...base, fileKey: '' }), null);
  assert.equal(makeDeclaredCopyRecord({ ...base, targetId: '' }), null);
  assert.equal(makeDeclaredCopyRecord({ ...base, remotePath: '' }), null);
});

test('统计口径认 linked，事实口径（上传去重/删除）不认它', () => {
  const record = makeDeclaredCopyRecord(base);
  assert.equal(isCopyCounted(record), true);
  assert.equal(COPY_COUNT_STATUS.has(record.status), true);
  assert.equal(COPY_LIVE_STATUS.has(record.status), false);
});

test('按卷汇总把 linked 计入份数并单列，deleted 才进 dead', () => {
  const declared = makeDeclaredCopyRecord(base);
  const active = { v: 1, kind: 'copy', id: 'cp_a', fileKey: 'vol:A401-6B8F/Photos/b.jpg', contentHash: 'b'.repeat(64), size: 2048, targetId: 'vol:380D-086E', remotePath: 'Photos/b.jpg', status: 'active', publishedAt: 5 };
  const deleted = { ...active, id: 'cp_d', status: 'deleted' };
  const agg = aggregateCopyRecords(new Map([['vol:380D-086E', [declared, active, deleted]]]));

  assert.equal(agg.totals.copies, 2);
  assert.equal(agg.totals.linkedCopies, 1);
  assert.equal(agg.totals.linkedBytes, 1024);
  assert.equal(agg.totals.deadCopies, 1);
  const row = agg.byTargetVolume.get('380d-086e');
  assert.equal(row.copies, 2);
  assert.equal(row.linked, 1);
  assert.equal(row.linkedBytes, 1024);
  assert.equal(row.volumeId, '380D-086E', '卷 ID 保留原始大小写');
});

test('卷行副本摘要带上「含声明 N」，不把声明混成已核对', () => {
  const declared = makeDeclaredCopyRecord(base);
  const agg = aggregateCopyRecords(new Map([['vol:380D-086E', [declared]]]));
  const text = copySummaryText({ stored: agg.byTargetVolume.get('380d-086e') });
  assert.match(text, /本卷存副本 1 份/);
  assert.match(text, /含声明 1/);
});

test('文件徽标把声明算进副本数并标出未核对', () => {
  const meta = { source: { kind: 'volume', volumeId: '380D-086E', rel: 'Photos' }, id: 'u1' };
  const key = fileKeyForNode(meta, 'Photos/a.jpg');
  assert.ok(key, 'fileKeyForNode 要能拼出卷内路径');
  const index = { byFileKey: new Map([[key, [makeDeclaredCopyRecord({ ...base, fileKey: key })]]]) };
  const html = ufsCopyFactBadgeHtml({ index, meta, node: { type: 'file', rel: 'Photos/a.jpg' }, letters: new Map([['380D-086E', 'C']]) });
  assert.match(html, /副本 1/);
  assert.match(html, /C:/);
  assert.match(html, /声明 1/);
  assert.match(html, /未核对/);
});
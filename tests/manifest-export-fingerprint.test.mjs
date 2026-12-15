// 回归：清单导出的「有没有变」判定。
//
// 背景：syncNow 会读远端几千个文件的 file-tags 再写分片，是重活。每次重载都因为
// 「连接建立」触发一次自动导出，就会和首屏读抢同一套 IndexedDB，把首屏的读拖成
// 几十秒一跳（实测 20–70 秒停摆）。所以自动导出前必须能便宜地判断「本地没变」。
import assert from 'node:assert/strict';
import test from 'node:test';

import { exportFingerprint, shouldSkipAutoExport } from '../web/manifest-sync.js';

test('exportFingerprint：键序不影响指纹', () => {
  const a = exportFingerprint({ snapshot: { b: 1, a: [1, 2] }, fileSelection: { x: true }, copyRefs: null });
  const b = exportFingerprint({ snapshot: { a: [1, 2], b: 1 }, fileSelection: { x: true }, copyRefs: null });
  assert.equal(a, b);
});

test('exportFingerprint：三样输入任一变化都会换指纹', () => {
  const base = { snapshot: { tag: 'a' }, fileSelection: {}, copyRefs: null };
  const fingerprint = exportFingerprint(base);
  assert.equal(exportFingerprint({ ...base, snapshot: { tag: 'b' } }) === fingerprint, false);
  assert.equal(exportFingerprint({ ...base, fileSelection: { 'a.pdf': true } }) === fingerprint, false);
  assert.equal(exportFingerprint({ ...base, copyRefs: { files: 1, refs: 2 } }) === fingerprint, false);
});

test('exportFingerprint：同一份输入稳定复现', () => {
  const input = {
    snapshot: { tags: { 'a.pdf': ['x'] }, notes: [{ rel: 'a.pdf', text: 'n' }] },
    fileSelection: { 'a.pdf': true, 'b.pdf': false },
    copyRefs: { files: 5000, refs: 10000 },
  };
  assert.equal(exportFingerprint(input), exportFingerprint(JSON.parse(JSON.stringify(input))));
});

test('shouldSkipAutoExport：只有连接触发才受十分钟窗口限制', () => {
  const now = 1_700_000_000_000;
  // 一分钟前刚导过：连接触发要跳过，本地改动照常导。
  assert.equal(shouldSkipAutoExport({ reason: 'connect', lastExportAt: now - 60_000, now }), true);
  assert.equal(shouldSkipAutoExport({ reason: 'mutate', lastExportAt: now - 60_000, now }), false);
  // 十一分钟前导过：连接触发也该导。
  assert.equal(shouldSkipAutoExport({ reason: 'connect', lastExportAt: now - 660_000, now }), false);
  // 从没导过、时钟倒退：都导。
  assert.equal(shouldSkipAutoExport({ reason: 'connect', lastExportAt: 0, now }), false);
  assert.equal(shouldSkipAutoExport({ reason: 'connect', lastExportAt: now + 5_000, now }), false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDerived } from '../web/copy-view.js';
import { createFoldedKeys } from '../web/folded-keys.js';
import { makeCopyRecord } from '../web/copy-store.js';

const entry = { dir: 'd1', name: '登记盘', url: 'https://pan.example.test/base' };
const letters = new Map();

function recordFor(rel, index, targetId = 'd1') {
  const rec = makeCopyRecord({
    fileKey: `local:pc:C:${rel}`,
    contentHash: `hash${index}`,
    targetId,
    remotePath: `2026/b${index % 7}/f${index}.txt`,
    status: 'active',
  });
  assert.ok(rec, `记录应有效：${rel}`);
  return rec;
}

test('createFoldedKeys：保留首次出现的大小写，按小写查回', () => {
  const folded = createFoldedKeys();
  assert.equal(folded.ensure('/A/B.txt'), '/A/B.txt');
  assert.equal(folded.ensure('/a/b.TXT'), '/A/B.txt');
  assert.equal(folded.get('/A/b.txt'), '/A/B.txt');
  assert.equal(folded.get('/nope'), undefined);
});

test('buildDerived：大小写不同的同一路径合并到一条，取首次出现的写法', () => {
  const records = [recordFor('/Files/A.txt', 1), recordFor('/files/a.txt', 2)];
  const out = buildDerived(records, letters, [entry]);
  const keys = Object.keys(out);
  assert.equal(keys.length, 1, `大小写只应留一条，实际 ${JSON.stringify(keys)}`);
  assert.equal(out[keys[0]].length, 2);
  assert.match(keys[0], /Files\/A\.txt$/);
});

test('buildDerived：五千条不同路径必须在 1 秒内建完（原来是 O(n²) 查找）', () => {
  const records = [];
  for (let i = 0; i < 5000; i += 1) records.push(recordFor(`/Files/dir${i % 97}/f${i}.txt`, i));
  const startedAt = performance.now();
  const out = buildDerived(records, letters, [entry]);
  const cost = performance.now() - startedAt;
  assert.equal(Object.keys(out).length, 5000);
  assert.ok(cost < 1000, `五千条建派生耗时 ${Math.round(cost)}ms，应小于 1000ms`);
});

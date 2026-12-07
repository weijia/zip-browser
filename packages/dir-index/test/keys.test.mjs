import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { cacheKey, relPathOf } from '../src/keys.js';

test('relPathOf 统一成 / 分隔，可选择性折叠大小写', () => {
  const root = path.parse(process.cwd()).root;
  const abs = path.join(root, 'Data', 'Report.TXT');
  assert.equal(relPathOf(abs, root), 'Data/Report.TXT');
  assert.equal(relPathOf(abs, root, { caseFold: true }), 'data/report.txt');
});

test('cacheKey 在 caseFold 下把同一路径的不同大小写折叠成同一个键', () => {
  const root = path.parse(process.cwd()).root;
  const a = cacheKey('c:', relPathOf(path.join(root, 'Data', 'Report.TXT'), root), { caseFold: true });
  const b = cacheKey('C:', relPathOf(path.join(root, 'data', 'report.txt'), root), { caseFold: true });
  assert.equal(a, b);
});

test('cacheKey 不折叠时区分大小写', () => {
  assert.notEqual(cacheKey('c:', 'Data/a.txt'), cacheKey('c:', 'data/a.txt'));
});
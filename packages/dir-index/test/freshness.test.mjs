import test from 'node:test';
import assert from 'node:assert/strict';
import { judgeDirEntries, judgeFile, normalizeMtime } from '../src/freshness.js';

test('normalizeMtime 把 0、负数、NaN、Infinity、非数字归为 null', () => {
  for (const value of [0, -1, NaN, Infinity, undefined, null, '12']) {
    assert.equal(normalizeMtime(value), null, `should reject ${String(value)}`);
  }
  assert.equal(normalizeMtime(1700000000123), 1700000000123);
});

test('文件 size 或 mtime 不同即 stale；mtime 未知即 unknown', () => {
  const cached = { size: 10, mtimeMs: 1000 };
  assert.equal(judgeFile(cached, { size: 10, mtimeMs: 1000 }), 'fresh');
  assert.equal(judgeFile(cached, { size: 11, mtimeMs: 1000 }), 'stale');
  assert.equal(judgeFile(cached, { size: 10, mtimeMs: 999 }), 'stale');
  assert.equal(judgeFile(cached, { size: 10, mtimeMs: null }), 'unknown');
  assert.equal(judgeFile({ size: 10, mtimeMs: 0 }, { size: 10, mtimeMs: 1000 }), 'unknown');
  assert.equal(judgeFile(null, { size: 10, mtimeMs: 1000 }), 'stale');
});

test('目录只比 mtime，缺 mtime 即 unknown', () => {
  assert.equal(judgeDirEntries({ mtimeMs: 5 }, { mtimeMs: 5 }), 'fresh');
  assert.equal(judgeDirEntries({ mtimeMs: 5 }, { mtimeMs: 6 }), 'stale');
  assert.equal(judgeDirEntries({ mtimeMs: 5 }, { mtimeMs: null }), 'unknown');
  assert.equal(judgeDirEntries(null, { mtimeMs: 5 }), 'stale');
  assert.equal(judgeDirEntries({ mtimeMs: 0 }, { mtimeMs: 5 }), 'unknown');
});
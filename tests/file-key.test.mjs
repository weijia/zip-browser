import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRel } from '../web/file-key.js';
import * as copyStore from '../web/copy-store.js';

test('normalizeRel 归一化分隔符与重复段', () => {
  assert.equal(normalizeRel('/Photos//2026/a.jpg/'), 'Photos/2026/a.jpg');
  assert.equal(normalizeRel('Photos\\a.jpg'), 'Photos/a.jpg');
  assert.equal(normalizeRel('./Photos/a.jpg'), 'Photos/a.jpg');
});

test('normalizeRel 遇到上跳返回空串，不做相对路径拼接', () => {
  assert.equal(normalizeRel('Photos/../a.jpg'), '');
  assert.equal(normalizeRel('..'), '');
});

test('normalizeRel 统一成 NFC', () => {
  const decomposed = 'e\u0301.jpg';
  assert.equal(normalizeRel(decomposed), '\u00e9.jpg');
});

test('copy-store 只是转发同一个函数，不是各存一份实现', () => {
  assert.equal(copyStore.normalizeRel, normalizeRel);
});

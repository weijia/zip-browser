import test from 'node:test';
import assert from 'node:assert/strict';
import { CODES, IndexError, toIndexError } from '../src/errors.js';

test('CODES 固定为五类错误加 closed', () => {
  assert.deepEqual(CODES, ['missing', 'permission', 'io', 'aborted', 'unsupported', 'closed']);
});

test('toIndexError 把系统错误映射成固定类别', () => {
  assert.equal(toIndexError(Object.assign(new Error('x'), { code: 'ENOENT' }), 'a').code, 'missing');
  assert.equal(toIndexError(Object.assign(new Error('x'), { code: 'EACCES' }), 'a').code, 'permission');
  assert.equal(toIndexError(Object.assign(new Error('x'), { code: 'EPERM' }), 'a').code, 'permission');
  assert.equal(toIndexError(Object.assign(new Error('x'), { name: 'NotAllowedError' }), 'a').code, 'permission');
  assert.equal(toIndexError(Object.assign(new Error('x'), { code: 'EBUSY' }), 'a').code, 'io');
  assert.equal(toIndexError(Object.assign(new Error('x'), { code: 'ETIMEDOUT' }), 'a').code, 'io');
  assert.equal(toIndexError(Object.assign(new Error('x'), { name: 'AbortError' }), 'a').code, 'aborted');
  assert.equal(toIndexError(Object.assign(new Error('x'), { code: 'EWEIRD' }), 'a').code, 'io');
});

test('IndexError 原样返回，不重复包装', () => {
  const err = new IndexError('closed', 'a');
  assert.equal(toIndexError(err, 'a'), err);
  assert.equal(err.path, 'a');
  assert.equal(err.name, 'IndexError');
});
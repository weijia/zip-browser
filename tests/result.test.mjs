import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CODES,
  combine,
  fail,
  failCode,
  failFromError,
  fromError,
  hasIssue,
  issue,
  ok,
  primaryCode,
} from '../shared/result.js';

test('ok：value 原样带回，issues 默认空数组', () => {
  const result = ok({ id: 'x' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { id: 'x' });
  assert.deepEqual(result.issues, []);
});

test('issue：未知 code 归为 io，path/detail 为空时不写字段', () => {
  assert.equal(issue('nope').code, CODES.IO);
  assert.deepEqual(issue('io'), { code: 'io' });
  assert.deepEqual(issue('duplicate', { path: 'a' }), { code: 'duplicate', path: 'a' });
});

test('fail：字符串也能包成 issue，空列表兜底 io', () => {
  const result = fail(['duplicate']);
  assert.equal(result.ok, false);
  assert.equal(result.issues[0].code, 'duplicate');

  const empty = fail([]);
  assert.equal(empty.ok, false);
  assert.equal(empty.issues.length, 1);
  assert.equal(empty.issues[0].code, 'io');
});

test('failCode 与 primaryCode / hasIssue', () => {
  const result = failCode('hash-missing', { path: 'vol:1/a' });
  assert.equal(result.ok, false);
  assert.equal(primaryCode(result), 'hash-missing');
  assert.equal(hasIssue(result, 'hash-missing'), true);
  assert.equal(hasIssue(result, 'duplicate'), false);
});

test('fromError：映射存储错误码，未知错误归 io', () => {
  assert.equal(fromError({ code: 'ENOENT', message: 'gone' }).code, 'not-found');
  assert.equal(fromError({ code: 'ECONFLICT' }).code, 'conflict');
  assert.equal(fromError({ code: 'ENOTSUP' }).code, 'unsupported');
  assert.equal(fromError({ code: 'EACCES' }).code, 'io');
  assert.equal(fromError(new Error('boom')).code, 'io');

  const issueValue = fromError({ code: 'ENOENT', path: '/a', message: 'gone' });
  assert.equal(issueValue.path, '/a');
  assert.equal(issueValue.detail, 'gone');
});

test('failFromError：失败结果带一条翻译后的 issue', () => {
  const result = failFromError({ code: 'ENOENT', path: '/x' });
  assert.equal(result.ok, false);
  assert.equal(result.issues[0].code, 'not-found');
  assert.equal(result.issues[0].path, '/x');
});

test('combine：全成功才算成功，失败项汇总', () => {
  const allOk = combine([ok(1), ok(2, [issue('io', { detail: 'tail' })])]);
  assert.equal(allOk.ok, true);
  assert.deepEqual(allOk.value, [1, 2]);
  assert.equal(allOk.issues.length, 1);

  const mixed = combine([ok(1), failCode('io')]);
  assert.equal(mixed.ok, false);
  assert.equal(mixed.issues[0].code, 'io');
});
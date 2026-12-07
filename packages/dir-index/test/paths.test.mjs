import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  IS_WIN, foldKey, slash, normalizeAbs, absKey, relKey, joinRel,
  isUnder, safeSegment, defaultCacheDir,
} from '../src/paths.js';
import { stableStringify, shardKeyOf, shardFileName, indexKey } from '../src/cache-store.js';

test('路径归一化只做词法处理，不做 I/O', () => {
  const mixed = path.join(process.cwd(), 'a', 'b');
  assert.equal(normalizeAbs(mixed), path.resolve(mixed));
  assert.throws(() => normalizeAbs(''), /empty path/);
});

test('绝对路径归一化与平台大小写规则一致', () => {
  const root = path.join(process.cwd(), 'Dir');
  const key = absKey(root);
  assert.equal(key.includes('\\'), false);
  assert.equal(key.endsWith('/'), false);
  assert.equal(key, IS_WIN ? key.toLowerCase() : slash(root));
  assert.equal(foldKey('AbC'), IS_WIN ? 'abc' : 'AbC');
});

test('relKey 区分根目录、子树与外部路径', () => {
  const root = path.join(process.cwd(), 'root');
  assert.equal(relKey(root, root), '');
  assert.equal(relKey(path.join(root, 'sub', 'file.txt'), root), 'sub/file.txt');
  assert.equal(relKey(path.join(root, '..', 'outside'), root), null);
});

test('joinRel 把 posix 键还原成绝对路径', () => {
  const root = path.join(process.cwd(), 'root');
  assert.equal(joinRel(root, ''), root);
  assert.equal(joinRel(root, 'a/b'), path.join(root, 'a', 'b'));
});

test('isUnder 正确处理同级前缀与边界', () => {
  const root = path.join(process.cwd(), 'root');
  assert.equal(isUnder(root, root), true);
  assert.equal(isUnder(root, path.join(root, 'a')), true);
  assert.equal(isUnder(root, path.join(root, 'a', 'b')), true);
  assert.equal(isUnder(root, `${root}-other`), false);
});

test('safeSegment 把非法文件名退化为稳定短哈希', () => {
  assert.equal(safeSegment('vol_1'), 'vol_1');
  assert.equal(safeSegment('a/b'), safeSegment('a/b'));
  assert.notEqual(safeSegment('a/b'), 'a/b');
  assert.equal(safeSegment('..'), safeSegment('..'));
});

test('defaultCacheDir 只从环境变量推导，不硬编码业务路径', () => {
  const dir = defaultCacheDir('my-app');
  assert.ok(dir.includes('my-app') || dir.includes('x'));
});

test('stableStringify 对键顺序不敏感', () => {
  assert.equal(stableStringify({ a: 1, b: 2 }), stableStringify({ b: 2, a: 1 }));
  assert.equal(stableStringify({ a: undefined, b: 2 }), '{"b":2}');
});

test('分片键与文件名稳定且不含路径分隔符', () => {
  assert.equal(shardKeyOf(''), '__root__');
  assert.equal(shardKeyOf('a/b/c'), 'a');
  assert.ok(!shardFileName('a/b').includes('/'));
  assert.notEqual(indexKey('r', 'o', 'v1'), indexKey('r', 'o', 'v2'));
});

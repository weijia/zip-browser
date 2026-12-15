import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRel, fileKeyFromSource } from '../web/file-key.js';
import * as copyStore from '../web/copy-store.js';
import { fileKeyForNode } from '../web/tier-model.js';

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

test('卷源的键 = vol:<卷号>/<源内路径>/<文件路径>', () => {
  assert.equal(
    fileKeyFromSource({ kind: 'volume', volumeId: 'A47A-8033', rel: 'Users/vivia' }, 'a.jpg'),
    'vol:A47A-8033/Users/vivia/a.jpg',
  );
  assert.equal(
    fileKeyFromSource({ kind: 'volume', volumeId: 'A47A-8033', rel: '' }, 'a.jpg'),
    'vol:A47A-8033/a.jpg',
  );
});

test('卷源缺卷号给空串，不拼半截键', () => {
  assert.equal(fileKeyFromSource({ kind: 'volume', rel: 'Users/vivia' }, 'a.jpg'), '');
});

test('本机源保留盘符反斜杠形态，与已存进分片的键一致', () => {
  assert.equal(
    fileKeyFromSource({ kind: 'local', path: 'D:\\Photos\\' }, 'a.jpg'),
    'local:pc:D:\\Photos/a.jpg',
  );
  assert.equal(
    fileKeyFromSource({ kind: 'local', path: 'D:\\Photos' }, 'a.jpg', 'workstation'),
    'local:workstation:D:\\Photos/a.jpg',
  );
});

test('zip 源不产生文件键', () => {
  assert.equal(fileKeyFromSource({ kind: 'zip', path: 'C:\\x.zip' }, 'a.jpg'), '');
});

test('只归一 nodeRel，不归一 source 里的 rel —— 与旧 fileKeyForNode 的差异写死在这里', () => {
  // 旧 fileKeyForNode 不调 normalizeRel：`a\b` 原样留在键里；合并后转成 `a/b`
  assert.equal(fileKeyFromSource({ kind: 'volume', volumeId: 'v1', rel: 'x' }, 'a\\b'), 'vol:v1/x/a/b');
  // 旧 fileKeyForNode 允许 `..` 穿过；合并后整串作废，只剩 bundle 前缀
  assert.equal(fileKeyFromSource({ kind: 'volume', volumeId: 'v1', rel: 'x' }, 'a/../b'), 'vol:v1/x');
});

test('tier-model.fileKeyForNode 委托后与构造器一致', () => {
  const meta = { source: { kind: 'volume', volumeId: 'v1', rel: 'Photos/' } };
  // 旧实现把 `a\b.jpg` 原样塞进键里；委托后要跟构造器一样归一成 `a/b.jpg`
  assert.equal(fileKeyForNode(meta, 'a\\b.jpg'), fileKeyFromSource(meta.source, 'a\\b.jpg'));
  assert.equal(fileKeyForNode(meta, 'a\\b.jpg'), 'vol:v1/Photos/a/b.jpg');
  assert.equal(fileKeyForNode({ source: { kind: 'zip' } }, 'a.jpg'), '');
});

test('copy-store.volumeFileKey 与构造器对同一批入参给同一结果', () => {
  const cases = [
    [{ kind: 'volume', volumeId: 'A47A-8033', rel: 'Users/vivia' }, 'a.jpg', 'pc'],
    [{ kind: 'volume', volumeId: '78DD-162C', rel: '' }, '深/中文.jpg', 'pc'],
    [{ kind: 'local', path: 'D:\\Photos\\' }, 'a.jpg', 'pc'],
    [{ kind: 'zip', path: 'C:\\x.zip' }, 'a.jpg', 'pc'],
  ];
  for (const [source, rel, hostId] of cases) {
    assert.equal(
      copyStore.volumeFileKey(source, rel, hostId),
      fileKeyFromSource(source, rel, hostId),
      JSON.stringify(source),
    );
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';

const { remoteTargetForRef } = await import('../web/copy-ref-convert.js');

test('卷内路径引用 → 卷目标 + 规范化远端路径', () => {
  assert.deepEqual(remoteTargetForRef({ kind: 'path', value: 'vol:380D-086E/Photos/a.jpg' }), {
    targetId: 'vol:380D-086E', targetKind: 'volume', remotePath: 'Photos/a.jpg',
  });
  // 反斜杠、重复斜杠、首尾斜杠都会被规范化；带 `..` 的相对路径直接判为不可用。
  assert.equal(remoteTargetForRef({ kind: 'path', value: 'vol:380D-086E\\Photos//a.jpg/' }).remotePath, 'Photos/a.jpg');
  assert.equal(remoteTargetForRef({ kind: 'path', value: 'vol:380D-086E/a/../c.jpg' }), null);
  assert.equal(remoteTargetForRef({ kind: 'path', value: 'C:\\Photos\\a.jpg' }), null);
  assert.equal(remoteTargetForRef({ kind: 'path', value: 'vol:380D-086E' }), null);
});

test('URL 引用 → 站点目标，链接当入口，提取码单独留一份', () => {
  const plain = remoteTargetForRef({ kind: 'url', value: 'https://img.example.com/u/a%20b.jpg' });
  assert.equal(plain.targetId, 'net:img.example.com');
  assert.equal(plain.targetKind, 'url');
  assert.equal(plain.remotePath, 'u/a b.jpg');
  assert.equal(plain.locator, 'share');
  assert.deepEqual(plain.share, { url: 'https://img.example.com/u/a%20b.jpg' });

  const withCode = remoteTargetForRef({
    kind: 'url', value: 'https://pan.example.com/s/abc', note: '提取码：x9k2',
  });
  assert.deepEqual(withCode.share, { url: 'https://pan.example.com/s/abc', code: 'x9k2' });

  const bare = remoteTargetForRef({ kind: 'url', value: 'https://pan.example.com/' });
  assert.equal(bare.remotePath, 'link');
});

test('其他引用不硬猜：ufs / 不安全协议 / 坏 URL 都返回 null', () => {
  assert.equal(remoteTargetForRef({ kind: 'ufs', value: '/ufs/2026/a.jsonl/x.jpg' }), null);
  assert.equal(remoteTargetForRef({ kind: 'url', value: 'javascript:alert(1)' }), null);
  assert.equal(remoteTargetForRef({ kind: 'url', value: 'ftp://x/y' }), null);
  assert.equal(remoteTargetForRef({ kind: 'url', value: 'not a url' }), null);
  assert.equal(remoteTargetForRef({ kind: 'other', value: 'something' }), null);
  assert.equal(remoteTargetForRef(null), null);
});
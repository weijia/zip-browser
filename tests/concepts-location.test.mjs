import test from 'node:test';
import assert from 'node:assert/strict';
import { PATH_KINDS, parseFileKey, isFileKey } from '../web/concepts/location.js';

test('四种路径写法各有名字，不互相顶替', () => {
  assert.deepEqual(Object.values(PATH_KINDS).sort(), ['abs', 'bundle-rel', 'remote', 'volume-rel']);
});

test('parseFileKey 拆出卷源', () => {
  assert.deepEqual(parseFileKey('vol:A47A-8033/Users/vivia/a.jpg'), {
    scheme: 'vol', volumeId: 'A47A-8033', rel: 'Users/vivia/a.jpg',
  });
});

test('parseFileKey 拆出本机源，hostId 后的冒号不可吞掉盘符', () => {
  assert.deepEqual(parseFileKey('local:pc:D:\\Photos/a.jpg'), {
    scheme: 'local', hostId: 'pc', rel: 'D:\\Photos/a.jpg',
  });
});

test('parseFileKey 对不认识的写法返回 null，不猜', () => {
  for (const bad of ['', 'C:\\x', 'vol:/a', 'net:WebDav-2', 'vol:']) {
    assert.equal(parseFileKey(bad), null, `${bad} 不该被解析成文件键`);
  }
});

test('isFileKey 与 parseFileKey 口径一致', () => {
  assert.equal(isFileKey('vol:v/a'), true);
  assert.equal(isFileKey('local:pc:D:\\x'), true);
  assert.equal(isFileKey('ufs/2026/x.jsonl'), false);
});

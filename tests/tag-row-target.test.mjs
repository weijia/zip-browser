import test from 'node:test';
import assert from 'node:assert/strict';

const { tagRowTarget, parseVolumeKey, parentRel, parentDir, rowLocalPath } = await import('../web/tag-row-target.js');

test('卷树行：vol: 键还原成卷 ID + 相对路径', () => {
  assert.deepEqual(parseVolumeKey('vol:380D-086E/Photos/2024'), { volumeId: '380D-086E', rel: 'Photos/2024' });
  assert.deepEqual(parseVolumeKey('vol:380D-086E'), { volumeId: '380D-086E', rel: '' });
  assert.deepEqual(parseVolumeKey('vol:380D-086E\\Photos//a.jpg'), { volumeId: '380D-086E', rel: 'Photos/a.jpg' });
  assert.equal(parseVolumeKey('C:\\Photos'), null);
});

test('行定位：卷键优先，本机路径退回 localPath，zip 伪路径拒绝', () => {
  assert.deepEqual(tagRowTarget({ vkey: 'vol:v1/Photos/a.jpg', path: 'Photos/a.jpg' }), { volumeId: 'v1', rel: 'Photos/a.jpg' });
  assert.deepEqual(tagRowTarget({ path: 'C:\\Photos\\a.jpg' }), { localPath: 'C:\\Photos\\a.jpg' });
  assert.equal(tagRowTarget({ path: 'zip:C:\\a.zip#x.png' }), null);
  assert.equal(tagRowTarget({}), null);
  assert.equal(tagRowTarget(null), null);
});

test('父目录：卷内相对路径与 Windows 路径都只去最后一段', () => {
  assert.equal(parentRel('Photos/2024/a.jpg'), 'Photos/2024');
  assert.equal(parentRel('a.jpg'), '');
  assert.equal(parentDir('C:\\Photos\\a.jpg'), 'C:\\Photos');
  assert.equal(parentDir('C:\\Photos\\2024'), 'C:\\Photos');
  assert.equal(parentDir('C:\\a.txt'), 'C:\\');
  assert.equal(parentDir('C:\\'), 'C:\\');
  assert.equal(parentDir(''), '');
});

test('行本机路径：卷行按盘符映射拼，本机行原样返回，认不出给空串', () => {
  const letters = { '380D-086E': 'r', v1: 'C' };
  assert.equal(rowLocalPath({ vkey: 'vol:380D-086E/Photos/2024', path: 'Photos/2024' }, letters), 'R:\\Photos\\2024');
  assert.equal(rowLocalPath({ vkey: 'vol:v1' }, letters), 'C:\\');
  assert.equal(rowLocalPath({ vkey: 'vol:missing/a.jpg' }, letters), '', '没有盘符映射就不显示副本数');
  assert.equal(rowLocalPath({ path: 'C:\\Photos\\a.jpg' }, letters), 'C:\\Photos\\a.jpg');
  assert.equal(rowLocalPath({ path: '/C/Photos/a.jpg' }, letters), '/C/Photos/a.jpg');
  assert.equal(rowLocalPath({ path: 'zip:C:\\a.zip#x.png' }, letters), '');
  assert.equal(rowLocalPath({ path: 'relative/a.jpg' }, letters), '');
  assert.equal(rowLocalPath({}, letters), '');
});
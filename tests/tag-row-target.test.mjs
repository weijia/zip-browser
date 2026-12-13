import test from 'node:test';
import assert from 'node:assert/strict';

const { tagRowTarget, parseVolumeKey, parentRel, parentDir } = await import('../web/tag-row-target.js');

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
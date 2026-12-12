// 「目录清单能不能不算 hash」这条开关的单测：默认算，关掉就一律不算，且不影响上传本身。
// 为什么要单独测：hash 是扫描里最贵的一步（全盘读内容），关掉是用户主动选的性能取舍，
// 但开关一旦被 sanitize 吃掉（比如旧数据里没这个字段），用户会以为关了其实还在算。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyDirSelection, sanitizeDirSelection, wantsHashFor,
} from '../web/manifest-selection.js';

test('目录清单选项：includeHash 缺省为 true，显式 false 能存下来', () => {
  assert.equal(emptyDirSelection().options.includeHash, true, '新选择集默认生成 hash');

  const kept = sanitizeDirSelection({ v: 1, dirs: [], options: { includeHash: false } });
  assert.equal(kept.options.includeHash, false, '用户关掉的开关不能被 sanitize 改回 true');

  const legacy = sanitizeDirSelection({ v: 1, dirs: [], options: { includeSize: false } });
  assert.equal(legacy.options.includeHash, true, '老数据里没有这个字段就按默认算 hash');

  const junk = sanitizeDirSelection({ v: 1, dirs: [], options: { includeHash: 'nope' } });
  assert.equal(junk.options.includeHash, true, '只认严格 false，别的值不关');
});

test('wantsHashFor：有文件列表才算，zip 内文件本来就没有 hash', () => {
  const dirs = emptyDirSelection();

  assert.equal(wantsHashFor(dirs, { dirs: [], files: [] }), false, '只登记目录树不用读内容');
  assert.equal(wantsHashFor(dirs, { dirs: ['C:\\Work'], files: [] }), true, '文件列表目录要 hash');
  assert.equal(wantsHashFor(dirs, { dirs: [], files: ['C:\\Work\\a.txt'] }), true, '手工加进来的本机文件要 hash');
  assert.equal(wantsHashFor(dirs, { dirs: [], files: [{ path: 'zip:C:\\a.zip#inner.txt', archive: true }] }), false, 'zip 内文件靠 CRC-32');
  assert.equal(wantsHashFor(dirs, { dirs: [], files: [{ path: 'C:\\a.zip#inner.txt', archive: true }] }), false);
  assert.equal(wantsHashFor(dirs, { dirs: [], files: [{ path: 'zip:C:\\a.zip#x' }] }), false, 'zip: 前缀同样不算');
  assert.equal(wantsHashFor(dirs, { dirs: [], files: [{}] }), false, '没路径的条目不算');
});

test('wantsHashFor：总开关关掉后，连文件列表也不生成 hash', () => {
  const off = { ...emptyDirSelection(), options: { ...emptyDirSelection().options, includeHash: false } };
  assert.equal(wantsHashFor(off, { dirs: ['C:\\Work'], files: ['C:\\Work\\a.txt'] }), false, '关掉就一律不算');

  const missing = { options: {} };
  assert.equal(wantsHashFor(missing, { dirs: ['C:\\Work'], files: [] }), true, '没有这个字段按默认算');
  assert.equal(wantsHashFor(null, null), false, '没有选择集就不算');
});
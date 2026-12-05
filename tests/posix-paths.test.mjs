// POSIX 路径层单测：Android/Termux 下服务端要按 POSIX 规则拼路径与拼 URL，
// 而 Windows 行为必须和改动前完全一致（这里用 createPathTools({posix:false}) 反向校验）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPathTools, posixRoots, withinRoots, PathError } from '../server/platform.js';

const posix = createPathTools({ posix: true });
const win = createPathTools({ posix: false });

test('posix 归一化：去掉结尾斜杠、解析 ./ 与 ../', () => {
  assert.equal(posix.normalize('/storage/emulated/0/DCIM/'), '/storage/emulated/0/DCIM');
  assert.equal(posix.normalize('/storage/emulated/0/./DCIM/../Movies'), '/storage/emulated/0/Movies');
  assert.equal(posix.normalize('/'), '/');
});

test('posix 归一化：相对路径与 NUL 一律拒绝', () => {
  assert.throws(() => posix.normalize('storage/emulated/0'), PathError);
  assert.throws(() => posix.normalize(''), PathError);
  assert.throws(() => posix.normalize('/storage/emu\0lated'), PathError);
});

test('posix 路径 → /fs URL 与反向解析可往返', () => {
  assert.equal(posix.toUrl('/storage/emulated/0/DCIM'), '/fs/storage/emulated/0/DCIM');
  assert.equal(posix.toUrl('/storage/emulated/0/照片 2026'), '/fs/storage/emulated/0/%E7%85%A7%E7%89%87%202026');
  assert.equal(posix.toUrl('/'), '/fs/');
  assert.equal(posix.fromUrl('storage/emulated/0/DCIM'), '/storage/emulated/0/DCIM');
  assert.equal(posix.fromUrl('storage/emulated/0/%E7%85%A7%E7%89%87%202026'), '/storage/emulated/0/照片 2026');
  const abs = '/storage/emulated/0/Download/a b/c.zip';
  assert.equal(posix.fromUrl(posix.toUrl(abs).replace('/fs/', '')), abs);
});

test('posix URL 段：拒绝 . / .. / 反斜杠 / 非法转义', () => {
  assert.throws(() => posix.fromUrl('storage/../etc/passwd'), PathError);
  assert.throws(() => posix.fromUrl('storage/%2e%2e/etc'), PathError);
  assert.throws(() => posix.fromUrl('storage/a%5Cb'), PathError);
  assert.throws(() => posix.fromUrl('storage/%E0%A4%A'), PathError);
});

test('posix key：折叠重复斜杠、保留大小写（ext4 区分大小写）', () => {
  assert.equal(posix.key('/storage//emulated/0/DCIM///'), '/storage/emulated/0/DCIM');
  assert.equal(posix.key('/storage/emulated/0/DCIM'), '/storage/emulated/0/DCIM');
  assert.notEqual(posix.key('/storage/emulated/0/DCIM'), posix.key('/storage/emulated/0/dcim'));
  assert.equal(posix.key('/'), '/');
});

test('Windows 分支与改动前一致：盘符归一化 / URL 互转 / 大小写不敏感', () => {
  // path.win32.resolve 本身不改变盘符大小写，改动前的实现也是这个结果。
  assert.equal(win.normalize('c:/tmp/a'), 'c:\\tmp\\a');
  assert.equal(win.normalize('D:\\'), 'D:\\');
  assert.throws(() => win.normalize('/tmp/a'), PathError);
  assert.equal(win.toUrl('C:\\a b\\c'), '/fs/C/a%20b/c');
  assert.equal(win.fromUrl('C/a b'), 'C:\\a b');
  assert.equal(win.key('C:\\A\\B'), 'c:\\a\\b');
});

test('ZIP_BROWSER_ROOTS 解析与根内判定', () => {
  const roots = posixRoots({ ZIP_BROWSER_ROOTS: '/storage/emulated/0:/sdcard/:/tmp' }, '/home/u');
  assert.deepEqual(roots, ['/storage/emulated/0', '/sdcard', '/tmp']);
  assert.equal(withinRoots('/storage/emulated/0/DCIM', roots), true);
  assert.equal(withinRoots('/storage/emulated/0x/hack', roots), false);
  assert.equal(withinRoots('/data/data/com.termux/files/home', roots), false);
});

test('未设置 ZIP_BROWSER_ROOTS 时默认包含内部存储与家目录', () => {
  const roots = posixRoots({}, '/data/data/com.termux/files/home');
  assert.ok(roots.includes('/storage/emulated/0'));
  assert.ok(roots.includes('/data/data/com.termux/files/home'));
  assert.ok(roots.every((root) => root.startsWith('/')));
});
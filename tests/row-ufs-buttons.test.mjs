import test from 'node:test';
import assert from 'node:assert/strict';
import { rowUfsButtonsHtml } from '../web/row-ufs-buttons.js';

const file = {
  path: 'C:\\Work\\a.jpg',
  name: 'a.jpg',
  dir: false,
  size: 123,
  mtime: 456,
};

const dir = { path: 'C:\\Work\\Photos', name: 'Photos', dir: true };

test('文件行：「+ufs」和「+ufs（不算 hash）」两个入口都带完整 dataset', () => {
  const html = rowUfsButtonsHtml(file);
  assert.match(html, /data-action="ufs-add"/);
  assert.match(html, /data-action="ufs-add-nohash"/);
  assert.match(html, />\+ufs</);
  assert.match(html, />\+ufs\(免hash\)</);
  assert.ok(html.includes('data-path="C:\\Work\\a.jpg"'));
  assert.ok(html.includes('data-name="a.jpg"'));
  assert.ok(html.includes('data-dir=""'));
  assert.ok(html.includes('data-size="123"'));
  assert.ok(html.includes('data-mtime="456"'));
  // 两个按钮都要能被行内标签区的事件委托放行，所以都带 action。
  assert.equal((html.match(/data-action="/g) || []).length, 2);
});

test('目录行：只有「+ufs」，目录本来就不算 hash', () => {
  const html = rowUfsButtonsHtml(dir);
  assert.match(html, /data-action="ufs-add"/);
  assert.ok(!html.includes('ufs-add-nohash'));
  assert.ok(html.includes('data-dir="1"'));
  // 目录没有 size 时留空，服务端采集时再按树统计。
  assert.ok(html.includes('data-size=""'));
});

test('压缩包内条目与空路径不渲染按钮', () => {
  assert.equal(rowUfsButtonsHtml({ path: 'zip:abc/a.jpg', name: 'a.jpg' }), '');
  assert.equal(rowUfsButtonsHtml({ name: 'a.jpg' }), '');
  assert.equal(rowUfsButtonsHtml(null), '');
});

test('名字里的引号与尖括号要转义，不能破坏属性', () => {
  const html = rowUfsButtonsHtml({ path: 'C:\\Work\\a"b<c>.jpg', name: 'a"b<c>.jpg' });
  assert.ok(html.includes('data-name="a&quot;b&lt;c&gt;.jpg"'));
  assert.ok(!html.includes('a"b<c>.jpg'));
});

test('缺 name 时用路径末段兜底（refreshRowTags 重绘只传 path）', () => {
  const html = rowUfsButtonsHtml({ path: 'C:\\Work\\a.jpg' });
  assert.ok(html.includes('data-name="a.jpg"'));
  assert.ok(html.includes('data-size=""'));
  assert.ok(html.includes('data-mtime="0"'));
});

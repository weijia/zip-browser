import test from 'node:test';
import assert from 'node:assert/strict';
import { copyBadgeHtml, copyBadgeSlotHtml, copyRefsHtml } from '../web/file-copy-ui.js';
import { compactTarget, localTargetFromCompact, encodeLocation, decodeLocation } from '../web/location.js';

const item = {
  path: 'C:\\Work\\a.jpg',
  name: 'a.jpg',
  dir: false,
  size: 123,
  mtime: 456,
};

const ref = {
  id: 'cp_lanzou_1',
  kind: 'url',
  value: 'https://wwbch.lanzouw.com/iPOS04hngjaf',
  label: '蓝奏云',
  note: '提取码 88ro',
  addedAt: 1795880821325,
};

test('file row copy badge opens the detail page and carries file metadata', () => {
  assert.equal(copyBadgeHtml(item, []), '');
  assert.equal(copyBadgeHtml({ ...item, dir: true }, [ref]), '');

  const badge = copyBadgeHtml(item, [ref]);
  assert.match(badge, /data-action="file-detail"/);
  assert.match(badge, /副本 1/);
  assert.ok(badge.includes('data-path="C:\\Work\\a.jpg"'));
  assert.ok(badge.includes('data-name="a.jpg"'));
  assert.ok(badge.includes('data-size="123"'));
  assert.ok(badge.includes('data-mtime="456"'));
  assert.ok(badge.includes('蓝奏云'));

  const slot = copyBadgeSlotHtml(item, [ref]);
  assert.match(slot, /class="copy-badge-slot"/);
  assert.ok(slot.includes('data-copy-badge-path="C:\\Work\\a.jpg"'));
  assert.ok(slot.includes('data-action="file-detail"'));
});

test('detail page renders URL copies as links and path copies as text', () => {
  assert.match(copyRefsHtml([]), /还没有网络副本/);

  const html = copyRefsHtml([ref, {
    id: 'cp_path_1', kind: 'path', value: 'app_data/copy/a.jpg', label: '远端路径', note: '', addedAt: 0,
  }]);
  assert.match(html, /<a class="cr-link" href="https:\/\/wwbch\.lanzouw\.com\/iPOS04hngjaf"/);
  assert.match(html, /target="_blank" rel="noopener noreferrer"/);
  assert.ok(html.includes('蓝奏云'));
  assert.ok(html.includes('提取码 88ro'));
  assert.ok(html.includes('app_data/copy/a.jpg'));
  assert.ok(!html.includes('<a class="cr-link" href="app_data/copy/a.jpg"'));

  const unsafe = copyRefsHtml([{ ...ref, label: '<img src=x onerror=alert(1)>' }]);
  assert.ok(!unsafe.includes('<img src=x'));
  assert.ok(unsafe.includes('&lt;img src=x'));
});

test('file detail target round-trips through the location hash', () => {
  const target = {
    kind: 'file-detail',
    path: 'C:\\codes\\图片\\a.jpg',
    name: 'a.jpg',
    dir: 'C:\\codes\\图片',
    size: 42,
    mtime: 789,
  };
  const hash = encodeLocation({ t: compactTarget(target), view: 'list' });
  const snap = decodeLocation(hash);
  assert.equal(snap.t.k, 'file-detail');
  assert.deepEqual(localTargetFromCompact(snap.t), target);
});

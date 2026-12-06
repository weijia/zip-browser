import test from 'node:test';
import assert from 'node:assert/strict';
import { copyBadgeHtml, copyBadgeSlotHtml, copyRefsHtml, ufsCopyBadgeSlotHtml, ufsCopyFactBadgeHtml, mergeCopyRefLists, mergeCopyRefs } from '../web/file-copy-ui.js';
import { buildCopyIndex } from '../web/copy-store.js';
import { resolveSource } from '../web/ufs-public-publisher.js';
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

test('legacy copy refs merge into selection store without duplicates', () => {
  const base = {
    v: 1, updatedAt: 1,
    refs: { 'C:/a.jpg': [ref] },
  };
  const legacy = {
    v: 1, updatedAt: 0,
    refs: {
      // 同 URL 同 id 去掉；同 URL 不同 id 也只算同一个副本；
      // 真不同 URL 才追加。
      'C:/a.jpg': [ref, { ...ref, id: 'cp_new', value: 'https://wwbch.lanzouw.com/iOTHER1' }],
      'C:/b.jpg': [{ ...ref, id: 'cp_b', value: 'https://wwbch.lanzouw.com/iBBBBBB' }],
    },
  };
  const { doc, added } = mergeCopyRefs(base, legacy);
  assert.equal(added, 2);
  assert.equal(doc.refs['C:/a.jpg'].length, 2);
  assert.deepEqual(doc.refs['C:/a.jpg'].map((r) => r.id).sort(), ['cp_lanzou_1', 'cp_new'].sort());
  assert.equal(doc.refs['C:/b.jpg'].length, 1);
  assert.ok(doc.updatedAt > 0);

  // 完全重复时不再追加
  const again = mergeCopyRefs(doc, legacy);
  assert.equal(again.added, 0);
});

test('mergeCopyRefLists 按 URL 去重，先出现的 /copies 记录优先', () => {
  const oldRef = { ...ref };
  const newRef = {
    ...ref, id: 'cp_553f36ba59755e3028d6',
    label: '蓝奏云 · 159', note: '已上传 提取码 88ro 2026/...',
  };
  const merged = mergeCopyRefLists([newRef], [oldRef]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, newRef.id);
  assert.match(merged[0].note, /已上传/);
});

test('UFS node resolves to the local path used as copy-ref key', () => {
  const letters = new Map([['vol-1', 'C']]);
  // local 来源：source.path + rel
  // winJoin 保留 source.path 原有斜杠，仅用 \ 拼接 rel；copyRefsFor 会归一化匹配。
  assert.equal(
    resolveSource({ kind: 'local', path: 'C:/codes/AllBackup/NewBackup' }, 'abc_com.demo.apk', letters),
    'C:/codes/AllBackup/NewBackup\\abc_com.demo.apk',
  );
  // volume 来源：盘符 + source.rel + rel
  assert.equal(
    resolveSource({ kind: 'volume', volumeId: 'vol-1', rel: 'codes/AllBackup' }, 'NewBackup/abc.apk', letters),
    'C:\\codes\\AllBackup\\NewBackup\\abc.apk',
  );
  // 无映射 / zip 快照不猜路径
  assert.equal(resolveSource({ kind: 'volume', volumeId: 'unknown', rel: 'x' }, 'a.apk', letters), null);
  assert.equal(resolveSource({ kind: 'zip', zipPath: 'a.zip' }, 'a.apk', letters), null);
});

test('UFS tree row shows copy badge when node resolves to a copy-ref key', () => {
  const copies = {
    v: 1,
    refs: {
      'C:/codes/AllBackup/NewBackup/abc.apk': [ref],
    },
  };
  const node = {
    type: 'file',
    id: 'n1',
    rel: 'NewBackup/abc.apk',
    name: 'abc.apk',
    size: 2048,
    mtime: 999,
  };
  const localPath = 'C:\\codes\\AllBackup\\NewBackup\\abc.apk';

  const slot = ufsCopyBadgeSlotHtml(node, localPath, copies);
  assert.match(slot, /class="copy-badge-slot"/);
  assert.match(slot, /副本 1/);
  assert.match(slot, /data-action="file-detail"/);
  assert.ok(slot.includes('data-copy-badge-path="C:\\codes\\AllBackup\\NewBackup\\abc.apk"'));
  assert.ok(slot.includes('蓝奏云'));

  // 目录、取不到本机路径时不渲染槽
  assert.equal(ufsCopyBadgeSlotHtml({ ...node, type: 'dir' }, localPath, copies), '');
  assert.equal(ufsCopyBadgeSlotHtml(node, '', copies), '');
  // 有本机路径但没有副本引用时渲染空槽（数据晚到时 refreshCopyBadges 会填充），不显示「副本 N」
  const emptySlot = ufsCopyBadgeSlotHtml(node, 'C:\\other\\abc.apk', copies);
  assert.match(emptySlot, /class="copy-badge-slot"/);
  assert.ok(!emptySlot.includes('副本'));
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

// —— 分层副本槽（copies/ 事实）——

const ufsMeta = { source: { kind: 'volume', volumeId: 'A401-6B8F', rel: 'Users/vivia/Documents' } };
const ufsNode = { type: 'file', rel: 'WIN系统专用/WIN安装教程.doc', name: 'WIN安装教程.doc', size: 1 };
const letters = new Map([['A47A-8033', 'D'], ['58D0-CCB4', 'G']]);
const factRecord = (targetId, extra = {}) => ({
  id: `cp_${targetId}`,
  fileKey: 'vol:A401-6B8F/Users/vivia/Documents/WIN系统专用/WIN安装教程.doc',
  remotePath: 'Archive/2026/vol_A401-6B8F/WIN安装教程.doc',
  targetId,
  status: 'active',
  publishedAt: 1,
  ...extra,
});

test('UFS 文件行：副本份数与落点来自 copies/ 账，不是「没登记」的 0', () => {
  const index = buildCopyIndex([factRecord('vol:A47A-8033'), factRecord('vol:58D0-CCB4')]);
  const html = ufsCopyFactBadgeHtml({ index, meta: ufsMeta, node: ufsNode, letters });
  assert.match(html, /副本 2/);
  assert.match(html, /D:/);
  assert.match(html, /G:/);
  // 悬停能看到每份落在哪
  assert.ok(html.includes('Archive/2026/vol_A401-6B8F/WIN安装教程.doc'));
});

test('UFS 文件行：deleted 记录不算份数，没有 active 才是「副本 0」', () => {
  const onlyDeleted = buildCopyIndex([factRecord('vol:A47A-8033', { status: 'deleted' })]);
  assert.match(ufsCopyFactBadgeHtml({ index: onlyDeleted, meta: ufsMeta, node: ufsNode, letters }), /副本 0/);
  const none = ufsCopyFactBadgeHtml({ index: buildCopyIndex([]), meta: ufsMeta, node: ufsNode, letters });
  assert.match(none, /副本 0/);
  assert.match(none, /class="ufs-copy-fact none"/);
});

test('UFS 文件行：账没读到显示「副本 ?」，不能冒充 0；目录不显示这个槽', () => {
  const unknown = ufsCopyFactBadgeHtml({ index: null, meta: ufsMeta, node: ufsNode, letters });
  assert.match(unknown, /副本 \?/);
  assert.match(unknown, /class="ufs-copy-fact unknown"/);
  assert.equal(ufsCopyFactBadgeHtml({ index: buildCopyIndex([]), meta: ufsMeta, node: { type: 'dir', rel: 'x' }, letters }), '');
});

test('UFS 文件行：同 fileKey 不同卷不串账（fileKey 由 bundle 源决定）', () => {
  const index = buildCopyIndex([factRecord('vol:A47A-8033')]);
  const otherMeta = { source: { kind: 'volume', volumeId: 'B000-0000', rel: 'Users/vivia/Documents' } };
  assert.match(ufsCopyFactBadgeHtml({ index, meta: otherMeta, node: ufsNode, letters }), /副本 0/);
});

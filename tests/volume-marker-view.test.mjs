import test from 'node:test';
import assert from 'node:assert/strict';

const page = await import('../web/host-disks-page.js');
const view = await import('../web/volume-marker-view.js');

test('identityViaLabel：四种来源翻成人话，未知返回空串', () => {
  assert.equal(page.identityViaLabel('marker:root'), '盘根标记');
  assert.equal(page.identityViaLabel('marker:codes'), 'codes 子目录标记');
  assert.equal(page.identityViaLabel('marker:archive'), 'archive 子目录标记');
  assert.equal(page.identityViaLabel('serial'), '卷序列号');
  assert.equal(page.identityViaLabel(''), '');
});

test('identityOfRow：本机卷行才显示来源，别的盘 / 网盘 / 没有驱动器的行都不显示', () => {
  const model = { volumeSources: { C: 'marker:codes', D: 'serial' } };
  const local = page.identityOfRow(model, { kind: 'volume', drive: 'C:' });
  assert.deepEqual(local, { show: true, letter: 'C', via: 'marker:codes', label: 'codes 子目录标记' });

  // 没有来源：老接口或这块盘身份读不出，就不显示，不编一个「卷序列号」出来。
  assert.equal(page.identityOfRow({}, { kind: 'volume', drive: 'C:' }).show, false);
  // 网盘没有盘符，谈不了本机身份标记。
  assert.equal(page.identityOfRow(model, { kind: 'net', dir: 'WebDav-2' }).show, false);
  // 别的主机上的卷：本机既读不到标记也写不了。
  assert.equal(page.identityOfRow(model, { kind: 'volume', drive: '', volumeId: 'A401-6B8F' }).show, false);
});

test('markerViaText：与页面上的徽标同一套说法', () => {
  assert.equal(view.markerViaText('marker:root'), '盘根标记');
  assert.equal(view.markerViaText('serial'), '卷序列号');
  assert.equal(view.markerViaText(''), '读不出');
});

test('markerClaimText：本盘当前身份 / 被别的盘占用 / 无人使用', () => {
  const current = { id: 'aaaaaaaa-1111-4111-8111-111111111111' };
  assert.equal(view.markerClaimText({ id: current.id }, current), '本盘当前身份');
  assert.match(
    view.markerClaimText({ id: 'bbbbbbbb-2222-4222-8222-222222222222', occupied: [{ path: 'D:\\' }] }, current),
    /已被 D:\\ 占用/,
  );
  assert.equal(view.markerClaimText({ id: 'cccccccc-3333-4333-8333-333333333333' }, current), '本机没有别的盘在用');
});

test('markerDialogHtml：列出当前身份、候选位置，占用项给的是强制按钮并标红', () => {
  const html = view.markerDialogHtml({
    letter: 'E',
    preflight: {
      letter: 'E',
      root: 'E:\\',
      current: { id: 'BEDE-7CA6', via: 'serial' },
      positions: [{ path: 'E:\\.dir-struct-id', where: 'root' }],
      blockers: ['盘上不存在 codes / archive 子目录：只能写盘根（不代建目录）'],
      candidates: [
        { id: 'aaaaaaaa-1111-4111-8111-111111111111', path: 'E:\\codes\\.dir-struct-id', depth: 1, where: 'codes', standard: true },
        { id: 'bbbbbbbb-2222-4222-8222-222222222222', path: 'E:\\backup\\D\\.dir-struct-id', depth: 2, where: 'nested', occupied: [{ path: 'D:\\' }] },
      ],
    },
  });
  assert.match(html, /BEDE-7CA6/);
  assert.match(html, /卷序列号/);
  assert.match(html, /E:\\codes\\\.dir-struct-id/);
  assert.match(html, /强制使用（会造成身份冲突）/);
  assert.match(html, /不代建目录/);
  // 「沿用当前身份」永远在，且不能默认选中任何写入动作。
  assert.match(html, /沿用当前身份/);
});

test('markerDialogHtml：名下记录还没数出来时显示「统计中」，数出来就写具体条数', () => {
  const preflight = {
    letter: 'E',
    root: 'E:\\',
    current: { id: 'BEDE-7CA6', via: 'serial' },
    positions: [{ path: 'E:\\.dir-struct-id', where: 'root' }],
    candidates: [{ id: 'aaaaaaaa-1111-4111-8111-111111111111', path: 'E:\\codes\\.dir-struct-id', depth: 1, where: 'codes' }],
  };
  const pending = view.markerDialogHtml({ letter: 'E', preflight });
  assert.match(pending, /统计中…/);
  assert.match(pending, /data-vm-usage="aaaaaaaa-1111-4111-8111-111111111111"/);

  const filled = view.markerDialogHtml({
    letter: 'E',
    preflight,
    usage: { 'aaaaaaaa-1111-4111-8111-111111111111': { tags: 12, shards: 4, copies: 3, errors: [] } },
  });
  assert.match(filled, /标签 12 条 · 清单分片 4 个 · 副本账 3 条/);
  assert.equal(filled.includes('统计中…'), false);
});

test('markerDialogHtml：读不到事实时只给错误与关闭，不给写入按钮', () => {
  const html = view.markerDialogHtml({ letter: 'E', error: '读不到这块盘' });
  assert.match(html, /读不到这块盘/);
  assert.equal(html.includes('data-vm-create'), false);
});
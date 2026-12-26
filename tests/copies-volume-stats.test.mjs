// 副本账按卷汇总：目标卷 / 源卷 / 网盘三个归属，以及接进磁盘页后行上的数。
//
// 重点是别把三种东西混成一份：存在本卷的副本（targetId）、本卷文件出去（fileKey）、
// 网盘上的副本（targetId 不是 vol:）；已删 / 失败的另外计数，不占体积。
import test from 'node:test';
import assert from 'node:assert/strict';

import { aggregateCopyRecords, collectVolumeCopyStats, volumeOfRef, dirOfRemotePath } from '../web/copies-volume-stats.js';
import { hostDisksPageModel, copySummaryText, renderHostDisksPageHtml, copiesCellHtml, copyPanelHtml, absoluteDirOf } from '../web/host-disks-page.js';

function record(over = {}) {
  return {
    id: over.id || `c-${Math.random().toString(36).slice(2, 7)}`,
    fileKey: 'vol:AAAA-1111/codes/a.zip',
    contentHash: 'a'.repeat(64),
    size: 1024,
    targetId: 'vol:BBBB-2222',
    targetKind: 'volume',
    remotePath: 'cold/2026/a.zip',
    status: 'active',
    publishedAt: 1_700_000_000_000,
    ...over,
  };
}

function docFixture() {
  return {
    volumes: [
      { volumeId: 'AAAA-1111', drive: 'C:', telemetry: { hostname: 'LAPTOP', sizeGB: 500, freeSpaceGB: 100 } },
      { volumeId: 'BBBB-2222', drive: 'D:', telemetry: { hostname: 'LAPTOP', sizeGB: 1000, freeSpaceGB: 500 } },
    ],
    hosts: [{
      hostId: 'h1',
      hostname: 'LAPTOP',
      deviceUuid: 'uuid-1',
      local: true,
      disks: [{ serial: 'SN001', diskId: 'd1', model: 'SSD', volumes: ['AAAA-1111', 'BBBB-2222'], logicalDisks: [] }],
      unassigned: [],
    }],
    orphans: [],
  };
}

const volumeOf = (view, id) => view.storages.find((row) => row.kind !== 'net' && row.volumeId === id);

test('volumeOfRef 只认 vol: 前缀，取第一段', () => {
  assert.equal(volumeOfRef('vol:AAAA-1111'), 'AAAA-1111');
  assert.equal(volumeOfRef('vol:AAAA-1111/codes/a.zip'), 'AAAA-1111');
  assert.equal(volumeOfRef('WebDav-2'), '');
  assert.equal(volumeOfRef('/net/ali'), '');
});

test('aggregateCopyRecords：目标卷 / 源卷 / 网盘各归各的，deleted 不计体积', () => {
  const agg = aggregateCopyRecords(new Map([
    ['vol_AAAA-1111', [
      record({ id: 'a1', fileKey: 'vol:AAAA-1111/codes/a.zip', targetId: 'vol:BBBB-2222', size: 100 }),
      record({ id: 'a2', fileKey: 'vol:AAAA-1111/codes/b.zip', targetId: 'WebDav-2', size: 200 }),
    ]],
    ['WebDav-2', [
      record({ id: 'a3', fileKey: 'vol:AAAA-1111/codes/c.zip', targetId: 'WebDav-2', size: 300, status: 'skipped' }),
      record({ id: 'a4', fileKey: 'vol:AAAA-1111/codes/d.zip', targetId: 'WebDav-2', size: 400, status: 'deleted' }),
    ]],
  ]));

  assert.equal(agg.totals.records, 4);
  assert.equal(agg.totals.copies, 3, 'active + skipped 才算在');
  assert.equal(agg.totals.sizeBytes, 600);
  assert.equal(agg.totals.volumeCopies, 1);
  assert.equal(agg.totals.netCopies, 2);
  assert.equal(agg.dead.copies, 1);
  assert.equal(agg.dead.sizeBytes, 400);

  const target = agg.byTargetVolume.get('bbbb-2222');
  assert.equal(target.copies, 1);
  assert.equal(target.sizeBytes, 100);
  assert.equal(agg.byTargetVolume.has('aaaa-1111'), false, 'AAAA 只是源卷，没有副本落在它上面');

  const source = agg.bySourceVolume.get('aaaa-1111');
  assert.equal(source.copies, 3);
  assert.equal(source.sizeBytes, 600);

  assert.equal(agg.byNet.get('WebDav-2').copies, 2);
});

test('同一 id 后补一条 deleted：这份副本算撤掉，不回落到更早的 active 里', () => {
  const agg = aggregateCopyRecords(new Map([
    ['vol_BBBB-2222', [
      record({ id: 'x1', fileKey: 'vol:AAAA-1111/codes/a.zip', targetId: 'vol:BBBB-2222', size: 100, publishedAt: 1_700_000_000_000 }),
      record({ id: 'x1', fileKey: 'vol:AAAA-1111/codes/a.zip', targetId: 'vol:BBBB-2222', size: 100, status: 'deleted', publishedAt: 1_700_000_900_000 }),
      record({ id: 'x2', fileKey: 'vol:AAAA-1111/codes/b.zip', targetId: 'vol:BBBB-2222', size: 200, publishedAt: 1_700_000_000_000 }),
    ]],
  ]));

  assert.equal(agg.totals.records, 3, '账里还是 3 行');
  assert.equal(agg.totals.copies, 1, '撤掉的那份不再算在');
  assert.equal(agg.totals.sizeBytes, 200);
  assert.equal(agg.dead.copies, 1, '同一份只记一次已删，不按行累加');
  assert.equal(agg.dead.sizeBytes, 100);

  const target = agg.byTargetVolume.get('bbbb-2222');
  assert.equal(target.copies, 1);
  assert.equal(target.dirs.get('cold/2026').files.length, 1, '明细里只剩没被撤的那份');
  assert.equal(agg.bySourceVolume.get('aaaa-1111').copies, 1);
});

test('同一 id 同一时刻 active + deleted：删掉的结论优先', () => {
  const agg = aggregateCopyRecords(new Map([
    ['vol_BBBB-2222', [
      record({ id: 'y1', targetId: 'vol:BBBB-2222', status: 'active', publishedAt: 1_700_000_000_000 }),
      record({ id: 'y1', targetId: 'vol:BBBB-2222', status: 'deleted', publishedAt: 1_700_000_000_000 }),
    ]],
  ]));
  assert.equal(agg.totals.copies, 0);
  assert.equal(agg.dead.copies, 1);
  assert.equal(agg.byTargetVolume.has('bbbb-2222'), false);
});

test('没有 id 的老记录按 (fileKey, 目标, 路径) 认同一个身份，不重复计数', () => {
  const agg = aggregateCopyRecords(new Map([
    ['vol_BBBB-2222', [
      record({ id: '', targetId: 'vol:BBBB-2222', size: 100, publishedAt: 1_700_000_000_000 }),
      record({ id: '', targetId: 'vol:BBBB-2222', size: 100, publishedAt: 1_700_000_500_000 }),
    ]],
  ]));
  assert.equal(agg.totals.copies, 1);
  assert.equal(agg.totals.sizeBytes, 100);
});

test('整卷只剩已删副本：卷行写明「只剩 N 份已删/失败」，不当成 0 份也不当成本卷存副本', () => {
  const agg = aggregateCopyRecords(new Map([
    ['vol_BBBB-2222', [
      record({ id: 'z1', targetId: 'vol:BBBB-2222', size: 100, status: 'deleted' }),
      record({ id: 'z2', targetId: 'vol:BBBB-2222', size: 200, status: 'deleted' }),
    ]],
  ]));
  assert.equal(agg.totals.copies, 0);
  assert.equal(agg.dead.copies, 2);
  assert.deepEqual([...agg.deadByVolume.keys()], ['bbbb-2222']);
  assert.equal(agg.deadByVolume.get('bbbb-2222').copies, 2);

  const view = hostDisksPageModel({ doc: docFixture(), copyStats: { ...agg } });
  const vol = volumeOf(view, 'BBBB-2222');
  assert.equal(vol.copies.stored, null);
  assert.equal(vol.copies.dead.copies, 2);
  const text = copySummaryText(vol.copies);
  assert.match(text, /只剩 2 份已删\/失败/);
  const html = renderHostDisksPageHtml(view);
  assert.match(html, /只剩 2 份已删\/失败/);
  assert.doesNotMatch(html, /本卷存副本 0 份/);
});

test('接进磁盘页：卷行分别拿到「存在」与「出去」，磁盘与主机合计跟着变', () => {
  const agg = aggregateCopyRecords(new Map([
    ['vol_BBBB-2222', [
      record({ id: 'b1', fileKey: 'vol:AAAA-1111/codes/a.zip', targetId: 'vol:BBBB-2222', size: 100 }),
      record({ id: 'b2', fileKey: 'vol:AAAA-1111/codes/b.zip', targetId: 'vol:BBBB-2222', size: 200 }),
    ]],
  ]));
  const view = hostDisksPageModel({ doc: docFixture(), copyStats: { ...agg } });
  const storedVol = volumeOf(view, 'BBBB-2222');
  assert.equal(storedVol.copies.stored.copies, 2);
  assert.equal(storedVol.copies.sent, null);
  const sourceVol = volumeOf(view, 'AAAA-1111');
  assert.equal(sourceVol.copies.sent.copies, 2);
  assert.equal(sourceVol.copies.stored, null);
  assert.equal(view.disks[0].copies.copies, 2);
  assert.equal(view.hosts[0].copies.copies, 2);
  assert.equal(view.stats.copies.copies, 2);
  assert.equal(view.stats.copies.volumes, 1);

  const text = copySummaryText(storedVol.copies);
  assert.match(text, /本卷存副本 2 份/);
  const html = renderHostDisksPageHtml(view);
  assert.match(html, /本卷存副本 2 份/);
});

test('网盘行按目录名 / 名字的几种写法对上副本数', () => {
  const agg = aggregateCopyRecords(new Map([
    ['WebDav-2', [record({ id: 'n1', fileKey: 'vol:AAAA-1111/x.zip', targetId: 'WebDav-2', size: 50 })]],
  ]));
  const view = hostDisksPageModel({
    doc: docFixture(),
    netDrives: [{ dir: '/net/WebDav-2', label: 'WebDav-2', backend: 'webdav' }],
    copyStats: { ...agg },
  });
  assert.equal(view.netdrives[0].copies.stored.copies, 1);
  assert.equal(view.stats.copies.nets, 1);
  const html = renderHostDisksPageHtml(view);
  assert.match(html, /存副本 1 份/);
});

test('只在副本账里出现的卷：作为「仅副本」卷列进存储列表，容量未知', () => {
  const agg = aggregateCopyRecords(new Map([
    ['vol_ZZZZ-9999', [record({ id: 'z1', targetId: 'vol:ZZZZ-9999', fileKey: 'vol:AAAA-1111/a.zip', size: 77 })]],
  ]));
  const view = hostDisksPageModel({ doc: docFixture(), copyStats: { ...agg } });
  assert.equal(view.copiesOnly.length, 1);
  const row = view.copiesOnly[0];
  assert.equal(row.volumeId, 'ZZZZ-9999');
  assert.equal(row.copiesOnly, true);
  assert.equal(row.sizeBytes, 0);
  assert.equal(row.hostname, '');
  assert.equal(row.copies.stored.copies, 1);
  assert.ok(view.storages.some((item) => item.volumeId === 'ZZZZ-9999' && item.copiesOnly), '「所有存储」里要看得到');
  assert.equal(view.stats.copies.only, 1);
  const html = renderHostDisksPageHtml(view);
  assert.match(html, /仅副本/);
  assert.match(html, /本卷存副本 1 份/);
});

test('没有 doc 时，仅副本卷照样列出来（容量未知）', () => {
  const agg = aggregateCopyRecords(new Map([
    ['vol_ZZZZ-9999', [record({ id: 'z1', targetId: 'vol:ZZZZ-9999', size: 5 })]],
  ]));
  const view = hostDisksPageModel({ doc: null, copyStats: { ...agg } });
  assert.equal(view.copiesOnly.length, 1);
  assert.equal(view.storages.filter((row) => row.kind === 'volume').length, 1);
});

test('没有 copyStats 时行上没有副本字段，不显示 0', () => {
  const view = hostDisksPageModel({ doc: docFixture() });
  assert.equal(volumeOf(view, 'AAAA-1111').copies, null);
  assert.equal(view.stats.copies, null);
});

test('collectVolumeCopyStats：读 /copies 下的目标目录与分片', async () => {
  const files = {
    '/copies': ['vol_BBBB-2222', 'WebDav-2'],
    '/copies/vol_BBBB-2222': ['2026'],
    '/copies/vol_BBBB-2222/2026': ['copies-20260101-000000-aaaaaa.json'],
    '/copies/WebDav-2': [],
  };
  const shard = JSON.stringify({
    v: 1,
    kind: 'copy-batch',
    targetId: 'vol:BBBB-2222',
    records: [record({ id: 'x1', targetId: 'vol:BBBB-2222', size: 10 })],
  });
  const connected = {
    fp: {
      async readdir(path) {
        if (!(path in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return files[path];
      },
      async readFile(path) {
        if (path === '/copies/vol_BBBB-2222/2026/copies-20260101-000000-aaaaaa.json') return shard;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    },
    pathFor: (path) => `/${String(path).replace(/^\/+/, '')}`,
  };
  const stats = await collectVolumeCopyStats(connected);
  assert.equal(stats.totals.copies, 1);
  assert.equal(stats.byTargetVolume.get('bbbb-2222').sizeBytes, 10);
});

test('副本明细：按目录归组，只记目标卷那侧，目录带样本文件', () => {
  const agg = aggregateCopyRecords(new Map([
    ['vol_BBBB-2222', [
      record({ id: 'd1', targetId: 'vol:BBBB-2222', remotePath: 'cold/2026/a.zip', size: 100, publishedAt: 1_700_000_000_000 }),
      record({ id: 'd2', targetId: 'vol:BBBB-2222', remotePath: 'cold/2026/b.zip', size: 200, publishedAt: 1_700_000_500_000 }),
      record({ id: 'd3', targetId: 'vol:BBBB-2222', remotePath: 'photos/c.jpg', size: 300, publishedAt: 1_700_000_900_000 }),
      record({ id: 'd4', targetId: 'vol:BBBB-2222', remotePath: 'root.zip', size: 400 }),
    ]],
  ]));
  const stored = agg.byTargetVolume.get('bbbb-2222');
  assert.equal(stored.dirs.size, 3, '两个目录 + 卷根');
  const cold = stored.dirs.get('cold/2026');
  assert.equal(cold.copies, 2);
  assert.equal(cold.sizeBytes, 300);
  assert.equal(cold.latestAt, 1_700_000_500_000);
  assert.deepEqual(cold.files.map((f) => f.path), ['cold/2026/a.zip', 'cold/2026/b.zip']);
  assert.equal(stored.dirs.get('').copies, 1, '卷根上的副本单独一组，dir 为空串');
});

test('副本明细：源卷那侧不记目录（remotePath 指的是别人盘上的位置）', () => {
  const agg = aggregateCopyRecords(new Map([
    ['vol_BBBB-2222', [record({ id: 's1', fileKey: 'vol:AAAA-1111/codes/a.zip', targetId: 'vol:BBBB-2222' })]],
  ]));
  const source = agg.bySourceVolume.get('aaaa-1111');
  assert.equal(source.copies, 1);
  assert.equal(source.dirs.size, 0);
});

test('dirOfRemotePath / absoluteDirOf：卷内相对路径 → 本机绝对路径', () => {
  assert.equal(dirOfRemotePath('cold/2026/a.zip'), 'cold/2026');
  assert.equal(dirOfRemotePath('/cold/a.zip'), 'cold');
  assert.equal(dirOfRemotePath('a.zip'), '');
  assert.equal(dirOfRemotePath(''), '');
  assert.equal(absoluteDirOf('E:', 'cold/2026'), 'E:\\cold\\2026');
  assert.equal(absoluteDirOf('e:', '/cold/2026/'), 'E:\\cold\\2026');
  assert.equal(absoluteDirOf('E:', ''), 'E:\\');
  assert.equal(absoluteDirOf('', 'cold'), '', '没有盘符拼不出本机路径');
});

test('「副本」格：点一下才知道有目录明细，离线 / 无盘符写原因', () => {
  const agg = aggregateCopyRecords(new Map([
    ['vol_BBBB-2222', [
      record({ id: 'x1', targetId: 'vol:BBBB-2222', remotePath: 'cold/2026/a.zip', size: 1024 }),
      record({ id: 'x2', targetId: 'vol:BBBB-2222', remotePath: 'cold/2026/b.zip', size: 2048 }),
    ]],
  ]));
  const copies = { stored: agg.byTargetVolume.get('bbbb-2222'), sent: null };

  const cell = copiesCellHtml(copies, { drive: 'E:', volumeId: 'BBBB-2222' });
  assert.match(cell, /data-action="hdb-toggle-copies"/);
  assert.match(cell, /data-volume-id="BBBB-2222"/);
  assert.match(cell, /aria-expanded="false"/);
  assert.match(cell, /本卷存副本 2 份/);
  assert.doesNotMatch(cell, /hdb-open-copy-dir/, '明细默认不展开');

  const openCell = copiesCellHtml(copies, { drive: 'E:', volumeId: 'BBBB-2222', open: true });
  assert.match(openCell, /aria-expanded="true"/);
  assert.match(openCell, /hdb-copies-btn on/);

  const panel = copyPanelHtml(copies, { drive: 'E:', volumeId: 'BBBB-2222', label: 'E:' });
  assert.match(panel, /data-hdb-copies-for="BBBB-2222"/);
  assert.match(panel, /data-action="hdb-open-copy-dir" data-dir-path="E:\\cold\\2026"/);
  assert.match(panel, /<code>a\.zip<\/code>/);
});

test('副本明细：离线卷 / 无盘符卷只列路径，不给「在目录页打开」', () => {
  const agg = aggregateCopyRecords(new Map([
    ['vol_BBBB-2222', [record({ id: 'y1', targetId: 'vol:BBBB-2222', remotePath: 'cold/2026/a.zip', size: 10 })]],
  ]));
  const copies = { stored: agg.byTargetVolume.get('bbbb-2222'), sent: null };

  const offline = copyPanelHtml(copies, { drive: 'E:', offline: true, volumeId: 'BBBB-2222', label: 'E:' });
  assert.doesNotMatch(offline, /hdb-open-copy-dir/, '离线卷不给按钮');
  assert.match(offline, /卷离线，打不开/);
  assert.match(offline, /E:\\cold\\2026/, '但路径照样列出来');

  const noDrive = copyPanelHtml(copies, { drive: '', volumeId: 'BBBB-2222', label: '仅副本卷' });
  assert.doesNotMatch(noDrive, /hdb-open-copy-dir/);
  assert.match(noDrive, /无盘符，打不开/);
  assert.match(noDrive, /cold\/2026\//, '退回卷内相对路径');
});

test('「副本」格：只有出去没有存进来的卷不折叠成空白', () => {
  const cell = copiesCellHtml({ stored: null, sent: { copies: 3, sizeBytes: 9, latestAt: 0 } });
  assert.match(cell, /本卷文件出去 3 份/);
  assert.doesNotMatch(cell, /hdb-open-copy-dir/);
  assert.equal(copyPanelHtml({ stored: null, sent: { copies: 3, sizeBytes: 9, latestAt: 0 } }), '', '没有目录就没有明细块');
});

test('接进磁盘页：盘与卷表里副本格是开关，明细在表下方展开', () => {
  const agg = aggregateCopyRecords(new Map([
    ['vol_BBBB-2222', [record({ id: 'p1', targetId: 'vol:BBBB-2222', remotePath: 'cold/2026/a.zip', size: 100 })]],
  ]));
  const view = hostDisksPageModel({ doc: docFixture(), copyStats: { ...agg } });

  const closed = renderHostDisksPageHtml(view, { tab: 'disks' });
  assert.match(closed, /data-action="hdb-toggle-copies"[\s\S]{0,60}data-volume-id="BBBB-2222"/);
  assert.doesNotMatch(closed, /hdb-copies-panel/, '没点之前不画明细');

  const opened = renderHostDisksPageHtml(view, { tab: 'disks', disks: { openCopies: 'BBBB-2222' } });
  assert.match(opened, /class="hdb-copies-panel" data-hdb-copies-for="BBBB-2222"/);
  assert.match(opened, /data-dir-path="D:\\cold\\2026"/, 'BBBB-2222 的盘符是 D:');
});
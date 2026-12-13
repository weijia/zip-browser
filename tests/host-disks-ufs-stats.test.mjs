// /ufs/ 快照按卷汇总：bundle 头 → 卷 / 盘符；接进主机磁盘页后卷行、磁盘行、概览卡的数对不对。
//
// 这里盯三件事：
//   1. 只有 bundle 头（source + summary）就够，不去读节点；
//   2. 卷 ID 对不上时退回本机盘符，不能硬塞给别的卷；
//   3. 只在 UFS 里记过的卷要单列出来，容量写「未知」而不是 0。
import test from 'node:test';
import assert from 'node:assert/strict';

import { aggregateUfsBundles, driveOfPath, loadUfsVolumeStats, resetUfsVolumeStatsCache } from '../web/ufs-volume-stats.js';
import { hostDisksPageModel, ufsSummaryText, ufsOnlyStorageRows, renderHostDisksPageHtml } from '../web/host-disks-page.js';

function bundle(source, files, size, addedAt = 1_700_000_000_000) {
  return { id: `b-${files}`, source, summary: { dirs: 1, files, size, partial: false }, addedAt };
}

function fixtureDoc() {
  return {
    volumes: [
      { volumeId: 'AAAA-1111', drive: 'C:', telemetry: { hostname: 'LAPTOP', sizeGB: 500, freeSpaceGB: 100 } },
      { volumeId: 'BBBB-2222', drive: 'D:', telemetry: { hostname: 'LAPTOP', sizeGB: 1000, freeSpaceGB: 500 } },
    ],
    volumeAliases: { 'vol:BBBB-2222': '数据盘' },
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

test('driveOfPath 只认盘符开头的路径', () => {
  assert.equal(driveOfPath('R:\\codes\\a'), 'r:');
  assert.equal(driveOfPath('c:/x'), 'c:');
  assert.equal(driveOfPath('/vol/AAAA-1111/x'), '');
  assert.equal(driveOfPath(''), '');
});

test('bundle 按 source.volumeId 汇总；local 路径按盘符；来源不认识的记进 unknown', () => {
  const agg = aggregateUfsBundles([
    bundle({ kind: 'volume', volumeId: 'AAAA-1111', rel: 'codes' }, 10, 1000, 200),
    bundle({ kind: 'volume', volumeId: 'vol:AAAA-1111', rel: 'codes' }, 5, 500, 300),
    bundle({ kind: 'local', path: 'D:\\photos' }, 7, 700),
    bundle({ kind: 'zip', zipPath: 'x.zip', entry: 'a' }, 3, 300),
  ]);
  const a = agg.byVolume.get('aaaa-1111');
  assert.equal(a.bundles, 2);
  assert.equal(a.files, 15);
  assert.equal(a.sizeBytes, 1500);
  assert.equal(a.latestAt, 300);
  assert.equal(agg.byDrive.get('d:').files, 7);
  assert.equal(agg.unknown.bundles, 1);
  assert.equal(agg.unknown.files, 3);
  // totals 把三份都算上：unknown 不能悄悄丢掉。
  assert.equal(agg.totals.bundles, 4);
  assert.equal(agg.totals.files, 25);
  assert.equal(agg.totals.sizeBytes, 2500);
});

test('没有 summary 的旧 bundle 当成 0 文件 / 0 体积，份数照样算', () => {
  const agg = aggregateUfsBundles([{ id: 'old', source: { kind: 'volume', volumeId: 'AAAA-1111' } }]);
  const row = agg.byVolume.get('aaaa-1111');
  assert.equal(row.bundles, 1);
  assert.equal(row.files, 0);
  assert.equal(row.sizeBytes, 0);
});

test('卷行按 volumeId 挂上 UFS 统计，磁盘行与概览合计跟着变', () => {
  const agg = aggregateUfsBundles([
    bundle({ kind: 'volume', volumeId: 'AAAA-1111' }, 100, 1024),
    bundle({ kind: 'volume', volumeId: 'BBBB-2222' }, 20, 2048),
  ]);
  const view = hostDisksPageModel({ doc: fixtureDoc(), ufsStats: { ...agg } });
  assert.equal(view.storages.find((row) => row.volumeId === 'AAAA-1111').ufs.files, 100);
  assert.equal(view.storages.find((row) => row.volumeId === 'BBBB-2222').ufs.files, 20);
  assert.equal(view.disks[0].ufs.bundles, 2);
  assert.equal(view.disks[0].ufs.files, 120);
  assert.equal(view.hosts[0].ufs.files, 120);
  assert.equal(view.stats.ufs.bundles, 2);
  assert.equal(view.stats.ufs.volumes, 2);
  assert.equal(view.stats.ufs.only, 0);
});

test('卷 ID 对不上时退回盘符；只有 local 路径的 bundle 也能挂到本机卷上', () => {
  const agg = aggregateUfsBundles([bundle({ kind: 'local', path: 'D:\\photos' }, 9, 900)]);
  const view = hostDisksPageModel({ doc: fixtureDoc(), ufsStats: { ...agg } });
  const row = view.storages.find((item) => item.volumeId === 'BBBB-2222');
  assert.equal(row.ufs.files, 9);
  assert.equal(view.stats.ufs.volumes, 1);
});

test('只在 UFS 里记过的卷单列成行：容量未知、能钉、标签带「仅 UFS」', () => {
  const agg = aggregateUfsBundles([bundle({ kind: 'volume', volumeId: 'ZZZZ-9999' }, 4, 400)]);
  const view = hostDisksPageModel({ doc: fixtureDoc(), ufsStats: { ...agg } });
  assert.equal(view.ufsOnly.length, 1);
  const row = view.ufsOnly[0];
  assert.equal(row.volumeId, 'ZZZZ-9999');
  assert.equal(row.ufsOnly, true);
  assert.equal(row.sizeBytes, 0);
  // 同一行也进了「所有存储」，不然「所有」就名不副实。
  assert.ok(view.storages.some((item) => item.volumeId === 'ZZZZ-9999' && item.ufsOnly));
  assert.equal(view.stats.ufs.only, 1);
  const html = renderHostDisksPageHtml(view);
  assert.match(html, /仅 UFS/);
  assert.match(html, /UFS 1 份/);
});

test('没有 doc 时 UFS 统计照样能列出卷（只是一行也没有容量）', () => {
  const agg = aggregateUfsBundles([bundle({ kind: 'volume', volumeId: 'ZZZZ-9999' }, 2, 200)]);
  const view = hostDisksPageModel({ doc: null, ufsStats: { ...agg } });
  assert.equal(view.ufsOnly.length, 1);
  assert.equal(view.storages.length, 1);
  assert.equal(view.stats.ufs.bundles, 1);
});

test('ufsSummaryText 没快照就返回空串，有 partial 要标出来', () => {
  assert.equal(ufsSummaryText(null), '');
  assert.equal(ufsSummaryText({ bundles: 0 }), '');
  const text = ufsSummaryText({ bundles: 2, files: 12, sizeBytes: 2048, partial: true });
  assert.match(text, /UFS 2 份/);
  assert.match(text, /12 文件/);
  assert.match(text, /读不全/);
});

test('ufsOnlyStorageRows 跳过已知卷，别名优先', () => {
  const agg = aggregateUfsBundles([bundle({ kind: 'volume', volumeId: 'AAAA-1111' }, 1, 1)]);
  assert.equal(ufsOnlyStorageRows({ ...agg }, new Set(['aaaa-1111'])).length, 0);
  const rows = ufsOnlyStorageRows({ ...agg }, new Set(), () => '别名盘');
  assert.equal(rows[0].label, '别名盘');
});

test('loadUfsVolumeStats 读年份目录与 bundle 头，结果按份数缓存', async () => {
  resetUfsVolumeStatsCache();
  const files = {
    '/ufs': ['2025'],
    '/ufs/2025': ['ufs-a.jsonl', 'ufs-b.jsonl'],
  };
  const metas = {
    '/ufs/2025/ufs-a.jsonl': JSON.stringify({ kind: 'ufs-bundle', id: 'a', source: { kind: 'volume', volumeId: 'AAAA-1111' }, summary: { files: 3, size: 30 }, addedAt: 10 }),
    '/ufs/2025/ufs-b.jsonl': JSON.stringify({ kind: 'ufs-bundle', id: 'b', source: { kind: 'local', path: 'D:\\x' }, summary: { files: 4, size: 40 }, addedAt: 20 }),
  };
  let reads = 0;
  const fs = {
    async readdir(path) {
      if (!(path in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return files[path];
    },
    async readFile(path) {
      reads += 1;
      if (!(path in metas)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return metas[path];
    },
  };
  const stats = await loadUfsVolumeStats(fs, { force: true });
  assert.equal(stats.totals.bundles, 2);
  assert.equal(stats.byVolume.get('aaaa-1111').files, 3);
  assert.equal(stats.byDrive.get('d:').files, 4);
  const first = reads;
  const cached = await loadUfsVolumeStats(fs);
  assert.equal(cached.cached, true);
  assert.equal(reads, first, '缓存命中不该再读 bundle 头');
});
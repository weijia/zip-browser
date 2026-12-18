// 磁盘放置器 + 撤副本 / 再平衡单测：只测纯函数与「调用顺序」，不碰真盘。
//
// 这一组要锁住三件事：
// 1. 选盘按剩余空间与水位，不再按 tier.disks 的顺序轮转（G: 被写满那次的原因）；
// 2. 没有容量遥测时退回旧行为（保持顺序、不判死），否则一次拿不到遥测会让整页不可执行；
// 3. 撤副本与迁移的写入顺序：先复制校验并记新账，再删旧文件、记 deleted。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { allowPaths } from '../server/fs-service.js';

import {
  assessDisk,
  capacityOf,
  describeMove,
  describeMoves,
  pickPlacement,
  placementPolicy,
  planRebalance,
  rankDisks,
} from '../web/tier-placement.js';
import { normalizeConfig, diffSpec, composeTierView } from '../web/tier-model.js';
import { runDropCopy, runDropDir, runMigrateCopy, runMigrateDir, copyAbsolutePath, runRetireSource, runRetireDir, runRetireScope, planDirSweeps } from '../web/tier-actions.js';
import { copyInto, buildDestPathFromRel } from '../server/tier-copy.js';

const GiB = 1024 ** 3;

function cfg(disks = {}, tiers = null) {
  return normalizeConfig({
    schemaVersion: 1,
    labels: { ret: { values: ['hard', 'normal'] }, use: { values: ['rare', 'frequent'] } },
    tiers: tiers || [
      { id: 'Hot', disks: ['vol:A401'] },
      { id: 'Archive', offsite: true, disks: ['vol:A47A', 'vol:58D0', 'vol:1EFA'] },
    ],
    disks,
  });
}

/** G: 是老 39 GB 小盘，已用 95.9%；D:/I: 空得多。 */
const HOST = {
  volumes: { D: 'A47A', G: '58D0', I: '1EFA' },
  volumeUsage: {
    D: { sizeBytes: 195 * GiB, freeBytes: 150 * GiB, usedPercent: 0.232 },
    G: { sizeBytes: 39 * GiB, freeBytes: 1.6 * GiB, usedPercent: 0.959 },
    I: { sizeBytes: 488 * GiB, freeBytes: 184 * GiB, usedPercent: 0.622 },
  },
};
/** 仪表盘里传的是「卷号 → 盘符」，方向别反。 */
function letters() {
  return new Map(Object.entries(HOST.volumes).map(([letter, volumeId]) => [volumeId, letter]));
}

test('放置策略：默认 90% 上限、不保留；配置可按盘覆盖', () => {
  const plain = placementPolicy('vol:58D0', cfg());
  assert.equal(plain.maxPercent, 0.9);
  assert.equal(plain.keepFreeBytes, 0);

  const tuned = placementPolicy('vol:58D0', cfg({ 'vol:58D0': { maxPercent: 0.85, keepFreeBytes: 2 * GiB, weight: 0.5 } }));
  assert.equal(tuned.maxPercent, 0.85);
  assert.equal(tuned.keepFreeBytes, 2 * GiB);
  assert.equal(tuned.weight, 0.5);
});

test('容量：按盘符查遥测；没有遥测就是 null，不用 0 冒充', () => {
  const cap = capacityOf('vol:58D0', { letterByVolume: letters(), volumeUsage: HOST.volumeUsage });
  assert.equal(cap.letter, 'G');
  assert.equal(Math.round(cap.freeBytes / GiB), 2);
  const unknown = capacityOf('vol:XX', { letterByVolume: letters(), volumeUsage: HOST.volumeUsage });
  assert.equal(unknown.freeBytes, null);
  assert.equal(unknown.usedPercent, null);
});

test('assessDisk：放得下才算 ok，越水位是 soft，装不下才是硬拒绝', () => {
  const ctx = { letterByVolume: letters(), volumeUsage: HOST.volumeUsage };
  const ok = assessDisk({ diskId: 'vol:A47A', capacity: capacityOf('vol:A47A', ctx), needBytes: 2.3 * GiB, policy: placementPolicy('') });
  assert.equal(ok.ok, true);
  assert.ok(ok.score > 0);

  const soft = assessDisk({ diskId: 'vol:58D0', capacity: capacityOf('vol:58D0', ctx), needBytes: 200 * 1024 ** 2, policy: placementPolicy('') });
  assert.equal(soft.ok, false);
  assert.equal(soft.soft, true);
  assert.match(soft.reason, /上限 90%/);

  const hard = assessDisk({ diskId: 'vol:58D0', capacity: capacityOf('vol:58D0', ctx), needBytes: 5 * GiB, policy: placementPolicy('') });
  assert.equal(hard.ok, false);
  assert.equal(hard.soft, false);
  assert.match(hard.reason, /放不下/);

  const unknown = assessDisk({ diskId: 'vol:XX', capacity: { diskId: 'vol:XX', sizeBytes: null, freeBytes: null }, needBytes: 1 });
  assert.equal(unknown.ok, true);
  assert.equal(unknown.unknown, true);
});

test('rankDisks：满盘排到最后；都没有遥测时保持原顺序（不改变旧行为）', () => {
  const ctx = { needBytes: 1 * GiB, letterByVolume: letters(), volumeUsage: HOST.volumeUsage };
  const ranked = rankDisks(['vol:58D0', 'vol:A47A', 'vol:1EFA'], ctx);
  assert.equal(ranked[0].diskId, 'vol:A47A', '最空的那块排第一');
  assert.equal(ranked.at(-1).diskId, 'vol:58D0', '越水位的排最后');

  const blind = rankDisks(['vol:58D0', 'vol:A47A', 'vol:1EFA'], { needBytes: 1 * GiB });
  assert.deepEqual(blind.map((row) => row.diskId), ['vol:58D0', 'vol:A47A', 'vol:1EFA']);
  assert.ok(blind.every((row) => row.ok && row.unknown));
});

test('pickPlacement：优先正常能放的盘；只剩超水位时给 soft 并说明原因', () => {
  const ctx = { needBytes: 1 * GiB, letterByVolume: letters(), volumeUsage: HOST.volumeUsage };
  assert.equal(pickPlacement(['vol:58D0', 'vol:A47A'], ctx).diskId, 'vol:A47A');

  const onlyFull = pickPlacement(['vol:58D0'], { ...ctx, needBytes: 100 * 1024 ** 2 });
  assert.equal(onlyFull.diskId, 'vol:58D0');
  assert.equal(onlyFull.soft, true);
  assert.match(onlyFull.reason, /没有更合适的盘/);

  const impossible = pickPlacement(['vol:58D0'], { ...ctx, needBytes: 5 * GiB });
  assert.equal(impossible.diskId, '');
  assert.match(impossible.reason, /放不下/);
});

test('diffSpec：不再按 tier.disks 顺序把副本塞进快满的小盘', () => {
  const config = cfg();
  const spec = {
    fileKey: 'vol:A401/x/a.bin',
    name: 'a.bin',
    rel: 'a.bin',
    year: '2026',
    bundleId: 'vol:A401/x',
    hash: 'a'.repeat(64),
    size: 1 * GiB,
    sourceVolumeId: 'A401',
    source: { kind: 'volume', volumeId: 'A401', rel: 'x' },
    copies: [{ tier: 'Archive', count: 2, offsite: true }],
    keep: 'copy',
    encryptPolicy: 'never',
    rulePath: ['test'],
    tags: [],
  };
  const physicalOf = (diskId) => ({ key: `pd:${diskId}`, label: diskId });
  const diff = diffSpec(spec, { byFileKey: new Map() }, config, {
    physicalOf,
    letterByVolume: letters(),
    volumeUsage: HOST.volumeUsage,
  });
  const writes = diff.actions.filter((action) => action.op === 'write');
  assert.equal(writes.length, 2);
  assert.ok(!writes.some((action) => action.diskId === 'vol:58D0'), 'G: 越了水位，不该再被选');
  for (const write of writes) assert.match(write.placementReason, /写完剩/);
});

test('planRebalance：以目录为单位搬，同目录的文件整批走，不会只挑大的', () => {
  const config = cfg();
  const devices = [
    { diskId: 'vol:A47A', letter: 'D', tier: 'Archive', usedPercent: 23.2, sizeBytes: 195 * GiB, freeBytes: 150 * GiB },
    { diskId: 'vol:58D0', letter: 'G', tier: 'Archive', usedPercent: 95.9, sizeBytes: 39 * GiB, freeBytes: 1.6 * GiB },
    { diskId: 'vol:1EFA', letter: 'I', tier: 'Archive', usedPercent: 62.2, sizeBytes: 488 * GiB, freeBytes: 184 * GiB },
  ];
  const records = [
    { fileKey: 'vol:A401/x/a.bin', targetId: 'vol:58D0', remotePath: 'Archive/2026/vol_A401/x/a.bin', size: 2 * GiB, status: 'active', remoteName: 'a.bin', contentHash: 'a'.repeat(64) },
    { fileKey: 'vol:A401/x/b.bin', targetId: 'vol:58D0', remotePath: 'Archive/2026/vol_A401/x/b.bin', size: 1 * GiB, status: 'active', remoteName: 'b.bin', contentHash: 'b'.repeat(64) },
    { fileKey: 'vol:A401/x/c.bin', targetId: 'vol:A47A', remotePath: 'Archive/2026/vol_A401/x/c.bin', size: 1 * GiB, status: 'active', remoteName: 'c.bin', contentHash: 'c'.repeat(64) },
  ];
  const plan = planRebalance({
    devices,
    records,
    policyOf: (diskId) => placementPolicy(diskId, config),
    tierOf: (diskId) => (String(diskId).startsWith('vol:') ? 'Archive' : null),
    physicalKeyOf: (diskId) => `pd:${diskId}`,
    letterByVolume: letters(),
    volumeUsage: HOST.volumeUsage,
  });
  assert.equal(plan.over.length, 1, '只有 G: 越水位');
  assert.equal(plan.over[0].diskId, 'vol:58D0');
  assert.equal(plan.moves.length, 1, '两块文件在同一个目录里 → 一条目录计划');
  const [move] = plan.moves;
  assert.equal(move.dirRel, 'Archive/2026/vol_A401', '滚到「层/年/卷」这一层就停，不再往上变成「整层搬走」');
  assert.equal(move.count, 2);
  assert.deepEqual(move.files.map((file) => file.name).sort(), ['a.bin', 'b.bin']);
  assert.equal(move.totalBytes, 3 * GiB);
  assert.equal(move.fromDiskId, 'vol:58D0');
  assert.notEqual(move.toDiskId, 'vol:58D0');
  assert.ok(['vol:A47A', 'vol:1EFA'].includes(move.toDiskId));
  assert.equal(move.fromLetter, 'G');
  assert.ok(['D', 'I'].includes(move.toLetter));
  assert.ok(plan.totalBytes >= plan.over[0].needBytes);
});

test('planRebalance：整棵目录放不下就拆到子目录，而不是在同一层里只挑几个文件', () => {
  const config = cfg();
  const devices = [
    { diskId: 'vol:A47A', letter: 'D', tier: 'Archive', usedPercent: 62.5, sizeBytes: 4 * GiB, freeBytes: 1.5 * GiB },
    { diskId: 'vol:58D0', letter: 'G', tier: 'Archive', usedPercent: 97, sizeBytes: 39 * GiB, freeBytes: 1 * GiB },
  ];
  const records = [
    { fileKey: 'vol:A401/p/big.bin', targetId: 'vol:58D0', remotePath: 'Archive/2026/vol_A401/p/big.bin', size: 0.9 * GiB, status: 'active' },
    { fileKey: 'vol:A401/p/small.bin', targetId: 'vol:58D0', remotePath: 'Archive/2026/vol_A401/p/small.bin', size: 0.1 * GiB, status: 'active' },
    { fileKey: 'vol:A401/q/one.bin', targetId: 'vol:58D0', remotePath: 'Archive/2026/vol_A401/q/one.bin', size: 0.6 * GiB, status: 'active' },
  ];
  // D: 只剩 1.5 GiB（这一层用遥测算容量，所以连遥测一起给）。
  const volumeUsage = { ...HOST.volumeUsage, D: { sizeBytes: 4 * GiB, freeBytes: 1.5 * GiB, usedPercent: 0.625 } };
  const plan = planRebalance({
    devices,
    records,
    policyOf: (diskId) => placementPolicy(diskId, config),
    tierOf: () => 'Archive',
    physicalKeyOf: (diskId) => `pd:${diskId}`,
    letterByVolume: letters(),
    volumeUsage,
  });
  // 这一卷在这块盘上共 2.1 GiB，D: 只剩 2 GiB → 整棵搬不过去，往下拆成 p（1.7 GiB）与 q（0.4 GiB）。
  for (const move of plan.moves) {
    assert.notEqual(move.dirRel, 'Archive/2026/vol_A401', '整棵放不下就不该报整棵');
    assert.equal(move.count, move.files.length);
    assert.equal(move.totalBytes, move.files.reduce((sum, file) => sum + file.size, 0));
  }
  assert.ok(plan.moves.length >= 1);
  assert.equal(plan.moves[0].dirRel, 'Archive/2026/vol_A401/p', '体积大的子目录先算');
  assert.equal(plan.moves[0].count, 2, '子目录里的两份一起走，不会只挑大的那份');
  assert.equal(plan.moves.at(-1).dirRel, 'Archive/2026/vol_A401/p', 'q 放不下就别硬塞');
});

test('planRebalance：目标盘已经有同一文件的另一份时跳过它（否则两份挤在一块盘上）', () => {
  const config = cfg();
  const devices = [
    { diskId: 'vol:A47A', letter: 'D', tier: 'Archive', usedPercent: 23.2, sizeBytes: 195 * GiB, freeBytes: 150 * GiB },
    { diskId: 'vol:58D0', letter: 'G', tier: 'Archive', usedPercent: 96, sizeBytes: 39 * GiB, freeBytes: 1.5 * GiB },
  ];
  const records = [
    { fileKey: 'vol:A401/x/a.bin', targetId: 'vol:58D0', remotePath: 'Archive/a.bin', size: 2 * GiB, status: 'active' },
    { fileKey: 'vol:A401/x/a.bin', targetId: 'vol:A47A', remotePath: 'Archive/a.bin', size: 2 * GiB, status: 'active' },
  ];
  const plan = planRebalance({
    devices,
    records,
    policyOf: (diskId) => placementPolicy(diskId, config),
    tierOf: () => 'Archive',
    physicalKeyOf: (diskId) => `pd:${diskId}`,
    letterByVolume: letters(),
    volumeUsage: HOST.volumeUsage,
  });
  assert.equal(plan.moves.length, 0, 'D: 上已经有这一份，搬过去没有意义');
});

// ---- 撤副本 / 迁移：写入顺序 ----

function fakeConnected() {
  const writes = [];
  return {
    writes,
    connected: {
      fp: {
        mkdir: async () => {},
        writeFile: async (path, text) => { writes.push({ path, doc: JSON.parse(text) }); },
      },
      pathFor: (rel) => `/${rel}`,
    },
  };
}

function fakeApi(routes) {
  const calls = [];
  return {
    calls,
    api: async (url, options = {}) => {
      calls.push({ url, body: options.body ? JSON.parse(options.body) : null });
      const handler = routes[url];
      if (!handler) throw new Error(`unexpected api ${url}`);
      return typeof handler === 'function' ? handler(calls.at(-1).body) : handler;
    },
  };
}

test('runDropCopy：先删文件再写 deleted 记录；回收站失败就不动账本', async () => {
  const { writes, connected } = fakeConnected();
  const record = {
    fileKey: 'vol:A401/x/a.bin',
    targetId: 'vol:58D0',
    remotePath: 'Archive/2026/vol_A401/x/a.bin',
    contentHash: 'a'.repeat(64),
    size: 100,
    remoteName: 'a.bin',
    targetKind: 'volume',
  };
  const okRoutes = fakeApi({
    '/api/fs/allow': {},
    '/api/trash': { ok: true, trashed: 1, results: [{ path: 'G:\\ufs\\Archive\\2026\\vol_A401\\x\\a.bin', ok: true }] },
  });
  const ok = await runDropCopy({ record, letter: 'G' }, { api: okRoutes.api, connected });
  assert.equal(ok.ok, true);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].doc.records[0].status, 'deleted');
  assert.equal(writes[0].doc.records[0].targetId, 'vol:58D0');

  const badRoutes = fakeApi({
    '/api/fs/allow': {},
    '/api/trash': { ok: false, trashed: 0, results: [{ path: 'x', ok: false, error: '回收站拒收：目标卷回收站容量不足' }] },
  });
  const fresh = fakeConnected();
  const bad = await runDropCopy({ record, letter: 'G' }, { api: badRoutes.api, connected: fresh.connected });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /回收站拒收/);
  assert.equal(fresh.writes.length, 0, '删失败时不能写 deleted，否则账本说没、文件还在');
});

test('runMigrateCopy：复制成功 → 记新盘 active → 删旧盘 → 记旧盘 deleted', async () => {
  const { writes, connected } = fakeConnected();
  const move = {
    fileKey: 'vol:A401/x/a.bin',
    name: 'a.bin',
    size: 2 * GiB,
    remotePath: 'Archive/2026/vol_A401/x/a.bin',
    fromDiskId: 'vol:58D0',
    fromLetter: 'G',
    toDiskId: 'vol:1EFA',
    toLetter: 'I',
    contentHash: 'a'.repeat(64),
  };
  const { api, calls } = fakeApi({
    '/api/fs/allow': {},
    '/api/tier/copy': { ok: true, action: 'copied', destRel: move.remotePath, size: move.size, hash: move.contentHash },
    '/api/trash': { ok: true, trashed: 1, results: [{ path: 'G:\\ufs\\Archive\\2026\\vol_A401\\x\\a.bin', ok: true }] },
  });
  const result = await runMigrateCopy(move, { api, connected });
  assert.equal(result.ok, true);

  const copyCall = calls.find((call) => call.url === '/api/tier/copy');
  assert.equal(copyCall.body.destRoot, 'I:\\ufs');
  assert.equal(copyCall.body.destRel, move.remotePath, '落点相对路径必须原样保留');
  assert.ok(copyCall.body.sourcePath.endsWith('G:\\ufs\\Archive\\2026\\vol_A401\\x\\a.bin'));

  const trashIndex = calls.findIndex((call) => call.url === '/api/trash');
  const copyIndex = calls.findIndex((call) => call.url === '/api/tier/copy');
  assert.ok(copyIndex < trashIndex, '必须先复制成功，才允许删旧文件');

  assert.equal(writes.length, 2);
  assert.equal(writes[0].doc.records[0].status, 'active');
  assert.equal(writes[0].doc.records[0].targetId, 'vol:1EFA');
  assert.equal(writes[1].doc.records[0].status, 'deleted');
  assert.equal(writes[1].doc.records[0].targetId, 'vol:58D0');
});

test('runMigrateCopy：复制失败时既不动旧文件也不记账', async () => {
  const { writes, connected } = fakeConnected();
  const { api, calls } = fakeApi({
    '/api/fs/allow': {},
    '/api/tier/copy': { ok: false, action: 'copy-failed', reason: '磁盘已满' },
  });
  const result = await runMigrateCopy({
    fileKey: 'vol:A401/x/a.bin',
    remotePath: 'Archive/a.bin',
    fromDiskId: 'vol:58D0',
    fromLetter: 'G',
    toDiskId: 'vol:1EFA',
    toLetter: 'I',
    contentHash: 'a'.repeat(64),
  }, { api, connected });
  assert.equal(result.ok, false);
  assert.match(result.message, /磁盘已满/);
  assert.ok(!calls.some((call) => call.url === '/api/trash'));
  assert.equal(writes.length, 0);
});

test('runMigrateDir：一个目录只发一次 copy-batch；先记账新盘，再删旧、记 deleted', async () => {
  const { writes, connected } = fakeConnected();
  const files = [
    { fileKey: 'vol:A401/x/p/a.bin', remotePath: 'Archive/x/p/a.bin', name: 'a.bin', size: 120, contentHash: 'a'.repeat(64) },
    { fileKey: 'vol:A401/x/p/b.bin', remotePath: 'Archive/x/p/b.bin', name: 'b.bin', size: 80, contentHash: 'b'.repeat(64) },
  ];
  const { api, calls } = fakeApi({
    '/api/fs/allow': {},
    '/api/tier/copy-batch': (body) => ({
      ok: true,
      total: body.items.length,
      copied: body.items.length,
      existed: 0,
      failed: 0,
      results: body.items.map((item) => ({ ok: true, action: 'copied', destRel: item.destRel, size: 100, hash: 'c'.repeat(64) })),
    }),
    '/api/trash': (body) => ({ ok: true, trashed: body.paths.length, results: body.paths.map((path) => ({ path, ok: true })) }),
  });
  const result = await runMigrateDir({
    dirRel: 'Archive/x/p',
    fromDiskId: 'vol:58D0',
    fromLetter: 'G',
    toDiskId: 'vol:1EFA',
    toLetter: 'I',
    totalBytes: 200,
    files,
  }, { api, connected });
  assert.equal(result.ok, true);

  const batches = calls.filter((call) => call.url === '/api/tier/copy-batch');
  assert.equal(batches.length, 1, '整个目录一次请求，不是逐文件');
  assert.equal(calls.filter((call) => call.url === '/api/tier/copy').length, 0);
  assert.equal(batches[0].body.destRoot, 'I:\\ufs');
  assert.equal(batches[0].body.items.length, 2);
  assert.ok(batches[0].body.items.every((item) => item.destRel.startsWith('Archive/x/p/')));

  const batchIndex = calls.findIndex((call) => call.url === '/api/tier/copy-batch');
  const trashIndex = calls.findIndex((call) => call.url === '/api/trash');
  assert.ok(batchIndex < trashIndex, '必须先复制成功，才允许删旧文件');

  assert.equal(writes.length, 2, '一片记新盘、一片记旧盘');
  assert.equal(writes[0].doc.records.length, 2);
  assert.ok(writes[0].doc.records.every((record) => record.status === 'active' && record.targetId === 'vol:1EFA'));
  assert.equal(writes[1].doc.records.length, 2);
  assert.ok(writes[1].doc.records.every((record) => record.status === 'deleted' && record.targetId === 'vol:58D0'));
});

test('runMigrateDir：目录里有一份复制失败，就一个旧文件都不删（只把成功的记成 active）', async () => {
  const { writes, connected } = fakeConnected();
  const files = [
    { fileKey: 'vol:A401/x/p/a.bin', remotePath: 'Archive/x/p/a.bin', name: 'a.bin', size: 120, contentHash: 'a'.repeat(64) },
    { fileKey: 'vol:A401/x/p/b.bin', remotePath: 'Archive/x/p/b.bin', name: 'b.bin', size: 80, contentHash: 'b'.repeat(64) },
  ];
  const { api, calls } = fakeApi({
    '/api/fs/allow': {},
    '/api/tier/copy-batch': (body) => ({
      ok: false,
      total: body.items.length,
      copied: 1,
      failed: 1,
      results: [
        { ok: true, action: 'copied', destRel: body.items[0].destRel, size: 120, hash: 'a'.repeat(64) },
        { ok: false, action: 'copy-failed', reason: '磁盘已满' },
      ],
    }),
  });
  const result = await runMigrateDir({
    dirRel: 'Archive/x/p',
    fromDiskId: 'vol:58D0',
    fromLetter: 'G',
    toDiskId: 'vol:1EFA',
    toLetter: 'I',
    files,
  }, { api, connected });
  assert.equal(result.ok, false);
  assert.match(result.message, /1\/2 份已复制/);
  assert.match(result.message, /磁盘已满/);
  assert.ok(!calls.some((call) => call.url === '/api/trash'), '整目录没搬完就不删旧文件');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].doc.records.length, 1);
  assert.equal(writes[0].doc.records[0].status, 'active');
  assert.equal(writes[0].doc.records[0].targetId, 'vol:1EFA');
});

test('runDropDir：整目录进回收站，成功几份记几条 deleted', async () => {
  const { writes, connected } = fakeConnected();
  const files = [
    { fileKey: 'vol:A401/x/p/a.bin', remotePath: 'Archive/x/p/a.bin', name: 'a.bin', size: 120, contentHash: 'a'.repeat(64) },
    { fileKey: 'vol:A401/x/p/b.bin', remotePath: 'Archive/x/p/b.bin', name: 'b.bin', size: 80, contentHash: 'b'.repeat(64) },
  ];
  const { api, calls } = fakeApi({
    '/api/fs/allow': {},
    '/api/trash': (body) => ({
      ok: true,
      trashed: body.paths.length,
      results: body.paths.map((path) => ({ path, ok: true })),
    }),
  });
  const result = await runDropDir({
    dirRel: 'Archive/x/p',
    fromDiskId: 'vol:58D0',
    fromLetter: 'G',
    files,
  }, { api, connected });
  assert.equal(result.ok, true);
  const trashCalls = calls.filter((call) => call.url === '/api/trash');
  assert.equal(trashCalls.length, 1);
  assert.equal(trashCalls[0].body.dir, 'G:\\ufs\\Archive\\x\\p');
  assert.equal(trashCalls[0].body.paths.length, 2);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].doc.records.length, 2);
  assert.ok(writes[0].doc.records.every((record) => record.status === 'deleted' && record.targetId === 'vol:58D0'));
});

test('runDropDir：回收站一项都没接受时不动账本', async () => {
  const { writes, connected } = fakeConnected();
  const files = [{ fileKey: 'vol:A401/x/p/a.bin', remotePath: 'Archive/x/p/a.bin', name: 'a.bin', size: 120, contentHash: 'a'.repeat(64) }];
  const { api } = fakeApi({
    '/api/fs/allow': {},
    '/api/trash': { ok: false, trashed: 0, results: [{ path: 'x', ok: false, error: '回收站拒收：目标卷回收站容量不足' }] },
  });
  const result = await runDropDir({ dirRel: 'Archive/x/p', fromDiskId: 'vol:58D0', fromLetter: 'G', files }, { api, connected });
  assert.equal(result.ok, false);
  assert.match(result.message, /回收站拒收/);
  assert.equal(writes.length, 0);
});

test('copyAbsolutePath 与 destRel 定址：同一 remotePath 换盘，路径形状不变', () => {
  assert.equal(
    copyAbsolutePath('G', 'Archive/2026/vol_A401/x/a b.bin'),
    'G:\\ufs\\Archive\\2026\\vol_A401\\x\\a b.bin',
  );
  const dest = buildDestPathFromRel({ destRoot: 'I:\\ufs', destRel: 'Archive/2026/vol_A401/x/a.bin' });
  assert.equal(dest.endsWith('I:\\ufs\\Archive\\2026\\vol_A401\\x\\a.bin'), true);
  assert.throws(() => buildDestPathFromRel({ destRoot: 'I:\\ufs', destRel: '../escape.bin' }), /非法路径段/);
});

test('copyInto 支持 destRel：落点相对路径原样使用，不按 tier/year/bundleId 重算', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipb-destrel-'));
  const src = path.join(root, 'src', 'a.bin');
  await fs.mkdir(path.dirname(src), { recursive: true });
  await fs.writeFile(src, 'hello destRel');
  await allowPaths([root]);

  const destRoot = path.join(root, 'I');
  const rel = 'Archive/2026/vol_A401/x/a.bin';
  const result = await copyInto({ sourcePath: src, destRoot, destRel: rel });
  assert.equal(result.ok, true);
  assert.equal(result.action, 'copied');
  assert.equal(result.destRel, rel);
  assert.equal(result.destPath, path.join(destRoot, 'Archive', '2026', 'vol_A401', 'x', 'a.bin'));
  assert.equal(await fs.readFile(result.destPath, 'utf8'), 'hello destRel');

  // 同一份再跑一次：幂等认作 exists，不会报冲突。
  const again = await copyInto({ sourcePath: src, destRoot, destRel: rel });
  assert.equal(again.action, 'exists');

  // 落点带 .. 或盘符必须 400，不能借 destRel 写到 destRoot 外面去。
  await assert.rejects(() => copyInto({ sourcePath: src, destRoot, destRel: '../escape.bin' }), /非法路径段/);
  await assert.rejects(() => copyInto({ sourcePath: src, destRoot, destRel: 'C:/Windows/x.bin' }), /相对路径/);
  await fs.rm(root, { recursive: true, force: true });
});
// —— 副本目标的兜底清单 ——
// 「搬完看不见」的真实成因之一是：新建的目标目录不在 copies/ 的列表里。
// 配置里已经点名的盘必须能补进读取清单（顺序无关、去重、非法值忽略）。
test('copyTargetsOfConfig：层的挂盘 + 磁盘字典的键都要补进副本读取清单', async () => {
  const { copyTargetsOfConfig } = await import('../web/tier-model.js');
  const targets = copyTargetsOfConfig({
    tiers: [
      { id: 'Hot', disks: ['vol:A401-6B8F'] },
      { id: 'Archive', disks: ['vol:A47A-8033', 'vol:58D0-CCB4', 'vol:A47A-8033'] },
      { id: 'Cold', disks: [] },
      { id: 'Broken' },
    ],
    disks: { 'vol:1EFA-B734': { maxPercent: 0.9 } },
  });
  assert.deepEqual([...targets].sort(), ['vol:1EFA-B734', 'vol:A401-6B8F', 'vol:A47A-8033', 'vol:58D0-CCB4'].sort());
  assert.deepEqual(copyTargetsOfConfig(null), []);
});

// —— 满盘但没登记进任何层 ——
// 真实事故：G: 已用 95.9%，却不在任何 tier 的 disks 里，于是「磁盘均衡」整个区块只有 C: 一行。
// 这类盘必须单独成行：既不能被当成「无可搬项」，也不能被搬到另一块同样没归属的盘上。
test('planRebalance：没登记进层的满盘单独成行，只给「撤」不给「搬」', async () => {
  const { planRebalance } = await import('../web/tier-placement.js');
  const record = (targetId, remotePath, size = 1024) => ({
    fileKey: `vol:f1/${remotePath}`, targetId, status: 'active', remotePath, size,
  });
  const plan = planRebalance({
    devices: [
      { diskId: 'vol:vd', letter: 'D', usedPercent: 23.2, sizeBytes: 195 * 1024 ** 3, freeBytes: 150 * 1024 ** 3 },
    ],
    // G: 既不是任何层里的盘，也没人认领它上面的副本。
    unassigned: [
      { diskId: 'vol:vg', letter: 'G', usedPercent: 95.9, sizeBytes: 39 * 1024 ** 3, freeBytes: 1.6 * 1024 ** 3 },
      { diskId: 'vol:vf', letter: 'F', usedPercent: 49.2, sizeBytes: 39 * 1024 ** 3, freeBytes: 19 * 1024 ** 3 },
    ],
    records: [
      record('vol:vg', 'ufs/Archive/2026/vol_a/x/a.bin'),
      record('vol:vg', 'ufs/Archive/2026/vol_a/x/b.bin'),
    ],
    tierOf: (diskId) => (diskId === 'vol:vd' ? 'Archive' : null),
    physicalKeyOf: (diskId) => diskId,
    letterByVolume: new Map([['vd', 'D'], ['vg', 'G'], ['vf', 'F']]),
    volumeUsage: {
      D: { usedPercent: 0.232, sizeBytes: 195 * 1024 ** 3, freeBytes: 150 * 1024 ** 3 },
      G: { usedPercent: 0.959, sizeBytes: 39 * 1024 ** 3, freeBytes: 1.6 * 1024 ** 3 },
      F: { usedPercent: 0.492, sizeBytes: 39 * 1024 ** 3, freeBytes: 19 * 1024 ** 3 },
    },
  });
  const g = plan.over.find((row) => row.diskId === 'vol:vg');
  assert.ok(g, 'G 必须在 over 里');
  assert.equal(g.unassigned, true);
  assert.equal(g.heldFiles, 2);
  assert.equal(plan.over.some((row) => row.diskId === 'vol:vf'), false, '没超水位的未登记盘不该冒出来');
  // 一条「搬」都不许有：没有层就没有目标盘。
  assert.equal(plan.moves.filter((move) => !move.dropOnly).length, 0);
  const drops = plan.moves.filter((move) => move.fromDiskId === 'vol:vg');
  assert.equal(drops.length, 1, '父子目录不该重复列成两个要撤的目录');
  assert.equal(drops[0].dirRel, 'ufs/Archive/2026');
  assert.equal(drops[0].count, 2);
  assert.equal(drops[0].toDiskId, '');
  // 「可腾」把撤掉的份也算进去：撤完这块盘确实松了 2 KiB，只是哪儿都没多一份。
  assert.equal(plan.totalBytes, 2048);
});


// 点下去之前得能看清「搬哪一个目录、从哪到哪、里面是什么」——
// 之前确认框只有一句「撤掉目录 vol_xxx（3 份）」，用户在弹窗里根本对不上是哪个目录。
test('搬/撤的确认明细：写出两头绝对路径、份数体积和目录里的文件', () => {
  const move = {
    dirRel: 'Archive/2026/vol_A401-6B8F',
    fromDiskId: 'vol:58D0-CCB4',
    fromLetter: 'G',
    toDiskId: 'vol:1EFA-B734',
    toLetter: 'I',
    dropOnly: false,
    totalBytes: 2490663932,
    count: 3,
    files: [
      { remotePath: 'Archive/2026/vol_A401-6B8F/Users/vivia/Documents/WIN系统专用/WIN安装教程.doc', name: 'WIN安装教程.doc', size: 1635328 },
      { remotePath: 'Archive/2026/vol_A401-6B8F/Users/vivia/Documents/WIN系统专用/2019版本/通用安装教程.mp4', name: '通用安装教程.mp4', size: 69553843 },
      { remotePath: 'Archive/2026/vol_A401-6B8F/Users/vivia/Documents/WIN系统专用/2021版本/PS 2021.zip', name: 'PS 2021.zip', size: 2419474761 },
    ],
  };
  const text = describeMove(move);
  const lines = text.split('\n');
  assert.match(lines[0], /vol_A401-6B8F/, '第一行要点名目录');
  assert.match(lines[0], /3 份/);
  assert.match(lines[0], /2\.32 GiB/);
  assert.ok(lines.includes('从：G:\\ufs\\Archive\\2026\\vol_A401-6B8F'), text);
  assert.ok(lines.includes('到：I:\\ufs\\Archive\\2026\\vol_A401-6B8F'), text);
  assert.ok(text.includes('Users\\vivia\\Documents\\WIN系统专用\\2019版本\\通用安装教程.mp4'), '文件名要按目录内相对路径列出来');
  assert.ok(text.includes('66.3 MiB'), '每份都带体积');
});

test('撤的确认明细只写被删的那一头，不编一个落点出来', () => {
  const move = {
    dirRel: 'Archive/2026/vol_A401-6B8F',
    fromDiskId: 'vol:58D0-CCB4',
    fromLetter: 'G',
    toLetter: '',
    toDiskId: '',
    dropOnly: true,
    totalBytes: 2048,
    files: [{ remotePath: 'Archive/2026/vol_A401-6B8F/a.bin', name: 'a.bin', size: 2048 }],
  };
  const lines = describeMove(move).split('\n');
  assert.match(lines[0], /只撤/);
  assert.equal(lines[1], '删：G:\\ufs\\Archive\\2026\\vol_A401-6B8F');
  assert.equal(lines.some((line) => line.startsWith('到：')), false, '没有落点就不许出现「到：」');
});

test('取消节点/细节太多时截断，不把确认框撑成一屏', () => {
  const files = Array.from({ length: 12 }, (_, i) => ({
    remotePath: `Cold/2026/vol_V/f${i}.bin`,
    name: `f${i}.bin`,
    size: 1024 * (i + 1),
  }));
  const move = { dirRel: 'Cold/2026/vol_V', fromLetter: 'E', toLetter: 'I', files, totalBytes: 12 * 1024 };
  const text = describeMove(move, { maxFiles: 3 });
  assert.equal(text.split('\n').filter((line) => line.startsWith('  · ')).length, 3);
  assert.ok(text.includes('…还有 9 份'), text);
  // 盘级确认：一个目录一行，超过上限写「还有 N 个目录」。
  const many = Array.from({ length: 8 }, (_, i) => ({ ...move, dirRel: `Cold/2026/vol_V${i}` }));
  const summary = describeMoves(many, { maxDirs: 5 }).split('\n');
  assert.equal(summary.length, 6);
  assert.equal(summary.at(-1), '…还有 3 个目录');
  assert.match(summary[0], /E: → I:/);
});

test('同一份计划点「撤」时只看被删的那一头，不把计划里的落点写成「到：」', () => {
  const move = {
    dirRel: 'Archive/2026/vol_A401-6B8F',
    fromLetter: 'G',
    toLetter: 'E',
    dropOnly: false,
    files: [{ remotePath: 'Archive/2026/vol_A401-6B8F/a.bin', name: 'a.bin', size: 2048 }],
    totalBytes: 2048,
  };
  const asMove = describeMove(move).split('\n');
  assert.ok(asMove.includes('到：E:\\ufs\\Archive\\2026\\vol_A401-6B8F'), '搬的时候要写落点');
  const asDrop = describeMove(move, { asDrop: true }).split('\n');
  assert.match(asDrop[0], /只撤/);
  assert.equal(asDrop.some((line) => line.startsWith('到：')), false, '撤的时候不能说会搬到 E:');
  assert.equal(describeMoves([move], { asDrop: true }), '· Archive/2026/vol_A401-6B8F　1 份 · 2 KiB　G: 上只撤');
});

test('runDropCopy：删完文件顺手清镜像空目录，候选从深到浅且只碰 ufs', async () => {
  const { connected } = fakeConnected();
  const record = {
    fileKey: 'vol:A401/x/a.bin',
    targetId: 'vol:58D0',
    remotePath: 'Archive/2026/vol_A401/x/a.bin',
    contentHash: 'a'.repeat(64),
    size: 100,
    remoteName: 'a.bin',
    targetKind: 'volume',
  };
  const { api, calls } = fakeApi({
    '/api/fs/allow': {},
    '/api/trash': { ok: true, trashed: 1, results: [{ path: 'G:\\ufs\\Archive\\2026\\vol_A401\\x\\a.bin', ok: true }] },
    '/api/rmdir-empty': { ok: true, removed: [], kept: [] },
  });
  const result = await runDropCopy({ record, letter: 'G' }, { api, connected });
  assert.equal(result.ok, true);

  const prune = calls.find((call) => call.url === '/api/rmdir-empty');
  assert.ok(prune, '删完要把变空的镜像目录收掉');
  assert.equal(prune.body.paths[0], 'G:\\ufs\\Archive\\2026\\vol_A401\\x', '最深的父目录排第一');
  assert.equal(prune.body.paths.at(-1), 'G:\\ufs\\Archive\\2026', '最深只到 <层>/<年>，层根与 ufs 根不动');
  assert.ok(prune.body.paths.every((p) => p.startsWith('G:\\ufs\\')), '只碰落点树');
  // 清目录失败不能反过来把这次撤除判成失败。
  const failing = fakeApi({
    '/api/fs/allow': {},
    '/api/trash': { ok: true, trashed: 1, results: [{ path: 'x', ok: true }] },
    '/api/rmdir-empty': () => { throw new Error('清目录炸了'); },
  });
  const fresh = fakeConnected();
  const stillOk = await runDropCopy({ record, letter: 'G' }, { api: failing.api, connected: fresh.connected });
  assert.equal(stillOk.ok, true, '清目录只是收尾，不能影响撤除结果');
  assert.equal(fresh.writes.length, 1);
});

test('runRetireSource：只动源文件，进回收站；失败就报错不硬来', async () => {
  const { api, calls } = fakeApi({
    '/api/fs/allow': {},
    '/api/trash': { ok: true, trashed: 1, results: [{ path: 'C:\\Users\\vivia\\a.txt', ok: true }] },
  });
  const ok = await runRetireSource({ item: { path: 'C:\\Users\\vivia\\a.txt', letter: 'C', name: 'a.txt', size: 100 } }, { api });
  assert.equal(ok.ok, true);
  const trash = calls.find((call) => call.url === '/api/trash');
  assert.deepEqual(trash.body.paths, ['C:\\Users\\vivia\\a.txt'], '只退役这一个源文件');
  assert.equal(trash.body.dir, 'C:\\Users\\vivia', '按父目录删，回收站接口只收直接子项');
  assert.ok(!calls.some((call) => call.url === '/api/rmdir-empty'), '源不在 ufs 落点树里，不该去清落点目录');

  const failing = fakeApi({
    '/api/fs/allow': {},
    '/api/trash': { ok: false, trashed: 0, results: [{ path: 'x', ok: false, error: '回收站拒收：目标卷回收站容量不足' }] },
  });
  const bad = await runRetireSource({ item: { path: 'C:\\Users\\vivia\\a.txt', letter: 'C', name: 'a.txt' } }, { api: failing.api });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /回收站拒收/);
});

test('runRetireDir：按父目录分次送回收站，全部成功再自底向上清空壳', async () => {
  const root = 'C:\\Users\\vivia\\Docs';
  const rows = [
    { path: `${root}\\a.txt`, retirable: true, hashOk: true },
    { path: `${root}\\2019\\b.txt`, retirable: true, hashOk: true },
  ];
  const { api, calls } = fakeApi({
    '/api/fs/allow': {},
    '/api/trash': (body) => ({ ok: true, trashed: body.paths.length, results: body.paths.map((p) => ({ path: p, ok: true })) }),
    '/api/rmdir-empty': { ok: true, removed: [`${root}\\2019`, root], kept: [] },
  });
  const result = await runRetireDir({ dir: root, rows }, { api });
  assert.equal(result.ok, true);
  assert.equal(result.trashed, 2);
  const trashes = calls.filter((call) => call.url === '/api/trash');
  assert.equal(trashes.length, 2, '不同父目录分开送，回收站接口只收同一目录下的直接子项');
  assert.deepEqual(trashes.map((call) => call.body.dir).sort(), [root, `${root}\\2019`].sort());
  assert.deepEqual(trashes.flatMap((call) => call.body.paths).sort(), [`${root}\\2019\\b.txt`, `${root}\\a.txt`].sort());
  const rmdir = calls.find((call) => call.url === '/api/rmdir-empty');
  assert.deepEqual(rmdir.body.paths, [`${root}\\2019`, root], '深的先删，根最后；根以上不碰');
  assert.ok(calls.indexOf(rmdir) > calls.lastIndexOf(trashes.at(-1)), '先删完文件再清目录');
});

test('runRetireDir：一组失败就停在那组，不继续删、也不清目录', async () => {
  const root = 'C:\\Users\\vivia\\Docs';
  const rows = [
    { path: `${root}\\a.txt`, retirable: true, hashOk: true },
    { path: `${root}\\2019\\b.txt`, retirable: true, hashOk: true },
  ];
  const { api, calls } = fakeApi({
    '/api/fs/allow': {},
    '/api/trash': (body) => ({ ok: false, trashed: 0, results: body.paths.map((p) => ({ path: p, ok: false, error: '回收站拒收：目标卷回收站容量不足' })) }),
  });
  const messages = [];
  const bad = await runRetireDir({ dir: root, rows }, { api, status: (text, isBad) => messages.push({ text, isBad }) });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /回收站拒收/);
  assert.equal(calls.filter((call) => call.url === '/api/trash').length, 1, '第一组失败就停');
  assert.ok(!calls.some((call) => call.url === '/api/rmdir-empty'), '还没删完就不许动目录');
  assert.equal(messages.at(-1)?.isBad, true);
});

test('runRetireDir：不可点的行不送，缺路径直接报错', async () => {
  const root = 'C:\\Users\\vivia\\Docs';
  const { api, calls } = fakeApi({
    '/api/fs/allow': {},
    '/api/trash': (body) => ({ ok: true, trashed: body.paths.length, results: body.paths.map((p) => ({ path: p, ok: true })) }),
    '/api/rmdir-empty': { ok: true, removed: [], kept: [] },
  });
  const result = await runRetireDir({
    dir: root,
    rows: [
      { path: `${root}\\a.txt`, retirable: true, hashOk: true },
      { path: `${root}\\b.txt`, retirable: false, hashOk: false },
    ],
  }, { api });
  assert.equal(result.ok, true);
  assert.equal(result.trashed, 1);
  const trashes = calls.filter((call) => call.url === '/api/trash');
  assert.deepEqual(trashes[0].body.paths, [`${root}\\a.txt`], '没核过的行不跟着整棵一起删');

  await assert.rejects(() => runRetireDir({ dir: root, rows: [] }, { api }), /没有可退役的文件/);
});

test('runRetireDir：一个目录里超过 10 个文件，按 10 个一片送回收站，不是整组塞过去', async () => {
  const root = 'C:\\Users\\vivia\\Docs';
  const rows = Array.from({ length: 15 }, (_, i) => ({ path: `${root}\\f${i}.txt`, retirable: true, hashOk: true }));
  const { api, calls } = fakeApi({
    '/api/fs/allow': {},
    '/api/trash': (body) => ({ ok: true, trashed: body.paths.length, results: body.paths.map((p) => ({ path: p, ok: true })) }),
    '/api/rmdir-empty': { ok: true, removed: [root], kept: [] },
  });
  const result = await runRetireDir({ dir: root, rows }, { api });
  assert.equal(result.ok, true);
  assert.equal(result.trashed, 15);
  const trashes = calls.filter((call) => call.url === '/api/trash');
  assert.deepEqual(trashes.map((call) => call.body.paths.length), [10, 5], '回收站接口一次最多 10 项，客户端自己分片');
  assert.deepEqual(trashes.map((call) => call.body.dir), [root, root]);
  assert.equal(new Set(trashes.flatMap((call) => call.body.paths)).size, 15, '一片不重不漏');
  const rmdir = calls.find((call) => call.url === '/api/rmdir-empty');
  assert.deepEqual(rmdir.body.paths, [root], '全部送完才清空壳');
});

test('runRetireDir：分片里第二片失败，停在那一片并说出已经删掉几个', async () => {
  const root = 'C:\\Users\\vivia\\Docs';
  const rows = Array.from({ length: 12 }, (_, i) => ({ path: `${root}\\f${i}.txt`, retirable: true, hashOk: true }));
  let n = 0;
  const { api, calls } = fakeApi({
    '/api/fs/allow': {},
    '/api/trash': (body) => {
      n += 1;
      if (n === 1) return { ok: true, trashed: body.paths.length, results: body.paths.map((p) => ({ path: p, ok: true })) };
      return { ok: false, trashed: 0, results: body.paths.map((p) => ({ path: p, ok: false, error: '回收站拒收：目标卷回收站容量不足' })) };
    },
    '/api/rmdir-empty': { ok: true, removed: [], kept: [] },
  });
  const bad = await runRetireDir({ dir: root, rows }, { api });
  assert.equal(bad.ok, false);
  assert.equal(bad.trashed, 10, '第一片已经删掉的要如实算进来');
  assert.match(bad.message, /回收站拒收/);
  assert.match(bad.message, /，第 2 片/, '要说是哪一片停的，不然看不出退到哪儿了');
  assert.equal(calls.filter((call) => call.url === '/api/trash').length, 2, '失败片之后不再继续');
  assert.ok(!calls.some((call) => call.url === '/api/rmdir-empty'), '没删完就不许清目录');
});

test('runRetireDir：清单里已经不在的文件跳过，不拖累同一片的其他文件', async () => {
  const root = 'C:\\Users\\vivia\\Docs';
  const rows = Array.from({ length: 12 }, (_, i) => ({ path: `${root}\\f${i}.txt`, retirable: true, hashOk: true }));
  const gone = `${root}\\f3.txt`;
  const { api, calls } = fakeApi({
    '/api/fs/allow': {},
    '/api/trash': (body) => {
      const hit = body.paths.find((p) => p === gone);
      if (hit) {
        const error = new Error(`文件不存在：${hit}`);
        error.status = 404;
        throw error;
      }
      return { ok: true, trashed: body.paths.length, results: body.paths.map((p) => ({ path: p, ok: true })) };
    },
    '/api/rmdir-empty': { ok: true, removed: [root], kept: [] },
  });
  const result = await runRetireDir({ dir: root, rows }, { api });
  assert.equal(result.ok, true, '少一个已经不在的，不该把整棵判失败');
  assert.equal(result.trashed, 11);
  assert.equal(result.skipped, 1);
  assert.match(result.message, /已经不在/);
  const trashes = calls.filter((call) => call.url === '/api/trash');
  assert.equal(trashes.filter((call) => call.body.paths.includes(gone)).length, 1, '只有发现它不在的那一次带过它，之后不再送');
  assert.ok(!trashes.at(-1).body.paths.includes(gone));
  assert.equal(new Set(trashes.flatMap((call) => call.body.paths).filter((p) => p !== gone)).size, 11, '其余 11 个一个不少');
});

test('runRetireDir：同一路径在清单里重复出现，只送一次', async () => {
  const root = 'C:\\Users\\vivia\\Docs';
  const rows = [
    { path: `${root}\\a.txt`, retirable: true, hashOk: true },
    { path: `${root}\\a.txt`, retirable: true, hashOk: true },
  ];
  const { api, calls } = fakeApi({
    '/api/fs/allow': {},
    '/api/trash': (body) => ({ ok: true, trashed: body.paths.length, results: body.paths.map((p) => ({ path: p, ok: true })) }),
    '/api/rmdir-empty': { ok: true, removed: [], kept: [] },
  });
  const result = await runRetireDir({ dir: root, rows }, { api });
  assert.equal(result.ok, true);
  assert.equal(result.trashed, 1);
  const trashes = calls.filter((call) => call.url === '/api/trash');
  assert.deepEqual(trashes[0].body.paths, [`${root}\\a.txt`]);
});

test('planDirSweeps：整棵都在清单里的目录取最靠上的那几个，混进一个不退的文件就整条路上都不能整棵送', () => {
  const root = 'C:\\Users\\vivia\\Docs';
  const files = [
    `${root}\\a\\x.txt`,
    `${root}\\a\\y.txt`,
    `${root}\\a\\deep\\z.txt`,
    `${root}\\b\\keep.bin`,
  ];
  const dirs = [root, `${root}\\a`, `${root}\\a\\deep`, `${root}\\b`];
  const plan = planDirSweeps({
    root,
    files,
    dirs,
    retire: [`${root}\\a\\x.txt`, `${root}\\a\\y.txt`, `${root}\\a\\deep\\z.txt`, `${root}\\b\\keep.bin`],
  });
  assert.deepEqual(plan.sweeps.map((item) => item.dir), [root], '整棵树都是要退的，就只送根这一棵');
  assert.equal(plan.sweeps[0].files.length, 4);
  assert.deepEqual(plan.keep, []);

  const partial = planDirSweeps({
    root,
    files,
    dirs,
    retire: [`${root}\\a\\x.txt`, `${root}\\a\\y.txt`, `${root}\\a\\deep\\z.txt`],
  });
  assert.deepEqual(partial.keep, [`${root}\\b\\keep.bin`], '不退的那个文件留着');
  assert.deepEqual(partial.sweeps.map((item) => item.dir), [`${root}\\a`], 'b 不能整棵送，a 可以');
});

test('planDirSweeps：子目录可以整棵送、父目录不行时，只送子目录', () => {
  const root = 'C:\\Users\\vivia\\Docs';
  const files = [`${root}\\mixed\\a.txt`, `${root}\\mixed\\sub\\b.txt`];
  const dirs = [root, `${root}\\mixed`, `${root}\\mixed\\sub`];
  const plan = planDirSweeps({ root, files, dirs, retire: [`${root}\\mixed\\sub\\b.txt`] });
  assert.deepEqual(plan.sweeps.map((item) => item.dir), [`${root}\\mixed\\sub`]);
  assert.deepEqual(plan.keep, [`${root}\\mixed\\a.txt`]);
});

test('runRetireDir：整棵树都在清单里就整棵目录送进回收站，不再逐个文件送', async () => {
  const root = 'C:\\Users\\vivia\\Docs';
  const rows = [
    { path: `${root}\\a\\x.txt`, retirable: true, hashOk: true },
    { path: `${root}\\a\\y.txt`, retirable: true, hashOk: true },
  ];
  const route = `/api/subtree?path=${encodeURIComponent(root)}`;
  const { api, calls } = fakeApi({
    '/api/fs/allow': {},
    [route]: { path: root, exists: true, partial: false, reasons: [], dirs: ['', 'a'], files: ['a/x.txt', 'a/y.txt'], links: [], others: 0 },
    '/api/trash': (body) => ({ ok: true, trashed: body.paths.length, results: body.paths.map((p) => ({ path: p, ok: true })) }),
    '/api/rmdir-empty': { ok: true, removed: [], kept: [] },
  });
  const result = await runRetireDir({ dir: root, rows }, { api });
  assert.equal(result.ok, true);
  assert.equal(result.swept, 1, '整棵目录算一次');
  assert.equal(result.trashed, 2);
  const trashes = calls.filter((call) => call.url === '/api/trash');
  assert.equal(trashes.length, 1, '只剩一次「把目录送进回收站」');
  assert.equal(trashes[0].body.dir, 'C:\\Users\\vivia', '从父目录这一层删');
  assert.deepEqual(trashes[0].body.paths, [root], '送的是目录本身，不是里面的文件');
  assert.match(result.message, /整棵进回收站/);
});

test('runRetireDir：父目录里还有一个不退的文件时，只把整棵的子目录送走', async () => {
  const root = 'C:\\Users\\vivia\\Docs';
  const rows = [
    { path: `${root}\\a\\x.txt`, retirable: true, hashOk: true },
    { path: `${root}\\a\\y.txt`, retirable: true, hashOk: true },
    { path: `${root}\\memo.txt`, retirable: true, hashOk: true },
  ];
  const route = `/api/subtree?path=${encodeURIComponent(root)}`;
  const { api, calls } = fakeApi({
    '/api/fs/allow': {},
    // 盘上多了一个不在清单里的 keep.bin：根目录因此不能整棵送。
    [route]: { path: root, exists: true, partial: false, reasons: [], dirs: ['', 'a'], files: ['a/x.txt', 'a/y.txt', 'keep.bin', 'memo.txt'], links: [], others: 0 },
    '/api/trash': (body) => ({ ok: true, trashed: body.paths.length, results: body.paths.map((p) => ({ path: p, ok: true })) }),
    '/api/rmdir-empty': { ok: true, removed: [], kept: [] },
  });
  const result = await runRetireDir({ dir: root, rows }, { api });
  assert.equal(result.ok, true);
  const trashes = calls.filter((call) => call.url === '/api/trash');
  assert.deepEqual(trashes[0].body.paths, [`${root}\\a`], '子目录整棵送');
  assert.deepEqual(trashes[1].body.paths, [`${root}\\memo.txt`], '根目录里剩下那个仍然逐个送');
  assert.equal(result.trashed, 3);
});

test('runRetireDir：现读结果看不全（partial）时不做整目录，退回逐个文件', async () => {
  const root = 'C:\\Users\\vivia\\Docs';
  const rows = [{ path: `${root}\\a\\x.txt`, retirable: true, hashOk: true }];
  const route = `/api/subtree?path=${encodeURIComponent(root)}`;
  const { api, calls } = fakeApi({
    '/api/fs/allow': {},
    [route]: { path: root, exists: true, partial: true, reasons: ['link'], dirs: [''], files: ['a/x.txt'], links: ['a'], others: 0 },
    '/api/trash': (body) => ({ ok: true, trashed: body.paths.length, results: body.paths.map((p) => ({ path: p, ok: true })) }),
    '/api/rmdir-empty': { ok: true, removed: [], kept: [] },
  });
  const result = await runRetireDir({ dir: root, rows }, { api });
  assert.equal(result.ok, true);
  assert.equal(result.swept, 0);
  const trashes = calls.filter((call) => call.url === '/api/trash');
  assert.deepEqual(trashes[0].body.paths, [`${root}\\a\\x.txt`], '看不全就老老实实逐个送');
});

test('runRetireScope：整棵齐的子目录也整棵送，剩下的才逐片送，而且不摘目录', async () => {
  const root = 'C:\\Users\\vivia\\Docs';
  const rows = [
    { path: `${root}\\a\\x.txt`, retirable: true, hashOk: true },
    { path: `${root}\\a\\y.txt`, retirable: true, hashOk: true },
    { path: `${root}\\memo.txt`, retirable: true, hashOk: true },
  ];
  const route = `/api/subtree?path=${encodeURIComponent(root)}`;
  const { api, calls } = fakeApi({
    '/api/fs/allow': {},
    // 盘上 keep.bin 退不了（不在清单里）：根不能整棵，但 a 整棵都是要退的。
    [route]: { path: root, exists: true, partial: false, reasons: [], dirs: ['', 'a'], files: ['a/x.txt', 'a/y.txt', 'keep.bin', 'memo.txt'], links: [], others: 0 },
    '/api/trash': (body) => ({ ok: true, trashed: body.paths.length, results: body.paths.map((p) => ({ path: p, ok: true })) }),
    '/api/rmdir-empty': { ok: true, removed: [], kept: [] },
  });
  const result = await runRetireScope({ root, rows }, { api });
  assert.equal(result.ok, true);
  assert.equal(result.swept, 1, '子目录 a 整棵送，不是两个文件两次请求');
  assert.equal(result.trashed, 3);
  const trashes = calls.filter((call) => call.url === '/api/trash');
  assert.deepEqual(trashes[0].body.paths, [`${root}\\a`], '整棵齐的子目录按目录送');
  assert.deepEqual(trashes[1].body.paths, [`${root}\\memo.txt`], '根里剩下的那个才逐个送');
  assert.ok(!calls.some((call) => call.url === '/api/rmdir-empty'), '这棵树下还有退不了的，不许摘目录');
  assert.match(result.message, /整棵进回收站/);
  assert.match(result.message, /腾空的目录不摘/);
});

test('runRetireScope：一组失败只记账，接着送后面的组', async () => {
  const root = 'C:\\Users\\vivia\\Docs';
  const rows = [
    { path: `${root}\\a\\1.txt`, retirable: true, hashOk: true },
    { path: `${root}\\b\\2.txt`, retirable: true, hashOk: true },
  ];
  const route = `/api/subtree?path=${encodeURIComponent(root)}`;
  const { api, calls } = fakeApi({
    '/api/fs/allow': {},
    [route]: { path: root, exists: true, partial: true, reasons: ['link'], dirs: [''], files: ['a/1.txt', 'b/2.txt'], links: ['a'], others: 0 },
    '/api/trash': (body) => (body.dir === `${root}\\a`
      ? { ok: false, trashed: 0, results: body.paths.map((p) => ({ path: p, ok: false, error: '回收站拒收：容量不足' })) }
      : { ok: true, trashed: body.paths.length, results: body.paths.map((p) => ({ path: p, ok: true })) }),
  });
  const result = await runRetireScope({ root, rows }, { api });
  assert.equal(result.ok, false, '有失败就如实报不成功');
  assert.equal(result.trashed, 1, '后面那组照旧送进去了');
  assert.equal(result.failed, 1);
  const trashes = calls.filter((call) => call.url === '/api/trash');
  assert.deepEqual(trashes.map((call) => call.body.dir), [`${root}\\a`, `${root}\\b`], '失败不停，两组都发了');
  assert.match(result.message, /1 片失败/);
  assert.match(result.message, /回收站拒收/);
});

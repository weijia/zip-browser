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
  pickPlacement,
  placementPolicy,
  planRebalance,
  rankDisks,
} from '../web/tier-placement.js';
import { normalizeConfig, diffSpec, composeTierView } from '../web/tier-model.js';
import { runDropCopy, runMigrateCopy, copyAbsolutePath } from '../web/tier-actions.js';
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

test('planRebalance：从满盘搬，目标是同层更空的盘，且不落到已有同一份副本的盘', () => {
  const config = cfg();
  const physicalOf = (diskId) => ({ key: `pd:${String(diskId).slice(-1)}`, label: diskId });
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
    physicalKeyOf: (diskId) => physicalOf(diskId).key,
    letterByVolume: letters(),
    volumeUsage: HOST.volumeUsage,
  });
  assert.equal(plan.over.length, 1, '只有 G: 越水位');
  assert.equal(plan.over[0].diskId, 'vol:58D0');
  assert.ok(plan.moves.length >= 1);
  for (const move of plan.moves) {
    assert.equal(move.fromDiskId, 'vol:58D0');
    assert.notEqual(move.toDiskId, 'vol:58D0');
    assert.ok(['vol:A47A', 'vol:1EFA'].includes(move.toDiskId));
  }
  // b.bin 只有 G: 上这一份，D:/I: 都能接；a.bin 也一样。搬够 needBytes 就停。
  assert.ok(plan.totalBytes >= plan.over[0].needBytes);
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
    '/api/trash': { ok: false, trashed: 0, results: [{ path: 'x', ok: false, error: '文件超过 1 GiB' }] },
  });
  const fresh = fakeConnected();
  const bad = await runDropCopy({ record, letter: 'G' }, { api: badRoutes.api, connected: fresh.connected });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /超过 1 GiB/);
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
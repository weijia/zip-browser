// 冗余副本：多出来的那份副本能不能识别、能不能撤、会不会误伤原版。
//
// 只测四类会出事的地方：份数按层算不按全局算、幽灵副本不参与份额、原版永不进可撤集合、
// 撤完的总份数不能低于规则要求（别层欠着时只能撤到「够总数」为止）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { planRedundancy } from '../web/tier-placement.js';
import { diffSpec, spreadActionGroups } from '../web/tier-model.js';
import { redundancyHtml, renderTierHtml, retireHtml, retireBlockedFilesHtml } from '../web/tier-view.js';

function record(id, diskId, remotePath, extra = {}) {
  return { id, status: 'active', targetId: diskId, remotePath, size: 100, verifiedAt: 0, contentHash: 'sha256:x', ...extra };
}

function placedOfSource(diskId = 'vol:C') {
  return { tier: 'Hot', diskId, source: true, record: null };
}

function diffOf({ fileKey = 'vol:C/a.txt', copies = [], placed = [], rel = 'a.txt', status = 'satisfied' } = {}) {
  return {
    fileKey,
    status,
    spec: {
      name: rel.split('/').pop(),
      rel,
      year: '2026',
      bundleId: 'vol:C',
      sourceVolumeId: 'C',
      size: 100,
      copies,
    },
    placed,
  };
}

/** 全部 present：测试里默认盘上都在，需要造幽灵时单独给 existence。 */
function allPresent(diff) {
  const map = new Map();
  for (const item of diff.placed) {
    if (item.record?.id) map.set(item.record.id, 'present');
  }
  return map;
}

const phys = (diskId) => ({ 'vol:D': 'disk#1', 'vol:E': 'disk#1', 'vol:I': 'disk#1', 'vol:G': 'disk#2', 'vol:H': 'disk#2', 'vol:F': 'disk#2', 'vol:C': 'disk#0' })[diskId] || diskId;

test('T1 三层两份：多出来的那一份被识别，保留两份', () => {
  const diff = diffOf({
    copies: [{ tier: 'Archive', count: 2, offsite: true }],
    placed: [
      placedOfSource(),
      { tier: 'Archive', diskId: 'vol:I', record: record('cp_i', 'vol:I', 'Archive/2026/vol_C/a.txt') },
      { tier: 'Archive', diskId: 'vol:D', record: record('cp_d', 'vol:D', 'Archive/2026/vol_C/a.txt') },
      { tier: 'Archive', diskId: 'vol:G', record: record('cp_g', 'vol:G', 'Archive/2026/vol_C/a.txt') },
    ],
  });
  const plan = planRedundancy({ diffs: [diff], existence: allPresent(diff), physicalKeyOf: phys });
  assert.equal(plan.rows.length, 1);
  const row = plan.rows[0];
  assert.equal(row.tier, 'Archive');
  assert.equal(row.want, 2);
  assert.equal(row.have, 3);
  assert.equal(row.surplus, 1);
  assert.equal(row.droppable, 1);
  // 三份在三块物理盘上：I/D 同盘、G 另一块，保留集要先各占一块 → I/D 之一 + G，被撤的是 D 或 I。
  assert.equal(row.drop.length, 1);
  assert.ok(['vol:D', 'vol:I'].includes(row.drop[0].diskId), `被撤的应是同物理盘上的那一份，实际 ${row.drop[0].diskId}`);
});

test('T2 按层算：Archive 缺的那份不会被 Hot 的多余抵掉，但也只许撤到「总数不缺」为止', () => {
  const diff = diffOf({
    copies: [{ tier: 'Archive', count: 2 }],
    placed: [
      placedOfSource(),
      { tier: 'Archive', diskId: 'vol:I', record: record('cp_i', 'vol:I', 'Archive/2026/vol_C/a.txt') },
      { tier: 'Hot', diskId: 'vol:H', record: record('cp_h', 'vol:H', 'Hot/2026/vol_C/a.txt') },
      { tier: 'Hot', diskId: 'vol:F', record: record('cp_f', 'vol:F', 'Hot/2026/vol_C/a.txt') },
    ],
  });
  const plan = planRedundancy({ diffs: [diff], existence: allPresent(diff), physicalKeyOf: phys });
  const archive = plan.rows.find((row) => row.tier === 'Archive');
  const hot = plan.rows.find((row) => row.tier === 'Hot');
  assert.equal(archive, undefined, 'Archive 只有 1 份、差 1 份，不该出现在冗余里，也不该被 Hot 的多余抵成多余');
  assert.equal(hot.surplus, 3, 'Hot 要求 0 份，账上 2 份副本 + C: 原版 = 3 份超额');
  assert.equal(hot.droppable, 1, 'Archive 还欠 1 份 → 只许撤 1 份，另一份得留着挪过去');
  assert.equal(hot.capped, 1, '被总账卡住的那份要标出来，别让人以为还能再撤');
  assert.equal(plan.droppableCopies, 1);
});

test('T3 幽灵不算份额：存在性不是 present 的那条不参与', () => {
  const diff = diffOf({
    copies: [{ tier: 'Archive', count: 2 }],
    placed: [
      placedOfSource(),
      { tier: 'Archive', diskId: 'vol:I', record: record('cp_i', 'vol:I', 'Archive/2026/vol_C/a.txt') },
      { tier: 'Archive', diskId: 'vol:D', record: record('cp_d', 'vol:D', 'Archive/2026/vol_C/a.txt') },
      { tier: 'Archive', diskId: 'vol:G', record: record('cp_g', 'vol:G', 'Archive/2026/vol_C/a.txt') },
    ],
  });
  const existence = new Map([['cp_i', 'present'], ['cp_d', 'present'], ['cp_g', 'ghost']]);
  const plan = planRedundancy({ diffs: [diff], existence, physicalKeyOf: phys });
  assert.equal(plan.rows.length, 0, '真实只有 2 份，正好等于要求，不该出冗余行');
  assert.equal(plan.droppableCopies, 0);
});

test('T3b 同一目标同一内容记两条（bundleKey 世代残留）只算一份', () => {
  const diff = diffOf({
    copies: [{ tier: 'Archive', count: 1 }],
    placed: [
      placedOfSource(),
      {
        tier: 'Archive',
        diskId: 'vol:I',
        record: record('cp_old', 'vol:I', 'Archive/2026/vol_C-fxcvr3/a.txt', { contentHash: 'sha256:same', publishedAt: 100 }),
      },
      {
        tier: 'Archive',
        diskId: 'vol:I',
        record: record('cp_new', 'vol:I', 'Archive/2026/vol_C-fxcvr3-00f9cf52/a.txt', { contentHash: 'sha256:same', publishedAt: 200 }),
      },
    ],
  });
  const plan = planRedundancy({ diffs: [diff], existence: allPresent(diff), physicalKeyOf: phys });
  assert.equal(plan.rows.length, 0, '目录名换了、内容还是一份：不该算成两份副本，更不该出冗余行');
  assert.equal(plan.droppableCopies, 0);

  // 换成两份真的不同内容，仍然要按 2 份算。
  const two = diffOf({
    copies: [{ tier: 'Archive', count: 1 }],
    placed: [
      placedOfSource(),
      { tier: 'Archive', diskId: 'vol:I', record: record('cp_a', 'vol:I', 'Archive/2026/vol_C/a.txt', { contentHash: 'sha256:a' }) },
      { tier: 'Archive', diskId: 'vol:I', record: record('cp_b', 'vol:I', 'Archive/2026/vol_C/b.txt', { contentHash: 'sha256:b' }) },
    ],
  });
  const planTwo = planRedundancy({ diffs: [two], existence: allPresent(two), physicalKeyOf: phys });
  assert.equal(planTwo.rows.length, 1, '两份不同内容仍是 2 份，超出 1 份要识别出来');
});

test('T4 证据不足：bundle 不完整时一条都不判', () => {
  const diff = diffOf({ copies: [{ tier: 'Archive', count: 1 }], placed: [placedOfSource()], status: 'insufficient' });
  diff.spec.incomplete = true;
  const plan = planRedundancy({ diffs: [diff], existence: allPresent(diff) });
  assert.equal(plan.rows.length, 0);
  assert.equal(plan.skipped.length, 1);
});

test('T5 保留优先级：源先留、再按物理盘分散、再核验时间', () => {
  const diff = diffOf({
    copies: [{ tier: 'Archive', count: 2 }],
    placed: [
      placedOfSource(),
      { tier: 'Archive', diskId: 'vol:D', record: record('cp_d', 'vol:D', 'Archive/2026/vol_C/a.txt', { verifiedAt: 10 }) },
      { tier: 'Archive', diskId: 'vol:I', record: record('cp_i', 'vol:I', 'Archive/2026/vol_C/a.txt', { verifiedAt: 99 }) },
      { tier: 'Archive', diskId: 'vol:G', record: record('cp_g', 'vol:G', 'Archive/2026/vol_C/a.txt', { verifiedAt: 5 }) },
    ],
  });
  const plan = planRedundancy({ diffs: [diff], existence: allPresent(diff), physicalKeyOf: phys });
  const row = plan.rows[0];
  // I 和 D 同在盘#1：先留核验更新的 I，再留另一块物理盘上的 G；同盘的 D 被撤。
  assert.deepEqual(row.keep.map((item) => item.diskId).sort(), ['vol:G', 'vol:I']);
  assert.deepEqual(row.drop.map((item) => item.diskId), ['vol:D']);
});

test('T5b 平局按 remotePath 字典序，结果稳定', () => {
  const diff = diffOf({
    copies: [{ tier: 'Archive', count: 1 }],
    placed: [
      placedOfSource(),
      { tier: 'Archive', diskId: 'vol:G', record: record('cp_g', 'vol:G', 'Archive/2026/vol_C/b.txt') },
      { tier: 'Archive', diskId: 'vol:H', record: record('cp_h', 'vol:H', 'Archive/2026/vol_C/a.txt') },
    ],
  });
  const first = planRedundancy({ diffs: [diff], existence: allPresent(diff), physicalKeyOf: phys });
  const second = planRedundancy({ diffs: [diff], existence: allPresent(diff), physicalKeyOf: phys });
  assert.deepEqual(first.rows[0].drop, second.rows[0].drop);
  assert.equal(first.rows[0].drop.length, 1);
});

test('T6 份数够但不够散：标 thin，不产生可撤动作', () => {
  const diff = diffOf({
    copies: [{ tier: 'Archive', count: 2, offsite: true }],
    placed: [
      placedOfSource(),
      { tier: 'Archive', diskId: 'vol:I', record: record('cp_i', 'vol:I', 'Archive/2026/vol_C/a.txt') },
      { tier: 'Archive', diskId: 'vol:D', record: record('cp_d', 'vol:D', 'Archive/2026/vol_C/a.txt') },
      { tier: 'Archive', diskId: 'vol:E', record: record('cp_e', 'vol:E', 'Archive/2026/vol_C/a.txt') },
    ],
  });
  // I/D/E 都在盘#1，要求异地却没满足 → 三份都不该撤
  const plan = planRedundancy({ diffs: [diff], existence: allPresent(diff), physicalKeyOf: phys });
  const row = plan.rows[0];
  assert.equal(row.surplus, 1);
  assert.equal(row.thin, true);
  assert.equal(row.droppable, 0);
  assert.equal(plan.groups.length, 0);
});

test('T7 没有核对过存在性：只报账，不给撤', () => {
  const diff = diffOf({
    copies: [{ tier: 'Archive', count: 2 }],
    placed: [
      placedOfSource(),
      { tier: 'Archive', diskId: 'vol:I', record: record('cp_i', 'vol:I', 'Archive/2026/vol_C/a.txt') },
      { tier: 'Archive', diskId: 'vol:D', record: record('cp_d', 'vol:D', 'Archive/2026/vol_C/a.txt') },
      { tier: 'Archive', diskId: 'vol:G', record: record('cp_g', 'vol:G', 'Archive/2026/vol_C/a.txt') },
    ],
  });
  const plan = planRedundancy({ diffs: [diff], existence: null, physicalKeyOf: phys });
  assert.equal(plan.rows.length, 0, '一份都没有核对过 → have=0，连 surplus 都算不出来');
});

test('T8 原版永不进可撤集合：want=0 时只有原版，不列行', () => {
  const diff = diffOf({ copies: [{ tier: 'Archive', count: 2 }], placed: [placedOfSource()] });
  const plan = planRedundancy({ diffs: [diff], existence: allPresent(diff), physicalKeyOf: phys });
  const hot = plan.held.find((row) => row.tier === 'Hot');
  assert.ok(hot, '账面 Hot 多 1 份（原版），要算得出来');
  assert.equal(hot.surplus, 1);
  assert.equal(hot.droppable, 0, '但那 1 份是原版，撤不了');
  assert.equal(plan.rows.length, 0, '不可撤的不进可操作列表');
  assert.equal(plan.files.find((file) => file.fileKey === diff.fileKey).status, 'locked');
  assert.equal(plan.groups.length, 0);
});

test('T9 分组：同一目录下的冗余按目录收拢，按字节降序', () => {
  const small = diffOf({
    fileKey: 'vol:C/dir/a.txt',
    rel: 'dir/a.txt',
    copies: [{ tier: 'Archive', count: 1 }],
    placed: [
      placedOfSource(),
      { tier: 'Archive', diskId: 'vol:I', record: record('cp_a1', 'vol:I', 'Archive/2026/vol_C/dir/a.txt') },
      { tier: 'Archive', diskId: 'vol:G', record: record('cp_a2', 'vol:G', 'Archive/2026/vol_C/dir/a.txt') },
    ],
  });
  const big = diffOf({
    fileKey: 'vol:C/dir/b.bin',
    rel: 'dir/b.bin',
    copies: [{ tier: 'Archive', count: 1 }],
    placed: [
      placedOfSource(),
      { tier: 'Archive', diskId: 'vol:I', record: record('cp_b1', 'vol:I', 'Archive/2026/vol_C/dir/b.bin', { size: 900 }) },
      { tier: 'Archive', diskId: 'vol:G', record: record('cp_b2', 'vol:G', 'Archive/2026/vol_C/dir/b.bin', { size: 900 }) },
    ],
  });
  const existence = new Map([['cp_a1', 'present'], ['cp_a2', 'present'], ['cp_b1', 'present'], ['cp_b2', 'present']]);
  const plan = planRedundancy({ diffs: [small, big], existence, physicalKeyOf: phys });
  assert.equal(plan.groups.length, 1, '同一目录收成一组');
  assert.equal(plan.groups[0].dir, 'dir');
  assert.equal(plan.groups[0].files, 2);
  assert.equal(plan.groups[0].copies, 2);
  assert.equal(plan.actionableFiles, 2);
});

test('T10 源在那份也在：want 含 Hot 时原版直接占一个名额', () => {
  const diff = diffOf({
    copies: [{ tier: 'Hot', count: 1 }],
    placed: [placedOfSource()],
  });
  const plan = planRedundancy({ diffs: [diff], existence: allPresent(diff), physicalKeyOf: phys });
  assert.equal(plan.rows.length, 0, 'Hot 要 1 份、原版就是那 1 份，没有多余');
});

test('T10b 撤不了要分得清原因：只有原版 / 账上有盘上没有', () => {
  const sourceOnly = diffOf({ copies: [], placed: [placedOfSource()] });
  const planA = planRedundancy({ diffs: [sourceOnly], existence: new Map(), physicalKeyOf: phys });
  assert.equal(planA.held.length, 1, '原版落在不需要的层上，算超额但撤不了');
  assert.equal(planA.held[0].heldReason, 'source-only');

  const ghost = diffOf({
    copies: [],
    placed: [
      placedOfSource(),
      { tier: 'Hot', diskId: 'vol:G', record: record('cp_g', 'vol:G', 'Hot/2026/vol_C/a.txt') },
    ],
  });
  const planB = planRedundancy({ diffs: [ghost], existence: new Map([['cp_g', 'ghost']]), physicalKeyOf: phys });
  assert.equal(planB.rows.length, 0, '幽灵不该出可撤行');
  assert.equal(planB.held[0].heldReason, 'stale');
});

test('T11 渲染：目录行写清「要几份、实际几份」，可撤那份点出盘符', () => {
  const plan = {
    rows: [{
      sourceVolumeId: 'C', year: '2026', dir: 'dir', tier: 'Archive',
      want: 2, have: 3, surplus: 1, droppable: 1, stale: 0, thin: false,
      drop: [{ letter: 'D', diskId: 'vol:D', remotePath: 'Archive/2026/vol_C/dir/a.bin', size: 2048 }],
    }],
    held: [],
    actionableFiles: 1,
    droppableCopies: 1,
    droppableBytes: 2048,
  };
  const html = redundancyHtml({ redundancy: plan });
  assert.ok(html.includes('data-tier-block="redundancy"'), '块要有自己的标识，才能被 paint 单独替换');
  assert.ok(html.includes('dir'), '目录名要出现');
  assert.ok(html.includes('要求 2 份，实际 3 份'), '要写清规则要求与实际份数');
  assert.ok(html.includes('D:'), '要指出撤的是哪块盘');
  assert.ok(!html.includes('撤不了'), '没有 held 就不该出那句解释');
});

test('T12 渲染：只有账面超额、一份都撤不了时，不出表只出解释', () => {
  const html = redundancyHtml({
    redundancy: { rows: [], held: [{ tier: 'Archive' }, { tier: 'Archive' }], actionableFiles: 0, droppableCopies: 0, droppableBytes: 0 },
  });
  assert.ok(html.includes('撤不了'), '要说清为什么这一块没有按钮');
  assert.ok(html.includes('2 条'), '要说清有几条');
  assert.ok(!html.includes('<table'), '一条都撤不了就别摆空表');
  assert.equal(redundancyHtml({}), '', '没有冗余计算就整块不出');
});

test('T12b 渲染：只有原版落在该层，说成「原版撤不得」，不说成「账上多」', () => {
  const html = redundancyHtml({
    redundancy: { rows: [], held: [{ tier: 'Hot', heldReason: 'source-only' }], actionableFiles: 0, droppableCopies: 0, droppableBytes: 0 },
  });
  assert.ok(html.includes('只有原版落在 Hot'), '要把原因说准');
  assert.ok(html.includes('原版撤不得'), '要给出为什么不能撤');
});

test('T13 层外副本：targetId 折算不出层的记录不收进 placed，但要单独交出来', () => {
  // 在线配置里 Archive 层一块盘都没登记，I:/G:/D: 上的副本原本会被静默丢掉。
  const records = [
    { id: 'cp_i', status: 'active', targetId: 'vol:I', remotePath: 'Archive/2026/vol:C/a.txt', size: 100 },
    { id: 'cp_d', status: 'active', targetId: 'vol:D', remotePath: 'Archive/2026/vol:C/a.txt', size: 100 },
    { id: 'cp_x', status: 'deleted', targetId: 'vol:E', remotePath: 'Archive/2026/vol:C/a.txt', size: 100 },
  ];
  const index = { byFileKey: new Map([['vol:C/a.txt', records]]) };
  // 只登记 Hot 和 Cold，Archive 空着——I:/D:/E: 都折算不出层。
  const config = {
    tiers: [
      { id: 'Hot', disks: ['vol:C'] },
      { id: 'Cold', disks: ['vol:J'] },
    ],
  };
  const diff = diffSpec({
    fileKey: 'vol:C/a.txt', name: 'a.txt', rel: 'a.txt', year: '2026',
    bundleId: 'vol:C', sourceVolumeId: 'C', size: 100, copies: [],
  }, index, config);
  assert.equal(diff.offTier.length, 2, '两条 active 副本都在层外，已删的不算');
  assert.deepEqual(diff.offTier.map((item) => item.diskId).sort(), ['vol:D', 'vol:I']);
  assert.equal(diff.placed.length, 1, 'placed 里仍然只有原版——判定口径不变');
});

test('T14 层外副本要汇总出「几份、多大、在哪几块盘」，不参与 surplus', () => {
  const diff = diffOf({ copies: [], placed: [placedOfSource()] });
  diff.offTier = [
    { diskId: 'vol:I', remotePath: 'Archive/2026/vol:C/a.txt', size: 2048 },
    { diskId: 'vol:G', remotePath: 'Archive/2026/vol:C/a.txt', size: 2048 },
  ];
  const plan = planRedundancy({ diffs: [diff], existence: new Map(), physicalKeyOf: phys, letterOf: (diskId) => ({ 'vol:I': 'I', 'vol:G': 'G' })[diskId] || '' });
  assert.equal(plan.offTier.copies, 2);
  assert.equal(plan.offTier.bytes, 4096);
  assert.deepEqual(plan.offTier.disks, ['G', 'I'], '盘符去重后按字典序');
  assert.equal(plan.droppableCopies, 0, '层外的份不参与可撤计算');
  assert.equal(plan.rows.length, 0);
});

test('T15 渲染：只有层外副本时块仍要出现，并说清「没登记层」', () => {
  const html = redundancyHtml({
    redundancy: {
      rows: [], held: [],
      offTier: { copies: 2, bytes: 4096, disks: ['G', 'I'], mappedCopies: 2, mappedBytes: 4096, unmappedCopies: 0, unmappedBytes: 0 },
      actionableFiles: 0, droppableCopies: 0, droppableBytes: 0,
    },
  });
  assert.ok(html.includes('data-tier-block="redundancy"'), '有层外副本就不能整块消失');
  assert.ok(html.includes('2 份'), '要写清几份');
  assert.ok(html.includes('有盘符'), '要说清是「有盘符但没登记层」，不是网盘');
  assert.ok(html.includes('没登记进任何层'), '要说明为什么不参与判定');
  assert.ok(html.includes('G') && html.includes('I'), '要点出是哪几块盘');
});

test('T16 总账夹取：3 份全挤在 Archive、规则要 Cold×1 + Archive×1 时只能撤 1 份', () => {
  const diff = diffOf({
    copies: [{ tier: 'Cold', count: 1 }, { tier: 'Archive', count: 1 }],
    placed: [
      placedOfSource(),
      { tier: 'Archive', diskId: 'vol:I', record: record('cp_i', 'vol:I', 'Archive/2026/vol_C/a.txt') },
      { tier: 'Archive', diskId: 'vol:D', record: record('cp_d', 'vol:D', 'Archive/2026/vol_C/a.txt') },
      { tier: 'Archive', diskId: 'vol:G', record: record('cp_g', 'vol:G', 'Archive/2026/vol_C/a.txt') },
    ],
  });
  const plan = planRedundancy({ diffs: [diff], existence: allPresent(diff), physicalKeyOf: phys });
  const row = plan.rows.find((item) => item.tier === 'Archive');
  assert.equal(row.surplus, 2, 'Archive 要求 1 份、实际 3 份 → 账面多 2 份');
  assert.equal(row.droppable, 1, 'Cold 一份都没有：再撤一份就不够规则要的 2 份副本了');
  assert.equal(row.capped, 1);
  assert.equal(plan.droppableCopies, 1, '这一轮只能给出 1 份可撤');
});

test('T17 总账夹取：2 份全在 Archive、规则要 Cold×1 + Archive×1 时一份都不能撤', () => {
  const diff = diffOf({
    copies: [{ tier: 'Cold', count: 1 }, { tier: 'Archive', count: 1 }],
    placed: [
      placedOfSource(),
      { tier: 'Archive', diskId: 'vol:I', record: record('cp_i', 'vol:I', 'Archive/2026/vol_C/a.txt') },
      { tier: 'Archive', diskId: 'vol:D', record: record('cp_d', 'vol:D', 'Archive/2026/vol_C/a.txt') },
    ],
  });
  const plan = planRedundancy({ diffs: [diff], existence: allPresent(diff), physicalKeyOf: phys });
  assert.equal(plan.rows.length, 1, '要出只读行：让人看见这类目录账面多一份，只是不能撤');
  const archive = plan.rows[0];
  assert.equal(archive.tier, 'Archive');
  assert.equal(archive.surplus, 1, 'Archive 确实多 1 份');
  assert.equal(archive.droppable, 0);
  assert.equal(archive.capped, 1);
  assert.deepEqual(archive.cappedTo, [{ tier: 'Cold', missing: 1, have: 0 }], '要写明是哪一层欠着，页面才说得出该挪去哪');
  assert.equal(plan.held.length, 1, 'capped 已进表格，剩下的只有 Hot 上那份原版');
  assert.equal(plan.held[0].heldReason, 'source-only');
  assert.equal(plan.droppableCopies, 0);
  assert.equal(plan.groups.length, 0, '没有可撤份数就不出带按钮的目录组');
});

test('T18 原版占名额：规则要 Hot×1 + Cold×1、原版在 Hot 时，需求那 1 份副本已经由原版顶上', () => {
  const diff = diffOf({
    copies: [{ tier: 'Hot', count: 1 }, { tier: 'Cold', count: 1 }],
    placed: [
      placedOfSource(),
      { tier: 'Cold', diskId: 'vol:J', record: record('cp_j1', 'vol:J', 'Cold/2026/vol_C/a.txt') },
      { tier: 'Cold', diskId: 'vol:K', record: record('cp_j2', 'vol:K', 'Cold/2026/vol_C/a.txt') },
    ],
  });
  const plan = planRedundancy({ diffs: [diff], existence: allPresent(diff), physicalKeyOf: phys });
  const cold = plan.rows.find((row) => row.tier === 'Cold');
  assert.equal(cold.surplus, 1);
  assert.equal(cold.droppable, 1, 'Hot 那个名额原版已经占掉，需要的副本只有 1 份 → 多出来那份可以撤');
  assert.equal(cold.capped, 0);
});

test('T19 渲染：被总账卡住的行写清「别层还欠着」，可撤那列不给数字', () => {
  const html = redundancyHtml({
    redundancy: {
      rows: [{
        sourceVolumeId: 'C', year: '2026', dir: '', dirLabel: 'WIN系统专用',
        bundleId: 'vol:A401-6B8F/Users/vivia/Documents/WIN系统专用',
        bundleRel: 'Users/vivia/Documents/WIN系统专用',
        tier: 'Archive',
        want: 1, have: 2, surplus: 1, droppable: 0, capped: 1, cappedTo: [{ tier: 'Cold', missing: 1, have: 0 }],
        stale: 0, thin: false, drop: [],
      }],
      held: [],
      offTier: null,
      actionableFiles: 0, droppableCopies: 0, droppableBytes: 0, surplusCopies: 1, cappedCopies: 1,
    },
  });
  assert.ok(html.includes('WIN系统专用'), '目录名必须出现——这正是用户找不到它的原因');
  assert.ok(!html.includes('(bundle 根)'), 'bundle 根不能只剩一个占位名，那正是人认不出自己目录的原因');
  assert.ok(html.includes('Cold 还欠 1 份'), '要说清是哪一层欠着');
  assert.ok(html.includes('该挪过去'), '要说清多出来那份的正当去处');
  assert.ok(html.includes('其中 1 份该挪不该撤'), '标题不能只写「可撤 0 份」，那会被读成没有冗余');
  assert.ok(html.includes('要求 1 份，实际 2 份'), '份数仍要摆出来');
});

test('T20 渲染：层外副本拆两句——有盘符没登记层的能修，网盘没登记层的也能修', () => {
  const html = redundancyHtml({
    redundancy: {
      rows: [], held: [],
      offTier: {
        copies: 550, bytes: 9000, disks: ['I'],
        mappedCopies: 5, mappedBytes: 4000, unmappedCopies: 545, unmappedBytes: 5000,
      },
      actionableFiles: 0, droppableCopies: 0, droppableBytes: 0, surplusCopies: 0, cappedCopies: 0,
    },
  });
  assert.ok(html.includes('5 份') && html.includes('I:'), '有盘符的那几份要单独说，并点出盘符');
  assert.ok(html.includes('没登记进任何层'), '要说清这是配置缺口、勾一下就能修');
  assert.ok(html.includes('545 份'), '网盘那份要单独说');
  assert.ok(html.includes('只算数、不给删除'), '网盘副本算份数但不提供删除，不能被读成可清理');
});

test('T21 目录名取自 bundle：bundleId 里的卷内路径要接在目录前，否则只剩「(bundle 根)」', () => {
  const diff = diffOf({
    copies: [{ tier: 'Cold', count: 1 }, { tier: 'Archive', count: 1 }],
    placed: [
      placedOfSource(),
      { tier: 'Archive', diskId: 'vol:I', record: record('cp_i', 'vol:I', 'Archive/2026/vol_C/a.txt') },
      { tier: 'Archive', diskId: 'vol:D', record: record('cp_d', 'vol:D', 'Archive/2026/vol_C/a.txt') },
    ],
    rel: 'WIN安装教程.doc',
  });
  diff.spec.bundleId = 'vol:A401-6B8F/Users/vivia/Documents/WIN系统专用';
  const plan = planRedundancy({ diffs: [diff], existence: allPresent(diff), physicalKeyOf: phys });
  const archive = plan.rows.find((row) => row.tier === 'Archive');
  assert.ok(archive, 'Archive 2 份、规则要 1 份 → 必须出一行');
  assert.equal(archive.bundleRel, 'Users/vivia/Documents/WIN系统专用');
  assert.equal(archive.dirLabel, 'WIN系统专用', 'bundle 根那行要写 bundle 名');
  const html = redundancyHtml({ redundancy: plan });
  assert.ok(html.includes('WIN系统专用'), '页面上要能看见这个目录名');
  assert.ok(!html.includes('(bundle 根)'), '不能拿占位名顶替');
  assert.ok(html.includes('Users/vivia/Documents/WIN系统专用'), '悬停要给出完整卷内路径，别让人只凭末段猜');
});

const DISKS_WITH_SECOND_PHYSICAL = () => [
  { diskId: 'vol:D', letter: 'D', physicalKey: 'disk#1' },
  { diskId: 'vol:E', letter: 'E', physicalKey: 'disk#1' },
  { diskId: 'vol:I', letter: 'I', physicalKey: 'disk#1' },
  { diskId: 'vol:F', letter: 'F', physicalKey: 'disk#2' },
  { diskId: 'vol:H', letter: 'H', physicalKey: 'disk#2' },
];

test('T22 同盘副本：要 2 份异地、实际 2 份都在同一块物理盘 → 出「该挪」，不是冗余', () => {
  const diff = diffOf({
    copies: [{ tier: 'Archive', count: 2, offsite: true }],
    placed: [
      placedOfSource(),
      { tier: 'Archive', diskId: 'vol:D', record: record('cp_d', 'vol:D', 'Archive/2026/vol_C/a.txt') },
      { tier: 'Archive', diskId: 'vol:I', record: record('cp_i', 'vol:I', 'Archive/2026/vol_C/a.txt') },
    ],
  });
  const plan = planRedundancy({
    diffs: [diff],
    existence: allPresent(diff),
    physicalKeyOf: phys,
    letterOf: (id) => id.slice(4),
    tierDisksOf: DISKS_WITH_SECOND_PHYSICAL,
  });
  assert.equal(plan.rows.length, 0, '份数正好等于要求，不是冗余，不能出可撤行');
  assert.equal(plan.spread.length, 1, '份数够但挤在一块盘，必须单独报出来');
  const row = plan.spread[0];
  assert.equal(row.tier, 'Archive');
  assert.equal(row.want, 2);
  assert.equal(row.have, 2);
  assert.equal(row.physicalCount, 1);
  assert.deepEqual([...row.disks].sort(), ['D', 'I'], '两个盘符、同一块物理盘');
  assert.equal(row.move.length, 1, '每块物理盘留一份，多出来的那份该挪');
  assert.deepEqual(row.targets.map((item) => item.letter), ['F', 'H'], '同层里另一块物理盘的卷是挪去的地方');
  assert.equal(plan.spreadCopies, 1);
});

test('T23 已经散开：2 份落在两块物理盘 → 不报同盘', () => {
  const diff = diffOf({
    copies: [{ tier: 'Archive', count: 2, offsite: true }],
    placed: [
      placedOfSource(),
      { tier: 'Archive', diskId: 'vol:D', record: record('cp_d', 'vol:D', 'Archive/2026/vol_C/a.txt') },
      { tier: 'Archive', diskId: 'vol:F', record: record('cp_f', 'vol:F', 'Archive/2026/vol_C/a.txt') },
    ],
  });
  const plan = planRedundancy({
    diffs: [diff],
    existence: allPresent(diff),
    physicalKeyOf: phys,
    letterOf: (id) => id.slice(4),
    tierDisksOf: DISKS_WITH_SECOND_PHYSICAL,
  });
  assert.equal(plan.spread.length, 0);
  assert.equal(plan.spreadCopies, 0);
});

test('T24 挪无可挪：层里只登记了一块物理盘 → 不报无用提示', () => {
  const diff = diffOf({
    copies: [{ tier: 'Archive', count: 2, offsite: true }],
    placed: [
      placedOfSource(),
      { tier: 'Archive', diskId: 'vol:D', record: record('cp_d', 'vol:D', 'Archive/2026/vol_C/a.txt') },
      { tier: 'Archive', diskId: 'vol:I', record: record('cp_i', 'vol:I', 'Archive/2026/vol_C/a.txt') },
    ],
  });
  const plan = planRedundancy({
    diffs: [diff],
    existence: allPresent(diff),
    physicalKeyOf: phys,
    letterOf: (id) => id.slice(4),
    tierDisksOf: () => [
      { diskId: 'vol:D', letter: 'D', physicalKey: 'disk#1' },
      { diskId: 'vol:E', letter: 'E', physicalKey: 'disk#1' },
      { diskId: 'vol:I', letter: 'I', physicalKey: 'disk#1' },
    ],
  });
  assert.equal(plan.spread.length, 0, '这一层根本没有第二块物理盘，报出来也挪不动');
});

test('T28 可挪到：到/超水位的盘不收新副本，不进「可挪到」清单', () => {
  const diff = diffOf({
    copies: [{ tier: 'Archive', count: 2, offsite: true }],
    placed: [
      placedOfSource(),
      { tier: 'Archive', diskId: 'vol:D', record: record('cp_d', 'vol:D', 'Archive/2026/vol_C/a.txt') },
      { tier: 'Archive', diskId: 'vol:I', record: record('cp_i', 'vol:I', 'Archive/2026/vol_C/a.txt') },
    ],
  });
  const plan = planRedundancy({
    diffs: [diff],
    existence: allPresent(diff),
    physicalKeyOf: phys,
    letterOf: (id) => id.slice(4),
    tierDisksOf: () => [
      { diskId: 'vol:D', letter: 'D', physicalKey: 'disk#1' },
      { diskId: 'vol:E', letter: 'E', physicalKey: 'disk#1' },
      { diskId: 'vol:I', letter: 'I', physicalKey: 'disk#1' },
      { diskId: 'vol:F', letter: 'F', physicalKey: 'disk#2' },
      { diskId: 'vol:G', letter: 'G', physicalKey: 'disk#2' },
      { diskId: 'vol:H', letter: 'H', physicalKey: 'disk#2' },
    ],
    // 真机上的 G: 已用 89.9%、只剩 3.94 GiB：落点盘到 90% 就硬拒，列出来等于给一句做不到的建议
    freeRatioOf: (id) => (id === 'vol:G' ? 0.099 : 0.4),
  });
  assert.equal(plan.spread.length, 1);
  assert.deepEqual(plan.spread[0].targets.map((item) => item.letter), ['F', 'H'], 'G: 快满了，不该出现在「可挪到」里');
});

test('T25 渲染：同盘副本要单独一节，写清「同一块物理盘」和该挪到哪', () => {
  const html = redundancyHtml({
    redundancy: {
      rows: [], held: [], offTier: null,
      spread: [{
        sourceVolumeId: 'C', bundleId: 'vol:A401-6B8F/Users/vivia/Documents/WIN系统专用',
        bundleRel: 'Users/vivia/Documents/WIN系统专用', dir: '', dirLabel: 'WIN系统专用',
        tier: 'Archive', want: 2, have: 2, physicalCount: 1, disks: ['D', 'I'],
        keep: [], move: [{ diskId: 'vol:I', letter: 'I' }],
        targets: [{ diskId: 'vol:F', letter: 'F' }, { diskId: 'vol:H', letter: 'H' }],
      }],
      actionableFiles: 0, droppableCopies: 0, droppableBytes: 0,
      surplusCopies: 0, cappedCopies: 0, spreadCopies: 1,
    },
  });
  assert.ok(html.includes('WIN系统专用'), '目录名要出现');
  assert.ok(html.includes('同盘副本'), '要有单独一小节');
  assert.ok(html.includes('同一块物理盘'), '要说清不是「两块盘」');
  assert.ok(html.includes('可挪到'), '要说清动作是挪，不是撤');
  assert.ok(html.includes('F:'), '要指出挪去哪');
  assert.ok(html.includes('按目录搬'), '要指到真正能点的地方，别只留在判断里');
  assert.ok(html.includes('个目录同盘'), '标题里要能看见这件事');
});

test('T26 渲染：只有同盘副本、没有冗余时，两块分开，「冗余副本」不许出现', () => {
  const html = redundancyHtml({
    redundancy: {
      rows: [], held: [], offTier: null,
      spread: [{
        sourceVolumeId: 'C', bundleId: 'vol:A401-6B8F/Users/vivia/Documents/WIN系统专用',
        bundleRel: 'Users/vivia/Documents/WIN系统专用', dir: '', dirLabel: 'WIN系统专用',
        tier: 'Archive', want: 2, have: 2, physicalCount: 1, disks: ['D', 'I'],
        keep: [], move: [{ diskId: 'vol:I', letter: 'I' }],
        targets: [{ diskId: 'vol:F', letter: 'F' }],
      }],
      actionableFiles: 0, droppableCopies: 0, droppableBytes: 0,
      surplusCopies: 0, cappedCopies: 0, spreadCopies: 1,
    },
  });
  assert.ok(html.includes('data-tier-block="spread"'), '同盘副本要自己一块');
  assert.ok(!html.includes('冗余副本'), '没有冗余行时不能顶着「冗余副本」的标题——那会读成冗余里有 3 个目录');
  assert.ok(!html.includes('超额 0 份'), '零计数的空块不要印');
});

test('T27 渲染：既有冗余又有同盘时，两块的标题各管各的', () => {
  const html = redundancyHtml({
    redundancy: {
      rows: [{
        sourceVolumeId: 'C', bundleId: 'vol:A401-6B8F/a', year: 2026, dir: 'a', dirLabel: 'a',
        tier: 'Archive', want: 1, have: 2, surplus: 1, droppable: 1, drop: [{ diskId: 'vol:D', letter: 'D', remotePath: 'ufs/Archive/2026/a.apk', size: 1024 }],
      }],
      held: [], offTier: null,
      spread: [{
        sourceVolumeId: 'C', bundleId: 'vol:A401-6B8F/b', bundleRel: 'b', dir: '', dirLabel: 'b',
        tier: 'Archive', want: 2, have: 2, physicalCount: 1, disks: ['D', 'I'],
        keep: [], move: [{ diskId: 'vol:I', letter: 'I' }],
        targets: [{ diskId: 'vol:F', letter: 'F' }],
      }],
      actionableFiles: 1, droppableCopies: 1, droppableBytes: 1024,
      surplusCopies: 1, cappedCopies: 0, spreadCopies: 1,
    },
  });
  assert.match(html, /冗余副本 <span class="tier-count">1 个目录 · 超额 1 份/);
  assert.match(html, /同盘副本 <span class="tier-count">1 个目录同盘 · 1 份该挪/);
  assert.ok(html.indexOf('冗余副本') < html.indexOf('同盘副本'), '冗余在前、同盘在后');
});

test('T29 同盘副本要进「按目录搬」：同盘那一份合成可执行组，带 fileKey 与整目录 dirRel', () => {
  // 用户原话：「按目录搬里面还是没有显示这个，让我从一块硬盘挪到另一块硬盘」——
  // 光在「同盘副本」块里写一句判断不算，得在按目录搬里能点。
  const dir = 'Archive/2026/vol_C/Users/vivia/Documents/WIN系统专用/2019版本';
  const groups = spreadActionGroups([{
    fileKey: 'vol:A401-6B8F/Users/vivia/Documents/WIN系统专用/2019版本/a.doc',
    sourceVolumeId: 'C',
    bundleId: 'vol:A401-6B8F/Users/vivia/Documents/WIN系统专用',
    dir: '2019版本',
    dirLabel: 'WIN系统专用/2019版本',
    tier: 'Archive',
    move: [
      { fileKey: 'k1', diskId: 'vol:I', letter: 'I', remotePath: `${dir}/a.doc`, size: 10, contentHash: 'h1' },
      { fileKey: 'k2', diskId: 'vol:I', letter: 'I', remotePath: `${dir}/b.doc`, size: 20, contentHash: 'h2' },
    ],
    targets: [{ diskId: 'vol:F', letter: 'F' }],
  }], { physicalOf: () => null, deviceByDisk: new Map() });
  assert.equal(groups.length, 1, '同一源盘同一目录的两份合一组，不是每份一行');
  assert.equal(groups[0].kind, 'spread');
  assert.equal(groups[0].executable, true);
  assert.equal(groups[0].fileCount, 2);
  assert.equal(groups[0].sizeBytes, 30);
  assert.equal(groups[0].targetLetter, 'F');
  // 树上挂在源目录下（去掉层/年两段），跟普通待写组同一棵树。
  assert.equal(groups[0].relDir, 'Users/vivia/Documents/WIN系统专用/2019版本');
  const move = groups[0].spreadMove;
  assert.equal(move.fromDiskId, 'vol:I');
  assert.equal(move.fromLetter, 'I');
  assert.equal(move.toDiskId, 'vol:F');
  assert.equal(move.toLetter, 'F');
  // runMigrateDir 要的 dirRel 是相对源盘根，复制与删源都按它定位。
  assert.equal(move.dirRel, dir);
  assert.deepEqual(move.files.map((file) => file.fileKey), ['k1', 'k2']);
  assert.deepEqual(move.files.map((file) => file.remotePath), [`${dir}/a.doc`, `${dir}/b.doc`]);
});

test('T30 渲染：同盘那份在「按目录搬」行上有「挪到 X:」按钮，不再只给判断', () => {
  const groups = spreadActionGroups([{
    fileKey: 'k', sourceVolumeId: 'C', bundleId: 'vol:A401-6B8F/Users/vivia/Documents/WIN系统专用',
    dir: '2019版本', dirLabel: 'WIN系统专用/2019版本', tier: 'Archive',
    move: [{ fileKey: 'k1', diskId: 'vol:I', letter: 'I', remotePath: 'Archive/2026/vol_C/Users/vivia/Documents/WIN系统专用/2019版本/a.doc', size: 10, contentHash: 'h1' }],
    targets: [{ diskId: 'vol:F', letter: 'F' }],
  }], {});
  const html = renderTierHtml({
    generatedAt: Date.now(), missingConfig: false, degraded: [], bundles: [],
    summary: { files: 0 }, queue: [], groups,
    cards: {
      stage: { tier: 'hot', disks: [], worstPercent: -1, warnPercent: 90 },
      queue: { total: 0, executable: 0, groups: groups.length, overdue: 0, pendingLanded: false },
      online: { total: 0, online: 0 }, verify: { anomalies: 0 }, fleet: null,
    },
    alerts: [], devices: [], files: [], fleet: null,
  });
  assert.match(html, /按目录搬/, '要出现在按目录搬里');
  assert.match(html, /data-action="tier-spread-move"/, '得有能点的按钮');
  assert.match(html, /挪到 F:/, '按钮要写明挪去哪块盘');
  assert.match(html, /挪 <b>Archive<\/b>/, '这行是「挪」，不是「再写一份副本」');
});

test('T31 父目录行要能一次挪整棵子树：WIN系统专用 自己不占一份，也要有「挪这棵子树 3 组」', () => {
  const base = 'Archive/2026/vol_C/Users/vivia/Documents/WIN系统专用';
  const mk = (suffix, extra = {}) => ({
    fileKey: `f${suffix}`, sourceVolumeId: 'C',
    bundleId: 'vol:A401-6B8F/Users/vivia/Documents/WIN系统专用',
    dir: suffix, dirLabel: `WIN系统专用${suffix ? `/${suffix}` : ''}`, tier: 'Archive',
    move: [{ fileKey: `k${suffix}`, diskId: 'vol:I', letter: 'I', remotePath: `${base}${suffix ? `/${suffix}` : ''}/a.doc`, size: 10, contentHash: 'h' }],
    targets: [{ diskId: 'vol:F', letter: 'F' }],
    ...extra,
  });
  const groups = spreadActionGroups([mk(''), mk('2021版本'), mk('2019版本')], {});
  const html = renderTierHtml({
    generatedAt: Date.now(), missingConfig: false, degraded: [], bundles: [],
    summary: { files: 0 }, queue: [], groups,
    cards: {
      stage: { tier: 'hot', disks: [], worstPercent: -1, warnPercent: 90 },
      queue: { total: 0, executable: 0, groups: groups.length, overdue: 0, pendingLanded: false },
      online: { total: 0, online: 0 }, verify: { anomalies: 0 }, fleet: null,
    },
    alerts: [], devices: [], files: [], fleet: null,
  });
  // 父目录这一行（没有自己的可挪份时也要有），一次点搬三层。
  const parentRow = html.match(/<tr class="tier-dir-row" data-dir-key="g:vol:C\/Users\/vivia\/Documents\/WIN系统专用"[\s\S]*?<\/tr>/)[0];
  assert.match(parentRow, /data-action="tier-spread-subtree"/, '父目录行要有整棵子树的入口');
  assert.match(parentRow, /挪这棵子树 3 组/);
  assert.doesNotMatch(parentRow, /data-action="tier-copy-subtree"/, '这一层没有待写组，不能给复制的子树按钮');
  // 子目录各留一个单组按钮，想只挪一个也行。
  assert.equal((html.match(/data-action="tier-spread-move"/g) || []).length, 3);
});


test('T32 渲染：「撤这份」按钮带齐 fileKey / 盘 / 路径，缺字段就不出按钮', () => {
  const base = {
    rows: [{
      sourceVolumeId: 'C', year: '2026', dir: 'dir', tier: 'Archive',
      want: 2, have: 3, surplus: 1, droppable: 1, stale: 0, thin: false,
      drop: [{
        fileKey: 'vol:C/dir/a.bin', letter: 'I', diskId: 'vol:I',
        remotePath: 'Archive/2026/vol_C/dir/a.bin', size: 2048, contentHash: 'a'.repeat(64),
      }],
    }],
    held: [], actionableFiles: 1, droppableCopies: 1, droppableBytes: 2048,
  };
  const html = redundancyHtml({ redundancy: base });
  assert.match(html, /data-action="tier-drop-copy"/, '可撤的那一份要有按钮');
  assert.match(html, /data-file-key="vol:C\/dir\/a.bin"/, '按钮要带 fileKey，记账靠它');
  assert.match(html, /data-target-id="vol:I"/, '按钮要带盘 id');
  assert.match(html, /data-letter="I"/, '按钮要带盘符');
  assert.match(html, /data-remote-path="Archive\/2026\/vol_C\/dir\/a\.bin"/);
  assert.match(html, /撤\s*I:\s*这份/);

  // 老数据没有 fileKey：宁可不给按钮，也不让人点下去才报「缺字段」。
  const bare = { ...base, rows: [{ ...base.rows[0], drop: [{ letter: 'I', diskId: 'vol:I', remotePath: 'Archive/2026/vol_C/dir/a.bin' }] }] };
  assert.doesNotMatch(redundancyHtml({ redundancy: bare }), /tier-drop-copy/, '缺 fileKey 时不出按钮');
});

test('T33 原版退役：原版落在规则不要的层、要求层已达标 → 才给退役行', () => {
  const letterOf = (diskId) => ({ 'vol:C': 'C', 'vol:D': 'D', 'vol:F': 'F', 'vol:I': 'I' })[diskId] || '';
  const mk = (copies, placed, extra = {}) => {
    const diff = diffOf({ copies, placed });
    diff.spec.hash = extra.hash || 'sha256:aaa';
    diff.spec.sourcePath = extra.sourcePath || 'C:\\Users\\vivia\\a.txt';
    return diff;
  };
  const twoArchive = [
    { tier: 'Archive', diskId: 'vol:D', record: record('cp_d', 'vol:D', 'Archive/2026/vol_C/a.txt', { contentHash: 'sha256:aaa' }) },
    { tier: 'Archive', diskId: 'vol:F', record: record('cp_f', 'vol:F', 'Archive/2026/vol_C/a.txt', { contentHash: 'sha256:aaa' }) },
  ];
  const base = mk([{ tier: 'Archive', count: 2, offsite: true }], [placedOfSource('vol:C'), ...twoArchive]);
  const ok = planRedundancy({
    diffs: [base],
    existence: allPresent(base),
    sourceExistence: new Map([['vol:C/a.txt', 'present']]),
    physicalKeyOf: phys,
    letterOf,
  });
  assert.equal(ok.rows.length, 0, 'Archive 2/2 达标，不是超额');
  assert.equal(ok.retire.length, 1, '原版在 Hot，而规则要的是 Archive');
  assert.equal(ok.retire[0].letter, 'C');
  assert.equal(ok.retire[0].path, 'C:\\Users\\vivia\\a.txt');
  assert.equal(ok.retire[0].hashOk, true, 'bundle hash 与副本记录对得上');
  assert.equal(ok.retireFiles, 1);
  assert.equal(ok.retireBytes, 100);

  // 真实数据的写法：副本记录的 contentHash 入库时已去掉 `sha256:` 前缀，bundle 的 hash 带前缀。
  const bareRec = mk([{ tier: 'Archive', count: 2, offsite: true }], [
    placedOfSource('vol:C'),
    { tier: 'Archive', diskId: 'vol:D', record: record('cp_d2', 'vol:D', 'Archive/2026/vol_C/a.txt', { contentHash: 'aaa' }) },
    { tier: 'Archive', diskId: 'vol:F', record: record('cp_f2', 'vol:F', 'Archive/2026/vol_C/a.txt', { contentHash: 'AAA' }) },
  ]);
  const barePlan = planRedundancy({ diffs: [bareRec], existence: allPresent(bareRec), sourceExistence: new Map([['vol:C/a.txt', 'present']]), physicalKeyOf: phys, letterOf });
  assert.equal(barePlan.retire[0].hashOk, true, '前缀与大小写不同也算同一个 hash');
  assert.equal(barePlan.retireFiles, 1);

  // 要求层没达标：原版不能动，撤了就更补不上。
  const short = mk([{ tier: 'Archive', count: 2, offsite: true }], [placedOfSource('vol:C'), twoArchive[0]]);
  const shortPlan = planRedundancy({ diffs: [short], existence: allPresent(short), sourceExistence: new Map([['vol:C/a.txt', 'present']]), physicalKeyOf: phys, letterOf });
  assert.equal(shortPlan.retire.length, 0, 'Archive 只有 1 份，不许退役原版');

  // 原版所在层本身就被要求：它占着名额，不是错层。
  const hotWanted = mk([{ tier: 'Hot', count: 1 }, { tier: 'Archive', count: 1 }], [placedOfSource('vol:C'), twoArchive[0]]);
  const hotPlan = planRedundancy({ diffs: [hotWanted], existence: allPresent(hotWanted), sourceExistence: new Map([['vol:C/a.txt', 'present']]), physicalKeyOf: phys, letterOf });
  assert.equal(hotPlan.retire.length, 0, '规则要 Hot×1 时原版是合规的一份');

  // 盘上核不到原版：候选照列（界面要说明原因），但不给按钮。
  const ghostPlan = planRedundancy({ diffs: [base], existence: allPresent(base), sourceExistence: new Map([['vol:C/a.txt', 'ghost']]), physicalKeyOf: phys, letterOf });
  assert.equal(ghostPlan.retire.length, 1, '源盘上找不到时仍列出来，但不可点');
  assert.equal(ghostPlan.retire[0].retirable, false);
  assert.equal(ghostPlan.retire[0].sourceState, 'ghost');
  assert.equal(ghostPlan.retireFiles, 0, '源都不在了，不算可退役');

  // hash 对不上：源可能已经被改过，归档里那份不是它——列出来但不给按钮。
  const mismatched = mk([{ tier: 'Archive', count: 2, offsite: true }], [placedOfSource('vol:C'), ...twoArchive], { hash: 'sha256:bbb' });
  const bad = planRedundancy({ diffs: [mismatched], existence: allPresent(mismatched), sourceExistence: new Map([['vol:C/a.txt', 'present']]), physicalKeyOf: phys, letterOf });
  assert.equal(bad.retire.length, 1);
  assert.equal(bad.retire[0].hashOk, false, 'hash 不同就是内容可能已改');
  assert.equal(bad.retire[0].retirable, false);
  assert.equal(bad.retireFiles, 0, '缺证据不算可退役');
});

test('T34c 退役行带账上副本：份数、盘符、层达标都画出来，说清在等哪块盘', () => {
  const letterOf = (diskId) => ({ 'vol:C': 'C', 'vol:D': 'D', 'vol:F': 'F' })[diskId] || '';
  const diff = diffOf({
    copies: [{ tier: 'Archive', count: 2, offsite: true }],
    placed: [
      placedOfSource('vol:C'),
      { tier: 'Archive', diskId: 'vol:D', record: record('cp_d', 'vol:D', 'Archive/2026/vol_C/a.txt', { contentHash: 'sha256:aaa' }) },
      { tier: 'Archive', diskId: 'vol:F', record: record('cp_f', 'vol:F', 'Archive/2026/vol_C/a.txt', { contentHash: 'sha256:aaa' }) },
    ],
  });
  diff.spec.hash = 'sha256:aaa';
  diff.spec.sourcePath = 'C:\\Users\\vivia\\a.txt';
  const plan = planRedundancy({
    diffs: [diff],
    existence: allPresent(diff),
    sourceExistence: new Map([['vol:C/a.txt', 'unknown']]),
    physicalKeyOf: phys,
    letterOf,
  });
  const row = plan.retire[0];
  assert.equal(row.copyCount, 2, '行上要能直接说「副本 2」');
  assert.deepEqual(row.copies.map((copy) => copy.letter), ['D', 'F'], '副本落在哪两块盘要列出来');
  assert.ok(row.copies.every((copy) => copy.verified === true), '实核过的要标出来');
  assert.equal(row.tierState.find((one) => one.tier === 'Archive').have, 2, '要求层实有几份要算进来');

  const html = retireHtml({ redundancy: plan });
  assert.match(html, /副本 2（D: F:）/, '份数与盘符画在行上，不用点进去才看得见');
  assert.match(html, /Archive 2\/2/, '要求层「现几份 / 要几份」也要摊出来');
  assert.match(html, /还没核 C: 上这份/, 'unknown 要说清核的是哪块盘');
});

test('T34d 源盘上已没有这份：文案带盘符，且不再笼统说「还点不了」', () => {
  const letterOf = (diskId) => ({ 'vol:C': 'C' })[diskId] || '';
  const diff = diffOf({
    copies: [{ tier: 'Archive', count: 1 }],
    placed: [placedOfSource('vol:C'), { tier: 'Archive', diskId: 'vol:D', record: record('cp_d', 'vol:D', 'Archive/2026/vol_C/a.txt', { contentHash: 'sha256:aaa' }) }],
  });
  diff.spec.hash = 'sha256:aaa';
  diff.spec.sourcePath = 'C:\\Users\\vivia\\a.txt';
  const plan = planRedundancy({
    diffs: [diff],
    existence: allPresent(diff),
    sourceExistence: new Map([['vol:C/a.txt', 'ghost']]),
    physicalKeyOf: phys,
    letterOf,
  });
  const html = retireHtml({ redundancy: plan });
  assert.match(html, /C: 上已没有这份/, '要说清是哪块盘上没了');
  assert.doesNotMatch(html, /还没核源盘/, '「源盘」这个说法太含糊');
});

test('T34e 源核到了、副本没实核：照样给按钮，行上写「只在账上」', () => {
  const letterOf = (diskId) => ({ 'vol:C': 'C', 'vol:D': 'D' })[diskId] || '';
  const diff = diffOf({
    copies: [{ tier: 'Archive', count: 1 }],
    placed: [placedOfSource('vol:C'), { tier: 'Archive', diskId: 'vol:D', record: record('cp_d', 'vol:D', 'Archive/2026/vol_C/a.txt', { contentHash: 'sha256:aaa' }) }],
  });
  diff.spec.hash = 'sha256:aaa';
  diff.spec.sourcePath = 'C:\\Users\\vivia\\a.txt';
  const plan = planRedundancy({
    diffs: [diff],
    // 副本那份没实核（盘离线）：existence 里没有 cp_d，于是 verifiedOnly 为空。
    existence: new Map(),
    sourceExistence: new Map([['vol:C/a.txt', 'present']]),
    physicalKeyOf: phys,
    letterOf,
  });
  const row = plan.retire[0];
  assert.equal(row.sourceState, 'present', '源确实核到了');
  assert.equal(row.hashOk, true, '账上那份副本 hash 对得上');
  assert.equal(row.retirable, true, '口径：源实核 + 账上 hash 一致就能退，副本没实核不再是门槛');
  assert.equal(row.copyLedgerOnly, true, '副本只在账上，行上要标出来');

  const html = retireHtml({ redundancy: plan });
  assert.match(html, /data-action="tier-retire-source"/, '给按钮');
  assert.match(html, /只在账上（未实核）/, '证据只有账，就要写在行上');
  assert.doesNotMatch(html, /源在，副本没实核/, '不再拿「副本没实核」当阻塞理由');
  assert.doesNotMatch(html, /还没核 C: 上这份/, '源明明核到了，不能再说还没核源盘');
});

test('T34 原版退役的渲染：按钮字段齐全，hash 对不上不给按钮', () => {
  const html = retireHtml({
    redundancy: {
      retire: [{
        fileKey: 'vol:C/Users/vivia/a.txt', name: 'a.txt', rel: 'Users/vivia/a.txt',
        dir: 'Users/vivia', dirLabel: 'C:/Users/vivia', tier: 'Hot', letter: 'C',
        path: 'C:\\Users\\vivia\\a.txt', size: 100, hash: 'sha256:aaa', hashOk: true,
      }],
      retireBytes: 100,
    },
  });
  assert.match(html, /data-action="tier-retire-source"/, '可退役的要给按钮');
  assert.match(html, /data-path="C:\\Users\\vivia\\a\.txt"/);
  assert.match(html, /data-letter="C"/);
  assert.match(html, /退役\s*C:\s*这份/);
  assert.match(html, /原版该退役/);

  const noHash = retireHtml({
    redundancy: {
      retire: [{ fileKey: 'k', name: 'b.txt', tier: 'Hot', letter: 'C', path: 'C:\\b.txt', size: 10, hash: '', hashOk: false }],
      retireBytes: 0,
    },
  });
  assert.doesNotMatch(noHash, /tier-retire-source/, '缺 hash 不出按钮');
  assert.match(noHash, /缺 hash/);
  assert.equal(retireHtml({ redundancy: { retire: [] } }), '', '没有可退役的就不渲染整块');
});

test('T34b 批量退役：按目录分组给入口，不再有一个「退役全部」的全量按钮', () => {
  const ready = (i, size) => ({
    fileKey: `vol:C/d${i}.apk`, name: `d${i}.apk`, rel: `d${i}.apk`, dir: '', dirLabel: 'C:',
    tier: 'Hot', letter: 'C', path: `C:\\codes\\AllBackup\\d${i}.apk`, absDir: 'C:\\codes\\AllBackup',
    size, hash: `sha256:h${i}`, hashOk: true, sourceState: 'present', retirable: true,
  });
  const blocked = {
    fileKey: 'vol:C/x.apk', name: 'x.apk', rel: 'x.apk', dir: '', dirLabel: 'C:',
    tier: 'Hot', letter: 'C', path: 'C:\\codes\\AllBackup\\x.apk', absDir: 'C:\\codes\\AllBackup',
    size: 999, hash: '', hashOk: false, sourceState: 'present', retirable: false,
  };
  const dirs = [
    { key: 'c:\\codes\\allbackup', dir: 'C:\\codes\\AllBackup', depth: 0, letter: 'C', total: 3, candidates: 3, retirable: 2, bytes: 3072, allRetirable: false },
    { key: 'c:\\codes\\webdavcache', dir: 'C:\\codes\\WebDavCache', depth: 0, letter: 'C', total: 1, candidates: 1, retirable: 1, bytes: 512, allRetirable: true },
  ];
  const html = retireHtml({
    redundancy: { retire: [ready(1, 1024), ready(2, 2048), blocked], retireDirs: dirs, retireBytes: 3072 },
  });
  assert.doesNotMatch(html, /tier-retire-ready/, '全量按钮已经拆掉');
  assert.doesNotMatch(html, /退役全部可退役/, '不再有「一键退完七八千个」这种入口');
  assert.match(html, /data-action="tier-retire-scope"/, '批量入口按目录分组');
  assert.match(html, /data-scope-dir="c:\\codes\\allbackup"/, '入口带的是目录范围');
  assert.match(html, /data-files="2"/, '只数这一棵里现在真能退的');
  assert.match(html, /data-total="3"/, '这一棵一共几个也要带上，好算跳过了多少');
  assert.match(html, /退役「AllBackup」· 2 个/, '按钮上写清是哪一棵、几个');
  assert.match(html, /退役「WebDavCache」· 1 个/, '别的目录各自一个入口');
  assert.match(html, /退不了的 1 个不会被碰（1 个缺 hash）/, '要写清灰行不受影响，并说明卡在哪一头');
  assert.match(html, /不提供一键全量/, '说明为什么没有全量按钮');
  assert.match(html, /data-action="tier-retire-source"/, '逐行按钮还在，不是被批量按钮替换掉');

  const single = retireHtml({
    redundancy: { retire: [ready(1, 1024), blocked], retireDirs: dirs.slice(0, 1), retireBytes: 1024 },
  });
  assert.ok(!single.includes('tier-bulk'), '只剩一个能退时不给批量入口（目录行上的整棵按钮不算）');

  // 只有一棵树里有可退的：那句「只列最多的 N 棵」就别硬说，直接讲只有这一棵。
  const oneTree = retireHtml({
    redundancy: { retire: [ready(1, 1024), ready(2, 2048)], retireDirs: dirs.slice(0, 1), retireBytes: 3072 },
  });
  assert.match(oneTree, /只有这一棵树里有可退的/, '单棵树时别写「只列最多的 1 棵」');
  assert.doesNotMatch(oneTree, /只列可退最多的/, '没有更多树可选时不提截断');
});

// 目录级退役的公共夹具：一棵 `C:\Users\vivia\Docs` 下的树，每个文件两份 Archive（异地）。
function retireTreeFixture(bundleId = 'vol:C/Users/vivia/Docs') {
  const letterOf = (diskId) => ({ 'vol:C': 'C', 'vol:D': 'D', 'vol:F': 'F' })[diskId] || '';
  const twoArchive = (rel, hash) => [
    { tier: 'Archive', diskId: 'vol:D', record: record(`d_${rel}`, 'vol:D', `Archive/2026/vol_C/${rel}`, { contentHash: hash }) },
    { tier: 'Archive', diskId: 'vol:F', record: record(`f_${rel}`, 'vol:F', `Archive/2026/vol_C/${rel}`, { contentHash: hash }) },
  ];
  const fileDiff = (rel, { specHash = 'sha256:aaa', recHash = 'sha256:aaa' } = {}) => {
    const fullRel = `Users/vivia/Docs/${rel}`;
    const diff = diffOf({
      fileKey: `vol:C/${fullRel}`,
      rel,
      copies: [{ tier: 'Archive', count: 2, offsite: true }],
      placed: [placedOfSource('vol:C'), ...twoArchive(fullRel, recHash)],
    });
    diff.spec.bundleId = bundleId;
    diff.spec.hash = specHash;
    diff.spec.sourcePath = `C:\\Users\\vivia\\Docs\\${rel.split('/').join('\\')}`;
    return diff;
  };
  const planOf = (diffs) => {
    const existence = new Map();
    for (const diff of diffs) {
      for (const item of diff.placed) if (item.record?.id) existence.set(item.record.id, 'present');
    }
    const sourceExistence = new Map(diffs.map((diff) => [diff.fileKey, 'present']));
    return planRedundancy({ diffs, existence, sourceExistence, physicalKeyOf: phys, letterOf });
  };
  return { fileDiff, planOf };
}

test('T35 目录级退役：文件数按整棵子树算，缺一个就只给逐行', () => {
  const { fileDiff, planOf } = retireTreeFixture();
  const whole = planOf([fileDiff('a.txt'), fileDiff('2019/b.txt'), fileDiff('2021/c.txt')]);
  const rootDir = whole.retireDirs.find((dir) => dir.dir === 'C:\\Users\\vivia\\Docs');
  assert.ok(rootDir, 'bundle 根要作为目录级的一行出现');
  assert.equal(rootDir.total, 3, '根这一行的 total 是整棵子树的文件数，不是它直属的 1 个');
  assert.equal(rootDir.retirable, 3);
  assert.equal(rootDir.allRetirable, true);
  assert.equal(rootDir.bytes, 300, '体积也只算可退役的那几份');
  assert.equal(rootDir.letter, 'C');
  assert.equal(rootDir.depth, 0);
  const sub = whole.retireDirs.find((dir) => dir.dir === 'C:\\Users\\vivia\\Docs\\2019');
  assert.equal(sub.total, 1);
  assert.equal(sub.depth, 1);
  assert.equal(sub.allRetirable, true);

  // 混进一个 hash 对不上的：根与它所在目录都不能整棵，剩下的子目录照旧。
  const partial = planOf([
    fileDiff('a.txt'),
    fileDiff('2019/b.txt'),
    fileDiff('2021/c.txt'),
    fileDiff('2021/d.txt', { recHash: 'sha256:bbb' }),
  ]);
  const partialRoot = partial.retireDirs.find((dir) => dir.dir === 'C:\\Users\\vivia\\Docs');
  assert.equal(partialRoot.total, 4, '不能退的那个也要计入 total');
  assert.equal(partialRoot.retirable, 3);
  assert.equal(partialRoot.allRetirable, false, '整棵有条件：一个都不能少');
  const mixed = partial.retireDirs.find((dir) => dir.dir === 'C:\\Users\\vivia\\Docs\\2021');
  assert.equal(mixed.total, 2);
  assert.equal(mixed.retirable, 1);
  assert.equal(mixed.allRetirable, false);
  const clean = partial.retireDirs.find((dir) => dir.dir === 'C:\\Users\\vivia\\Docs\\2019');
  assert.equal(clean.allRetirable, true, '别的子目录不受牵连');
});

test('T36 目录级退役的渲染：目录行给整棵按钮，文件行挂在该目录下缩进；部分可退只报数', () => {
  const html = retireHtml({
    redundancy: {
      retire: [
        {
          fileKey: 'vol:C/Users/vivia/Docs/a.txt', name: 'a.txt', rel: 'Users/vivia/Docs/a.txt',
          absDir: 'C:\\Users\\vivia\\Docs', path: 'C:\\Users\\vivia\\Docs\\a.txt',
          tier: 'Hot', letter: 'C', size: 100, hash: 'sha256:aaa', hashOk: true, retirable: true,
        },
        {
          fileKey: 'vol:C/Users/vivia/Docs/2019/b.txt', name: 'b.txt', rel: 'Users/vivia/Docs/2019/b.txt',
          absDir: 'C:\\Users\\vivia\\Docs\\2019', path: 'C:\\Users\\vivia\\Docs\\2019\\b.txt',
          tier: 'Hot', letter: 'C', size: 100, hash: 'sha256:aaa', hashOk: true, retirable: true,
        },
      ],
      retireDirs: [
        { key: 'c:\\users\\vivia\\docs', dir: 'C:\\Users\\vivia\\Docs', depth: 0, letter: 'C', total: 2, candidates: 2, retirable: 2, bytes: 200, allRetirable: true },
        { key: 'c:\\users\\vivia\\docs\\2019', dir: 'C:\\Users\\vivia\\Docs\\2019', depth: 1, letter: 'C', total: 1, candidates: 1, retirable: 1, bytes: 100, allRetirable: true },
      ],
      retireBytes: 200,
    },
  });
  assert.ok(html.includes('data-action="tier-retire-dir"'), '整棵可退时目录行要给按钮');
  assert.ok(html.includes('data-dir="C:\\Users\\vivia\\Docs"'));
  assert.match(html, /退役整棵 · 2 个文件/);
  assert.ok(html.includes('data-parent-key="c:\\users\\vivia\\docs"'), '根下的文件挂到根这一行');
  assert.ok(html.includes('data-parent-key="c:\\users\\vivia\\docs\\2019"'), '子目录里的文件挂到子目录');
  assert.ok(html.includes('data-action="tier-retire-source"'), '文件行仍保留逐份退役');
  assert.match(html, /data-dir-key="c:\\users\\vivia\\docs\\2019"/, '子目录也要能折叠');
  // 折叠是按「祖先这一路有没有折着」算的（tier-dom.js 的 syncDirRows 靠 data-parent-key 往上爬）。
  // 目录行少了这个属性，折起父目录只藏住直属文件行，子目录还留在页面上——树就缩不起来。
  assert.match(html, /<tr class="tier-dir-row tier-dir-root" data-dir-key="c:\\users\\vivia\\docs" data-parent-key="">/,
    '根目录行没有上级，父键留空');
  assert.match(html, /<tr class="tier-dir-row" data-dir-key="c:\\users\\vivia\\docs\\2019" data-parent-key="c:\\users\\vivia\\docs">/,
    '子目录行要认得父目录，父目录折起来时它跟着藏');


  const partial = retireHtml({
    redundancy: {
      retire: [
        {
          fileKey: 'k1', name: 'a.txt', absDir: 'C:\\Users\\vivia\\Docs', path: 'C:\\Users\\vivia\\Docs\\a.txt',
          tier: 'Hot', letter: 'C', size: 100, hash: 'sha256:aaa', hashOk: true, retirable: true,
        },
        {
          fileKey: 'k2', name: 'b.txt', absDir: 'C:\\Users\\vivia\\Docs', path: 'C:\\Users\\vivia\\Docs\\b.txt',
          tier: 'Hot', letter: 'C', size: 100, hash: '', hashOk: false, retirable: false,
        },
      ],
      retireDirs: [
        { key: 'c:\\users\\vivia\\docs', dir: 'C:\\Users\\vivia\\Docs', depth: 0, letter: 'C', total: 2, candidates: 2, retirable: 1, bytes: 100, allRetirable: false },
      ],
      retireBytes: 100,
    },
  });
  assert.ok(!partial.includes('data-action="tier-retire-dir"'), '有一个退不了就不给整棵按钮');
  assert.match(partial, /1\/2 可退役/);
  // 部分可退也给一条路：只退这层能退的那 1 个，剩下的不碰、目录也不摘。
  assert.match(partial, /data-action="tier-retire-scope"/, '部分可退时给「退役这层可退的 N 个」');
  assert.match(partial, /data-files="1"/, '按钮上的数字跟 retirable 一致，不是 total');
  assert.match(partial, /data-total="2"/, '带上这棵树的文件数，确认框里要说清剩几个不碰');
  assert.match(partial, /data-scope-dir="c:\\users\\vivia\\docs"/, '范围键是规范化后的绝对路径');
  assert.match(partial, /退役这层可退的 1 个/);
  assert.doesNotMatch(partial, /tier-retire-scope[^>]*data-action="tier-retire-dir"/, '两个入口不会同时挂在同一行');
});

test('T29 原版所在层 want=0、但要求层没凑够：不出退役行，但要指明卡在哪一层', () => {
  const diff = diffOf({
    copies: [{ tier: 'Archive', count: 2, offsite: true }],
    placed: [
      placedOfSource(),
      { tier: 'Archive', diskId: 'vol:I', record: record('cp_i', 'vol:I', 'Archive/2026/vol_C/a.txt') },
    ],
  });
  const plan = planRedundancy({ diffs: [diff], existence: allPresent(diff), physicalKeyOf: phys });
  assert.equal(plan.retire.length, 0, 'Archive 只有 1 份，够不上 2 份，原版不许撤');
  assert.equal(plan.retireBlocked.length, 1, '但必须记进 blocked，不许静默消失');
  const row = plan.retireBlocked[0];
  assert.equal(row.reason, 'layers-not-met');
  assert.deepEqual(row.unmet.map((miss) => [miss.tier, miss.want, miss.have]), [['Archive', 2, 1]]);
  assert.equal(plan.retireBlockedByReason['layers-not-met'], 1);
});

test('T30 缺 hash 的 bundle 不判达标，但要说明「为什么没出现」', () => {
  const diff = { ...diffOf({ copies: [{ tier: 'Archive', count: 1 }], placed: [placedOfSource()] }), status: 'insufficient' };
  const plan = planRedundancy({ diffs: [diff], existence: allPresent(diff), physicalKeyOf: phys });
  assert.equal(plan.retire.length, 0);
  assert.equal(plan.retireBlocked[0].reason, 'bundle-incomplete-or-no-hash');
});

test('T31 原版本来就在需要它的层：只计数，不进 blocked', () => {
  const diff = diffOf({ copies: [{ tier: 'Hot', count: 1 }, { tier: 'Cold', count: 1 }], placed: [placedOfSource()] });
  const plan = planRedundancy({ diffs: [diff], existence: allPresent(diff), physicalKeyOf: phys });
  assert.equal(plan.retire.length, 0);
  assert.equal(plan.retireBlocked.length, 0, '正常文件的噪音不许灌进 blocked');
  assert.equal(plan.retireSourceStays, 1);
});

test('T32 渲染：retire 为空但 blocked 非空，块不能整块消失', () => {
  const html = retireHtml({
    redundancy: {
      retire: [],
      retireDirs: [],
      retireBytes: 0,
      retireBlocked: [
        { fileKey: 'k1', name: 'AllBackup.apk', rel: 'AllBackup.apk', reason: 'layers-not-met', tier: 'Hot', letter: 'C', unmet: [{ tier: 'Archive', want: 2, have: 1, offsite: true }], rulePath: ['alias:archive→use:rare', 'base:normal.rare'] },
        { fileKey: 'k2', name: 'b.apk', rel: 'b.apk', reason: 'bundle-incomplete-or-no-hash', tier: 'Hot', size: 10 },
      ],
      retireBlockedByReason: { 'layers-not-met': 1, 'bundle-incomplete-or-no-hash': 1 },
      retireSourceStays: 7,
    },
  });
  assert.notEqual(html, '', '全是 blocked 时也要出块');
  assert.match(html, /data-tier-block="retire"/);
  assert.match(html, /0 个可退役/);
  assert.match(html, /另有 2 个没进列表/);
  assert.match(html, /要求层还没凑够/);
  assert.match(html, /Archive 要 2 份、现 1 份（含异地）/);
  assert.match(html, /缺 hash，没法判达标/);
  assert.match(html, /另有 7 个原版本来就在需要它的那一层/);
  assert.doesNotMatch(html, /tier-table/, '没有可退役行就不出空表');
});

test('T33 「没进列表」按目录收拢：目录行先出，文件行等点开才算', () => {
  const diff = diffOf({
    fileKey: 'vol:C/AllBackup/a.apk',
    rel: 'a.apk',
    copies: [{ tier: 'Archive', count: 2, offsite: true }],
    placed: [placedOfSource()],
    status: 'satisfied',
  });
  diff.spec.bundleId = 'vol:C/AllBackup';
  diff.spec.sourcePath = 'C:\\Users\\vivia\\AllBackup\\a.apk';
  const plan = planRedundancy({ diffs: [diff], existence: allPresent(diff), physicalKeyOf: phys });
  assert.equal(plan.retire.length, 0);
  assert.equal(plan.retireBlocked.length, 1);
  assert.equal(plan.retireBlocked[0].absDir, 'C:\\Users\\vivia\\AllBackup', '文件行要带父目录，点开时按它筛');
  assert.equal(plan.retireBlockedDirs.length, 1, '目录聚合只有这一条');
  const dir = plan.retireBlockedDirs[0];
  assert.equal(dir.key, 'b:c:\\users\\vivia\\allbackup');
  assert.equal(dir.total, 1);
  assert.equal(dir.byReason['layers-not-met'], 1);

  const html = retireHtml({
    redundancy: { retire: [], retireDirs: [], retireBytes: 0, retireBlocked: plan.retireBlocked, retireBlockedDirs: plan.retireBlockedDirs },
  });
  assert.match(html, /data-action="tier-retire-blocked-toggle"/, '目录行给可点开的折叠按钮');
  assert.match(html, /data-blocked-dir="C:\\Users\\vivia\\AllBackup"/);
  assert.match(html, /要求层没凑够 1/, '目录行写清原因分布');
  assert.doesNotMatch(html, /a\.apk<\/td>/, '文件行不预先铺进 DOM');

  const rowsHtml = retireBlockedFilesHtml(plan.retireBlocked, dir.key);
  assert.match(rowsHtml, /data-parent-key="b:c:\\users\\vivia\\allbackup"/);
  assert.match(rowsHtml, /a\.apk/);
  assert.match(rowsHtml, /Archive 要 2 份、现 0 份（含异地）/);
});

test('T34 副本在账上、却没算进任何层：要说清「那两份在 D: F:，但没登记层」', () => {
  const diff = diffOf({
    fileKey: 'vol:C/pic/a.jpg',
    rel: 'a.jpg',
    copies: [{ tier: 'Archive', count: 2, offsite: true }],
    placed: [placedOfSource()],
  });
  diff.spec.bundleId = 'vol:C/pic';
  diff.spec.sourcePath = 'C:\\Users\\vivia\\pic\\a.jpg';
  diff.offTier = [
    { diskId: 'vol:D', letter: 'D', size: 100, record: record('cp_d', 'vol:D', 'Archive/2026/a.jpg') },
    { diskId: 'vol:F', letter: 'F', size: 100, record: record('cp_f', 'vol:F', 'Archive/2026/a.jpg') },
  ];
  const letterOf = (id) => ({ 'vol:D': 'D', 'vol:F': 'F' })[id] || '';
  const plan = planRedundancy({ diffs: [diff], existence: allPresent(diff), physicalKeyOf: phys, letterOf });
  assert.equal(plan.retire.length, 0);
  const row = plan.retireBlocked[0];
  assert.equal(row.reason, 'layers-not-met');
  assert.equal(row.offTierCopies, 2, '账上那两份副本要数出来');
  assert.deepEqual(row.offTierDisks, ['D', 'F']);
  assert.ok(row.tierState.some((state) => state.tier === 'Archive' && state.want === 2 && state.have === 0), 'Archive 要 2、现 0 必须在 tierState 里');

  const html = retireBlockedFilesHtml([row], 'b:c:\\users\\vivia\\pic');
  assert.match(html, /Archive 要 2 份、现 0 份（含异地）/);
  assert.match(html, /另有 2 份副本记在 D:、F: 上，这几块盘没登记进任何层，所以不算份数/);
});

test('T34b 别的层已经有份数：tierState 要把「Cold 现 2 份」也写出来', () => {
  const diff = diffOf({
    fileKey: 'vol:C/pic/b.jpg',
    rel: 'b.jpg',
    copies: [{ tier: 'Archive', count: 2, offsite: true }],
    placed: [
      placedOfSource(),
      { tier: 'Cold', diskId: 'vol:D', record: record('cp_d', 'vol:D', 'Cold/2026/b.jpg') },
      { tier: 'Cold', diskId: 'vol:F', record: record('cp_f', 'vol:F', 'Cold/2026/b.jpg') },
    ],
  });
  diff.spec.bundleId = 'vol:C/pic';
  diff.spec.sourcePath = 'C:\\Users\\vivia\\pic\\b.jpg';
  const plan = planRedundancy({ diffs: [diff], existence: allPresent(diff), physicalKeyOf: phys });
  const row = plan.retireBlocked[0];
  assert.equal(row.offTierCopies, 0, '这两份有层，不算层外');
  const html = retireBlockedFilesHtml([row], 'b:c:\\users\\vivia\\pic');
  assert.match(html, /Archive 要 2 份、现 0 份（含异地）/);
  assert.match(html, /Cold 不要求、现 2 份/, '副本被算在 Cold 上，必须写出来');
});

// 盘离线读不到容量时，probeCopyExistence 一律返回 unknown——那不是「没有」，只是这回没核到。
// 把它当 0 份，就会出现「明明有两份副本，退役区却说现 0 份」：份数必须先认出账上的实物。
function offlineDiff() {
  const diff = diffOf({
    copies: [{ tier: 'Archive', count: 2, offsite: true }],
    placed: [
      placedOfSource(),
      { tier: 'Archive', diskId: 'vol:G', record: record('cp_g', 'vol:G', 'Archive/2026/vol_C/a.txt') },
      { tier: 'Archive', diskId: 'vol:D', record: record('cp_d', 'vol:D', 'Archive/2026/vol_C/a.txt') },
    ],
  });
  diff.spec.hash = 'sha256:x';
  diff.spec.sourcePath = 'C:\\Users\\vivia\\a.txt';
  return diff;
}

test('T38 两份副本都在离线盘上：仍算凑够，候选照列，按账给按钮并标「只在账上」', () => {
  const diff = offlineDiff();
  const existence = new Map([['cp_g', 'unknown'], ['cp_d', 'unknown']]);
  const letterOf = (diskId) => ({ 'vol:C': 'C', 'vol:D': 'D', 'vol:G': 'G' })[diskId] || '';
  const plan = planRedundancy({
    diffs: [diff],
    existence,
    sourceExistence: new Map([['vol:C/a.txt', 'present']]),
    physicalKeyOf: phys,
    letterOf,
  });
  assert.equal(plan.retire.length, 1, '凑够了就要进退役区，不能被 unknown 挡回「缺份数」');
  const row = plan.retire[0];
  assert.equal(row.hashOk, true);
  assert.equal(row.retirable, true, '源实核 + 账上 hash 一致就给按钮（副本盘离线不再是门槛）');
  assert.equal(row.copyLedgerOnly, true, '两份都只在账上，行上要说清');
  assert.equal(row.reason, 'off-tier-source');
  assert.equal(plan.droppableCopies, 0, 'unknown 不进可撤集合');
  assert.equal(plan.retireBlocked.length, 0);
});

test('T39 只有一份在离线盘上：算 1 份并说清「其中 1 份盘上没核到」', () => {
  const diff = diffOf({
    copies: [{ tier: 'Archive', count: 2, offsite: true }],
    placed: [
      placedOfSource(),
      { tier: 'Archive', diskId: 'vol:D', record: record('cp_d', 'vol:D', 'Archive/2026/vol_C/a.txt') },
    ],
  });
  diff.spec.hash = 'sha256:x';
  const plan = planRedundancy({
    diffs: [diff],
    existence: new Map([['cp_d', 'unknown']]),
    physicalKeyOf: phys,
  });
  const row = plan.retireBlocked[0];
  assert.equal(row.reason, 'layers-not-met', '还差 1 份，确实进不了退役');
  const archive = row.tierState.find((state) => state.tier === 'Archive');
  assert.equal(archive.have, 1, '账上那份要算进份数');
  assert.equal(archive.unverified, 1);
  assert.equal(archive.want, 2);
  const html = retireBlockedFilesHtml([row], 'b:c:\\users\\vivia');
  assert.match(html, /Archive 要 2 份、现 1 份（含异地）（其中 1 份盘上没核到）/);
});

test('T40 账上有、盘上确实没了（ghost）：不算份数', () => {
  const diff = diffOf({
    copies: [{ tier: 'Archive', count: 2, offsite: true }],
    placed: [
      placedOfSource(),
      { tier: 'Archive', diskId: 'vol:D', record: record('cp_d', 'vol:D', 'Archive/2026/vol_C/a.txt') },
    ],
  });
  diff.spec.hash = 'sha256:x';
  const plan = planRedundancy({
    diffs: [diff],
    existence: new Map([['cp_d', 'ghost']]),
    physicalKeyOf: phys,
  });
  assert.equal(plan.retire.length, 0);
  const archive = plan.retireBlocked[0].tierState.find((state) => state.tier === 'Archive');
  assert.equal(archive.have, 0, 'ghost 是「真的没了」，不能算份数');
  assert.equal(archive.unverified, 0);
});

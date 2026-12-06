// 规则矩阵与标签取值的编辑：纯函数，不碰盘、不碰 DOM。
//
// 只测真正会出错的事：改一格不能顺手改别的格、copies 与 index-only 不能共存、
// 加取值必须真的长出规则（否则会被静默按 normal 兜底）、删取值不能把配置删空。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { matrixModel, normalizeConfig, resolveSpec, unknownCellPolicy, labelMeaning } from '../web/tier-model.js';
import {
  setTierCellCopies,
  setTierCellKeep,
  addTierLabelValue,
  removeTierLabelValue,
  setTierUnknownCell,
  fillTierMatrix,
} from '../web/tier-actions.js';
import { renderTierHtml } from '../web/tier-view.js';

const here = path.dirname(fileURLToPath(import.meta.url));

async function rawConfig() {
  const template = JSON.parse(await fs.readFile(path.join(here, '..', 'configs', 'tier-config.template.json'), 'utf8'));
  return {
    ...template,
    tiers: [
      { id: 'Stage', alwaysOnline: true, disks: ['vol-stage'] },
      { id: 'Hot', alwaysOnline: true, disks: ['vol-hot'] },
      { id: 'Cold', alwaysOnline: false, disks: ['vol-cold'] },
      { id: 'Archive', alwaysOnline: false, offsite: true, disks: ['vol-archive'] },
    ],
  };
}

const cellOf = (model, ret, use) => model.cells.find((cell) => cell.ret === ret && cell.use === use);

test('matrixModel：按 labels 摊成九格，缺格与「同 normal」都要标出来', async () => {
  const model = matrixModel({ rawConfig: await rawConfig() });
  assert.deepEqual(model.rows, ['hard', 'normal', 'easy']);
  assert.deepEqual(model.cols, ['frequent', 'migration', 'rare']);
  assert.equal(model.cells.length, 9);
  assert.equal(model.missingCount, 0);

  const hardFrequent = cellOf(model, 'hard', 'frequent');
  assert.equal(hardFrequent.total, 3, 'Hot×1 + Cold×2 合计 3 份');
  assert.deepEqual(hardFrequent.copies.map((copy) => copy.tier), ['Hot', 'Cold']);
  assert.equal(hardFrequent.copies[1].offsite, true);
  assert.equal(hardFrequent.hash, 'sha256');

  const easyRare = cellOf(model, 'easy', 'rare');
  assert.equal(easyRare.keep, 'index-only');
  assert.equal(easyRare.total, 0);

  // hard.rare 与 normal.rare 内容不同（多了 avoid Hot），不算「同 normal」
  assert.equal(cellOf(model, 'hard', 'rare').sameAsNormal, false);
});

test('matrixModel：配置里没有 labels 时退回三档默认，不至于渲染成空表', () => {
  const model = matrixModel({ rawConfig: { tiers: [], ruleEngine: { baseMatrix: {} } } });
  assert.deepEqual(model.rows, ['hard', 'normal', 'easy']);
  assert.deepEqual(model.cols, ['frequent', 'migration', 'rare']);
  assert.equal(model.missingCount, 9);
  assert.equal(model.labels.ret.fallback, true);
});

test('释义：ret/use/size/sec 每个值都有一句人话，阈值与默认值也给出来', async () => {
  const model = matrixModel({ rawConfig: await rawConfig() });
  assert.match(model.meanings.ret.hard, /最高保留/);
  assert.match(model.meanings.ret.easy, /可弃/);
  assert.match(model.meanings.use.frequent, /日常在用/);
  assert.match(model.meanings.use.rare, /冷存/);
  assert.match(model.meanings.size.large, /超过/);
  assert.match(model.meanings.sec.license, /审计/);
  assert.deepEqual(model.sizeThresholds, { small: 100, medium: 1024 });
  assert.equal(model.defaults.use, 'migration');

  // 每个进矩阵的值都必须有释义，不能出现「有值但没人解释」的空档
  for (const [dim, values] of [['ret', model.rows], ['use', model.cols]]) {
    for (const value of values) {
      assert.ok(model.meanings[dim][value], `${dim}:${value} 缺释义`);
    }
  }
});

test('labelMeaning：配置里写了 meanings 就以配置为准，没写就用内置默认', async () => {
  const before = await rawConfig();
  before.labels.ret = { ...before.labels.ret, meanings: { hard: '这条是我自己写的说明' } };
  const model = matrixModel({ rawConfig: before });
  assert.equal(model.meanings.ret.hard, '这条是我自己写的说明');
  assert.match(model.meanings.ret.normal, /普通/, '没覆盖的值仍走默认');
  assert.equal(labelMeaning('ret', 'unknown-value', before), '');
});

test('setTierCellCopies：只改目标格，其他格与同格其他字段原样保留', async () => {
  const before = await rawConfig();
  const next = setTierCellCopies(before, {
    ret: 'hard',
    use: 'frequent',
    copies: [{ tier: 'Cold', count: 2 }, { tier: 'Archive', count: 1, offsite: true }],
  });

  const cell = next.ruleEngine.baseMatrix.hard.frequent;
  assert.deepEqual(cell.copies, [
    { tier: 'Cold', count: 2 },
    { tier: 'Archive', count: 1, offsite: true },
  ]);
  assert.equal(cell.hash, 'sha256', 'hash 这类同格字段不能被抹掉');
  // 其他格没被碰
  assert.deepEqual(next.ruleEngine.baseMatrix.hard.rare, before.ruleEngine.baseMatrix.hard.rare);
  assert.deepEqual(next.ruleEngine.baseMatrix.normal.frequent, before.ruleEngine.baseMatrix.normal.frequent);
  // 原对象不被改
  assert.equal(before.ruleEngine.baseMatrix.hard.frequent.copies.length, 2);
});

test('setTierCellCopies：空数组 = 这一格不要求副本；非法层名被丢掉', async () => {
  const before = await rawConfig();
  const next = setTierCellCopies(before, {
    ret: 'normal',
    use: 'migration',
    copies: [{ tier: '', count: 2 }, { tier: 'Cold', count: 0 }],
  });
  const cell = next.ruleEngine.baseMatrix.normal.migration;
  assert.deepEqual(cell.copies, [{ tier: 'Cold', count: 1 }], '空层名丢掉，份数下限 1');

  const empty = setTierCellCopies(before, { ret: 'normal', use: 'migration', copies: [] });
  assert.equal(empty.ruleEngine.baseMatrix.normal.migration.copies.length, 0);
});

test('setTierCellCopies 与 setTierCellKeep 互斥：不会写出一格「既有副本又仅索引」', async () => {
  const before = await rawConfig();
  const withCopies = setTierCellCopies(before, {
    ret: 'easy', use: 'migration', copies: [{ tier: 'Hot', count: 1 }],
  });
  assert.equal(withCopies.ruleEngine.baseMatrix.easy.migration.keep, undefined);

  const indexOnly = setTierCellKeep(before, { ret: 'easy', use: 'migration', keep: 'index-only' });
  assert.equal(indexOnly.ruleEngine.baseMatrix.easy.migration.keep, 'index-only');
  assert.equal(indexOnly.ruleEngine.baseMatrix.easy.migration.copies, undefined, '开了仅索引就不该留 copies');

  // easy.frequent 本来有 copies，开 keep 后也不能两样都在
  const frequentIndexOnly = setTierCellKeep(before, { ret: 'easy', use: 'frequent', keep: 'index-only' });
  assert.equal(frequentIndexOnly.ruleEngine.baseMatrix.easy.frequent.copies, undefined);

  const restored = setTierCellKeep(indexOnly, { ret: 'easy', use: 'migration', keep: '' });
  assert.equal(restored.ruleEngine.baseMatrix.easy.migration.keep, undefined);
});

test('addTierLabelValue：加 ret 取值会按 normal 那一行补齐三格', async () => {
  const before = await rawConfig();
  const { config, filled } = addTierLabelValue(before, { dim: 'ret', value: 'archive' });

  assert.deepEqual(config.labels.ret.values, ['hard', 'normal', 'easy', 'archive']);
  assert.deepEqual(filled.sort(), ['archive.frequent', 'archive.migration', 'archive.rare']);
  for (const use of ['frequent', 'migration', 'rare']) {
    assert.deepEqual(
      config.ruleEngine.baseMatrix.archive[use],
      before.ruleEngine.baseMatrix.normal[use],
      `archive.${use} 应该照抄 normal.${use}`,
    );
  }
  // 原来的九格没被改
  assert.deepEqual(config.ruleEngine.baseMatrix.hard, before.ruleEngine.baseMatrix.hard);
});

test('addTierLabelValue：加 use 取值会补到每一行；重复值报错不动配置', async () => {
  const before = await rawConfig();
  const { config, filled } = addTierLabelValue(before, { dim: 'use', value: 'archive' });
  assert.deepEqual(filled.sort(), ['easy.archive', 'hard.archive', 'normal.archive']);
  assert.deepEqual(config.ruleEngine.baseMatrix.easy.archive, before.ruleEngine.baseMatrix.easy.rare === undefined
    ? before.ruleEngine.baseMatrix.normal.migration
    : before.ruleEngine.baseMatrix.normal.migration);

  const dup = addTierLabelValue(before, { dim: 'ret', value: 'hard' });
  assert.match(dup.error, /已经在/);
  assert.equal(dup.config, before, '报错时原样返回，不发生任何写入');

  const blank = addTierLabelValue(before, { dim: 'ret', value: '  ' });
  assert.ok(blank.error);
});

test('removeTierLabelValue：删 ret 会连带删掉整行，unknownCell 指向它时退回 normal', async () => {
  const before = setTierUnknownCell(await rawConfig(), { to: 'easy', audit: true });
  const { config, removedCells } = removeTierLabelValue(before, { dim: 'ret', value: 'easy' });

  assert.deepEqual(removedCells.sort(), ['easy.frequent', 'easy.migration', 'easy.rare']);
  assert.equal(config.ruleEngine.baseMatrix.easy, undefined);
  assert.equal(config.ruleEngine.unknownCell.to, 'normal', '兜底行被删了，必须退回 normal');
  assert.equal(config.ruleEngine.unknownCell.audit, true);
});

test('removeTierLabelValue：删 use 会删掉每一行的这一列；最后一个取值不许删', async () => {
  const before = await rawConfig();
  const { config, removedCells } = removeTierLabelValue(before, { dim: 'use', value: 'rare' });
  assert.deepEqual(removedCells.sort(), ['easy.rare', 'hard.rare', 'normal.rare']);
  for (const ret of ['hard', 'normal', 'easy']) {
    assert.equal(config.ruleEngine.baseMatrix[ret].rare, undefined);
    assert.ok(config.ruleEngine.baseMatrix[ret].frequent, '别的列不该被动');
  }

  const one = removeTierLabelValue(
    { ...before, labels: { ...before.labels, ret: { ...before.labels.ret, values: ['normal'] } } },
    { dim: 'ret', value: 'normal' },
  );
  assert.match(one.error, /至少要留一个/);
});

test('fillTierMatrix：只补缺失格，已有格一个都不覆盖', async () => {
  const before = await rawConfig();
  delete before.ruleEngine.baseMatrix.normal.rare;
  const { config, filled } = fillTierMatrix(before);
  assert.deepEqual(filled, ['normal.rare']);
  assert.deepEqual(config.ruleEngine.baseMatrix.normal.rare, config.ruleEngine.baseMatrix.normal.migration);
  assert.deepEqual(config.ruleEngine.baseMatrix.hard, before.ruleEngine.baseMatrix.hard);
});

test('unknownCellPolicy：对象才真正生效，旧字符串只标 legacy 不改变行为', async () => {
  const before = await rawConfig();
  assert.equal(unknownCellPolicy({ unknownCell: 'fallback-to-normal + 审计告警' }).legacy, true);
  assert.equal(unknownCellPolicy({ unknownCell: 'fallback-to-normal + 审计告警' }).to, 'normal');
  assert.deepEqual(unknownCellPolicy({ unknownCell: { to: 'hard', audit: false } }), { to: 'hard', audit: false, legacy: false });

  const next = setTierUnknownCell(before, { to: 'hard', audit: false });
  assert.deepEqual(next.ruleEngine.unknownCell, { to: 'hard', audit: false });
  assert.equal(typeof before.ruleEngine.unknownCell, 'string', '原配置没被改');
});

test('resolveSpec：缺格按 unknownCell.to 指定的行走，不再写死 normal', async () => {
  const before = setTierUnknownCell(await rawConfig(), { to: 'hard', audit: true });
  before.labels.ret.values = ['hard', 'normal', 'easy', 'archive'];
  // archive 这一行故意不建，触发未知格
  const cfg = normalizeConfig(before);
  const spec = resolveSpec(
    { fileKey: 'vol:vol-cold/x/a.bin', name: 'a.bin', rel: 'x/a.bin', size: 10, hash: 'sha256:a', tags: ['ret:archive', 'use:rare'] },
    cfg,
  );
  assert.deepEqual(spec.copies.map((copy) => [copy.tier, copy.count]), [['Cold', 1], ['Archive', 1]]);
  assert.ok(spec.rulePath.some((item) => item.includes('unknownCell:archive.rare->hard.rare')), spec.rulePath.join(','));
  const note = spec.notes.find((item) => item.code === 'unknownCell');
  assert.equal(note.to, 'hard');
  assert.equal(note.audit, true);
});

test('resolveSpec：旧字符串形式仍退回 normal（不因为改成可配置而改变既有行为）', async () => {
  const before = await rawConfig();
  assert.equal(typeof before.ruleEngine.unknownCell, 'string');
  before.labels.ret.values = ['hard', 'normal', 'easy', 'archive'];
  const spec = resolveSpec(
    { fileKey: 'vol:vol-cold/x/b.bin', name: 'b.bin', rel: 'x/b.bin', size: 10, hash: 'sha256:b', tags: ['ret:archive', 'use:migration'] },
    normalizeConfig(before),
  );
  assert.ok(spec.rulePath.some((item) => item.includes('unknownCell:archive.migration->normal.migration')));
});

test('renderTierHtml：矩阵面板可展开编辑，并提示缺格', async () => {
  const before = await rawConfig();
  delete before.ruleEngine.baseMatrix.normal.rare;
  const model = matrixModel({ rawConfig: before });
  const html = renderTierHtml({
    missingConfig: false,
    generatedAt: 1700000000000,
    matrix: model,
    cards: {
      stage: { tier: 'Stage', disks: [], worstPercent: -1, warnPercent: 80 },
      queue: { total: 0, executable: 0, groups: 0, overdue: 0, pendingLanded: false },
      online: { total: 0, online: 0 },
      verify: { anomalies: 0 },
      fleet: null,
    },
    alerts: [],
    degraded: [],
    fleet: null,
    devices: [],
    queue: [],
    groups: [],
    files: [],
    summary: { files: 0, bytes: 0, byStatus: {}, byTier: {}, violations: 0 },
    tiers: [],
    editor: null,
  });

  assert.ok(html.includes('规则矩阵'), '缺矩阵区块');
  assert.ok(html.includes('保留等级'), '缺 ret 维度的释义标题');
  assert.ok(html.includes('使用方式'), '缺 use 维度的释义标题');
  assert.ok(html.includes('最高保留'), '缺 hard 的释义');
  assert.ok(html.includes('日常在用'), '缺 frequent 的释义');
  assert.ok(html.includes('冷存'), '缺 rare 的释义');
  assert.ok(html.includes('100 MB'), '体积档要给阈值');
  assert.ok(html.includes('data-action="tier-rule-open"'), '格子要能点开');
  assert.ok(html.includes('data-action="tier-rule-add"'), '要能加一份副本');
  assert.ok(html.includes('data-action="tier-label-add"'), '标签要能加取值');
  assert.ok(html.includes('data-action="tier-unknown-cell"'), '未知格兜底要能选');
  assert.ok(html.includes('缺格'), '缺格要显式提示');
  assert.ok(html.includes('Hard') === false, '层名按配置原样输出');
  assert.ok(!html.includes('undefined'), '页面上出现了 undefined');
  assert.ok(!html.includes('NaN'), '页面上出现了 NaN');
});
// 规则矩阵与标签取值的编辑：纯函数，不碰盘、不碰 DOM。
//
// 只测真正会出错的事：改一格不能顺手改别的格、copies 与 index-only 不能共存、
// 加取值必须真的长出规则（否则会被静默按 normal 兜底）、删取值不能把配置删空。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { matrixModel, normalizeConfig, resolveSpec, unknownCellPolicy, labelMeaning, parseTierTags } from '../web/tier-model.js';
import {
  setTierCellCopies,
  setTierCellKeep,
  addTierLabelValue,
  removeTierLabelValue,
  setTierUnknownCell,
  setTierAlias,
  removeTierAlias,
  fillTierMatrix,
} from '../web/tier-actions.js';
import { renderTierHtml, renderConfigHtml, configBlocks, tierBlocks } from '../web/tier-view.js';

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

test('renderConfigHtml：矩阵面板可展开编辑，并提示缺格', async () => {
  const before = await rawConfig();
  delete before.ruleEngine.baseMatrix.normal.rare;
  const model = matrixModel({ rawConfig: before });
  const html = renderConfigHtml({
    path: 'tier/config/tier-config.json',
    connected: true,
    sync: null,
    degraded: [],
    missingConfig: false,
    generatedAt: 1700000000000,
    matrix: model,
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

test('parseTierTags：普通标签按别名摊成维度标签，大小写不敏感', async () => {
  const cfg = normalizeConfig(await rawConfig());
  const labels = { ...cfg.labels, aliases: { ARCHIVE: ['ret:normal', 'use:rare'] } };

  const upper = parseTierTags(['ARCHIVE'], labels);
  assert.equal(upper.ret, 'normal');
  assert.equal(upper.use, 'rare');
  assert.deepEqual(upper.aliased, [{ tag: 'ARCHIVE', dims: ['ret:normal', 'use:rare'] }]);
  assert.equal(upper.unknown.length, 0);

  const lower = parseTierTags(['  archive '], labels);
  assert.equal(lower.use, 'rare', 'ufs 里大小写不会统一，必须忽略大小写');
});

test('parseTierTags：文件自己写的维度标签覆盖别名展开的值', async () => {
  const cfg = normalizeConfig(await rawConfig());
  const labels = { ...cfg.labels, aliases: { ARCHIVE: ['ret:normal', 'use:rare'] } };
  const parsed = parseTierTags(['ARCHIVE', 'use:frequent'], labels);
  assert.equal(parsed.ret, 'normal', '别名给的 ret 保留');
  assert.equal(parsed.use, 'frequent', '显式写的覆盖别名');
  assert.equal(parsed.unknown.length, 0, '覆盖不算冲突，不该报警');
});

test('别名：映射到不存在的取值要报错，否则页面上看着配好了实际没生效', async () => {
  const before = await rawConfig();
  before.labels.aliases = {
    ARCHIVE: ['ret:archived', 'use:rare'],
    BAD: ['nope:normal'],
    EMPTY: [],
  };
  const cfg = normalizeConfig(before);
  const codes = cfg.errors.map((error) => error.code);
  assert.ok(codes.includes('alias.invalid'), `缺 alias.invalid：${codes.join(',')}`);
  assert.ok(codes.includes('alias.format'), '缺 alias.format');
  assert.ok(codes.includes('alias.empty'), '缺 alias.empty');

  // 值不在配置里的那一维被丢掉，进 unknown 并标明是别名带来的。
  const parsed = parseTierTags(['ARCHIVE'], before.labels);
  assert.equal(parsed.ret, null);
  assert.equal(parsed.use, 'rare');
  assert.equal(parsed.unknown[0].viaAlias, true);
});

test('setTierAlias / removeTierAlias：只写一个键，不改别的别名与矩阵', async () => {
  const before = await rawConfig();
  const one = setTierAlias(before, { alias: 'ARCHIVE', dims: { ret: 'normal', use: 'rare' } });
  assert.deepEqual(one.config.labels.aliases, { ARCHIVE: ['ret:normal', 'use:rare'] });
  assert.ok(!('ARCHIVE' in (before.labels.aliases || {})), '原配置没被改');

  const two = setTierAlias(one.config, { alias: '备份', dims: { ret: 'hard' } });
  assert.deepEqual(two.config.labels.aliases, { ARCHIVE: ['ret:normal', 'use:rare'], 备份: ['ret:hard'] });
  assert.deepEqual(two.config.ruleEngine.baseMatrix, one.config.ruleEngine.baseMatrix, '矩阵不该被动');

  // 只改大小写视为同一个别名，不留两条。
  const renamed = setTierAlias(two.config, { alias: 'Archive', dims: { use: 'frequent' } });
  assert.deepEqual(Object.keys(renamed.config.labels.aliases).sort(), ['Archive', '备份']);
});

test('setTierAlias：空名、像维度标签、非法取值都要挡住', async () => {
  const before = await rawConfig();
  assert.equal(setTierAlias(before, { alias: '', dims: { ret: 'normal' } }).error, '别名不能为空');
  assert.ok(setTierAlias(before, { alias: 'ret:x', dims: { use: 'rare' } }).error.includes('维度标签'));
  assert.ok(setTierAlias(before, { alias: 'A', dims: {} }).error.includes('至少'));
  const bad = setTierAlias(before, { alias: 'A', dims: { ret: 'archived' } });
  assert.ok(bad.error.includes('archived'), bad.error);
  assert.equal(bad.config, before, '报错时配置原样返回');
});

test('removeTierAlias：删最后一个后把 labels.aliases 收走，不留空壳', async () => {
  const before = await rawConfig();
  const added = setTierAlias(before, { alias: 'ARCHIVE', dims: { use: 'rare' } });
  const removed = removeTierAlias(added.config, { alias: 'archive' });
  assert.equal(removed.removed, 'ARCHIVE', '删除也不区分大小写');
  assert.equal(removed.config.labels.aliases, undefined);
  assert.ok(removeTierAlias(before, { alias: 'NOPE' }).error.includes('NOPE'));
});

test('resolveSpec：只打 ARCHIVE 的文件按别名映射的格子落副本，规则路径留痕', async () => {
  const before = await rawConfig();
  before.labels.aliases = { ARCHIVE: ['ret:normal', 'use:rare'] };
  const cfg = normalizeConfig(before);
  const spec = resolveSpec(
    { fileKey: 'vol:vol-cold/x/c.bin', name: 'c.bin', rel: 'x/c.bin', size: 10, hash: 'sha256:c', tags: ['ARCHIVE'] },
    cfg,
  );
  assert.equal(spec.ret, 'normal');
  assert.equal(spec.use, 'rare');
  assert.deepEqual(spec.aliasedTags, ['ARCHIVE']);
  assert.ok(spec.rulePath.some((item) => item === 'alias:ARCHIVE→ret:normal,use:rare'), spec.rulePath.join(','));
  assert.ok(spec.rulePath.some((item) => item === 'base:normal.rare'), spec.rulePath.join(','));
});

test('matrixModel / renderConfigHtml：别名区能看能改，四个维度都有下拉', async () => {
  const before = await rawConfig();
  before.labels.aliases = { ARCHIVE: ['ret:normal', 'use:rare'] };
  const model = matrixModel({ rawConfig: before });
  assert.deepEqual(model.aliases, [{ alias: 'ARCHIVE', dims: { ret: 'normal', use: 'rare', size: '', sec: '' }, raw: ['ret:normal', 'use:rare'] }]);
  assert.deepEqual(model.dimValues.ret, ['hard', 'normal', 'easy']);

  const html = renderConfigHtml({
    path: 'tier/config/tier-config.json',
    connected: true,
    sync: null,
    degraded: [],
    missingConfig: false,
    generatedAt: 1700000000000,
    matrix: model,
    editor: null,
  });
  assert.ok(html.includes('标签别名'), '缺别名区块');
  assert.ok(html.includes('data-action="tier-alias-add"'), '要能加别名');
  assert.ok(html.includes('data-action="tier-alias-del"'), '要能删别名');
  assert.ok(html.includes('data-action="tier-alias-dim"'), '要能选映射');
  assert.ok(html.includes('ret:normal use:rare'), '映射结果要显出来');
  assert.ok(!html.includes('undefined'), '别名区出现了 undefined');
});

// ---- 就地换块：改配置后不整页重画 ----

/** 一份最小可用视图：只测「块的边界」和「目录身份」，不关心具体数字。 */
function blankView(over = {}) {
  return {
    missingConfig: false,
    generatedAt: 1700000000000,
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
    matrix: null,
    ...over,
  };
}

test('renderConfigHtml：配置页把「写进去」和「推上去」分开说', () => {
  const base = {
    path: 'tier/config/tier-config.json',
    connected: true,
    degraded: [],
    missingConfig: false,
    generatedAt: 1700000000000,
    editor: null,
    matrix: null,
  };
  const pending = renderConfigHtml({ ...base, sync: { at: 1700000000000, synced: false, reason: '后端离线' } });
  assert.ok(pending.includes('保存与同步'));
  assert.ok(pending.includes('还没推送'));
  assert.ok(pending.includes('后端离线'), '失败原因要写出来，不能只说「失败了」');
  assert.ok(pending.includes('tier/config/tier-config.json'), '要写清写到哪儿');

  const synced = renderConfigHtml({ ...base, sync: { at: 1700000000000, synced: true, reason: '' } });
  assert.ok(synced.includes('已写入并推送到远端'));
  assert.ok(!synced.includes('还没推送'));
  const never = renderConfigHtml({ ...base, sync: null });
  assert.ok(never.includes('这一次还没保存过'));
});

test('tierBlocks：看板只留评估块，配置编辑已经搬到独立页', async () => {
  const model = matrixModel({ rawConfig: await rawConfig() });
  const blocks = tierBlocks(blankView({ matrix: model }));
  assert.deepEqual(Object.keys(blocks).sort(),
    ['alerts', 'cards', 'config', 'devices', 'fleet', 'groups', 'layout', 'queue', 'rebalance', 'reconcile', 'redundancy', 'retire']);

  for (const [name, html] of Object.entries(blocks)) {
    if (!html) continue;
    assert.ok(html.includes(`data-tier-block="${name}"`), `${name} 块缺自己的标识`);
    assert.ok(html.trimStart().startsWith('<div'), `${name} 必须是单根节点，否则替换时会带走邻居`);
  }
  // 配置编辑不在看板上：规则矩阵、标签取值、别名一个都不许再出现在这一页。
  assert.ok(blocks.config.includes('打开分层配置'), '看板要留一个入口');
  assert.ok(!blocks.config.includes('data-action="tier-rule-open"'), '看板不再画矩阵');
  assert.ok(!blocks.devices.includes('标签取值'));
});

test('configBlocks：五块配置各自成块，能分别替换', async () => {
  const model = matrixModel({ rawConfig: await rawConfig() });
  const blocks = configBlocks({
    path: 'tier/config/tier-config.json',
    connected: true,
    sync: null,
    degraded: [],
    missingConfig: false,
    generatedAt: 1700000000000,
    matrix: model,
    editor: null,
  });
  assert.deepEqual(Object.keys(blocks), ['sync', 'editor', 'rules', 'legend', 'labels', 'alias']);
  for (const [name, html] of Object.entries(blocks)) {
    if (!html) continue;
    assert.ok(html.includes(`data-tier-block="${name}"`), `${name} 块缺自己的标识`);
    assert.ok(html.trimStart().startsWith('<div'), `${name} 必须是单根节点`);
  }
  assert.ok(blocks.rules.includes('规则矩阵'));
  // 矩阵标签（四维释义）单独一块：改矩阵时不该把释义一起冲掉。
  assert.ok(blocks.legend.includes('矩阵标签'));
  assert.ok(blocks.legend.includes('保留等级'));
  assert.ok(!blocks.rules.includes('保留等级（这个文件值不值得留）'));
  // 三块各管一段：替换矩阵不能把标签取值和别名一起冲掉。
  assert.ok(!blocks.rules.includes('标签取值'));
  assert.ok(!blocks.rules.includes('标签别名'));
  assert.ok(blocks.labels.includes('标签取值'));
  assert.ok(blocks.alias.includes('标签别名'));
});

test('tierBlocks：告警消失时返回空串（页面据此把这一块摘掉）', () => {
  const withAlert = blankView({ alerts: [{ level: 'error', message: '装不下' }] });
  assert.ok(tierBlocks(withAlert).alerts.includes('装不下'));
  assert.equal(tierBlocks(blankView()).alerts, '');
});

test('明细树的目录身份用路径：队列顺序变了，dir-key 与 parent-key 都不变', () => {
  const row = (name, dir) => ({
    fileKey: `vol:BEDE-7CA6/AllBackup/${dir}/${name}`,
    name,
    rel: `${dir}/${name}`,
    dir,
    bundleId: 'vol:BEDE-7CA6/AllBackup',
    year: '2026',
    size: 1024,
    from: '—',
    to: 'Cold',
    diskId: 'vol:4E21-0000',
    encrypted: false,
    copies: 0,
    copySeq: 1,
    copySlots: 1,
    reason: 'base:normal.rare',
    executable: true,
    blockers: [],
    sourcePath: `V:\\${dir}\\${name}`,
    targetLetter: 'J',
  });
  const keysOf = (html) => [...html.matchAll(/<tr class="tier-dir-row[^"]*" data-dir-key="([^"]+)"/g)]
    .map((match) => match[1])
    .sort();

  const a = tierBlocks(blankView({ queue: [row('a.txt', 'docs'), row('b.txt', 'docs/sub')], summary: { files: 2 } }));
  const b = tierBlocks(blankView({ queue: [row('b.txt', 'docs/sub'), row('a.txt', 'docs')], summary: { files: 2 } }));

  assert.deepEqual(keysOf(a.queue), keysOf(b.queue), '顺序一变身份就变，折叠状态会串味');
  assert.deepEqual(keysOf(a.queue), [
    'vol:BEDE-7CA6/AllBackup',
    'vol:BEDE-7CA6/AllBackup/docs',
    'vol:BEDE-7CA6/AllBackup/docs/sub',
  ]);
  // 文件行只记父目录，可见性靠一路往上问。
  assert.match(a.queue, /<tr data-parent-key="vol:BEDE-7CA6\/AllBackup\/docs\/sub"[^>]*>[\s\S]*?b\.txt/);
});
// —— 没连上同步组 ≠ 缺配置 ——
// 真实场景：在内置浏览器新开一个标签页，组还没连上，页面却写「数据链路是通的，只缺配置」，
// 于是人去「生成草稿配置」，其实一个 ufs 快照都没读到。
test('连不上同步组时不能显示成「只缺配置」', async () => {
  const { composeTierView } = await import('../web/tier-model.js');
  const { renderTierHtml } = await import('../web/tier-view.js');

  const offline = composeTierView({ connected: false, degraded: ['数据同步组未就绪，读不到配置与副本事实'] });
  assert.equal(offline.missingConfig, true);
  assert.equal(offline.noGroup, true);
  const html = renderTierHtml(offline);
  assert.match(html, /同步组还没连上/);
  assert.doesNotMatch(html, /数据链路是通的/);

  const online = composeTierView({ connected: true });
  assert.equal(online.noGroup, false);
  assert.match(renderTierHtml(online), /数据链路是通的/);
});

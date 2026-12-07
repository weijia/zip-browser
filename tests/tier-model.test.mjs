// 分层存储规则内核单测：只测纯函数，不碰网络/磁盘/同步组。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeConfig,
  parseTierTags,
  classifySize,
  resolveNodeTags,
  resolveSpec,
  diffSpec,
  validateSpec,
  summarizeSpecs,
  dashboardView,
  layoutModel,
  composeTierView,
  tierOfDisk,
  mediaTrustOf,
  fileKeyForNode,
} from '../web/tier-model.js';

const here = path.dirname(fileURLToPath(import.meta.url));

async function loadConfig(overrides = {}) {
  const template = JSON.parse(await fs.readFile(path.join(here, '..', 'configs', 'tier-config.template.json'), 'utf8'));
  const tiers = [
    { id: 'Stage', alwaysOnline: true, isSyncDisk: false, role: 'pending-queue', disks: ['vol-stage'] },
    { id: 'Hot', alwaysOnline: true, isSyncDisk: true, disks: ['vol-hot'] },
    { id: 'Warm', alwaysOnline: true, isSyncDisk: false, disks: ['vol-warm'] },
    { id: 'Cold', alwaysOnline: false, isSyncDisk: false, disks: ['vol-cold'] },
    { id: 'Archive', alwaysOnline: false, isSyncDisk: false, offsite: true, disks: ['net:gitee:/remote'] },
  ];
  return normalizeConfig({
    ...template,
    tiers,
    mediaTrust: { default: 'untrusted', trustedDisks: ['vol-stage', 'vol-hot', 'vol-warm', 'vol-cold'] },
    ...overrides,
  });
}

function file(overrides = {}) {
  return {
    fileKey: 'vol:vol-x/Photos/a.jpg',
    name: 'a.jpg',
    size: 10 * 1024 * 1024,
    tags: [],
    hash: 'sha256:aa',
    ...overrides,
  };
}

function indexWith(records = []) {
  const byFileKey = new Map();
  for (const record of records) {
    const list = byFileKey.get(record.fileKey) || [];
    list.push(record);
    byFileKey.set(record.fileKey, list);
  }
  return { byFileKey };
}

test('normalizeConfig：空 tiers 报错，盘重复登记报冲突', () => {
  const empty = normalizeConfig({ tiers: [] });
  assert.equal(empty.errors[0].code, 'tiers.empty');

  const dup = normalizeConfig({
    tiers: [
      { id: 'Hot', disks: ['vol-1'] },
      { id: 'Cold', disks: ['vol-1'] },
    ],
  });
  assert.ok(dup.errors.some((error) => error.code === 'disk.conflict'));
});

test('parseTierTags：未知取值与同维冲突都进 unknown，不静默覆盖', () => {
  const parsed = parseTierTags(['ret:hard', 'ret:rare', 'sec:nope', 'public'], {
    ret: { values: ['hard', 'normal', 'easy'] },
    sec: { values: ['normal', 'private', 'license'] },
  });
  assert.equal(parsed.ret, 'hard');
  assert.equal(parsed.sec, null);
  assert.equal(parsed.unknown.length, 2);
  assert.deepEqual(parsed.raw, ['ret:hard', 'ret:rare', 'sec:nope', 'public']);
});

test('classifySize：边界含等于', () => {
  const thresholds = { small: 100, medium: 1024 };
  assert.equal(classifySize(99 * 1024 * 1024, thresholds), 'small');
  assert.equal(classifySize(100 * 1024 * 1024, thresholds), 'small');
  assert.equal(classifySize(100.5 * 1024 * 1024, thresholds), 'medium');
  assert.equal(classifySize(1024 * 1024 * 1024, thresholds), 'medium');
  assert.equal(classifySize(1025 * 1024 * 1024, thresholds), 'large');
});

test('resolveNodeTags：根标签 + 各级祖先 + 自身标签并集', () => {
  const tags = new Map([['', ['all']], ['Photos', ['dir']], ['Photos/a.jpg', ['file']]]);
  assert.deepEqual(resolveNodeTags('Photos/a.jpg', tags).sort(), ['all', 'dir', 'file']);
  assert.deepEqual(resolveNodeTags('Photos/b.jpg', tags).sort(), ['all', 'dir']);
});

test('fileKeyForNode：卷源拼 rootRel，本地源走 local:', () => {
  assert.equal(
    fileKeyForNode({ source: { kind: 'volume', volumeId: 'BEDE-7CA6', rel: 'codes/AllBackup' } }, 'a/b.apk'),
    'vol:BEDE-7CA6/codes/AllBackup/a/b.apk',
  );
  assert.equal(
    fileKeyForNode({ source: { kind: 'local', path: '/srv/data' } }, 'x.txt', 'box'),
    'local:box:/srv/data/x.txt',
  );
});

test('六条原规则组合逐条命中：R1/R2/R3/R4', async () => {
  const config = await loadConfig();

  const hardFrequent = resolveSpec(file({ tags: ['ret:hard', 'use:frequent'] }), config);
  assert.deepEqual(hardFrequent.copies.map((copy) => `${copy.tier}x${copy.count}`), ['Hotx1', 'Coldx2']);
  assert.match(hardFrequent.rulePath[0], /^base:hard\.frequent/);

  const hardRare = resolveSpec(file({ tags: ['ret:hard', 'use:rare'] }), config);
  assert.deepEqual(hardRare.copies.map((copy) => copy.tier), ['Cold', 'Archive']);
  assert.deepEqual(hardRare.avoid, ['Hot']);

  const easyFrequentLarge = resolveSpec(file({ tags: ['ret:easy', 'use:frequent'], size: 3 * 1024 ** 3 }), config);
  assert.deepEqual(easyFrequentLarge.copies.map((copy) => copy.tier), ['Hot']);
  assert.ok(easyFrequentLarge.rulePath.includes('base:size-large'));
  assert.equal(easyFrequentLarge.keep, null);

  const easyRare = resolveSpec(file({ tags: ['ret:easy', 'use:rare'] }), config);
  assert.equal(easyRare.keep, 'index-only');
  assert.deepEqual(easyRare.copies, []);
});

test('R6：migration + large 即使基线不在 Hot 也补 1 份 Hot', async () => {
  const config = await loadConfig();
  const spec = resolveSpec(file({ tags: ['ret:normal', 'use:migration'], size: 5 * 1024 ** 3 }), config);
  assert.equal(spec.sizeClass, 'large');
  assert.ok(spec.rulePath.includes('ensure:E1'));
  assert.ok(spec.copies.some((copy) => copy.tier === 'Hot' && copy.count === 1));
});

test('R5：license 护栏覆盖基线（含 easy+rare+license 冲突裁决）', async () => {
  const config = await loadConfig();
  const spec = resolveSpec(file({ tags: ['ret:easy', 'use:rare', 'sec:license'] }), config);
  assert.equal(spec.keep, null, 'license 不能被 easy+rare 的只留索引覆盖');
  assert.equal(spec.forbidSyncDisk, true);
  assert.equal(spec.encryptPolicy, 'always');
  assert.deepEqual(spec.copies.map((copy) => copy.tier), ['Cold', 'Archive']);
  assert.ok(spec.rulePath.includes('guardrail:G1:replace'));
});

test('G2：private 只在 untrusted 目标上加密，trusted 本地盘不加密', async () => {
  const config = await loadConfig();
  const spec = resolveSpec(file({ tags: ['sec:private'] }), config);
  assert.equal(spec.encryptPolicy, 'if-untrusted');

  const toHot = diffSpec(spec, indexWith(), config);
  const hotWrite = toHot.actions.find((action) => action.op === 'write' && action.diskId === 'vol-hot');
  assert.equal(hotWrite.encrypted, false, 'vol-hot 在 trustedDisks 里，不强制加密');

  const cloud = await loadConfig({
    tiers: [
      { id: 'Stage', alwaysOnline: true, disks: ['vol-stage'] },
      { id: 'Hot', alwaysOnline: true, isSyncDisk: false, disks: ['net:gitee:/remote'] },
      { id: 'Cold', alwaysOnline: false, disks: ['vol-cold'] },
      { id: 'Archive', alwaysOnline: false, offsite: true, disks: ['net:gitee:/remote'] },
    ],
    mediaTrust: { default: 'untrusted', trustedDisks: ['vol-stage', 'vol-cold'] },
  });
  const toCloud = diffSpec(resolveSpec(file({ tags: ['sec:private'] }), cloud), indexWith(), cloud);
  const cloudWrite = toCloud.actions.find((action) => action.op === 'write');
  assert.equal(cloudWrite.encrypted, true, '未登记盘按 untrusted 处理（fail-closed）');
});

test('license 禁止写入同步盘 tier：给 blocked 而不是悄悄写', async () => {
  const config = await loadConfig({
    tiers: [
      { id: 'Stage', alwaysOnline: true, isSyncDisk: false, disks: ['vol-stage'] },
      { id: 'Hot', alwaysOnline: true, isSyncDisk: true, disks: ['vol-hot'] },
      { id: 'Cold', alwaysOnline: true, isSyncDisk: true, disks: ['vol-hot'] },
      { id: 'Archive', alwaysOnline: false, offsite: true, disks: ['net:gitee:/remote'] },
    ],
    ruleEngine: {
      baseMatrix: { normal: { migration: { copies: [{ tier: 'Hot', count: 1 }] } } },
      guardrails: [{
        id: 'G1', when: { sec: 'license' }, mode: 'replace',
        then: { encrypt: 'zip+aes', copies: [{ tier: 'Cold', count: 1 }], forbidTierProperty: 'isSyncDisk' },
      }],
      validate: { hardMinCopies: 3, offsiteMin: 1, offlineMin: 1 },
    },
  });
  const diff = diffSpec(resolveSpec(file({ tags: ['sec:license'] }), config), indexWith(), config);
  assert.equal(diff.status, 'blocked');
  assert.ok(diff.actions.some((action) => action.op === 'blocked' && /同步盘/.test(action.reason)));
});

test('validateSpec：hard 只有 2 份时报警，不静默通过', async () => {
  const config = await loadConfig();
  const spec = resolveSpec(file({ tags: ['ret:hard', 'use:frequent'] }), config);
  spec.copies = [{ tier: 'Hot', count: 1 }, { tier: 'Cold', count: 1 }];
  const violations = validateSpec(spec, config);
  assert.ok(violations.some((violation) => violation.code === 'hard.copies'));
  assert.ok(violations.some((violation) => violation.code === 'hard.offline') === false, 'Cold 是离线层，不报 offline');
  assert.ok(violations.some((violation) => violation.code === 'hard.offsite'));
});

test('diffSpec：已有副本算 keep，缺的才算 write', async () => {
  const config = await loadConfig();
  const spec = resolveSpec(file({ tags: ['ret:normal', 'use:migration'] }), config);
  const index = indexWith([
    { fileKey: spec.fileKey, targetId: 'vol-hot', status: 'active' },
    { fileKey: spec.fileKey, targetId: 'vol-cold', status: 'active' },
  ]);
  const diff = diffSpec(spec, index, config);
  assert.equal(diff.status, 'satisfied');
  assert.ok(diff.actions.every((action) => action.op === 'keep'));
});

test('diffSpec：源所在盘算作一份在场，不重复复制回同一层', async () => {
  const config = await loadConfig();
  const spec = resolveSpec(file({ tags: ['ret:normal', 'use:migration'], sourceVolumeId: 'vol-hot' }), config);
  const diff = diffSpec(spec, indexWith(), config, { onlineDiskIds: new Set(['vol-hot']) });
  assert.ok(diff.placed.some((item) => item.source && item.tier === 'Hot'));
  assert.equal(diff.actions.filter((action) => action.op === 'write' && action.tier === 'Hot').length, 0);
  assert.equal(diff.actions.filter((action) => action.op === 'write').length, 1, '只差 Cold 一份');
});

test('diffSpec：目标盘离线时状态是 waiting-offline，不是 satisfied', async () => {
  const config = await loadConfig();
  const spec = resolveSpec(file({ tags: ['ret:normal', 'use:migration'] }), config);
  const diff = diffSpec(spec, indexWith(), config, { onlineDiskIds: new Set(['vol-stage', 'vol-hot']) });
  assert.equal(diff.status, 'waiting-offline');
});

test('diffSpec：证据不足（bundle partial/无 hash）优先判 insufficient', async () => {
  const config = await loadConfig();
  const diff = diffSpec(resolveSpec(file({ incomplete: true }), config), indexWith(), config);
  assert.equal(diff.status, 'insufficient');
});

test('unknownCell：未知组合退回 normal 同 use，并留审计告警', async () => {
  const template = JSON.parse(await fs.readFile(path.join(here, '..', 'configs', 'tier-config.template.json'), 'utf8'));
  delete template.ruleEngine.baseMatrix.hard.frequent;
  const config = await loadConfig({ ruleEngine: template.ruleEngine });
  const odd = resolveSpec(file({ tags: ['ret:hard', 'use:frequent'] }), config);
  assert.ok(odd.notes.some((note) => note.code === 'unknownCell'));
  assert.ok(odd.rulePath.some((step) => step.startsWith('unknownCell:')));
  assert.deepEqual(odd.copies.map((copy) => copy.tier), ['Hot', 'Cold'], '退回 normal.frequent，而不是空布局');
});

test('看板：水位超阈值出告警，缺 hostinfo 明确降级', async () => {
  const config = await loadConfig();
  const diffs = [diffSpec(resolveSpec(file({ tags: ['ret:hard', 'use:frequent'] }), config), indexWith(), config)];
  const view = dashboardView({
    config,
    diffs,
    hostInfo: { volumes: { D: 'vol-stage' }, volumeUsage: { D: { usedPercent: 0.91, freeBytes: 1 } } },
    copyIndex: { byId: new Map() },
  });
  assert.equal(view.cards.stage.disks[0].usedPercent, 91);
  assert.ok(view.alerts.some((alert) => alert.code === 'stage.watermark'));

  const bare = dashboardView({ config, diffs, hostInfo: null, copyIndex: null });
  assert.ok(bare.degraded.length >= 2);
  assert.equal(bare.cards.stage.worstPercent, -1);
  assert.ok(bare.alerts.some((alert) => alert.code === 'stage.watermark') === false);
});

test('看板：副本对账只按本机卷聚合，没挂载的和网盘分开算', async () => {
  const config = await loadConfig();
  const diffs = [];
  const records = [
    { fileKey: 'vol:vol-hot/a.doc', targetId: 'vol:58D0-CCB4', status: 'active', size: 100 },
    { fileKey: 'vol:vol-hot/b.mp4', targetId: 'vol:58D0-CCB4', status: 'active', size: 200 },
    // 同一条文件同一块盘的第二条记录（历史重复），不能算成两份文件。
    { fileKey: 'vol:vol-hot/a.doc', targetId: 'vol:58D0-CCB4', status: 'active', size: 100 },
    { fileKey: 'vol:vol-hot/a.doc', targetId: 'vol:9FFF-1111', status: 'active', size: 100 },
    { fileKey: 'vol:vol-hot/a.doc', targetId: 'net:webdav-2', status: 'active', size: 100 },
    { fileKey: 'vol:vol-hot/a.doc', targetId: 'vol:58D0-CCB4', status: 'deleted', size: 100 },
  ];
  const index = {
    byId: new Map(records.map((record, position) => [`cp_${position}`, record])),
    byFileKey: new Map(),
  };
  const view = dashboardView({
    config,
    diffs,
    hostInfo: { volumes: { G: '58D0-CCB4' }, volumeUsage: { G: { usedPercent: 0.5, sizeBytes: 1000, freeBytes: 500 } } },
    copyIndex: index,
  });

  const g = view.reconcile.disks.find((row) => row.diskId === 'vol:58D0-CCB4');
  assert.equal(g.mounted, true);
  assert.equal(g.records, 3, 'deleted 那条不算，重复记录算 3 条记录');
  assert.equal(g.files, 2, '两条记录落在同一个文件上，文件数只有 2');
  assert.equal(g.bytes, 400);

  // 没有盘符的卷照样列出来，但标成未挂载，并说清「核对不了」。
  const offline = view.reconcile.disks.find((row) => row.diskId === 'vol:9FFF-1111');
  assert.equal(offline.mounted, false);
  assert.ok(view.degraded.some((line) => /vol:9FFF-1111.*无法核对/.test(line)));

  // 网盘不是本机路径，不参与对账（对账靠 /api/list 读本地盘）。
  assert.equal(view.reconcile.disks.some((row) => row.diskId.startsWith('net:')), false);
  // 能核对的排前面。
  assert.equal(view.reconcile.disks[0].diskId, 'vol:58D0-CCB4');
});

test('layoutModel：目录层级 + 「盘上有账上没有」逐层算对，清单被截断时不给幽灵数', () => {
  const layoutByLetter = {
    I: {
      exists: true,
      truncated: false,
      totals: { files: 2, bytes: 400 },
      files: [
        { rel: 'Archive/2026/vol_A401-6B8F/a.doc', size: 100 },
        { rel: 'Archive/2026/vol_A401-6B8F/Users/vivia/b.mp4', size: 300 },
      ],
      tree: {
        dirs: [{
          rel: 'Archive', name: 'Archive', depth: 1, files: 2, bytes: 400,
          dirs: [{
            rel: 'Archive/2026', name: '2026', depth: 2, files: 2, bytes: 400,
            dirs: [{
              rel: 'Archive/2026/vol_A401-6B8F', name: 'vol_A401-6B8F', depth: 3, files: 2, bytes: 400,
              dirs: [{ rel: 'Archive/2026/vol_A401-6B8F/Users', name: 'Users', depth: 4, files: 1, bytes: 300, dirs: [] }],
            }],
          }],
        }],
      },
    },
  };
  const records = [
    // 只有 a.doc 记过账；b.mp4 是「盘上有、账上没有」。
    { fileKey: 'vol:A401-6B8F/a.doc', targetId: 'vol:1EFA-B734', status: 'active', remotePath: 'Archive/2026/vol_A401-6B8F/a.doc', size: 100 },
    // 账上有、盘上无（幽灵），要能被指出来。
    { fileKey: 'vol:A401-6B8F/gone.bin', targetId: 'vol:1EFA-B734', status: 'active', remotePath: 'Archive/2026/vol_A401-6B8F/gone.bin', size: 900 },
  ];
  const index = { byId: new Map(records.map((record, i) => [`cp_${i}`, record])), byFileKey: new Map() };
  const model = layoutModel({
    disks: [{ tier: 'Archive', diskId: 'vol:1EFA-B734', letter: 'I' }, { tier: 'Archive', diskId: 'vol:380D-086E', letter: 'E' }],
    layoutByLetter,
    copyIndex: index,
  });

  const i = model.disks.find((disk) => disk.letter === 'I');
  assert.equal(i.exists, true);
  assert.equal(i.files, 2);
  assert.equal(i.unrecorded, 1, 'b.mp4 盘上有、账上没有');
  assert.equal(i.ghost, 1, 'gone.bin 账上有、盘上无');
  assert.deepEqual(i.dirs.map((dir) => [dir.rel, dir.records, dir.unrecorded]),
    [
      ['Archive', 2, 1],
      ['Archive/2026', 2, 1],
      ['Archive/2026/vol_A401-6B8F', 2, 1],
      ['Archive/2026/vol_A401-6B8F/Users', 0, 1],
    ].map(([rel, recordsCount, unrecorded]) => [rel, recordsCount, unrecorded]));

  // 没有 ufs 根的盘照样出一行（页面要能说「这块盘还没被写过」），幽灵数不算。
  const e = model.disks.find((disk) => disk.letter === 'E');
  assert.equal(e.exists, false);
  assert.equal(e.ghost, null);
  assert.deepEqual(e.dirs, []);
  assert.equal(model.totals.withRoot, 1);
  // 有根的排前面。
  assert.equal(model.disks[0].letter, 'I');
});

test('layoutModel：清单被截断时 ghost 置 null，不拿「没列到」当「不存在」', () => {
  const layoutByLetter = {
    I: {
      exists: true,
      truncated: true,
      totals: { files: 1, bytes: 10 },
      files: [{ rel: 'Archive/a.doc', size: 10 }],
      tree: { dirs: [{ rel: 'Archive', name: 'Archive', depth: 1, files: 1, bytes: 10, dirs: [] }] },
    },
  };
  const records = [{ fileKey: 'k', targetId: 'vol:1EFA-B734', status: 'active', remotePath: 'Archive/zzz.bin', size: 1 }];
  const model = layoutModel({
    disks: [{ tier: 'Archive', diskId: 'vol:1EFA-B734', letter: 'I' }],
    layoutByLetter,
    copyIndex: { byId: new Map([['cp_1', records[0]]]) },
  });
  assert.equal(model.disks[0].ghost, null);
  assert.equal(model.disks[0].dirs[0].ghost, null);
  assert.equal(model.totals.ghost, 0);
});

test('layoutModel：没有账本时账上两列给 null，不拿 0 冒充「一份都没记过」', () => {
  // 独立页（此电脑 → 分层落点）在数据组没连上时就是这样：盘上的形状读得到，账一个字都没有。
  const layoutByLetter = {
    I: {
      exists: true,
      truncated: false,
      totals: { files: 1, bytes: 10 },
      files: [{ rel: 'Archive/a.doc', size: 10 }],
      tree: { dirs: [{ rel: 'Archive', name: 'Archive', depth: 1, files: 1, bytes: 10, dirs: [] }] },
    },
  };
  const model = layoutModel({ disks: [{ tier: '', diskId: '', letter: 'I' }], layoutByLetter, copyIndex: null });
  const row = model.disks[0];
  assert.equal(row.exists, true);
  assert.equal(row.files, 1, '盘上的份数不依赖账本');
  assert.equal(row.ledger, false);
  assert.equal(row.records, null, '没读账 → 账上是未知，不是 0');
  assert.equal(row.unrecorded, null, '没读账就不能说「这几份没记账」');
  assert.equal(row.ghost, null);
  assert.equal(row.dirs.length, 1, '结构仍然要渲染出来');
  assert.equal(row.dirs[0].records, null);
  assert.equal(model.totals.records, 0);
});

test('layoutModel：独立页可以喂没登记进配置的盘（tier 空、没有卷 ID）', () => {
  // 这块盘不在任何一层的 disks 里，盘上有 \ufs——分层页永远看不见它，独立页必须看得见。
  const layoutByLetter = {
    K: { exists: true, truncated: false, totals: { files: 1, bytes: 5 }, files: [{ rel: 'Archive/x.bin', size: 5 }], tree: { dirs: [{ rel: 'Archive', name: 'Archive', depth: 1, files: 1, bytes: 5, dirs: [] }] } },
  };
  const model = layoutModel({ disks: [{ tier: '', diskId: '', letter: 'K' }], layoutByLetter, copyIndex: { byId: new Map() } });
  assert.equal(model.disks[0].exists, true);
  assert.equal(model.disks[0].files, 1);
  assert.equal(model.disks[0].tier, '');
  assert.equal(model.totals.withRoot, 1);
});

test('composeTierView：缺配置时只报缺配置，不编造数字', async () => {
  const view = composeTierView({ rawConfig: null, files: [{ fileKey: 'vol:x/a', size: 1 }], bundles: [], degraded: ['数据同步组未就绪'] });
  assert.equal(view.missingConfig, true);
  assert.equal(view.degraded[0], '数据同步组未就绪');
  assert.equal(view.files.length, 1);
  assert.equal(view.cards, undefined);
});

test('composeTierView：真实快照形状下五块数据都能算出来', async () => {
  const config = await loadConfig();
  const files = [
    { fileKey: 'vol:vol-stage/x/a.apk', name: 'a.apk', size: 5 * 1024 * 1024, tags: ['ret:hard', 'use:frequent'], hash: 'sha256:a', sourceVolumeId: 'vol-stage' },
    { fileKey: 'vol:vol-stage/x/b.zip', name: 'b.zip', size: 900 * 1024 * 1024, tags: [], hash: '', incomplete: true, sourceVolumeId: 'vol-stage' },
  ];
  const view = composeTierView({
    rawConfig: config.raw,
    files,
    bundles: [{ id: 'vol:vol-stage/x', files: 2, partial: false }],
    hostInfo: { volumes: { D: 'vol-stage' }, volumeUsage: { D: { usedPercent: 0.85, freeBytes: 10 * 1024 ** 3 } } },
    copyIndex: indexWith([{ fileKey: 'vol:vol-stage/x/a.apk', targetId: 'vol-warm', status: 'active' }]),
    generatedAt: 1700000000000,
  });
  assert.equal(view.summary.files, 2);
  assert.equal(view.cards.stage.worstPercent, 85);
  assert.ok(view.alerts.some((alert) => alert.code === 'stage.watermark'));
  assert.ok(view.alerts.some((alert) => alert.code === 'evidence.insufficient'));
  assert.equal(view.summary.byStatus.insufficient, 1);
  assert.ok(view.files.find((file) => file.name === 'a.apk').targets.length > 0);
  assert.ok(view.devices.some((device) => device.diskId === 'vol-stage' && device.online === true));
});

test('看板：某层没登记盘时，明说这部分副本不会进待写队列', async () => {
  // 真实场景：Archive 是「异地归档」，还没插盘；hard.rare 要 Cold + Archive，
  // 归档那一份没有落点 → 明细标 blocked、队列里根本没有它。不写一句告警的话，
  // 页面上看起来就是「我打了标签、也配了规则，怎么一点待写动作都没有」。
  const config = await loadConfig({
    tiers: [
      { id: 'Stage', alwaysOnline: true, disks: ['vol-stage'] },
      { id: 'Hot', alwaysOnline: true, disks: ['vol-hot'] },
      { id: 'Cold', alwaysOnline: false, disks: ['vol-cold'] },
      { id: 'Archive', alwaysOnline: false, offsite: true, disks: [] },
    ],
  });
  const diffs = [diffSpec(resolveSpec(file({ tags: ['ret:hard', 'use:rare'] }), config), indexWith(), config)];
  const view = composeTierView({
    rawConfig: config.raw,
    files: [file({ tags: ['ret:hard', 'use:rare'] })],
    bundles: [],
    hostInfo: null,
    copyIndex: indexWith(),
    generatedAt: 1700000000000,
  });
  const alert = view.alerts.find((item) => item.code === 'tier.no-disk');
  assert.ok(alert, `应该有 tier.no-disk 告警，实际：${view.alerts.map((a) => a.code).join(',')}`);
  assert.equal(alert.level, 'error');
  assert.match(alert.message, /Archive/);
  assert.match(alert.message, /1 个文件/);
  assert.match(alert.message, /待写队列/);
  // 归档那一份确实没成为写动作，只剩冷层那一份在排队。
  assert.deepEqual(view.queue.map((row) => row.to), ['Cold']);
  assert.equal(diffs[0].status, 'blocked');
});

test('看板：所有层都挂了盘时不出这条告警（不制造假警报）', async () => {
  const config = await loadConfig();
  const view = composeTierView({
    rawConfig: config.raw,
    files: [file({ tags: ['ret:hard', 'use:rare'] })],
    bundles: [],
    hostInfo: null,
    copyIndex: indexWith(),
    generatedAt: 1700000000000,
  });
  assert.equal(view.alerts.some((item) => item.code === 'tier.no-disk'), false);
});

test('diffSpec：Archive 要求异地，落在同一块物理盘的另一块卷上也不算', async () => {
  // J: 与 K: 是同一块 USB 盘的两个卷：卷号不同，盘只有一块，坏盘两份全没。
  const config = await loadConfig({
    tiers: [
      { id: 'Stage', alwaysOnline: true, disks: ['vol-stage'] },
      { id: 'Hot', alwaysOnline: true, disks: ['vol-hot'] },
      { id: 'Cold', alwaysOnline: false, disks: ['vol-cold'] },
      { id: 'Archive', alwaysOnline: false, offsite: true, disks: ['vol-archive'] },
    ],
  });
  const physicalOf = (diskId) => {
    const bare = String(diskId).replace(/^vol:/, '');
    if (bare === 'vol-cold' || bare === 'vol-archive') return { label: '盘#1', key: 'pd:1' };
    if (bare === 'vol-hot') return { label: '盘#0', key: 'pd:0' };
    return null;
  };
  const spec = resolveSpec(file({ fileKey: 'vol:x/a', sourceVolumeId: 'vol-hot', tags: ['ret:hard', 'use:rare'] }), config);
  const result = diffSpec(spec, indexWith(), config, { physicalOf });
  const archive = result.actions.filter((action) => action.tier === 'Archive');
  assert.equal(archive.length, 1);
  assert.equal(archive[0].op, 'blocked', '同盘另一块卷不算异地');
  assert.match(archive[0].reason, /要求异地/);
  assert.match(archive[0].reason, /同一块物理盘/);
  assert.deepEqual(result.actions.filter((action) => action.op === 'write').map((action) => action.tier), ['Cold']);

  // 把 Archive 换到另一块盘上就该放行，并且行上带着物理盘。
  const ok = diffSpec(spec, indexWith(), config, { physicalOf: (diskId) => (String(diskId).includes('archive') ? { label: '盘#2', key: 'pd:2' } : physicalOf(diskId)) });
  const write = ok.actions.find((action) => action.tier === 'Archive' && action.op === 'write');
  assert.ok(write, '不同物理盘时 Archive 应该能写');
  assert.equal(write.samePhysicalDisk, false);
  assert.equal(write.physicalDisk.label, '盘#2');
});

test('看板：同一块物理盘的两个卷各挂一层时直说「没有跨盘冗余」', async () => {
  // 本机真实形状：USB 那块 60G 同时是 J: 和 K:。Cold 挂 J:、Archive 挂 K:，
  // 页面上看着是「两块卷」，但坏一块盘两份一起没——必须按物理盘说，不能按卷说。
  const config = await loadConfig({
    tiers: [
      { id: 'Stage', alwaysOnline: true, disks: ['vol-stage'] },
      { id: 'Hot', alwaysOnline: true, disks: ['vol-hot'] },
      { id: 'Cold', alwaysOnline: false, disks: ['vol-cold'] },
      { id: 'Archive', alwaysOnline: false, offsite: true, disks: ['vol-archive'] },
    ],
  });
  const hostInfo = {
    volumes: { C: 'vol-hot', J: 'vol-cold', K: 'vol-archive' },
    volumeUsage: {
      C: { sizeBytes: 1000, freeBytes: 500, usedPercent: 0.5 },
      J: { sizeBytes: 1000, freeBytes: 500, usedPercent: 0.5 },
      K: { sizeBytes: 1000, freeBytes: 500, usedPercent: 0.5 },
    },
    physicalDisks: {
      0: { diskNumber: 0, model: 'WDC SN730', letters: ['C'], volumeIds: ['vol-hot'] },
      1: { diskNumber: 1, model: 'Generic External USB', letters: ['J', 'K'], volumeIds: ['vol-cold', 'vol-archive'] },
    },
  };
  const view = composeTierView({
    rawConfig: config.raw,
    files: [file({ tags: ['ret:hard', 'use:rare'] })],
    bundles: [],
    hostInfo,
    copyIndex: indexWith(),
    generatedAt: 1700000000000,
  });
  const alert = view.alerts.find((item) => item.code === 'disk.same-physical');
  assert.ok(alert, `应该有 disk.same-physical 告警，实际：${view.alerts.map((a) => a.code).join(',')}`);
  assert.equal(alert.level, 'error', '其中一层要求异地，必须当阻塞说');
  assert.match(alert.message, /盘#1/);
  assert.match(alert.message, /J:（Cold）/);
  assert.match(alert.message, /K:（Archive）/);
  assert.match(alert.message, /物理盘/);

  // 行上也要带物理盘，人才看得出两块卷是一块盘。
  const device = view.devices.find((item) => item.diskId === 'vol-cold');
  assert.equal(device.physicalDisk.label, '盘#1');
  assert.ok(view.groups.every((group) => group.physicalDisk && group.physicalDisk.label));
});

test('看板：不同物理盘上不留这条告警（不制造假警报）', async () => {
  const config = await loadConfig({
    tiers: [
      { id: 'Hot', alwaysOnline: true, disks: ['vol-hot'] },
      { id: 'Cold', alwaysOnline: false, disks: ['vol-cold'] },
    ],
  });
  const view = composeTierView({
    rawConfig: config.raw,
    files: [],
    bundles: [],
    hostInfo: {
      volumes: { C: 'vol-hot', J: 'vol-cold' },
      volumeUsage: { C: { sizeBytes: 1000, freeBytes: 500 }, J: { sizeBytes: 1000, freeBytes: 500 } },
      physicalDisks: {
        0: { diskNumber: 0, letters: ['C'], volumeIds: ['vol-hot'] },
        1: { diskNumber: 1, letters: ['J'], volumeIds: ['vol-cold'] },
      },
    },
    copyIndex: indexWith(),
    generatedAt: 1700000000000,
  });
  assert.equal(view.alerts.some((item) => item.code === 'disk.same-physical'), false);
});

test('summarizeSpecs：状态分布与目标层计数', async () => {
  const config = await loadConfig();
  const diffs = [
    diffSpec(resolveSpec(file({ fileKey: 'vol:x/1', tags: ['ret:normal', 'use:migration'] }), config), indexWith(), config, { onlineDiskIds: new Set(['vol-hot', 'vol-cold']) }),
    diffSpec(resolveSpec(file({ fileKey: 'vol:x/2', incomplete: true }), config), indexWith(), config),
  ];
  const summary = summarizeSpecs(diffs);
  assert.equal(summary.files, 2);
  assert.equal(summary.byStatus['needs-copy'], 1);
  assert.equal(summary.byStatus.insufficient, 1);
  assert.equal(summary.byTier.Hot + summary.byTier.Cold, 2, '证据不足的文件不出写动作');
});

test('mediaTrustOf：trustedDisks 写裸卷号也能命中 vol: 形式', async () => {
  const config = await loadConfig({ mediaTrust: { default: 'untrusted', trustedDisks: ['vol-hot'] } });
  assert.equal(mediaTrustOf('vol:vol-hot', config), 'trusted');
  assert.equal(mediaTrustOf('vol-hot', config), 'trusted');
  // 盘级 trust 字段优先于全局名单
  const withDisk = await loadConfig({ mediaTrust: { default: 'untrusted', trustedDisks: [] }, disks: { 'vol-hot': { trust: 'trusted' } } });
  assert.equal(mediaTrustOf('vol:vol-hot', withDisk), 'trusted');
  assert.equal(mediaTrustOf('vol-cold', withDisk), 'untrusted');
});

test('tierOfDisk / mediaTrustOf：net 目标永不 trusted', async () => {
  const config = await loadConfig({ mediaTrust: { default: 'untrusted', trustedDisks: ['vol-hot', 'net:gitee:/remote'] } });
  assert.equal(tierOfDisk('vol-hot', config), 'Hot');
  assert.equal(tierOfDisk('vol-unknown', config), null);
  assert.equal(mediaTrustOf('net:gitee:/remote', config), 'untrusted');
  assert.equal(mediaTrustOf('vol-hot', config), 'trusted');
  assert.equal(mediaTrustOf('vol-unknown', config), 'untrusted');
});

test('看板：满盘没登记在任何层里，也要出现在「磁盘均衡」并说明它不归谁管', async () => {
  // 真实场景：G:（vol:58D0-CCB4）已用 95.9%，却不在任何 tier 的 disks 里（Archive 只剩 D:/H:）。
  // 旧代码的 devices 只来自 tier.disks，于是这块盘既不进「磁盘均衡」、也不进告警——
  // 页面上一块 95% 的盘就这么静静地躺着，用户只能问「为什么没有它」。
  const config = await loadConfig({
    tiers: [
      { id: 'Stage', alwaysOnline: true, disks: ['vol:vs'] },
      { id: 'Hot', alwaysOnline: true, disks: ['vol:vh'] },
      { id: 'Warm', alwaysOnline: true, disks: ['vol:vw'] },
      { id: 'Cold', alwaysOnline: false, disks: ['vol:vc'] },
      { id: 'Archive', alwaysOnline: false, offsite: true, disks: ['vol:vd'] },
    ],
  });
  const gRecord = {
    id: 'cp_g',
    fileKey: 'vol:vol-x/Photos/a.jpg',
    contentHash: 'sha256:aa',
    targetId: 'vol:vg',
    status: 'active',
    remotePath: 'ufs/Archive/2026/vol_x/Photos/a.jpg',
    size: 10 * 1024 * 1024,
  };
  const view = composeTierView({
    rawConfig: config.raw,
    files: [file()],
    bundles: [],
    hostInfo: {
      volumes: { S: 'vs', D: 'vd', G: 'vg' },
      volumeUsage: {
        S: { usedPercent: 0.3, sizeBytes: 100 * 1024 ** 3, freeBytes: 70 * 1024 ** 3 },
        D: { usedPercent: 0.23, sizeBytes: 195 * 1024 ** 3, freeBytes: 150 * 1024 ** 3 },
        G: { usedPercent: 0.959, sizeBytes: 39 * 1024 ** 3, freeBytes: 1.6 * 1024 ** 3 },
      },
    },
    copyIndex: { byFileKey: new Map([[gRecord.fileKey, [gRecord]]]), byId: new Map([[gRecord.id, gRecord]]) },
    generatedAt: 1700000000000,
  });

  const row = view.rebalance.over.find((item) => item.diskId === 'vol:vg');
  assert.ok(row, `G 应该有均衡行，实际：${view.rebalance.over.map((r) => r.diskId).join(',')}`);
  assert.equal(row.unassigned, true);
  assert.equal(row.letter, 'G');
  assert.equal(row.tier, '');
  assert.ok(Math.abs(row.usedPercent - 95.9) < 0.01);
  assert.equal(row.heldFiles, 1, '要说出它上面压着几份副本');
  // 没有层归属 → 搬不了，只能撤；不能算成「搬去另一块同样没登记的盘」。
  assert.equal(view.rebalance.moves.filter((move) => !move.dropOnly).length, 0);
  const drop = view.rebalance.moves.filter((move) => move.fromDiskId === 'vol:vg');
  assert.equal(drop.length, 1);
  assert.equal(drop[0].dropOnly, true);
  assert.equal(drop[0].fromLetter, 'G');

  const alert = view.alerts.find((item) => item.code === 'disk.unassigned-watermark');
  assert.ok(alert, `应该有 disk.unassigned-watermark 告警，实际：${view.alerts.map((a) => a.code).join(',')}`);
  assert.match(alert.message, /vol:vg/);
  assert.match(alert.message, /没登记在任何层/);
});

test('看板：登记在层里的满盘不标 unassigned（两种满盘不能混成一种）', async () => {
  const config = await loadConfig({
    tiers: [
      { id: 'Stage', alwaysOnline: true, disks: ['vol:vs'] },
      { id: 'Hot', alwaysOnline: true, disks: ['vol:vh'] },
      { id: 'Warm', alwaysOnline: true, disks: ['vol:vw'] },
      { id: 'Cold', alwaysOnline: false, disks: ['vol:vc'] },
      { id: 'Archive', alwaysOnline: false, offsite: true, disks: ['vol:vd'] },
    ],
  });
  const view = composeTierView({
    rawConfig: config.raw,
    files: [file()],
    bundles: [],
    hostInfo: {
      volumes: { S: 'vs', D: 'vd' },
      volumeUsage: {
        S: { usedPercent: 0.3, sizeBytes: 100 * 1024 ** 3, freeBytes: 70 * 1024 ** 3 },
        D: { usedPercent: 0.95, sizeBytes: 195 * 1024 ** 3, freeBytes: 10 * 1024 ** 3 },
      },
    },
    copyIndex: { byFileKey: new Map(), byId: new Map() },
    generatedAt: 1700000000000,
  });
  const row = view.rebalance.over.find((item) => item.diskId === 'vol:vd');
  assert.ok(row);
  assert.notEqual(row.unassigned, true);
  assert.equal(view.alerts.some((item) => item.code === 'disk.unassigned-watermark'), false);
});

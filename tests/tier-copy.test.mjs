// 分层搬运执行器 + 「每条动作可人工触发」的判定与渲染。
//
// 只测三件真正会出事的事：路径不许越界、复制必须校验 hash、记不上账的动作不能显示成可执行。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  TIER_ROOT_DIRNAME,
  sanitizeRel,
  sanitizeTierName,
  sanitizeYear,
  buildDestPath,
  destRelFor,
  copyInto,
  isCopySuccess,
} from '../server/tier-copy.js';
import { allowDirectory } from '../server/fs-service.js';
import { tierPathFor, makeCopyRecord } from '../web/copy-store.js';
import { copyActionState, volumeAbsolutePath } from '../web/tier-model.js';
import { renderTierHtml } from '../web/tier-view.js';
import { recommendTierDisks, buildDraftConfig, writeTierConfig } from '../web/tier-actions.js';

async function tmpdir(tag) {
  return fs.mkdtemp(path.join(os.tmpdir(), `zb-tier-${tag}-`));
}

test('sanitizeRel：拒绝绝对路径、盘符、上级目录与空段', () => {
  assert.deepEqual(sanitizeRel('a/b/c.txt'), ['a', 'b', 'c.txt']);
  assert.deepEqual(sanitizeRel('a\\b.txt'), ['a', 'b.txt']);
  assert.throws(() => sanitizeRel('/etc/passwd'), /相对路径/);
  assert.throws(() => sanitizeRel('C:/Windows/win.ini'), /相对路径/);
  assert.throws(() => sanitizeRel('a/../../b'), /非法路径段/);
  assert.throws(() => sanitizeRel('a//b'), /非法路径段/);
  assert.throws(() => sanitizeRel(''), /不能为空/);
});

test('sanitizeTierName / sanitizeYear：只放行安全形状', () => {
  assert.equal(sanitizeTierName('Archive'), 'Archive');
  assert.throws(() => sanitizeTierName('../etc'), /层名不合法/);
  assert.throws(() => sanitizeTierName('a/b'), /层名不合法/);
  assert.throws(() => sanitizeTierName(''), /层名不合法/);
  assert.equal(sanitizeYear('2026'), '2026');
  assert.throws(() => sanitizeYear('26'), /年份不合法/);
  assert.throws(() => sanitizeYear('../'), /年份不合法/);
});

test('buildDestPath：落点在 root 下，层级为 层/年/bundleKey/rel', () => {
  const root = path.resolve(os.tmpdir(), 'probe-root');
  const dest = buildDestPath({ destRoot: root, tier: 'archive', year: '2026', bundleId: 'vol:A401/stuff', rel: 'docs/a.txt' });
  const inside = path.relative(root, dest);
  assert.ok(!inside.startsWith('..'), '不许越界');
  const parts = inside.split(path.sep);
  assert.equal(parts[0], 'archive');
  assert.equal(parts[1], '2026');
  assert.match(parts[2], /^vol_A401_stuff-[0-9a-z]+$/);
  assert.equal(parts.slice(3).join('/'), 'docs/a.txt');
});

test('buildDestPath：destRoot 必须是绝对路径', () => {
  assert.throws(() => buildDestPath({ destRoot: 'relative/root', tier: 'a', year: '2026', bundleId: 'b', rel: 'c.txt' }), /绝对路径|absolute|invalid windows path/);
});

test('destRelFor 与 tierPathFor 口径一致', () => {
  const a = destRelFor({ tier: 'cold', year: '2026', bundleId: 'vol:X', rel: 'a/b.txt' });
  const key = a.split('/')[2];
  assert.equal(a, tierPathFor('cold', '2026', key, 'a/b.txt'));
});

test('copyInto：复制 + 校验通过，重跑幂等返回 exists', async () => {
  const src = await tmpdir('src');
  const dst = await tmpdir('dst');
  allowDirectory(src);
  const file = path.join(src, 'note.txt');
  await fs.writeFile(file, 'hello tier');

  const first = await copyInto({ sourcePath: file, destRoot: dst, tier: 'archive', year: '2026', bundleId: 'vol:A401', rel: 'docs/note.txt' });
  assert.equal(first.ok, true);
  assert.equal(first.action, 'copied');
  assert.equal(first.size, 10);
  assert.match(first.hash, /^[0-9a-f]{64}$/);
  assert.equal(await fs.readFile(first.destPath, 'utf8'), 'hello tier');
  assert.ok(first.destRel.startsWith('archive/2026/'));
  assert.ok(first.destRel.endsWith('/docs/note.txt'));

  const again = await copyInto({ sourcePath: file, destRoot: dst, tier: 'archive', year: '2026', bundleId: 'vol:A401', rel: 'docs/note.txt' });
  assert.equal(again.action, 'exists');
  assert.equal(again.hash, first.hash);
  assert.ok(isCopySuccess(again));
});

test('copyInto：目标已存在但内容不同 → conflict，不覆盖', async () => {
  const src = await tmpdir('src2');
  const dst = await tmpdir('dst2');
  allowDirectory(src);
  const file = path.join(src, 'x.txt');
  await fs.writeFile(file, 'new-content');
  const args = { sourcePath: file, destRoot: dst, tier: 'archive', year: '2026', bundleId: 'vol:A401', rel: 'x.txt' };
  const dest = buildDestPath(args);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.writeFile(dest, 'old-conten');  // 同长度、不同内容

  const result = await copyInto(args);
  assert.equal(result.ok, false);
  assert.equal(result.action, 'conflict');
  assert.equal(await fs.readFile(dest, 'utf8'), 'old-conten', '目标不能被覆盖');
});

test('copyInto：源不存在 → missing-source，不抛', async () => {
  const dst = await tmpdir('dst3');
  allowDirectory(dst);
  const result = await copyInto({
    sourcePath: path.join(dst, 'nope.txt'),
    destRoot: dst,
    tier: 'archive',
    year: '2026',
    bundleId: 'vol:A401',
    rel: 'nope.txt',
  });
  assert.equal(result.ok, false);
  assert.equal(result.action, 'missing-source');
});

test('copyInto：源没被本次会话放行 → 403', async () => {
  const src = await tmpdir('src4');
  const dst = await tmpdir('dst4');
  const file = path.join(src, 'secret.txt');
  await fs.writeFile(file, 'x');
  await assert.rejects(
    copyInto({ sourcePath: file, destRoot: dst, tier: 'archive', year: '2026', bundleId: 'vol:A401', rel: 'secret.txt' }),
    (error) => error.status === 403 || /放行/.test(error.message),
  );
});

test('copyInto：dryRun 只算落点，不落盘', async () => {
  const src = await tmpdir('src5');
  const dst = await tmpdir('dst5');
  allowDirectory(src);
  const file = path.join(src, 'd.txt');
  await fs.writeFile(file, 'data');
  const result = await copyInto({ sourcePath: file, destRoot: dst, tier: 'archive', year: '2026', bundleId: 'vol:A401', rel: 'd.txt', dryRun: true });
  assert.equal(result.action, 'dry-run');
  await assert.rejects(fs.stat(result.destPath));
});

test('volumeAbsolutePath：不给盘符就返回空，绝不猜', () => {
  assert.equal(volumeAbsolutePath('J', 'photos/2026', 'a.jpg'), 'J:\\photos\\2026\\a.jpg');
  assert.equal(volumeAbsolutePath('j:', '', 'a.jpg'), 'J:\\a.jpg');
  assert.equal(volumeAbsolutePath('', 'photos', 'a.jpg'), '');
});

test('copyActionState：能执行时给出源路径与目标盘符', () => {
  const letters = new Map([['A401-6B8F', 'C'], ['4E21-0000', 'J']]);
  const spec = { rel: 'docs/a.txt', source: { kind: 'volume', volumeId: 'A401-6B8F', rel: 'stuff' } };
  const state = copyActionState({ spec, action: { diskId: 'vol:4E21-0000' }, letterByVolume: letters });
  assert.equal(state.executable, true);
  assert.deepEqual(state.blockers, []);
  assert.equal(state.sourcePath, 'C:\\stuff\\docs\\a.txt');
  assert.equal(state.targetLetter, 'J');
});

test('copyActionState：目标盘离线 / 加密 / 缺 rel 都要写清原因', () => {
  const letters = new Map([['A401-6B8F', 'C']]);
  const spec = { rel: 'a.txt', source: { kind: 'volume', volumeId: 'A401-6B8F', rel: 'stuff' } };

  const offline = copyActionState({ spec, action: { diskId: 'vol:GONE-0001' }, letterByVolume: letters });
  assert.equal(offline.executable, false);
  assert.match(offline.blockers.join('），'), /目标盘不在本机/);

  const encrypted = copyActionState({ spec, action: { diskId: 'vol:A401-6B8F', encrypted: true }, letterByVolume: letters });
  assert.equal(encrypted.executable, false);
  assert.match(encrypted.blockers.join('），'), /加密/);

  const noRel = copyActionState({ spec: { ...spec, rel: '' }, action: { diskId: 'vol:A401-6B8F' }, letterByVolume: letters });
  assert.equal(noRel.executable, false);
  assert.match(noRel.blockers.join('），'), /相对路径/);

  const zip = copyActionState({ spec: { ...spec, source: { kind: 'zip' } }, action: { diskId: 'vol:A401-6B8F' }, letterByVolume: letters });
  assert.match(zip.blockers.join('），'), /压缩包/);
});

test('renderTierHtml：可执行的行渲染出按钮，不可执行的行渲染成不可执行', () => {
  const view = {
    generatedAt: Date.now(),
    missingConfig: false,
    degraded: [],
    bundles: [{ id: 'vol:A401/stuff', files: 2 }],
    summary: { files: 2 },
    queue: [
      {
        fileKey: 'vol:A401/stuff/docs/a.txt',
        name: 'a.txt',
        size: 1024,
        from: 'hot',
        to: 'archive',
        diskId: 'vol:4E21-0000',
        encrypted: false,
        copies: 0,
        reason: 'base:normal.migration',
        executable: true,
        blockers: [],
        sourcePath: 'C:\\stuff\\docs\\a.txt',
        targetLetter: 'J',
      },
      {
        fileKey: 'vol:A401/stuff/docs/b.txt',
        name: 'b.txt',
        size: 2048,
        from: 'hot',
        to: 'cold',
        diskId: 'vol:GONE-0001',
        encrypted: false,
        copies: 0,
        reason: 'base:normal.migration',
        executable: false,
        blockers: ['目标盘不在本机（离线只排队）'],
        sourcePath: 'C:\\stuff\\docs\\b.txt',
        targetLetter: '',
      },
    ],
    cards: {
      stage: { tier: 'hot', disks: [], worstPercent: -1, warnPercent: 90 },
      queue: { total: 2, executable: 1, overdue: 0, pendingLanded: false },
      online: { total: 0, online: 0 },
      verify: { anomalies: 0 },
      fleet: null,
    },
    alerts: [],
    devices: [],
    files: [],
    fleet: null,
  };
  const html = renderTierHtml(view);
  assert.match(html, /data-action="tier-copy"/);
  assert.match(html, /data-file-key="vol:A401\/stuff\/docs\/a\.txt"/);
  assert.match(html, /可点执行 1/);
  assert.match(html, /不可执行/);
  assert.match(html, new RegExp(TIER_ROOT_DIRNAME));
});

test('副本记录：targetId 用 vol:<卷ID>，remotePath 用落点相对路径', () => {
  const record = makeCopyRecord({
    fileKey: 'vol:A401/stuff/docs/a.txt',
    contentHash: 'abc123',
    size: 10,
    targetId: 'vol:4E21-0000',
    targetKind: 'volume',
    remotePath: 'archive/2026/vol_A401_stuff-1a2b3c4d/docs/a.txt',
    status: 'active',
  });
  assert.equal(record.targetId, 'vol:4E21-0000');
  assert.equal(record.status, 'active');
  assert.equal(record.remoteDir, 'archive/2026/vol_A401_stuff-1a2b3c4d/docs');
  assert.equal(record.remoteName, 'a.txt');
});
// ---- 配置生成 ----

/** 本机形态夹具：内置 NVMe 480GiB（C）+ 外接 USB 55GiB（J/K）+ 一个 1PiB 虚拟盘（U）。 */
function realHostInfo() {
  return {
    volumes: { C: 'A401-6B8F', J: '4E21-0000', K: '8281-15CC', U: '7360-56ED' },
    volumeUsage: {
      C: { sizeBytes: 510275874816, freeBytes: 42338455552, usedPercent: 0.917 },
      J: { sizeBytes: 59986018304, freeBytes: 37083938816, usedPercent: 0.3818 },
      K: { sizeBytes: 33277440, freeBytes: 1087488, usedPercent: 0.9673 },
      U: { sizeBytes: 2 ** 50, freeBytes: 2 ** 50, usedPercent: 0 },
    },
    physicalDisks: {
      0: { diskNumber: 0, busType: 'SCSI', sizeBytes: 512105932800, letters: ['C'] },
      1: { diskNumber: 1, busType: 'USB', sizeBytes: 60019868160, letters: ['J', 'K'] },
    },
  };
}

test('recommendTierDisks：内置盘进 Stage/Hot，USB 盘进 Cold，1 PiB 虚拟盘排除、Archive 不猜', () => {
  const { disks, notes } = recommendTierDisks(realHostInfo());
  assert.deepEqual(disks.Stage, ['vol:A401-6B8F']);
  assert.deepEqual(disks.Hot, ['vol:A401-6B8F']);
  assert.deepEqual(disks.Cold, ['vol:4E21-0000']);
  assert.deepEqual(disks.Archive, []);
  assert.deepEqual(disks.Warm, []);
  assert.ok(!JSON.stringify(disks).includes('7360-56ED'), '1 PiB 虚拟盘不能当落点');
  assert.equal(notes.length, 4);
  assert.match(notes.join('；'), /Archive 要求异地/);
});

test('recommendTierDisks：没有盘信息时全部留空，不瞎猜', () => {
  const { disks } = recommendTierDisks({});
  assert.deepEqual(disks, { Stage: [], Hot: [], Warm: [], Cold: [], Archive: [] });
});

test('recommendTierDisks：拿不到 busType 时只认系统盘 C 当内置', () => {
  const hostInfo = { volumes: { C: 'A401-6B8F', D: 'DDDD-1111' }, volumeUsage: { C: { sizeBytes: 100 }, D: { sizeBytes: 200 } } };
  const { disks } = recommendTierDisks(hostInfo);
  assert.deepEqual(disks.Hot, ['vol:A401-6B8F'], '总线未知时不能按容量把 D: 当内置');
  assert.deepEqual(disks.Cold, [], '总线未知时不能猜外接盘');
});

test('buildDraftConfig：保留模板规则，只改 tiers[].disks，并留下生成痕迹', () => {
  const template = {
    schemaVersion: 2,
    tiers: [
      { id: 'Stage', alwaysOnline: true, disks: [] },
      { id: 'Hot', alwaysOnline: true, disks: ['vol:OLD'] },
      { id: 'Cold', alwaysOnline: false, disks: [] },
      { id: 'Archive', offsite: true, disks: [] },
    ],
    ruleEngine: { baseMatrix: { normal: { migration: { copies: [{ tier: 'Cold', count: 1 }] } } } },
  };
  const { config, notes } = buildDraftConfig({ template, hostInfo: realHostInfo(), at: Date.UTC(2026, 11, 6) });
  assert.deepEqual(config.tiers.find((tier) => tier.id === 'Hot').disks, ['vol:A401-6B8F'], '旧占位值必须被替换');
  assert.deepEqual(config.tiers.find((tier) => tier.id === 'Cold').disks, ['vol:4E21-0000']);
  assert.deepEqual(config.tiers.find((tier) => tier.id === 'Archive').disks, []);
  assert.deepEqual(config.ruleEngine, template.ruleEngine, '规则部分一个字都不能动');
  assert.equal(config.generated.by, 'tier-dashboard');
  assert.equal(config.generated.at, '2026-12-06T00:00:00.000Z');
  assert.deepEqual(config.generated.notes, notes);
});

test('buildDraftConfig：没有模板直接报错，不返回半成品', () => {
  assert.throws(() => buildDraftConfig({ hostInfo: realHostInfo() }), /缺少配置模板/);
});

test('writeTierConfig：建目录失败也要落盘（后端不认 recursive）', async () => {
  const calls = [];
  const fp = {
    mkdir: async (dir, options) => {
      calls.push(['mkdir', dir, options]);
      if (options) throw new Error('ENOTSUP'); // 模拟不认 recursive 的后端
    },
    writeFile: async (target, text) => { calls.push(['writeFile', target, text]); },
  };
  const path = await writeTierConfig({ schemaVersion: 2 }, { fp });
  assert.equal(path, 'tier/config/tier-config.json');
  assert.deepEqual(calls[0], ['mkdir', 'tier/config', { recursive: true }]);
  assert.deepEqual(calls[1], ['mkdir', 'tier/config', undefined]);
  assert.equal(calls[2][0], 'writeFile');
  assert.equal(calls[2][1], 'tier/config/tier-config.json');
  assert.match(calls[2][2], /"schemaVersion": 2/);
  assert.ok(calls[2][2].endsWith('\n'));
});

test('writeTierConfig：没有数据组 fs 时明确报错', async () => {
  await assert.rejects(writeTierConfig({}, { fp: null }), /数据同步组未就绪/);
});

import { tierEditorModel, toggleTierDisk } from '../web/tier-actions.js';

function cfg(tiers) {
  return { schemaVersion: 2, ruleEngine: { mergeOrder: ['base'] }, tiers };
}

test('tierEditorModel：列出层与可选卷，虚拟盘不进选项', () => {
  const config = cfg([
    { id: 'Stage', disks: ['vol:A401-6B8F'] },
    { id: 'Cold', disks: ['vol:4E21-0000'] },
    { id: 'Archive', offsite: true, disks: [] },
  ]);
  const editor = tierEditorModel({ rawConfig: config, hostInfo: realHostInfo() });
  assert.deepEqual(editor.options.map((o) => o.letter), ['C', 'J', 'K'], 'U: 是 1 PiB 虚拟盘，不能出现在选项里');
  const k = editor.options.find((o) => o.letter === 'K');
  assert.match(k.blocked, /只剩/, 'K: 只剩 1 MiB 的卷要标出来，不能让人误点');
  assert.equal(editor.options.find((o) => o.letter === 'C').blocked, '', '正常卷不该被拦');
  assert.equal(editor.path, 'tier/config/tier-config.json');
  const stage = editor.tiers.find((t) => t.id === 'Stage');
  assert.deepEqual(stage.disks, [{ diskId: 'vol:A401-6B8F', letter: 'C', online: true }]);
  const archive = editor.tiers.find((t) => t.id === 'Archive');
  assert.equal(archive.offsite, true);
  assert.deepEqual(archive.disks, []);
});

test('tierEditorModel：配置里的卷不在本机时标成不在线', () => {
  const editor = tierEditorModel({
    rawConfig: cfg([{ id: 'Cold', disks: ['vol:ZZZZ-9999'] }]),
    hostInfo: realHostInfo(),
  });
  assert.deepEqual(editor.tiers[0].disks, [{ diskId: 'vol:ZZZZ-9999', letter: '', online: false }]);
});

test('tierEditorModel：没有 tiers 时返回 null，不渲染空壳面板', () => {
  assert.equal(tierEditorModel({ rawConfig: {}, hostInfo: realHostInfo() }), null);
});

test('toggleTierDisk：挂上/摘掉只动 tiers[].disks，规则原样保留', () => {
  const config = cfg([{ id: 'Hot', disks: ['vol:A401-6B8F'] }, { id: 'Cold', disks: [] }]);
  const added = toggleTierDisk(config, 'Cold', '4E21-0000', true);
  assert.equal(added.changed, true);
  assert.deepEqual(added.config.tiers[1].disks, ['vol:4E21-0000']);
  assert.deepEqual(added.config.tiers[0].disks, ['vol:A401-6B8F'], '别的层不能被顺手改动');
  assert.deepEqual(added.config.ruleEngine, { mergeOrder: ['base'] }, '规则矩阵不能被改写');
  assert.deepEqual(config.tiers[1].disks, [], '原对象不能被就地修改');
});

test('toggleTierDisk：重复挂同一卷不产生重复项，且报告未变更', () => {
  const config = cfg([{ id: 'Hot', disks: ['vol:A401-6B8F'] }]);
  const again = toggleTierDisk(config, 'Hot', 'vol:A401-6B8F', true);
  assert.equal(again.changed, false);
  assert.deepEqual(again.config.tiers[0].disks, ['vol:A401-6B8F']);
});

test('toggleTierDisk：摘掉不存在的卷不报错也不改配置', () => {
  const config = cfg([{ id: 'Hot', disks: ['vol:A401-6B8F'] }]);
  const removed = toggleTierDisk(config, 'Hot', 'DDDD-1111', false);
  assert.equal(removed.changed, false);
  assert.deepEqual(removed.config.tiers[0].disks, ['vol:A401-6B8F']);
});

test('层位面板渲染：已挂的按钮带 on，点上去能看出是哪一层哪个卷', () => {
  const config = cfg([
    { id: 'Stage', disks: ['vol:A401-6B8F'] },
    { id: 'Cold', offsite: true, disks: [] },
  ]);
  const html = renderTierHtml({
    generatedAt: Date.now(),
    missingConfig: false,
    degraded: [],
    bundles: [],
    summary: { files: 0 },
    queue: [],
    cards: {
      stage: { tier: 'hot', disks: [], worstPercent: -1, warnPercent: 90 },
      queue: { total: 0, executable: 0, overdue: 0, pendingLanded: false },
      online: { total: 0, online: 0 },
      verify: { anomalies: 0 },
      fleet: null,
    },
    alerts: [],
    devices: [],
    files: [],
    fleet: null,
    editor: tierEditorModel({ rawConfig: config, hostInfo: realHostInfo() }),
  });
  assert.match(html, /层位设置/);
  assert.match(html, /data-action="tier-disk-toggle"[^>]*data-tier="Stage"[^>]*data-volume="A401-6B8F"[^>]*data-on="1"/);
  assert.match(html, /data-tier="Cold"[^>]*data-volume="A401-6B8F"[^>]*data-on="0"/);
  assert.match(html, /要求异地/, 'Archive/异地这种属性要显示出来，人才能判断该不该挂');
  assert.match(html, /data-tier="Stage" data-volume="8281-15CC"[^>]*disabled/, '空间见底的 K: 按钮要置灰');
});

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
import { renderTierHtml, renderConfigHtml } from '../web/tier-view.js';
import { recommendTierDisks, buildDraftConfig, writeTierConfig, writeTierConfigSynced, destRootFor } from '../web/tier-actions.js';

async function tmpdir(tag) {
  return fs.mkdtemp(path.join(os.tmpdir(), `zb-tier-${tag}-`));
}

/** 仓库根：有几个用例要读源码确认「接线接上了」，光测渲染函数不够。 */
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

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

test('buildDestPath：落点在 root 下，bundle 段按原层级铺开', () => {
  const root = path.resolve(os.tmpdir(), 'probe-root');
  const dest = buildDestPath({ destRoot: root, tier: 'archive', year: '2026', bundleId: 'vol:A401/stuff', rel: 'docs/a.txt' });
  const inside = path.relative(root, dest);
  assert.ok(!inside.startsWith('..'), '不许越界');
  const parts = inside.split(path.sep);
  assert.equal(parts[0], 'archive');
  assert.equal(parts[1], '2026');
  // bundle 段是 vol_<卷>/<内部路径...>，不是压成一个 key。
  assert.equal(parts[2], 'vol_A401');
  assert.equal(parts[3], 'stuff');
  assert.equal(parts.slice(4).join('/'), 'docs/a.txt');
});

test('buildDestPath：中文目录不被洗成下划线，非法字符才换', () => {
  const root = path.resolve(os.tmpdir(), 'probe-root');
  const dest = buildDestPath({ destRoot: root, tier: 'cold', year: '2026', bundleId: 'vol:A401/铁北职高精装修图审版电子图/1甲供', rel: '图纸 a.dwg' });
  const inside = path.relative(root, dest).split(path.sep);
  assert.deepEqual(inside.slice(2, 5), ['vol_A401', '铁北职高精装修图审版电子图', '1甲供']);
  assert.equal(inside.slice(5).join('/'), '图纸 a.dwg');
  const bad = buildDestPath({ destRoot: root, tier: 'cold', year: '2026', bundleId: 'vol:A401/a:b', rel: 'x.txt' });
  assert.match(path.relative(root, bad), /a_b-/, '洗过就挂短哈希，免得两个目录撞名');
});

test('buildDestPath：destRoot 必须是绝对路径', () => {
  assert.throws(() => buildDestPath({ destRoot: 'relative/root', tier: 'a', year: '2026', bundleId: 'b', rel: 'c.txt' }), /绝对路径|absolute|invalid windows path/);
});

test('destRelFor：层/年/bundle 层级/rel，bundle 不拍平', () => {
  assert.equal(
    destRelFor({ tier: 'cold', year: '2026', bundleId: 'vol:X', rel: 'a/b.txt' }),
    tierPathFor('cold', '2026', 'vol_X', 'a/b.txt'),
  );
  assert.equal(
    destRelFor({ tier: 'Cold', year: '2026', bundleId: 'vol:BEDE-7CA6/codes/AllBackup', rel: 'NewBackup/a.jpg' }),
    'Cold/2026/vol_BEDE-7CA6/codes/AllBackup/NewBackup/a.jpg',
  );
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

test('落点根就是 <盘>:\\ufs（小写），页面和复制都认这一个常量', () => {
  assert.equal(TIER_ROOT_DIRNAME, 'ufs');
  assert.equal(destRootFor('j:'), 'J:\\ufs');
  assert.equal(destRootFor(''), '');
  // 根目录名换了，层/年/bundle/rel 那一段不受影响，copies 记录里的相对路径还按老形状拼。
  assert.equal(tierPathFor('Cold', '2026', 'b1', 'a/b.txt'), 'Cold/2026/b1/a/b.txt');
});

test('renderTierHtml：逐文件明细铺成目录树，并标出「第 k/n 份」', () => {
  const base = {
    size: 1024,
    from: '—',
    encrypted: false,
    copies: 2,
    reason: 'base:normal.migration',
    executable: true,
    blockers: [],
    sourcePath: 'C:\\stuff\\docs\\a.txt',
    targetLetter: 'J',
    bundleId: 'vol:BEDE-7CA6/AllBackup',
    year: '2026',
  };
  const row = (over) => ({ ...base, ...over });
  const view = {
    generatedAt: Date.now(),
    missingConfig: false,
    degraded: [],
    bundles: [{ id: 'vol:BEDE-7CA6/AllBackup', files: 3 }],
    summary: { files: 3 },
    queue: [
      row({
        fileKey: 'vol:BEDE-7CA6/AllBackup/docs/a.txt', name: 'a.txt', rel: 'docs/a.txt', dir: 'docs',
        to: 'Hot', diskId: 'vol:A401-6B8F', copySeq: 1, copySlots: 2,
      }),
      row({
        fileKey: 'vol:BEDE-7CA6/AllBackup/docs/a.txt', name: 'a.txt', rel: 'docs/a.txt', dir: 'docs',
        to: 'Cold', diskId: 'vol:4E21-0000', copySeq: 2, copySlots: 2,
      }),
      row({
        fileKey: 'vol:BEDE-7CA6/AllBackup/docs/sub/b.txt', name: 'b.txt', rel: 'docs/sub/b.txt', dir: 'docs/sub',
        to: 'Cold', diskId: 'vol:4E21-0000', copySeq: 1, copySlots: 1, size: 2048,
      }),
      row({
        fileKey: 'vol:BEDE-7CA6/AllBackup/docs/sub/c.txt', name: 'c.txt', rel: 'docs/sub/c.txt', dir: 'docs/sub',
        to: 'Cold', diskId: 'vol:GONE-0001', copySeq: 1, copySlots: 1, size: 4096,
        executable: false, blockers: ['目标盘不在本机'],
      }),
    ],
    cards: {
      stage: { tier: 'hot', disks: [], worstPercent: -1, warnPercent: 90 },
      queue: { total: 4, executable: 3, overdue: 0, pendingLanded: false },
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
  // bundle 根 + docs + docs/sub：三层各一行，不是一个目录一段平铺列表。
  assert.equal((html.match(/class="tier-dir-row/g) || []).length, 3);
  assert.match(html, /<b[^>]*>AllBackup<\/b>/);
  assert.match(html, /<b[^>]*>docs<\/b>/);
  assert.match(html, /<b[^>]*>sub<\/b>/);
  // 目录行上的数字是整棵子树的合计：docs 含 sub 里的两个文件。
  assert.match(html, /<b[^>]*>docs<\/b>\s*<span class="tier-dir-meta">3 个文件/);
  assert.match(html, /<b[^>]*>sub<\/b>\s*<span class="tier-dir-meta">2 个文件/);
  // 缩进随层级递增，树形靠它表达。
  assert.match(html, /padding-left:8px/);
  assert.match(html, /padding-left:26px/);
  assert.match(html, /padding-left:44px/);
  // 折叠三角是可点的按钮，且每行都记了自己挂在谁下面。
  assert.match(html, /data-action="tier-dir-toggle"/);
  // 身份用「路径」而不是 d1/d2 序号：规则一改行序全变，序号会串味，路径不会。
  assert.match(html, /data-dir-key="vol:BEDE-7CA6\/AllBackup"/);
  assert.match(html, /data-dir-key="vol:BEDE-7CA6\/AllBackup\/docs"/);
  assert.match(html, /data-dir-key="vol:BEDE-7CA6\/AllBackup\/docs\/sub"/);
  assert.match(html, /<tr data-parent-key="vol:BEDE-7CA6\/AllBackup\/docs"[^>]*>[\s\S]*?第 1\/2 份/);
  assert.match(html, /第 1\/2 份/);
  assert.match(html, /第 2\/2 份/);
});

test('renderTierHtml：大目录默认折叠，文件行带 hidden，展开后能回到树上', () => {
  const rows = Array.from({ length: 120 }, (_, i) => ({
    fileKey: `vol:BEDE-7CA6/big/f${i}.bin`,
    name: `f${i}.bin`,
    rel: `big/f${i}.bin`,
    dir: 'big',
    bundleId: 'vol:BEDE-7CA6/big',
    year: '2026',
    size: 1024,
    from: '—',
    to: 'Cold',
    diskId: 'vol:4E21-0000',
    encrypted: false,
    copies: 0,
    copySeq: 1,
    copySlots: 1,
    reason: 'base:normal.migration',
    executable: true,
    blockers: [],
    sourcePath: `V:\\big\\f${i}.bin`,
    targetLetter: 'J',
  }));
  const view = {
    generatedAt: Date.now(),
    missingConfig: false,
    degraded: [],
    bundles: [{ id: 'vol:BEDE-7CA6/big', files: 120 }],
    summary: { files: 120 },
    queue: rows,
    cards: {
      stage: { tier: 'hot', disks: [], worstPercent: -1, warnPercent: 90 },
      queue: { total: 120, executable: 120, overdue: 0, pendingLanded: false },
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
  // 120 个文件的目录默认收起：三角朝右、aria 说折叠、明细行先拿 hidden 藏住。
  assert.match(html, /class="tier-dir-toggle collapsed"[^>]*data-collapsed="1" aria-expanded="false"/);
  assert.match(html, /<tr data-parent-key="vol:BEDE-7CA6\/big\/big" hidden>/);
  assert.equal((html.match(/<tr data-parent-key="vol:BEDE-7CA6\/big\/big" hidden>/g) || []).length, 120);
});

test('renderTierHtml：缺省全折叠与文件数无关（2 个文件也收起），两块树都带「全展开」', () => {
  // 老规则是「子树满 100 个文件才折」，于是真实数据里绝大多数目录都是摊开的，
  // 一进页面就是一屏几百行。现在改成「有子节点就折」，这一例用小目录钉住它。
  const rows = ['a.txt', 'b.txt'].map((name) => ({
    fileKey: `vol:BEDE-7CA6/small/${name}`,
    name,
    rel: `small/${name}`,
    dir: 'small',
    bundleId: 'vol:BEDE-7CA6/small',
    year: '2026',
    size: 512,
    from: '—',
    to: 'Cold',
    diskId: 'vol:4E21-0000',
    encrypted: false,
    copies: 0,
    copySeq: 1,
    copySlots: 1,
    reason: 'base:normal.migration',
    executable: true,
    blockers: [],
    sourcePath: `V:\\small\\${name}`,
    targetLetter: 'J',
  }));
  const view = {
    generatedAt: Date.now(),
    missingConfig: false,
    degraded: [],
    bundles: [{ id: 'vol:BEDE-7CA6/small', files: 2 }],
    summary: { files: 2 },
    queue: rows,
    cards: {
      stage: { tier: 'hot', disks: [], worstPercent: -1, warnPercent: 90 },
      queue: { total: 2, executable: 2, overdue: 0, pendingLanded: false },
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
  // 两个文件的目录一样收起：明细行先拿 hidden 藏住，等用户点三角。
  assert.equal((html.match(/<tr data-parent-key="vol:BEDE-7CA6\/small\/small" hidden>/g) || []).length, 2);
  // bundle 根是折的（子树里 2 个文件），它下面那层目录跟着一起藏起来。
  assert.match(html, /<tr class="tier-dir-row tier-dir-root" data-dir-key="vol:BEDE-7CA6\/small"[^>]*>\s*<td[^>]*>\s*<button type="button" class="tier-dir-toggle collapsed"[^>]*data-collapsed="1" aria-expanded="false"/);
  assert.equal((html.match(/class="tier-dir-toggle collapsed"/g) || []).length, 1);
  // 默认不让用户一行行手点：树块标题上有「全展开」（这一份数据只有逐文件那块树）。
  assert.equal((html.match(/data-action="tier-dir-all"/g) || []).length, 1);
  assert.match(html, /data-action="tier-dir-all" data-mode="expand"[^>]*>全展开</);
});

test('全展开按钮接着写回 dirState：否则点完重画又弹回折叠', async () => {
  const src = await fs.readFile(path.join(ROOT, 'web', 'tier-dashboard.js'), 'utf8');
  const start = src.indexOf('function toggleAllDirRows(');
  assert.ok(start > 0, '找不到 toggleAllDirRows');
  const body = src.slice(start, start + 700);
  // 键要落进 dirState（重画后优先于渲染期的缺省值），并且当场同步一次 DOM。
  assert.match(body, /dirState\.set\(row\.dataset\.dirKey/);
  assert.match(body, /syncDirRows\(table\)/);
  // 派发里必须有这一支，不然按钮是个死按钮。
  assert.match(src, /data-action="tier-dir-all"/);
  assert.match(src, /toggleAllDirRows\(dirAll\)/);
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

test('writeTierConfigSynced：写进组 + flush 成功才算「已推送」', async () => {
  const calls = [];
  const fp = { writeFile: async (target) => calls.push(['writeFile', target]) };
  let flushed = 0;
  const group = { flush: async () => { flushed += 1; } };
  const ok = await writeTierConfigSynced({ schemaVersion: 2 }, { fp, group });
  assert.equal(ok.path, 'tier/config/tier-config.json');
  assert.equal(ok.synced, true);
  assert.equal(flushed, 1);
  assert.deepEqual(calls[0], ['writeFile', 'tier/config/tier-config.json']);
});

test('writeTierConfigSynced：flush 失败要如实说「没推送」，不能当成没保存', async () => {
  const fp = { writeFile: async () => {} };
  const group = { flush: async () => { throw new Error('后端离线'); } };
  const failed = await writeTierConfigSynced({}, { fp, group });
  assert.equal(failed.path, 'tier/config/tier-config.json', '写进去这件事仍然成立');
  assert.equal(failed.synced, false);
  assert.match(failed.reason, /后端离线/);
});

test('writeTierConfigSynced：没有数据组实例时明确报「未连接」', async () => {
  const fp = { writeFile: async () => {} };
  const out = await writeTierConfigSynced({}, { fp, group: null });
  assert.equal(out.synced, false);
  assert.match(out.reason, /没有已连接的数据组/);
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
  assert.deepEqual(editor.options.map((o) => o.letter), ['C', 'J', 'K', 'U'], 'U: 是 1 PiB 虚拟盘：要看得见，但排在最后且不能选');
  const u = editor.options.find((o) => o.letter === 'U');
  assert.equal(u.placeholder, true, '占位容量的卷要标成占位');
  assert.match(u.blocked, /1 PiB|选盘/, '占位容量的卷不能被选成落点，理由要写在悬停里');
  const k = editor.options.find((o) => o.letter === 'K');
  assert.match(k.blocked, /只剩/, 'K: 只剩 1 MiB 的卷要标出来，不能让人误点');
  assert.equal(editor.options.find((o) => o.letter === 'C').blocked, '', '正常卷不该被拦');
  assert.equal(editor.path, 'tier/config/tier-config.json');
  const stage = editor.tiers.find((t) => t.id === 'Stage');
  assert.deepEqual(stage.disks.map((d) => ({ diskId: d.diskId, letter: d.letter, label: d.label, online: d.online })),
    [{ diskId: 'vol:A401-6B8F', letter: 'C', label: 'C:', online: true }]);
  const archive = editor.tiers.find((t) => t.id === 'Archive');
  assert.equal(archive.offsite, true);
  assert.deepEqual(archive.disks, []);
});

test('tierEditorModel：没有盘符的卷也是一个存储，不能显示成「<卷 id>:」', () => {
  const editor = tierEditorModel({
    rawConfig: cfg([{ id: 'Cold', disks: ['vol:dc3088c3-1a1f-4ad5-ac81-158db3aadb6b'] }]),
    hostInfo: realHostInfo(),
  });
  // 本机没枚举到的卷：仍然出现在选项里，标成存储 + 不在本机，而不是退化成盘符。
  const option = editor.options.find((o) => o.volumeId === 'dc3088c3-1a1f-4ad5-ac81-158db3aadb6b');
  assert.ok(option, '配置引用的卷必须出现在可选项里');
  assert.equal(option.letter, '');
  assert.match(option.label, /^存储 /);
  assert.match(option.kind, /网盘|挂载/);
  const disk = editor.tiers[0].disks[0];
  assert.match(disk.label, /^存储 /, '当前挂载也要写存储名');
  assert.equal(disk.letter, '');
  assert.equal(disk.online, false);
});

test('tierEditorModel：配置里的卷不在本机时标成不在线', () => {
  const editor = tierEditorModel({
    rawConfig: cfg([{ id: 'Cold', disks: ['vol:ZZZZ-9999'] }]),
    hostInfo: realHostInfo(),
  });
  const disk = editor.tiers[0].disks[0];
  assert.deepEqual(
    { diskId: disk.diskId, letter: disk.letter, online: disk.online },
    { diskId: 'vol:ZZZZ-9999', letter: '', online: false },
  );
  assert.match(disk.label, /^存储 /, '没盘符的存储要有名字，不能是空字符串');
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

test('层位面板渲染（配置页）：已挂的按钮带 on，点上去能看出是哪一层哪个卷', () => {
  const config = cfg([
    { id: 'Stage', disks: ['vol:A401-6B8F'] },
    { id: 'Cold', offsite: true, disks: [] },
  ]);
  const html = renderConfigHtml({
    path: 'tier/config/tier-config.json',
    connected: true,
    sync: null,
    degraded: [],
    generatedAt: Date.now(),
    missingConfig: false,
    editor: tierEditorModel({ rawConfig: config, hostInfo: realHostInfo() }),
    matrix: null,
  });
  assert.match(html, /层位设置/);
  assert.match(html, /data-action="tier-disk-toggle"[^>]*data-tier="Stage"[^>]*data-volume="A401-6B8F"[^>]*data-on="1"/);
  assert.match(html, /data-tier="Cold"[^>]*data-volume="A401-6B8F"[^>]*data-on="0"/);
  assert.match(html, /要求异地/, 'Archive/异地这种属性要显示出来，人才能判断该不该挂');
  assert.match(html, /data-tier="Stage" data-volume="8281-15CC"[^>]*disabled/, '空间见底的 K: 按钮要置灰');
  // 选项要能认出「这是哪块存储」：名字 + 类型/剩余，而不是只有一个字母。
  assert.match(html, /tier-chip-name">C:</);
  assert.match(html, /tier-chip-meta">[^<]*(本地卷|USB 盘|内置盘)/);
  // 一层没挂任何卷时写「未设置」，不能留一个盘符或空白。
  assert.match(html, /tier-hint-inline">未设置</, '没有挂卷的层要明确写未设置');
});

test('层位设置：每层一块，存储按列宽自动铺开，一行不止一块，也不塞进同一个格子', async () => {
  const config = cfg([
    { id: 'Stage', disks: ['vol:A401-6B8F'] },
    { id: 'Cold', offsite: true, disks: [] },
  ]);
  const editor = tierEditorModel({ rawConfig: config, hostInfo: realHostInfo() });
  const html = renderConfigHtml({
    path: 'tier/config/tier-config.json',
    connected: true,
    sync: null,
    degraded: [],
    generatedAt: Date.now(),
    missingConfig: false,
    editor,
    matrix: null,
  });

  // 层是块，不是表格里的行：盘一多，横着排的 chip 会连成一条读不出边界的流水。
  assert.equal((html.match(/class="tier-layer"/g) || []).length, editor.tiers.length, '每层要有自己的一块');
  assert.ok(!html.includes('<th>可选卷</th>'), '不再是「可选卷」一格塞全部存储');
  // 选项都落在层的分组里，块数 = 层数 × 可选存储数。
  assert.equal(
    (html.match(/class="tier-chip tier-chip-row/g) || []).length,
    editor.tiers.length * editor.options.length,
    '可选存储要逐块列出',
  );
  // 一行三件事：哪块存储、它是什么/剩多少、这一块点了会怎样。
  assert.match(html, /tier-chip-name">C:</);
  assert.match(html, /tier-chip-state">已挂</);
  assert.match(html, /tier-chip-state">挂上</);
  assert.match(html, /tier-chip-state">不可选</, '空间见底的盘要写清为什么点不了');

  // 一行放几块交给列宽：宽屏自动铺多列，窄屏收成一列；两种都不需要横向滚动。
  const css = await fs.readFile(path.join(ROOT, 'web', 'style.css'), 'utf8');
  assert.match(css, /\.tier-layer-options\s*\{[^}]*grid-template-columns:\s*repeat\(auto-fill, minmax\(/, '宽屏要自动铺成多列');
  assert.match(css, /@media \(max-width: 640px\)[\s\S]*?\.tier-layer-options\s*\{[^}]*grid-template-columns:\s*1fr/, '窄屏要收成一列');
  assert.match(css, /\.tier-chip-row\s*\{[^}]*width:\s*100%/, '每块占满自己那一格，长名字不被挤成一条');
  assert.match(css, /\.tier-chip-state\s*\{[^}]*margin-left:\s*auto/, '状态要靠右，一眼看出挂没挂上');
  // 剩余空间是选盘的主要依据：装不下就省略号，不许整段藏掉。
  assert.match(css, /\.tier-chip-row \.tier-chip-meta\s*\{[^}]*text-overflow:\s*ellipsis/, '类型/剩余装不下时要省略号');
  assert.ok(!/\.tier-chip-row \.tier-chip-meta\s*\{[^}]*display:\s*none/.test(css), '不能把剩余空间藏掉');
});

test('renderTierHtml：按目录搬按目录层级铺成树，组挂在所属目录下可整组点执行', () => {
  const rows = [
    qrow({ rel: 'docs/a.txt' }),
    qrow({ rel: 'docs/b.txt', fileKey: 'k2' }),
    qrow({ rel: 'docs/c.txt', fileKey: 'k3', executable: false, blockers: ['需要加密：执行器尚未实现 G2 加密'] }),
  ];
  const groups = groupActions(rows);
  const html = renderTierHtml({
    generatedAt: Date.now(),
    missingConfig: false,
    degraded: [],
    bundles: [],
    summary: { files: 3 },
    queue: rows,
    groups,
    cards: {
      stage: { tier: 'hot', disks: [], worstPercent: -1, warnPercent: 90 },
      queue: { total: 3, executable: 2, groups: 1, overdue: 0, pendingLanded: false },
      online: { total: 0, online: 0 },
      verify: { anomalies: 0 },
      fleet: null,
    },
    alerts: [],
    devices: [],
    files: [],
    fleet: null,
  });
  assert.match(html, /按目录搬/);
  assert.match(html, /data-action="tier-copy-group"/);
  assert.match(html, /1 个不可执行，留在明细里/, '组内被扣下的文件要说出来');
  assert.match(html, /共 3 个文件/);
  // 卷 → stuff → docs 三层节点，组是挂在 docs 下面的叶子，不是平铺一行。
  assert.match(html, /class="tier-dir-row tier-dir-root" data-dir-key="g:vol:A401" data-parent-key=""/);
  assert.match(html, /class="tier-dir-row" data-dir-key="g:vol:A401\/stuff" data-parent-key="g:vol:A401"/);
  assert.match(html, /class="tier-dir-row" data-dir-key="g:vol:A401\/stuff\/docs" data-parent-key="g:vol:A401\/stuff"/);
  assert.match(html, /<tr data-parent-key="g:vol:A401\/stuff\/docs"[^>]*>[\s\S]*?data-action="tier-copy-group"/);
  assert.match(html, /<span class="tier-dir-meta">1 组 · 可执行 1 组（2 个文件）<\/span>/, '小字说清几组、其中几个可执行');
  // 这一块也缺省折叠：卷这一行折起来，下面的 stuff / docs 跟着藏住（不再各标一次折叠）。
  const groupsBlock = html.slice(html.indexOf('data-tier-block="groups"'), html.indexOf('data-tier-block="groups"') + 4000);
  assert.equal((groupsBlock.match(/class="tier-dir-toggle collapsed"/g) || []).length, 1);
  assert.match(html, /data-action="tier-dir-all" data-mode="expand"[^>]*>全展开</, '块标题上要有「全展开」');
});

test('按目录搬：目录行自己就把文件 / 体积 / 落点 / 目标盘填上，不用去数下面的组', () => {
  const rows = [
    qrow({ rel: 'docs/a.txt', size: 10 }),
    qrow({ rel: 'docs/b.txt', fileKey: 'k2', size: 20 }),
  ];
  const html = renderTierHtml(viewFor(rows, { groups: groupActions(rows) }));
  // 顶层卷行（也就是「搬这棵子树 N 组」那一行）四列都要有值。
  const rootRow = html.match(/<tr class="tier-dir-row tier-dir-root"[\s\S]*?<\/tr>/)[0];
  assert.match(rootRow, /<td class="num">2<\/td>/, '文件列是整棵子树的合计');
  assert.match(rootRow, /<td class="num">30 (B|字节)/, '体积列同样是合计');
  assert.match(rootRow, /class="mono tier-dest"[^>]*>\\ufs\\cold\\2026\\vol_A401</, '顶层行写卷根的落点，不是空着');
  assert.match(rootRow, /<td class="mono">J:/, '目标盘写盘符');
  // 子树里组多、落点/盘不一致时不能只写一个，免得看着像只有一个目标。
  const mixed = renderTierHtml(viewFor([
    qrow({ rel: 'docs/a.txt' }),
    qrow({ rel: 'docs/c.txt', fileKey: 'k3', to: 'hot', diskId: 'vol:A401-6B8F', targetLetter: 'C' }),
  ], { groups: groupActions([
    qrow({ rel: 'docs/a.txt' }),
    qrow({ rel: 'docs/c.txt', fileKey: 'k3', to: 'hot', diskId: 'vol:A401-6B8F', targetLetter: 'C' }),
  ]) }));
  const docsRow = mixed.match(/<tr class="tier-dir-row" data-dir-key="g:vol:A401\/stuff\/docs"[\s\S]*?<\/tr>/)[0];
  assert.match(docsRow, /2 个不同落点/);
  assert.match(docsRow, /C: \/ J:/, '两个盘符都写出来');
});

test('按目录搬：父子目录各有一组时缩进成两层，父行合计整棵子树', () => {
  const rows = [
    qrow({ rel: 'docs/a.txt', size: 100 }),
    qrow({ rel: 'docs/sub/b.txt', fileKey: 'k2', size: 50 }),
    qrow({ rel: 'other/c.txt', fileKey: 'k3', size: 20 }),
  ];
  const blankView = (over = {}) => ({
    generatedAt: Date.now(),
    missingConfig: false,
    degraded: [],
    bundles: [],
    summary: { files: rows.length },
    queue: [],
    groups: [],
    cards: {
      stage: { tier: 'hot', disks: [], worstPercent: -1, warnPercent: 90 },
      queue: { total: rows.length, executable: rows.length, groups: 0, overdue: 0, pendingLanded: false },
      online: { total: 0, online: 0 },
      verify: { anomalies: 0 },
      fleet: null,
    },
    alerts: [],
    devices: [],
    files: [],
    fleet: null,
    ...over,
  });
  const html = `<div>${renderTierHtml(blankView({ queue: rows, groups: groupActions(rows) }))}</div>`;
  // 父目录 docs 的合计 = 自己 1 个 + 子目录 1 个。
  assert.match(html, /data-dir-key="g:vol:A401\/stuff\/docs"[\s\S]*?<span class="tier-dir-meta">2 组 · 可执行 2 组（2 个文件）<\/span>/);
  assert.match(html, /class="tier-dir-row" data-dir-key="g:vol:A401\/stuff\/docs\/sub" data-parent-key="g:vol:A401\/stuff\/docs"/);
  assert.match(html, /<tr data-parent-key="g:vol:A401\/stuff\/docs\/sub"[^>]*>[\s\S]*?tier-copy-group/);
  assert.match(html, /padding-left:26px/, '子目录比父目录再进一层');
});

test('按目录搬：父目录自己没有待写文件，子目录有，父行也能「搬这棵子树」', () => {
  const rows = [
    qrow({ rel: 'docs/sub/b.txt', fileKey: 'k1' }),
    qrow({ rel: 'docs/sub/c.txt', fileKey: 'k2' }),
    qrow({ rel: 'docs/sub/deep/d.txt', fileKey: 'k3' }),
  ];
  const groups = groupActions(rows);
  const html = renderTierHtml(viewFor(rows, { groups }));
  // docs 自己没有任何一组，但它下面是 sub 与 sub/deep 两组 → 必须给子树按钮。
  assert.match(html, /<tr class="tier-dir-row" data-dir-key="g:vol:A401\/stuff\/docs"[\s\S]{0,1200}data-action="tier-copy-subtree"/);
  assert.match(html, /data-action="tier-copy-subtree" data-subtree-path="vol:A401\/stuff\/docs"/);
  assert.match(html, /搬这棵子树 2 组/);
  // docs/sub 下面还有 sub/deep，所以它自己也有 2 组；只有一组的叶子目录不再重复给按钮。
  assert.match(html, /data-subtree-path="vol:A401\/stuff\/docs\/sub"/);
  assert.doesNotMatch(html, /data-subtree-path="vol:A401\/stuff\/docs\/sub\/deep"/);
});

test('subtreeGroups：按路径前缀捞子孙目录的组，不串到兄弟目录', () => {
  const groups = groupActions([
    qrow({ rel: 'docs/a.txt', fileKey: 'k1' }),
    qrow({ rel: 'docs/sub/b.txt', fileKey: 'k2' }),
    qrow({ rel: 'docs/sub/deep/c.txt', fileKey: 'k3' }),
    qrow({ rel: 'docs-sub/d.txt', fileKey: 'k4' }),
    qrow({ rel: 'other/e.txt', fileKey: 'k5' }),
  ]);
  const picked = subtreeGroups(groups, 'vol:A401/stuff/docs');
  assert.deepEqual(picked.map((group) => group.dir).sort(), ['docs', 'docs/sub', 'docs/sub/deep']);
  // 前缀只认整段目录：docs-sub 不是 docs 的子孙。
  assert.equal(picked.some((group) => group.dir === 'docs-sub'), false);
  // 从 bundle 根捞，就是全部。
  assert.equal(subtreeGroups(groups, 'vol:A401/stuff').length, groups.length);
  assert.equal(subtreeGroups(groups, '').length, 0);
});
import { copyMany } from '../server/tier-copy.js';
import { groupActions, subtreeGroups } from '../web/tier-model.js';
import { runCopyGroup, describeGroupResult, runCopySubtree } from '../web/tier-actions.js';

/** 造一个只关心队列与分组的视图，省得每个用例重复写那一大坨 cards。 */
function viewFor(rows, over = {}) {
  return {
    generatedAt: Date.now(),
    missingConfig: false,
    degraded: [],
    bundles: [],
    summary: { files: rows.length },
    queue: rows,
    groups: [],
    cards: {
      stage: { tier: 'hot', disks: [], worstPercent: -1, warnPercent: 90 },
      queue: { total: rows.length, executable: rows.length, groups: 0, overdue: 0, pendingLanded: false },
      online: { total: 0, online: 0 },
      verify: { anomalies: 0 },
      fleet: null,
    },
    alerts: [],
    devices: [],
    files: [],
    fleet: null,
    ...over,
  };
}

function qrow(over = {}) {
  return {
    fileKey: 'vol:A401/stuff/docs/a.txt',
    name: 'a.txt',
    rel: 'docs/a.txt',
    year: '2026',
    bundleId: 'vol:A401/stuff',
    sourceVolumeId: 'A401',
    hash: 'h',
    size: 10,
    to: 'cold',
    diskId: 'vol:4E21-0000',
    executable: true,
    blockers: [],
    sourcePath: 'C:\\src\\stuff\\docs\\a.txt',
    targetLetter: 'J',
    ...over,
  };
}

test('groupActions：同目录同目标合成一组，混目标层拆成两组', () => {
  const groups = groupActions([
    qrow({ rel: 'docs/a.txt', size: 10 }),
    qrow({ rel: 'docs/b.txt', size: 20, fileKey: 'k2' }),
    qrow({ rel: 'docs/c.txt', size: 5, fileKey: 'k3', to: 'hot', diskId: 'vol:A401', targetLetter: 'C' }),
    qrow({ rel: 'top.txt', size: 1, fileKey: 'k4' }),
  ]);
  assert.equal(groups.length, 3, 'docs→cold / docs→hot / 根目录→cold');
  const cold = groups.find((g) => g.dir === 'docs' && g.tier === 'cold');
  assert.equal(cold.fileCount, 2);
  assert.equal(cold.sizeBytes, 30);
  assert.equal(cold.executableCount, 2);
  assert.equal(cold.sourceDir, 'C:\\src\\stuff\\docs', '源目录从 sourcePath 取父级，用于一次放行');
  assert.equal(groups[0].sizeBytes >= groups[1].sizeBytes, true, '按体积降序，先看到大的');
  const root = groups.find((g) => g.dir === '');
  assert.equal(root.path, '（bundle 根目录）');
});

test('groupActions：组内有不可执行项时组仍可执行，并记下不可执行数', () => {
  const groups = groupActions([
    qrow({ rel: 'docs/a.txt' }),
    qrow({ rel: 'docs/b.txt', fileKey: 'k2', executable: false, blockers: ['需要加密：执行器尚未实现 G2 加密'] }),
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].executableCount, 1);
  assert.equal(groups[0].blockedCount, 1);
  assert.equal(groups[0].executable, true, '可执行的部分先走，不整组拒绝');
});

test('groupActions：全组不可执行时组不可执行', () => {
  const groups = groupActions([qrow({ executable: false, blockers: ['目标盘不在本机（离线只排队）'] })]);
  assert.equal(groups[0].executable, false);
});

test('copyMany：一个请求搬一批，逐文件校验，遇错即停并报告停点', async () => {
  const src = await tmpdir('src-many');
  const dst = await tmpdir('dst-many');
  allowDirectory(src);
  await fs.mkdir(path.join(src, 'docs'), { recursive: true });
  await fs.writeFile(path.join(src, 'docs', 'a.txt'), 'aaa');
  await fs.writeFile(path.join(src, 'docs', 'b.txt'), 'bbb');
  const items = [
    { rel: 'docs/a.txt', sourcePath: path.join(src, 'docs', 'a.txt') },
    { rel: 'docs/b.txt', sourcePath: path.join(src, 'docs', 'b.txt') },
    { rel: 'docs/gone.txt', sourcePath: path.join(src, 'docs', 'gone.txt') },
  ];
  const batch = await copyMany({ destRoot: dst, tier: 'cold', year: '2026', bundleId: 'vol:A401/stuff', items });
  assert.equal(batch.ok, false);
  assert.equal(batch.copied, 2);
  assert.equal(batch.failed, 1);
  assert.equal(batch.total, 3);
  assert.equal(batch.stopped.rel, 'docs/gone.txt', '停在第一个失败的文件上');
  assert.match(batch.stopped.reason, /源文件不存在/);
  assert.equal(await fs.readFile(path.join(dst, ...batch.results[0].destRel.split('/')), 'utf8'), 'aaa');

  const again = await copyMany({ destRoot: dst, tier: 'cold', year: '2026', bundleId: 'vol:A401/stuff', items: items.slice(0, 2) });
  assert.equal(again.ok, true);
  assert.equal(again.existed, 2, '重跑幂等');
  assert.equal(again.copied, 0);
});

test('copyMany：空 items 直接拒绝', async () => {
  await assert.rejects(() => copyMany({ destRoot: 'C:\\x', tier: 'a', year: '2026', bundleId: 'b', items: [] }), /items/);
});

test('runCopyGroup：一次放行目录、一次记账 N 条，摘要说清成功几个', async () => {
  const calls = [];
  const fsNode = await import('node:fs/promises');
  const src = await tmpdir('src-group');
  const dst = await tmpdir('dst-group');
  allowDirectory(src);
  await fs.mkdir(path.join(src, 'docs'), { recursive: true });
  await fs.writeFile(path.join(src, 'docs', 'a.txt'), 'aaa');
  await fs.writeFile(path.join(src, 'docs', 'b.txt'), 'bbb');

  const api = async (url, init) => {
    calls.push({ url, body: init?.body ? JSON.parse(init.body) : null });
    if (url === '/api/fs/allow') return { ok: true };
    // 直接走真实服务端逻辑，避免手写假结果掩盖问题
    return copyMany({ ...JSON.parse(init.body), destRoot: dst });
  };
  const rows = [
    qrow({ rel: 'docs/a.txt', sourcePath: path.join(src, 'docs', 'a.txt'), fileKey: 'vol:A401/stuff/docs/a.txt' }),
    qrow({ rel: 'docs/b.txt', sourcePath: path.join(src, 'docs', 'b.txt'), fileKey: 'vol:A401/stuff/docs/b.txt' }),
  ];
  const group = groupActions(rows)[0];
  // 记账用真实的 appendCopyRecords，只把「数据组 fs」换成本地临时目录（浏览器里是 zen-fs）。
  const dataDir = await tmpdir('data-group');
  const fakeConnected = { fp: fs, pathFor: (rel) => path.join(dataDir, rel) };
  const result = await runCopyGroup(group, { api, connected: fakeConnected });
  assert.equal(calls.length, 2, '放行一次 + 批量复制一次');
  assert.deepEqual(calls[0].body.paths, [path.join(src, 'docs')], '放行的是目录，不是逐个文件');
  assert.equal(calls[1].url, '/api/tier/copy-batch');
  assert.equal(calls[1].body.items.length, 2);
  assert.match(result.message, /2\/2 个文件已到位/);
  assert.equal(result.records?.length, 2, '每个文件一条副本记录');
  const recordsOnDisk = [];
  const copiesRoot = path.join(dataDir, 'copies');
  for (const dir of await fs.readdir(copiesRoot)) {
    for (const year of await fs.readdir(path.join(copiesRoot, dir))) {
      for (const file of await fs.readdir(path.join(copiesRoot, dir, year))) {
        if (!file.endsWith('.json')) continue;
        const doc = JSON.parse(await fs.readFile(path.join(copiesRoot, dir, year, file), 'utf8'));
        recordsOnDisk.push(...(doc.records || []));
      }
    }
  }
  assert.equal(recordsOnDisk.length, 2, '一次落盘写两条记录，不是两次落盘');
  assert.equal(recordsOnDisk[0].targetId, 'vol:4E21-0000');
  assert.deepEqual(recordsOnDisk.map((r) => r.fileKey).sort(), [
    'vol:A401/stuff/docs/a.txt',
    'vol:A401/stuff/docs/b.txt',
  ]);
  await fs.rm(dataDir, { recursive: true, force: true });
  await fs.rm(src, { recursive: true, force: true });
  await fs.rm(dst, { recursive: true, force: true });
});

test('runCopyGroup：目标盘不在本机时直接拒绝，不发请求', async () => {
  const group = groupActions([qrow({ targetLetter: '' })])[0];
  assert.equal(group.executable, true);
  await assert.rejects(() => runCopyGroup(group, { api: async () => ({}) }), /目标盘不在本机/);
});

test('describeGroupResult：中途停住时点名哪个文件、为什么', () => {
  const group = { path: 'docs', tier: 'cold', targetLetter: 'J', fileCount: 10 };
  const text = describeGroupResult(group, {
    total: 10, copied: 3, existed: 0, failed: 1,
    stopped: { rel: 'docs/x.txt', sourcePath: 'C:\\src\\docs\\x.txt', action: 'conflict', reason: '目标已存在且内容不同' },
  });
  assert.match(text, /已到位 3\/10/);
  assert.match(text, /x\.txt/);
  assert.match(text, /内容不同/);
});

test('runCopySubtree：父目录没待写文件也能从顶层搬，按组串行、逐组记账', async () => {
  const src = await tmpdir('subtree-src');
  const dst = await tmpdir('subtree-dst');
  const dataDir = await tmpdir('subtree-data');
  await fs.mkdir(path.join(src, 'docs', 'sub'), { recursive: true });
  await fs.writeFile(path.join(src, 'docs', 'a.txt'), 'aaa');
  await fs.writeFile(path.join(src, 'docs', 'sub', 'b.txt'), 'bbb');
  await fs.writeFile(path.join(src, 'docs', 'sub', 'c.txt'), 'ccc');

  const calls = [];
  const api = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url, body });
    // 放行是真的放行（服务端白名单是内存态），否则 copyMany 会拒。
    if (url === '/api/fs/allow') {
      for (const target of body.paths || []) allowDirectory(target);
      return { ok: true };
    }
    return copyMany({ ...body, destRoot: dst });
  };
  const rows = [
    qrow({ rel: 'docs/a.txt', sourcePath: path.join(src, 'docs', 'a.txt'), fileKey: 'vol:A401/stuff/docs/a.txt' }),
    qrow({ rel: 'docs/sub/b.txt', sourcePath: path.join(src, 'docs', 'sub', 'b.txt'), fileKey: 'vol:A401/stuff/docs/sub/b.txt' }),
    qrow({ rel: 'docs/sub/c.txt', sourcePath: path.join(src, 'docs', 'sub', 'c.txt'), fileKey: 'vol:A401/stuff/docs/sub/c.txt' }),
  ];
  const groups = subtreeGroups(groupActions(rows), 'vol:A401/stuff/docs');
  assert.equal(groups.length, 2, '两层目录两组');
  const dataGroup = { fp: fs, pathFor: (rel) => path.join(dataDir, rel) };
  const progress = [];
  const result = await runCopySubtree(groups, {
    api,
    connected: dataGroup,
    onProgress: ({ index, total, group }) => progress.push(`${index + 1}/${total} ${group.dir}`),
  });

  assert.equal(result.ok, true);
  assert.equal(result.doneGroups, 2);
  assert.equal(result.doneFiles, 3);
  assert.deepEqual(progress, ['1/2 docs', '2/2 docs/sub'], '按组顺序走，不是一次性全塞进去');
  // 每组一次放行 + 一次批量复制：4 次请求，组之间不混。
  assert.deepEqual(calls.map((c) => c.url), ['/api/fs/allow', '/api/tier/copy-batch', '/api/fs/allow', '/api/tier/copy-batch']);
  assert.deepEqual(calls[1].body.items.map((item) => item.rel), ['docs/a.txt']);
  assert.deepEqual(calls[3].body.items.map((item) => item.rel), ['docs/sub/b.txt', 'docs/sub/c.txt']);

  // 落点仍是完整层级：子目录的文件落到 …/docs/sub/b.txt，没有被拍平。
  assert.equal(calls[3].body.tier, 'cold');
  const landed = [];
  const walk = async (dir) => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else landed.push(path.relative(dst, full).split(path.sep).join('/'));
    }
  };
  await walk(dst);
  const expect = (rel) => destRelFor({ tier: 'cold', year: '2026', bundleId: 'vol:A401/stuff', rel });
  assert.deepEqual(landed.sort(), [
    expect('docs/a.txt'),
    expect('docs/sub/b.txt'),
    expect('docs/sub/c.txt'),
  ].sort());
  assert.match(landed.find((p) => p.endsWith('docs/sub/b.txt')), /docs\/sub\/b\.txt$/, '子目录层级原样保留');

  for (const dir of [src, dst, dataDir]) await fs.rm(dir, { recursive: true, force: true });
});

test('runCopySubtree：第二组失败就停，并说清停在哪一组；空子树直接拒绝', async () => {
  const src = await tmpdir('subtree-stop-src');
  const dst = await tmpdir('subtree-stop-dst');
  const dataDir = await tmpdir('subtree-stop-data');
  await fs.mkdir(path.join(src, 'docs', 'sub'), { recursive: true });
  await fs.writeFile(path.join(src, 'docs', 'a.txt'), 'aaa');
  // 第二组指向一个不存在的文件：服务端逐文件校验会把它判掉。
  await fs.writeFile(path.join(src, 'docs', 'sub', 'b.txt'), 'bbb');

  const api = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    if (url === '/api/fs/allow') {
      for (const target of body.paths || []) allowDirectory(target);
      return { ok: true };
    }
    return copyMany({ ...body, destRoot: dst });
  };
  const rows = [
    qrow({ rel: 'docs/a.txt', sourcePath: path.join(src, 'docs', 'a.txt'), fileKey: 'vol:A401/stuff/docs/a.txt' }),
    qrow({
      rel: 'docs/sub/gone.txt',
      sourcePath: path.join(src, 'docs', 'sub', 'gone.txt'),
      fileKey: 'vol:A401/stuff/docs/sub/gone.txt',
    }),
  ];
  const groups = subtreeGroups(groupActions(rows), 'vol:A401/stuff/docs');
  const dataGroup = { fp: fs, pathFor: (rel) => path.join(dataDir, rel) };
  const result = await runCopySubtree(groups, { api, connected: dataGroup });

  assert.equal(result.ok, false);
  assert.equal(result.doneGroups, 1, '第一组照常搬完并记账');
  assert.equal(result.stopped.index, 1);
  assert.match(result.message, /停在第 2\/2 组/);
  assert.match(result.message, /前面 1 组已搬完/);

  const empty = await runCopySubtree([], { api });
  assert.equal(empty.ok, false);
  assert.match(empty.message, /没有可执行的组/);

  for (const dir of [src, dst, dataDir]) await fs.rm(dir, { recursive: true, force: true });
});

// 队列行只写文件名，人就只能自己去 UFS / 资源管理器里找回这份文件——
// 尤其那行显示「源卷不在本机」时，找不到东西比判定错更让人没法判断。
// 所以行上给两个只读入口，坐标分别是 bundleId+rel 和源绝对路径。
test('待写动作行：文件名后面有 UFS 与本机两个入口，缺坐标就不画', () => {
  const html = renderTierHtml(viewFor([qrow({})]));
  assert.match(html, /data-action="tier-open-ufs" data-bundle="vol:A401\/stuff" data-rel="docs\/a\.txt"/);
  assert.match(html, /data-action="tier-open-dir" data-path="C:\\src\\stuff\\docs\\a\.txt"/);

  const noSource = renderTierHtml(viewFor([qrow({ sourcePath: '' })]));
  assert.doesNotMatch(noSource, /data-action="tier-open-dir" data-path="C:/, '拼不出源路径就没得开，不画本地入口');
  assert.match(noSource, /data-action="tier-open-ufs"/, 'UFS 入口不依赖源路径');

  const noBundle = renderTierHtml(viewFor([qrow({ bundleId: '' })]));
  assert.doesNotMatch(noBundle, /data-action="tier-open-ufs"/, '没有 bundleId 定位不到，不画 UFS 入口');
  assert.match(noBundle, /data-action="tier-open-dir"/, '本地入口不依赖 bundleId');
});


// 一条真实行（Stage → Archive，目标盘 A47A-8033 没插在本机，源文件其实就在 D:）：
// 页面只说「不可执行」，人就以为「这份文件不在了」。行上必须把两边分开说清。
test('待写动作行：源在本机、目标盘不在本机，两件事各说各的', () => {
  const letters = new Map([['4f7c29f5-10e9-4468-8c8f-352e2a49eb0e', 'D'], ['BEDE-7CA6', 'C']]);
  const spec = { rel: 'apps/x.mib', source: { kind: 'volume', volumeId: '4f7c29f5-10e9-4468-8c8f-352e2a49eb0e', rel: 'apps' } };
  const state = copyActionState({ spec, action: { diskId: 'vol:A47A-8033' }, letterByVolume: letters });
  assert.equal(state.executable, false);
  assert.equal(state.sourceLetter, 'D', '源卷在本机挂成 D:');
  assert.equal(state.sourcePath, 'D:\\apps\\apps\\x.mib');
  assert.match(state.blockers.join('；'), /目标盘不在本机（A47A-8033 现在没连上，离线只排队）/, '拦下的原因要带盘号');

  const html = renderTierHtml(viewFor([qrow({
    sourceVolumeId: '4f7c29f5-10e9-4468-8c8f-352e2a49eb0e',
    from: 'Stage',
    to: 'archive',
    diskId: 'vol:A47A-8033',
    targetLetter: '',
    sourceLetter: 'D',
    sourcePath: 'D:\\apps\\x.mib',
    executable: false,
    blockers: ['目标盘不在本机（A47A-8033 现在没连上，离线只排队）'],
    offlineTarget: true,
    targetOnline: false,
    targetHostname: '',
  })]));
  assert.match(html, /在本机 D:/, '源在本机要正面写出来');
  assert.match(html, /A47A-8033<span class="tier-hint-inline"[^>]*>不在本机/, '目标盘不在本机要写在盘号后面');
  assert.match(html, /class="tier-dir-sub">目标盘不在本机（A47A-8033 现在没连上/, '原因要直接写在行上，不是只在 hover 里');
  assert.doesNotMatch(html, /源卷不在本机/, '源在本机时不许出现源不在本机的说法');

  // 目标盘就在本机，别乱贴「不在本机」。
  const online = renderTierHtml(viewFor([qrow({ diskId: 'vol:4E21-0000', targetLetter: 'J', targetOnline: true })]));
  assert.doesNotMatch(online, /不在本机/);
});

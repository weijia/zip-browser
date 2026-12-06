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
// 动作层单测：用假的 /api 模拟服务端校验规则，盯住「搬到别的盘之后旧盘到底删没删、账有没有标 deleted」。
// 这一层最容易出「前端以为成功、盘上其实两份都在」的静默失败，所以断言必须落到记录和调用参数上。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runMigrateDir, runDropDir, runReconcileDisk, dirInSubtree, pickRetirable } from '../web/tier-actions.js';
import { readCopyRecords } from '../web/copy-store.js';

/** 一个够 appendShard 用的数据组假实现：真写进临时目录，后面能读回来核对。 */
async function tempGroup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipb-actions-'));
  const fp = {
    readdir: (dir) => fs.readdir(dir),
    readFile: (file, enc) => fs.readFile(file, enc),
    writeFile: (file, data) => fs.writeFile(file, data),
    mkdir: (dir, opts) => fs.mkdir(dir, opts),
  };
  return { root, connected: { fp, pathFor: (rel) => path.join(root, rel) } };
}

/**
 * 假 /api：trash 按真实服务端的规矩校验——每个 path 必须是 dir 的直接子项，
 * 否则整批抛错（server/trash-service.js 的 validateTrashTargets）。
 * 这样「把根目录 + 嵌套文件一股脑发过去」的写法会当场露馅。
 */
function fakeApi({ failCopy = false } = {}) {
  const calls = [];
  const api = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ url, body });
    if (url === '/api/fs/allow') return { ok: true };
    if (url === '/api/tier/copy-batch') {
      if (failCopy) return { ok: false, results: body.items.map(() => ({ ok: false, action: 'copy-failed', reason: '磁盘写满' })) };
      return {
        ok: true,
        results: body.items.map((item) => ({ ok: true, action: 'copied', destRel: item.destRel, size: 1024, hash: 'sha256:aa' })),
      };
    }
    if (url === '/api/trash') {
      const dirKey = String(body.dir).replace(/\//g, '\\').toLowerCase();
      for (const target of body.paths) {
        const abs = String(target).replace(/\//g, '\\');
        const parent = abs.slice(0, abs.lastIndexOf('\\')).toLowerCase();
        if (parent !== dirKey) throw new Error(`只能删除当前目录下的直接子项：${abs}`);
      }
      return { ok: true, results: body.paths.map(() => ({ ok: true })) };
    }
    throw new Error(`未知接口 ${url}`);
  };
  return { api, calls };
}

const moveFixture = () => ({
  dirRel: 'Archive/2026/vol_A401-6B8F',
  tier: 'Archive',
  fromDiskId: 'vol:58D0-CCB4',
  fromLetter: 'G',
  toDiskId: 'vol:1EFA-B734',
  toLetter: 'I',
  count: 3,
  totalBytes: 3 * 1024,
  files: [
    { fileKey: 'vol:A401-6B8F/a.doc', remotePath: 'Archive/2026/vol_A401-6B8F/Users/vivia/Documents/WIN系统专用/a.doc', name: 'a.doc', size: 1024, contentHash: 'sha256:aa' },
    { fileKey: 'vol:A401-6B8F/b.mp4', remotePath: 'Archive/2026/vol_A401-6B8F/Users/vivia/Documents/WIN系统专用/2019版本/b.mp4', name: 'b.mp4', size: 1024, contentHash: 'sha256:ab' },
    { fileKey: 'vol:A401-6B8F/c.zip', remotePath: 'Archive/2026/vol_A401-6B8F/Users/vivia/Documents/WIN系统专用/2021版本/c.zip', name: 'c.zip', size: 1024, contentHash: 'sha256:ac' },
  ],
});

test('runMigrateDir：嵌套文件按各自父目录进回收站，旧盘标 deleted（不然盘上两份都在）', async () => {
  const { connected } = await tempGroup();
  const { api, calls } = fakeApi();
  const move = moveFixture();

  const result = await runMigrateDir(move, { api, connected });
  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /已把目录/);

  // 回收站必须按「文件自己的父目录」分组调用，而不是拿 <层>/<年>/<卷> 根目录硬删。
  const trashCalls = calls.filter((call) => call.url === '/api/trash');
  assert.equal(trashCalls.length, 3, `三个文件分属三个目录，应该三次回收站调用，实际 ${trashCalls.length}`);
  for (const call of trashCalls) {
    for (const target of call.body.paths) {
      const parent = target.slice(0, target.lastIndexOf('\\'));
      assert.equal(parent.toLowerCase(), call.body.dir.toLowerCase(), 'dir 必须是这一项的父目录');
    }
  }
  assert.ok(trashCalls.some((call) => call.body.dir.endsWith('WIN系统专用')));
  assert.ok(trashCalls.some((call) => call.body.dir.endsWith('2019版本')));

  // 新盘 3 条 active、旧盘 3 条 deleted；旧盘不能再残留 active。
  const onNew = await readCopyRecords(connected, 'vol:1EFA-B734');
  assert.equal(onNew.length, 3);
  assert.ok(onNew.every((record) => record.status === 'active'));
  const onOld = await readCopyRecords(connected, 'vol:58D0-CCB4');
  assert.equal(onOld.length, 3);
  assert.ok(onOld.every((record) => record.status === 'deleted'), `旧盘应全是 deleted，实际 ${onOld.map((r) => r.status).join(',')}`);
});

test('runMigrateDir：回收站整批拒收时不许假装成功，也不许写 deleted', async () => {
  const { connected } = await tempGroup();
  const { api } = fakeApi();
  // 把 trash 换成永远抛 400，模拟「路径不在允许范围 / 不是直接子项」这类整批拒绝。
  const apiNoTrash = async (url, init = {}) => {
    if (url === '/api/trash') throw new Error('该目录未在当前会话中打开，拒绝删除');
    return api(url, init);
  };
  const result = await runMigrateDir(moveFixture(), { api: apiNoTrash, connected });

  assert.equal(result.ok, false, '旧文件没删掉就不能报成功');
  assert.match(result.message, /旧盘还有 3\/3 份没删掉/);
  const onOld = await readCopyRecords(connected, 'vol:58D0-CCB4');
  assert.equal(onOld.length, 0, '没删掉就不该写 deleted，否则账上凭空少了副本');
  const onNew = await readCopyRecords(connected, 'vol:1EFA-B734');
  assert.equal(onNew.length, 3, '新盘已经落地，这部分账要保留');
});

test('runDropDir：撤一个嵌套目录，也按父目录分组删并标 deleted', async () => {
  const { connected } = await tempGroup();
  const { api, calls } = fakeApi();
  const result = await runDropDir(moveFixture(), { api, connected });

  assert.equal(result.ok, true, result.message);
  const trashCalls = calls.filter((call) => call.url === '/api/trash');
  assert.equal(trashCalls.length, 3);
  const records = await readCopyRecords(connected, 'vol:58D0-CCB4');
  assert.equal(records.length, 3);
  assert.ok(records.every((record) => record.status === 'deleted'));
});

/**
 * 假 /api/list：按目录返回预先摆好的条目，目录不存在就抛（服务端实测是 404）。
 * 键统一小写，因为 Windows 路径不分大小写。
 */
function fakeListApi(tree = {}, { denied = [] } = {}) {
  const calls = [];
  const lower = (value) => String(value).replace(/\//g, '\\').toLowerCase();
  const byDir = new Map(Object.entries(tree).map(([dir, items]) => [lower(dir), items]));
  const deniedDirs = new Set(denied.map(lower));
  const api = async (url, init = {}) => {
    calls.push({ url, body: init.body ? JSON.parse(init.body) : {} });
    if (url === '/api/fs/allow') return { ok: true };
    const match = /^\/api\/list\?path=(.+)$/.exec(url);
    if (!match) throw new Error(`未知接口 ${url}`);
    const abs = lower(decodeURIComponent(match[1]));
    if (deniedDirs.has(abs)) throw new Error('拒绝访问');
    const entries = byDir.get(abs);
    if (!entries) {
      const error = new Error('未找到');
      error.status = 404;
      throw error;
    }
    return { path: abs, items: entries };
  };
  return { api, calls };
}

const reconcileRecord = (name, { size = 1024, dir = 'Archive/2026/vol_A401-6B8F/Users/vivia/Documents/WIN系统专用' } = {}) => ({
  fileKey: `vol:A401-6B8F/Users/vivia/Documents/WIN系统专用/${name}`,
  contentHash: 'sha256:aa',
  size,
  targetId: 'vol:58D0-CCB4',
  targetKind: 'volume',
  remotePath: `${dir}/${name}`,
  status: 'active',
});

test('runReconcileDisk：父目录在、文件确实不在 → 只给这一条写 deleted', async () => {
  const { connected } = await tempGroup();
  const dirAbs = 'g:\\ufs\\Archive\\2026\\vol_A401-6B8F\\Users\\vivia\\Documents\\WIN系统专用';
  // 盘上只剩 a.doc，且大小与账上一致；b.mp4 已经不在了。
  const { api, calls } = fakeListApi({
    'g:\\ufs': [{ name: 'Archive', dir: true }],
    [dirAbs]: [{ name: 'a.doc', dir: false, size: 1024 }],
  });
  const records = [reconcileRecord('a.doc'), reconcileRecord('b.mp4')];

  const result = await runReconcileDisk({ diskId: 'vol:58D0-CCB4', letter: 'G', records }, { api, connected });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.missing, 1);
  assert.match(result.message, /1 条判为盘上已不在/);
  assert.match(result.message, /1 条仍在盘上/);

  const written = await readCopyRecords(connected, 'vol:58D0-CCB4');
  assert.equal(written.length, 1, '只有确实不在的那一条记账');
  assert.equal(written[0].status, 'deleted');
  assert.equal(written[0].remotePath, records[1].remotePath);

  // 一个目录只 list 一次，不是逐文件 stat。
  const listCalls = calls.filter((call) => call.url.startsWith('/api/list'));
  assert.equal(listCalls.length, 2, `根 + 一个父目录，实际 ${listCalls.length}`);
});

test('runReconcileDisk：整个父目录被删掉，从根逐级证出「路径不存在」→ 照样标 deleted', async () => {
  const { connected } = await tempGroup();
  // 真实场景：用户在资源管理器里把 …\Documents\WIN系统专用 整个删掉。
  // 目录列不出来，但 G:\ufs → Archive → 2026 → vol_A401-6B8F → Users → vivia → Documents
  // 一路都在，Documents 里已经没有 WIN系统专用 这个名字 → 路径确实不存在。
  const { api } = fakeListApi({
    'g:\\ufs': [{ name: 'Archive', dir: true }],
    'g:\\ufs\\Archive': [{ name: '2026', dir: true }],
    'g:\\ufs\\Archive\\2026': [{ name: 'vol_A401-6B8F', dir: true }],
    'g:\\ufs\\Archive\\2026\\vol_A401-6B8F': [{ name: 'Users', dir: true }],
    'g:\\ufs\\Archive\\2026\\vol_A401-6B8F\\Users': [{ name: 'vivia', dir: true }],
    'g:\\ufs\\Archive\\2026\\vol_A401-6B8F\\Users\\vivia': [{ name: 'Documents', dir: true }],
    'g:\\ufs\\Archive\\2026\\vol_A401-6B8F\\Users\\vivia\\Documents': [{ name: 'Desktop', dir: true }],
  });
  const result = await runReconcileDisk({
    diskId: 'vol:58D0-CCB4',
    letter: 'G',
    records: [reconcileRecord('a.doc'), reconcileRecord('b.mp4')],
  }, { api, connected });

  assert.equal(result.ok, true, result.message);
  assert.equal(result.missing, 2);
  assert.match(result.missingItems[0].reason, /路径不存在：.*Documents 里没有 WIN系统专用/);
  const written = await readCopyRecords(connected, 'vol:58D0-CCB4');
  assert.equal(written.length, 2);
  assert.ok(written.every((record) => record.status === 'deleted'));
});

test('runReconcileDisk：目录还在但读不到（权限）→ 一条都不动', async () => {
  const { connected } = await tempGroup();
  const dirAbs = 'g:\\ufs\\Archive\\2026\\vol_A401-6B8F\\Users\\vivia\\Documents\\WIN系统专用';
  const { api } = fakeListApi({
    'g:\\ufs': [{ name: 'Archive', dir: true }],
    'g:\\ufs\\Archive': [{ name: '2026', dir: true }],
    'g:\\ufs\\Archive\\2026': [{ name: 'vol_A401-6B8F', dir: true }],
    'g:\\ufs\\Archive\\2026\\vol_A401-6B8F': [{ name: 'Users', dir: true }],
    'g:\\ufs\\Archive\\2026\\vol_A401-6B8F\\Users': [{ name: 'vivia', dir: true }],
    'g:\\ufs\\Archive\\2026\\vol_A401-6B8F\\Users\\vivia': [{ name: 'Documents', dir: true }],
    'g:\\ufs\\Archive\\2026\\vol_A401-6B8F\\Users\\vivia\\Documents': [{ name: 'WIN系统专用', dir: true }],
    [dirAbs]: [],
  }, { denied: [dirAbs] });
  const result = await runReconcileDisk({
    diskId: 'vol:58D0-CCB4',
    letter: 'G',
    records: [reconcileRecord('a.doc'), reconcileRecord('b.mp4')],
  }, { api, connected });

  assert.equal(result.ok, false, '读不到就不能报「全部核对完」');
  assert.equal(result.missing, 0);
  assert.match(result.message, /2 条目录读不到/);
  const written = await readCopyRecords(connected, 'vol:58D0-CCB4');
  assert.equal(written.length, 0, '权限不明时一条 deleted 都不能写');
});

test('runReconcileDisk：盘没挂载、或 <盘符>:\\ufs 读不到，整盘跳过', async () => {
  const { connected } = await tempGroup();
  const records = [reconcileRecord('a.doc')];

  const noLetter = await runReconcileDisk({ diskId: 'vol:58D0-CCB4', letter: '', records }, {
    api: fakeListApi({}).api,
    connected,
  });
  assert.equal(noLetter.ok, false);
  assert.match(noLetter.message, /没有盘符/);

  // 盘符还在，但卷已经换成另一块（\ufs 根不存在）：也不能把文件判成没了。
  const wrongVolume = await runReconcileDisk({ diskId: 'vol:58D0-CCB4', letter: 'G', records }, {
    api: fakeListApi({}).api,
    connected,
  });
  assert.equal(wrongVolume.ok, false);
  assert.match(wrongVolume.message, /读不到 G:\\ufs/);
  const written = await readCopyRecords(connected, 'vol:58D0-CCB4');
  assert.equal(written.length, 0);
});

test('runReconcileDisk：同名文件大小变了不标 deleted（内容已经换人了）', async () => {
  const { connected } = await tempGroup();
  const dirAbs = 'g:\\ufs\\Archive\\2026\\vol_A401-6B8F\\Users\\vivia\\Documents\\WIN系统专用';
  const { api } = fakeListApi({
    'g:\\ufs': [{ name: 'Archive', dir: true }],
    [dirAbs]: [{ name: 'a.doc', dir: false, size: 2048 }],
  });
  const result = await runReconcileDisk({
    diskId: 'vol:58D0-CCB4',
    letter: 'G',
    records: [reconcileRecord('a.doc', { size: 1024 })],
  }, { api, connected });

  assert.equal(result.missing, 0);
  assert.match(result.message, /1 条同名但大小不符/);
  const written = await readCopyRecords(connected, 'vol:58D0-CCB4');
  assert.equal(written.length, 0);
});
test('子树判定按目录边界走：C:\apps 不吃 C:\apps2，大小写与尾斜杠都不敏感', () => {
  assert.equal(dirInSubtree('C:\\apps', 'C:\\apps'), true, '自己这一层算在内');
  assert.equal(dirInSubtree('C:\\apps\\微信', 'C:\\Apps'), true, '大小写不敏感');
  assert.equal(dirInSubtree('C:\\apps\\', 'C:\\apps'), true, '尾部反斜杠不该影响');
  assert.equal(dirInSubtree('C:\\apps2', 'C:\\apps'), false, '前缀相同但不是子目录，不能算');
  assert.equal(dirInSubtree('D:\\apps', 'C:\\apps'), false, '换盘不算');
  assert.equal(dirInSubtree('C:\\', 'C:\\apps'), false);
  assert.equal(dirInSubtree('C:\\apps', ''), false, '没给范围就是不放行，别默默退全部');
});

test('pickRetirable：只挑能退的，给了范围就只挑这棵子树；缺 absDir 时从 path 兜底', () => {
  const rows = [
    { path: 'C:\\apps\\a.apk', letter: 'C', absDir: 'C:\\apps', retirable: true, size: 10 },
    { path: 'C:\\apps\\sub\\b.apk', letter: 'C', retirable: true, size: 20 }, // 没 absDir，从 path 推
    { path: 'C:\\apps\\c.apk', letter: 'C', absDir: 'C:\\apps', hashOk: false, retirable: false, size: 30 },
    { path: 'C:\\apps2\\d.apk', letter: 'C', absDir: 'C:\\apps2', retirable: true, size: 40 },
    { path: '', letter: 'C', absDir: 'C:\\apps', retirable: true, size: 50 },
    { path: 'C:\\apps\\e.apk', absDir: 'C:\\apps', retirable: true }, // 没盘符，不能退
  ];
  const global = pickRetirable(rows);
  assert.deepEqual(global.map((row) => row.size), [10, 20, 40], '全局：能退的三条，缺路径/缺盘符/灰行都不算');

  const scoped = pickRetirable(rows, 'C:\\apps');
  assert.deepEqual(scoped.map((row) => row.size), [10, 20], '限定 C:\apps：C:\apps2 那份不许被带进来');

  assert.deepEqual(pickRetirable(rows, 'C:\\nowhere'), [], '范围里没有就返回空，由调用方提示');
  assert.deepEqual(pickRetirable(null), [], '不是数组也不能炸');
});


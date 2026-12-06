// 动作层单测：用假的 /api 模拟服务端校验规则，盯住「搬到别的盘之后旧盘到底删没删、账有没有标 deleted」。
// 这一层最容易出「前端以为成功、盘上其实两份都在」的静默失败，所以断言必须落到记录和调用参数上。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runMigrateDir, runDropDir } from '../web/tier-actions.js';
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
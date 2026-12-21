import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readSnapshot, snapshotPath, writeSnapshot, SNAPSHOT_MAX_BYTES } from '../server/shard-snapshot-store.js';
import { readJson } from '../server/util.js';

async function tmpRoot() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'zb-snap-'));
}

/** 造一段请求体流：`readJson` 只关心它是异步可迭代的。 */
function bodyStream(text) {
  return (async function* () {
    const buf = Buffer.from(text, 'utf8');
    for (let i = 0; i < buf.length; i += 64 * 1024) yield buf.subarray(i, i + 64 * 1024);
  })();
}

/** 一条贴近真实形状的副本记录，用来估快照体积。 */
function copyRecord(i) {
  return {
    v: 1,
    kind: 'copy',
    id: `cp_${i.toString(16).padStart(20, '0')}`,
    fileKey: `vol:A401-6B8F/Users/vivia/Doubao/chats/2026-12-14/new-chat/手机备份/SD卡/根目录录音/${i}.wav`,
    contentHash: 'a'.repeat(64),
    size: 217134124,
    targetId: 'vol:2a4928b2-6575-497d-bc30-60d57efb29f5',
    targetKind: 'volume',
    remoteDir: 'Archive/2026/vol_A401-6B8F/Users/vivia/Doubao/chats/2026-12-14/new-chat/手机备份/SD卡/根目录录音',
    remoteName: `${i}.wav`,
    remotePath: `Archive/2026/vol_A401-6B8F/Users/vivia/Doubao/chats/2026-12-14/new-chat/手机备份/SD卡/根目录录音/${i}.wav`,
    runId: '',
    publishedAt: 1797257008553 + i,
    status: 'active',
    verifiedAt: 0,
  };
}

test('写进去读得回来', async () => {
  const root = await tmpRoot();
  const value = { v: 1, names: ['a.json'], records: [{ id: 'cp_1' }] };
  await writeSnapshot(root, 'copies/WebDav-1', value);
  assert.deepEqual(await readSnapshot(root, 'copies/WebDav-1'), value);
});

test('没有快照返回 null，不抛错', async () => {
  const root = await tmpRoot();
  assert.equal(await readSnapshot(root, 'nope'), null);
});

test('坏 JSON 与版本不符都当没有快照', async () => {
  const root = await tmpRoot();
  const file = snapshotPath(root, 'x');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '{oops');
  assert.equal(await readSnapshot(root, 'x'), null);
  await fs.writeFile(file, JSON.stringify({ v: 2, names: [] }));
  assert.equal(await readSnapshot(root, 'x'), null);
});

test('key 里的路径穿越被规整，落点仍在 root 下', async () => {
  const root = await tmpRoot();
  const file = snapshotPath(root, '../../etc/passwd');
  assert.ok(file.startsWith(`${root}${path.sep}`), `落点越界：${file}`);
  assert.equal(file.includes('..'), false);
});

test('写完不留临时文件', async () => {
  const root = await tmpRoot();
  await writeSnapshot(root, 'k', { v: 1 });
  const entries = await fs.readdir(root);
  assert.deepEqual(entries.filter((name) => name.includes('.tmp')), []);
});

test('快照体积远超默认请求体上限——这是它必须显式抬限的原因', async () => {
  const root = await tmpRoot();
  const records = Array.from({ length: 8301 }, (_, i) => copyRecord(i));
  const { size } = await writeSnapshot(root, 'copies-vol_A47A-8033', { v: 1, names: ['a.json'], records });
  assert.ok(size > 64 * 1024, `真实量级的快照应超过默认 64 KiB，实际 ${size}`);
  assert.ok(size < SNAPSHOT_MAX_BYTES, `快照 ${size} 应落在 ${SNAPSHOT_MAX_BYTES} 之内`);
  const back = await readSnapshot(root, 'copies-vol_A47A-8033');
  assert.equal(back.records.length, 8301);
});

test('readJson 默认 64 KiB 会拒收快照，显式抬限才收', async () => {
  const body = JSON.stringify({ key: 'copies-vol_A47A-8033', value: { v: 1, records: Array.from({ length: 8301 }, (_, i) => copyRecord(i)) } });
  await assert.rejects(readJson(bodyStream(body)), (error) => error.status === 413);
  const parsed = await readJson(bodyStream(body), SNAPSHOT_MAX_BYTES);
  assert.equal(parsed.key, 'copies-vol_A47A-8033');
  assert.equal(parsed.value.records.length, 8301);
});

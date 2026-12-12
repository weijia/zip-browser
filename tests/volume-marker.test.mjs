import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const marker = await import('../server/volume-marker.js');
const api = await import('../server/volume-marker-api.js');

/** 每例一个临时"卷根"，用完删掉；不碰真实盘。 */
function tempVolume(seed = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zb-marker-'));
  for (const [rel, content] of Object.entries(seed)) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return root;
}

function cleanup(root) {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 忽略 */ }
}

const UUID_A = '04978ade-ee2b-48bf-8404-84e290139858';
const UUID_B = '8f2c1b30-1234-4a5b-8c6d-7e8f90a1b2c3';

test('readMarker：盘根优先，读到的内容带首尾空白也能认', () => {
  const root = tempVolume({ '.dir-struct-id': `  ${UUID_A}\n` });
  try {
    const got = marker.readMarker(root);
    assert.equal(got.id, UUID_A);
    assert.equal(got.via, 'marker:root');
    assert.equal(got.path, path.join(root, '.dir-struct-id'));
  } finally { cleanup(root); }
});

test('readMarker：盘根没有、codes 有则用 codes；archive 同理', () => {
  const root = tempVolume({ 'codes/.dir-struct-id': UUID_A });
  try {
    const got = marker.readMarker(root);
    assert.equal(got.id, UUID_A);
    assert.equal(got.via, 'marker:codes');
  } finally { cleanup(root); }
});

test('readMarker：盘根与 codes 同时存在时取盘根（顺序靠前优先）', () => {
  const root = tempVolume({ '.dir-struct-id': UUID_A, 'codes/.dir-struct-id': UUID_B });
  try {
    assert.equal(marker.readMarker(root).id, UUID_A);
  } finally { cleanup(root); }
});

test('readMarker：codes 目录不存在就不查它（不代建目录）', () => {
  const root = tempVolume({});
  try {
    const got = marker.readMarker(root);
    assert.equal(got.id, null);
    assert.deepEqual(got.tried, [path.join(root, '.dir-struct-id')]);
    assert.equal(fs.existsSync(path.join(root, 'codes')), false);
  } finally { cleanup(root); }
});

test('readMarker：内容不是 uuid 形状时当作没有', () => {
  const root = tempVolume({ '.dir-struct-id': 'not-a-uuid' });
  try {
    assert.equal(marker.readMarker(root).id, null);
  } finally { cleanup(root); }
});

test('writeMarker：盘根可写就写盘根，写入后带换行', () => {
  const root = tempVolume({ 'codes/.keep': '' });
  try {
    const got = marker.writeMarker(root, UUID_A);
    assert.equal(got.ok, true);
    assert.equal(got.via, 'marker:root');
    assert.equal(fs.readFileSync(path.join(root, '.dir-struct-id'), 'utf8').trim(), UUID_A);
  } finally { cleanup(root); }
});

test('writeMarker：盘根写不进就降级 codes，并留下 attempts 说明', () => {
  const root = tempVolume({ 'codes/.keep': '' });
  try {
    // 让盘根这个"文件路径"变成一个目录：写必然失败，模拟根不可写（EPERM/EISDIR）。
    fs.mkdirSync(path.join(root, '.dir-struct-id'));
    const got = marker.writeMarker(root, UUID_A);
    assert.equal(got.ok, true);
    assert.equal(got.via, 'marker:codes');
    assert.equal(got.attempts.length, 1);
    assert.match(got.attempts[0].error, /EISDIR|EPERM|EACCES/);
    assert.equal(fs.readFileSync(path.join(root, 'codes', '.dir-struct-id'), 'utf8').trim(), UUID_A);
  } finally { cleanup(root); }
});

test('writeMarker：写成功但读回不到（网络盘静默失败）要判失败，而不是报成功', () => {
  const root = tempVolume({ 'archive/.keep': '' });
  try {
    // rclone / FUSE 盘：write 走本地缓存直接返回成功，文件其实没落盘。
    // 这里用一个吞掉写入的 io 复现：真实 fs 只做读。
    const silent = {
      readFileSync: fs.readFileSync.bind(fs),
      // 盘根 / codes 的写入被吞掉，只有 archive 真落盘：模拟「根只读、子目录可写」的网络盘。
      writeFileSync: (file, ...rest) => (String(file).includes(`${path.sep}archive${path.sep}`) ? fs.writeFileSync(file, ...rest) : undefined),
    };
    const got = marker.writeMarker(root, UUID_A, { io: silent });
    assert.equal(got.ok, true, '盘根静默失败后应降级到 archive 真正写入');
    assert.equal(got.via, 'marker:archive');
    assert.equal(got.attempts.length, 1);
    assert.match(got.attempts[0].error, /ESILENT/);
    assert.equal(fs.readFileSync(path.join(root, 'archive', '.dir-struct-id'), 'utf8').trim(), UUID_A);
  } finally { cleanup(root); }
});

test('writeMarker：所有位置都静默失败时 ok:false，原因写明读回不一致', () => {
  const root = tempVolume({});
  try {
    const silent = { readFileSync: fs.readFileSync.bind(fs), writeFileSync: () => {} };
    const got = marker.writeMarker(root, UUID_A, { io: silent });
    assert.equal(got.ok, false);
    assert.match(got.attempts[0].error, /ESILENT/);
    assert.equal(fs.existsSync(path.join(root, '.dir-struct-id')), false);
  } finally { cleanup(root); }
});

test('removeMarker：删除返回成功但文件还在，要记成失败而不是已删除', () => {
  const root = tempVolume({ '.dir-struct-id': UUID_A });
  try {
    const io = { readFileSync: fs.readFileSync.bind(fs), unlinkSync: () => {} };
    const got = marker.removeMarker(root, { io });
    assert.equal(got.removed.length, 0);
    assert.match(got.attempts[0].error, /ESILENT/);
    assert.equal(fs.existsSync(path.join(root, '.dir-struct-id')), true);
  } finally { cleanup(root); }
});

test('writeMarker：三个位置都写不进时返回 ok:false，不编值', () => {
  const root = tempVolume({});
  try {
    fs.mkdirSync(path.join(root, '.dir-struct-id'));
    const got = marker.writeMarker(root, UUID_A);
    assert.equal(got.ok, false);
    assert.equal(got.error, '所有候选位置都写不进（盘根只读且无可写的子目录）');
    assert.equal(got.attempts.length, 1);
  } finally { cleanup(root); }
});

test('writeMarker：overwrite:false 时不覆盖已有标记', () => {
  const root = tempVolume({ '.dir-struct-id': UUID_A });
  try {
    const got = marker.writeMarker(root, UUID_B, { overwrite: false });
    assert.equal(got.ok, false);
    assert.equal(fs.readFileSync(path.join(root, '.dir-struct-id'), 'utf8').trim(), UUID_A);
  } finally { cleanup(root); }
});

test('scanMarkers：找出深层标记，超过深度不进去', () => {
  const root = tempVolume({
    'backup/D-drive/.dir-struct-id': UUID_A,
    'a/b/c/d/.dir-struct-id': UUID_B,
  });
  try {
    const shallow = marker.scanMarkers(root, { maxDepth: 2 });
    assert.deepEqual(shallow.found.map((item) => item.id), [UUID_A]);
    assert.equal(shallow.found[0].where, 'nested');
    assert.equal(shallow.found[0].depth, 2);

    const deep = marker.scanMarkers(root, { maxDepth: 4 });
    assert.equal(deep.found.length, 2);
  } finally { cleanup(root); }
});

test('scanMarkers：标准位置标记 where 记成 root / codes', () => {
  const root = tempVolume({ '.dir-struct-id': UUID_A, 'codes/.dir-struct-id': UUID_B });
  try {
    const found = marker.scanMarkers(root, { maxDepth: 1 }).found;
    const byWhere = Object.fromEntries(found.map((item) => [item.where, item.id]));
    assert.equal(byWhere.root, UUID_A);
    assert.equal(byWhere.codes, UUID_B);
  } finally { cleanup(root); }
});

test('removeMarker：删掉所有候选位置的标记，返回删了哪些', () => {
  const root = tempVolume({ '.dir-struct-id': UUID_A, 'codes/.dir-struct-id': UUID_B });
  try {
    const got = marker.removeMarker(root);
    assert.equal(got.removed.length, 2);
    assert.equal(fs.existsSync(path.join(root, '.dir-struct-id')), false);
    assert.equal(fs.existsSync(path.join(root, 'codes', '.dir-struct-id')), false);
  } finally { cleanup(root); }
});

test('appendMarkerLog：追加 JSONL，可用 ZIPB_VOLUME_MARKER_LOG 指定文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zb-marker-log-'));
  const file = path.join(dir, 'nested', 'log.jsonl');
  try {
    const first = marker.appendMarkerLog({ action: 'create', value: UUID_A }, { file });
    assert.equal(first.ok, true);
    marker.appendMarkerLog({ action: 'delete', value: UUID_A }, { file });
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]).action, 'create');
  } finally { cleanup(dir); }
});

test('preflight：给出当前位置、候选与"只有盘根可选"的原因', async () => {
  const root = tempVolume({ '.dir-struct-id': UUID_A, 'backup/x/.dir-struct-id': UUID_B });
  try {
    const got = await api.markerPreflight({ root, letter: 'T' });
    assert.equal(got.current.id, UUID_A);
    assert.equal(got.current.via, 'marker:root');
    assert.deepEqual(got.positions.map((pos) => pos.where), ['root']);
    assert.ok(got.blockers.some((item) => item.includes('codes')));
    assert.deepEqual(got.candidates.map((item) => item.id).sort(), [UUID_A, UUID_B].sort());
  } finally { cleanup(root); }
});

test('apply：未带 confirm 一律拒绝，不能靠一次请求写完', async () => {
  const root = tempVolume({});
  try {
    await assert.rejects(
      () => api.applyMarkerChange({ root, letter: 'T', action: 'create', checkConflict: false }),
      (err) => err.code === 'confirm-required',
    );
    assert.equal(fs.existsSync(path.join(root, '.dir-struct-id')), false);
  } finally { cleanup(root); }
});

test('apply：restore 按原值回写，写的是给了的值而不是新生成的', async () => {
  const root = tempVolume({});
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zb-marker-api-'));
  const prev = process.env.ZIPB_VOLUME_MARKER_LOG;
  process.env.ZIPB_VOLUME_MARKER_LOG = path.join(logDir, 'log.jsonl');
  try {
    const got = await api.applyMarkerChange({
      root, letter: 'T', action: 'restore', value: UUID_A, confirm: true, checkConflict: false,
    });
    assert.equal(got.ok, true);
    assert.equal(got.value, UUID_A);
    assert.equal(fs.readFileSync(path.join(root, '.dir-struct-id'), 'utf8').trim(), UUID_A);
    assert.equal(fs.existsSync(process.env.ZIPB_VOLUME_MARKER_LOG), true);
  } finally {
    if (prev === undefined) delete process.env.ZIPB_VOLUME_MARKER_LOG;
    else process.env.ZIPB_VOLUME_MARKER_LOG = prev;
    cleanup(root); cleanup(logDir);
  }
});

test('apply：create 生成 uuid v4 并写入，before 记下原值', async () => {
  const root = tempVolume({ '.dir-struct-id': UUID_A });
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zb-marker-api-'));
  const prev = process.env.ZIPB_VOLUME_MARKER_LOG;
  process.env.ZIPB_VOLUME_MARKER_LOG = path.join(logDir, 'log.jsonl');
  try {
    const got = await api.applyMarkerChange({ root, letter: 'T', action: 'create', confirm: true, checkConflict: false });
    assert.equal(got.ok, true);
    assert.equal(got.before, UUID_A);
    assert.match(got.value, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.notEqual(got.value, UUID_A);
  } finally {
    if (prev === undefined) delete process.env.ZIPB_VOLUME_MARKER_LOG;
    else process.env.ZIPB_VOLUME_MARKER_LOG = prev;
    cleanup(root); cleanup(logDir);
  }
});

test('apply：delete 撤掉标记', async () => {
  const root = tempVolume({ '.dir-struct-id': UUID_A });
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zb-marker-api-'));
  const prev = process.env.ZIPB_VOLUME_MARKER_LOG;
  process.env.ZIPB_VOLUME_MARKER_LOG = path.join(logDir, 'log.jsonl');
  try {
    const got = await api.applyMarkerChange({ root, letter: 'T', action: 'delete', confirm: true, checkConflict: false });
    assert.equal(got.ok, true);
    assert.equal(got.removed.length, 1);
    assert.equal(fs.existsSync(path.join(root, '.dir-struct-id')), false);
  } finally {
    if (prev === undefined) delete process.env.ZIPB_VOLUME_MARKER_LOG;
    else process.env.ZIPB_VOLUME_MARKER_LOG = prev;
    cleanup(root); cleanup(logDir);
  }
});

test('rootOfLetter：非法盘符直接 400，不接受任意路径', () => {
  assert.throws(() => api.rootOfLetter('C:\\Windows'), (err) => err.status === 400);
  assert.throws(() => api.rootOfLetter(''), (err) => err.status === 400);
  assert.deepEqual(api.rootOfLetter('e:'), { letter: 'E', root: 'E:\\' });
});
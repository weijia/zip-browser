// 磁盘元数据缓存：WMI 只负责卷标 / DriveType / 总容量兜底，三样都长 TTL；
// 剩余空间与盘符增删每次实时。口径见 docs/data-model-v2.md §7.2。
import test from 'node:test';
import assert from 'node:assert/strict';

const mod = await import('../server/fs-service.js');
const {
  applyDriveMeta, refreshDriveMeta, driveMetaFresh,
  DRIVE_META_TTL_MS, DRIVE_META_RETRY_MS,
} = mod;
const internals = mod.__driveMetaInternals;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function localDrive(letter, extra = {}) {
  return {
    letter, path: `${letter}:\\`, label: '', total: 500e9, free: 100e9, type: 3, kind: '本地磁盘', ...extra,
  };
}

function settle() {
  return new Promise((resolve) => { setImmediate(resolve); });
}

test('applyDriveMeta：卷标与类型取自缓存，剩余空间保持 statfs 实时值', () => {
  const found = [localDrive('C'), localDrive('U')];
  applyDriveMeta(found, new Map([
    ['C', { label: '系统', type: 3, size: 1, free: 1 }],
    ['U', { label: 'U盘', type: 2, size: 1, free: 1 }],
  ]));
  assert.equal(found[0].label, '系统');
  assert.equal(found[1].label, 'U盘');
  assert.equal(found[1].kind, '可移动', 'DriveType=2 映射为可移动');
  assert.equal(found[0].free, 100e9, 'free 绝不被缓存值覆盖');
  assert.equal(found[0].total, 500e9, 'statfs 的 total 优先，缓存 size 不覆盖');
});

test('applyDriveMeta：statfs 失败才用缓存兜底，且 total/free 成对同源', () => {
  const found = [localDrive('C', { total: 0, free: 0 })];
  applyDriveMeta(found, new Map([['C', { label: '系统', type: 3, size: 512e9, free: 200e9 }]]));
  assert.equal(found[0].total, 512e9);
  assert.equal(found[0].free, 200e9, 'free 与 total 同源，不会出现「512G / 可用 0B / 100%」');
});

test('applyDriveMeta：缓存里没有的盘符保持枚举默认值', () => {
  const found = [localDrive('Z')];
  applyDriveMeta(found, new Map([['C', { label: '系统', type: 3, size: 1 }]]));
  assert.equal(found[0].label, '');
  assert.equal(found[0].kind, '本地磁盘');
  assert.equal(found[0].total, 500e9);
});

test('applyDriveMeta：容量越界或小于剩余时按未知处理，不给误导性百分比', () => {
  const found = [
    localDrive('A', { total: 0, free: 12e9 }),
    localDrive('B', { total: 128 * 1024 ** 4, free: 1e9 }),
    localDrive('C', { total: 10e9, free: 20e9 }),
  ];
  applyDriveMeta(found, new Map());
  assert.deepEqual(found.map((d) => [d.total, d.free]), [[0, 0], [0, 0], [0, 0]]);
});

test('driveMetaFresh：从未查询过为 false，TTL 内为 true，过期后为 false', () => {
  internals.reset();
  assert.equal(driveMetaFresh(), false);
  internals.backdate(DRIVE_META_TTL_MS - 1000);
  assert.equal(driveMetaFresh(), true);
  internals.backdate(DRIVE_META_TTL_MS + 1);
  assert.equal(driveMetaFresh(), false);
  internals.reset();
});

test('refreshDriveMeta：TTL 内不重复查 WMI', async () => {
  internals.reset();
  let calls = 0;
  internals.setQuery(async () => {
    calls += 1;
    return new Map([['C', { label: '系统', type: 3, size: 1 }]]);
  });
  assert.equal(await refreshDriveMeta({ wait: true }), true);
  assert.equal(calls, 1);
  assert.equal(await refreshDriveMeta({ wait: true }), false, '命中缓存时不发起查询');
  assert.equal(calls, 1);
  assert.equal(internals.snapshot().byLetter.get('C').label, '系统');
  internals.reset();
});

test('refreshDriveMeta：过期刷新只发起不等待，本次仍读到旧值', async () => {
  internals.reset();
  let release;
  internals.setQuery(async () => {
    return new Promise((resolve) => {
      release = () => resolve(new Map([['C', { label: '新名', type: 3, size: 1 }]]));
    });
  });
  // 先建立一份旧缓存
  const first = refreshDriveMeta({ force: true, wait: true });
  await settle();
  release();
  await first;
  assert.equal(internals.snapshot().byLetter.get('C').label, '新名');

  internals.backdate(DRIVE_META_TTL_MS + 1000);
  const started = Date.now();
  await refreshDriveMeta();            // wait 默认 false
  assert.ok(Date.now() - started < 50, `过期刷新不应阻塞请求，实际 ${Date.now() - started}ms`);
  assert.equal(internals.snapshot().byLetter.get('C').label, '新名', '查询未完成前沿用旧值');
  release();
  await refreshDriveMeta({ wait: true });  // 等这轮 inflight 落地
  internals.reset();
});

test('refreshDriveMeta：并发请求共用一次 WMI 查询', async () => {
  internals.reset();
  let calls = 0;
  internals.setQuery(async () => {
    calls += 1;
    await sleep(20);
    return new Map([['C', { label: '系统', type: 3, size: 1 }]]);
  });
  await Promise.all([
    refreshDriveMeta({ force: true, wait: true }),
    refreshDriveMeta({ force: true, wait: true }),
    refreshDriveMeta({ force: true, wait: true }),
  ]);
  assert.equal(calls, 1, 'single-flight：并发只跑一次 PowerShell');
  internals.reset();
});

test('refreshDriveMeta：查询失败不抛错、沿用旧值，并退避 DRIVE_META_RETRY_MS', async () => {
  internals.reset();
  internals.setQuery(async () => new Map([['C', { label: '系统', type: 3, size: 1 }]]));
  await refreshDriveMeta({ wait: true });
  const before = internals.snapshot().byLetter.get('C').label;

  let calls = 0;
  internals.setQuery(async () => { calls += 1; throw new Error('wmi down'); });
  await refreshDriveMeta({ force: true, wait: true });   // 不 reject
  assert.equal(calls, 1);
  assert.equal(internals.snapshot().byLetter.get('C').label, before, '失败时旧值保留');
  assert.equal(driveMetaFresh(), true, '失败不改成功时间戳，TTL 仍按上次成功算');
  assert.equal(await refreshDriveMeta({ wait: true }), false);
  assert.equal(calls, 1, `退避 ${DRIVE_META_RETRY_MS}ms 内不重试`);

  // TTL 与退避都过期后才允许重试
  internals.backdate(DRIVE_META_TTL_MS + 1);
  internals.backdateFailure(DRIVE_META_RETRY_MS + 1);
  await refreshDriveMeta({ wait: true });
  assert.equal(calls, 2, 'TTL 与退避都过期后允许重试');
  internals.reset();
});

test('缓存只在进程内存：不写盘、不影响其它导出', () => {
  internals.reset();
  const snap = internals.snapshot();
  assert.equal(snap.at, 0);
  assert.equal(snap.byLetter.size, 0);
  assert.equal(typeof mod.listDrives, 'function');
});

// 中文卷标（`资料`）走重定向 stdout 时默认按 OEM 代码页（cp936）输出，
// Node 按 utf8 解码会变成 `????`/`����`，所以命令里必须先钉 UTF-8。
test('WMI 查询命令先钉 UTF-8，中文卷标才不会解成乱码', () => {
  const cmd = internals.psCommand();
  assert.match(cmd, /\[Console\]::OutputEncoding\s*=\s*\[System\.Text\.Encoding\]::UTF8/);
  assert.match(cmd, /\$OutputEncoding\s*=\s*\[System\.Text\.Encoding\]::UTF8/);
  assert.ok(cmd.indexOf('OutputEncoding') < cmd.indexOf('Get-CimInstance'), '编码设置在查询之前');
});

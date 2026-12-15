// 盘表读取的缓存/刷新语义（2026-12-15 首屏优化）。
//
// 背景：/api/hostinfo 原先用 execFileSync 起 powershell 查盘表，冷查询 2.6 秒，
// 这 2.6 秒里整个 Node 事件循环被占住，/api/drives、version.json 这些无关请求一起排队 3 秒多。
// 现在改成异步 + 并发去重 + stale-while-revalidate。这里锁住「返回值」与「是否刷新」的决策规则，
// 不依赖真的起 PowerShell（测试机上也不该起）。
import test from 'node:test';
import assert from 'node:assert/strict';

const { planDiskRead, listDiskSerials, listVolumeUsage, listPhysicalDisks } = await import('../server/hostinfo.js');

const TTL = 30000;
const table = { disks: [], diskParts: [], partLogicals: [], logicals: [], override: {} };

test('planDiskRead：缓存为空时必须真等一次（refresh=true, value=null）', () => {
  const plan = planDiskRead({ cache: { at: 0, value: null }, now: 1000, ttlMs: TTL });
  assert.equal(plan.value, null);
  assert.equal(plan.refresh, true);
});

test('planDiskRead：缓存为空但已有 in-flight 时不重复起进程', () => {
  const plan = planDiskRead({ cache: { at: 0, value: null }, now: 1000, ttlMs: TTL, hasPending: true });
  assert.equal(plan.value, null);
  assert.equal(plan.refresh, false);
});

test('planDiskRead：TTL 内直接命中，不刷新', () => {
  const plan = planDiskRead({ cache: { at: 1000, value: table }, now: 1000 + TTL - 1, ttlMs: TTL });
  assert.equal(plan.value, table);
  assert.equal(plan.refresh, false);
});

test('planDiskRead：过期时先返回旧值，同时后台刷新', () => {
  const plan = planDiskRead({ cache: { at: 1000, value: table }, now: 1000 + TTL + 1, ttlMs: TTL });
  assert.equal(plan.value, table, '过期也不能让请求干等 2.6 秒');
  assert.equal(plan.refresh, true);
});

test('planDiskRead：过期且正在刷新时不再起第二个进程', () => {
  const plan = planDiskRead({ cache: { at: 1000, value: table }, now: 1000 + TTL + 1, ttlMs: TTL, hasPending: true });
  assert.equal(plan.value, table);
  assert.equal(plan.refresh, false);
});

test('缓存为空时派生函数返回空对象，不阻塞也不抛错', () => {
  assert.deepEqual(listDiskSerials(), {});
  assert.deepEqual(listVolumeUsage(), {});
  assert.deepEqual(listPhysicalDisks({}), {});
});

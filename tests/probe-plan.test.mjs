// 「源盘上这份还在不在」的核对计划：只做纯计算，不碰网络。
//
// 这里锁两件曾经出事的事：① 目录上限 300 把大半候选永远留在「还没核源盘」；
// ② 300 个 /api/list 一次全打出去，任何一条挂住就整段核对不返回。
import test from 'node:test';
import assert from 'node:assert/strict';

import { groupSourceProbes, PROBE_CONCURRENCY, PROBE_TIMEOUT_MS } from '../web/probe-plan.js';

test('P1 源目录按父目录收拢，不再被 300 截断', () => {
  const rows = [];
  for (let i = 0; i < 1107; i += 1) {
    rows.push({ fileKey: `vol:C/d${i}/a.bin`, path: `C:\\root\\d${i}\\a.bin`, size: 10 });
  }
  const plan = groupSourceProbes(rows);
  assert.equal(plan.dirs.length, 1107, '1107 个目录要全给，不能只探前 300 个');
  assert.equal(plan.dirs[0].dir, 'C:\\root\\d0');
  assert.deepEqual(plan.dirs[0].items.map((item) => item.name), ['a.bin']);
  assert.deepEqual(plan.unprobeable, [], '这些路径都核得动');
});

test('P2 同一目录多个文件只 list 一次；没有父目录的单独记下来', () => {
  const plan = groupSourceProbes([
    { fileKey: 'k1', path: 'C:\\a\\x.bin', size: 1 },
    { fileKey: 'k2', path: 'C:\\a\\y.bin', size: 1 },
  ]);
  assert.equal(plan.dirs.length, 1, '同一目录只 list 一次');
  assert.deepEqual(plan.dirs[0].items.map((item) => item.name), ['x.bin', 'y.bin']);

  const noPath = groupSourceProbes([
    { fileKey: 'k3', path: '' },
    { fileKey: 'k4', path: 'C:\\' },
    { fileKey: 'k5', path: 'C:\\a\\b.bin' },
  ]);
  assert.deepEqual(noPath.unprobeable.sort(), ['k3', 'k4'], '没有父目录的核不了，单独列出来');
  assert.equal(noPath.dirs.length, 1, '有父目录的照常进计划');
});

test('P3 探测并发与单次超时都是有限值：不能再几百个请求同时打出去', () => {
  assert.ok(PROBE_CONCURRENCY > 0 && PROBE_CONCURRENCY <= 24, `并发要有限且不过分（现在 ${PROBE_CONCURRENCY}）`);
  assert.ok(PROBE_TIMEOUT_MS >= 2000 && PROBE_TIMEOUT_MS <= 20000, `单次超时要在几秒量级（现在 ${PROBE_TIMEOUT_MS}）`);
});

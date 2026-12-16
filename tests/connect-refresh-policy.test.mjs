// 回归：连上远端后「补一次重读」不能变成「每次磁盘事件都整页重读」。
// 实测一次冷载里它被触发了 3 次，第 2、3 次各花 10–16 s。
import assert from 'node:assert/strict';
import test from 'node:test';

import { nextConnectRefreshAction } from '../web/connect-refresh-policy.js';

test('视图已连上远端就不再补读', () => {
  assert.equal(nextConnectRefreshAction({ viewConnected: true, attempts: 0, sinceLastMs: 60000 }), 'skip-connected');
});

test('从没补过、也没连上就补一次', () => {
  assert.equal(nextConnectRefreshAction({ viewConnected: false, attempts: 0, sinceLastMs: 60000 }), 'refresh');
});

test('补过之后仍在冷却窗口内不重来', () => {
  assert.equal(nextConnectRefreshAction({ viewConnected: false, attempts: 1, sinceLastMs: 3000, cooldownMs: 10000 }), 'skip-cooldown');
});

test('冷却过了还可以再补，但次数有上限', () => {
  assert.equal(nextConnectRefreshAction({ viewConnected: false, attempts: 1, sinceLastMs: 12000, cooldownMs: 10000 }), 'refresh');
  assert.equal(nextConnectRefreshAction({ viewConnected: false, attempts: 3, sinceLastMs: 12000, cooldownMs: 10000, maxAttempts: 3 }), 'skip-exhausted');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { planVaultSync } from '../web/vault-sync.js';

test('共享组已有库时以远端为准，并把旧副本清掉', () => {
  assert.deepEqual(
    planVaultSync({ shared: 'REMOTE', local: 'LOCAL', legacy: 'REMOTE' }),
    { value: 'REMOTE', writeShared: false, clearDirty: true, removeLegacy: true },
  );
});

test('旧库数据迁到共享组：写共享、清旧键', () => {
  assert.deepEqual(
    planVaultSync({ local: 'OLD', legacy: 'OLD' }),
    { value: 'OLD', writeShared: true, clearDirty: false, removeLegacy: true },
  );
});

test('仅 localStorage 有数据（离线期间没有共享组）时补写共享组', () => {
  assert.deepEqual(
    planVaultSync({ local: 'LOCAL' }),
    { value: 'LOCAL', writeShared: true, clearDirty: false, removeLegacy: false },
  );
});

test('本地有未同步改动时本地优先，即使远端已有旧副本', () => {
  assert.deepEqual(
    planVaultSync({ shared: 'REMOTE', local: 'LOCAL', legacy: 'LOCAL', dirty: true }),
    { value: 'LOCAL', writeShared: true, clearDirty: true, removeLegacy: true },
  );
});

test('三方内容冲突时采用远端但不删旧副本，留人工找回余地', () => {
  const plan = planVaultSync({ shared: 'REMOTE', local: 'LOCAL', legacy: 'LEGACY' });
  assert.equal(plan.value, 'REMOTE');
  assert.equal(plan.writeShared, false);
  assert.equal(plan.removeLegacy, false);
});

test('没有任何历史数据时不做写入', () => {
  assert.deepEqual(
    planVaultSync({ dirty: true }),
    { value: null, writeShared: false, clearDirty: true, removeLegacy: false },
  );
});

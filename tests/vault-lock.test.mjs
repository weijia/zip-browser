import test from 'node:test';
import assert from 'node:assert/strict';

const DAY = 24 * 60 * 60 * 1000;

test('服务端密码库会话为 24 小时滑动续期', async () => {
  const { SESSION_TTL_MS } = await import('../server/vault-service.js');
  assert.equal(SESSION_TTL_MS, DAY);
});

test('前端自动锁定为 24 小时滑动计时', async () => {
  globalThis.window = { __LOCAL_TOKEN__: 'test', addEventListener() {} };
  globalThis.document = { addEventListener() {}, getElementById: () => null };
  const vault = await import('../web/vault.js');
  assert.equal(vault.AUTO_LOCK_MS, DAY);
  assert.equal(typeof vault.touchVault, 'function');
  delete globalThis.window;
  delete globalThis.document;
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { parseQuotaBytes, formatBytes, billingPeriod, planQuota } from '../web/drive-quota.js';

test('流量文本解析：支持单位与小数，无法识别返回 null', () => {
  assert.equal(parseQuotaBytes('12.5 GB'), 12.5 * 1024 ** 3);
  assert.equal(parseQuotaBytes('500MB'), 500 * 1024 ** 2);
  assert.equal(parseQuotaBytes('1,024 B'), 1024);
  assert.equal(parseQuotaBytes('104857600'), 104857600);
  assert.equal(parseQuotaBytes('abc'), null);
  assert.equal(parseQuotaBytes(''), null);
  assert.equal(formatBytes(1024 ** 3), '1.0 GB');
  assert.equal(formatBytes(null), '未知');
});

test('账期按重置日切分，31 号在短月落到月末', () => {
  const now = new Date(2026, 10, 20, 10, 0, 0).getTime(); // 2026-11-20
  const p = billingPeriod(5, now);
  assert.equal(p.key, '2026-11-05');
  assert.equal(p.start.getDate(), 5);
  assert.equal(p.end.getMonth(), 11);
  assert.equal(p.end.getDate(), 5);

  const before = billingPeriod(25, new Date(2026, 10, 20).getTime());
  assert.equal(before.key, '2026-10-25');

  const short = billingPeriod(31, new Date(2026, 1, 10).getTime()); // 2026-02-10
  assert.equal(short.start.getDate(), 31); // 账期从 1 月 31 日开始
  assert.equal(short.end.getDate(), 28);   // 到 2 月末结束（短月自动收敛）
});

test('配额预检：超额拦截、接近警告、无法解析只警告', () => {
  const budget = 10 * 1024 ** 3;
  const blocked = planQuota({ upRemaining: '10 GB', usedBytes: budget - 100, estimatedBytes: 1000 });
  assert.equal(blocked.known, true);
  assert.equal(blocked.level, 'block');
  assert.equal(blocked.allowed, false);

  const warn = planQuota({ upRemaining: '10 GB', usedBytes: 0, estimatedBytes: 9 * 1024 ** 3 });
  assert.equal(warn.level, 'warn');
  assert.equal(warn.allowed, true);

  const ok = planQuota({ upRemaining: '10 GB', usedBytes: 0, estimatedBytes: 1024 ** 3 });
  assert.equal(ok.level, 'ok');
  assert.equal(ok.remainingBytes, budget);

  const unknown = planQuota({ upRemaining: '很多', estimatedBytes: 1024 });
  assert.equal(unknown.level, 'unknown');
  assert.equal(unknown.allowed, true);
});

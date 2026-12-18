// 点击委托的回归：一次源码合并把 `const metaEdit` 挤进了注释里，运行时
// 每个 click 都会在 `if (metaEdit)` 处抛 ReferenceError，导致整页按钮全失灵。
// 这里用最小假 document 把委托挂起来，确保「主机磁盘」入口能真的导航。
import test from 'node:test';
import assert from 'node:assert/strict';

import { initTierDashboard } from '../web/tier-dashboard.js';

test('点击委托不因未定义变量整体挂掉：主机磁盘入口还能导航', () => {
  const listeners = {};
  const original = globalThis.document;
  globalThis.document = {
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    getElementById() { return null; },
  };
  const calls = [];
  try {
    initTierDashboard({ navigate: (target) => calls.push(target) });
    const click = listeners.click?.[0];
    assert.ok(click, '要挂上点击委托');
    const event = {
      target: { closest: (selector) => (selector === '[data-action="tier-open-host-disks"]' ? {} : null) },
      preventDefault() {},
    };
    assert.doesNotThrow(() => click(event), '点到主机磁盘入口时不能抛错，否则整页按钮都会失灵');
    assert.equal(calls[0]?.kind, 'host-disks', '要导航到主机磁盘管理');
  } finally {
    globalThis.document = original;
  }
});

// 退役行上的 UFS 入口只递坐标：分层页不再自己扫 UFS，路径解析留给 UFS 树页。
test('点退役行的 UFS 入口：导航带 bundleId 与 bundle 内相对路径', () => {
  const listeners = {};
  const original = globalThis.document;
  globalThis.document = {
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    getElementById() { return null; },
  };
  const calls = [];
  try {
    initTierDashboard({ navigate: (target) => calls.push(target) });
    const click = listeners.click?.[0];
    assert.ok(click, '要挂上点击委托');
    const button = { dataset: { bundle: 'vol:vol-cold/x', rel: 'x/a.apk' } };
    click({
      target: { closest: (selector) => (selector === '[data-action="tier-open-ufs"]' ? button : null) },
      preventDefault() {},
    });
    assert.equal(calls.length, 1, '要导航一次');
    assert.deepEqual(calls[0], { kind: 'ufs-bundle-open', id: 'vol:vol-cold/x', q: 'x/a.apk' });

    // 没有 bundleId 时不能发出一个定位不到的目标。
    calls.length = 0;
    click({
      target: { closest: (selector) => (selector === '[data-action="tier-open-ufs"]' ? { dataset: { bundle: '', rel: 'x/a.apk' } } : null) },
      preventDefault() {},
    });
    assert.equal(calls.length, 0, '缺 bundleId 就不导航');
  } finally {
    globalThis.document = original;
  }
});

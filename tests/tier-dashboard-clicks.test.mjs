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

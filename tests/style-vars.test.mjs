// CSS 变量守卫。
//
// 曾经踩过：分层看板的样式照着一套「暗色主题」的变量名写（--text-1 / --bg-2 / --border-2 / --line），
// 而这一页真正定义过的只有 --text / --bg / --border 这几个。CSS 里 var() 指向不存在的变量
// 会让**整条声明**失效：浮条背景回退成 #222，颜色声明也一起作废、退回继承来的深色字
// —— 于是改完配置只看到「一块黑色的东西」，字全看不见。
// 症状是「样式怪」，根因是一个变量名写错了，且浏览器不会报任何错，所以用一条测试把它锁住。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const css = fs.readFileSync(path.join(root, 'web', 'style.css'), 'utf8');

/** 文件里所有被声明过的变量名（`--x:`，含 :root 与局部作用域）。 */
function declaredNames(source) {
  return new Set([...source.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((match) => match[1]));
}

test('style.css 里用到的 CSS 变量都有定义或兜底值', () => {
  const declared = declaredNames(css);
  const undefinedUses = new Map();
  // 有第二个参数（`var(--x, 兜底)`）的算安全：兜底值会顶上，不会让整条声明失效。
  for (const match of css.matchAll(/var\(\s*(--[a-z0-9-]+)\s*(,)?/g)) {
    const [, name, hasFallback] = match;
    if (hasFallback || declared.has(name)) continue;
    undefinedUses.set(name, (undefinedUses.get(name) || 0) + 1);
  }
  const report = [...undefinedUses].map(([name, count]) => `${name} 用了 ${count} 次`);
  assert.deepEqual(report, [], `这些变量没定义也没兜底，相关声明会整条失效：${report.join('、')}`);
});

test('兜底值语法没有写坏（var(--x,) 这种空兜底等于没兜底）', () => {
  const broken = [...css.matchAll(/var\(\s*(--[a-z0-9-]+)\s*,\s*\)/g)].map((match) => match[1]);
  assert.deepEqual(broken, [], `空兜底：${broken.join('、')}`);
});
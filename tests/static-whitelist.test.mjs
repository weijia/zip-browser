// 静态白名单守卫。
//
// 曾经踩过：新增 `web/tier-actions.js` 被 app.js import，但忘了加进 server/index.js 的静态白名单，
// 浏览器拿到 404 → 整个模块图崩 → 页面永远停在「正在连接」，所有按钮失效。
// 症状看起来像「网络断了」，根因是一个文件没进白名单，所以这里用一条测试把它锁住。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const webDir = path.join(root, 'web');
const serverSource = fs.readFileSync(path.join(root, 'server', 'index.js'), 'utf8');

test('web/ 下每个 .js 都在静态白名单里', () => {
  const files = fs.readdirSync(webDir).filter((name) => name.endsWith('.js'));
  assert.ok(files.length > 10, 'web 目录扫描结果异常');
  const missing = files.filter((name) => !serverSource.includes(`'/${name}'`));
  assert.deepEqual(missing, [], `以下文件没进 server/index.js 静态白名单，浏览器会 404：${missing.join('、')}`);
});

test('白名单里的文件都真实存在（防止改名后留下死条目）', () => {
  const listed = [...serverSource.matchAll(/'(\/[A-Za-z0-9._-]+\.js)'/g)].map((match) => match[1]);
  assert.ok(listed.length > 10, '白名单解析失败');
  const ghosts = listed.filter((entry) => !fs.existsSync(path.join(webDir, entry.slice(1))));
  assert.deepEqual(ghosts, [], `白名单里有不存在的文件：${ghosts.join('、')}`);
});

test('app.js 的每个相对 import 都能在 web/ 找到文件', () => {
  const appSource = fs.readFileSync(path.join(webDir, 'app.js'), 'utf8');
  const specs = [...appSource.matchAll(/^import[^'"]*['"](\.\/[^'"]+)['"]/gm)].map((match) => match[1]);
  assert.ok(specs.length > 10, 'app.js import 解析失败');
  const missing = specs.filter((spec) => !fs.existsSync(path.join(webDir, spec.slice(2))));
  assert.deepEqual(missing, [], `app.js 引用了不存在的模块：${missing.join('、')}`);
});

/** 收集一个模块里能被 import 的名字。`export *` 会让静态分析失效，返回 null 表示跳过校验。 */
function exportedNames(source) {
  if (/^export\s+\*\s+from/gm.test(source)) return null;
  const names = new Set();
  for (const match of source.matchAll(/^export\s+(?:async\s+)?function\s+([A-Za-z0-9_$]+)/gm)) names.add(match[1]);
  for (const match of source.matchAll(/^export\s+(?:const|let|var|class)\s+([A-Za-z0-9_$]+)/gm)) names.add(match[1]);
  for (const match of source.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    for (const part of match[1].split(',')) {
      const named = part.trim().split(/\s+as\s+/).pop();
      if (named) names.add(named.trim());
    }
  }
  if (/^export\s+default/m.test(source)) names.add('default');
  return names;
}

test('web/ 里每个命名 import 都能在目标模块找到导出（404 之外，另一种会让整页死掉的加载错误）', () => {
  const files = fs.readdirSync(webDir).filter((name) => name.endsWith('.js'));
  const problems = [];
  for (const file of files) {
    const source = fs.readFileSync(path.join(webDir, file), 'utf8');
    for (const match of source.matchAll(/^import\s*\{([^}]*)\}\s*from\s*['"](\.\/[^'"]+)['"]/gm)) {
      const target = path.join(webDir, match[2].slice(2));
      if (!fs.existsSync(target)) continue; // 缺文件由上一条测试负责
      const exported = exportedNames(fs.readFileSync(target, 'utf8'));
      if (!exported) continue;
      for (const part of match[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/)[0]?.trim();
        if (!name) continue;
        if (!exported.has(name)) problems.push(`${file} 从 ${match[2]} 引入了不存在的导出 ${name}`);
      }
    }
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});
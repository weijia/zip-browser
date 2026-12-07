// 静态资源守卫。
//
// 曾经踩过两次：新增 `web/tier-actions.js` / `web/ufs-local-id.js` 被 app.js import，
// 但服务端没放行，浏览器拿到 404 → 整个模块图崩 → 页面永远停在「正在连接」，
// 而且控制台只有一行含糊的 404，看起来像「网络断了」。
// 现在服务端按扩展名放行（isWebAsset），这里锁住两条不变式：
// 1) 服务端仍然是「按扩展名 + 文件存在」放行，而不是回到手写白名单；
// 2) web/ 下的文件名必须是安全的单段名（不允许带目录或特殊字符）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const webDir = path.join(root, 'web');
const serverSource = fs.readFileSync(path.join(root, 'server', 'index.js'), 'utf8');

test('服务端按扩展名放行静态资源，而不是手写文件白名单', () => {
  assert.match(serverSource, /async function isWebAsset/, 'server/index.js 缺少 isWebAsset');
  assert.match(serverSource, /isWebAsset\(pathname\)/, '静态资源分支没有走 isWebAsset');
  const bigList = [...serverSource.matchAll(/'\/[A-Za-z0-9._-]+\.js'/g)];
  assert.ok(bigList.length < 10, `静态白名单又回来了（${bigList.length} 条），新增模块很容易漏登记`);
});

test('web/ 下的文件名都是可被直接放行的单段名', () => {
  const files = fs.readdirSync(webDir, { withFileTypes: true }).filter((entry) => entry.isFile());
  assert.ok(files.length > 10, 'web 目录扫描结果异常');
  const weird = files
    .map((entry) => entry.name)
    .filter((name) => !/^[A-Za-z0-9._-]+$/.test(name));
  assert.deepEqual(weird, [], `这些文件名含有特殊字符，isWebAsset 无法放行：${weird.join('、')}`);
  const scripts = files.map((entry) => entry.name).filter((name) => name.endsWith('.js'));
  assert.ok(scripts.length > 10, 'web/*.js 数量异常');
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
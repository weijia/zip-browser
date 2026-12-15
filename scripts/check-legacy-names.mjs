#!/usr/bin/env node
// 旧名巡检：只报告，不阻断（永远 exit 0）。
//
// 设计文档 §7 的口径是「收敛不是删除」：旧名读取只允许出现在一处兼容层，
// 其余地方再用旧名就是新的分叉。这个脚本负责把使用点列出来，不负责拦住提交。

import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 本轮收敛掉的名字。它们还能存在，但只应出现在委托定义与测试里。 */
export const LEGACY_NAMES = ['volumeFileKey', 'fileKeyForNode', 'fileKeyFromBundle', 'fileKeyForLocalPath'];

const SCAN_ROOTS = ['web', 'server', 'scripts', 'tests'];
const SKIP_DIRS = new Set(['node_modules', '.git', 'vendor', 'dist', '.superpowers']);

/** 注释行不算使用点：`//`、`*`、`/*` 开头的一律跳过。 */
function isCommentLine(line) {
  const trimmed = line.trimStart();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

/**
 * 一行里找两类问题：
 * - 旧名标识符（整词边界）→ why: 'legacy-name'
 * - 同一行既 `makeEntry(` 又 `kind: 'local'` → why: 'local-source'（新代码不许再建本机源条目）
 */
export function findLegacyUses(fileName, source) {
  const uses = [];
  String(source ?? '')
    .split(/\r?\n/)
    .forEach((line, index) => {
      if (isCommentLine(line)) return;
      for (const name of LEGACY_NAMES) {
        if (new RegExp(`\\b${name}\\b`).test(line)) {
          uses.push({ file: fileName, line: index + 1, name, why: 'legacy-name' });
        }
      }
      if (/\bmakeEntry\s*\(/.test(line) && /\bkind\s*:\s*['"]local['"]/.test(line)) {
        uses.push({ file: fileName, line: index + 1, name: "kind: 'local'", why: 'local-source' });
      }
    });
  return uses;
}

export function formatUses(uses) {
  return uses.map((use) => `${use.file}:${use.line}: ${use.name}`).join('\n');
}

async function listFiles(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      files.push(...(await listFiles(join(dir, entry.name))));
    } else if (entry.isFile() && /\.(mjs|js|cjs)$/.test(entry.name)) {
      files.push(join(dir, entry.name));
    }
  }
  return files;
}

async function main() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const uses = [];
  for (const dir of SCAN_ROOTS) {
    for (const file of await listFiles(join(root, dir))) {
      const source = await readFile(file, 'utf8').catch(() => '');
      uses.push(...findLegacyUses(relative(root, file).replace(/\\/g, '/'), source));
    }
  }
  if (uses.length === 0) {
    console.log('旧名使用点：0 处');
    return;
  }
  console.log(formatUses(uses));
  const byWhy = new Map();
  for (const use of uses) byWhy.set(use.why, (byWhy.get(use.why) || 0) + 1);
  console.log('');
  for (const [why, count] of byWhy) console.log(`${why}: ${count}`);
  console.log(`合计: ${uses.length}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main();
}

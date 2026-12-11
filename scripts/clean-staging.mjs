#!/usr/bin/env node
// 清理中转站里「已经传完」的文件。
//
// 背景：publish 时同卷用 fs.link() 建硬链接，上传器从 <cache>/<target>/data/public/...
// 读流上传，过去上传完不删。结果是一份数据挂好几个名字（源 1 + 各后端 × 各 bundleKey 世代），
// 退役源文件只是把名字数从 5 减到 4，一个字节都释放不出来。
//
// 这个脚本按副本账（数据组 copies/<target>/<年>/copies-*.json）里的 active 记录，
// 把已确认在远端的那些中转站文件摘掉。默认 dry-run，加 --apply 才真删。
//
//   node scripts/clean-staging.mjs                 # 只看
//   node scripts/clean-staging.mjs --apply         # 真删
//   node scripts/clean-staging.mjs --apply --target WebDav-2
//
// 判据（三条全中才删）：
//   1. 该 target 的账本里有 remotePath 相同、status=active 的记录；
//   2. 本地文件大小与记录里的 size 一致；
//   3. 文件在中转站目录内（路径越界一律拒绝）。
// 删的是目录项（硬链接的一个名字），不是 inode；源文件/别的名字不受影响。

import fs from 'node:fs/promises';
import path from 'node:path';

const REPO = 'weijia432/folders';
const API = 'https://gitee.com/api/v5';
const CACHE_ROOT = process.env.ZB_CACHE_ROOT || 'C:\\codes\\cached';
const TOKEN = process.env.GITEE_TOKEN || 'e43a392a87e6270e8d866b6cea8e3e2d';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const onlyTarget = (() => {
  const i = args.indexOf('--target');
  return i >= 0 ? args[i + 1] : '';
})();
// 中转站里的文件几乎都是 fs.link() 建的硬链接（实测 nlink=5）。这种名字摘掉不释放空间，
// 但也不丢数据——数据还在源文件和别的名字下面。所以账上查不到的旧世代残留，
// 只要 nlink>1 就可以一并摘掉，用这个开关放开。
const includeUnledgered = args.includes('--include-unledgered');

async function api(pathname) {
  const url = `${API}${pathname}${pathname.includes('?') ? '&' : '?'}access_token=${TOKEN}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Gitee ${res.status} ${pathname}`);
  return res.json();
}

async function loadLedger() {
  const tree = await api(`/repos/${REPO}/git/trees/master?recursive=1`);
  const shards = (tree.tree || [])
    .map((node) => node.path)
    .filter((p) => /^copies\/[^/]+\/\d{4}\/copies-.*\.json$/.test(p));
  // targetId -> Map<remotePath, record>
  const byTarget = new Map();
  for (const shard of shards) {
    const file = await api(`/repos/${REPO}/contents/${encodeURI(shard)}?ref=master`);
    let doc;
    try {
      doc = JSON.parse(Buffer.from(file.content || '', 'base64').toString('utf8'));
    } catch {
      continue;
    }
    for (const record of Array.isArray(doc?.records) ? doc.records : []) {
      if (!record || record.status !== 'active') continue;
      const target = String(record.targetId || '');
      const remotePath = String(record.remotePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
      if (!target || !remotePath) continue;
      if (!byTarget.has(target)) byTarget.set(target, new Map());
      byTarget.get(target).set(remotePath, record);
    }
  }
  return { byTarget, shardCount: shards.length };
}

async function walk(dir) {
  const out = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(abs));
    else if (entry.isFile()) out.push(abs);
  }
  return out;
}

/**
 * 自底向上摘掉空目录，停在 stopAt（不含）。
 * 删文件不会连带删父目录：中转站那棵 <年>/<bundleKey>/<源目录>/… 的骨架
 * 每代发布建一次，不收尾就只剩壳。只删空目录，rmdir 自己会拒绝非空。
 */
async function pruneEmptyDirs(dir, stopAt) {
  let removed = 0;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    removed += await pruneEmptyDirs(path.join(dir, entry.name), stopAt);
  }
  if (path.resolve(dir) === path.resolve(stopAt)) return removed;
  try {
    if (!(await fs.readdir(dir)).length) {
      await fs.rmdir(dir);
      removed += 1;
    }
  } catch { /* 已经不在或被别人填了内容，就算了 */ }
  return removed;
}

function fmt(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

const { byTarget, shardCount } = await loadLedger();
console.log(`账本：${shardCount} 个分片，${[...byTarget.values()].reduce((n, m) => n + m.size, 0)} 条 active 记录`);
console.log(`中转站：${CACHE_ROOT}${apply ? '' : '  (dry-run，加 --apply 才删)'}`);

const targets = (await fs.readdir(CACHE_ROOT, { withFileTypes: true }).catch(() => []))
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .filter((name) => !onlyTarget || name === onlyTarget);

let totalFiles = 0;
let totalBytes = 0;
let keptFiles = 0;
const keptSamples = [];

for (const target of targets) {
  const publicRoot = path.join(CACHE_ROOT, target, 'data', 'public');
  let files;
  try {
    files = await walk(publicRoot);
  } catch {
    continue;
  }
  if (!files.length) {
    // 文件已经清空，但上一轮可能留下了目录骨架。
    if (apply) {
      const pruned = await pruneEmptyDirs(publicRoot, publicRoot);
      if (pruned) console.log(`  ${target.padEnd(12)} 顺带摘掉 ${pruned} 个空目录`);
    }
    continue;
  }
  const ledger = byTarget.get(target) || new Map();
  let hitFiles = 0;
  let hitBytes = 0;
  let missFiles = 0;
  let sizeMismatch = 0;
  for (const abs of files) {
    const rel = path.relative(publicRoot, abs).replace(/\\/g, '/');
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const record = ledger.get(rel);
    const stat = await fs.stat(abs);
    if (!record) {
      // 账上没有：只有 --include-unledgered 且这份数据还有别的名字（硬链接）时才摘。
      if (!(includeUnledgered && stat.nlink > 1)) {
        missFiles += 1;
        if (keptSamples.length < 8) keptSamples.push(`${target}: 账上没有 ${rel}`);
        continue;
      }
      hitFiles += 1;
      hitBytes += stat.size;
      if (apply) {
        try { await fs.unlink(abs); } catch { /* 已经不在就算了 */ }
      }
      continue;
    }
    if (Number(record.size) && stat.size !== Number(record.size)) {
      sizeMismatch += 1;
      if (keptSamples.length < 8) keptSamples.push(`${target}: 大小不符 ${rel} 本地 ${stat.size} / 账上 ${record.size}`);
      continue;
    }
    hitFiles += 1;
    hitBytes += stat.size;
    if (apply) {
      try { await fs.unlink(abs); } catch { /* 已经不在就算了 */ }
    }
  }
  totalFiles += hitFiles;
  totalBytes += hitBytes;
  keptFiles += missFiles + sizeMismatch;
  console.log(`  ${target.padEnd(12)} 可删 ${String(hitFiles).padStart(5)} 个 / ${fmt(hitBytes).padStart(10)}`
    + `   保留 ${String(missFiles).padStart(4)}（账上没有）  ${String(sizeMismatch).padStart(3)}（大小不符）`);
  if (apply) {
    const pruned = await pruneEmptyDirs(publicRoot, publicRoot);
    if (pruned) console.log(`  ${target.padEnd(12)} 顺带摘掉 ${pruned} 个空目录`);
  }
}

console.log('');
console.log(apply
  ? `已摘除 ${totalFiles} 个中转站目录项，目录项合计 ${fmt(totalBytes)}（数据仍在其它名字/远端）`
  : `可摘除 ${totalFiles} 个目录项，合计 ${fmt(totalBytes)}；保留 ${keptFiles} 个`);
if (keptSamples.length) {
  console.log('保留样例：');
  for (const line of keptSamples) console.log(`  - ${line}`);
}
#!/usr/bin/env node
// 分层存储：离线跑一遍规则，产出「每个文件该在哪几层、还差几份」的报告。
//
// 只读：不动同步组、不复制文件、不打标签。产物写在本机 --out 目录。
//
//   node scripts/tier-plan.mjs --data C:\codes\nodejs\folders ^
//        --map "Stage=BEDE-7CA6|Hot=A401-6B8F|Cold=7EF7-A47F" ^
//        --trust BEDE-7CA6,A401-6B8F ^
//        --hostdisks C:\codes\nodejs\folders\host-disks\host-disks.v2.json
//
// --data 指向同步组的本地镜像（含 ufs/、ufs-tags/、copies/），换成任何等价目录都能跑。

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeConfig, composeTierView, resolveNodeTags } from '../web/tier-model.js';
import { fileKeyFromSource } from '../web/file-key.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');

function parseArgs(argv) {
  const args = { data: '', config: path.join(root, 'configs', 'tier-config.template.json'), out: path.join(root, 'artifacts', 'tier-plan'), map: '', trust: '', hostinfo: '', hostdisks: '', top: '20' };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith('--')) continue;
    const name = key.slice(2);
    const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : 'true';
    if (name in args) {
      args[name] = value;
      if (value !== 'true') i += 1;
    }
  }
  return args;
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function listDirs(dir) {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

async function listFiles(dir, suffix) {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile() && entry.name.endsWith(suffix)).map((entry) => entry.name).sort();
  } catch {
    return [];
  }
}

/** bundleId → ufs-tags 目录名：'vol:A401/stuff' → 'vol_A401_stuff-<hash>'。 */
function tagsDirPrefix(bundleId) {
  return bundleId.replace(/[:/\\]/g, '_');
}

async function loadBundles(dataDir) {
  const ufsRoot = path.join(dataDir, 'ufs');
  const bundles = [];
  for (const year of await listDirs(ufsRoot)) {
    const dir = path.join(ufsRoot, year);
    for (const name of await listFiles(dir, '.jsonl')) {
      const full = path.join(dir, name);
      const text = await fs.readFile(full, 'utf8');
      const lines = text.split(/\r?\n/).filter((line) => line.trim());
      if (!lines.length) continue;
      let meta = null;
      try {
        meta = JSON.parse(lines[0]);
      } catch {
        continue;
      }
      if (meta?.kind !== 'ufs-bundle' || !meta.id) continue;
      const nodes = [];
      let broken = 0;
      for (let index = 1; index < lines.length; index += 1) {
        try {
          nodes.push(JSON.parse(lines[index]));
        } catch {
          broken += 1;
        }
      }
      bundles.push({ meta, nodes, broken, year, file: name });
    }
  }
  return bundles;
}

async function loadTags(dataDir, bundleId) {
  const root = path.join(dataDir, 'ufs-tags');
  const prefix = tagsDirPrefix(bundleId);
  const map = new Map();
  for (const dir of await listDirs(root)) {
    if (dir !== prefix && !dir.startsWith(`${prefix}-`)) continue;
    for (const year of await listDirs(path.join(root, dir))) {
      for (const name of await listFiles(path.join(root, dir, year), '.json')) {
        let doc = null;
        try {
          doc = await readJson(path.join(root, dir, year, name));
        } catch {
          continue;
        }
        for (const event of Array.isArray(doc?.events) ? doc.events : []) {
          const rel = String(event?.rel || '');
          const tags = Array.isArray(event?.tags) ? event.tags.filter((tag) => typeof tag === 'string') : [];
          map.set(rel, tags);
        }
      }
    }
  }
  return map;
}

async function loadCopies(dataDir) {
  const root = path.join(dataDir, 'copies');
  const byFileKey = new Map();
  const byId = new Map();
  for (const targetId of await listDirs(root)) {
    for (const year of await listDirs(path.join(root, targetId))) {
      for (const name of await listFiles(path.join(root, targetId, year), '.json')) {
        let batch = null;
        try {
          batch = await readJson(path.join(root, targetId, year, name));
        } catch {
          continue;
        }
        if (batch?.kind !== 'copy-batch') continue;
        for (const record of Array.isArray(batch.records) ? batch.records : []) {
          if (record?.status !== 'active') continue;
          if (record.id) byId.set(record.id, record);
          const list = byFileKey.get(record.fileKey) || [];
          list.push(record);
          byFileKey.set(record.fileKey, list);
        }
      }
    }
  }
  return { byFileKey, byId };
}

function applyMap(config, mapArg) {
  if (!mapArg) return config;
  const tiers = config.tiers.map((tier) => ({ ...tier, disks: [] }));
  const byId = new Map(tiers.map((tier) => [tier.id, tier]));
  for (const chunk of mapArg.split('|')) {
    const [tierId, disks] = chunk.split('=');
    const tier = byId.get(String(tierId || '').trim());
    if (!tier) continue;
    tier.disks = String(disks || '').split(',').map((disk) => disk.trim()).filter(Boolean)
      .map((disk) => (disk.startsWith('net:') ? disk : (disk.length === 36 || disk.includes('-') ? `vol:${disk}` : disk)));
  }
  return { ...config, tiers };
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GiB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(0)} KiB`;
  return `${value} B`;
}

function markdown(report, topN) {
  const lines = [];
  const { summary, coverage, config } = report;
  lines.push('# 分层存储 · 规则评估报告', '');
  lines.push(`生成时间：${new Date(report.generatedAt).toLocaleString('zh-CN')}`, '');
  lines.push('## 概览', '');
  lines.push(`- 检查文件：**${summary.files}** 个，共 **${formatBytes(summary.bytes)}**`);
  lines.push(`- 状态分布：${Object.entries(summary.byStatus).map(([key, count]) => `${key} ${count}`).join(' / ') || '—'}`);
  lines.push(`- 待写动作：**${coverage.writes}** 条（其中需要加密 ${summary.encryptedWrites} 条）`);
  lines.push(`- 合规告警：${summary.violations} 条`, '');

  lines.push('## 数据来源', '');
  lines.push(`- 数据目录：\`${report.dataDir}\``);
  lines.push(`- bundle：${coverage.bundles.length} 个，其中不完整 ${coverage.bundles.filter((bundle) => bundle.partial).length} 个，坏行 ${coverage.broken} 行`);
  for (const bundle of coverage.bundles) {
    lines.push(`  - \`${bundle.id}\`：${bundle.files} 文件 / ${formatBytes(bundle.bytes)}${bundle.partial ? '（**partial，清单不完整**）' : ''}`);
  }
  if (coverage.unmappedVolumes.length) {
    lines.push(`- 出现在 bundle 里但没登记 tier 的卷：${coverage.unmappedVolumes.join('、')}`);
  }
  lines.push('');

  lines.push('## 目标层占用（按写动作计数）', '');
  for (const [tier, count] of Object.entries(summary.byTier)) lines.push(`- ${tier}：${count} 份`);
  if (!Object.keys(summary.byTier).length) lines.push('- 无');
  lines.push('');

  if (report.alerts.length) {
    lines.push('## 告警', '');
    for (const alert of report.alerts) lines.push(`- [${alert.level}] ${alert.message}`);
    lines.push('');
  }
  if (report.degraded.length) {
    lines.push('## 降级说明（数据不全，数字不代表结论）', '');
    for (const item of report.degraded) lines.push(`- ${item}`);
    lines.push('');
  }

  lines.push(`## 待处理 Top ${topN}（按体积）`, '');
  lines.push('| 文件 | 体积 | 现在在哪层 | 标签 | 还差 | 依据 |');
  lines.push('|---|---|---|---|---|---|');
  const filesBySize = [...report.files].sort((a, b) => b.size - a.size);
  for (const file of filesBySize.slice(0, topN)) {
    const targets = file.targets.length ? file.targets.join('、') : (file.status === 'insufficient' ? '证据不足' : '已达标');
    lines.push(`| ${file.name} | ${formatBytes(file.size)} | ${file.tier} | ${file.tags.join(' ') || '—'} | ${targets} | \`${file.rulePath}\` |`);
  }
  lines.push('');

  const violations = report.files.filter((file) => file.violations.length).slice(0, topN);
  if (violations.length) {
    lines.push('## 合规告警样本', '');
    for (const file of violations) lines.push(`- ${file.name}（${file.tags.join(' ') || '无标签'}）：${file.violations.join('、')}`);
    lines.push('');
  }

  lines.push('## 盘与层', '');
  if (report.devices?.length) {
    lines.push('| 层 | 盘 | 盘符 | 状态 | 已用 | 属性 | 信任 |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const device of report.devices) {
      const attrs = [device.isSyncDisk ? '同步盘' : '', device.offsite ? '异地' : ''].filter(Boolean).join('·') || '—';
      lines.push(`| ${device.tier} | ${String(device.diskId).replace(/^vol:/, '')} | ${device.letter || '—'} | ${device.online === null ? '未知' : (device.online ? '在线' : '离线')} | ${device.usedPercent == null ? '—' : `${device.usedPercent.toFixed(1)}%`} | ${attrs} | ${device.trust} |`);
    }
  } else {
    lines.push('- 没有登记任何盘');
  }
  lines.push('');

  lines.push('## 分层配置快照', '');
  for (const tier of config.tiers) {
    lines.push(`- ${tier.id}：${tier.disks.length ? tier.disks.join('、') : '（未登记盘）'}${tier.isSyncDisk ? ' · 同步盘' : ''}${tier.alwaysOnline ? '' : ' · 离线'}${tier.offsite ? ' · 异地' : ''}`);
  }
  lines.push('');
  lines.push('> 本报告只算布局与缺口，不执行复制、不删除任何文件。');
  return lines.join('\n');
}

/**
 * host-disks.v2.json → /api/hostinfo 同形。没有跑起来服务时用它取真实盘符与水位，
 * 免得为了看一眼报告先去开浏览器登录。
 */
function hostInfoFromHostDisks(doc) {
  // 「在线」只认 localHost.volumes（当前真正挂着的盘符）；
  // volumes[] 里带着上次见过的 I:/F:/H:，拔掉之后仍在表里，拿它当在线集合会骗人。
  const volumes = { ...(doc?.localHost?.volumes || {}) };
  const byVolumeId = new Map();
  for (const volume of Array.isArray(doc?.volumes) ? doc.volumes : []) {
    if (volume?.volumeId) byVolumeId.set(volume.volumeId, volume);
  }
  const volumeUsage = {};
  for (const [letter, volumeId] of Object.entries(volumes)) {
    const telemetry = byVolumeId.get(volumeId)?.telemetry || {};
    // Number(null) === 0：必须先挡掉 null / 空串，否则「没有遥测」会被算成「用了 0%」。
    const read = (value) => (value == null || value === '' ? NaN : Number(value));
    const sizeGB = read(telemetry.sizeGB);
    const freeGB = read(telemetry.freeSpaceGB);
    const usagePercent = read(telemetry.usagePercent);
    if (!Number.isFinite(usagePercent)) continue;
    volumeUsage[letter] = {
      usedPercent: usagePercent / 100,
      sizeBytes: Number.isFinite(sizeGB) ? sizeGB * 1024 ** 3 : 0,
      freeBytes: Number.isFinite(freeGB) ? freeGB * 1024 ** 3 : 0,
    };
  }
  return { volumes, volumeUsage, source: 'host-disks.v2.json', generatedAt: doc?.generatedAt || null };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.data) {
    console.error('缺少 --data <同步组本地镜像目录>');
    process.exit(2);
  }
  const dataDir = path.resolve(args.data);
  await fs.access(dataDir);

  let rawConfig = await readJson(path.resolve(args.config));
  if (args.trust) {
    rawConfig = { ...rawConfig, mediaTrust: { ...rawConfig.mediaTrust, trustedDisks: args.trust.split(',').map((item) => item.trim()).filter(Boolean) } };
  }
  rawConfig = applyMap(rawConfig, args.map);
  const config = normalizeConfig(rawConfig);

  const hostInfo = args.hostinfo
    ? await readJson(path.resolve(args.hostinfo))
    : (args.hostdisks ? hostInfoFromHostDisks(await readJson(path.resolve(args.hostdisks))) : null);
  const bundles = await loadBundles(dataDir);
  const copyIndex = await loadCopies(dataDir);

  const files = [];
  const coverage = { bundles: [], broken: 0, unmappedVolumes: new Set(), writes: 0 };
  for (const bundle of bundles) {
    const tags = await loadTags(dataDir, bundle.meta.id);
    const volumeId = bundle.meta?.source?.volumeId || '';
    const tierId = config.diskToTier.get(volumeId ? `vol:${volumeId}` : '') || config.diskToTier.get(volumeId) || null;
    if (volumeId && !tierId) coverage.unmappedVolumes.add(volumeId);
    let bundleFiles = 0;
    let bundleBytes = 0;
    for (const node of bundle.nodes) {
      if (node?.type !== 'file') continue;
      const rel = String(node.rel || '');
      const fileKey = fileKeyFromSource(bundle.meta?.source || {}, rel);
      if (!fileKey) continue;
      const hash = String(node.hash || '');
      files.push({
        fileKey,
        name: rel.split('/').pop() || rel,
        size: Number(node.size) || 0,
        mtime: Number(node.mtime) || 0,
        hash,
        incomplete: !hash,
        bundleId: bundle.meta.id,
        sourceVolumeId: volumeId,
        tags: resolveNodeTags(rel, tags),
      });
      bundleFiles += 1;
      bundleBytes += Number(node.size) || 0;
    }
    coverage.bundles.push({
      id: bundle.meta.id,
      year: bundle.year,
      files: bundleFiles,
      bytes: bundleBytes,
      partial: bundle.meta?.summary?.partial === true,
      hashFailed: Number(bundle.meta?.summary?.hashFailed) || 0,
    });
    coverage.broken += bundle.broken;
  }

  const specsView = composeTierView({ rawConfig, files, hostInfo, copyIndex, degraded: [], generatedAt: Date.now() });
  coverage.writes = specsView.cards.queue.total;
  coverage.unmappedVolumes = [...coverage.unmappedVolumes];

  const view = specsView;
  const report = {
    generatedAt: view.generatedAt,
    dataDir,
    summary: view.summary,
    coverage,
    config: {
      schemaVersion: config.schemaVersion,
      tiers: view.tiers,
      errors: config.errors,
    },
    cards: view.cards,
    alerts: view.alerts,
    degraded: view.degraded,
    devices: view.devices,
    queue: view.queue,
    files: view.files,
  };

  await fs.mkdir(path.resolve(args.out), { recursive: true });
  const jsonPath = path.join(path.resolve(args.out), 'tier-plan.json');
  const mdPath = path.join(path.resolve(args.out), 'tier-plan.md');
  await fs.writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  await fs.writeFile(mdPath, `${markdown(report, Number(args.top) || 20)}\n`, 'utf8');

  console.log(`文件 ${report.summary.files} 个 / ${formatBytes(report.summary.bytes)}`);
  console.log(`状态：${Object.entries(report.summary.byStatus).map(([key, count]) => `${key}=${count}`).join(' ')}`);
  console.log(`待写动作 ${coverage.writes} 条，告警 ${view.alerts.length} 条`);
  console.log(`报告：${mdPath}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
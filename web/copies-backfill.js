// 历史发布 → /copies 副本事实回填（一次性工具，只读生成计划，按需真写）。
//
// 数据来自两处：
//   1) 数据组 ufs-public-state/<run>/<年>/publish-*.json —— 发布历史；
//   2) 数据组 /selection.json 的 copies.refs —— 手工登记的蓝奏云分享链接（短链 + 提取码）。
// 写入目标是数据组 /copies/<targetKey>/<年>/copies-<stamp>.json，只追加不改写。
// copyId = sha1(fileKey + hash + targetId)[0..20]，不含路径 → 同一事实重复回填同 id，天然幂等。
//
// 纯函数 planBackfill 可被 node:test 直接引入；runBackfill 负责 IO 与触发。

import {
  buildCopyIndex,
  hostPathForFileKey,
  makeCopyRecord,
  normalizeHash,
} from './copy-store.js';
import { hostRelativePath } from './manifest-export.js';

/** v2 items[] 与 v1 results{} 里，哪些 action 应该落成副本记录。 */
const ACTION_STATUS = {
  uploaded: 'active',
  linked: 'active',
  copied: 'active',
  skipped: 'skipped',
  conflict: 'conflict',
  // failed / deferred 不写：远端没有这个文件，不能留 active 记录。
};

/** 翻历史：把 v1 results 对象 / v2 items 数组统一成条目数组。 */
export function collectHistoryItems(rows) {
  const out = [];
  for (const row of rows || []) {
    // v2 是 items[]（key 在字段里）；v1 是 results{}（fileKey 藏在 key 里，必须带上）。
    // 注意 readPublishHistory 对 v1 返回 items: []（空数组）——空数组必须回退到 results。
    const hasItems = Array.isArray(row?.items) && row.items.length > 0;
    const entries = hasItems
      ? row.items.map((item) => ({ key: '', item }))
      : Object.entries(row?.results && typeof row.results === 'object' ? row.results : {})
        .map(([key, item]) => ({ key, item }));
    const targets = Array.isArray(row?.targets) ? row.targets : [];
    for (const { key, item } of entries) {
      if (!item || typeof item !== 'object') continue;
      out.push({
        item: { ...item, key: item.key || key },
        run: String(row?.run || ''),
        at: Number(row?.at) || 0,
        host: String(row?.host || ''),
        targets,
      });
    }
  }
  return out;
}

/**
 * v1 的 key 有两种实测形状：
 *   '<fileKey>|<target>'          → fileKey 直接用（如 vol:v1/a.jpg|WebDav-1）
 *   '<bundleId>|<rel>|<target>'   → fileKey 需反推
 * 统一返回 { fileKey, targetId }。v2 已直接带，不走这里。
 */
function legacyParts(key) {
  const parts = String(key || '').split('|');
  if (parts.length < 2) return null;
  const targetId = parts[parts.length - 1];
  const head = parts.slice(0, -1).join('|');
  if (!head || !targetId) return null;
  if (parts.length === 2) return { fileKey: head, targetId };
  const rel = parts[parts.length - 2];
  const bundleId = parts.slice(0, -2).join('|');
  return { fileKey: fileKeyFromBundle(bundleId, rel), targetId };
}

/**
 * 从 bundleId + rel 反推标准 fileKey。bundleId 形如 vol:<id>/<base> 或 local:<host>:<abs>。
 * 与 volumeFileKey(source, rel) 的拼法一致：base + '/' + rel。
 */
export function fileKeyFromBundle(bundleId, rel) {
  const cleanRel = String(rel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const cleanBundle = String(bundleId || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!cleanBundle) return '';
  if (!cleanRel) return cleanBundle;
  return `${cleanBundle}/${cleanRel}`;
}

/**
 * 用 UFS bundle 节点重建 fileKey → 内容哈希索引。
 * 有些历史 uploaded 结果没写 hash；UFS 节点里有 sha256，可以现场补上。
 */
export function buildUfsHashMap(bundles) {
  const map = new Map();
  for (const bundle of Array.isArray(bundles) ? bundles : []) {
    const bundleId = String(bundle?.meta?.id || bundle?.id || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (!bundleId) continue;
    for (const node of Array.isArray(bundle?.nodes) ? bundle.nodes : []) {
      if (node?.type !== 'file' || !node.hash) continue;
      const rel = String(node.rel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      const fileKey = fileKeyFromBundle(bundleId, rel);
      if (!fileKey || map.has(fileKey)) continue;
      const hash = normalizeHash(node.hash);
      if (hash) map.set(fileKey, hash);
    }
  }
  return map;
}

/** 蓝奏云提取码：从 note 里抓「提取码 XXXX」。 */
export function extractShareCode(note) {
  const match = /提取码\s*[:：]?\s*([A-Za-z0-9]{4,8})/.exec(String(note || ''));
  return match ? match[1] : '';
}

/** 去掉盘符前缀，取路径尾部（小写、/ 分隔），用于跨盘符匹配。 */
function pathTail(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/^[A-Za-z]:\//, '')
    .replace(/^\/+/, '')
    .toLowerCase();
}

/** 按 host-relative 路径查手工分享引用（大小写不敏感）。 */
export function findLegacyRef(refs, rel, targetId) {
  if (!refs) return null;
  const pickFromCandidates = (candidates) => {
    const urls = (Array.isArray(candidates) ? candidates : [])
      .filter((ref) => /^https?:\/\//i.test(String(ref?.value || '')));
    const named = urls.find((ref) => targetId && `${ref.label || ''}${ref.note || ''}`.includes(targetId));
    return named || urls[0] || null;
  };
  // 1) 完整路径精确匹配（卷映射可用时）。
  if (rel) {
    const exact = Object.entries(refs).find(([key]) => key.toLowerCase() === rel.toLowerCase());
    if (exact) {
      const hit = pickFromCandidates(exact[1]);
      if (hit) return hit;
    }
  }
  // 2) 路径尾部匹配（卷映射缺失盘符时的兜底）：
  //    fileKey vol:BEDE-7CA6/codes/AllBackup/X → tail codes/AllBackup/X
  //    引用 key C:/codes/AllBackup/X          → tail codes/AllBackup/X
  const tail = pathTail(rel);
  if (tail) {
    const byTail = Object.entries(refs).find(([key]) => pathTail(key) === tail);
    if (byTail) return pickFromCandidates(byTail[1]);
  }
  return null;
}

/**
 * 生成回填计划（纯函数，不写盘）。
 * @returns { records: CopyRecord[], skipped: {reason,key}[], duplicates: {id,reason}[] }
 */
export function planBackfill({ historyRows = [], legacyRefs = null, existingRecords = [], entries = [], letters = null, ufsHashMap = null } = {}) {
  const existing = buildCopyIndex(existingRecords);
  const records = [];
  const skipped = [];
  const duplicates = [];
  const seen = new Set();
  let hashRebuilt = 0;
  const shareStats = { linked: 0, newBackup: 0, matched: 0, sampleMiss: [] };
  // selectionStore.get('copies') 返回 { v, updatedAt, refs }；findLegacyRef 要的是 refs 本体。
  const refMap = legacyRefs?.refs || legacyRefs || null;

  for (const { item, run, at, host, targets } of collectHistoryItems(historyRows)) {
    const action = String(item.action || '');
    const status = ACTION_STATUS[action];
    if (!status) {
      skipped.push({ reason: `action=${action || '空'} 不落副本`, key: String(item.fileKey || item.key || '') });
      continue;
    }

    // v2 items 直接带 fileKey/targetId/remotePath/contentHash；v1 results 需从 key 反推。
    let fileKey = String(item.fileKey || '');
    let targetId = String(item.targetId || '');
    let remotePath = String(item.remotePath || item.destRel || '');
    let contentHash = normalizeHash(item.hash || item.contentHash);
    if (!fileKey || !targetId) {
      const legacy = legacyParts(item.key);
      if (legacy) {
        fileKey = fileKey || legacy.fileKey;
        targetId = targetId || legacy.targetId;
        remotePath = remotePath || String(item.destRel || '');
      }
    }
    // 最后兜底：从 run 的 targets 里取唯一目标（v1 某些 results 没写 targetId）。
    if (!targetId && targets.length === 1) targetId = targets[0];
    // 历史 uploaded 结果有些只写 remoteUrl、不写 hash；按 fileKey 从 UFS 节点补。
    if (!contentHash && fileKey && ufsHashMap?.get) {
      const rebuilt = normalizeHash(ufsHashMap.get(fileKey));
      if (rebuilt) {
        contentHash = rebuilt;
        hashRebuilt += 1;
      }
    }

    if (!fileKey || !contentHash || !targetId || !remotePath) {
      skipped.push({
        reason: `缺字段 fileKey=${!!fileKey} hash=${!!contentHash} target=${!!targetId} remotePath=${!!remotePath}`,
        key: String(item.fileKey || item.key || ''),
      });
      continue;
    }

    const entry = entries.find((row) => row?.dir === targetId);
    const backend = String(item.targetKind || item.backend || entry?.backend || '');
    const isShare = /lanzou/i.test(backend) || /lanzou/i.test(targetId);

    const input = {
      fileKey,
      contentHash,
      size: Number(item.size) || 0,
      targetId,
      targetKind: backend,
      remotePath,
      runId: run,
      publishedAt: at || Number(item.publishedAt) || 0,
      verifiedAt: at || 0,
      status,
    };

    if (isShare) {
      const hostPath = hostPathForFileKey(fileKey, letters);
      // 卷映射缺失盘符时，用 fileKey 的路径部分（去掉 vol:<id>/）作 rel，
      // findLegacyRef 的 pathTail 会按路径尾部匹配手工引用，不再依赖 /api/hostinfo 的稳定性。
      const fromKey = String(fileKey).replace(/^(vol|local):[^/]+\//, '');
      const rel = hostPath ? hostRelativePath(hostPath) : fromKey;
      const ref = findLegacyRef(refMap, rel, targetId);
      shareStats.linked += 1;
      if (/newbackup/i.test(String(rel || ''))) shareStats.newBackup += 1;
      if (ref) {
        shareStats.matched += 1;
        input.locator = 'share';
        input.share = { url: String(ref.value), code: extractShareCode(ref.note) };
      } else {
        // 蓝奏云没有分享链接就不要写 path 记录——remotePath 是本地缓存路径，
        // 用它拼出的 URL 打不开，留着会误导。整条跳过，reason 带 rel 便于排查卷映射。
        // 收集 NewBackup 的未匹配样例（用户关心的那批），避开老目录刷屏
        if (/newbackup/i.test(String(rel || '')) && shareStats.sampleMiss.length < 4) {
          shareStats.sampleMiss.push(`rel=${String(rel).slice(0, 100)} | key=${String(item.key || '').slice(0, 130)}`);
        }
        skipped.push({ reason: `蓝奏云未找到分享链接（rel=${rel || '无法由卷映射还原'}）`, key: fileKey });
        continue;
      }
    }

    const record = makeCopyRecord(input);
    if (!record) {
      skipped.push({ reason: 'makeCopyRecord 拒绝（字段非法）', key: fileKey });
      continue;
    }

    const prior = existing.byId.get(record.id);
    if (prior) {
      duplicates.push({ id: record.id, reason: `已存在（status=${prior.status}, run=${prior.runId}）`, key: fileKey });
      continue;
    }
    if (seen.has(record.id)) {
      duplicates.push({ id: record.id, reason: '本次历史内重复（同 fileKey+hash+target）', key: fileKey });
      continue;
    }
    seen.add(record.id);
    records.push(record);
  }

  return { records, skipped, duplicates, shareStats, hashRebuilt };
}

/** 生成人类可读的 dry-run 报告文本。 */
export function formatReport(plan) {
  const lines = [
    `待写入 ${plan.records.length} 条`,
    `跳过 ${plan.skipped.length} 条`,
    `重复 ${plan.duplicates.length} 条`,
    `UFS 重建哈希 ${plan.hashRebuilt || 0} 条`,
  ];
  if (plan.diagnostics) {
    const d = plan.diagnostics;
    lines.push(`[诊断] 历史片 ${d.historyRows} / 条目 ${d.historyItems} / 现有副本 ${d.existingCopies} / 手工引用 ${d.legacyRefs} / UFS hash ${d.ufsHashKeys ?? 0}`);
    if (plan.shareStats) {
      const s = plan.shareStats;
      lines.push(`[蓝奏云] linked 条目 ${s.linked} / NewBackup ${s.newBackup} / 匹配到链接 ${s.matched}`);
      if (s.sampleMiss.length) lines.push(`  未匹配样例: ${s.sampleMiss.join(' | ')}`);
    }
    lines.push(`[卷映射] ${(d.lettersSample || []).join(', ') || '(空)'}`);
    lines.push(`[手工引用key] ${(d.legacyRefKeys || []).join(' | ') || '(空)'}`);
    for (const sample of d.legacyRefSamples || []) lines.push(`  ref: ${sample}`);
    for (const shape of (d.rowShapes || []).slice(0, 1)) {
      lines.push(`[片] run=${shape.run} items=${shape.itemKeys} results=${shape.resultKeys}`);
    }
  }
  if (plan.records.length) {
    lines.push('--- 待写入（前 20）---');
    for (const r of plan.records.slice(0, 20)) {
      lines.push(`${r.targetId} | ${r.status} | ${r.locator || 'path'} | ${r.fileKey} | ${r.contentHash.slice(0, 12)} | ${r.remotePath}`);
    }
  }
  if (plan.skipped.length) {
    const byReason = new Map();
    for (const s of plan.skipped) {
      const kind = String(s.reason).split('（')[0].split(' |')[0];
      byReason.set(kind, (byReason.get(kind) || 0) + 1);
    }
    lines.push('--- 跳过分类 ---');
    for (const [reason, count] of byReason) lines.push(`  ${count} × ${reason}`);
    lines.push('--- 跳过（前 6）---');
    for (const s of plan.skipped.slice(0, 6)) lines.push(`${s.reason} | ${s.key}`);
  }
  if (plan.duplicates.length) {
    lines.push('--- 重复（前 20）---');
    for (const d of plan.duplicates.slice(0, 20)) lines.push(`${d.id} | ${d.reason} | ${d.key}`);
  }
  return lines.join('\n');
}

/* ---------- IO 层：只在浏览器里执行；Node 测试只引入上面的纯函数 ---------- */

const browserIO = {
  getConnectedFs: () => null,
  getDataGroupFs: () => null,
  getLegacyRefs: () => null,
  readPublishHistory: async () => [],
  readAllCopyRecords: async () => new Map(),
  appendCopyRecords: async () => null,
  volumeLetters: async () => new Map(),
  readUfsBundles: async () => [],
  sanitizeCopyRefs: (v) => v,
  api: async () => ({}),
};

/** 由 app.js 在浏览器环境注入真实的 IO 依赖。 */
export function configureBackfillIO(io) {
  Object.assign(browserIO, io);
}

async function readLegacyRefs() {
  // 主路径：页面已加载的 selectionStore（数据组 /selection.json 的 copies 段）。
  const fromStore = browserIO.getLegacyRefs?.();
  if (fromStore && Object.keys(fromStore.refs || fromStore).length) return fromStore;
  // 兜底：直接从数据组读 /selection.json。早期读配置组 /file-copy-refs 是错的源，
  // 那份文件在新架构里根本不存在，导致 303 条蓝奏云链接全部读不到。
  const fs = browserIO.getDataGroupFs?.();
  if (fs && typeof fs.readFile === 'function') {
    try {
      const raw = await fs.readFile('/selection.json', 'utf8');
      const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
      const refs = browserIO.sanitizeCopyRefs(JSON.parse(text)?.copies || {});
      if (Object.keys(refs.refs || refs).length) return refs;
    } catch {
      /* 数据组没就绪时忽略，交给报告里的 diagnostics 显示 0 */
    }
  }
  return null;
}

/**
 * 执行回填。dryRun=true 只读生成计划；false 才写 /copies。
 * 重复项一律跳过（不覆盖），并把原因写进报告，供人工核查。
 */
export async function runBackfill({ dryRun = true } = {}) {
  const connected = browserIO.getConnectedFs();
  if (!connected?.fp) throw new Error('数据同步组尚未就绪');
  const [historyRows, grouped, legacyRefs, letters, driveData, ufsBundles] = await Promise.all([
    browserIO.readPublishHistory(connected),
    browserIO.readAllCopyRecords(connected),
    readLegacyRefs(),
    browserIO.volumeLetters().catch(() => new Map()),
    browserIO.api('/api/drives').catch(() => ({})),
    browserIO.readUfsBundles(connected).catch(() => []),
  ]);
  const existingRecords = [...grouped.values()].flat();
  const entries = Array.isArray(driveData?.networkDrives) ? driveData.networkDrives : [];
  const refMap = legacyRefs?.refs || legacyRefs || null;
  const ufsHashMap = buildUfsHashMap(ufsBundles);
  const plan = planBackfill({ historyRows, legacyRefs, existingRecords, entries, letters, ufsHashMap });
  plan.written = 0;
  plan.writeErrors = [];
  plan.diagnostics = {
    historyRows: historyRows.length,
    historyItems: collectHistoryItems(historyRows).length,
    existingCopies: existingRecords.length,
    legacyRefs: refMap ? Object.keys(refMap).length : 0,
    ufsHashKeys: ufsHashMap.size,
    lettersSample: letters ? [...letters.entries()].slice(0, 5).map(([k, v]) => `${k}=>${v}`) : [],
    legacyRefKeys: refMap ? Object.keys(refMap).slice(0, 5) : [],
    // dump 前 3 条完整引用，核实 value/note 是否真是蓝奏云链接+提取码
    legacyRefSamples: refMap
      ? Object.entries(refMap).slice(0, 3).map(([k, list]) => {
        const first = Array.isArray(list) ? list[0] : null;
        return `${k} => ${first?.kind || '?'} | ${String(first?.value || '').slice(0, 60)} | ${String(first?.note || '').slice(0, 30)}`;
      }) : [],
    rowShapes: historyRows.slice(0, 3).map((row) => ({
      run: row?.run,
      at: row?.at,
      itemKeys: Array.isArray(row?.items) ? row.items.length : `not-array(${typeof row?.items})`,
      resultKeys: row?.results && typeof row.results === 'object' ? Object.keys(row.results).length : `not-obj(${typeof row?.results})`,
      firstItem: Array.isArray(row?.items) && row.items[0] ? JSON.stringify(row.items[0]).slice(0, 300) : '',
      firstResult: row?.results && typeof row.results === 'object'
        ? JSON.stringify(Object.entries(row.results)[0]).slice(0, 300) : '',
    })),
  };

  if (!dryRun && plan.records.length) {
    const byTarget = new Map();
    for (const record of plan.records) {
      const list = byTarget.get(record.targetId) || [];
      list.push(record);
      byTarget.set(record.targetId, list);
    }
    const at = Date.now();
    for (const [targetId, records] of byTarget) {
      try {
        await browserIO.appendCopyRecords(connected, {
          targetId, records, runId: `backfill-${at}`, at, host: 'backfill',
        });
        plan.written += records.length;
      } catch (err) {
        plan.writeErrors.push({ targetId, reason: String(err?.message || err) });
      }
    }
  }
  return plan;
}

/** 把报告写到页面（URL 参数触发时用），便于从 DOM 读取。 */
export function showBackfillReport(plan, dryRun) {
  let box = document.getElementById('zb-backfill-report');
  if (!box) {
    box = document.createElement('pre');
    box.id = 'zb-backfill-report';
    box.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:9999;max-width:90vw;max-height:50vh;overflow:auto;background:#fff;color:#111;border:2px solid #c00;padding:8px;font:12px monospace;white-space:pre-wrap;';
    document.body.appendChild(box);
  }
  const error = plan.error ? `\nERROR: ${plan.error}` : '';
  const writeErrors = (plan.writeErrors || []).map((e) => `${e.targetId}: ${e.reason}`).join('; ');
  const text = `[${dryRun ? 'DRY RUN' : 'WRITTEN'}] ${formatReport(plan)}\n写入成功 ${plan.written || 0} 条；写入失败 ${plan.writeErrors?.length || 0} 条${error}${writeErrors ? `\n写入错误: ${writeErrors}` : ''}`;
  box.textContent = text;
  // DOM 快照只暴露交互元素的 title：放一个 button 承载报告全文，便于读取。
  let probe = document.getElementById('zb-backfill-probe');
  if (!probe) {
    probe = document.createElement('button');
    probe.id = 'zb-backfill-probe';
    probe.type = 'button';
    probe.textContent = 'BACKFILL REPORT';
    probe.style.cssText = 'position:fixed;right:8px;bottom:8px;z-index:10000;';
    document.body.appendChild(probe);
  }
  probe.title = text;
  try { document.title = `BACKFILL: 待写${plan.records?.length ?? 0}/跳${plan.skipped?.length ?? 0}/重${plan.duplicates?.length ?? 0}`; } catch { /* ignore */ }
  try { localStorage.setItem('zb-backfill-report', text); } catch { /* ignore */ }
  return box;
}

/**
 * bundle 层次补算 hash：把 UFS 快照里「待补算」的文件节点补上 SHA-256，再整份写回同一份 bundle。
 *
 * 这里只有纯逻辑（解析 / 挑选 / 回填 / 重算 summary / 重建文本）：
 * 读盘、`/api` 请求、进度显示全部由调用方注入，所以能直接单测，也不依赖别的前端模块。
 *
 * 规则（与 docs/archive-to-ufs.md 一致）：
 * - 只挑「没有 hash、也没有 hashError」的文件节点；目录本来不算 hash。
 * - 源文件不在本机（卷不在这台机 / 文件已删）只跳过，不标 hashError——
 *   hashError 是「算过但失败」的结论，换台机器源文件在的时候还该能算。
 * - 写回保持原文件格式：首行 meta，其余一行一个节点；解析不了的行原样保留，不丢数据。
 */

/** 拆一份 bundle（JSONL）。坏行进 nodes 时带 `__raw`，写回时原样吐出去。 */
export function parseBundleText(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  let meta = null;
  let broken = 0;
  const nodes = [];
  let head = true;
  for (const line of lines) {
    if (!line.trim()) continue;
    if (head) {
      head = false;
      try {
        meta = JSON.parse(line);
      } catch {
        return { meta: null, nodes: [], broken: 1 };
      }
      continue;
    }
    try {
      const node = JSON.parse(line);
      if (!node || typeof node !== 'object' || Array.isArray(node)) throw new Error('不是对象');
      nodes.push(node);
    } catch {
      broken += 1;
      nodes.push({ __raw: line });
    }
  }
  return { meta, nodes, broken };
}

/** 待补算的文件节点：没有 hash、也没有 hashError。hashError 的默认不重试。 */
export function pendingHashNodes(nodes) {
  return (Array.isArray(nodes) ? nodes : []).filter((node) => (
    node && !node.__raw && node.type === 'file' && !node.hash && !node.hashError
  ));
}

/**
 * 补 hash 只改 hash 与计数，不动文件数量与体积：dirs/files/size 沿用原 summary，
 * hashPending / hashFailed / partial 按当前节点重算（口径同 ufs-store 的 makeBundle）。
 */
export function recountSummary(meta, nodes) {
  const prev = meta?.summary && typeof meta.summary === 'object' ? meta.summary : {};
  const rootId = String(meta?.rootNodeId || '');
  let failed = 0;
  let pending = 0;
  let partial = false;
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (!node || node.__raw || node.type !== 'file') continue;
    if (rootId && String(node.id || '') === rootId) continue;
    if (node.hashError) failed += 1;
    else if (!node.hash) pending += 1;
    if (node.hashError || node.partial) partial = true;
  }
  return {
    ...prev,
    partial: Boolean(prev.partial) || partial,
    hashFailed: failed,
    hashPending: pending,
  };
}

/** 重建 bundle 文本：meta 一行 + 节点各一行，坏行原样。 */
export function buildBundleText(meta, nodes) {
  const lines = [JSON.stringify(meta)];
  for (const node of Array.isArray(nodes) ? nodes : []) {
    lines.push(node && typeof node.__raw === 'string' ? node.__raw : JSON.stringify(node));
  }
  return `${lines.join('\n')}\n`;
}

/**
 * 逐项补算并原地回填 nodes。
 *
 * @param {object} opts
 * @param {object} opts.meta        bundle 首行（只读，用来算 summary）
 * @param {Array}  opts.nodes       原样节点数组（会被原地改写 hash / hashError）
 * @param {(node: object) => string|null} opts.resolve  节点 → 本机绝对路径；解析不出返回 null
 * @param {(paths: string[]) => Promise<{results?: Array}>} [opts.allow] 批量放行（服务重启后白名单是空的）
 * @param {(path: string) => Promise<{hash?: string}>} opts.hashLocal   算单个文件的 hash
 * @param {(progress: object) => void} [opts.onProgress]
 * @returns {Promise<{summary: object, nodes: Array, written: number, failed: Array, skipped: Array, total: number}>}
 *          `nodes` 就是传进来的那一份（原地改过 hash 的），调用方写回时用它，别重新造列表。
 */
export async function backfillBundleHashes({
  meta, nodes, resolve, allow, hashLocal, onProgress,
} = {}) {
  const list = Array.isArray(nodes) ? nodes : [];
  const skipped = [];
  const todo = [];
  for (const node of pendingHashNodes(list)) {
    const localPath = typeof resolve === 'function' ? resolve(node) : null;
    if (!localPath) {
      // 卷不在这台机器上：另一台机的快照在这里补不了，跳过而不是判失败。
      skipped.push({ rel: String(node.rel || ''), reason: '本机没有这个卷' });
      continue;
    }
    todo.push({ node, localPath });
  }

  const allowed = new Set();
  const total = todo.length;
  if (total && typeof allow === 'function') {
    // 放行按 500 一批（服务端 BATCH_JSON_LIMIT）。不存在的路径 allow 会回 ok:false，
    // 那正好是「源文件已删」——跳过，不写成 hashError。
    const CHUNK = 500;
    for (let start = 0; start < todo.length; start += CHUNK) {
      const group = todo.slice(start, start + CHUNK);
      const res = await Promise.resolve()
        .then(() => allow(group.map((item) => item.localPath)))
        .catch(() => null);
      if (!res) {
        // 整批放行失败不能拦着：后面 hashLocal 自己会报具体原因。
        for (const item of group) allowed.add(item.localPath.toLowerCase());
        continue;
      }
      for (const row of res.results || []) {
        const key = String(row?.path || '').toLowerCase();
        if (row?.ok) allowed.add(key);
        else skipped.push({ rel: '', path: String(row?.path || ''), reason: String(row?.reason || '源文件不可访问') });
      }
    }
  } else {
    for (const item of todo) allowed.add(item.localPath.toLowerCase());
  }

  let written = 0;
  const failed = [];
  for (let index = 0; index < todo.length; index += 1) {
    const item = todo[index];
    if (typeof onProgress === 'function') onProgress({ index: index + 1, total, node: item.node });
    if (!allowed.has(item.localPath.toLowerCase())) continue;
    try {
      const out = await hashLocal(item.localPath);
      const hash = typeof out?.hash === 'string' ? out.hash : '';
      if (!hash) throw new Error('服务端没有返回 hash');
      item.node.hash = hash;
      delete item.node.hashError;
      written += 1;
    } catch (err) {
      // 真的算不出来（权限 / 读盘失败）：写进节点，读端显示「hash 失败」。
      item.node.hashError = String(err?.message || err).slice(0, 200);
      failed.push({ rel: String(item.node.rel || ''), error: item.node.hashError });
    }
  }

  return { summary: recountSummary(meta, list), nodes: list, written, failed, skipped, total };
}

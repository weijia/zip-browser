// 「待发布」清单的纯函数：把预检行按 bundle → 子目录 → 文件摆成树。
// 只做形状整理，不碰 IO、不读账本，便于 node:test 直接引入。

/** 行的唯一键：文件 × 目标。同一文件发到两个网盘就是两行。 */
export function queueRowKey(row) {
  return `${row?.bundleId || ''}|${row?.rel || ''}|${row?.targetId || ''}`;
}

/** 能不能被「发布」选中：只有要写、要覆盖、要补算 hash 的行才算可发布。 */
export const PUBLISHABLE_STATUS = new Set(['write', 'update', 'pending-hash']);

export function isPublishable(row) {
  return PUBLISHABLE_STATUS.has(String(row?.status || ''));
}

/**
 * 摆树：bundle 一层，bundle 内按 rel 的真实目录层级逐段展开，文件是叶子。
 * 目录节点带 count / bytes，用来在组级别显示「这棵树多大」。
 */
export function buildQueueTree(rows = []) {
  const bundles = new Map();
  for (const row of rows) {
    const bundleId = String(row?.bundleId || '');
    if (!bundles.has(bundleId)) {
      bundles.set(bundleId, {
        kind: 'bundle',
        id: bundleId,
        name: String(row?.bundleName || bundleId),
        count: 0,
        bytes: 0,
        publishable: 0,
        children: new Map(),
        // 单文件 bundle 的 rel 是空串，文件直接挂在 bundle 底下，没有目录层。
        files: [],
      });
    }
    const node = bundles.get(bundleId);
    const size = Number(row?.size) || 0;
    node.count += 1;
    node.bytes += size;
    if (isPublishable(row)) node.publishable += 1;

    const segments = String(row?.rel || '').split('/').filter(Boolean);
    const name = segments.pop() || String(row?.name || bundleId);
    let cursor = node;
    let path = '';
    for (const segment of segments) {
      path = path ? `${path}/${segment}` : segment;
      if (!cursor.children.has(segment)) {
        cursor.children.set(segment, {
          kind: 'dir',
          name: segment,
          path,
          bundleId,
          count: 0,
          bytes: 0,
          publishable: 0,
          children: new Map(),
          files: [],
        });
      }
      cursor = cursor.children.get(segment);
      cursor.count += 1;
      cursor.bytes += size;
      if (isPublishable(row)) cursor.publishable += 1;
    }
    cursor.files.push({ kind: 'file', name, rel: String(row?.rel || ''), row });
  }
  return [...bundles.values()].map(freezeNode);
}

/** Map → 排序数组：目录在前、文件在后，各自按名字排，输出稳定便于测试。 */
function freezeNode(node) {
  if (node.kind === 'file') return node;
  const dirs = [...node.children.values()].map(freezeNode)
    .sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  const files = [...(node.files || [])]
    .sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  return { ...node, children: dirs, files };
}

/** 收集一棵子树里所有可发布行的键（组级别发布用）。 */
export function collectQueueKeys(node, out = new Set()) {
  if (!node) return out;
  if (node.kind === 'file') {
    if (isPublishable(node.row)) out.add(queueRowKey(node.row));
    return out;
  }
  for (const dir of node.children || []) collectQueueKeys(dir, out);
  for (const file of node.files || []) collectQueueKeys(file, out);
  return out;
}

/** 树上的汇总：多少个文件、多大、多少条可发布。 */
export function summarizeQueue(tree = []) {
  const out = { bundles: tree.length, files: 0, bytes: 0, publishable: 0 };
  for (const bundle of tree) {
    out.files += bundle.count;
    out.bytes += bundle.bytes;
    out.publishable += bundle.publishable;
  }
  return out;
}

/**
 * 一行的落点目录：`2026/<bundleKey>/`（只到目录，不带文件名）。
 * destRel 的形状是 `2026/<bundleKey>/<rel>`；单文件 bundle 的 rel 为空，
 * 落点目录仍是那两段，所以这里只取前两段，不依赖 rel。
 */
export function destDirOf(row) {
  const parts = String(row?.destRel || '').split('/').filter(Boolean);
  if (parts.length >= 2) return `${parts[0]}/${parts[1]}/`;
  if (parts.length === 1) return `${parts[0]}/`;
  return '';
}

/**
 * 「发布落点」看板：按目标网盘把可发布的行收拢成「写到哪个目录、多少条、多大」。
 * 只统计可发布的行——已记账/冲突/不可发布的不落盘，列出来只会误导。
 */
export function buildQueueDestinations(rows = []) {
  const targets = new Map();
  for (const row of rows) {
    if (!isPublishable(row)) continue;
    const targetId = String(row?.targetId || '');
    if (!targets.has(targetId)) {
      targets.set(targetId, {
        targetId,
        targetName: String(row?.targetName || targetId),
        dirs: new Map(),
        files: 0,
        bytes: 0,
      });
    }
    const node = targets.get(targetId);
    const size = Number(row?.size) || 0;
    node.files += 1;
    node.bytes += size;
    const dir = destDirOf(row);
    if (!node.dirs.has(dir)) node.dirs.set(dir, { dir, files: 0, bytes: 0 });
    const slot = node.dirs.get(dir);
    slot.files += 1;
    slot.bytes += size;
  }
  return [...targets.values()]
    .map((node) => ({
      ...node,
      dirs: [...node.dirs.values()].sort((a, b) => a.dir.localeCompare(b.dir, 'zh')),
    }))
    .sort((a, b) => a.targetName.localeCompare(b.targetName, 'zh'));
}

/** 从行里取出「文件级」过滤器：`bundleId|rel` 的集合。 */
export function filesFilterOfKeys(keys = new Set()) {
  const set = new Set();
  for (const key of keys) {
    const text = String(key || '');
    const cut = text.lastIndexOf('|');
    if (cut > 0) set.add(text.slice(0, cut));
  }
  return set;
}

/** 从行里取出「目标级」过滤器。 */
export function targetsFilterOfKeys(keys = new Set()) {
  const set = new Set();
  for (const key of keys) {
    const text = String(key || '');
    const cut = text.lastIndexOf('|');
    if (cut > 0) set.add(text.slice(cut + 1));
  }
  return set;
}
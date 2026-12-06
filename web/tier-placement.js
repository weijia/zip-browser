// 磁盘放置器：容量与水位、按剩余空间选盘、再平衡计划。
//
// 与 tier-model 同样的约束：纯函数，无 DOM / 无 fs / 无网络，浏览器与 Node 共用。
// 这里不 import tier-model（模型要 import 这里），凡是需要「盘属于哪层」「两块卷是不是
// 同一块物理盘」的判断，都由调用方以函数形式传进来，避免循环依赖。

export const DEFAULT_MAX_PERCENT = 0.9;
export const DEFAULT_KEEP_FREE_BYTES = 0;
export const DEFAULT_WEIGHT = 1;

function num(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function str(value) {
  return value == null ? '' : String(value);
}

function bareId(diskId) {
  const id = str(diskId);
  return id.startsWith('vol:') ? id.slice(4) : id;
}

export function formatSize(bytes) {
  const value = num(bytes, 0);
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GiB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(0)} KiB`;
  return `${value} B`;
}

/**
 * 盘级放置策略：配置 `disks[diskId]` 上的覆盖 → 全局默认。
 * maxPercent 用 0–1 的小数（0.9 = 90%），和 hostinfo 的 usedPercent 口径一致。
 */
export function placementPolicy(diskId, config) {
  const id = str(diskId);
  const props = config?.disks?.get?.(id) || config?.disks?.get?.(bareId(id)) || null;
  const rawPercent = props?.maxPercent == null ? null : num(props.maxPercent, DEFAULT_MAX_PERCENT);
  const maxPercent = rawPercent == null ? DEFAULT_MAX_PERCENT : Math.min(1, Math.max(0.1, rawPercent));
  return {
    maxPercent,
    keepFreeBytes: Math.max(0, num(props?.keepFreeBytes, DEFAULT_KEEP_FREE_BYTES)),
    weight: Math.max(0.01, num(props?.weight, DEFAULT_WEIGHT)),
  };
}

/**
 * 一块卷的容量现状。
 * `letterByVolume` 是 `Map<volumeId, 'D'>`，`volumeUsage` 是 hostinfo 的 `{ D: {sizeBytes, freeBytes, usedPercent} }`。
 * 拿不到遥测时三项都是 null —— 调用方据此走「未知容量」分支，不用 0 冒充。
 */
export function capacityOf(diskId, { letterByVolume, volumeUsage } = {}) {
  const bare = bareId(diskId);
  const letter = letterByVolume?.get?.(bare) || letterByVolume?.get?.(str(diskId)) || '';
  const row = letter ? (volumeUsage?.[letter] || volumeUsage?.[`${letter}:`]) : null;
  const sizeBytes = row?.sizeBytes == null ? null : num(row.sizeBytes, NaN);
  const freeBytes = row?.freeBytes == null ? null : num(row.freeBytes, NaN);
  const size = Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : null;
  const free = Number.isFinite(freeBytes) ? freeBytes : null;
  let usedPercent = null;
  if (row?.usedPercent != null && Number.isFinite(Number(row.usedPercent))) usedPercent = Number(row.usedPercent);
  else if (size && free != null) usedPercent = 1 - free / size;
  return {
    diskId: str(diskId),
    letter,
    sizeBytes: size,
    freeBytes: free,
    usedPercent,
  };
}

/**
 * 单块盘能不能再接下 `needBytes`。
 *
 * 三种结果：
 * - 能放：ok=true，score 越高越优先（写完的剩余比例 × 权重）；
 * - 勉强能放（soft=true）：放得下，但写完越过 maxPercent / 低于 keepFreeBytes。
 *   这种盘**只在同层没有更合适的盘时才用**，并且必须把原因说出来——
 *   否则「所有盘都超水位」会被当成「整个层不可用」，用户一个文件都搬不动；
 * - 放不下（ok=false, soft=false）：字节层面就装不下。
 * 没有容量遥测时按 soft 处理（ok=true, unknown=true, score:-1）：排在最后，但不判死。
 */
export function assessDisk({ diskId, capacity, needBytes = 0, policy } = {}) {
  const p = policy || { maxPercent: DEFAULT_MAX_PERCENT, keepFreeBytes: DEFAULT_KEEP_FREE_BYTES, weight: DEFAULT_WEIGHT };
  const need = Math.max(0, num(needBytes, 0));
  const size = capacity?.sizeBytes ?? null;
  const free = capacity?.freeBytes ?? null;
  if (size == null || free == null) {
    return {
      diskId: str(diskId),
      ok: true,
      soft: false,
      unknown: true,
      score: -1,
      reason: '没有容量遥测，按最后选择',
      usedPercentAfter: null,
      freeBytesAfter: null,
      capacity,
      policy: p,
    };
  }
  const freeAfter = free - need;
  const usedAfter = 1 - freeAfter / size;
  const limitText = `${(p.maxPercent * 100).toFixed(0)}%`;
  const base = {
    diskId: str(diskId),
    unknown: false,
    usedPercentAfter: usedAfter,
    freeBytesAfter: freeAfter,
    capacity,
    policy: p,
  };
  if (freeAfter < 0) {
    return {
      ...base,
      ok: false,
      soft: false,
      score: -3,
      reason: `放不下：剩 ${formatSize(free)}，需要 ${formatSize(need)}`,
    };
  }
  if (usedAfter > p.maxPercent + 1e-9) {
    return {
      ...base,
      ok: false,
      soft: true,
      score: -(usedAfter - p.maxPercent),
      reason: `写完 ${(usedAfter * 100).toFixed(1)}%，越过上限 ${limitText}（剩 ${formatSize(free)}，需 ${formatSize(need)}）`,
    };
  }
  if (freeAfter < p.keepFreeBytes) {
    return {
      ...base,
      ok: false,
      soft: true,
      score: -(usedAfter - p.maxPercent) - 0.01,
      reason: `写完只剩 ${formatSize(freeAfter)}，低于保留水位 ${formatSize(p.keepFreeBytes)}`,
    };
  }
  // 分 = 写完的剩余比例（越大越好）× 权重；同分再按容量大的优先（see rankDisks）。
  return {
    ...base,
    ok: true,
    soft: false,
    score: Math.max(0, 1 - usedAfter) * (p.weight || 1),
    reason: `写完剩 ${formatSize(freeAfter)}（${(usedAfter * 100).toFixed(1)}%）`,
  };
}

/**
 * 给一组候选盘打分排序：能放的在前，按「写完剩余比例 × 权重」降序，
 * 同分先看剩余字节、再看容量；不能放的留在后面，带上原因供页面解释。
 *
 * 全部没有遥测时保持传入顺序（score 都是 -1），也就是不改变原有行为。
 */
export function rankDisks(disks, ctx = {}) {
  const list = Array.isArray(disks) ? disks : [];
  const { needBytes = 0, capacity, policyOf, letterByVolume, volumeUsage } = ctx;
  const rows = list.map((diskId, index) => {
    const cap = capacity || capacityOf(diskId, { letterByVolume, volumeUsage });
    const policy = typeof policyOf === 'function' ? policyOf(diskId) : ctx.policy;
    const row = assessDisk({ diskId, capacity: cap, needBytes, policy });
    // 0 = 正常可选，1 = 勉强能放（超水位），2 = 放不下
    const rank = row.ok ? 0 : (row.soft ? 1 : 2);
    return { ...row, index, rank };
  });
  rows.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (b.score !== a.score) return b.score - a.score;
    const freeA = a.capacity?.freeBytes ?? -1;
    const freeB = b.capacity?.freeBytes ?? -1;
    if (freeB !== freeA) return freeB - freeA;
    const sizeA = a.capacity?.sizeBytes ?? -1;
    const sizeB = b.capacity?.sizeBytes ?? -1;
    if (sizeB !== sizeA) return sizeB - sizeA;
    return a.index - b.index;
  });
  return rows;
}

/**
 * 从候选里挑一块盘。`pickPlacement` 与 `rankDisks` 的区别只在返回值形状：
 * 正常能放 → 直接选；只剩「超水位但放得下」→ 选它，并把 `soft` 带给调用方去提示；
 * 连放都放不下 → 给出最接近能放下那条原因，而不是一句「没有可用盘」。
 */
export function pickPlacement(disks, ctx = {}) {
  const ranked = rankDisks(disks, ctx);
  const best = ranked.find((row) => row.ok) || null;
  if (best) return { diskId: best.diskId, reason: best.reason, ranked, assessment: best, soft: false };
  const fallback = ranked.find((row) => row.soft) || null;
  if (fallback) {
    return {
      diskId: fallback.diskId,
      reason: `没有更合适的盘，只能落 ${fallback.diskId}：${fallback.reason}`,
      ranked,
      assessment: fallback,
      soft: true,
    };
  }
  const first = ranked[0] || null;
  return {
    diskId: '',
    reason: first?.reason || '这一层没有登记任何盘',
    ranked,
    assessment: first,
    soft: false,
  };
}

/** 落点相对路径的所在目录（`Archive/2026/vol_x/a/b.bin` → `Archive/2026/vol_x/a`）。 */
export function dirOfPath(remotePath) {
  const value = str(remotePath).replace(/\\/g, '/');
  const index = value.lastIndexOf('/');
  return index > 0 ? value.slice(0, index) : '';
}

/**
 * 把一份盘上的记录收成「目录单位」：每个目录带着它整棵子树里的文件，按体积降序。
 *
 * 搬东西的单位是目录而不是文件——只搬走一个目录里的两三个文件、把剩下的留在满盘上，
 * 既不好解释也难复核；能整棵搬就整棵搬，搬不下才往下一层拆（调用方按体积降序试）。
 */
/**
 * 目录单位的最低层：`<层>/<年>/vol_<卷>`。
 *
 * 再往上滚就等于「把整层从这块盘搬走」，既不现实也没法解释；所以滚到这一层就停，
 * 把「这块盘上这一卷的全部落点」当成最大的一个单位。
 */
const UNIT_ROOT_SEGMENTS = 3;

function dirUnits(records) {
  const dirs = new Set();
  for (const record of records) {
    const segments = dirOfPath(record.remotePath).split('/').filter(Boolean);
    const floor = Math.min(UNIT_ROOT_SEGMENTS, segments.length);
    for (let depth = segments.length; depth >= floor; depth -= 1) {
      dirs.add(segments.slice(0, depth).join('/'));
    }
  }
  const units = [];
  for (const dir of dirs) {
    if (!dir) continue;
    const prefix = `${dir}/`;
    const files = records.filter((record) => str(record.remotePath).replace(/\\/g, '/').startsWith(prefix));
    if (!files.length) continue;
    const totalBytes = files.reduce((sum, record) => sum + num(record.size, 0), 0);
    units.push({ dir, files, totalBytes, depth: dir.split('/').length });
  }
  // 体积大的先试：父目录一定比子目录大，所以「能整棵就整棵」自然排在前面。
  units.sort((a, b) => (b.totalBytes - a.totalBytes) || a.dir.localeCompare(b.dir));
  return units;
}

/**
 * 再平衡计划：把超水位的盘上的副本，搬到同层里「放得下、又不破坏冗余」的盘上。
 *
 * 约束（每一条都对应一次真实事故）：
 * 1. 只搬 active 记录，且只搬「这块盘上确实还有别的落点能接」的；
 * 2. 目标盘不能是源盘本身，也不能和源盘同一块物理盘（那样腾不出空间）；
 * 3. 目标盘上不能已经有同一个文件的另一份（否则搬过去等于把两份挤在一块盘上）；
 * 4. 目标盘写入后不能越过它的水位（含本次计划里已经预定的字节）。
 *
 * 单位是目录：一个 move 带上整个目录（含子树）的文件清单，能整棵搬就整棵搬；
 * 整棵放不下时才会拆到子目录，绝不在同一目录里只挑几个文件搬走。
 *
 * 只出计划，不执行；执行方（tier-actions）必须先复制校验、再删旧，顺序不能反。
 */
export function planRebalance({
  devices = [],
  // 没登记在任何层里的盘：有水位、可能还压着副本，但不属于任何 tier。
  // 它们搬不了（没有「同层别的盘」可去），却必须出现在 over 里——
  // 否则一块 95% 的盘会从「磁盘均衡」里彻底消失，用户只看到它在「卷」表里静静躺着。
  unassigned = [],
  records = [],
  policyOf,
  tierOf,
  physicalKeyOf,
  letterByVolume,
  volumeUsage,
  maxMoves = 40,
  overBandPercent = 0,
} = {}) {
  const policy = typeof policyOf === 'function' ? policyOf : () => placementPolicy('');
  const tier = typeof tierOf === 'function' ? tierOf : () => null;
  const physical = typeof physicalKeyOf === 'function' ? physicalKeyOf : () => '';

  const devicesByTier = new Map();
  for (const device of devices) {
    const tierId = tier(device.diskId) || '';
    if (!devicesByTier.has(tierId)) devicesByTier.set(tierId, []);
    devicesByTier.get(tierId).push(device);
  }

  const active = records.filter((record) => record?.status === 'active' && record.targetId && record.remotePath);
  const byFileKey = new Map();
  for (const record of active) {
    if (!byFileKey.has(record.fileKey)) byFileKey.set(record.fileKey, []);
    byFileKey.get(record.fileKey).push(record);
  }

  const over = [];
  for (const device of devices) {
    const usedPercent = device.usedPercent == null ? null : num(device.usedPercent, NaN);
    if (!Number.isFinite(usedPercent)) continue;
    const p = policy(device.diskId);
    const limitPercent = p.maxPercent * 100;
    if (usedPercent < limitPercent - overBandPercent) continue;
    const sizeBytes = num(device.sizeBytes, 0);
    const needBytes = Math.max(0, Math.round(((usedPercent - limitPercent) / 100) * sizeBytes));
    over.push({
      diskId: str(device.diskId),
      letter: str(device.letter),
      tier: tier(device.diskId) || '',
      usedPercent,
      limitPercent,
      sizeBytes,
      freeBytes: device.freeBytes ?? null,
      needBytes,
    });
  }
  // 没登记进任何层的盘：单独算一行，明确写「不属于任何层」，而不是默默省略。
  for (const device of unassigned) {
    const usedPercent = device.usedPercent == null ? null : num(device.usedPercent, NaN);
    if (!Number.isFinite(usedPercent)) continue;
    const p = policy(device.diskId);
    const limitPercent = p.maxPercent * 100;
    if (usedPercent < limitPercent - overBandPercent) continue;
    if (over.some((row) => row.diskId === device.diskId)) continue;
    const sizeBytes = num(device.sizeBytes, 0);
    const held = active.filter((record) => bareId(record.targetId).toLowerCase() === bareId(device.diskId).toLowerCase());
    over.push({
      diskId: str(device.diskId),
      letter: str(device.letter),
      tier: '',
      unassigned: true,
      usedPercent,
      limitPercent,
      sizeBytes,
      freeBytes: device.freeBytes ?? null,
      needBytes: Math.max(0, Math.round(((usedPercent - limitPercent) / 100) * sizeBytes)),
      // 这块盘上还压着多少副本：搬不动也得让人知道「腾不出空间是因为这里有东西」。
      heldFiles: held.length,
      heldBytes: held.reduce((sum, record) => sum + num(record.size, 0), 0),
      plannedBytes: 0,
      plannedDirs: 0,
      plannedFiles: 0,
      heldUnits: dirUnits(held),
    });
  }
  over.sort((a, b) => (b.usedPercent - b.limitPercent) - (a.usedPercent - a.limitPercent));

  const reserved = new Map();
  const moves = [];
  const fileRow = (record) => ({
    fileKey: record.fileKey,
    remotePath: record.remotePath,
    name: record.remoteName || str(record.fileKey).split('/').pop() || '',
    size: num(record.size, 0),
    contentHash: record.contentHash || '',
  });
  for (const source of over) {
    // 没有层归属的盘没有「同层别的盘」可去，硬算会把它搬到同样没归属的盘上，等于没搬。
    // 但上面压着的副本得能一键撤，否则用户只能自己去资源管理器删（账还对不上）。
    if (source.unassigned) {
      // 只撤不搬：一个目录整棵撤一次就够，别把父目录和子目录都列成「要撤的目录」。
      // 保留最上层那个（没人再包含它），整棵撤下去；子目录不再单独列。
      const all = source.heldUnits || [];
      const units = all.filter((unit) => !all.some((other) => other !== unit && unit.dir.startsWith(`${other.dir}/`)));
      for (const unit of units) {
        moves.push({
          dirRel: unit.dir,
          dropOnly: true,
          tier: '',
          fromDiskId: source.diskId,
          fromLetter: source.letter,
          toDiskId: '',
          toLetter: '',
          files: unit.files.map(fileRow),
          count: unit.files.length,
          totalBytes: unit.totalBytes,
          size: unit.totalBytes,
          reason: '这块盘没有层归属，只能撤',
        });
      }
      source.plannedBytes = 0;
      source.plannedDirs = units.length;
      source.plannedFiles = source.heldFiles;
      continue;
    }
    const sourceKey = physical(source.diskId);
    const candidates = (devicesByTier.get(source.tier) || [])
      .filter((device) => device.diskId !== source.diskId)
      .filter((device) => {
        const key = physical(device.diskId);
        return !key || key !== sourceKey;
      });
    source.needBytes = source.needBytes || 0;
    if (!candidates.length) {
      source.plannedBytes = 0;
      source.plannedDirs = 0;
      source.plannedFiles = 0;
      continue;
    }

    const own = active.filter((record) => record.targetId === source.diskId);
    const units = dirUnits(own);
    const taken = new Set();
    let freed = 0;
    let dirCount = 0;
    let fileCount = 0;

    const chooseTarget = (unit) => {
      const holders = new Set();
      for (const record of unit.files) {
        for (const item of byFileKey.get(record.fileKey) || []) holders.add(item.targetId);
      }
      const ranked = rankDisks(
        candidates.filter((device) => !holders.has(device.diskId)).map((device) => device.diskId),
        {
          needBytes: unit.totalBytes,
          letterByVolume,
          volumeUsage,
          policyOf: (diskId) => policy(diskId),
        },
      );
      // 把本次计划里已经预定出去的字节算进去，避免同一次计划把一块盘又排满。
      return ranked.find((row) => {
        if (!row.ok) return false;
        const cap = row.capacity;
        if (cap?.freeBytes == null) return true;
        const extra = reserved.get(row.diskId) || 0;
        const freeAfter = cap.freeBytes - extra - unit.totalBytes;
        const usedAfter = cap.sizeBytes ? 1 - freeAfter / cap.sizeBytes : 1;
        return freeAfter >= (row.policy?.keepFreeBytes || 0) && usedAfter <= (row.policy?.maxPercent ?? DEFAULT_MAX_PERCENT) + 1e-9;
      }) || null;
    };

    for (const unit of units) {
      if (freed >= source.needBytes) break;
      if (dirCount >= maxMoves) break;
      // 子树里已经有文件被别的单位带走 → 这个目录就不完整了，整棵搬会漏件，跳过。
      if (unit.files.some((record) => taken.has(record))) continue;
      const target = chooseTarget(unit);
      if (!target) continue;
      reserved.set(target.diskId, (reserved.get(target.diskId) || 0) + unit.totalBytes);
      for (const record of unit.files) taken.add(record);
      freed += unit.totalBytes;
      dirCount += 1;
      fileCount += unit.files.length;
      moves.push({
        dirRel: unit.dir,
        tier: source.tier,
        fromDiskId: source.diskId,
        fromLetter: source.letter,
        toDiskId: target.diskId,
        toLetter: target.capacity?.letter || '',
        files: unit.files.map(fileRow),
        count: unit.files.length,
        totalBytes: unit.totalBytes,
        size: unit.totalBytes,
        reason: `搬到 ${target.capacity?.letter || target.diskId}：${target.reason}`,
      });
    }
    source.plannedBytes = freed;
    source.plannedDirs = dirCount;
    source.plannedFiles = fileCount;
  }

  return {
    over,
    moves,
    totalBytes: moves.reduce((sum, move) => sum + num(move.totalBytes, 0), 0),
    totalFiles: moves.reduce((sum, move) => sum + num(move.count, 0), 0),
  };
}

function letterOf(letter) {
  return str(letter).replace(/:$/, '').toUpperCase();
}

function absOfDir(letter, dirRel, root) {
  const drive = letterOf(letter);
  const rel = str(dirRel).replace(/\\/g, '/');
  if (!drive || !rel) return '';
  return `${drive}:\\${root}\\${rel.split('/').join('\\')}`;
}

/**
 * 一条搬迁计划的可读明细，用在「搬这个目录 / 撤这个目录」点下去的那一问里。
 *
 * 只写「用户此刻要确认的东西」：搬的话是两头绝对路径；撤（或没有落点）只有被删的那一头。
 * 文件名按目录内的相对路径列出（多数情况下一目了然），超过 maxFiles 就截断，
 * 免得一个上千份的目录把确认框撑成一屏代码。
 *
 * asDrop：同一份计划既可能被「搬」也可能被「撤」，撤的时候必须只看被删的那一头——
 * 不然弹窗里会出现一个其实不会被用到的落点（计划里有目标盘，但这次只撤）。
 */
export function describeMove(move = {}, { maxFiles = 8, root = 'ufs', asDrop = false } = {}) {
  const dirRel = str(move.dirRel).replace(/\\/g, '/');
  const name = dirRel.split('/').pop() || dirRel;
  const fromAbs = absOfDir(move.fromLetter, dirRel, root);
  const toAbs = absOfDir(move.toLetter, dirRel, root);
  const files = Array.isArray(move.files) ? move.files : [];
  const bytes = num(move.totalBytes ?? move.size, files.reduce((sum, file) => sum + num(file?.size, 0), 0));
  const dropOnly = asDrop || Boolean(move.dropOnly) || !toAbs;

  const lines = [];
  if (dropOnly) {
    lines.push(`${name}（${files.length} 份 · ${formatSize(bytes)}）只撤，不找新落点`);
    if (fromAbs) lines.push(`删：${fromAbs}`);
  } else {
    lines.push(`${name}（${files.length} 份 · ${formatSize(bytes)}）`);
    if (fromAbs) lines.push(`从：${fromAbs}`);
    lines.push(`到：${toAbs}`);
  }
  const inner = (file) => {
    const path = str(file?.remotePath).replace(/\\/g, '/');
    const rel = path.startsWith(`${dirRel}/`) ? path.slice(dirRel.length + 1) : str(file?.name);
    return rel.split('/').join('\\');
  };
  for (const file of files.slice(0, Math.max(0, num(maxFiles, 0)))) {
    lines.push(`  · ${inner(file)}  ${formatSize(file?.size)}`);
  }
  if (files.length > maxFiles) lines.push(`  …还有 ${files.length - maxFiles} 份`);
  return lines.join('\n');
}

/** 一个目录一行：盘级「搬这 N 个目录 / 只撤这 N 个目录」的确认框用。 */
export function moveSummaryLine(move = {}, { asDrop = false } = {}) {
  const dirRel = str(move.dirRel).replace(/\\/g, '/');
  const files = Array.isArray(move.files) ? move.files : [];
  const bytes = num(move.totalBytes ?? move.size, files.reduce((sum, file) => sum + num(file?.size, 0), 0));
  const from = letterOf(move.fromLetter);
  const to = letterOf(move.toLetter);
  const where = asDrop || move.dropOnly || !to ? `${from || '?'}: 上只撤` : `${from || '?'}: → ${to}:`;
  return `· ${dirRel || '（没有目录）'}　${files.length} 份 · ${formatSize(bytes)}　${where}`;
}

export function describeMoves(moves = [], { maxDirs = 6, asDrop = false } = {}) {
  const list = Array.isArray(moves) ? moves : [];
  const limit = Math.max(0, num(maxDirs, 0));
  const lines = list.slice(0, limit).map((move) => moveSummaryLine(move, { asDrop }));
  if (list.length > limit) lines.push(`…还有 ${list.length - limit} 个目录`);
  return lines.join('\n');
}
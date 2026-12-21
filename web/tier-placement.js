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
export function capacityOf(diskId, { letterByVolume, volumeUsage, netCapacity } = {}) {
  const id = str(diskId);
  if (id.startsWith('net:')) {
    return netCapacity?.get?.(id) || {
      diskId: id,
      letter: '',
      sizeBytes: null,
      freeBytes: null,
      usedPercent: null,
    };
  }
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
  const { needBytes = 0, capacity, policyOf, letterByVolume, volumeUsage, netCapacity } = ctx;
  const rows = list.map((diskId, index) => {
    const cap = capacity || capacityOf(diskId, { letterByVolume, volumeUsage, netCapacity });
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
      // 网盘可以进层位、参与容量评估，但再平衡执行器只会写本机盘；
      // 目标必须有盘符，否则计划会生成“挪到空盘符”的假动作。
      .filter((device) => device.movable !== false && str(device.letter))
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

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

/**
 * 冗余副本：同一份内容在某一层上的份数，超过了规则要求的份数。
 *
 * 只算「多出来的」，不算「不够的」——不够是 `diffSpec` 的 `write` 队列，两件事不能混在一个块里，
 * 否则「搬」和「删」会挨着出现在同一屏，点错一次的代价完全不同。
 *
 * 四条硬约束（每条都对应一次真实数据）：
 * 1. **先核对存在性，再排序。** 账上写着 G: 有一份、盘上其实没有，这是常态；
 *    若先按「不同物理盘优先」排序，幽灵恰好是唯一落在另一块物理盘上的那份，会被优先保留，
 *    真副本反被判成多余。所以只有 `present` 的才进排序，`ghost` / `unknown` 只计数不参与。
 * 2. **原版算份额，但永不进可撤集合。** 源盘上的原版算它自己那一层的一份，
 *    顶不了别的层；`want` 里没有这一层时它只是账面超额，`droppable` 恒为 0。
 * 3. **份数够但不够散 ≠ 冗余。** 要求异地却不满足时标 `thin`，`droppable` 也归零——撤只会更薄。
 * 4. **总账夹取：撤完不能低于规则要求的副本份数。** 每层独立算超额只是候选，
 *    真正能撤几份还要看总账：`want` 记的是副本份数（原版不算），别层欠着的部分要先留给「挪」。
 *    3 份全挤在 Archive、规则要 Cold×1 + Archive×1 时只能撤 1；2 份全在 Archive 时一份都不能撤。
 *
 * 纯函数：不读盘、不写盘。存在性由调用方（已按目录 `list` 过一遍的对账结果）以
 * `existence: Map<recordId, 'present' | 'ghost' | 'unknown'>` 传入；不传时一律按 `unknown`，
 * 也就是「只算得出来多少份，一份都不许撤」。
 */
export function planRedundancy({
  diffs = [],
  existence = null,
  sourceExistence = null,
  physicalKeyOf = () => '',
  letterOf: letterOfDisk = () => '',
  onlineOf = () => null,
  freeRatioOf = () => null,
  tierDisksOf = () => [],
} = {}) {
  const phys = (diskId) => str(physicalKeyOf(diskId));
  const stateOf = (item) => {
    if (item.source) return 'present';
    const id = str(item.record?.id);
    if (!id) return 'unknown';
    if (!(existence instanceof Map)) return 'unknown';
    return existence.get(id) || 'unknown';
  };

  const rows = [];
  const spreadRows = [];
  const skipped = [];
  // 原版该退役：标签要的是别的层，原版所在层一份都不要，而要求层都已达标。
  const retireRows = [];
  // 「原版本该退役、却没被列出来」的那些：判定链上有五道闸门，任何一道不过都被静默吞掉，
  // 页面上就只剩「看不到」。这里把每一条卡在哪一道记下来，界面上直接摊开，
  // 否则只能靠猜是缺 hash 还是某层没凑够。`want-not-zero` 不进来——原版本来就该留在原层，
  // 那占绝大多数，列出来只会淹掉真正的问题，它单独计数。
  const blocked = [];
  let sourceStays = 0;
  // 「账上有副本、但那份没算进任何层」的摘要：用户看到「Archive 要 2、现 0」时，
  // 真正想知道的是「我那两份到底被算到哪去了」。有盘符没登记的、网盘没登记的都要说出来。
  const offTierFacts = (diff) => {
    const items = asArray(diff?.offTier);
    const disks = [...new Set(items
      .map((item) => str(letterOfDisk(item.diskId) || item.letter).replace(/:$/, '').trim())
      .filter(Boolean))].sort();
    return { offTierCopies: items.length, offTierDisks: disks };
  };
  // 目录级退役：`total` / `retirable` 都按**子树**口径数（含子目录里的文件）——
  // 「整棵可退」要求这棵树下每个文件都能退，缺一个就只能逐行点。
  // 先数一遍全部文件（不只候选），候选只统计能点的。
  const dirTotals = new Map();
  for (const diff of asArray(diffs)) {
    const spec = diff?.spec || {};
    for (const node of retireDirChain(str(spec.sourcePath), str(spec.bundleId), str(spec.rel))) {
      dirTotals.set(node.key, (dirTotals.get(node.key) || 0) + 1);
    }
  }
  const dirAgg = new Map();
  for (const diff of asArray(diffs)) {
    const spec = diff?.spec || {};
    if (diff?.status === 'insufficient' || spec.incomplete) {
      skipped.push({ fileKey: str(diff?.fileKey), reason: '所在 bundle 不完整或缺少 hash，不判断达标' });
      blocked.push({
        fileKey: str(diff?.fileKey),
        name: str(spec.name),
        rel: str(spec.rel),
        dir: str(spec.rel).replace(/\\/g, '/').split('/').slice(0, -1).join('/'),
        bundleId: str(spec.bundleId),
        bundleRel: bundleRelOf(str(spec.bundleId)),
        tier: str(asArray(diff?.placed).find((item) => item?.source === true)?.tier),
        path: str(spec.sourcePath),
        absDir: absDirOfPath(str(spec.sourcePath)),
        size: num(spec.size, 0),
        reason: 'bundle-incomplete-or-no-hash',
        ...offTierFacts(diff),
      });
      continue;
    }
    const wantByTier = new Map();
    for (const want of asArray(spec.copies)) {
      const tier = str(want?.tier);
      if (!tier) continue;
      const previous = wantByTier.get(tier);
      wantByTier.set(tier, {
        tier,
        count: (previous?.count || 0) + num(want?.count, 0),
        offsite: previous?.offsite === true || want?.offsite === true,
      });
    }
    const placedByTier = new Map();
    for (const item of asArray(diff.placed)) {
      const tier = str(item?.tier);
      if (!tier) continue;
      if (!placedByTier.has(tier)) placedByTier.set(tier, []);
      placedByTier.get(tier).push(item);
    }

    const tiers = [...new Set([...wantByTier.keys(), ...placedByTier.keys()])];
    const onlineRank = (diskId) => (onlineOf(diskId) === true ? 0 : onlineOf(diskId) === false ? 1 : 2);
    const verifiedOf = (item) => num(item.record?.verifiedAt, 0);
    const freeOf = (diskId) => {
      const value = freeRatioOf(diskId);
      return value == null ? -1 : num(value, -1);
    };
    const pathRankOf = (item, tierValue) => (str(item.record?.remotePath).split('/')[0] === tierValue ? 0 : 1);

    // 每层先各自算清「账上几份、够不够」，再统一夹一刀总账。
    const perTier = [];
    for (const tier of tiers) {
      const wanted = wantByTier.get(tier) || { tier, count: 0, offsite: false };
      const items = (placedByTier.get(tier) || []).map((item) => ({ item, state: stateOf(item) }));
      // `ledger`（网盘副本，账上有、盘上核不到）算份数，但不进排序、不进可撤集合：
      // 撤它等于盲删，删完还没法复核。
      // `bundleKeyFor` 把清单摘要写进了目录名（`copy-store.js:127`），清单一变就换目录，
      // 老目录里的记录不会被置成新状态——数据组里 960 条 active 有 403 组是同一目标同一内容的两条。
      // 份数必须按「目标 + 内容」去重，否则一份副本被数成两份，退役门槛吃的是假数据。
      // `unknown` 也算一份：盘没插上、目录读不到、大小对不上都只是「这次没核到」，
      // 不是「文件没了」。只把它算进份数、不进任何可撤集合（可撤只认 `present`），
      // 否则离线盘上的副本会被判成 0 份——账上明明有，页面却说没有。
      // 真正「没了」只有 `ghost`（目录列出来了、里面确实没有这个文件）。
      const rawPresent = items
        .filter((entry) => entry.state === 'present' || entry.state === 'ledger' || entry.state === 'unknown');
      const present = [];
      const seenContent = new Map();
      let duplicateRecords = 0;
      for (const entry of rawPresent) {
        const item = entry.item;
        const record = item.record;
        const hash = str(record?.contentHash).trim().toLowerCase();
        if (!record || !hash) {
          present.push(item);
          continue;
        }
        const key = `${str(record.targetId)}\u0000${hash}`;
        const kept = seenContent.get(key);
        if (!kept) {
          seenContent.set(key, { item, state: entry.state });
          present.push(item);
          continue;
        }
        duplicateRecords += 1;
        // 留哪条：实物（盘上核得到）优先于纯账本，其次 publishedAt 大的。
        const keptPhysical = kept.state === 'present';
        const itemPhysical = entry.state === 'present';
        const keepNew = keptPhysical !== itemPhysical
          ? itemPhysical
          : num(record.publishedAt) > num(kept.item.record?.publishedAt);
        if (keepNew) {
          const at = present.indexOf(kept.item);
          if (at >= 0) present[at] = item;
          seenContent.set(key, { item, state: entry.state });
        }
      }
      const verifiedOnly = new Set(
        items.filter((entry) => entry.state === 'present').map((entry) => str(entry.item.record?.id)),
      );
      const stale = items.filter((entry) => entry.state === 'ghost').length;
      const ledger = items.filter((entry) => entry.state === 'ledger').length;
      // 算进份数、但这次没能实核的那几份（盘没插上 / 目录读不到 / 大小对不上）。
      // 只用于说明「现 N 份里有 M 份没核到」，不进可撤集合。
      const unverified = items.filter((entry) => entry.state === 'unknown').length;
      perTier.push({
        tier,
        wanted,
        present,
        verifiedOnly,
        ledger,
        stale,
        unverified,
        duplicateRecords,
        have: present.length,
        copies: present.filter((item) => item.source !== true).length,
      });
    }

    // 总账夹取：`want` 记的是「副本」份数，原版不算副本；原版所在层本身要份数时，那个名额才由原版占掉。
    // 只按单层超额会多撤：某一层欠着的时候，别层多出来的那几份正是该挪过去还债的，删了就更还不上了。
    const sourceItem = asArray(diff?.placed).find((item) => item?.source === true);
    const sourceTier = str(sourceItem?.tier);
    const wantTotal = [...wantByTier.values()].reduce((sum, want) => sum + num(want.count, 0), 0);
    const needCopies = Math.max(0, wantTotal - (sourceTier && wantByTier.has(sourceTier) ? 1 : 0));
    const haveCopies = perTier.reduce((sum, entry) => sum + entry.copies, 0);
    const budget = Math.max(0, haveCopies - needCopies);

    // 同盘副本：`offsite` 的层要的不只是「份数够」，还要物理上分开。份数够了、几份却全挤在
    // 同一块物理盘上，数量上达标、隔离上不达标——那块盘坏一次就同时丢两份。
    // 这类既不能撤（份数不能少），也不是待写差量（份数不用补），所以单列一类。
    for (const entry of perTier) {
      const { tier, wanted, present } = entry;
      if (wanted.offsite !== true) continue;
      const wantCount = num(wanted.count, 0);
      if (wantCount < 2) continue;
      // 份数正好才谈得上「散得开不开」：多了是冗余（先撤），少了是待写差量（先补）。
      if (present.length !== wantCount) continue;
      const byPhys = new Map();
      for (const item of present) {
        const key = phys(item.diskId) || str(item.diskId);
        if (!byPhys.has(key)) byPhys.set(key, []);
        byPhys.get(key).push(item);
      }
      if (byPhys.size >= wantCount) continue;
      const tierDisks = asArray(tierDisksOf(tier));
      const tierPhys = new Set(tierDisks.map((item) => str(item.physicalKey)).filter(Boolean));
      // 层里只登记了一块物理盘：挪无可挪，报出来只是噪音。
      if (tierPhys.size < 2) continue;
      const targets = tierDisks
        .filter((item) => str(item.physicalKey) && !byPhys.has(str(item.physicalKey)))
        // 到/超水位的盘收不了新副本（落点盘 90% 硬拒），别把它列进「可挪到」——
        // 列了也搬不过去，等于给一句做不到的建议。
        .filter((item) => {
          const freeRatio = freeRatioOf(item.diskId);
          return freeRatio == null || freeRatio >= 0.1;
        })
        .map((item) => ({ diskId: str(item.diskId), letter: letterOfDisk(item.diskId) || str(item.letter) }))
        .sort((a, b) => a.letter.localeCompare(b.letter));
      if (!targets.length) continue;
      // 每块物理盘各留一份（核验时间新的优先），多出来的才是该挪走的。
      const kept = [];
      const move = [];
      for (const items of byPhys.values()) {
        const sorted = [...items].sort((a, b) => verifiedOf(b) - verifiedOf(a));
        kept.push(sorted[0]);
        move.push(...sorted.slice(1));
      }
      const placeOf = (item) => ({
        recordId: str(item.record?.id),
        // 要能真的搬这一份：执行器按 fileKey + remotePath 定位副本。
        fileKey: str(diff?.fileKey),
        diskId: str(item.diskId),
        letter: letterOfDisk(item.diskId) || '',
        remotePath: str(item.record?.remotePath),
        size: num(item.record?.size, 0),
        contentHash: str(item.record?.contentHash),
      });
      spreadRows.push({
        fileKey: str(diff?.fileKey),
        name: str(spec.name),
        rel: str(spec.rel),
        dir: str(spec.rel).replace(/\\/g, '/').split('/').slice(0, -1).join('/'),
        dirLabel: dirLabelOf(bundleRelOf(spec.bundleId), str(spec.rel).replace(/\\/g, '/').split('/').slice(0, -1).join('/')),
        bundleId: str(spec.bundleId),
        bundleRel: bundleRelOf(spec.bundleId),
        sourceVolumeId: str(spec.sourceVolumeId),
        size: num(spec.size, 0),
        tier,
        want: wantCount,
        have: present.length,
        physicalCount: byPhys.size,
        disks: present.map((item) => letterOfDisk(item.diskId)).filter(Boolean),
        keep: kept.map(placeOf),
        move: move.map(placeOf),
        targets,
        reason: 'same-physical-disk',
      });
    }

    // 原版该退役：标签要的是别的层，原版所在层一份都不要，而要求层都已达标。
    // 这时原版是「错层且多余」的一份——删掉它，不会有任何一层掉到要求以下。
    // 存在性从外面核（`sourceExistence`），不传就一律 unknown：宁可不出按钮，也不许瞎删。
    // 候选与「可点」分开：源盘上还没核过、或 hash 对不上，也把候选列出来（界面说明原因），
    // 但只有核到 present 且 hash 一致的才给按钮——这两件事分别决定，不混成一个真/假。
    const srcItem = asArray(diff?.placed).find((item) => item?.source === true);
    if (srcItem) {
      const srcTier = str(srcItem.tier);
      const srcWant = num(wantByTier.get(srcTier)?.count, 0);
      const wantedLayers = perTier.filter((entry) => num(entry.wanted.count, 0) > 0);
      const unmet = wantedLayers
        .filter((entry) => entry.have < num(entry.wanted.count, 0))
        .map((entry) => ({
          tier: entry.tier,
          want: num(entry.wanted.count, 0),
          have: entry.have,
          unverified: num(entry.unverified, 0),
          offsite: entry.wanted.offsite === true,
        }));
      const everyWantMet = unmet.length === 0;
      const srcState = sourceExistence instanceof Map
        ? (sourceExistence.get(str(diff?.fileKey)) || 'unknown')
        : 'unknown';
      const letter = letterOfDisk(srcItem.diskId);
      const sourcePath = str(spec.sourcePath);
      // 五道闸门按顺序判：原版所在层还要份数 → 正常文件（不进 blocked，只计数）；
      // 否则一路记下第一个没过的闸门，界面按它分组说明。
      if (srcWant !== 0) {
        sourceStays += 1;
      } else {
        const gate = !wantedLayers.length ? 'no-requirement'
          : !everyWantMet ? 'layers-not-met'
            : !letter ? 'no-letter'
              : !sourcePath ? 'no-source-path'
                : '';
        if (gate) {
          blocked.push({
            fileKey: str(diff?.fileKey),
            name: str(spec.name),
            rel: str(spec.rel),
            dir: str(spec.rel).replace(/\\/g, '/').split('/').slice(0, -1).join('/'),
            bundleId: str(spec.bundleId),
            bundleRel: bundleRelOf(str(spec.bundleId)),
            tier: srcTier,
            letter,
            path: sourcePath,
            absDir: absDirOfPath(sourcePath),
            size: num(spec.size, 0),
            reason: gate,
            want: srcWant,
            unmet,
            // 这个文件的「要几份 / 现几份」按层全摊开：只写缺口的话，用户看不到
            // 那两份副本其实被算在别的层（或者根本没算进层）。
            tierState: perTier
              .filter((entry) => num(entry.wanted.count, 0) > 0 || entry.have > 0)
              .map((entry) => ({
                tier: entry.tier,
                want: num(entry.wanted.count, 0),
                have: entry.have,
                unverified: num(entry.unverified, 0),
                offsite: entry.wanted.offsite === true,
              })),
            ...offTierFacts(diff),
            rulePath: asArray(spec.rulePath).map(str),
          });
        }
      }
      if (srcWant === 0 && wantedLayers.length > 0 && everyWantMet && letter && sourcePath) {
        // 记录里的 contentHash 入库时已去前缀，bundle 的 hash 可能带 `sha256:`——比较前统一裸小写十六进制。
        const bareHash = (value) => str(value).trim().replace(/^sha256:/i, '').toLowerCase();
        const wantHash = str(spec.hash);
        const copies = perTier.reduce((list, entry) => list.concat(entry.present.filter((item) => item.source !== true)), []);
        // 「至少一份可核实」：网盘那份只算数不算证据，所以这份标记只用来在行上说清
        // 「副本是账上的、这次没实核」——它已经不再是开按钮的前提（见下面的 retirable）。
        const verifiedCopies = perTier.reduce(
          (list, entry) => list.concat(
            entry.present.filter((item) => item.source !== true && (entry.verifiedOnly || new Set()).has(str(item.record?.id))),
          ),
          [],
        );
        // 副本记录里的 hash 是复制时和源逐字节比对过的；对得上才敢说「归档的那份就是这个源」。
        const hashOk = Boolean(wantHash) && copies.some((item) => bareHash(item.record?.contentHash) === bareHash(wantHash));
        const hashOkVerified = Boolean(wantHash) && verifiedCopies.some((item) => bareHash(item.record?.contentHash) === bareHash(wantHash));
        // 这一轮没实核过、但**核得动**的那份（WebDAV 有 HEAD/PROPFIND，蓝奏没有）。
        const verifiableCopies = copies.filter((item) => /^webdav$/i.test(str(item.record?.targetKind)));
        const hashOkVerifiable = Boolean(wantHash)
          && verifiableCopies.some((item) => bareHash(item.record?.contentHash) === bareHash(wantHash));
        // 口径（2026-12-18 起）：只认「源本轮实核 + 账上有一份 hash 一致的副本」。
        // 以前还要求那份副本本轮也实核，结果副本盘一离线，候选就永远停在「不给按钮」——
        // 而账上 hash 是复制时记下的内容指纹，退役又是送回收站（可还原），
        // 所以副本按账算，行上标明「只在账上（未实核）」，让人自己决定要不要等插盘。
        const retirable = srcState === 'present' && hashOk;
        const cut = sourcePath.lastIndexOf('\\');
        const absDir = cut > 2 ? sourcePath.slice(0, cut) : '';
        // 账上这份原版有哪些副本、落在哪层哪块盘、核没核过——行上要直接看见，
        // 不能只靠「要求层达标了」这句话让人自己相信归档里真有一份。
        const copyFacts = copies
          .map((item) => {
            const entry = perTier.find((one) => one.present.includes(item));
            const diskId = str(item.diskId);
            return {
              tier: str(item.tier) || str(entry?.tier),
              diskId,
              letter: letterOfDisk(diskId) || str(item.letter),
              verified: Boolean(entry?.verifiedOnly?.has(str(item.record?.id))),
              targetKind: str(item.record?.targetKind),
              size: num(item.record?.size, 0),
            };
          })
          .sort((a, b) => String(a.letter || a.diskId).localeCompare(String(b.letter || b.diskId)));
        // 每一层「要几份 / 现在几份」都摊在行上：退役的底气是「别的层已经够了」，
        // 只写「已达标」不写数，用户没法自己判断，只能信。
        const tierState = perTier
          .filter((entry) => num(entry.wanted.count, 0) > 0 || entry.have > 0)
          .map((entry) => ({
            tier: entry.tier,
            want: num(entry.wanted.count, 0),
            have: entry.have,
            unverified: num(entry.unverified, 0),
            offsite: entry.wanted.offsite === true,
          }));
        retireRows.push({
          fileKey: str(diff?.fileKey),
          name: str(spec.name),
          rel: str(spec.rel),
          dir: str(spec.rel).replace(/\\/g, '/').split('/').slice(0, -1).join('/'),
          dirLabel: dirLabelOf(bundleRelOf(str(spec.bundleId)), str(spec.rel).replace(/\\/g, '/').split('/').slice(0, -1).join('/')),
          bundleId: str(spec.bundleId),
          bundleRel: bundleRelOf(str(spec.bundleId)),
          sourceVolumeId: str(spec.sourceVolumeId),
          tier: srcTier,
          diskId: str(srcItem.diskId),
          letter,
          path: sourcePath,
          absDir,
          size: num(spec.size, 0),
          hash: wantHash,
          hashOk,
          hashOkVerified,
          // 副本只在账上：hash 对得上，但这一轮没有一份在盘上核到（也没法远端核）。
          // 行上要写出来，这是「能不能放心退」的唯一区别。
          copyLedgerOnly: hashOk && !hashOkVerified && !hashOkVerifiable,
          copyCount: copyFacts.length,
          copies: copyFacts,
          tierState,
          sourceState: srcState,
          retirable,
          reason: !hashOk
            ? 'off-tier-source-no-hash'
            : srcState === 'present'
              ? 'off-tier-source'
              : srcState === 'ghost' ? 'off-tier-source-gone' : 'off-tier-source-not-checked',
        });
        if (absDir) {
          for (const node of retireDirChain(sourcePath, str(spec.bundleId), str(spec.rel))) {
            if (!dirAgg.has(node.key)) {
              dirAgg.set(node.key, { dir: node.abs, depth: node.depth, letter, tier: srcTier, candidates: 0, retirable: 0, bytes: 0 });
            }
            const agg = dirAgg.get(node.key);
            agg.candidates += 1;
            if (retirable) {
              agg.retirable += 1;
              agg.bytes += num(spec.size, 0);
            }
          }
        }
      }
    } else if (asArray(diff?.placed).length) {
      // 有副本记录、却连原版都没认出来：源不在任何登记盘上（卷没登记层 / 记录里的
      // targetId 折算不出层）。这种也永远进不了退役区，得说出来。
      blocked.push({
        fileKey: str(diff?.fileKey),
        name: str(spec.name),
        rel: str(spec.rel),
        dir: str(spec.rel).replace(/\\/g, '/').split('/').slice(0, -1).join('/'),
        bundleId: str(spec.bundleId),
        bundleRel: bundleRelOf(str(spec.bundleId)),
        tier: '',
        letter: '',
        path: str(spec.sourcePath),
        absDir: absDirOfPath(str(spec.sourcePath)),
        size: num(spec.size, 0),
        reason: 'no-source-item',
        want: 0,
        unmet: [],
        ...offTierFacts(diff),
        rulePath: asArray(spec.rulePath).map(str),
      });
    }

    const tierPlans = [];
    for (const entry of perTier) {
      const tier = entry.tier;
      const wanted = entry.wanted;
      const present = entry.present;
      const verifiedOnly = entry.verifiedOnly || new Set();
      const stale = entry.stale;
      const have = entry.have;
      const surplus = Math.max(0, have - wanted.count);
      if (!surplus) continue;

      // 保留集：想留几份就挑几份，剩下的才是候选。K1 源 → K2 新物理盘 → K3 在线 → K4 核过
      // → K5 路径合规则 → K6 目标盘空 → 平局按 remotePath，保证同一份数据每次算出来一样。
      const keepCount = Math.min(wanted.count, present.length);
      const kept = [];
      const rest = [...present];
      const pathRank = (item) => pathRankOf(item, tier);
      const prefer = (a, b) => {
        if (a.source !== b.source) return a.source ? -1 : 1;
        const used = new Set(kept.map((item) => phys(item.diskId)).filter(Boolean));
        const aNew = used.has(phys(a.diskId)) ? 1 : 0;
        const bNew = used.has(phys(b.diskId)) ? 1 : 0;
        if (aNew !== bNew) return aNew - bNew;
        if (onlineRank(a.diskId) !== onlineRank(b.diskId)) return onlineRank(a.diskId) - onlineRank(b.diskId);
        if (verifiedOf(a) !== verifiedOf(b)) return verifiedOf(b) - verifiedOf(a);
        if (pathRank(a) !== pathRank(b)) return pathRank(a) - pathRank(b);
        if (freeOf(a.diskId) !== freeOf(b.diskId)) return freeOf(b.diskId) - freeOf(a.diskId);
        return str(a.record?.remotePath).localeCompare(str(b.record?.remotePath));
      };
      while (kept.length < keepCount && rest.length) {
        let best = 0;
        for (let index = 1; index < rest.length; index += 1) {
          if (prefer(rest[index], rest[best], kept) < 0) best = index;
        }
        kept.push(rest.splice(best, 1)[0]);
      }

      const perDisk = new Set(present.map((item) => phys(item.diskId)).filter(Boolean));
      const thin = wanted.offsite === true && wanted.count >= 2 && perDisk.size < wanted.count;
      // 候选只是「层内多出来的」；最终撤几份由上面那把总账预算再卡一刀——预算小于候选，说明别层还欠着。
      const candidates = thin ? [] : rest.filter((item) => !item.source && verifiedOnly.has(str(item.record?.id)));
      tierPlans.push({ tier, wanted, present, stale, have, surplus, thin, kept, candidates, drop: [] });
    }

    // 只能撤预算里那几份时先撤谁：拿不准在不在的 → 离线的 → 核过但旧的 → 占着更满的盘 → 路径不在本层目录里的。
    // 跟保留优先级反着来：留下的挑最该留的，撤掉的挑最不该留的。
    const dropCandidates = [];
    for (const plan of tierPlans) for (const item of plan.candidates) dropCandidates.push({ plan, item });
    dropCandidates.sort((a, b) => {
      const left = a.item;
      const right = b.item;
      if (onlineRank(left.diskId) !== onlineRank(right.diskId)) return onlineRank(right.diskId) - onlineRank(left.diskId);
      if (verifiedOf(left) !== verifiedOf(right)) return verifiedOf(left) - verifiedOf(right);
      if (pathRankOf(left, a.plan.tier) !== pathRankOf(right, b.plan.tier)) {
        return pathRankOf(right, b.plan.tier) - pathRankOf(left, a.plan.tier);
      }
      if (freeOf(left.diskId) !== freeOf(right.diskId)) return freeOf(left.diskId) - freeOf(right.diskId);
      return str(left.record?.remotePath).localeCompare(str(right.record?.remotePath));
    });
    let allow = budget;
    for (const entry of dropCandidates) {
      if (allow <= 0) break;
      entry.plan.drop.push(entry.item);
      allow -= 1;
    }

    // 这个文件还欠哪几层、各欠几份：capped 行要写清「多出来的这份该挪去哪」，否则只写
    // 「得留着」等于让人猜。原版已经顶掉的那份不算欠。
    const shortfalls = [];
    for (const entry of perTier) {
      const desired = num(entry.wanted.count, 0);
      if (desired > entry.have) shortfalls.push({ tier: entry.tier, missing: desired - entry.have, have: entry.have });
    }

    for (const plan of tierPlans) {
      const { tier, wanted, present, stale, have, surplus, thin, kept } = plan;
      const drop = plan.drop;
      const ledger = num(plan.ledger, 0);
      const capped = plan.candidates.length - drop.length;
      rows.push({
        fileKey: str(diff?.fileKey),
        name: str(spec.name),
        rel: str(spec.rel),
        dir: str(spec.rel).replace(/\\/g, '/').split('/').slice(0, -1).join('/'),
        year: str(spec.year),
        bundleId: str(spec.bundleId),
        bundleRel: bundleRelOf(spec.bundleId),
        dirLabel: dirLabelOf(bundleRelOf(spec.bundleId), str(spec.rel).replace(/\\/g, '/').split('/').slice(0, -1).join('/')),
        sourceVolumeId: str(spec.sourceVolumeId),
        size: num(spec.size, 0),
        tier,
        want: wanted.count,
        offsite: wanted.offsite === true,
        have,
        surplus,
        droppable: drop.length,
        thin,
        stale,
        capped,
        // 超额但被总账夹住时，这几份的正当去处；空数组表示没有别的层在等。
        cappedTo: capped > 0 ? shortfalls : [],
        // 撤不了的那条为什么撤不了：页面按原因归堆，别把「只有原版」和「账上有盘上没有」混成一句。
        heldReason: drop.length ? '' : capped > 0 ? 'capped' : ledger > 0 && stale === 0 ? 'ledger' : stale > 0 ? 'stale' : present.length === 1 && present[0].source === true ? 'source-only' : 'other',
        ledger,
        drop: drop.map((item) => ({
          // 撤单份要按 fileKey + 盘 + 路径记账，页面按钮就靠这三个字段拼出一条 record。
          fileKey: str(diff?.fileKey),
          recordId: str(item.record?.id),
          diskId: str(item.diskId),
          letter: letterOfDisk(item.diskId),
          remotePath: str(item.record?.remotePath),
          size: num(item.record?.size, 0),
          contentHash: str(item.record?.contentHash),
        })),
        keep: kept.map((item) => ({
          diskId: str(item.diskId),
          letter: letterOfDisk(item.diskId),
          remotePath: str(item.record?.remotePath),
          source: item.source === true,
        })),
      });
    }
  }

  // 按文件收拢：一个文件在几层上都有多余，页面只占一行。
  const byFile = new Map();
  for (const row of rows) {
    if (!byFile.has(row.fileKey)) byFile.set(row.fileKey, { fileKey: row.fileKey, name: row.name, rel: row.rel, dir: row.dir, dirLabel: row.dirLabel, year: row.year, bundleId: row.bundleId, bundleRel: row.bundleRel, sourceVolumeId: row.sourceVolumeId, size: row.size, tiers: [] });
    byFile.get(row.fileKey).tiers.push(row);
  }
  const files = [...byFile.values()];
  for (const file of files) {
    file.droppable = file.tiers.reduce((sum, row) => sum + row.droppable, 0);
    file.surplus = file.tiers.reduce((sum, row) => sum + row.surplus, 0);
    file.stale = file.tiers.reduce((sum, row) => sum + row.stale, 0);
    file.capped = file.tiers.reduce((sum, row) => sum + (Number(row.capped) || 0), 0);
    file.thin = file.tiers.some((row) => row.thin);
    file.dropBytes = file.tiers.reduce((sum, row) => sum + row.drop.reduce((bytes, item) => bytes + item.size, 0), 0);
    // capped 要排在 stale 前面：stale 说的是「账上有盘上没有」，capped 说的是「这份该留着别删」，
    // 后者才是这批行当前的状态；混成 stale 会读成「先去对账然后把多的删掉」。
    file.status = file.droppable > 0
      ? 'redundant'
      : file.capped > 0 ? 'capped' : file.surplus > 0 ? (file.stale > 0 ? 'stale' : 'locked') : 'ok';
  }
  const actionable = files.filter((file) => file.droppable > 0);
  // 页面展开三类：真能撤的、份数够但不够散的、超额但被总账夹住的。
  // 第三类必须露出来——它是「这个目录账面多一份，但该挪不该删」的唯一入口；
  // 只归进 held 那一句空话，用户就永远找不到自己那个目录。
  const surface = rows.filter((row) => row.droppable > 0 || row.thin || row.capped > 0);
  const held = rows.filter((row) => row.droppable === 0 && !row.thin && !(row.capped > 0) && row.surplus > 0);

  // 按目录聚合：人对「哪一批该清」的直觉是目录，判定仍是文件。
  const groups = new Map();
  for (const row of rows) {
    if (!row.droppable) continue;
    const key = `${row.sourceVolumeId}\u0000${row.bundleId}\u0000${row.year}\u0000${row.dir}`;
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        name: row.dirLabel || dirLabelOf(row.bundleRel, row.dir),
        dir: row.dir,
        dirLabel: row.dirLabel,
        bundleRel: row.bundleRel,
        year: row.year,
        bundleId: row.bundleId,
        sourceVolumeId: row.sourceVolumeId,
        files: 0,
        copies: 0,
        surplus: 0,
        bytes: 0,
        tiers: new Set(),
      });
    }
    const group = groups.get(key);
    group.files += 1;
    group.copies += row.droppable;
    group.surplus += row.surplus;
    group.bytes += row.drop.reduce((sum, item) => sum + item.size, 0);
    group.tiers.add(row.tier);
  }
  const groupList = [...groups.values()]
    .map((group) => ({ ...group, tiers: [...group.tiers] }))
    .sort((a, b) => (b.bytes - a.bytes) || a.dir.localeCompare(b.dir));

  // 层外副本：账上有这几份，但它们的盘没登记层，折算不出 tier，参与不了份数判定。
  // 必须拆成两件事说：`有盘符、层没登记`（勾一下盘就能修，属于配置缺口）和
  // `连盘符都没有`（网盘目标，本来就不该进份数判定，说一句让人别去找）。
  // 混成一个数字，用户看到的「554 份」里既有该修的、也有永远修不了的，等于什么都没说。
  const offTier = {
    copies: 0,
    bytes: 0,
    disks: [],
    mappedCopies: 0,
    mappedBytes: 0,
    unmappedCopies: 0,
    unmappedBytes: 0,
  };
  const offTierDisks = new Set();
  for (const diff of asArray(diffs)) {
    for (const item of asArray(diff?.offTier)) {
      const size = num(item.size, 0);
      offTier.copies += 1;
      offTier.bytes += size;
      const letter = letterOf(letterOfDisk(item.diskId) || item.letter);
      if (letter) {
        offTierDisks.add(letter);
        offTier.mappedCopies += 1;
        offTier.mappedBytes += size;
      } else {
        offTier.unmappedCopies += 1;
        offTier.unmappedBytes += size;
      }
    }
  }
  offTier.disks = [...offTierDisks].sort();

  // 目录级退役：`total` 是这棵子树里的全部文件数（含子目录、含不能退的），
  // 只有 `retirable === total` 时才允许「整棵」——少一个都不能整目录删。
  const retireDirs = [...dirAgg.entries()].map(([k, agg]) => {
    const total = dirTotals.get(k) || agg.candidates;
    return {
      key: k,
      dir: agg.dir,
      depth: agg.depth,
      letter: agg.letter,
      tier: agg.tier,
      total,
      candidates: agg.candidates,
      retirable: agg.retirable,
      bytes: agg.bytes,
      allRetirable: total > 0 && agg.retirable === total,
    };
  }).sort((a, b) => a.dir.localeCompare(b.dir));

  // 「没进列表」的那些也按目录收拢：可能上千条，页面先只出目录行，
  // 文件行等用户点开某一行再取（`retireBlocked` 里原样留着）。
  const blockedDirAgg = new Map();
  for (const row of blocked) {
    const chain = retireDirChain(row.path, row.bundleId, row.rel);
    if (!chain.length) {
      const key = 'b:';
      if (!blockedDirAgg.has(key)) {
        blockedDirAgg.set(key, { key, dir: '', depth: 0, letter: '', tier: '', total: 0, bytes: 0, byReason: {} });
      }
      const agg = blockedDirAgg.get(key);
      agg.total += 1;
      agg.bytes += num(row.size, 0);
      agg.byReason[row.reason] = (agg.byReason[row.reason] || 0) + 1;
      continue;
    }
    for (const node of chain) {
      const key = `b:${node.key}`;
      if (!blockedDirAgg.has(key)) {
        blockedDirAgg.set(key, {
          key,
          dir: node.abs,
          depth: node.depth,
          letter: str(row.letter),
          tier: str(row.tier),
          total: 0,
          bytes: 0,
          byReason: {},
        });
      }
      const agg = blockedDirAgg.get(key);
      agg.total += 1;
      agg.bytes += num(row.size, 0);
      agg.byReason[row.reason] = (agg.byReason[row.reason] || 0) + 1;
      if (!agg.letter && row.letter) agg.letter = str(row.letter);
      if (!agg.tier && row.tier) agg.tier = str(row.tier);
    }
  }
  const retireBlockedDirs = [...blockedDirAgg.values()].sort((a, b) => a.dir.localeCompare(b.dir));

  return {
    rows: surface,
    held,
    files,
    groups: groupList,
    skipped,
    offTier,
    // 同盘副本：份数够了但没散开。不是冗余（不能撤），只给「挪」的判断。
    spread: spreadRows,
    spreadCopies: spreadRows.reduce((sum, row) => sum + (row.move?.length || 0), 0),
    // 原版该退役：错层、且要求层已达标。hash 对得上的才给按钮。
    retire: retireRows,
    retireDirs,
    // 本该退役却没进列表的（缺 hash / 某层没凑够 / 认不出原版…），按原因分组给界面摊开。
    retireBlocked: blocked,
    // 同一批按目录收拢：页面只画这几十行，文件行点开才算。
    retireBlockedDirs,
    retireBlockedByReason: blocked.reduce((acc, row) => {
      acc[row.reason] = (acc[row.reason] || 0) + 1;
      return acc;
    }, {}),
    // 原版本来就该留在它那一层（want>0）——正常文件，只计数不列举。
    retireSourceStays: sourceStays,
    retireFiles: retireRows.filter((row) => row.retirable).length,
    retireBytes: retireRows.filter((row) => row.retirable).reduce((sum, row) => sum + row.size, 0),
    actionableFiles: actionable.length,
    droppableCopies: actionable.reduce((sum, file) => sum + file.droppable, 0),
    droppableBytes: actionable.reduce((sum, file) => sum + file.dropBytes, 0),
    // 账面超额但一份都没撤：标题不能说「0 个文件」，那会被读成「没有冗余」。
    // 只数 rows（表里真露出来的那些）：全都是内部行时，标题写着「超额 88 份」、
    // 表里却只有 3 行，人对不上账，反而更糊涂。被 held 挡住的另有一句说。
    cappedCopies: surface.reduce((sum, row) => sum + (Number(row.capped) || 0), 0),
    surplusCopies: surface.reduce((sum, row) => sum + row.surplus, 0),
    staleCopies: surface.reduce((sum, row) => sum + row.stale, 0),
  };
}

/**
 * bundle id 形如 `vol:A401-6B8F/Users/vivia/Documents/WIN系统专用`，后半截就是卷内路径。
 * 目录列只显示 bundle 内相对路径时，bundle 根那一行会变成「(bundle 根)」——
 * 人对着这个名字认不出是自己哪个目录，所以要把 bundle 名接在前面。
 */
function bundleRelOf(bundleId) {
  const match = /^vol:[^/]+\/(.+)$/.exec(str(bundleId));
  return match ? match[1] : '';
}

/**
 * 一个源文件所在的目录链：从 bundle 根一直排到它直属的目录，每级给一个绝对路径。
 *
 * `rel` 是 **bundle 内**相对路径（`tier-model` 里 `spec.rel` 就是这种），所以目录链 =
 * `bundleRel` 的各段 + `rel` 去掉文件名后的各段；从 `sourcePath` 倒推每级的绝对路径。
 * 停在 bundle 根，不往上爬到 `C:\Users\vivia\Documents`——那几层是用户的，不是这次要处置的对象。
 */
/** 源文件的父目录（绝对路径）。盘符根 / 认不出就给空串。 */
function absDirOfPath(sourcePath) {
  const full = str(sourcePath).replace(/\//g, '\\');
  const cut = full.lastIndexOf('\\');
  return cut > 2 ? full.slice(0, cut) : '';
}

export function retireDirChain(sourcePath, bundleId, rel) {
  const full = str(sourcePath).replace(/\//g, '\\');
  const cut = full.lastIndexOf('\\');
  const absDir = cut > 2 ? full.slice(0, cut) : '';
  const bundleSegs = bundleRelOf(bundleId).split('/').filter(Boolean);
  const relSegs = str(rel).replace(/\\/g, '/').split('/').filter(Boolean).slice(0, -1);
  if (!absDir || !bundleSegs.length) return [];
  const absSegs = absDir.split('\\');
  const prefix = absSegs.length - bundleSegs.length - relSegs.length;
  if (prefix < 1) return [];
  const out = [];
  for (let len = 0; len <= relSegs.length; len += 1) {
    const dirAbs = absSegs.slice(0, prefix + bundleSegs.length + len).join('\\');
    out.push({ key: dirAbs.toLowerCase(), abs: dirAbs, depth: len });
  }
  return out;
}

/**
 * 目录列该写什么：bundle 名 + 目录在 bundle 内的相对位置。
 * 只写相对位置的话，bundle 根那一行会是「(bundle 根)」，子目录只剩「2021版本」，
 * 用户对着两个孤零零的子目录名没法把它和自己那个目录对上。
 */
function dirLabelOf(bundleRel, dir) {
  const base = str(bundleRel).split('/').filter(Boolean).pop() || '';
  const sub = str(dir).replace(/^\/+|\/+$/g, '');
  if (!sub) return base || '(bundle 根)';
  return base ? `${base}/${sub}` : sub;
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
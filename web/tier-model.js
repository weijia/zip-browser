// 分层存储（tiered storage）规则内核：纯函数，无 DOM、无 fs、无网络。
//
// 浏览器（状态看板）与 Node（scripts/tier-plan.mjs）共用同一份实现，避免两套口径算出
// 不一样的布局 —— 「离线算一套、页面显示另一套」是这类系统最容易出的事故。
//
// 三条硬约定：
// 1. 任何布局都带 `rulePath`：必须能说清自己被哪条规则改过，否则算错无法排查。
// 2. 这里只算「目标布局 + 缺口」，不决定「源能不能删」。删源是执行阶段的事。
// 3. 证据不足（bundle partial / 没算出 hash）的节点一律标 `insufficient`，不得当成达标。

export const TIER_LABEL_PREFIXES = { ret: 'ret:', use: 'use:', size: 'size:', sec: 'sec:' };

const ENCRYPT_RANK = { never: 0, 'if-untrusted': 1, always: 2 };

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function num(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function str(value) {
  return value == null ? '' : String(value);
}

function formatSize(bytes) {
  const value = num(bytes, 0);
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GiB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(0)} KiB`;
  return `${value} B`;
}

/** 维度取值：只有 ret/use/size/sec 四个维度参与规则匹配。 */
function dimsOf(spec) {
  return { ret: spec.ret, use: spec.use, size: spec.sizeClass, sec: spec.sec };
}

/** 条件匹配：`when` 里每个键都必须相等；值可以是数组（任一命中）。 */
export function matchWhen(when, dims) {
  if (!when || typeof when !== 'object') return true;
  for (const [key, expected] of Object.entries(when)) {
    const actual = dims?.[key];
    if (Array.isArray(expected)) {
      if (!expected.includes(actual)) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}

/**
 * 归一化配置：补默认值、把 tiers 变成可查的数组/映射，并把结构性错误收进 errors。
 * 不抛异常 —— 调用方要能「读到坏配置仍显示为什么坏」，而不是白屏。
 */
export function normalizeConfig(raw = {}) {
  const errors = [];
  const source = raw && typeof raw === 'object' ? raw : {};
  const tiers = asArray(source.tiers).map((tier, index) => {
    const id = str(tier?.id).trim();
    if (!id) errors.push({ code: 'tier.id', message: `第 ${index + 1} 个 tier 没有 id` });
    return {
      id,
      alwaysOnline: tier?.alwaysOnline !== false,
      isSyncDisk: tier?.isSyncDisk === true,
      offsite: tier?.offsite === true,
      role: str(tier?.role),
      disks: asArray(tier?.disks).map(str).filter(Boolean),
    };
  }).filter((tier) => tier.id);

  if (!tiers.length) errors.push({ code: 'tiers.empty', message: '配置里没有任何 tier，拒绝评估' });

  const seen = new Set();
  for (const tier of tiers) {
    if (seen.has(tier.id)) errors.push({ code: 'tier.duplicate', message: `tier id 重复：${tier.id}` });
    seen.add(tier.id);
  }

  const diskToTier = new Map();
  for (const tier of tiers) {
    for (const disk of tier.disks) {
      const previous = diskToTier.get(disk);
      if (previous && previous !== tier.id) {
        errors.push({ code: 'disk.conflict', message: `盘 ${disk} 同时登记在 ${previous} 与 ${tier.id}` });
      }
      diskToTier.set(disk, tier.id);
    }
  }

  const labels = source.labels && typeof source.labels === 'object' ? source.labels : {};
  const mediaTrust = source.mediaTrust && typeof source.mediaTrust === 'object' ? source.mediaTrust : {};
  const ruleEngine = source.ruleEngine && typeof source.ruleEngine === 'object' ? source.ruleEngine : {};
  const watermark = source.watermark && typeof source.watermark === 'object' ? source.watermark : {};

  // 介质属性按「盘」登记，tier 上的同名字段只作为默认值。
  // 一个 tier 里可能既有同步盘又有本地盘（Hot 就是），只按 tier 判断 isSyncDisk 会误伤。
  const disks = new Map();
  for (const [diskId, props] of Object.entries(source.disks && typeof source.disks === 'object' ? source.disks : {})) {
    if (!diskId || !props || typeof props !== 'object') continue;
    disks.set(str(diskId), {
      isSyncDisk: props.isSyncDisk === true,
      alwaysOnline: props.alwaysOnline !== false,
      offsite: props.offsite === true,
      trust: props.trust === 'trusted' ? 'trusted' : (props.trust === 'untrusted' ? 'untrusted' : null),
    });
  }

  return {
    raw: source,
    schemaVersion: num(source.schemaVersion, 1),
    tiers,
    tierById: new Map(tiers.map((tier) => [tier.id, tier])),
    diskToTier,
    labels,
    mediaTrust: {
      default: mediaTrust.default === 'trusted' ? 'trusted' : 'untrusted',
      trustedDisks: new Set(asArray(mediaTrust.trustedDisks).map(str)),
    },
    ruleEngine,
    disks,
    watermark: {
      stageTier: str(watermark.stageTier) || 'Stage',
      stageWarnPercent: num(watermark.stageWarnPercent, 80),
      overdueDays: num(watermark.overdueDays, 30),
      scanIntervalMs: num(watermark.scanIntervalMs, 300000),
    },
    errors,
  };
}

/**
 * 解析三维标签（第四维 sec 与 size 正交）。
 * 同维多次出现取第一个，其余进 `unknown`（不静默覆盖，交给审计）。
 */
export function parseTierTags(tags, labels = {}) {
  const known = {};
  for (const [dim, def] of Object.entries(labels || {})) {
    if (def && Array.isArray(def.values)) known[dim] = new Set(def.values.map(str));
  }
  const out = { ret: null, use: null, size: null, sec: null, raw: [], unknown: [] };
  for (const item of asArray(tags)) {
    if (typeof item !== 'string') continue;
    const tag = item.trim();
    if (!tag) continue;
    out.raw.push(tag);
    const match = /^(ret|use|size|sec):(.+)$/.exec(tag);
    if (!match) continue;
    const [, dim, value] = match;
    const allowed = known[dim];
    if (allowed && !allowed.has(value)) {
      out.unknown.push({ tag, reason: 'value-not-in-config' });
      continue;
    }
    if (out[dim] === null) out[dim] = value;
    else if (out[dim] !== value) out.unknown.push({ tag, reason: 'duplicate-dimension' });
  }
  return out;
}

/** 体积分级：≤small 为 small，≤medium 为 medium，其余 large（单位 MB，边界含等于）。 */
export function classifySize(sizeBytes, thresholdsMB = {}) {
  const small = num(thresholdsMB.small, 100);
  const medium = num(thresholdsMB.medium, 1024);
  const mb = num(sizeBytes) / (1024 * 1024);
  if (mb <= small) return 'small';
  if (mb <= medium) return 'medium';
  return 'large';
}

export function tierOfDisk(diskId, config) {
  return config?.diskToTier?.get(str(diskId)) || null;
}

/** 'vol:A401-6B8F' 与 'A401-6B8F' 是同一块盘：查 hostinfo / 遥测时要去掉前缀。 */
export function bareDiskId(diskId) {
  const id = str(diskId);
  return id.startsWith('vol:') ? id.slice(4) : id;
}

export function disksOfTier(tierId, config) {
  return config?.tierById?.get(str(tierId))?.disks || [];
}

/** 介质信任：显式 trusted 才 trusted，其余（含所有 net: 目标）一律 untrusted。 */
export function mediaTrustOf(diskId, config) {
  const id = str(diskId);
  const trust = config?.mediaTrust || { default: 'untrusted', trustedDisks: new Set() };
  if (!id) return trust.default;
  // 远端目标永不 trusted：即使误写进 trustedDisks 也不认，免得配置手滑导致明文上云。
  if (id.startsWith('net:')) return 'untrusted';
  const props = config?.disks?.get?.(id) || config?.disks?.get?.(bareDiskId(id));
  if (props?.trust) return props.trust;
  if (trust.trustedDisks.has(id) || trust.trustedDisks.has(bareDiskId(id))) return 'trusted';
  return trust.default;
}

/** 单盘属性：盘级登记优先，tier 上的同名字段兜底。 */
export function diskProps(diskId, config) {
  const id = str(diskId);
  const tierId = tierOfDisk(id, config);
  const tier = tierId ? config.tierById.get(tierId) : null;
  const override = config?.disks?.get?.(id) || config?.disks?.get?.(bareDiskId(id)) || null;
  return {
    tier: tierId,
    isSyncDisk: override ? override.isSyncDisk : (tier?.isSyncDisk === true),
    alwaysOnline: override ? override.alwaysOnline : (tier ? tier.alwaysOnline !== false : true),
    offsite: override ? override.offsite : (tier?.offsite === true),
    trust: override?.trust || null,
  };
}

/** bundle 源 + 节点 rel → fileKey（与 copy-store.volumeFileKey 同规则，此处独立实现以保持纯函数）。 */
export function fileKeyForNode(meta, rel, hostId = 'pc') {
  const source = meta?.source || {};
  const clean = str(rel).replace(/^\/+/, '');
  if (source.kind === 'volume' && source.volumeId) {
    const base = str(source.rel).replace(/^\/+|\/+$/g, '');
    return `vol:${source.volumeId}/${base ? `${base}/` : ''}${clean}`.replace(/\/+$/, '');
  }
  if (source.kind === 'local' && source.path) {
    const base = str(source.path).replace(/[\\/]+$/, '');
    return `local:${hostId}:${base}${clean ? `/${clean}` : ''}`;
  }
  return '';
}

/**
 * 节点标签解析：精确命中优先，其次把各级祖先目录的标签并上来（目录标签继承到子文件）。
 * 空串 rel 是 bundle 根节点，等价于「整棵子树」。
 */
export function resolveNodeTags(rel, tagMap) {
  if (!tagMap || typeof tagMap.get !== 'function') return [];
  const clean = str(rel).replace(/^\/+/, '');
  const out = new Set();
  const rootTags = tagMap.get('');
  for (const tag of asArray(rootTags)) out.add(tag);
  const parts = clean ? clean.split('/') : [];
  for (let i = 1; i <= parts.length; i += 1) {
    const prefix = parts.slice(0, i).join('/');
    for (const tag of asArray(tagMap.get(prefix))) out.add(tag);
  }
  return [...out];
}

/**
 * 单文件 → 目标布局（base → ensure → guardrail → validate）。
 * 返回的 spec 是后续 diff / 看板 / pending 的唯一输入。
 */
export function resolveSpec(file, config) {
  const cfg = config?.tierById ? config : normalizeConfig(config);
  const labels = cfg.labels || {};
  const parsed = parseTierTags(file?.tags, labels);
  const notes = [];

  const ret = parsed.ret || str(labels.ret?.default) || 'normal';
  const use = parsed.use || str(labels.use?.default) || 'migration';
  const sec = parsed.sec || str(labels.sec?.default) || 'normal';
  const sizeClass = parsed.size || classifySize(file?.size, labels.size?.thresholdsMB);
  if (parsed.unknown.length) notes.push({ code: 'tags.unknown', detail: parsed.unknown });

  const dims = { ret, use, size: sizeClass, sec };
  const rulePath = [];
  let copies = [];
  let keep = null;
  let avoid = [];

  const matrix = cfg.ruleEngine?.baseMatrix || {};
  let cell = matrix?.[ret]?.[use] || null;
  if (cell) {
    rulePath.push(`base:${ret}.${use}`);
    const exception = cell.sizeExceptions?.[sizeClass];
    if (exception) {
      cell = { ...cell, ...exception };
      rulePath.push(`base:size-${sizeClass}`);
    }
  } else {
    // fail-closed 的反面：不空布局（空布局等于「没有目标」，容易被误读成全删），
    // 退回 normal 同 use，并留审计告警。
    const fallback = matrix?.normal?.[use] || matrix?.normal?.migration || { copies: [] };
    cell = fallback;
    rulePath.push(`unknownCell:${ret}.${use}->normal.${use}`);
    notes.push({ code: 'unknownCell', detail: `${ret}/${use}` });
  }

  copies = asArray(cell.copies).map((copy) => ({
    tier: str(copy.tier),
    count: Math.max(1, num(copy.count, 1)),
    offsite: copy.offsite === true,
  })).filter((copy) => copy.tier);
  keep = str(cell.keep) || null;
  avoid = asArray(cell.avoid).map(str);

  for (const rule of asArray(cfg.ruleEngine?.ensureRules)) {
    if (!matchWhen(rule?.when, dims) || !rule?.ensure?.tier) continue;
    const tier = str(rule.ensure.tier);
    const count = Math.max(1, num(rule.ensure.count, 1));
    const existing = copies.find((copy) => copy.tier === tier);
    if (existing) existing.count = Math.max(existing.count, count);
    else copies.push({ tier, count, offsite: false });
    rulePath.push(`ensure:${str(rule.id) || tier}`);
  }

  let encryptPolicy = 'never';
  let forbidSyncDisk = false;
  let secretRef = '';
  let audit = '';

  for (const guard of asArray(cfg.ruleEngine?.guardrails)) {
    if (!matchWhen(guard?.when, dims)) continue;
    const then = guard?.then || {};
    if (guard.mode === 'replace') {
      copies = asArray(then.copies).map((copy) => ({
        tier: str(copy.tier),
        count: Math.max(1, num(copy.count, 1)),
        offsite: copy.offsite === true,
      })).filter((copy) => copy.tier);
      keep = null;
      avoid = [];
      rulePath.push(`guardrail:${str(guard.id)}:replace`);
    } else {
      rulePath.push(`guardrail:${str(guard.id)}:augment`);
    }
    if (then.encrypt) {
      const next = then.encryptWhen ? 'if-untrusted' : 'always';
      if (ENCRYPT_RANK[next] > ENCRYPT_RANK[encryptPolicy]) encryptPolicy = next;
    }
    if (then.forbidTierProperty === 'isSyncDisk') forbidSyncDisk = true;
    if (then.secretRef) secretRef = str(then.secretRef);
    if (then.audit) audit = str(then.audit);
  }

  const spec = {
    fileKey: str(file?.fileKey),
    name: str(file?.name) || str(file?.fileKey).split('/').pop(),
    size: num(file?.size, 0),
    mtime: num(file?.mtime, 0),
    hash: str(file?.hash),
    incomplete: file?.incomplete === true,
    bundleId: str(file?.bundleId),
    sourceVolumeId: str(file?.sourceVolumeId),
    tags: parsed.raw,
    ret,
    use,
    sizeClass,
    sec,
    keep,
    avoid,
    copies,
    encryptPolicy,
    forbidSyncDisk,
    secretRef,
    audit,
    rulePath,
    notes,
    violations: [],
  };
  spec.violations = validateSpec(spec, cfg);
  return spec;
}

/** 合规校验：只报警，不自动改写布局（3-2-1-1-0 是目标，不是每个文件的硬指标）。 */
export function validateSpec(spec, config) {
  const cfg = config?.tierById ? config : normalizeConfig(config);
  const rules = cfg.ruleEngine?.validate || {};
  const dims = dimsOf(spec);
  if (asArray(rules.exempt).some((item) => matchWhen(item?.when, dims))) return [];
  if (spec.keep === 'index-only') return [];
  if (spec.ret !== 'hard') return [];

  const out = [];
  const slots = spec.copies.reduce((sum, copy) => sum + copy.count, 0);
  const minCopies = num(rules.hardMinCopies, 3);
  if (slots < minCopies) {
    out.push({ code: 'hard.copies', message: `hard 只有 ${slots} 份，要求 ≥${minCopies}`, severity: 'warn' });
  }
  if (num(rules.offsiteMin, 1) > 0 && !spec.copies.some((copy) => copy.offsite)) {
    out.push({ code: 'hard.offsite', message: 'hard 没有异地副本', severity: 'warn' });
  }
  if (num(rules.offlineMin, 1) > 0) {
    const hasOffline = spec.copies.some((copy) => cfg.tierById.get(copy.tier)?.alwaysOnline === false);
    if (!hasOffline) out.push({ code: 'hard.offline', message: 'hard 没有离线层副本', severity: 'warn' });
  }
  return out;
}

/**
 * 现状 diff：目标布局 vs `copies/` 里已有的事实。
 * 只产出动作（write / keep / blocked），不执行、不写任何东西。
 */
export function diffSpec(spec, copyIndex, config, ctx = {}) {
  const cfg = config?.tierById ? config : normalizeConfig(config);
  const records = copyIndex?.byFileKey?.get?.(spec.fileKey) || [];
  const placed = [];
  // 源自身就是一份「在场」：文件躺在哪块盘上，那块盘对应的 tier 已经有一份。
  // 不把这条算进去，会给「本来就在 Hot 盘上」的文件再复制一份 Hot（真实数据里多出 714 条假动作）。
  if (spec.sourceVolumeId) {
    const sourceDisk = `vol:${spec.sourceVolumeId}`;
    const sourceTier = tierOfDisk(sourceDisk, cfg) || tierOfDisk(spec.sourceVolumeId, cfg);
    if (sourceTier) placed.push({ tier: sourceTier, diskId: sourceDisk, source: true, record: null });
  }
  for (const record of records
    .filter((item) => item && item.status === 'active')
    .map((item) => ({ tier: tierOfDisk(item.targetId, cfg), diskId: str(item.targetId), record: item }))
    .filter((item) => item.tier)) {
    placed.push(record);
  }
  const online = ctx.onlineDiskIds instanceof Set ? ctx.onlineDiskIds : null;

  // 证据不足就不出写动作：算错目标层最多是多写一份，算错「已有副本」会直接导致删源。
  if (spec.incomplete) {
    return { fileKey: spec.fileKey, spec, actions: [], status: 'insufficient', placed };
  }

  const actions = [];
  for (const want of spec.copies) {
    const tier = cfg.tierById.get(want.tier);
    const have = placed.filter((item) => item.tier === want.tier).length;
    if (have >= want.count) {
      actions.push({ op: 'keep', tier: want.tier, have, want: want.count });
      continue;
    }
    if (!tier) {
      actions.push({ op: 'blocked', tier: want.tier, reason: '配置里没有这个 tier' });
      continue;
    }
    const candidates = tier.disks.filter((diskId) => !(spec.forbidSyncDisk && diskProps(diskId, cfg).isSyncDisk));
    if (!candidates.length) {
      actions.push({
        op: 'blocked',
        tier: want.tier,
        reason: tier.disks.length ? '该 tier 的盘全是同步盘，被护栏禁止' : 'tier 未登记任何盘',
      });
      continue;
    }
    const need = want.count - have;
    for (let index = 0; index < need; index += 1) {
      const diskId = candidates[index % candidates.length];
      const trust = mediaTrustOf(diskId, cfg);
      const props = diskProps(diskId, cfg);
      const encrypted = spec.encryptPolicy === 'always'
        || (spec.encryptPolicy === 'if-untrusted' && trust === 'untrusted');
      const offlineTarget = online
        ? (!online.has(diskId) && !online.has(bareDiskId(diskId)) && !diskId.startsWith('net:'))
        : !props.alwaysOnline;
      actions.push({
        op: 'write',
        tier: want.tier,
        diskId,
        trust,
        encrypted,
        offlineTarget,
        offsite: props.offsite || want.offsite === true,
      });
    }
  }

  let status = 'satisfied';
  if (spec.incomplete) status = 'insufficient';
  else if (spec.keep === 'index-only') status = 'index-only';
  else if (actions.some((action) => action.op === 'blocked')) status = 'blocked';
  else if (actions.some((action) => action.op === 'write')) {
    status = actions.some((action) => action.offlineTarget) ? 'waiting-offline' : 'needs-copy';
  }

  return { fileKey: spec.fileKey, spec, actions, status, placed };
}

/** 汇总：文件数、字节、状态分布、目标层占用、违规计数。 */
export function summarizeSpecs(diffs) {
  const list = asArray(diffs);
  const byStatus = {};
  const byTier = {};
  let bytes = 0;
  let violations = 0;
  let encryptedWrites = 0;
  for (const item of list) {
    const status = item?.status || 'unknown';
    byStatus[status] = (byStatus[status] || 0) + 1;
    bytes += num(item?.spec?.size, 0);
    violations += asArray(item?.spec?.violations).length;
    for (const action of asArray(item?.actions)) {
      if (action.op !== 'write') continue;
      byTier[action.tier] = (byTier[action.tier] || 0) + 1;
      if (action.encrypted) encryptedWrites += 1;
    }
  }
  return { files: list.length, bytes, byStatus, byTier, violations, encryptedWrites };
}

/**
 * 组装看板数据：配置 + 文件事实 + 副本索引 + 主机遥测 → 视图模型。
 * 数据来源由调用方（浏览器 / 脚本）负责，这里只做纯计算，方便单测。
 */
export function composeTierView(input = {}) {
  const degraded = [...asArray(input.degraded)];
  const bundles = asArray(input.bundles);
  const files = asArray(input.files);
  if (!input.rawConfig) {
    return { missingConfig: true, degraded, bundles, files };
  }
  const config = normalizeConfig(input.rawConfig);
  const index = input.copyIndex || { byFileKey: new Map(), byId: new Map() };
  const onlineDiskIds = new Set();
  for (const volumeId of Object.values(input.hostInfo?.volumes || {})) {
    if (!volumeId) continue;
    onlineDiskIds.add(str(volumeId));
    onlineDiskIds.add(`vol:${str(volumeId)}`);
  }
  const diffs = [];
  for (const file of files) {
    diffs.push(diffSpec(resolveSpec(file, config), index, config, { onlineDiskIds }));
  }
  const view = dashboardView({ config, diffs, hostInfo: input.hostInfo, copyIndex: index, generatedAt: input.generatedAt });
  view.degraded = [...new Set([...degraded, ...view.degraded])];
  view.bundles = bundles;
  view.configErrors = config.errors;
  return view;
}

/**
 * 看板视图模型：五个区块的数据全在这里算好，渲染层只负责拼 HTML。
 * 缺数据的来源显式标 `degraded`，不用 0 冒充「正常」。
 */
export function dashboardView(input = {}) {
  const cfg = input.config?.tierById ? input.config : normalizeConfig(input.config);
  const diffs = asArray(input.diffs);
  const summary = summarizeSpecs(diffs);
  const hostInfo = input.hostInfo || null;
  const copyIndex = input.copyIndex || null;
  const alerts = [];
  const degraded = [];

  // Stage 水位：tier → 盘 → 盘符 → volumeUsage。离线盘不进表，必须显式标 unknown。
  const stageTierId = cfg.watermark.stageTier;
  const stageTier = cfg.tierById.get(stageTierId) || null;
  const letterByVolume = new Map();
  for (const [letter, volumeId] of Object.entries(hostInfo?.volumes || {})) {
    if (volumeId) letterByVolume.set(str(volumeId), letter);
  }
  const usage = hostInfo?.volumeUsage || {};
  const stageDisks = [];
  for (const diskId of stageTier?.disks || []) {
    const letter = letterByVolume.get(bareDiskId(diskId)) || '';
    const row = letter ? usage[letter] : null;
    if (!hostInfo) {
      stageDisks.push({ diskId, letter, usedPercent: null, online: null });
      continue;
    }
    if (!letter) {
      stageDisks.push({ diskId, letter, usedPercent: null, online: false });
      degraded.push(`Stage 盘 ${diskId} 当前不在线，水位未知`);
      continue;
    }
    if (!row) {
      stageDisks.push({ diskId, letter, usedPercent: null, online: true });
      degraded.push(`Stage 盘 ${diskId}（${letter}:）在线但没有容量遥测，水位未知`);
      continue;
    }
    const usedPercent = num(row.usedPercent, 0) * 100;
    const over = usedPercent >= cfg.watermark.stageWarnPercent;
    stageDisks.push({ diskId, letter, usedPercent, online: true, over, freeBytes: num(row.freeBytes, 0) });
    if (over) alerts.push({ level: 'warn', code: 'stage.watermark', message: `Stage 盘 ${diskId}（${letter}:）已用 ${usedPercent.toFixed(1)}%，超过 ${cfg.watermark.stageWarnPercent}%` });
  }
  if (!stageTier) alerts.push({ level: 'error', code: 'stage.missing', message: `配置里没有 watermark.stageTier=${stageTierId} 这个层` });
  if (!hostInfo) degraded.push('没有拿到 /api/hostinfo，水位与在线状态都不可用');

  // 校验异常：copies 里已判 conflict / missing 的记录。
  let verifyAnomalies = 0;
  if (copyIndex?.byId) {
    for (const record of copyIndex.byId.values()) {
      if (record?.status === 'conflict' || record?.status === 'missing') verifyAnomalies += 1;
    }
  } else {
    degraded.push('没有读到 copies 索引，校验异常数不可用');
  }
  if (verifyAnomalies) alerts.push({ level: 'warn', code: 'copies.verify', message: `${verifyAnomalies} 条副本记录是 conflict/missing` });

  // 违规与证据缺口
  const insufficient = diffs.filter((item) => item.status === 'insufficient').length;
  if (insufficient) alerts.push({ level: 'error', code: 'evidence.insufficient', message: `${insufficient} 个文件所在 bundle 不完整或缺少 hash，不能据此判断达标` });
  if (summary.violations) alerts.push({ level: 'warn', code: 'policy.violations', message: `${summary.violations} 条 hard 规则校验未通过（副本数/异地/离线）` });
  for (const error of cfg.errors) alerts.push({ level: 'error', code: error.code, message: error.message });

  // 设备：按 tier 聚合已登记的盘，在线与否看 hostInfo.volumes + 遥测快照。
  const devices = [];
  for (const tier of cfg.tiers) {
    for (const diskId of tier.disks) {
      const props = diskProps(diskId, cfg);
      const letter = letterByVolume.get(bareDiskId(diskId)) || '';
      const online = diskId.startsWith('net:') ? null : (hostInfo ? Boolean(letter) : null);
      const usageRow = letter ? usage[letter] : null;
      devices.push({
        diskId,
        tier: tier.id,
        letter,
        online,
        isSyncDisk: props.isSyncDisk,
        offsite: props.offsite,
        trust: mediaTrustOf(diskId, cfg),
        usedPercent: usageRow ? num(usageRow.usedPercent, 0) * 100 : null,
        freeBytes: usageRow ? num(usageRow.freeBytes, 0) : null,
        lastSeenAt: num(input.deviceSeen?.[diskId], 0) || null,
      });
    }
  }

  // 待写队列：阶段 0/1 没有 pending 事实，这里只列「规则算出的写动作」。
  const queue = [];
  for (const item of diffs) {
    for (const action of asArray(item.actions)) {
      if (action.op !== 'write') continue;
      queue.push({
        fileKey: item.fileKey,
        name: item.spec?.name || '',
        size: num(item.spec?.size, 0),
        from: item.spec?.sourceVolumeId ? (tierOfDisk(item.spec.sourceVolumeId, cfg) || '—') : '—',
        to: action.tier,
        diskId: action.diskId,
        encrypted: action.encrypted === true,
        offlineTarget: action.offlineTarget === true,
        status: 'waiting',
        reason: (item.spec?.rulePath || []).join(' → '),
      });
    }
  }
  queue.sort((a, b) => b.size - a.size);

  // 空间预检：目标盘剩余空间装不下这批写动作就提前说，别等执行到一半才发现。
  const needByDisk = new Map();
  for (const row of queue) {
    needByDisk.set(row.diskId, (needByDisk.get(row.diskId) || 0) + row.size);
  }
  for (const device of devices) {
    const need = needByDisk.get(device.diskId) || 0;
    if (!need || device.freeBytes == null) continue;
    if (need > device.freeBytes * 0.9) {
      alerts.push({
        level: 'warn',
        code: 'capacity.short',
        message: `${device.diskId} 需要写入 ${formatSize(need)}，可用 ${formatSize(device.freeBytes)}，装不下（按 90% 上限）`,
      });
    }
  }

  const files = diffs.map((item) => ({
    fileKey: item.fileKey,
    name: item.spec?.name || '',
    size: num(item.spec?.size, 0),
    tier: item.spec?.sourceVolumeId ? (tierOfDisk(`vol:${item.spec.sourceVolumeId}`, cfg) || '—') : '—',
    tags: (item.spec?.tags || []).filter((tag) => /^(ret|use|size|sec):/.test(tag)),
    status: item.status,
    targets: [...new Set(asArray(item.actions).filter((action) => action.op === 'write').map((action) => `${action.tier}:${action.diskId}`))],
    rulePath: (item.spec?.rulePath || []).join(' → '),
    violations: asArray(item.spec?.violations).map((violation) => violation.code),
  }));

  return {
    generatedAt: num(input.generatedAt, Date.now()),
    configErrors: cfg.errors,
    cards: {
      stage: {
        tier: stageTierId,
        disks: stageDisks,
        worstPercent: stageDisks.reduce((max, row) => (row.usedPercent == null ? max : Math.max(max, row.usedPercent)), -1),
        warnPercent: cfg.watermark.stageWarnPercent,
      },
      queue: { total: queue.length, overdue: 0, pendingLanded: false },
      online: {
        total: devices.filter((device) => device.online !== null).length,
        online: devices.filter((device) => device.online === true).length,
      },
      verify: { anomalies: verifyAnomalies },
    },
    alerts,
    degraded,
    devices,
    queue,
    files,
    summary,
    tiers: cfg.tiers.map((tier) => ({
      id: tier.id,
      disks: tier.disks,
      alwaysOnline: tier.alwaysOnline,
      isSyncDisk: tier.isSyncDisk,
      offsite: tier.offsite,
    })),
  };
}
// 分层存储（tiered storage）规则内核：纯函数，无 DOM、无 fs、无网络。
//
// 浏览器（状态看板）与 Node（scripts/tier-plan.mjs）共用同一份实现，避免两套口径算出
// 不一样的布局 —— 「离线算一套、页面显示另一套」是这类系统最容易出的事故。
//
// 三条硬约定：
// 1. 任何布局都带 `rulePath`：必须能说清自己被哪条规则改过，否则算错无法排查。
// 2. 这里只算「目标布局 + 缺口」，不决定「源能不能删」。删源是执行阶段的事。
// 3. 证据不足（bundle partial / 没算出 hash）的节点一律标 `insufficient`，不得当成达标。

import {
  DEFAULT_MAX_PERCENT,
  capacityOf,
  placementPolicy,
  planRebalance,
  planRedundancy,
  pickPlacement,
  rankDisks,
} from './tier-placement.js';
import { parseQuotaSize } from './tier-storage.js';
import { isNetRef, netDirOf } from './storage-ref.js';
import { fileKeyFromSource } from './file-key.js';

export { capacityOf, placementPolicy, planRebalance, planRedundancy };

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

/** 字节数要么是真实数字，要么是 null（未知）。Number(null)===0，不能用 num() 兜底。 */
function bytesOrNull(value) {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 单卷容量上限：1 PiB。超过它只可能是虚拟盘/占位值
 * （实测本机 U: 报 2^50 字节、已用 0，Windows 对这种未就绪的虚拟盘就是给个哨兵值）。
 * 这种卷仍然列出来，但不计入总容量——否则一块虚拟盘就能把「总容量」顶到 1 PB。
 */
const IMPLAUSIBLE_VOLUME_BYTES = 2 ** 50;

function suspectVolumeSize(sizeBytes) {
  return sizeBytes != null && sizeBytes >= IMPLAUSIBLE_VOLUME_BYTES;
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
  // 存储引用有两种写法：配置里是 `net:Lanzou-1` / `vol:A401-6B8F`，而副本账本里的 `targetId`
  // 和扫描出来的 `volumeId` 都是裸名。少了这层别名，盘明明挂进了层，查表却一字不中——
  // 副本就成了「不属于任何层」的孤儿，冗余和达标都算不出来。
  // 别名只在正式引用之外补一条兜底，不参与冲突判定（`vol:1EFA-B734` 与 `1EFA-B734-1` 这类不冲突）。
  for (const tier of tiers) {
    for (const disk of tier.disks) {
      const bare = /^(?:net|vol):(.+)$/i.exec(disk)?.[1];
      if (!bare || diskToTier.has(bare)) continue;
      diskToTier.set(bare, diskToTier.get(disk) || tier.id);
    }
  }

  const labels = source.labels && typeof source.labels === 'object' ? source.labels : {};

  // 标签别名：普通标签（ARCHIVE / 备份 / 工程）映射成 ret:/use: 这类维度标签。
  // 值必须落在本维度已登记的取值里，否则这条别名永远解析不出来——必须在页面上说出来。
  for (const [alias, mapped] of Object.entries(labels.aliases && typeof labels.aliases === 'object' ? labels.aliases : {})) {
    const name = str(alias).trim();
    if (!name) {
      errors.push({ code: 'alias.name', message: 'labels.aliases 里有空的别名' });
      continue;
    }
    const dims = asArray(mapped).map(str).filter(Boolean);
    if (!dims.length) {
      errors.push({ code: 'alias.empty', message: `别名 ${name} 没有任何映射` });
      continue;
    }
    const seenDims = new Set();
    for (const item of dims) {
      const match = /^(ret|use|size|sec):(.+)$/.exec(item);
      if (!match) {
        errors.push({ code: 'alias.format', message: `别名 ${name} 的映射 ${item} 不是 维度:值 形式` });
        continue;
      }
      const [, dim, value] = match;
      const allowed = asArray(labels?.[dim]?.values).map(str);
      if (allowed.length && !allowed.includes(value)) {
        errors.push({
          code: 'alias.invalid',
          message: `别名 ${name} 映射到 ${dim}:${value}，但 ${dim} 只有 ${allowed.join('/')}`,
        });
      }
      if (seenDims.has(dim)) {
        errors.push({ code: 'alias.duplicate-dim', message: `别名 ${name} 重复映射了 ${dim}，只有最后一个会生效` });
      }
      seenDims.add(dim);
    }
  }

  const mediaTrust = source.mediaTrust && typeof source.mediaTrust === 'object' ? source.mediaTrust : {};
  const ruleEngine = source.ruleEngine && typeof source.ruleEngine === 'object' ? source.ruleEngine : {};
  const watermark = source.watermark && typeof source.watermark === 'object' ? source.watermark : {};

  // 介质属性按「盘」登记，tier 上的同名字段只作为默认值。
  // 一个 tier 里可能既有同步盘又有本地盘（Hot 就是），只按 tier 判断 isSyncDisk 会误伤。
  //
  // 容量策略也在这层登记（maxPercent / keepFreeBytes / weight）：
  // 同一层里 39 GB 的 U 盘和 2 TB 的机械盘不能按同一个水位对待。
  const disks = new Map();
  for (const [diskId, props] of Object.entries(source.disks && typeof source.disks === 'object' ? source.disks : {})) {
    if (!diskId || !props || typeof props !== 'object') continue;
    disks.set(str(diskId), {
      isSyncDisk: props.isSyncDisk === true,
      alwaysOnline: props.alwaysOnline !== false,
      offsite: props.offsite === true,
      trust: props.trust === 'trusted' ? 'trusted' : (props.trust === 'untrusted' ? 'untrusted' : null),
      maxPercent: props.maxPercent == null ? null : num(props.maxPercent, DEFAULT_MAX_PERCENT),
      keepFreeBytes: props.keepFreeBytes == null ? null : Math.max(0, num(props.keepFreeBytes, 0)),
      weight: props.weight == null ? null : Math.max(0.01, num(props.weight, 1)),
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
  const aliases = new Map();
  for (const [alias, mapped] of Object.entries(labels?.aliases || {})) {
    const key = str(alias).trim().toLowerCase();
    if (!key) continue;
    const dims = asArray(mapped).map(str)
      .map((item) => item.trim())
      .filter((item) => /^(ret|use|size|sec):.+/.test(item));
    if (dims.length) aliases.set(key, dims);
  }

  const out = { ret: null, use: null, size: null, sec: null, raw: [], unknown: [], aliased: [] };
  // 第一遍只认「普通标签」，把它按别名摊成维度标签。别名不区分大小写：
  // ufs 里既有 ARCHIVE 也有 Archive，人不会记得自己当初怎么写的。
  const expanded = [];
  for (const item of asArray(tags)) {
    if (typeof item !== 'string') continue;
    const tag = item.trim();
    if (!tag) continue;
    out.raw.push(tag);
    const mapped = aliases.get(tag.toLowerCase());
    if (!mapped) continue;
    out.aliased.push({ tag, dims: [...mapped] });
    expanded.push(...mapped);
  }

  const fromAliasDim = new Set();
  const assign = (tag, fromAlias) => {
    const match = /^(ret|use|size|sec):(.+)$/.exec(tag);
    if (!match) return;
    const [, dim, value] = match;
    const allowed = known[dim];
    if (allowed && !allowed.has(value)) {
      out.unknown.push({ tag, reason: 'value-not-in-config', viaAlias: fromAlias });
      return;
    }
    if (out[dim] === null) {
      out[dim] = value;
      if (fromAlias) fromAliasDim.add(dim);
      return;
    }
    // 别名之间不互相告警；显式标签可以覆盖别名展开来的值。
    if (fromAlias) return;
    if (fromAliasDim.has(dim)) {
      out[dim] = value;
      fromAliasDim.delete(dim);
      return;
    }
    if (out[dim] !== value) out.unknown.push({ tag, reason: 'duplicate-dimension' });
  };

  for (const tag of expanded) assign(tag, true);
  for (const tag of out.raw) assign(tag, false);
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

/**
 * 卷 → 物理盘。`hostInfo.physicalDisks` 是「一块盘 + 它的 letters/volumeIds」，
 * 摊平成「卷号 → { label, model, key }」；key 用来判「两块卷是不是同一块盘」。
 */
export function physicalDiskOf(hostInfo) {
  const map = new Map();
  for (const [index, disk] of Object.entries(hostInfo?.physicalDisks || {})) {
    if (!disk || typeof disk !== 'object') continue;
    const id = String(disk.diskNumber ?? index);
    const key = `pd:${str(disk.serial) || id}`;
    const entry = { label: `盘#${id}`, serial: str(disk.serial), model: str(disk.model).trim(), key };
    for (const volumeId of asArray(disk.volumeIds)) {
      map.set(str(volumeId).toLowerCase(), entry);
    }
  }
  return map;
}

/**
 * 主机磁盘归并文档 → 「卷号 → 盘符 / 主机 / SN」。
 *
 * 退役页的「核对状态」只有卷号（`vol:A47A-8033`），那几块盘当下没挂上来，
 * `/api/hostinfo` 里自然没有盘符。归并文档里还留着上一次遥测看到的盘符、主机与 SN，
 * 拿它把「哪块盘」说清楚；查不到就留空，不猜。
 *
 * 键是小写裸卷号（去掉 `vol:` 前缀），值形如 `{ letter: 'G:', host: 'RICHARD', serial: '' }`。
 */
export function volumeHintsFromHostDisksDoc(doc) {
  const out = {};
  const put = (volumeId, hint) => {
    const key = str(volumeId).trim().toLowerCase().replace(/^vol:/, '');
    if (!key) return;
    const next = { ...(out[key] || {}) };
    for (const [field, value] of Object.entries(hint || {})) {
      const text = str(value).trim();
      if (text) next[field] = text;
    }
    if (Object.keys(next).length) out[key] = next;
  };
  // 1) 卷自身：盘符、遥测主机、手工 / 遥测带的 SN。
  for (const volume of asArray(doc?.volumes)) {
    const id = volume?.volumeId;
    if (!id) continue;
    const tel = volume.telemetry || {};
    const letter = str(volume.drive).trim().toUpperCase().replace(/:$/, '');
    put(id, {
      letter: letter ? `${letter}:` : '',
      host: tel.hostname || tel.deviceName || volume.sourceHost || '',
      serial: volume.manualSerial || tel.serial || '',
    });
  }
  // 2) 归并树：卷挂在哪块盘下，那块盘的 serial 就是它的 SN。
  for (const host of asArray(doc?.hosts)) {
    for (const disk of asArray(host?.disks)) {
      const serial = str(disk?.serial).trim();
      if (!serial) continue;
      for (const volume of asArray(disk?.volumes)) {
        const id = typeof volume === 'string' ? volume : volume?.volumeId;
        if (id) put(id, { serial });
      }
    }
  }
  return out;
}

export function disksOfTier(tierId, config) {  return config?.tierById?.get(str(tierId))?.disks || [];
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

/**
 * 配置里已经点名的副本目标（层的挂盘 + 磁盘字典的键）。
 *
 * 读 `copies/` 时用它兜底：那层目录列表可能落后，新建的目标目录第一次出现时
 * 不一定列得到，只按列表遍历会整个目标都漏掉 —— 表现就是「搬完了、副本数没增加」。
 */
export function copyTargetsOfConfig(rawConfig) {
  const out = new Set();
  for (const tier of Array.isArray(rawConfig?.tiers) ? rawConfig.tiers : []) {
    for (const disk of Array.isArray(tier?.disks) ? tier.disks : []) {
      if (disk) out.add(String(disk));
    }
  }
  const disks = rawConfig?.disks;
  const ids = disks instanceof Map ? [...disks.keys()] : Object.keys(disks || {});
  for (const id of ids) out.add(String(id));
  return [...out];
}

/** bundle 源 + 节点 rel → fileKey。实现只有 file-key.js 的 fileKeyFromSource 一处。 */
export function fileKeyForNode(meta, rel, hostId = 'pc') {
  return fileKeyFromSource(meta?.source || {}, rel, hostId);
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
 * 四个标签维度的默认释义：页面要能自解释，不然 `ret:hard` 这种值没人懂。
 * 配置里写了 `labels.<dim>.meanings[值]` 就以配置为准（覆盖默认），没写就用这里。
 */
const LABEL_MEANINGS = {
  ret: {
    hard: '最高保留：不能丢，给 3 份以上并校验哈希',
    normal: '普通：常规文件，一般 2 份（热 + 冷）',
    easy: '可弃：随时能重下或重建，1 份，或只留索引',
  },
  use: {
    frequent: '日常在用：必须有热层那一份，打开要快',
    migration: '搬运 / 中转中：按标准配置即可',
    rare: '冷存：很少打开，只放冷层与归档，不进热层',
  },
  size: {
    small: '小文件：小于第一档阈值',
    medium: '中等：介于两档阈值之间',
    large: '大文件：超过第二档阈值，会触发体积例外与补热层规则',
  },
  sec: {
    normal: '普通内容：不额外处理',
    private: '私有文件：目标介质不可信时加密',
    license: '许可证 / 授权：强制加密、禁写同步盘、留审计',
  },
};

/** 某维度某个值的释义：配置覆盖优先，其次内置默认，最后空串（页面自行省略）。 */
export function labelMeaning(dim, value, rawConfig) {
  const override = rawConfig?.labels?.[dim]?.meanings?.[value];
  if (typeof override === 'string' && override.trim()) return override.trim();
  return LABEL_MEANINGS[dim]?.[value] || '';
}

/**
 * `ruleEngine.unknownCell` 归一。
 *
 * 旧配置里它是一句中文说明（`"fallback-to-normal + 审计告警"`），代码从来没读过这段文字，
 * 兜底行为是写死在 resolveSpec 里的。现在支持对象形式才真正可调：
 *   `{ "to": "normal", "audit": true }`
 * 字符串形式只当 legacy 保留读取、不改变行为，`legacy: true` 供页面提示。
 */
export function unknownCellPolicy(ruleEngine) {
  const raw = ruleEngine?.unknownCell;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { to: str(raw.to) || 'normal', audit: raw.audit !== false, legacy: false };
  }
  return { to: 'normal', audit: true, legacy: typeof raw === 'string' && raw.trim() !== '' };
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
  // 别名是「为什么这个文件落在这格」的一部分，必须留在规则路径里，否则页面上看不出依据。
  for (const alias of parsed.aliased || []) {
    rulePath.push(`alias:${alias.tag}→${alias.dims.join(',')}`);
  }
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
    // 退回 `ruleEngine.unknownCell.to` 指定的那一行（缺省 normal）的同 use 格，并留审计告警。
    const policy = unknownCellPolicy(cfg.ruleEngine);
    const fallback = matrix?.[policy.to]?.[use]
      || matrix?.normal?.[use]
      || matrix?.normal?.migration
      || { copies: [] };
    cell = fallback;
    rulePath.push(`unknownCell:${ret}.${use}->${policy.to}.${use}`);
    notes.push({ code: 'unknownCell', detail: `${ret}/${use}`, to: policy.to, audit: policy.audit });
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
    rel: str(file?.rel),
    year: str(file?.year),
    source: file?.source || null,
    size: num(file?.size, 0),
    mtime: num(file?.mtime, 0),
    hash: str(file?.hash),
    incomplete: file?.incomplete === true,
    bundleId: str(file?.bundleId),
    sourceVolumeId: str(file?.sourceVolumeId),
    tags: parsed.raw,
    aliasedTags: asArray(parsed.aliased).map((alias) => alias.tag),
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
  // 层外副本：盘的层归属没登记，`tierOfDisk` 折算不出层。这些记录在下面 `placed` 的过滤里
  // 会被整条丢掉——账上明明有几份、页面上却一行看不见，冗余块就会显得「什么都没有」。
  // 判定口径不变（层外的不进 placed、不参与份数），但要单独交出来，让页面能把这件事说出来。
  const offTier = [];
  for (const record of records) {
    if (!record || record.status !== 'active') continue;
    if (tierOfDisk(record.targetId, cfg)) continue;
    offTier.push({
      recordId: str(record.id),
      diskId: str(record.targetId),
      remotePath: str(record.remotePath),
      size: Number(record.size) || 0,
    });
  }
  const online = ctx.onlineDiskIds instanceof Set ? ctx.onlineDiskIds : null;
  // 物理盘：一个盘上可以有几个卷（J: 和 K: 同在一块 USB 盘上），
  // 副本按卷分身不算冗余，坏一块盘两份一起没。要求异地的层必须落在另一块物理盘上。
  const physicalOf = typeof ctx.physicalOf === 'function' ? ctx.physicalOf : () => null;
  const physicalKeyOf = (diskId) => physicalOf(diskId)?.key || '';
  const usedPhysical = new Set(placed.map((item) => physicalKeyOf(item.diskId)).filter(Boolean));
  const usedPhysicalLabels = new Set(placed.map((item) => physicalOf(item.diskId)?.label).filter(Boolean));

  // 证据不足就不出写动作：算错目标层最多是多写一份，算错「已有副本」会直接导致删源。
  if (spec.incomplete) {
    return { fileKey: spec.fileKey, spec, actions: [], status: 'insufficient', placed, offTier };
  }

  const actions = [];
  // 一份规则要几份副本：`keep` 与 `write` 加起来才是全部槽位。
  // 队列里同一文件会出现多行（Hot 一行、Cold 一行），行上带「第 k/n 份」
  // 才能一眼看出它们是同一份规则的多个副本，而不是重复排了两遍。
  const copySlots = spec.copies.reduce((sum, want) => sum + want.count, 0);
  let copySeq = 0;
  for (const want of spec.copies) {
    const tier = cfg.tierById.get(want.tier);
    const have = placed.filter((item) => item.tier === want.tier).length;
    if (have >= want.count) {
      copySeq += want.count;
      actions.push({ op: 'keep', tier: want.tier, have, want: want.count });
      continue;
    }
    if (!tier) {
      actions.push({ op: 'blocked', tier: want.tier, reason: '配置里没有这个 tier' });
      copySeq += want.count;
      continue;
    }
    const candidates = tier.disks.filter((diskId) => !(spec.forbidSyncDisk && diskProps(diskId, cfg).isSyncDisk));
    if (!candidates.length) {
      actions.push({
        op: 'blocked',
        tier: want.tier,
        reason: tier.disks.length ? '该 tier 的盘全是同步盘，被护栏禁止' : 'tier 未登记任何盘',
      });
      copySeq += want.count;
      continue;
    }
    const need = want.count - have;
    const requiresOffsite = want.offsite === true || tier.offsite === true;
    // 选盘的上下文：容量遥测 + 每块盘自己的水位策略。
    // 没有遥测时 assessDisk 一律返回 unknown，rankDisks 保持传入顺序，等于退回旧行为。
    const placementCtx = {
      needBytes: num(spec.size, 0),
      letterByVolume: ctx.letterByVolume,
      volumeUsage: ctx.volumeUsage,
      netCapacity: ctx.netCapacity,
      policyOf: (diskId) => placementPolicy(diskId, cfg),
    };
    for (let index = 0; index < need; index += 1) {
      const fresh = candidates.filter((diskId) => !usedPhysical.has(physicalKeyOf(diskId)));
      if (!fresh.length && requiresOffsite) {
        actions.push({
          op: 'blocked',
          tier: want.tier,
          reason: `${want.tier} 要求异地，但可用的盘都和已有副本在同一块物理盘上（${[...usedPhysicalLabels].join('、') || '本机盘'}）`,
        });
        continue;
      }
      const pool = fresh.length ? fresh : candidates;
      // 按「写完剩余比例 × 权重」挑，满盘/越水位直接跳过；一块都放不下时把原因说出来。
      const picked = pickPlacement(pool, placementCtx);
      if (!picked.diskId) {
        actions.push({
          op: 'blocked',
          tier: want.tier,
          reason: `${want.tier} 的 ${pool.length} 块盘都放不下 ${formatSize(num(spec.size, 0))}：${picked.reason}`,
        });
        continue;
      }
      const diskId = picked.diskId;
      const trust = mediaTrustOf(diskId, cfg);
      const props = diskProps(diskId, cfg);
      const encrypted = spec.encryptPolicy === 'always'
        || (spec.encryptPolicy === 'if-untrusted' && trust === 'untrusted');
      const offlineTarget = online
        ? (!online.has(diskId) && !online.has(bareDiskId(diskId)) && !diskId.startsWith('net:'))
        : !props.alwaysOnline;
      const physical = physicalOf(diskId);
      const samePhysicalDisk = Boolean(physicalKeyOf(diskId)) && usedPhysical.has(physicalKeyOf(diskId));
      usedPhysical.add(physicalKeyOf(diskId));
      if (physical) usedPhysicalLabels.add(physical.label);
      actions.push({
        op: 'write',
        tier: want.tier,
        diskId,
        trust,
        encrypted,
        offlineTarget,
        offsite: props.offsite || want.offsite === true,
        physicalDisk: physical || null,
        samePhysicalDisk,
        copySeq: copySeq + index + 1,
        copySlots,
        // 为什么落在这块盘：页面直接显示，避免「同样两份，为什么这次全塞进小盘」。
        placementReason: picked.reason,
        placementSoft: picked.soft === true,
        usedPercentAfter: picked.assessment?.usedPercentAfter ?? null,
      });
    }
    copySeq += want.count;
  }

  let status = 'satisfied';
  if (spec.incomplete) status = 'insufficient';
  else if (spec.keep === 'index-only') status = 'index-only';
  else if (actions.some((action) => action.op === 'blocked')) status = 'blocked';
  else if (actions.some((action) => action.op === 'write')) {
    status = actions.some((action) => action.offlineTarget) ? 'waiting-offline' : 'needs-copy';
  }

  return { fileKey: spec.fileKey, spec, actions, status, placed, offTier };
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
  const fleet = buildFleet({ identity: input.identity, hostInfo: input.hostInfo });
  // 没连上数据组和「连上了但没配置」是两件事：前者一个字节都没读到，
  // 这时说「数据链路是通的，只缺配置」会把人引到错的方向。
  const noGroup = input.connected === false;
  if (!input.rawConfig) {
    return { missingConfig: true, noGroup, degraded, bundles, files, fleet };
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
  // 网盘登记里的手填容量：net: 目标没有盘符遥测，但选盘 / 水位也要有同一套容量口径。
  const netCapacity = new Map();
  const netLabels = new Map();
  for (const entry of asArray(input.netDrives)) {
    const dir = str(entry?.dir).trim();
    if (!dir) continue;
    const ref = `net:${dir}`;
    const sizeBytes = parseQuotaSize(str(entry?.total)) || null;
    const freeBytes = parseQuotaSize(str(entry?.free));
    const usedPercent = sizeBytes && freeBytes != null ? 1 - freeBytes / sizeBytes : null;
    netCapacity.set(ref, {
      diskId: ref,
      letter: '',
      sizeBytes,
      freeBytes,
      usedPercent,
    });
    netLabels.set(ref, str(entry?.label || entry?.name || entry?.email || dir).trim() || dir);
  }
  const physicalMap = physicalDiskOf(input.hostInfo);
  const physicalOfDisk = (diskId) => physicalMap.get(bareDiskId(diskId).toLowerCase()) || null;
  // 选盘要按真实剩余空间算，所以把「卷 → 盘符」「盘符 → 容量」也带进 diff。
  const letterByVolume = new Map();
  for (const [letter, volumeId] of Object.entries(input.hostInfo?.volumes || {})) {
    if (volumeId) letterByVolume.set(str(volumeId), letter);
  }
  const volumeUsage = input.hostInfo?.volumeUsage || {};
  for (const file of files) {
    const spec = resolveSpec(file, config);
    // 源文件绝对路径：判定「原版该不该退役」时要拿它去核存在性、也要交给执行器删。
    // 和待写执行器共用同一个拼法（`volumeAbsolutePath`），别各写一套。
    const sourceKind = str(spec?.source?.kind);
    const sourcePath = sourceKind === 'volume'
      ? volumeAbsolutePath(letterByVolume.get(str(spec?.source?.volumeId)), spec?.source?.rel, spec?.rel)
      : sourceKind === 'local' && spec?.source?.path
        ? volumeAbsolutePath('', spec.source.path, spec.rel) || `${str(spec.source.path).replace(/[\\/]+$/, '')}\\${str(spec.rel).split('/').join('\\')}`
        : '';
    diffs.push(diffSpec({ ...spec, sourcePath }, index, config, {
      onlineDiskIds,
      physicalOf: physicalOfDisk,
      letterByVolume,
      volumeUsage,
      netCapacity,
    }));
  }
  const view = dashboardView({ config, diffs, hostInfo: input.hostInfo, netCapacity, netLabels, copyIndex: index, generatedAt: input.generatedAt, fleet, layoutByLetter: input.layoutByLetter, redundancyExistence: input.redundancyExistence, sourceExistence: input.sourceExistence });
  view.degraded = [...new Set([...degraded, ...view.degraded])];
  // 渲染层要用它把「vol:XXXX」翻成盘符 / 盘号 / SN（核对状态那一段的卷引用要能点）。
  view.hostInfo = input.hostInfo || null;
  // 没挂在这台机器上的盘，hostInfo 里没有盘符；主机磁盘归并文档里有，按卷号备一份。
  view.volumeHints = input.volumeHints || null;
  view.bundles = bundles;
  view.configErrors = config.errors;
  view.fleet = fleet;
  return view;
}

/**
 * 全系统存储总览：主机 → 盘 → 卷，本机带实时空间。
 *
 * 两路数据：身份注册表说「谁是谁、谁属于谁」，/api/hostinfo 说「本机每个卷还剩多少」。
 * 远端主机拿不到空间就留 null，渲染层显示「未知」——绝不用 0 冒充「用满了」或「空着」。
 * 本机以 hostinfo 为准（那是实时值），注册表里本机多出来的卷（例如已经拔掉的盘）再补进来。
 */
export function buildFleet({ identity, hostInfo } = {}) {
  // 空间要么是真实数字，要么是 null（未知）。Number(null) === 0，不能用 num() 兜底。
  const bytesOf = bytesOrNull;
  const devices = asArray(identity?.devices);
  const ofType = (type) => devices.filter((d) => d?.type === type);
  const aliasValue = (device, kind) => asArray(device?.aliases).find((a) => a?.kind === kind)?.value || '';
  const hostnameOf = (device) => aliasValue(device, 'hostname') || asArray(device?.links?.hostnames)[0] || '';

  const localName = str(hostInfo?.host).toLowerCase();
  const localMachine = str(hostInfo?.machineId).toLowerCase();
  const usage = hostInfo?.volumeUsage || {};
  const letterByVolume = new Map();
  for (const [letter, volumeId] of Object.entries(hostInfo?.volumes || {})) {
    if (volumeId) letterByVolume.set(str(volumeId).toLowerCase(), letter);
  }
  // 没有同步组、只有本机时 links.diskIds 是空的，卷表里「所在盘」就全是 —，
  // 看不出 J: 和 K: 是同一块盘。本机能拿到物理盘就按物理盘补上。
  const physicalMap = physicalDiskOf(hostInfo);

  const groups = new Map();
  const ensureGroup = (key, seed = {}) => {
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        name: seed.name || key,
        machineId: seed.machineId || '',
        isLocal: false,
        volumes: [],
        disks: [],
      });
    }
    return groups.get(key);
  };

  // 主机实体：名字优先主机名（规范 ID 往往是 UUID，给人看没意义）
  const groupByHostname = new Map();
  for (const host of ofType('host')) {
    const hostname = hostnameOf(host);
    const id = str(host.id);
    const group = ensureGroup(`id:${id.toLowerCase()}`, {
      name: hostname || (host.primaryName && host.primaryName !== id ? host.primaryName : id),
      machineId: id,
    });
    if (hostname) groupByHostname.set(hostname.toLowerCase(), group);
    if (localMachine && id.toLowerCase() === localMachine) group.isLocal = true;
    if (localName && hostname.toLowerCase() === localName) group.isLocal = true;
  }

  const volumeRows = [];
  for (const volume of ofType('volume')) {
    const volumeId = str(volume.id);
    const hostname = hostnameOf(volume);
    let group = hostname
      ? (groupByHostname.get(hostname.toLowerCase()) || ensureGroup(`name:${hostname.toLowerCase()}`, { name: hostname }))
      : null;
    if (!group) group = ensureGroup('unknown', { name: '未归属主机' });
    if (localName && hostname.toLowerCase() === localName) group.isLocal = true;

    const letter = aliasValue(volume, 'driveLetter').replace(/:$/, '');
    // 空间只有本机拿得到：按主机名或「卷 ID 出现在 hostinfo.volumes 里」判定
    const isLocalVolume = (localName && hostname.toLowerCase() === localName)
      || (!hostname && letterByVolume.has(volumeId.toLowerCase()));
    // 在线与否只能对「本机」下结论：挂载了就是在线的，没挂载就是离线；远端一律未知。
    const mounted = letterByVolume.has(volumeId.toLowerCase());
    const row = isLocalVolume ? usage[letter || letterByVolume.get(volumeId.toLowerCase())] : null;

    const diskIds = asArray(volume?.links?.diskIds).map(str).filter(Boolean);
    // 卷在哪块盘上，以本机实测（hostinfo.physicalDisks）为准：注册表里的 links.diskIds
    // 是历史写入的，插拔、换口之后会指错盘。远端主机拿不到实测，才退回注册表。
    const measuredDisk = physicalMap.get(volumeId.toLowerCase());
    const sizeBytes = row ? bytesOf(row.sizeBytes) : null;
    volumeRows.push({
      volumeId,
      hostKey: group.key,
      letter: letter || letterByVolume.get(volumeId.toLowerCase()) || '',
      label: aliasValue(volume, 'volumeLabel'),
      online: isLocalVolume ? mounted : null,
      sizeBytes,
      suspectSize: suspectVolumeSize(sizeBytes),
      freeBytes: row ? bytesOf(row.freeBytes) : null,
      usedPercent: row?.usedPercent == null ? null : num(row.usedPercent, 0) * 100,
      // 实测优先：序列号 → 注册表 links → 实测的「盘#N」兜底。
      // 卷表这列跟「磁盘」表用同一个标识（序列号），两处对得上才谈得上「同一块盘」。
      diskId: measuredDisk?.serial || diskIds[0] || (isLocalVolume ? (measuredDisk?.label || '') : ''),
      diskIdFromHostInfo: Boolean(measuredDisk?.serial),
    });
    for (const id of diskIds) if (!group.disks.includes(id)) group.disks.push(id);
  }

  // 盘：优先跟着它上面的卷找主机；卷没了才退回盘自己的 hostname 别名
  const diskRows = [];
  for (const disk of ofType('disk')) {
    const diskId = str(disk.id);
    const volumeIds = asArray(disk?.links?.volumeIds).map(str).filter(Boolean);
    let group = null;
    for (const volumeId of volumeIds) {
      const owner = volumeRows.find((row) => row.volumeId.toLowerCase() === volumeId.toLowerCase());
      if (owner) { group = groups.get(owner.hostKey); break; }
    }
    if (!group) {
      const hostname = hostnameOf(disk);
      group = hostname
        ? (groupByHostname.get(hostname.toLowerCase()) || ensureGroup(`name:${hostname.toLowerCase()}`, { name: hostname }))
        : ensureGroup('unknown', { name: '未归属主机' });
    }
    const online = volumeIds.some((volumeId) => letterByVolume.has(volumeId.toLowerCase()));
    diskRows.push({
      diskId,
      hostKey: group.key,
      model: disk.primaryName && disk.primaryName !== diskId ? disk.primaryName : '',
      serial: '',
      letters: [],
      volumeIds,
      sizeBytes: null,
      suspectSize: false,
      usedPercent: null,
      online: volumeIds.length ? online : null,
    });
    if (!group.disks.includes(diskId)) group.disks.push(diskId);
  }

  const hosts = [...groups.values()].map((group) => {
    const volumes = volumeRows.filter((row) => row.hostKey === group.key);
    const known = volumes.filter((row) => row.sizeBytes != null && row.freeBytes != null && !row.suspectSize);
    return {
      key: group.key,
      name: group.name,
      machineId: group.machineId,
      isLocal: group.isLocal,
      disks: diskRows.filter((row) => row.hostKey === group.key),
      volumes,
      diskCount: diskRows.filter((row) => row.hostKey === group.key).length,
      volumeCount: volumes.length,
      sizeBytes: known.length ? known.reduce((sum, row) => sum + num(row.sizeBytes, 0), 0) : null,
      freeBytes: known.length ? known.reduce((sum, row) => sum + num(row.freeBytes, 0), 0) : null,
      spaceKnownVolumes: known.length,
    };
  });

  // 本机兜底：注册表还没登记本机时，hostinfo 本身就足够画出这台机器的卷
  let localHost = hosts.find((host) => host.isLocal) || null;
  if (localName && !localHost) {
    localHost = {
      key: 'local', name: hostInfo?.host || '本机', machineId: hostInfo?.machineId || '',
      isLocal: true, disks: [], volumes: [], diskCount: 0, volumeCount: 0,
      sizeBytes: null, freeBytes: null, spaceKnownVolumes: 0,
    };
    hosts.unshift(localHost);
  }
  if (localHost) {
    const seen = new Set(localHost.volumes.map((row) => (row.volumeId || row.letter).toLowerCase()));
    for (const [letter, volumeId] of Object.entries(hostInfo?.volumes || {})) {
      const id = str(volumeId);
      if (id && seen.has(id.toLowerCase())) continue;
      if (!id && seen.has(String(letter).toLowerCase())) continue;
      const row = usage[letter];
      const sizeBytes = row ? bytesOf(row.sizeBytes) : null;
      localHost.volumes.push({
        volumeId: id,
        hostKey: localHost.key,
        letter,
        label: '',
        online: true,
        sizeBytes,
        suspectSize: suspectVolumeSize(sizeBytes),
        freeBytes: row ? bytesOf(row.freeBytes) : null,
        usedPercent: row?.usedPercent == null ? null : num(row.usedPercent, 0) * 100,
        diskId: physicalMap.get(id.toLowerCase())?.label || '',
      });
      seen.add((id || String(letter)).toLowerCase());
    }
    // 注册表里有、但此刻没挂载的卷：空间补不上就留空，不用 0 冒充
    for (const row of localHost.volumes) {
      if (!letterByVolume.has(row.volumeId.toLowerCase())) continue;
      row.online = true;
      if (row.sizeBytes == null) {
        const usageRow = usage[row.letter];
        if (usageRow) {
          row.sizeBytes = bytesOf(usageRow.sizeBytes);
          row.freeBytes = bytesOf(usageRow.freeBytes);
          row.suspectSize = suspectVolumeSize(row.sizeBytes);
          row.usedPercent = usageRow.usedPercent == null ? null : num(usageRow.usedPercent, 0) * 100;
        }
      }
    }
    const known = localHost.volumes.filter((row) => row.sizeBytes != null && row.freeBytes != null && !row.suspectSize);
    localHost.volumeCount = localHost.volumes.length;
    localHost.spaceKnownVolumes = known.length;
    localHost.sizeBytes = known.length ? known.reduce((sum, row) => sum + num(row.sizeBytes, 0), 0) : null;
    localHost.freeBytes = known.length ? known.reduce((sum, row) => sum + num(row.freeBytes, 0), 0) : null;

    // 本机物理盘以 hostinfo 为准：注册表里登记过的补上型号/容量/盘符，
    // 没登记过的（刚插上的 USB、新换的盘）也要立刻出现在看板上，等下一轮自动登记补身份。
    // hostinfo.physicalDisks 是「盘号 → 盘」的对象，不是数组
    const physicalDisks = Array.isArray(hostInfo?.physicalDisks)
      ? hostInfo.physicalDisks
      : Object.values(hostInfo?.physicalDisks || {});
    for (const physical of physicalDisks) {
      const serial = str(physical?.serial);
      const letters = asArray(physical?.letters).map(str).filter(Boolean);
      const volumeIds = asArray(physical?.volumeIds).map(str).filter(Boolean);
      const sizeBytes = bytesOrNull(physical?.sizeBytes);
      const patch = {
        model: str(physical?.model) || '',
        serial,
        letters,
        volumeIds,
        busType: str(physical?.busType),
        sizeBytes,
        suspectSize: suspectVolumeSize(sizeBytes),
        usedPercent: physical?.usedPercent == null ? null : num(physical.usedPercent, 0) * 100,
        online: letters.length > 0,
      };
      const match = diskRows.find((row) => row.hostKey === localHost.key && (
        (serial && row.diskId.toLowerCase() === serial.toLowerCase())
        || (volumeIds.length && row.volumeIds.some((id) => volumeIds.some((vid) => vid.toLowerCase() === id.toLowerCase())))
      ));
      if (match) {
        Object.assign(match, patch, { diskId: match.diskId, fromHostInfo: true });
      } else {
        diskRows.push({ diskId: serial || `disk-${str(physical?.diskNumber) || diskRows.length}`, hostKey: localHost.key, fromHostInfo: true, ...patch });
      }
    }
    localHost.disks = diskRows.filter((row) => row.hostKey === localHost.key);
    localHost.diskCount = localHost.disks.length;
  }

  hosts.sort((a, b) => (Number(b.isLocal) - Number(a.isLocal)) || String(a.name).localeCompare(String(b.name)));

  const allVolumes = hosts.flatMap((host) => host.volumes);
  const knownAll = allVolumes.filter((row) => row.sizeBytes != null && row.freeBytes != null && !row.suspectSize);
  const suspectVolumes = allVolumes.filter((row) => row.suspectSize).length;
  const onlineVolumes = allVolumes.filter((row) => row.online === true).length;
  const offlineVolumes = allVolumes.filter((row) => row.online === false).length;
  return {
    hosts,
    totals: {
      hosts: hosts.length,
      disks: diskRows.length,
      volumes: allVolumes.length,
      onlineVolumes,
      offlineVolumes,
      unknownVolumes: allVolumes.length - onlineVolumes - offlineVolumes,
      spaceKnownVolumes: knownAll.length,
      suspectVolumes,
      sizeBytes: knownAll.length ? knownAll.reduce((sum, row) => sum + num(row.sizeBytes, 0), 0) : null,
      freeBytes: knownAll.length ? knownAll.reduce((sum, row) => sum + num(row.freeBytes, 0), 0) : null,
    },
  };
}

/**
 * 卷内绝对路径：`<盘符>:\<source.rel>\<rel>`。拿不到盘符就返回 ''，绝不猜。
 * 只做字符串拼接，不碰文件系统——真正落盘由执行器再校验一次。
 */
export function volumeAbsolutePath(letter, sourceRel, nodeRel) {
  const drive = str(letter).replace(/:$/, '').toUpperCase();
  if (!drive) return '';
  const parts = [str(sourceRel), str(nodeRel)]
    .join('/')
    .split('/')
    .filter((part) => part && part !== '.');
  if (!parts.length) return '';
  return `${drive}:\\${parts.join('\\')}`;
}

/**
 * 一条待写动作能不能「点一下就跑」：所有阻塞条件都写清楚，不许静默禁用按钮。
 * 判断只用模型已有的事实（源卷盘符、目标盘是否在本机），不额外发请求。
 */
export function copyActionState({ spec, action, letterByVolume } = {}) {
  const blockers = [];
  const letters = letterByVolume instanceof Map ? letterByVolume : new Map();
  const source = spec?.source || null;
  const kind = str(source?.kind);
  const rel = str(spec?.rel);
  const targetDisk = str(action?.diskId);
  const targetVolumeId = targetDisk.startsWith('vol:') ? targetDisk.slice(4) : '';

  if (action?.encrypted === true) blockers.push('需要加密：执行器尚未实现 G2 加密');
  if (!rel) blockers.push('缺少文件相对路径（bundle 未带 rel）');
  if (!source) blockers.push('缺少来源信息');
  else if (kind === 'zip') blockers.push('来源是压缩包内条目，无法直接复制');
  else if (kind === 'volume' && !letters.get(str(source?.volumeId))) blockers.push('源卷不在本机（未挂载）');
  else if (kind !== 'volume' && kind !== 'local') blockers.push(`不支持的来源类型：${kind || '未知'}`);
  if (isNetRef(targetDisk)) blockers.push('目标是网盘：层位副本上传通道尚未接入（配置已保存，执行前会拦下）');
  else if (!targetVolumeId) blockers.push('目标不是可写的卷标识');
  // 说清「不在本机的是哪块盘」：这一行里源文件可能就在本机（D:\…），
  // 拦下它的是「要落的那块盘没插/在别的机器上」，不写盘号会被读成「这份文件不在这」。
  else if (!letters.get(targetVolumeId)) blockers.push(`目标盘不在本机（${targetVolumeId} 现在没连上，离线只排队）`);

  const sourcePath = kind === 'volume'
    ? volumeAbsolutePath(letters.get(str(source?.volumeId)), source?.rel, rel)
    : kind === 'local' && source?.path
      ? volumeAbsolutePath('', source.path, rel) || `${str(source.path).replace(/[\\/]+$/, '')}\\${rel.split('/').join('\\')}`
      : '';

  return {
    executable: blockers.length === 0,
    blockers,
    sourcePath,
    // 源卷在本机挂成哪个盘符：有了它，页面才能正面说「这份就在 D:」，
    // 而不是只在拦下的时候说「目标不在本机」，让人以为文件跑丢了。
    sourceLetter: kind === 'volume' ? (letters.get(str(source?.volumeId)) || '') : '',
    targetVolumeId,
    targetLetter: targetVolumeId ? (letters.get(targetVolumeId) || '') : '',
  };
}

/**
 * 目录级动作分组：把逐文件队列收拢成「同一个目录 + 同一个目标」的一组。
 *
 * 判定仍然是文件级（一个目录里可能既有该去 Hot 又有该去 Cold 的），
 * 这里只做呈现与执行的收拢：同一目录同一目标层的 N 个文件 = 一行、一次点。
 * 组内可执行数 < 文件数时不整组拒绝：可执行的先走，剩下的留在清单里带原因。
 */
export function groupActions(queue) {
  const groups = new Map();
  for (const row of asArray(queue)) {
    const rel = str(row.rel);
    const cut = rel.lastIndexOf('/');
    const dir = cut >= 0 ? rel.slice(0, cut) : '';
    const bundleRel = str(row.bundleId).replace(/^vol:[^/]+[/\\]/, '').replace(/\\/g, '/');
    const relDir = [bundleRel, dir].filter(Boolean).join('/');
    const key = [str(row.sourceVolumeId), str(row.bundleId), str(row.year), dir, str(row.to), str(row.diskId)].join('|');
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        volumeId: str(row.sourceVolumeId),
        bundleId: str(row.bundleId),
        year: str(row.year),
        dir,
        tier: str(row.to),
        diskId: str(row.diskId),
        targetLetter: str(row.targetLetter),
        // 目标盘现状跟着组走，页面上的「剩 X / Y」不用再去查一遍设备表。
        targetFreeBytes: row.targetFreeBytes ?? null,
        targetSizeBytes: row.targetSizeBytes ?? null,
        targetUsedPercent: row.targetUsedPercent ?? null,
        targetMaxPercent: row.targetMaxPercent ?? null,
        sourceDir: '',
        // 相对源卷根的目录：树按它分段铺，apps 下十几个单文件 bundle 才会收进同一个 apps。
        relDir,
        rows: [],
        fileCount: 0,
        sizeBytes: 0,
        executableCount: 0,
        blockedCount: 0,
        executable: false,
      };
      groups.set(key, group);
    }
    group.rows.push(row);
    group.fileCount += 1;
    group.sizeBytes += num(row.size, 0);
    if (row.executable) {
      group.executableCount += 1;
      if (!group.sourceDir) group.sourceDir = dirOfPath(row.sourcePath);
    } else {
      group.blockedCount += 1;
    }
  }
  for (const group of groups.values()) {
    group.executable = group.executableCount > 0 && Boolean(group.sourceDir);
    if (group.executableCount > 0 && !group.sourceDir) group.blockedCount = group.fileCount;
    group.path = group.dir || '（bundle 根目录）';
  }
  return [...groups.values()].sort((a, b) => b.sizeBytes - a.sizeBytes || b.fileCount - a.fileCount);
}

/**
 * 同盘副本 → 可执行组：每一份该挪的副本按「源盘 + 目录」合成一组。
 *
 * 组形状与 groupActions 一致（同一棵树、同一套按钮），只是执行口径不同：
 * 这里的按钮是「挪」——复制到目标盘的同层同年同路径，写好新 active、再删旧的进回收站；
 * 不是「再写一份副本」。`spreadMove` 里带齐 runMigrateDir 要的五项。
 */
export function spreadActionGroups(rows, { physicalOf, deviceByDisk } = {}) {
  const groups = [];
  for (const row of asArray(rows)) {
    const perDir = new Map();
    for (const place of asArray(row.move)) {
      // 盘上路径形如 Archive/2026/vol_A401/Users/…：前两段是层和年，不是源目录。
      const onDisk = String(place.remotePath || '').replace(/\\/g, '/');
      const segments = onDisk.split('/').filter(Boolean);
      if (segments.length < 2) continue;
      const dirRel = segments.slice(0, -1).join('/');
      // 树上的相对路径要和普通待写组同一口径：`<层>/<年>/vol_<源卷>/…` 里前面这截是落点骨架，
      // 真实源目录从 vol_ 之后算起，否则同一个目录会分成两枝。
      const relFrom = /^vol_/.test(segments[2] || '') ? 3 : 2;
      const relDir = segments.slice(relFrom, -1).join('/');
      const key = `${place.diskId}|${dirRel}`;
      if (!perDir.has(key)) {
        perDir.set(key, {
          fromDiskId: str(place.diskId),
          fromLetter: str(place.letter),
          dirRel,
          relDir,
          year: segments[1] || '',
          files: [],
        });
      }
      perDir.get(key).files.push({
        fileKey: str(place.fileKey) || str(row.fileKey),
        remotePath: onDisk,
        contentHash: str(place.contentHash),
        size: num(place.size, 0),
      });
    }
    for (const move of perDir.values()) {
      const target = asArray(row.targets).find((item) => item?.diskId && item?.letter);
      if (!target || !move.files.length) continue;
      if (str(target.diskId) === move.fromDiskId) continue;
      const device = deviceByDisk?.get?.(str(target.diskId)) || null;
      const label = str(row.dirLabel) || move.dirRel;
      groups.push({
        key: `spread|${str(row.fileKey)}|${move.fromDiskId}|${move.dirRel}|${str(target.diskId)}`,
        kind: 'spread',
        volumeId: str(row.sourceVolumeId),
        bundleId: str(row.bundleId),
        year: move.year,
        dir: move.dirRel,
        relDir: move.relDir || move.dirRel,
        sourceDir: label,
        path: label,
        tier: str(row.tier),
        diskId: str(target.diskId),
        targetLetter: str(target.letter),
        targetFreeBytes: device?.freeBytes ?? null,
        targetSizeBytes: device?.sizeBytes ?? null,
        targetUsedPercent: device?.usedPercent ?? null,
        targetMaxPercent: device?.maxPercent ?? null,
        rows: [],
        fileCount: move.files.length,
        sizeBytes: move.files.reduce((sum, file) => sum + file.size, 0),
        executableCount: move.files.length,
        blockedCount: 0,
        executable: true,
        physicalDisk: physicalOf ? physicalOf(str(target.diskId)) : null,
        samePhysicalDisk: false,
        spreadMove: {
          fromDiskId: move.fromDiskId,
          fromLetter: move.fromLetter,
          toDiskId: str(target.diskId),
          toLetter: str(target.letter),
          dirRel: move.dirRel,
          files: move.files,
        },
      });
    }
  }
  return groups;
}

/**
 *
 * 组是按「目录 + 目标层」收拢的，父目录自己没有待写文件就不会有组，所以「从顶层搬」
 * 只能靠子树：按路径前缀把子孙目录的组全捞出来。path 是 `bundleId` 或
 * `bundleId/dir`，和页面上的 `data-subtree-path` 同一形状。
 */
export function subtreeGroups(groups, path) {
  const base = str(path).replace(/\/+$/, '');
  if (!base) return [];
  const pathOf = (group) => {
    const dir = String(group.relDir || '').replace(/^\/+|\/+$/g, '');
    const volume = str(group.volumeId);
    const volumeKey = volume.startsWith('vol:') ? volume : `vol:${volume}`;
    return dir ? `${volumeKey}/${dir}` : volumeKey;
  };
  return asArray(groups)
    .filter((group) => {
      const groupPath = pathOf(group);
      return groupPath === base || groupPath.startsWith(`${base}/`);
    })
    .sort((a, b) => String(a.bundleId).localeCompare(String(b.bundleId))
      || String(a.dir).localeCompare(String(b.dir))
      || String(a.tier).localeCompare(String(b.tier)));
}

/** 取绝对路径的父目录，兼容 Windows 与 POSIX 分隔符。 */
function dirOfPath(filePath) {
  const value = str(filePath);
  if (!value) return '';
  const cut = Math.max(value.lastIndexOf('\\'), value.lastIndexOf('/'));
  return cut > 0 ? value.slice(0, cut) : '';
}

/**
 * 落点结构：把「盘上真实存在的目录树」和「账上的 active 副本」摆到一张表里。
 *
 * 为什么要这块：落点路径是约定出来的（`<盘符>:\ufs\<层>\<年>\vol_<源卷>\<rel>`），
 * 数据组里只有源的清单和副本账，**没有一处记录「盘上到底长成什么形状」**。
 * 想知道 Archive 实际写成了什么样，以前只能开资源管理器一层层点。
 *
 * 每块盘给两件事：目录树（每层含子树的文件数与体积），以及跟账的差——
 * `unrecorded` = 盘上有、账上没有（这些副本不会被任何规则看见，清了也不会少一份账）；
 * `ghost` = 账上有、盘上没有（对账要处理的那一类）。
 * 册子被截断（深度/条目上限）或这块盘读不全时，`ghost` 一律置 null：
 * 「没列到」不等于「不存在」，这里不能编一个 0。
 *
 * 没有账本（数据组没连上）时同理：`records`/`unrecorded` 都给 null，不是 0。
 * 盘上一份文件在账上一个字也没有，这句话只有在「账真的读过」时才有意义。
 */
export function layoutModel({ disks = [], layoutByLetter = {}, copyIndex = null } = {}) {
  // 账本是否可用：null / 空对象都算「没读过账」，与「读过、一条都没有」区分开。
  const hasLedger = copyIndex?.byId instanceof Map;
  const recordsByDisk = new Map();
  if (hasLedger) {
    for (const record of copyIndex.byId.values()) {
      if (!record || record.status !== 'active') continue;
      const diskId = str(record.targetId);
      const list = recordsByDisk.get(diskId) || [];
      list.push(record);
      recordsByDisk.set(diskId, list);
    }
  }
  const normPath = (value) => str(value).replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  const rows = [];
  const totals = { disks: 0, withRoot: 0, files: 0, bytes: 0, unrecorded: 0, unrecordedBytes: 0, ghost: 0, records: 0 };

  for (const disk of asArray(disks)) {
    const letter = str(disk.letter).replace(/:$/, '').toUpperCase();
    const diskId = str(disk.diskId);
    const layout = letter ? layoutByLetter[letter] || null : null;
    const records = recordsByDisk.get(diskId) || [];
    const row = {
      tier: str(disk.tier),
      diskId,
      letter,
      exists: Boolean(layout?.exists),
      truncated: Boolean(layout?.truncated),
      files: num(layout?.totals?.files, 0),
      bytes: num(layout?.totals?.bytes, 0),
      records: hasLedger ? records.length : null,
      ledger: hasLedger,
      dirs: [],
      unrecorded: hasLedger ? 0 : null,
      unrecordedBytes: hasLedger ? 0 : null,
      ghost: null,
    };
    totals.disks += 1;
    if (hasLedger) totals.records += records.length;
    if (layout?.exists) {
      totals.withRoot += 1;
      totals.files += row.files;
      totals.bytes += row.bytes;

      const fileList = asArray(layout.files).map((file) => ({ rel: str(file?.rel), size: num(file?.size, 0) }));
      const fileSet = new Set(fileList.map((file) => normPath(file.rel)));
      const recordSet = new Set(records.map((record) => normPath(record.remotePath)));
      // 盘上有、账上没有：这些文件不会被任何规则看见（既不算副本、也不会被搬/撤）。
      const unrecordedFiles = fileList.filter((file) => !recordSet.has(normPath(file.rel)));

      // 目录摊平：父目录一定排在子目录前面，渲染层直接按 depth 缩进就行。
      // 这一步与账无关——没有账本时，盘上的形状照样要看得见。
      const flat = [];
      const byRel = new Map();
      const walk = (node) => {
        const item = {
          rel: str(node?.rel),
          name: str(node?.name),
          depth: num(node?.depth, 0),
          files: num(node?.files, 0),
          bytes: num(node?.bytes, 0),
          partial: node?.partial === true,
          records: hasLedger ? 0 : null,
          unrecorded: 0,
          ghost: null,
        };
        flat.push(item);
        byRel.set(normPath(item.rel), item);
        for (const child of asArray(node?.dirs)) walk(child);
      };
      for (const child of asArray(layout?.tree?.dirs)) walk(child);

      if (hasLedger) {
        row.unrecorded = unrecordedFiles.length;
        row.unrecordedBytes = unrecordedFiles.reduce((sum, file) => sum + file.size, 0);
        // 账上有、盘上没有：清单不全时不给结论（null），免得把「没列到」说成「不存在」。
        row.ghost = row.truncated ? null : records.filter((record) => !fileSet.has(normPath(record.remotePath))).length;
        totals.unrecorded += row.unrecorded;
        totals.unrecordedBytes += row.unrecordedBytes;
        if (row.ghost != null) totals.ghost += row.ghost;

        // 目录上的账：按 remotePath 前缀算，跑不到子串误判（`/a` 不能吃到 `/ab/x`）。
        for (const item of flat) {
          const prefix = `${normPath(item.rel)}/`;
          item.records = records.filter((record) => {
            const path = normPath(record.remotePath);
            return path === normPath(item.rel) || path.startsWith(prefix);
          }).length;
        }
        // 目录上「没记账」：每个漏账文件往它的父目录链上各加一次。
        for (const file of unrecordedFiles) {
          let parent = normPath(file.rel);
          const cut = parent.lastIndexOf('/');
          parent = cut > 0 ? parent.slice(0, cut) : '';
          let guard = 0;
          while (parent && guard < 32) {
            guard += 1;
            const node = byRel.get(parent);
            if (node) node.unrecorded += 1;
            const up = parent.lastIndexOf('/');
            parent = up > 0 ? parent.slice(0, up) : '';
          }
        }
        if (!row.truncated) {
          for (const item of flat) {
            const prefix = `${normPath(item.rel)}/`;
            item.ghost = records.filter((record) => {
              const path = normPath(record.remotePath);
              if (!(path === normPath(item.rel) || path.startsWith(prefix))) return false;
              return !fileSet.has(path);
            }).length;
          }
        }
      }
      row.dirs = flat;
    }
    rows.push(row);
  }
  // 有根的排前面，同组按体积从大到小——与「副本对账」一个口径。
  rows.sort((a, b) => (Number(b.exists) - Number(a.exists)) || (b.bytes - a.bytes));
  return { disks: rows, totals };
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
  const netCapacity = input.netCapacity instanceof Map ? input.netCapacity : new Map();
  const netLabels = input.netLabels instanceof Map ? input.netLabels : new Map();
  const copyIndex = input.copyIndex || null;
  const fleet = input.fleet || null;
  // 卷 → 主机名：盘与层表要显示「这块盘在哪台机器上」
  const hostOfVolume = new Map();
  for (const host of fleet?.hosts || []) {
    for (const row of host.volumes || []) {
      if (row.volumeId) hostOfVolume.set(row.volumeId.toLowerCase(), host.name);
    }
  }
  const copiesOf = (fileKey) => (copyIndex?.byFileKey instanceof Map ? (copyIndex.byFileKey.get(fileKey) || []).length : null);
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

  // 盘符 → 物理盘。一个物理盘可以有好几个卷（本机 USB 那块 60G 就同时是 J: 和 K:），
  // 按卷数副本等于把两份写在同一块盘上，坏盘一起没——所以冗余必须按物理盘算。
  const physicalMap = physicalDiskOf(hostInfo);
  const physicalOf = (diskId) => physicalMap.get(bareDiskId(diskId).toLowerCase()) || null;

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
  // 「规则要这一层的副本，但这层落不下」的两种情形都要说出来：
  // ① 这层一块盘都没登记；② 有盘但不满足异地（比如挂在已有副本那块盘上）。
  // 不说的话，页面上只剩「打了标签却毫无反应」，也没法解释为什么队列里少一份。
  const blockedByReason = new Map();
  for (const item of diffs) {
    for (const action of asArray(item.actions)) {
      if (action.op !== 'blocked') continue;
      const key = `${action.tier}\u0000${String(action.reason || '')}`;
      if (!blockedByReason.has(key)) blockedByReason.set(key, { tier: action.tier, reason: String(action.reason || ''), keys: new Set() });
      blockedByReason.get(key).keys.add(item.fileKey);
    }
  }
  for (const { tier, reason, keys } of blockedByReason.values()) {
    if (/未登记任何盘/.test(reason)) {
      alerts.push({
        level: 'error',
        code: 'tier.no-disk',
        message: `${keys.size} 个文件要求 ${tier} 副本，但 ${tier} 一块盘都没登记——这部分不会出现在待写队列，只在逐文件明细里标「不可执行」`,
      });
      continue;
    }
    alerts.push({
      level: 'error',
      code: 'tier.blocked',
      message: `${keys.size} 个文件要落 ${tier} 副本，但落不下：${reason}`,
    });
  }
  if (summary.violations) alerts.push({ level: 'warn', code: 'policy.violations', message: `${summary.violations} 条 hard 规则校验未通过（副本数/异地/离线）` });
  for (const error of cfg.errors) alerts.push({ level: 'error', code: error.code, message: error.message });

  // 设备：按 tier 聚合已登记的盘，在线与否看 hostInfo.volumes + 遥测快照。
  const devices = [];
  for (const tier of cfg.tiers) {
    for (const diskId of tier.disks) {
      const props = diskProps(diskId, cfg);
      const policy = placementPolicy(diskId, cfg);
      const net = isNetRef(diskId);
      const letter = net ? '' : (letterByVolume.get(bareDiskId(diskId)) || '');
      const online = net ? null : (hostInfo ? Boolean(letter) : null);
      const usageRow = net ? (netCapacity.get(diskId) || null) : (letter ? usage[letter] : null);
      const netSizeBytes = net ? (usageRow?.sizeBytes ?? null) : null;
      const netFreeBytes = net ? (usageRow?.freeBytes ?? null) : null;
      const netUsedPercent = net ? (usageRow?.usedPercent == null ? null : usageRow.usedPercent * 100) : null;
      devices.push({
        diskId,
        tier: tier.id,
        letter,
        // 盘符只是这块存储在本机的一种挂法：没盘符的网盘/挂载也要有个能认的名字，
        // 否则页面上只剩一串卷 id，看着像「盘符坏了」。
        storageLabel: net
          ? (netLabels.get(diskId) || `网盘 ${netDirOf(diskId)}`)
          : (letter ? `${letter}:` : `存储 ${bareDiskId(diskId).slice(0, 8)}`),
        online,
        hostname: net ? '' : (hostOfVolume.get(bareDiskId(diskId).toLowerCase()) || ''),
        physicalDisk: physicalOf(diskId),
        isSyncDisk: props.isSyncDisk,
        offsite: props.offsite,
        trust: mediaTrustOf(diskId, cfg),
        movable: !net,
        usedPercent: net ? netUsedPercent : (usageRow ? num(usageRow.usedPercent, 0) * 100 : null),
        sizeBytes: net ? netSizeBytes : (usageRow ? bytesOrNull(usageRow.sizeBytes) : null),
        freeBytes: net ? netFreeBytes : (usageRow ? bytesOrNull(usageRow.freeBytes) : null),
        // 这块盘自己的水位：页面要说清「为什么它已经不让写了」。
        maxPercent: policy.maxPercent,
        keepFreeBytes: policy.keepFreeBytes,
        weight: policy.weight,
        lastSeenAt: num(input.deviceSeen?.[diskId], 0) || null,
      });
    }
  }
  // 水位告警对所有层生效，不只 Stage：Archive 的小盘被写满就是这条没做导致的。
  for (const device of devices) {
    if (device.usedPercent == null) continue;
    if (device.usedPercent >= device.maxPercent * 100) {
      alerts.push({
        level: 'warn',
        code: 'disk.over-watermark',
        message: `${device.diskId}${device.letter ? `（${device.letter}:）` : ''}已用 ${device.usedPercent.toFixed(1)}%，到/超上限 ${(device.maxPercent * 100).toFixed(0)}%——层 ${device.tier} 不再往这块盘写新副本`,
      });
    }
  }

  // 待写队列：规则算出的「要做的事」，每条都带可执行判断，供页面逐条人工触发。
  const deviceByDisk = new Map(devices.map((device) => [device.diskId, device]));
  const queue = [];
  for (const item of diffs) {
    for (const action of asArray(item.actions)) {
      if (action.op !== 'write') continue;
      const state = copyActionState({ spec: item.spec, action, letterByVolume });
      queue.push({
        fileKey: item.fileKey,
        name: item.spec?.name || '',
        rel: item.spec?.rel || '',
        year: item.spec?.year || '',
        bundleId: item.spec?.bundleId || '',
        source: item.spec?.source || null,
        sourceVolumeId: item.spec?.sourceVolumeId || '',
        hash: item.spec?.hash || '',
        size: num(item.spec?.size, 0),
        from: item.spec?.sourceVolumeId ? (tierOfDisk(item.spec.sourceVolumeId, cfg) || '—') : '—',
        to: action.tier,
        diskId: action.diskId,
        encrypted: action.encrypted === true,
        offlineTarget: action.offlineTarget === true,
        status: 'waiting',
        reason: (item.spec?.rulePath || []).join(' → '),
        dir: dirOfPath(item.spec?.rel || ''),
        copySeq: num(action.copySeq, 0),
        copySlots: num(action.copySlots, 0),
        copies: copiesOf(item.fileKey),
        executable: state.executable,
        blockers: state.blockers,
        sourcePath: state.sourcePath,
        sourceLetter: state.sourceLetter,
        targetLetter: state.targetLetter,
        physicalDisk: physicalOf(action.diskId),
        samePhysicalDisk: action.samePhysicalDisk === true,
        placementReason: str(action.placementReason),
        placementSoft: action.placementSoft === true,
        // 目标盘现状：页面上直接写「剩 1.6 GB / 39.1 GB」，而不是让人自己去算。
        targetFreeBytes: deviceByDisk.get(action.diskId)?.freeBytes ?? null,
        targetSizeBytes: deviceByDisk.get(action.diskId)?.sizeBytes ?? null,
        targetUsedPercent: deviceByDisk.get(action.diskId)?.usedPercent ?? null,
        targetMaxPercent: deviceByDisk.get(action.diskId)?.maxPercent ?? null,
        // 目标盘此刻在不在本机、登记在哪台机器上：行上要能一句话说清「这块盘现在没插」。
        targetOnline: deviceByDisk.get(action.diskId)?.online ?? null,
        targetHostname: deviceByDisk.get(action.diskId)?.hostname || '',
      });
    }
  }
  queue.sort((a, b) => b.size - a.size);
  const executableTotal = queue.filter((row) => row.executable).length;
  // 目录级视图：人按目录想事（标签也是打在目录上的），执行也按目录走。
  const groups = groupActions(queue);
  const samePhysicalKeys = new Set(queue.filter((row) => row.samePhysicalDisk).map((row) => `${row.to}|${row.diskId}`));
  for (const group of groups) {
    group.physicalDisk = physicalOf(group.diskId);
    group.samePhysicalDisk = samePhysicalKeys.has(`${group.tier}|${group.diskId}`);
  }

  // 同一块物理盘被多个层/多个卷共用：卷看起来不同，坏一块盘一起没。
  // 不提示的话，页面上「C: 一份、J: 一份」看着像两份冗余，其实只防了卷级故障。
  const physicalHosts = new Map();
  for (const device of devices) {
    if (!device.physicalDisk) continue;
    const key = device.physicalDisk.label;
    if (!physicalHosts.has(key)) physicalHosts.set(key, { model: device.physicalDisk.model, rows: [] });
    physicalHosts.get(key).rows.push({ tier: device.tier, letter: device.letter, diskId: device.diskId, offsite: device.offsite });
  }
  for (const [label, item] of physicalHosts) {
    const tiers = [...new Set(item.rows.map((row) => row.tier))];
    // 同一块卷被两个层登记，那是 disk.conflict 的事；这里只说「不同卷落在同一块盘」。
    const distinctDisks = new Set(item.rows.map((row) => row.diskId));
    if (tiers.length < 2 || distinctDisks.size < 2) continue;
    const detail = item.rows.map((row) => `${row.letter ? `${row.letter}:` : row.diskId}（${row.tier}）`).join(' + ');
    alerts.push({
      level: item.rows.some((row) => row.offsite) ? 'error' : 'warn',
      code: 'disk.same-physical',
      message: `${label}${item.model ? ` · ${item.model}` : ''} 上同时挂着 ${detail}——同一块物理盘的卷不构成跨盘冗余`,
    });
  }

  // 空间预检：目标盘剩余空间装不下这批写动作就提前说，别等执行到一半才发现。
  // 上限按每块盘自己的 maxPercent/keepFreeBytes 算（39 GB 的盘和 2 TB 的盘不是一个水位）。
  const needByDisk = new Map();
  for (const row of queue) {
    needByDisk.set(row.diskId, (needByDisk.get(row.diskId) || 0) + row.size);
  }
  for (const device of devices) {
    const need = needByDisk.get(device.diskId) || 0;
    if (!need || device.freeBytes == null) continue;
    const usable = device.freeBytes - (device.keepFreeBytes || 0);
    const limitPercent = (device.maxPercent ?? DEFAULT_MAX_PERCENT) * 100;
    const usedAfter = device.sizeBytes ? 1 - (device.freeBytes - need) / device.sizeBytes : null;
    const overLimit = usedAfter != null && usedAfter * 100 > limitPercent + 1e-9;
    if (need > usable || overLimit) {
      alerts.push({
        level: 'warn',
        code: 'capacity.short',
        message: `${device.diskId}${device.letter ? `（${device.letter}:）` : ''}需要写入 ${formatSize(need)}，可用 ${formatSize(Math.max(0, usable))}`
          + `${usedAfter != null ? `，写完 ${(usedAfter * 100).toFixed(1)}% 超过上限 ${limitPercent.toFixed(0)}%` : ''}——这批会在选盘时被跳过`,
      });
    }
  }

  // 没登记在任何层里的盘：上面的 devices 只来自 tier.disks，所以这种盘既不出现在
  // 「磁盘均衡」，也不出现在告警里——一块 95% 的盘就这么被整套放置规则无视了。
  // 本机能看到的卷，凡是有容量遥测、又不是虚拟盘、又没有层归属的，都单独列出来。
  const unassigned = [];
  {
    const assigned = new Set();
    for (const tier of cfg.tiers) {
      for (const diskId of tier.disks) assigned.add(bareDiskId(diskId).toLowerCase());
    }
    for (const [letter, volumeId] of Object.entries(hostInfo?.volumes || {})) {
      const bare = str(volumeId);
      if (!bare || assigned.has(bare.toLowerCase())) continue;
      const row = usage[letter];
      if (!row || suspectVolumeSize(bytesOrNull(row.sizeBytes))) continue;
      const sizeBytes = bytesOrNull(row.sizeBytes);
      const freeBytes = bytesOrNull(row.freeBytes);
      unassigned.push({
        diskId: `vol:${bare}`,
        letter,
        tier: '',
        unassigned: true,
        usedPercent: row.usedPercent == null ? null : num(row.usedPercent, 0) * 100,
        sizeBytes,
        freeBytes,
        physicalDisk: physicalOf(`vol:${bare}`),
      });
    }
  }

  // 再平衡：某块盘到/超水位时，把它上面还能搬的副本列出来（只出计划，不执行）。
  // 执行侧必须「先在新盘复制并校验、写好新记录，再删旧盘文件、写 deleted」；
  // 顺序反了就会出现「账本说没了、其实也没了别处」。
  let rebalance = { over: [], moves: [], totalBytes: 0 };
  if (copyIndex?.byId?.values && hostInfo) {
    try {
      rebalance = planRebalance({
        devices,
        unassigned,
        records: [...copyIndex.byId.values()],
        policyOf: (diskId) => placementPolicy(diskId, cfg),
        tierOf: (diskId) => tierOfDisk(diskId, cfg),
        physicalKeyOf: (diskId) => physicalOf(diskId)?.key || '',
        letterByVolume,
        volumeUsage: usage,
      });
    } catch (error) {
      degraded.push(`再平衡计划算不出来：${error?.message || error}`);
    }
  }
  // 没登记层又到/超水位的盘要把话说明白：不是「无可搬项」，是「它压根不归任何层管」。
  for (const row of rebalance.over || []) {
    if (!row.unassigned) continue;
    alerts.push({
      level: 'warn',
      code: 'disk.unassigned-watermark',
      message: `${row.diskId}（${row.letter}:）已用 ${row.usedPercent.toFixed(1)}%，到/超上限 ${row.limitPercent.toFixed(0)}%，但它没登记在任何层里`
        + `——不会被写入，上面的 ${row.heldFiles} 份副本也不会被自动搬走；先把它登记进某个层，或直接撤掉那些副本`,
    });
  }

  // 冗余副本：同一内容在某一层上的份数超过规则要求。和再平衡分开算——
  // 再平衡是「盘满 → 搬到同层别的盘」，这块是「份数多 → 撤掉多余的」，两件事不能混成一个块。
  // 存在性由调用方核对后传进来（`redundancyExistence`）；不传就只算账面、一份都不许撤。
  let redundancy = { rows: [], held: [], files: [], groups: [], skipped: [], retire: [], actionableFiles: 0, droppableCopies: 0, droppableBytes: 0, staleCopies: 0 };
  if (copyIndex?.byId instanceof Map) {
    try {
      redundancy = planRedundancy({
        diffs,
        existence: input.redundancyExistence instanceof Map ? input.redundancyExistence : null,
        sourceExistence: input.sourceExistence instanceof Map ? input.sourceExistence : null,
        physicalKeyOf: (diskId) => physicalOf(diskId)?.key || '',
        letterOf: (diskId) => letterByVolume.get(bareDiskId(diskId)) || '',
        onlineOf: (diskId) => (hostInfo ? Boolean(letterByVolume.get(bareDiskId(diskId))) : null),
        freeRatioOf: (diskId) => {
          const letter = letterByVolume.get(bareDiskId(diskId));
          const row = letter ? usage[letter] : null;
          const sizeBytes = row ? bytesOrNull(row.sizeBytes) : null;
          const freeBytes = row ? bytesOrNull(row.freeBytes) : null;
          return sizeBytes && freeBytes != null ? freeBytes / sizeBytes : null;
        },
        // 「同盘副本」要判断能不能真的散开：给判定层它这一层登记了哪些卷、各在哪块物理盘。
        tierDisksOf: (tierId) => asArray(cfg.tierById.get(tierId)?.disks).map((diskId) => ({
          diskId: str(diskId),
          letter: letterByVolume.get(bareDiskId(diskId)) || '',
          physicalKey: physicalOf(diskId)?.key || '',
        })),
      });
    } catch (error) {
      degraded.push(`冗余副本算不出来：${error?.message || error}`);
    }
  }

  // 同盘副本也要进「按目录搬」：判定出来了却没有入口，等于让人自己开资源管理器去挪。
  // 按「源盘 + 目录」合成可执行组，按钮走「复制校验 + 写新盘 + 删旧盘」的整目录搬迁。
  for (const group of spreadActionGroups(redundancy?.spread, { physicalOf, deviceByDisk })) groups.push(group);

  // 副本对账：账上写着 active、盘上未必还有。  // 只按「本机的卷」聚合：网盘（net:…）不是本机路径，没法用 /api/list 核对；
  // 没有盘符的卷一律按「未挂载」处理——对账时跳过，宁可漏判，也不能把「盘没插」
  // 当成「文件没了」，一张 deleted 记错会把真的那份副本从账上抹掉。
  const reconcile = { disks: [], records: 0, bytes: 0 };
  if (copyIndex?.byId instanceof Map) {
    const per = new Map();
    for (const record of copyIndex.byId.values()) {
      if (!record || record.status !== 'active') continue;
      const diskId = str(record.targetId);
      if (!diskId.startsWith('vol:')) continue;
      const letter = letterByVolume.get(bareDiskId(diskId)) || '';
      let row = per.get(diskId);
      if (!row) {
        row = {
          diskId,
          letter,
          mounted: Boolean(letter),
          tier: tierOfDisk(diskId, cfg) || '',
          diskRecords: 0,
          files: new Set(),
          bytes: 0,
        };
        per.set(diskId, row);
      }
      row.diskRecords += 1;
      row.files.add(str(record.fileKey));
      row.bytes += num(record.size, 0);
    }
    reconcile.disks = [...per.values()]
      .map((row) => ({
        diskId: row.diskId,
        letter: row.letter,
        mounted: row.mounted,
        tier: row.tier,
        records: row.diskRecords,
        files: row.files.size,
        bytes: row.bytes,
      }))
      // 能核对的排前面（那才是能动手的），同组内按体积从大到小。
      .sort((a, b) => (Number(b.mounted) - Number(a.mounted)) || (b.bytes - a.bytes));
    reconcile.records = reconcile.disks.reduce((sum, row) => sum + row.records, 0);
    reconcile.bytes = reconcile.disks.reduce((sum, row) => sum + row.bytes, 0);
  }
  for (const row of reconcile.disks) {
    if (row.mounted || !row.records) continue;
    // 没挂载不是错，但它意味着这些记录现在核对不了，页面必须说清而不是显示「全部正常」。
    degraded.push(`${row.diskId} 当前没有盘符，账上 ${row.records} 份副本无法核对`);
  }

  const layout = layoutModel({
    disks: devices.map((device) => ({ tier: device.tier, diskId: device.diskId, letter: device.letter })),
    layoutByLetter: input.layoutByLetter || {},
    copyIndex,
  });

  const files = diffs.map((item) => ({
    fileKey: item.fileKey,
    name: item.spec?.name || '',
    size: num(item.spec?.size, 0),
    tier: item.spec?.sourceVolumeId ? (tierOfDisk(`vol:${item.spec.sourceVolumeId}`, cfg) || '—') : '—',
    tags: (item.spec?.tags || []).filter((tag) => /^(ret|use|size|sec):/.test(tag)),
    // 普通标签不参与维度判断，但它经别名决定了落哪一格，得单独留一份，否则页面上看不出根。
    aliasedTags: asArray(item.spec?.aliasedTags),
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
      queue: { total: queue.length, executable: executableTotal, groups: groups.length, overdue: 0, pendingLanded: false },
      online: {
        total: devices.filter((device) => device.online !== null).length,
        online: devices.filter((device) => device.online === true).length,
      },
      verify: { anomalies: verifyAnomalies },
      fleet: fleet?.totals || null,
    },
    alerts,
    degraded,
    fleet,
    devices,
    queue,
    groups,
    rebalance,
    redundancy,
    reconcile,
    layout,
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

/**
 * 规则矩阵的视图模型：`baseMatrix[ret][use]` 摊平成一组格子。
 *
 * 只读原始 config（不是 normalize 后的），因为编辑面板要看到「文件里到底写了什么」：
 * 某一格写没写、写了几份、是不是跟 normal 一模一样（还没被单独调过）。
 */
export function matrixModel({ rawConfig } = {}) {
  const labels = rawConfig?.labels || {};
  const retValues = asArray(labels?.ret?.values).map(str).filter(Boolean);
  const useValues = asArray(labels?.use?.values).map(str).filter(Boolean);
  const rows = retValues.length ? retValues : ['hard', 'normal', 'easy'];
  const cols = useValues.length ? useValues : ['frequent', 'migration', 'rare'];
  const matrix = rawConfig?.ruleEngine?.baseMatrix || {};
  const cells = [];
  const norm = (value) => JSON.stringify(value);
  for (const ret of rows) {
    for (const use of cols) {
      const cell = matrix?.[ret]?.[use] || null;
      const copies = asArray(cell?.copies)
        .map((copy) => ({
          tier: str(copy?.tier),
          count: Math.max(1, num(copy?.count, 1)),
          offsite: copy?.offsite === true,
        }))
        .filter((copy) => copy.tier);
      const baseline = matrix?.normal?.[use] || null;
      cells.push({
        ret,
        use,
        missing: !cell,
        copies,
        total: copies.reduce((sum, copy) => sum + copy.count, 0),
        keep: str(cell?.keep),
        hash: str(cell?.hash),
        avoid: asArray(cell?.avoid).map(str),
        extraBackups: cell?.extraBackups === false ? false : null,
        sizeExceptions: Object.keys(cell?.sizeExceptions || {}),
        // 「跟 normal 那一格一模一样」= 还没被单独调过，页面上给个淡标记，不算缺失。
        sameAsNormal: Boolean(cell && baseline && ret !== 'normal' && norm(cell) === norm(baseline)),
      });
    }
  }
  const texts = (label) => asArray(label?.values).map(str).filter(Boolean);
  const sizeValues = texts(labels?.size).length ? texts(labels?.size) : ['small', 'medium', 'large'];
  const secValues = texts(labels?.sec).length ? texts(labels?.sec) : ['normal', 'private', 'license'];
  const meanings = {};
  for (const [dim, values] of [['ret', rows], ['use', cols], ['size', sizeValues], ['sec', secValues]]) {
    meanings[dim] = Object.fromEntries(values.map((value) => [value, labelMeaning(dim, value, rawConfig)]));
  }
  const thresholds = labels?.size?.thresholdsMB || {};
  // 别名：普通标签 → 维度标签。解析成四个槽位，页面上就是四个下拉框。
  const aliases = Object.entries(labels?.aliases && typeof labels.aliases === 'object' ? labels.aliases : {})
    .map(([alias, mapped]) => {
      const dims = { ret: '', use: '', size: '', sec: '' };
      for (const item of asArray(mapped).map(str)) {
        const match = /^(ret|use|size|sec):(.+)$/.exec(item.trim());
        if (match) dims[match[1]] = match[2];
      }
      return { alias: str(alias), dims, raw: asArray(mapped).map(str) };
    })
    .filter((row) => row.alias);
  return {
    rows,
    cols,
    cells,
    missingCount: cells.filter((cell) => cell.missing).length,
    labels: {
      ret: { values: rows, fallback: asArray(labels?.ret?.values).length === 0 },
      use: { values: cols, fallback: asArray(labels?.use?.values).length === 0 },
    },
    // 别名编辑区的下拉取值，跟维度取值同源，避免页面上出现配置里没有的值。
    dimValues: { ret: rows, use: cols, size: sizeValues, sec: secValues },
    aliases,
    meanings,
    // 体积档的阈值：页面上说明「大文件」到底多大，不能只写个好听的词。
    sizeThresholds: { small: num(thresholds.small, 100), medium: num(thresholds.medium, 1024) },
    defaults: {
      ret: str(labels?.ret?.default),
      use: str(labels?.use?.default),
      sec: str(labels?.sec?.default),
    },
    unknownCell: unknownCellPolicy(rawConfig?.ruleEngine),
    tiers: asArray(rawConfig?.tiers).map((tier) => str(tier?.id)).filter(Boolean),
  };
}
// 设备身份域 · 只读索引层。
//
// 输入永远是一份注册表快照，输出是 Map 或数组；不改数据、不碰 IO、不抛业务错。
// 上游：device-store.js 写出来的 devices[]；下游：host-disks-panel / host-disk-merge /
// 将来的 device-query（tier 要问「这几份在不在同一块盘」时从这里取归属）。

import { sanitizeRegistry, emptyRegistry, asString } from './device-schema.js';

/** 纯函数：SN → volumeId 索引（大小写/空白不敏感）。 */
export function mappingBySerial(registry) {
  const out = new Map();
  for (const d of (sanitizeRegistry(registry) || emptyRegistry()).devices) {
    if (d.type !== 'volume') continue;
    for (const a of d.aliases) {
      if (a.kind !== 'serial') continue;
      out.set(a.value.trim().toLowerCase(), { serial: a.value, volumeId: d.id });
    }
  }
  return out;
}

/** 纯函数：列出用户维护的 SN→volumeId 映射，供 UI 展示。 */
export function listVolumeMappings(registry) {
  const pick = (d, kind) => d.aliases.find((a) => a.kind === kind)?.value || null;
  return (sanitizeRegistry(registry) || emptyRegistry()).devices
    .filter((d) => d.type === 'volume')
    .map((d) => ({
      volumeId: d.id,
      serial: pick(d, 'serial'),
      hostname: pick(d, 'hostname'),
      drive: pick(d, 'driveLetter'),
      deviceUuid: pick(d, 'deviceUuid'),
      source: d.aliases.find((a) => a.kind === 'serial')?.source || null,
    }))
    .filter((m) => m.serial)
    .sort((a, b) => a.volumeId.localeCompare(b.volumeId));
}

/** 纯函数：别名 UUID（小写）→ 规范 UUID 的索引；规范 UUID 自身也指向自己。 */
export function hostAliasIndex(registry) {
  const out = new Map();
  for (const d of (sanitizeRegistry(registry) || emptyRegistry()).devices) {
    if (d.type !== 'host') continue;
    out.set(d.id.toLowerCase(), d.id);
    for (const a of d.aliases) {
      if (a.kind === 'deviceUuid') out.set(a.value.toLowerCase(), d.id);
    }
  }
  return out;
}

/** 纯函数：列出用户维护的 UUID 归并，供 UI 展示。 */
export function listHostAliases(registry) {
  return (sanitizeRegistry(registry) || emptyRegistry()).devices
    .filter((d) => d.type === 'host')
    .map((d) => ({
      canonicalUuid: d.id,
      primaryName: d.primaryName,
      hostnames: d.links?.hostnames || [],
      aliases: d.aliases
        .filter((a) => a.kind === 'deviceUuid' && a.value.toLowerCase() !== d.id.toLowerCase())
        .map((a) => a.value),
    }))
    .sort((a, b) => a.canonicalUuid.localeCompare(b.canonicalUuid));
}

/** 纯函数：列出 disk 实体（含全部标识与所属卷），供面板展示与采集后核对。 */
export function listDiskIdentities(registry) {
  return (sanitizeRegistry(registry) || emptyRegistry()).devices
    .filter((d) => d.type === 'disk')
    .map((d) => ({
      id: d.id,
      primaryName: d.primaryName,
      aliases: d.aliases.map((a) => ({ value: a.value, kind: a.kind, source: a.source })),
      volumeIds: d.links?.volumeIds || [],
      updatedAt: d.updatedAt,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** 纯函数：磁盘标识（小写）→ 规范磁盘标识的索引；规范标识自身也指向自己。 */
export function diskAliasIndex(registry) {
  const out = new Map();
  for (const d of (sanitizeRegistry(registry) || emptyRegistry()).devices) {
    if (d.type !== 'disk') continue;
    out.set(d.id.toLowerCase(), d.id);
    for (const a of d.aliases) out.set(a.value.toLowerCase(), d.id);
  }
  return out;
}

/** 纯函数：列出用户维护的磁盘标识归并，供 UI 展示。 */
export function listDiskAliases(registry) {
  return (sanitizeRegistry(registry) || emptyRegistry()).devices
    .filter((d) => d.type === 'disk')
    .map((d) => ({
      canonicalId: d.id,
      primaryName: d.primaryName,
      aliases: d.aliases
        .filter((a) => a.value.toLowerCase() !== d.id.toLowerCase())
        .map((a) => ({ value: a.value, kind: a.kind })),
    }))
    .sort((a, b) => a.canonicalId.localeCompare(b.canonicalId));
}

/**
 * 纯函数：卷 → 盘 的归属查询。返回该卷所属盘的规范标识，未登记归属时返回 null。
 * 归属是「至多一块盘」，不猜：注册表里没写就是 null，由调用方决定怎么提示。
 */
export function diskOfVolume(registry, volumeId) {
  const want = asString(volumeId);
  if (!want) return null;
  const key = want.toLowerCase();
  for (const d of (sanitizeRegistry(registry) || emptyRegistry()).devices) {
    if (d.type !== 'disk') continue;
    const owns = (d.links?.volumeIds || []).some((v) => String(v).toLowerCase() === key);
    if (owns) return d.id;
  }
  return null;
}

/** 纯函数：盘 → 卷列表（按注册表 links.volumeIds 原序）。 */
export function volumesOfDisk(registry, diskId) {
  const want = asString(diskId);
  if (!want) return [];
  const key = want.toLowerCase();
  const disk = (sanitizeRegistry(registry) || emptyRegistry()).devices
    .find((d) => d.type === 'disk' && d.id.toLowerCase() === key);
  return disk?.links?.volumeIds ? [...disk.links.volumeIds] : [];
}

/**
 * 纯函数：本机「盘符 → volumeId」——从身份注册表算，而不是读 host-disks 文档里的
 * `localHost` 单例槽。文档是多机共写的，那一槽只能记住最后一个写回的人；
 * 注册表按主机分片（`/device-registry/<hostname>-<machineId8>.json`），本机永远只写自己那片。
 *
 * 判据：volume 实体的 hostname 别名或 links.hostnames 命中本机主机名，且有 driveLetter 别名。
 * 一个盘符都没登记就返回 null（调用方自己决定退回 /api/hostinfo 还是空着）。
 */
export function localMountsFromRegistry(registry, hostname) {
  const want = asString(hostname);
  if (!want) return null;
  const key = want.toLowerCase();
  const volumes = {};
  for (const d of (sanitizeRegistry(registry) || emptyRegistry()).devices) {
    if (d.type !== 'volume') continue;
    const own = d.aliases.some((a) => a.kind === 'hostname' && String(a.value).toLowerCase() === key)
      || (Array.isArray(d.links?.hostnames) ? d.links.hostnames : []).some((h) => String(h).toLowerCase() === key);
    if (!own) continue;
    const letter = asString(d.aliases.find((a) => a.kind === 'driveLetter')?.value);
    if (!letter) continue;
    volumes[letter.toUpperCase()] = d.id;
  }
  return Object.keys(volumes).length ? { host: want, volumes } : null;
}

/**
 * 纯函数：主机标识（规范 id 与全部别名 uuid，小写）→ 显示名。
 * 给 attachSmartDisks 用：SMART 里的 host_uuid 认出来之后，主机要显示人看得懂的名字，
 * 而不是一串 uuid。
 */
export function hostLabelIndex(registry) {
  const out = new Map();
  for (const d of (sanitizeRegistry(registry) || emptyRegistry()).devices) {
    if (d.type !== 'host') continue;
    const label = asString(d.primaryName) || d.id;
    out.set(d.id.toLowerCase(), label);
    for (const a of d.aliases) {
      if (a.kind === 'deviceUuid') out.set(String(a.value).toLowerCase(), label);
    }
    for (const h of (Array.isArray(d.links?.hostnames) ? d.links.hostnames : [])) {
      out.set(`hostname:${String(h).toLowerCase()}`, label);
    }
  }
  return out;
}
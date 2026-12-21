// 设备身份域 · 写入层。
//
// 两半：纯函数（把一条映射/归并/整盘身份写进注册表快照，冲突时抛错）与
// createDeviceRegistryStore（唯一的 IO 壳：读写数据同步组根下按主机分片的注册表）。
//
// 规则本身（谁当规范标识、冲突怎么判）在 device-schema.js 的 kind 表与优先级里；
// 只读索引在 device-indexes.js。这一层不做查询，也不改 UI。
//
// 存储布局（按主机分片，解决多机同时写互相覆盖）：
//   /device-registry/<hostKey>.json   每台主机一片，片内仍是完整 v1 结构
//   /device-registry.json             旧版单文件，只在分片目录不存在时读一次做迁移来源，
//                                     之后既不读也不写（用户要求原地保留）
// 读 = 列目录全量读 → 按 id+type 合并 → 上层看到的是同一个 devices[]。
// 写 = 只写自己那片，且只写属于本机的实体（别人的实体留在别人的片里，不复制）。

import { getConfigRepo, onConfigRepo } from './config-repo.js';
import { readText } from './data-group-fs.js';
import {
  ALIAS_KINDS, LINK_ARRAY_KEYS, asString, timeValue, diskIdKind, emptyRegistry, sanitizeRegistry,
} from './device-schema.js';

export const STORAGE_KEY = 'zip-browser:device-registry:v1';
export const CONFIG_KEY = '/device-registry/identities';
export const DATA_DIR = '/device-registry';
/** 旧版单文件路径：只作为迁移来源，迁移后不再读写。 */
export const DATA_PATH = '/device-registry.json';

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, value),
    removeItem: (key) => map.delete(key),
  };
}

/**
 * 纯函数：把一条手工映射写入注册表（volumeId 为规范 ID，SN 作为 serial alias）。
 * 同一 SN 已指向别的 volumeId 时抛错——按 my-data 第 6 节不自动归并，交由用户裁决。
 */
export function upsertVolumeMapping(registry, input) {
  const base = sanitizeRegistry(registry) || emptyRegistry();
  const volumeId = asString(input?.volumeId);
  const serial = asString(input?.serial);
  // SN 可以为空：老盘经 USB 桥读不到 SN 时，卷仍要登记自己的 volumeId / 盘符 / 所属盘。
  if (!volumeId) throw new Error('缺少 volumeId');

  // 只在 volume 域内互斥：disk 实体上的 serial 与 volume.serial 语义不同
  // （前者是物理盘标识，后者是"这个卷在哪块盘上"的映射），可同值共存。
  // 带 diskIds 的调用来自采集：同一块盘的多个卷必然同 SN，盘级已登记且唯一，
  // 此时卷上的 serial 只是冗余展示，撞车就跳过它，不能因此整条卷不写。
  let writeSerial = !!serial;
  if (serial) {
    for (const d of base.devices) {
      if (d.type !== 'volume') continue;
      if (d.id === volumeId) continue;
      if (d.aliases.some((a) => a.kind === 'serial' && a.value.toLowerCase() === serial.toLowerCase())) {
        if (Array.isArray(input?.diskIds) && input.diskIds.length) { writeSerial = false; break; }
        throw new Error(`SN ${serial} 已映射到 ${d.id}，请先删除原映射`);
      }
    }
  }

  const now = new Date().toISOString();
  let device = base.devices.find((d) => d.id === volumeId && d.type === 'volume');
  if (!device) {
    device = { id: volumeId, type: 'volume', primaryName: input.primaryName || volumeId, aliases: [], updatedAt: now };
    base.devices.push(device);
  }
  const setAlias = (kind, value, source = 'user') => {
    if (!value) return;
    const existing = device.aliases.find((a) => a.kind === kind);
    if (existing) { existing.value = value; existing.source = source; }
    else device.aliases.push({ value, kind, source });
  };
  setAlias('volumeId', volumeId, 'dir-struct-gen');
  setAlias('serial', writeSerial ? serial : null, 'user');
  setAlias('hostname', asString(input.hostname), 'user');
  setAlias('driveLetter', asString(input.drive), 'user');
  setAlias('deviceUuid', asString(input.deviceUuid), 'user');
  if (Array.isArray(input.hostnames) && input.hostnames.length) {
    device.links = { ...(device.links || {}), hostnames: input.hostnames.map(asString).filter(Boolean) };
  }
  if (Array.isArray(input.diskIds) && input.diskIds.length) {
    const merged = new Set([...(device.links?.diskIds || []), ...input.diskIds.map(asString).filter(Boolean)]);
    device.links = { ...(device.links || {}), diskIds: [...merged] };
  }
  if (asString(input.deviceUuid)) {
    device.links = { ...(device.links || {}), deviceUuid: asString(input.deviceUuid) };
  }
  device.updatedAt = now;
  base.updatedAt = now;
  return base;
}

/**
 * 纯函数：把「本机现在挂了哪些卷、每个卷是哪个盘符」登记进身份注册表。
 *
 * 这是 `host-disks.v2.json` 里 `localHost` 单例槽的正解：文档是多机共写的，那个槽只能
 * 记住最后一个写回的人，换台机器读就会把别人的盘符当成自己的；注册表按主机分片，
 * 本机只写自己那片，天然不互覆。
 *
 * 只补不删：盘符是位置性标识，这次没挂到不代表以前的信息错了（拔掉 U 盘不该抹掉卷身份）。
 * 冲突一律不抛——采集到的东西不该因为人工映射挡路而整批丢掉，撞车的字段跳过即可。
 */
export function upsertLocalMounts(registry, input = {}) {
  const base = sanitizeRegistry(registry) || emptyRegistry();
  const hostname = asString(input.hostname);
  const deviceUuid = asString(input.deviceUuid);
  const hostnames = [...new Set([hostname, ...(Array.isArray(input.hostnames) ? input.hostnames : [])]
    .map(asString).filter(Boolean))];
  const volumes = Array.isArray(input.volumes) ? input.volumes : [];
  if (!hostname && !deviceUuid) return base;

  // 主机标识：注册表里已经有它的别名就沿用那条规范 id，否则用 device_uuid 新建。
  let canonicalHost = null;
  if (deviceUuid) {
    for (const d of base.devices) {
      if (d.type !== 'host') continue;
      if (d.id.toLowerCase() === deviceUuid.toLowerCase()
        || d.aliases.some((a) => a.kind === 'deviceUuid' && String(a.value).toLowerCase() === deviceUuid.toLowerCase())) {
        canonicalHost = d.id;
        break;
      }
    }
  }
  if (!canonicalHost) canonicalHost = deviceUuid || hostname;

  const now = new Date().toISOString();
  let host = base.devices.find((d) => d.type === 'host' && d.id.toLowerCase() === String(canonicalHost).toLowerCase());
  if (!host) {
    host = { id: canonicalHost, type: 'host', primaryName: asString(input.hostLabel) || hostname || canonicalHost, aliases: [], updatedAt: now };
    base.devices.push(host);
  }
  if (!host.primaryName || host.primaryName === host.id) host.primaryName = asString(input.hostLabel) || hostname || host.id;
  if (deviceUuid && !host.aliases.some((a) => a.kind === 'deviceUuid' && String(a.value).toLowerCase() === deviceUuid.toLowerCase())) {
    host.aliases.push({ value: deviceUuid, kind: 'deviceUuid', source: 'collect' });
  }
  for (const name of hostnames) {
    if (!host.aliases.some((a) => a.kind === 'hostname' && String(a.value).toLowerCase() === name.toLowerCase())) {
      host.aliases.push({ value: name, kind: 'hostname', source: 'collect' });
    }
  }
  const linkHosts = new Set([...(Array.isArray(host.links?.hostnames) ? host.links.hostnames : []), ...hostnames]);
  host.links = { ...(host.links || {}), hostnames: [...linkHosts] };
  host.updatedAt = now;

  for (const v of volumes) {
    const volumeId = asString(v?.volumeId);
    if (!volumeId) continue;
    let vol = base.devices.find((d) => d.type === 'volume' && d.id === volumeId);
    if (!vol) {
      vol = { id: volumeId, type: 'volume', primaryName: asString(v.primaryName) || volumeId, aliases: [], updatedAt: now };
      base.devices.push(vol);
    }
    const put = (kind, value, source = 'collect') => {
      const val = asString(value);
      if (!val) return;
      const hit = vol.aliases.find((a) => a.kind === kind);
      // 盘符是位置性信息，以本次采集为准；身份型（serial/deviceUuid）只补不改。
      if (!hit) vol.aliases.push({ value: val, kind, source });
      else if (kind === 'driveLetter') { hit.value = val; hit.source = source; }
    };
    put('volumeId', volumeId, 'collect');
    put('driveLetter', asString(v.driveLetter) || v.drive);
    put('deviceUuid', deviceUuid);
    put('serial', asString(v.serial) || v.diskSerial);
    // 主机名可以有很多个（RICHARD / surface pro5 / …），是别名不是位置字段，逐个追加而不是覆盖。
    for (const name of hostnames) {
      if (!vol.aliases.some((a) => a.kind === 'hostname' && String(a.value).toLowerCase() === name.toLowerCase())) {
        vol.aliases.push({ value: name, kind: 'hostname', source: 'collect' });
      }
    }
    const diskIds = new Set([...(Array.isArray(vol.links?.diskIds) ? vol.links.diskIds : []), ...(Array.isArray(v.diskIds) ? v.diskIds : [])].map(asString).filter(Boolean));
    vol.links = {
      ...(vol.links || {}),
      ...(diskIds.size ? { diskIds: [...diskIds] } : {}),
      hostnames: [...new Set([...(Array.isArray(vol.links?.hostnames) ? vol.links.hostnames : []), ...hostnames])],
    };
    vol.updatedAt = now;
  }

  base.updatedAt = now;
  return base;
}

/** 纯函数：删除一条映射；若实体除 volumeId 外无 alias，则整条删除。 */
export function removeVolumeMapping(registry, volumeId) {
  const base = sanitizeRegistry(registry) || emptyRegistry();
  const idx = base.devices.findIndex((d) => d.id === volumeId && d.type === 'volume');
  if (idx < 0) return base;
  const d = base.devices[idx];
  d.aliases = d.aliases.filter((a) => !(a.kind === 'serial' && a.source === 'user'));
  if (d.aliases.length <= 1 && !Object.keys(d.links || {}).length) base.devices.splice(idx, 1);
  else d.updatedAt = new Date().toISOString();
  base.updatedAt = new Date().toISOString();
  return base;
}

/**
 * 纯函数：把一条「别名 UUID → 规范 UUID」写入注册表（host 实体）。
 * 规范 ID 复用其中一个 device_uuid（第 2 节：不新建独立 UUID），其余 UUID 作为
 * deviceUuid alias（source:'user'）挂在同一实体上，主机换 UUID 后仍归一到同一台。
 * 同一别名 UUID 已指向别的规范 UUID 时抛错，不自动归并。
 */
export function upsertHostAlias(registry, input) {
  const base = sanitizeRegistry(registry) || emptyRegistry();
  const canonical = asString(input?.canonicalUuid);
  const alias = asString(input?.aliasUuid);
  if (!canonical || !alias) throw new Error('缺少规范 UUID 或别名 UUID');
  if (canonical.toLowerCase() === alias.toLowerCase()) throw new Error('规范 UUID 与别名 UUID 不能相同');

  for (const d of base.devices) {
    if (d.type !== 'host') continue;
    // 别名已挂到别的 host → 冲突
    if (d.aliases.some((a) => a.kind === 'deviceUuid' && a.value.toLowerCase() === alias.toLowerCase())
        && d.id.toLowerCase() !== canonical.toLowerCase()) {
      throw new Error(`别名 UUID ${alias} 已归并到 ${d.id}，请先删除原映射`);
    }
    // 规范 UUID 本身已是别的 host 的别名 → 不能反过来当规范
    if (d.id.toLowerCase() !== canonical.toLowerCase()
        && d.aliases.some((a) => a.kind === 'deviceUuid' && a.value.toLowerCase() === canonical.toLowerCase())) {
      throw new Error(`规范 UUID ${canonical} 已是 ${d.id} 的别名，请选它所在的规范 UUID`);
    }
  }

  const now = new Date().toISOString();
  let host = base.devices.find((d) => d.type === 'host' && d.id.toLowerCase() === canonical.toLowerCase());
  if (!host) {
    host = { id: canonical, type: 'host', primaryName: input.primaryName || canonical, aliases: [], updatedAt: now };
    base.devices.push(host);
  }
  if (!host.aliases.some((a) => a.kind === 'deviceUuid' && a.value.toLowerCase() === canonical.toLowerCase())) {
    host.aliases.push({ value: canonical, kind: 'deviceUuid', source: 'user' });
  }
  if (!host.aliases.some((a) => a.kind === 'deviceUuid' && a.value.toLowerCase() === alias.toLowerCase())) {
    host.aliases.push({ value: alias, kind: 'deviceUuid', source: 'user' });
  }
  const hostname = asString(input.hostname);
  if (hostname && !host.aliases.some((a) => a.kind === 'hostname' && a.value.toLowerCase() === hostname.toLowerCase())) {
    host.aliases.push({ value: hostname, kind: 'hostname', source: 'user' });
  }
  if (Array.isArray(input.hostnames) && input.hostnames.length) {
    const merged = new Set([...(host.links?.hostnames || []), ...input.hostnames.map(asString).filter(Boolean)]);
    host.links = { ...(host.links || {}), hostnames: [...merged] };
  }
  host.updatedAt = now;
  base.updatedAt = now;
  return base;
}

/** 纯函数：删除 host 实体上的一条别名 UUID；规范 UUID 自身的 alias 保留。 */
export function removeHostAlias(registry, canonicalUuid, aliasUuid) {
  const base = sanitizeRegistry(registry) || emptyRegistry();
  const idx = base.devices.findIndex((d) => d.type === 'host' && d.id.toLowerCase() === String(canonicalUuid || '').toLowerCase());
  if (idx < 0) return base;
  const host = base.devices[idx];
  const keep = String(aliasUuid || '').toLowerCase();
  host.aliases = host.aliases.filter((a) => {
    if (a.kind !== 'deviceUuid' || a.source !== 'user') return true;
    if (a.value.toLowerCase() === host.id.toLowerCase()) return true; // 规范 UUID 的自身 alias 始终保留
    return a.value.toLowerCase() !== keep;
  });
  const onlySelf = host.aliases.every((a) => a.kind === 'deviceUuid' && a.value.toLowerCase() === host.id.toLowerCase());
  if (onlySelf && !Object.keys(host.links || {}).length) base.devices.splice(idx, 1);
  else host.updatedAt = new Date().toISOString();
  base.updatedAt = new Date().toISOString();
  return base;
}

/**
 * 纯函数：把一条「别名标识 → 规范磁盘标识」写入注册表（disk 实体）。
 * 规范 ID 取用户选的一个标识（SN 或 UUID，第 2 节：不新建独立 UUID），
 * 别名标识按值形态记为 serial 或 diskUuid alias（source:'user'）。
 * 别名可以是 SN 也可以是 UUID；冲突规则与 host 一致，不自动归并。
 */
export function upsertDiskAlias(registry, input) {
  const base = sanitizeRegistry(registry) || emptyRegistry();
  const canonical = asString(input?.canonicalId);
  const alias = asString(input?.aliasId);
  if (!canonical || !alias) throw new Error('缺少规范标识或别名标识');
  if (canonical.toLowerCase() === alias.toLowerCase()) throw new Error('规范标识与别名标识不能相同');

  for (const d of base.devices) {
    if (d.type !== 'disk') continue;
    if (d.aliases.some((a) => a.value.toLowerCase() === alias.toLowerCase())
        && d.id.toLowerCase() !== canonical.toLowerCase()) {
      throw new Error(`别名标识 ${alias} 已归并到 ${d.id}，请先删除原归并`);
    }
    if (d.id.toLowerCase() !== canonical.toLowerCase()
        && d.aliases.some((a) => a.value.toLowerCase() === canonical.toLowerCase())) {
      throw new Error(`规范标识 ${canonical} 已是 ${d.id} 的别名，请选它所在的规范标识`);
    }
  }

  const now = new Date().toISOString();
  let disk = base.devices.find((d) => d.type === 'disk' && d.id.toLowerCase() === canonical.toLowerCase());
  if (!disk) {
    const model = asString(input.model);
    disk = { id: canonical, type: 'disk', primaryName: input.primaryName || model || canonical, aliases: [], updatedAt: now };
    base.devices.push(disk);
  }
  for (const value of [canonical, alias]) {
    if (!disk.aliases.some((a) => a.value.toLowerCase() === value.toLowerCase())) {
      disk.aliases.push({ value, kind: diskIdKind(value), source: 'user' });
    }
  }
  disk.updatedAt = now;
  base.updatedAt = now;
  return base;
}

/** 纯函数：删除 disk 实体上的一条别名标识；规范标识自身的 alias 保留。 */
export function removeDiskAlias(registry, canonicalId, aliasId) {
  const base = sanitizeRegistry(registry) || emptyRegistry();
  const idx = base.devices.findIndex((d) => d.type === 'disk' && d.id.toLowerCase() === String(canonicalId || '').toLowerCase());
  if (idx < 0) return base;
  const disk = base.devices[idx];
  const keep = String(aliasId || '').toLowerCase();
  disk.aliases = disk.aliases.filter((a) => {
    if (a.value.toLowerCase() === disk.id.toLowerCase()) return true;
    return a.value.toLowerCase() !== keep;
  });
  const onlySelf = disk.aliases.every((a) => a.value.toLowerCase() === disk.id.toLowerCase());
  if (onlySelf && !Object.keys(disk.links || {}).length) base.devices.splice(idx, 1);
  else disk.updatedAt = new Date().toISOString();
  base.updatedAt = new Date().toISOString();
  return base;
}

/**
 * 纯函数：把一块物理盘的完整身份写入 disk 实体（一次可带多条标识）。
 *
 * 与 upsertDiskAlias 的分工：那个是「把某个标识归并到另一个标识」，一次只加一条、要求两者不同；
 * 这个是从采集结果整盘落库，SN / WWN / PNPDeviceID 各一条 alias，并写 links.volumeIds 表示
 * 这块盘上有哪些卷（一个盘对应多个卷是常态，因此不能把 SN 只挂到"代表卷"上）。
 *
 * input: { id?, idKind?, serial?, model?, aliases?: (string|{value,kind?,source?})[], volumeIds?, source? }
 */
export function upsertDiskIdentity(registry, input) {
  const base = sanitizeRegistry(registry) || emptyRegistry();
  const entries = [];
  const push = (value, kind, source) => {
    const v = asString(value);
    if (!v) return;
    const k = kind || diskIdKind(v);
    if (!ALIAS_KINDS.has(k)) return;
    if (entries.some((e) => e.value.toLowerCase() === v.toLowerCase())) return;
    entries.push({ value: v, kind: k, source: asString(source) || 'user' });
  };
  push(input?.id, input?.idKind, input?.source);
  push(input?.serial, 'serial', input?.source);
  for (const a of Array.isArray(input?.aliases) ? input.aliases : []) {
    if (a === null || a === undefined) continue;
    if (typeof a === 'object') push(a.value, a.kind, a.source || input?.source);
    else push(a, null, input?.source);
  }
  if (!entries.length) throw new Error('缺少磁盘标识');

  const canonical = asString(input?.id)
    || entries.find((e) => e.kind === 'serial')?.value
    || entries[0].value;

  for (const d of base.devices) {
    if (d.type !== 'disk') continue;
    if (d.id.toLowerCase() === canonical.toLowerCase()) continue;
    const clash = d.aliases.find((a) => entries.some((e) => e.value.toLowerCase() === a.value.toLowerCase()));
    if (clash) throw new Error(`磁盘标识 ${clash.value} 已归并到 ${d.id}，请先删除原归并`);
  }

  const now = new Date().toISOString();
  let disk = base.devices.find((d) => d.type === 'disk' && d.id.toLowerCase() === canonical.toLowerCase());
  if (!disk) {
    disk = {
      id: canonical,
      type: 'disk',
      primaryName: asString(input?.model) || asString(input?.primaryName) || canonical,
      aliases: [],
      updatedAt: now,
    };
    base.devices.push(disk);
  } else if (asString(input?.model) && (!disk.primaryName || disk.primaryName === disk.id)) {
    disk.primaryName = asString(input.model);
  }
  for (const e of entries) {
    if (!disk.aliases.some((a) => a.value.toLowerCase() === e.value.toLowerCase())) disk.aliases.push(e);
  }
  const volumeIds = (Array.isArray(input?.volumeIds) ? input.volumeIds : []).map(asString).filter(Boolean);
  if (volumeIds.length) {
    const merged = new Set([...(disk.links?.volumeIds || []), ...volumeIds]);
    disk.links = { ...(disk.links || {}), volumeIds: [...merged] };
  }
  disk.updatedAt = now;
  base.updatedAt = now;
  return base;
}

// ── 分片：命名、合并、归属 ─────────────────────────────────────────────

/**
 * 分片文件名：<主机名>-<机器标识前 8 位>.json。
 *
 * 机器标识（MachineGuid / machine-id）拿不到时只留主机名，不编假后缀——
 * 文件名上的每个字符都要能对上真实依据。
 */
export function shardName({ hostname, machineId } = {}) {
  const host = String(hostname || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 40);
  const id = String(machineId || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (!host && !id) return null;
  return id ? `${host || 'host'}-${id.slice(0, 8)}.json` : `${host || 'host'}.json`;
}

/** 合并同 id 同 type 的两条实体：新的那份为准，别名与 links 取并集。 */
function mergeDevice(a, b) {
  const aNewer = timeValue(a.updatedAt) >= timeValue(b.updatedAt);
  const newer = aNewer ? a : b;
  const older = aNewer ? b : a;

  const aliases = newer.aliases.map((x) => ({ ...x }));
  const seen = new Set(aliases.map((x) => `${x.kind}\u0000${x.value.toLowerCase()}`));
  for (const x of older.aliases) {
    const key = `${x.kind}\u0000${x.value.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    aliases.push({ ...x });
  }

  const links = { ...(newer.links || {}) };
  for (const key of LINK_ARRAY_KEYS) {
    const list = [];
    const seenValues = new Set();
    for (const raw of [...(newer.links?.[key] || []), ...(older.links?.[key] || [])]) {
      const value = asString(raw);
      if (!value || seenValues.has(value.toLowerCase())) continue;
      seenValues.add(value.toLowerCase());
      list.push(value);
    }
    if (list.length) links[key] = list;
    else delete links[key];
  }
  if (!links.deviceUuid && older.links?.deviceUuid) links.deviceUuid = older.links.deviceUuid;

  return { ...newer, aliases, ...(Object.keys(links).length ? { links } : {}) };
}

/** 把若干分片合并成一份注册表：按 id+type 归并，别名与 links 取并集。 */
export function mergeRegistryParts(parts = []) {
  const byKey = new Map();
  for (const part of parts) {
    const clean = sanitizeRegistry(part);
    if (!clean) continue;
    for (const device of clean.devices) {
      const key = `${device.type}\u0000${device.id.toLowerCase()}`;
      const prev = byKey.get(key);
      byKey.set(key, prev ? mergeDevice(prev, device) : device);
    }
  }
  const devices = [...byKey.values()];
  const newest = devices.reduce((max, d) => Math.max(max, timeValue(d.updatedAt)), 0);
  return sanitizeRegistry({ v: 1, updatedAt: new Date(newest).toISOString(), devices }) || emptyRegistry();
}

/**
 * 判定一条实体归谁：'mine' 本机 / 'other' 别的机器 / 'unclaimed' 没有任何主机痕迹。
 *
 * 没有任何主机痕迹的实体（例如面板上手工加的 SN 映射）由看见它的主机持有，
 * 这样手工数据不会因为"判不出归属"被丢掉。
 */
export function deviceOwnership(device, ctx = {}) {
  const hostname = String(ctx.hostname || '').toLowerCase();
  const machineId = String(ctx.machineId || '').toLowerCase();
  const volumeIds = ctx.volumeIds instanceof Set
    ? ctx.volumeIds
    : new Set((ctx.volumeIds || []).map((v) => String(v || '').toLowerCase()).filter(Boolean));

  const valuesOf = (kind) => device.aliases
    .filter((a) => a.kind === kind)
    .map((a) => String(a.value).toLowerCase());
  const hostnames = new Set([...valuesOf('hostname'), ...(device.links?.hostnames || []).map((v) => String(v).toLowerCase())]);
  const uuids = new Set([...valuesOf('deviceUuid'), String(device.links?.deviceUuid || '').toLowerCase()].filter(Boolean));

  if (device.type === 'host') {
    if (machineId && uuids.has(machineId)) return 'mine';
    if (hostname && hostnames.has(hostname)) return 'mine';
    return uuids.size || hostnames.size ? 'other' : 'unclaimed';
  }
  if (device.type === 'volume') {
    if (volumeIds.has(device.id.toLowerCase())) return 'mine';
    if (hostname && hostnames.has(hostname)) return 'mine';
    if (machineId && uuids.has(machineId)) return 'mine';
    return hostnames.size || uuids.size ? 'other' : 'unclaimed';
  }
  if (device.type === 'disk') {
    const volumes = (device.links?.volumeIds || []).map((v) => String(v).toLowerCase());
    if (volumes.some((v) => volumeIds.has(v))) return 'mine';
    if (hostname && hostnames.has(hostname)) return 'mine';
    return volumes.length || hostnames.size ? 'other' : 'unclaimed';
  }
  return 'unclaimed';
}

/** 本机分片里该有哪些实体：自己的 + 判不出归属的。别人的留在别人的片里。 */
export function partitionRegistry(registry, ctx = {}) {
  const base = sanitizeRegistry(registry) || emptyRegistry();
  const normalized = {
    hostname: ctx.hostname,
    machineId: ctx.machineId,
    volumeIds: new Set((ctx.volumeIds instanceof Set
      ? [...ctx.volumeIds]
      : (ctx.volumeIds || [])).map((v) => String(v || '').toLowerCase()).filter(Boolean)),
  };
  return {
    ...base,
    devices: base.devices.filter((d) => deviceOwnership(d, normalized) !== 'other'),
  };
}

/**
 * 创建注册表仓库。
 *
 * 生产路径（readFs）：读数据同步组根下 /device-registry/ 的所有分片合并使用，
 * 写只写本机那一片。hostContext（主机名 / 机器标识 / 本机卷 ID）由调用方在
 * 拿到 /api/hostinfo 之后用 setHostContext() 补上；没有它就不落盘，避免乱写一片。
 * 旧参数 storage / repoFactory 仅留给单测，不再写配置同步组。
 */
export function createDeviceRegistryStore({ storage, repoFactory, readFs, flush: flushGroup, onChange, hostContext } = {}) {
  const globals = typeof window !== 'undefined' ? window : globalThis;
  const local = storage || globals.localStorage || memoryStorage();
  const fileMode = typeof readFs === 'function';
  const useShared = !fileMode && repoFactory === undefined;
  const factory = useShared ? null : repoFactory;

  let repo = null;
  let backend = fileMode ? 'data-group' : 'local';
  let data = emptyRegistry();
  // 后端能不能列目录决定用分片还是退回旧单文件（不支持 readdir 的后端保持原行为）。
  let sharded = true;

  function normalizeContext(next = {}) {
    const volumeIds = Array.isArray(next.volumeIds)
      ? next.volumeIds.map(asString).filter(Boolean)
      : Array.isArray(ctx.volumeIds) ? ctx.volumeIds : [];
    return {
      hostname: asString(next.hostname) || null,
      machineId: asString(next.machineId) || null,
      volumeIds,
    };
  }
  let ctx = {
    hostname: asString(hostContext?.hostname) || null,
    machineId: asString(hostContext?.machineId) || null,
    volumeIds: Array.isArray(hostContext?.volumeIds) ? hostContext.volumeIds.map(asString).filter(Boolean) : [],
  };

  function setHostContext(next) {
    ctx = normalizeContext({ ...ctx, ...(next || {}) });
    return { ...ctx, volumeIds: [...ctx.volumeIds] };
  }
  function shardPath() {
    const name = shardName(ctx);
    return name ? `${DATA_DIR}/${name}` : null;
  }

  function readLocal() {
    try { return sanitizeRegistry(JSON.parse(local.getItem(STORAGE_KEY) || 'null')); }
    catch { return null; }
  }
  function readRepo() {
    try { return sanitizeRegistry(repo?.getConfig?.(CONFIG_KEY)); }
    catch { return null; }
  }
  function writeLocal(next) {
    try { local.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { /* 隐私模式 */ }
  }
  function writeRepo(next) {
    if (!repo || typeof repo.setConfig !== 'function') return;
    try { repo.setConfig(CONFIG_KEY, next); } catch { /* 本地镜像兜底 */ }
  }
  function snapshot() { return JSON.parse(JSON.stringify(data)); }
  function adopt(next) { data = sanitizeRegistry(next) || emptyRegistry(); if (!fileMode) writeLocal(data); return snapshot(); }

  /** 读全部分片并合并；目录不存在返回 null（区分「没有分片」和「分片是空的」）。 */
  async function readShards(fp) {
    if (typeof fp.readdir !== 'function') return null;
    let names;
    try { names = await fp.readdir(DATA_DIR); }
    catch { return null; }
    const parts = [];
    for (const raw of names || []) {
      const name = String(raw?.name ?? raw);
      if (!/\.json$/i.test(name)) continue;
      try { parts.push(JSON.parse(await readText(fp, `${DATA_DIR}/${name}`))); }
      catch { /* 单片坏掉不拖垮整体：其余分片照常合并 */ }
    }
    return mergeRegistryParts(parts);
  }

  async function readFileData() {
    const fp = readFs?.();
    if (!fp || typeof fp.readFile !== 'function') return null;
    if (sharded) {
      const merged = await readShards(fp);
      if (merged) return merged;
      // 分片目录还不存在：读一次旧单文件当迁移来源，之后不再读它。
    }
    try { return sanitizeRegistry(JSON.parse(await readText(fp, DATA_PATH))); }
    catch { return null; }
  }

  // 上次真正落盘的内容指纹（按目标路径记）。内容一模一样就不再写：
  // 写一次就抬一次 mtime，同步层会把它当成「有新改动」重新比一遍内容，
  // 多台设备之间就变成每采一次就互相同步一轮。
  //
  // 指纹里剔掉 `updatedAt`：每次 upsert 都会把「这一刻」写进实体和整份文档，
  // 拿它当内容变化的话，同一份映射点两下也会因为毫秒不同而重写一遍。
  const lastWritten = new Map();
  function contentSignature(registry) {
    return JSON.stringify(registry, (key, value) => (key === 'updatedAt' ? undefined : value));
  }
  async function writeFileData(next) {
    const fp = readFs?.();
    if (!fp || typeof fp.writeFile !== 'function') return false;
    try {
      if (!sharded) {
        const signature = contentSignature(next);
        if (lastWritten.get(DATA_PATH) === signature) return false;
        await fp.writeFile(DATA_PATH, `${JSON.stringify(next, null, 2)}\n`);
        lastWritten.set(DATA_PATH, signature);
        if (typeof flushGroup === 'function') await flushGroup();
        return true;
      }
      const target = shardPath();
      if (!target) return false; // 还不知道自己是谁：宁可不写，也不乱落一片
      const part = partitionRegistry(next, ctx);
      const signature = contentSignature(part);
      if (lastWritten.get(target) === signature) return false;
      if (typeof fp.mkdir === 'function') {
        // 先试递归建（一次搞定），后端不认 recursive 时退回单层建
        try { await fp.mkdir(DATA_DIR, { recursive: true }); }
        catch { try { await fp.mkdir(DATA_DIR); } catch { /* 已存在或建不了，交给 writeFile 报错 */ } }
      }
      await fp.writeFile(target, `${JSON.stringify(part, null, 2)}\n`);
      lastWritten.set(target, signature);
      if (typeof flushGroup === 'function') await flushGroup();
      return true;
    } catch (err) {
      // 写不进去要能看见原因：同步组掉线时最容易被当成"登记没生效"
      try { console.warn('[device-store] 写入身份分片失败：', err?.message || String(err)); } catch { /* 无 console */ }
      return false;
    }
  }
  // 写盘串行化：一次采集会连续 upsert 多条，并发 writeFile 可能让旧快照后落盘。
  let writeChain = Promise.resolve();
  function persist(next) {
    if (fileMode) {
      writeChain = writeChain.then(() => writeFileData(data), () => writeFileData(data));
      return;
    }
    writeLocal(next);
    writeRepo(next);
  }

  function mergeFromSources(fromRepo, fromLocal, notify = false) {
    let chosen = fromRepo && fromLocal
      ? (timeValue(fromRepo.updatedAt) >= timeValue(fromLocal.updatedAt) ? fromRepo : fromLocal)
      : (fromRepo || fromLocal);
    if (!chosen) chosen = { ...emptyRegistry(), updatedAt: new Date().toISOString() };
    const changed = chosen.updatedAt !== data.updatedAt;
    adopt(chosen);
    if (!fileMode && readRepo()?.updatedAt !== data.updatedAt) writeRepo(data);
    if (changed && notify && onChange) onChange(snapshot());
    return snapshot();
  }

  function mergeFromRepo(notify = false) {
    return mergeFromSources(readRepo(), readLocal(), notify);
  }

  function attachRepo(next) {
    repo = next || null;
    backend = repo ? 'zenfs' : 'local';
    mergeFromRepo(true);
  }

  async function init() {
    if (fileMode) {
      // 后端支持列目录才用分片；不支持就维持旧单文件（否则读不到已有的那一片）。
      // 此刻还没连上同步组（probe 为空）时保持默认的分片模式，等 reload() 再判断。
      const probe = readFs?.();
      if (probe) sharded = typeof probe.readdir === 'function';
      const loaded = await readFileData();
      data = loaded || { ...emptyRegistry(), updatedAt: new Date().toISOString() };
      backend = readFs() ? 'data-group' : 'local';
      // 这里不再预写空文件：还不知道自己是哪台主机时落盘会写出无名分片，
      // 第一次真正有内容要写时再建目录与分片。
      return { backend, data: snapshot() };
    }
    if (useShared) {
      repo = getConfigRepo();
      backend = repo ? 'zenfs' : 'local';
      onConfigRepo(attachRepo);
    } else if (factory) {
      try { repo = await factory(); backend = 'zenfs'; }
      catch { repo = null; backend = 'local'; }
    }
    mergeFromRepo(false);
    return { backend, data: snapshot() };
  }

  /**
   * 重新从同步组读一遍（合并所有分片）。启动那一刻同步组可能还没连上，
   * 连上之后必须先重读再写，否则会用空快照覆盖掉自己已有的那一片。
   */
  async function reload() {
    if (!fileMode) { mergeFromRepo(true); return snapshot(); }
    const probe = readFs?.();
    if (!probe) return snapshot();
    sharded = typeof probe.readdir === 'function';
    const loaded = await readFileData();
    if (loaded) adopt(loaded);
    return snapshot();
  }

  /** 写入一条映射（校验冲突），同步到本地镜像与 repo。 */
  function upsert(input) {
    data = upsertVolumeMapping(data, input);
    persist(data);
    if (onChange) onChange(snapshot());
    return snapshot();
  }
  function remove(volumeId) {
    data = removeVolumeMapping(data, volumeId);
    persist(data);
    if (onChange) onChange(snapshot());
    return snapshot();
  }
  /** 写入/删除一条 UUID 归并（host 实体的 deviceUuid alias）。 */
  function upsertHost(input) {
    data = upsertHostAlias(data, input);
    persist(data);
    if (onChange) onChange(snapshot());
    return snapshot();
  }
  function removeHost(canonicalUuid, aliasUuid) {
    data = removeHostAlias(data, canonicalUuid, aliasUuid);
    persist(data);
    if (onChange) onChange(snapshot());
    return snapshot();
  }
  /** 写入/删除一条磁盘标识归并（disk 实体）。 */
  function upsertDisk(input) {
    data = upsertDiskAlias(data, input);
    persist(data);
    if (onChange) onChange(snapshot());
    return snapshot();
  }
  /** 整盘落库：一次写入 SN / WWN / PNPDeviceID 等多条标识与所属卷。 */
  function upsertDiskFull(input) {
    data = upsertDiskIdentity(data, input);
    persist(data);
    if (onChange) onChange(snapshot());
    return snapshot();
  }
  function removeDisk(canonicalId, aliasId) {
    data = removeDiskAlias(data, canonicalId, aliasId);
    persist(data);
    if (onChange) onChange(snapshot());
    return snapshot();
  }
  /** 登记本机当前挂载（主机 + 盘符 → volumeId），替代 host-disks 文档里的 localHost 单例槽。 */
  function upsertMounts(input) {
    data = upsertLocalMounts(data, input);
    persist(data);
    if (onChange) onChange(snapshot());
    return snapshot();
  }
  function flush() {
    if (fileMode) {
      writeChain = writeChain.then(() => writeFileData(data), () => writeFileData(data));
      return writeChain;
    }
    if (repo && typeof repo.flush === 'function') {
      try { return repo.flush(); } catch { /* 离线忽略 */ }
    }
    return Promise.resolve();
  }

  return {
    init, snapshot, upsert, remove, upsertHost, removeHost, upsertDisk, removeDisk,
    upsertDiskIdentity: upsertDiskFull, upsertMounts, flush, reload, setHostContext, shardPath,
    get backend() { return backend; },
    get data() { return data; },
    get hostContext() { return { ...ctx, volumeIds: [...ctx.volumeIds] }; },
  };
}
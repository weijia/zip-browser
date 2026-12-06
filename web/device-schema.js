// 设备身份域 · 数据形状层（host / disk / volume / network）。
//
// 只回答「一份注册表长什么样、哪些标识合法」：实体类型、别名 kind 表、
// 身份型与属性型的区分、结构校验。不含 IO，不含归并策略，不含查询——
// 那些在 device-store.js（写）与 device-indexes.js（读）里。
//
// 结构遵循 my-data/docs/formats/device-identity-registry.md：
//   { v: 1, updatedAt: <ISO8601>, devices: [{ id, type, primaryName, aliases, links, updatedAt }] }

/** 实体类型：卷 / 主机 / 物理盘 / 网络后端。 */
export const ENTITY_TYPES = ['volume', 'host', 'disk', 'network'];

export const ALIAS_KINDS = new Set([
  'volumeId', 'volumeKey', 'serial', 'diskUuid', 'deviceUuid', 'hostname', 'volumeLabel',
  'driveLetter', 'backendId', 'backendName', 'cacheDir', 'cacheLabel', 'webUuid', 'wwn', 'other',
]);

/** links 里允许的数组键：volumes↔disks 双向归属，其余为历史键。 */
export const LINK_ARRAY_KEYS = ['hostnames', 'volumeIds', 'diskIds', 'backendIds', 'cacheDirs'];

/** 身份型别名：整表唯一，同一 value 只能指向一个实体。其余 kind 是属性，允许多实体同值。 */
export const IDENTITY_ALIAS_KINDS = new Set(['volumeId', 'volumeKey', 'serial', 'wwn', 'cacheDir']);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 各类实体可以当规范标识的别名 kind，按优先级从高到低。
 *
 * 这里只给 kind 级的粗细度；同一 kind 内部再分「smartctl 实测 > WMI > openlist 派生」
 * 属于采集侧的 source 排序，由 device-sources / device-resolve 决定，不放这一层。
 * 位置性标签（diskNumber、盘符、hostname、deviceName）永不入选，只做 alias。
 */
export const CANONICAL_KINDS = {
  host: ['deviceUuid'],
  disk: ['serial', 'wwn', 'diskUuid', 'other'],
  volume: ['volumeId', 'volumeKey'],
};

/** 只在 alias 里出现、不能当规范标识的位置性 kind。 */
export const LOCATION_ONLY_KINDS = new Set(['driveLetter', 'volumeLabel', 'hostname', 'backendName', 'cacheLabel']);

export function isEntityType(type) {
  return ENTITY_TYPES.includes(type);
}

export function asString(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s || null;
}

export function timeValue(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const s = asString(v);
  if (!s) return 0;
  const n = Date.parse(s);
  return Number.isFinite(n) ? n : 0;
}

/** 磁盘标识既可能是 SN 也可能是 UUID（SMART 记录的 uuid），按值形态选 alias kind。 */
export function diskIdKind(value) {
  return UUID_RE.test(asString(value) || '') ? 'diskUuid' : 'serial';
}

export function emptyRegistry() {
  return { v: 1, updatedAt: new Date(0).toISOString(), devices: [] };
}

/** 按 my-data 第 6 节：同一 value+kind 整表最多指向一个 id；重复时保留首次出现。 */
export function sanitizeRegistry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const devices = [];
  const claimed = new Set();
  for (const d of Array.isArray(raw.devices) ? raw.devices : []) {
    if (!d || typeof d !== 'object') continue;
    const id = asString(d.id);
    const type = asString(d.type);
    if (!id || !isEntityType(type)) continue;
    const aliases = [];
    for (const a of Array.isArray(d.aliases) ? d.aliases : []) {
      if (!a || typeof a !== 'object') continue;
      const value = asString(a.value);
      const kind = asString(a.kind);
      if (!value || !kind || !ALIAS_KINDS.has(kind)) continue;
      // 按 my-data 第 6 节：同一 value+kind 整表最多指向一个 id —— 只对「身份型」别名成立。
      // 身份型（volumeId / serial / wwn / cacheDir…）整表唯一，重复时保留首次出现；
      // 属性型（hostname / driveLetter / volumeLabel / deviceUuid…）多个实体天然同值：
      // 一台主机上的每个卷都写同一个 hostname，若按整表去重就只剩第一个卷有主机。
      // 另外 host / disk 的别名按 type 分域：disk.serial 与 volume.serial 语义不同，可同值。
      const scoped = type === 'host' || type === 'disk' || !IDENTITY_ALIAS_KINDS.has(kind);
      const unique = scoped
        ? `${type}\u0000${id}\u0000${kind}\u0000${value.toLowerCase()}`
        : `${kind}\u0000${value.toLowerCase()}`;
      if (claimed.has(unique)) continue;
      claimed.add(unique);
      const alias = { value, kind, source: asString(a.source) || 'user' };
      const observedAt = asString(a.observedAt);
      if (observedAt) alias.observedAt = observedAt;
      aliases.push(alias);
    }
    const links = {};
    if (d.links && typeof d.links === 'object') {
      const deviceUuid = asString(d.links.deviceUuid);
      if (deviceUuid) links.deviceUuid = deviceUuid;
      for (const key of LINK_ARRAY_KEYS) {
        const arr = (Array.isArray(d.links[key]) ? d.links[key] : [])
          .map(asString).filter(Boolean);
        if (arr.length) links[key] = arr;
      }
    }
    devices.push({
      id, type,
      primaryName: asString(d.primaryName) || id,
      aliases,
      ...(Object.keys(links).length ? { links } : {}),
      updatedAt: asString(d.updatedAt) || new Date(timeValue(d.updatedAt)).toISOString(),
    });
  }
  return {
    v: 1,
    updatedAt: asString(raw.updatedAt) || new Date(timeValue(raw.updatedAt)).toISOString(),
    devices,
  };
}
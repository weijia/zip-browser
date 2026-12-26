// 从 RemoteStorage 账户根 ufs-nodes/ 读取 CPP daemon / home_cloud 上报的主机+磁盘信息。
//
// 与清单数据的区别：struct/、file-list/ 走 zen-fs-config 数据组 fs（挂载到 basePath），
// 而 ufs-nodes/ 在 RS 账户根（与 basePath 同级），数据组 fs 读不到，必须用独立 RS 客户端直连。
// 凭据来自 manifest-sync.getRsCredentials()（复用同步组已连 RS 后端，零额外配置）。
// 客户端 zen-rs-client.global.js（RemoteStorageFileSystem）按需注入，避免拖慢主页面。
//
// 成本控制：readFile 没有内容缓存，每个文件都是一次真实 HTTP RTT（实测 300-900ms），
// 所以这里加了两层——应用层 TTL（本文件的 cache）挡掉重复开面板，目录列表靠复用
// 同一客户端实例命中的 5 分钟 TTL 缓存，读文件本身并发 6 路。
//
// 归一化逻辑移植自 onenav/src/components/apps/hostmonitor/{fetch,normalize}.ts，
// 分类规则与 my-data/docs/formats/host-disk-info-format.md 一致。

const UFS_DIR = 'ufs-nodes';
const ONLINE_THRESHOLD_MS = 30 * 60 * 1000;
/** 遥测目录的缓存时效：面板反复开关不该每次都把 20+ 个文件重拉一遍。 */
const CACHE_TTL_MS = 120 * 1000;
/** 单次读取的并发上限：23 个文件串行要串 23 个 RTT。 */
const READ_CONCURRENCY = 6;

// 最近一次读取的详细过程，供「主机磁盘」面板显示诊断，定位「有卷没主机」断在哪一步。
let lastDiagnostic = null;
export function getLastReadDiagnostic() { return lastDiagnostic; }

/** 缓存按「端点」区分：换账号 / 换 basePath 后不能复用上一份。 */
let cache = { key: '', at: 0, value: null };
/** 面板要显示「几分钟前读到的那份」，读数从这里取。 */
export function getUfsCacheInfo() {
  if (!cache.value) return null;
  return { key: cache.key, at: cache.at, ageMs: Date.now() - cache.at, count: cache.value.length };
}
export function clearUfsCache() { cache = { key: '', at: 0, value: null }; }

/** 复用同一个 RS 客户端实例：目录列表缓存挂在实例上，每次 new 就等于每次都重新拉目录。 */
let rsClient = { key: '', fs: null };
function getRsFs(Ctor, credentials) {
  const key = `${String(credentials.href)}|${String(credentials.token)}`;
  if (rsClient.fs && rsClient.key === key) return rsClient.fs;
  const fs = new Ctor({ href: credentials.href, token: credentials.token, timeout: 30000 });
  rsClient = { key, fs };
  return fs;
}

function asString(v) {
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  return null;
}
function asNumber(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}
function toMs(v) {
  const n = asNumber(v);
  if (n == null) return null;
  return n < 1e12 ? n * 1000 : n;
}

/**
 * 纯函数：把 ufs-nodes/ 下的原始 JSON 数组分类。
 * 规则（最具体优先）：type==='disk' → SMART；含 host_info → 主机明细；
 * 含 capabilities/inbox/mqtt → 节点控制；其余 → 心跳。
 */
export function classifyUfsNodes(raws) {
  const out = [];
  for (const raw of Array.isArray(raws) ? raws : []) {
    if (!raw || typeof raw !== 'object') continue;
    let kind;
    if (raw.type === 'disk') kind = 'disk';
    else if (raw.host_info && typeof raw.host_info === 'object') kind = 'detail';
    else if ('capabilities' in raw || 'inbox' in raw || 'mqtt' in raw) kind = 'node-control';
    else kind = 'heartbeat';
    out.push({ kind, raw });
  }
  return out;
}

/**
 * 纯函数：把 `disk_partition_mappings` 统一成数组。
 *
 * 约定是数组（cpp-daemon reporter 与 /api/hostinfo/telemetry 都写数组），但历史上有几份
 * 文档把单条映射写成了对象（甚至按卷字母做 key 的对象表）。读端认不出这个形状就等于
 * 「盘没挂任何卷」——页面上表现成整块盘容量未知，而盘和卷本身都在文档里。
 * 这里把两种写法都收成数组，脏数据不至于让页面丢事实。
 */
export function mappingListOf(detail) {
  const value = detail?.disk_partition_mappings;
  if (Array.isArray(value)) return value.filter((m) => m && typeof m === 'object');
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value)
    .filter(([, m]) => m && typeof m === 'object')
    .map(([key, m]) => (m.LogicalDisk || m.Partition ? m : { ...m, LogicalDisk: key }));
}

/** 纯函数：归一化为主机视图列表（移植 onenav normalizeUfsNodes，控制节点并入 hosts 的 controls）。 */
export function normalizeUfsNodes(raws) {
  const parsed = classifyUfsNodes(raws);
  const heartbeats = new Map();
  const disks = new Map();      // key: serial
  const details = new Map();    // key: device_uuid
  const controls = [];
  const controlStatus = new Map(); // {uuid}.json 兼具心跳与控制字段，补做心跳来源

  for (const { kind, raw } of parsed) {
    if (kind === 'heartbeat') {
      const u = asString(raw.uuid);
      if (u) heartbeats.set(u, raw);
    } else if (kind === 'disk') {
      const s = asString(raw.serial);
      if (s) disks.set(s, raw);
    } else if (kind === 'detail') {
      const du = asString(raw.host_info?.device_uuid);
      if (du) details.set(du, raw);
    } else if (kind === 'node-control') {
      controls.push(raw);
      const u = asString(raw.uuid);
      if (u && (raw.last_access != null || raw.local_ip != null)) controlStatus.set(u, raw);
    }
  }

  const buildLogical = (serial, physicalDeviceId, detail) => {
    if (!detail) return [];
    const maps = mappingListOf(detail);
    const logicals = Array.isArray(detail.logical_disks) ? detail.logical_disks : [];
    const byDev = new Map();
    for (const l of logicals) {
      const dev = asString(l.DeviceID);
      if (dev) byDev.set(dev, l);
    }
    const pushVolume = (l, deviceId) => ({
      deviceId,
      volumeName: asString(l.VolumeName) || '',
      fileSystem: asString(l.FileSystem) || '',
      sizeGB: asNumber(l.SizeGB),
      freeSpaceGB: asNumber(l.FreeSpaceGB),
      usedSpaceGB: asNumber(l.UsedSpaceGB),
      usagePercent: asNumber(l.UsagePercent),
      driveType: asNumber(l.DriveType),
      // 写端会把「这次没采到」的卷标成 Online:false 留在文档里，而不是删掉。
      // 老文档没有这个字段，按在线处理。
      online: l.Online !== false,
      lastSeenAt: asString(l.LastSeenAt) || null,
      offlineSince: asString(l.OfflineSince) || null,
    });
    const result = [];
    const seen = new Set();
    for (const m of maps) {
      const ps = asString(m.PhysicalDiskSerial);
      const pd = asString(m.PhysicalDisk);
      if (ps !== serial && !(physicalDeviceId && pd === physicalDeviceId)) continue;
      const ld = asString(m.LogicalDisk);
      const l = ld ? byDev.get(ld) : null;
      if (!l) continue;
      result.push(pushVolume(l, ld));
      seen.add(String(ld).toLowerCase());
    }
    // 映射表不是唯一依据：logical_disks 自己也带 PhysicalDiskSerial / PhysicalDisk，
    // 写端只给在线盘写映射时（见 2026-12-26 13:14 那份只剩 C: 一条），按映射取就对不上
    // 离线盘上的卷，整块盘变成「容量未知」。这里用卷自身带的盘标识补一遍。
    for (const l of logicals) {
      const dev = asString(l.DeviceID);
      if (!dev || seen.has(dev.toLowerCase())) continue;
      const ps = asString(l.PhysicalDiskSerial);
      const pd = asString(l.PhysicalDisk);
      if (ps !== serial && !(physicalDeviceId && pd === physicalDeviceId)) continue;
      result.push(pushVolume(l, dev));
      seen.add(dev.toLowerCase());
    }
    return result;
  };

  const buildDiskView = (serial, smart, detail) => {
    const pm = Array.isArray(detail?.physical_disks)
      ? detail.physical_disks.find((p) => asString(p.SerialNumber) === serial) : null;
    const physicalDeviceId = pm ? asString(pm.DeviceID) : null;
    return {
      serial,
      uuid: smart ? asString(smart.uuid) : null,
      model: smart ? asString(smart.model) : (pm ? asString(pm.Model) : null),
      capacity: smart ? asString(smart.capacity) : (pm && asNumber(pm.SizeGB) != null ? `${pm.SizeGB} GB` : null),
      interfaceType: smart ? asString(smart.interface) : (pm ? asString(pm.InterfaceType) : null),
      temperature: smart ? asNumber(smart.temperature) : null,
      health: smart ? asString(smart.health) : null,
      firmware: smart ? asString(smart.firmware) : (pm ? asString(pm.FirmwareRevision) : null),
      deviceId: physicalDeviceId,
      mediaType: pm ? asString(pm.MediaType) : null,
      partitions: pm ? asNumber(pm.Partitions) : null,
      status: pm ? asString(pm.Status) : null,
      // 盘级离线标记同卷：本次没采到不等于这块盘不存在。
      online: pm ? pm.Online !== false : true,
      lastSeenAt: pm ? (asString(pm.LastSeenAt) || null) : null,
      offlineSince: pm ? (asString(pm.OfflineSince) || null) : null,
      logicalDisks: buildLogical(serial, physicalDeviceId, detail),
      hasSmart: !!smart,
      hasDetail: !!pm,
    };
  };

  /**
   * 本机的盘视图：先按「明细里的物理盘」铺底，再用「SN 完全相同」的 SMART **补充**属性。
   *
   * 注意这里不再按 `smart.host_uuid === uuid` 取 SMART：SMART 的 `host_uuid` 来自
   * home_cloud 的 uuid 空间，与明细的 `device_uuid` 不是同一个 id（见
   * my-data/docs/formats/host-disk-info-format.md §3.6）。按它相等去挂，结果是
   * 每份 SMART 各自变成一台「没有心跳、没有明细」的幽灵主机，而真主机那侧永远没有
   * 健康/温度。剩下的 SMART（SN 与 WMI 写法不同、或那台机本次没有明细）由
   * host-disk-merge 的 attachSmartDisks() 用注册表里的磁盘别名去认，认不出来才算独立主机。
   */
  const buildDiskViews = (uuid, detail) => {
    const views = [];
    for (const p of (Array.isArray(detail?.physical_disks) ? detail.physical_disks : [])) {
      const s = asString(p.SerialNumber);
      if (!s || views.some((v) => v.serial === s)) continue;
      // 只有 SN 一字不差时才附加 SMART；写法不同的（NVMe 的 EUI64 vs 厂商串）留给
      // merge 按注册表别名认，避免这里按 uuid 猜归属。
      views.push(buildDiskView(s, disks.get(s), detail));
    }
    return views;
  };

  // 主机来源只有心跳 / 节点控制 / 主机明细；**SMART 文件不产生主机**。
  // SMART 的 host_uuid 是 home_cloud 的 uuid 空间，与明细的 device_uuid 不同源，
  // 拿它造主机只会造出「有盘没主机信息」的幽灵主机（§3.6 实测）。
  const hostUuids = new Set([
    ...heartbeats.keys(),
    ...controlStatus.keys(),
    ...details.keys(),
  ]);

  const hosts = [];
  for (const uuid of hostUuids) {
    const hb = heartbeats.get(uuid) || controlStatus.get(uuid) || null;
    const detail = details.get(uuid);
    const info = detail?.host_info;
    const lastAccessMs = hb ? toMs(hb.last_access) : null;
    hosts.push({
      uuid,
      name: asString(info?.device_name) ?? (hb ? asString(hb.name) : null),
      hostname: asString(info?.hostname) ?? null,
      platform: asString(info?.platform) ?? null,
      platformVersion: asString(info?.platform_version) ?? null,
      machine: asString(info?.machine) ?? null,
      serialNumber: asString(info?.serial_number) ?? null,
      localIp: hb ? asString(hb.local_ip) : null,
      lastAccessMs,
      online: lastAccessMs != null && Date.now() - lastAccessMs <= ONLINE_THRESHOLD_MS,
      hasDetail: !!detail,
      disks: buildDiskViews(uuid, detail),
    });
  }
  hosts.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return (b.lastAccessMs || 0) - (a.lastAccessMs || 0);
  });

  // 没被任何主机的物理盘「按 SN 一字不差」认领的 SMART，单独交出去：
  // 归属只能由 merge 用注册表的磁盘别名 + 主机别名判断，不能在这里按 host_uuid 猜。
  const claimed = new Set();
  for (const h of hosts) for (const d of h.disks) if (d.hasSmart && d.serial) claimed.add(d.serial);
  const smartDisks = [];
  for (const [serial, raw] of disks) {
    if (claimed.has(serial)) continue;
    smartDisks.push({
      serial,
      diskUuid: asString(raw.uuid),
      hostUuid: asString(raw.host_uuid),
      hostName: asString(raw.host_name),
      model: asString(raw.model),
      capacity: asString(raw.capacity),
      interfaceType: asString(raw.interface),
      firmware: asString(raw.firmware),
      temperature: asNumber(raw.temperature),
      health: asString(raw.health),
      lastAccess: asString(raw.last_access),
    });
  }

  return { hosts, controlCount: controls.length, smartDisks };
}

/**
 * RemoteStorageFileSystem.readFile() 只接受 path，返回 Uint8Array（不支持 Node 的 'utf8' 参数）。
 * 必须显式解码，否则 JSON.parse(Uint8Array) 会把字节数组当字符串而全部解析失败。
 */
export async function decodeFileText(data) {
  if (typeof data === 'string') return data;
  if (typeof data?.text === 'function') return await data.text();
  if (data?.buffer && typeof data.byteOffset === 'number') {
    return new TextDecoder('utf-8').decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  if (data instanceof ArrayBuffer) return new TextDecoder('utf-8').decode(data);
  return String(data);
}

/** 按需加载 RS 客户端 global bundle（只注入一次）。 */
let loader = null;
function ensureClient() {
  if (globalThis.ZenRSClient?.RemoteStorageFileSystem) return Promise.resolve();
  if (!loader) {
    loader = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'vendor/zen-rs-client.global.js';
      s.onload = () => globalThis.ZenRSClient?.RemoteStorageFileSystem
        ? resolve() : reject(new Error('RS 客户端加载后未暴露 RemoteStorageFileSystem'));
      s.onerror = () => reject(new Error('无法加载 RS 客户端 vendor/zen-rs-client.global.js'));
      document.head.appendChild(s);
    }).catch((e) => { loader = null; throw e; });
  }
  return loader;
}

/**
 * 从 RS 账户根列出并读取 ufs-nodes/ 下全部 JSON，返回归一化前的原始对象数组。
 * credentials: { href, token }。单文件失败跳过；401/403 抛特定错误提示重新授权。
 *
 * options.force=true 跳过缓存并失效目录列表（用户点「重新读取」时用）；
 * 默认命中 2 分钟内的缓存——这个目录只在 CPP daemon 上报时变化，没必要每次开面板都全量拉。
 */
export async function fetchUfsNodesRaw(credentials, options = {}) {
  const force = options.force === true;
  const key = `${String(credentials?.href || '')}|${String(credentials?.basePath || '')}`;
  if (!force && cache.value && cache.key === key && Date.now() - cache.at < CACHE_TTL_MS) {
    return cache.value;
  }

  const diag = {
    at: new Date().toISOString(),
    href: String(credentials?.href || ''),
    basePath: String(credentials?.basePath || ''),
    attempts: [],
    files: [],
    rawCount: 0,
    cached: false,
    error: null,
  };
  lastDiagnostic = diag;
  if (!credentials?.href || !credentials?.token) {
    diag.error = '缺少 RemoteStorage 凭据';
    throw new Error('未找到 RemoteStorage 凭据：请先在同步面板连接一个含 RemoteStorage 后端的同步组');
  }
  await ensureClient();
  const Ctor = globalThis.ZenRSClient.RemoteStorageFileSystem;
  const fs = getRsFs(Ctor, credentials);
  // 目录列表在客户端里有 5 分钟 TTL（getCachedDirListing/ensureDirListing），
  // 只有强制刷新时才清掉它；清的是 Field，不是已废弃的 invalidateDirListing。
  if (force) {
    for (const field of ['dirListingCache', 'existenceCache']) {
      try { fs[field]?.clear?.(); } catch { /* ignore */ }
    }
  }

  let names = [];
  for (const dir of [UFS_DIR, `${UFS_DIR}/`]) {
    try {
      const list = await fs.readdir(dir);
      diag.attempts.push({ dir, count: Array.isArray(list) ? list.length : null,
        sample: (Array.isArray(list) ? list : []).slice(0, 10).map(String) });
      if (Array.isArray(list) && list.length) { names = list; break; }
    } catch (e) {
      diag.attempts.push({ dir, error: String(e?.message || e), status: e?.status ?? null });
      if (e?.status === 401 || e?.status === 403) {
        diag.error = 'RS 鉴权失败 401/403';
        throw new Error('RemoteStorage 鉴权失败（401/403）：当前令牌可能缺少 ufs-nodes 读权限，请重新连接同步组');
      }
      // 其它错误尝试带斜杠的路径
    }
  }
  const jsonNames = names.map((n) => String(n).replace(/^\.\//, '')).filter((n) => /\.json$/i.test(n));
  // 按索引分配，保证诊断顺序与目录顺序一致，同时拿到并发收益。
  const raws = new Array(jsonNames.length).fill(null);
  const recs = jsonNames.map((name) => ({ name }));
  diag.files.push(...recs);
  let fatal = null;
  let next = 0;
  const worker = async () => {
    for (;;) {
      if (fatal) return;
      const i = next++;
      if (i >= jsonNames.length) return;
      const name = jsonNames[i];
      const rec = recs[i];
      try {
        const text = await decodeFileText(await fs.readFile(`${UFS_DIR}/${name}`));
        rec.bytes = text.length;
        rec.head = text.slice(0, 80);
        try {
          const obj = JSON.parse(text);
          raws[i] = obj;
          const kind = classifyUfsNodes([obj])[0]?.kind;
          rec.kind = kind;
          rec.identity = obj.host_info?.device_uuid || obj.uuid || obj.serial || obj.host_uuid || null;
          rec.hostname = obj.host_info?.hostname || obj.host_info?.device_name || obj.name || null;
        } catch (e) { rec.parseError = `JSON 解析失败：${String(e?.message || e)}`; }
      } catch (e) {
        rec.readError = String(e?.message || e);
        rec.status = e?.status ?? null;
        if (e?.status === 401 || e?.status === 403) {
          diag.error = '读文件鉴权失败 401/403';
          fatal = new Error('RemoteStorage 鉴权失败（401/403）：当前令牌缺少 ufs-nodes 读权限，请重新连接同步组');
        }
        // 其它单文件错误跳过
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, jsonNames.length || 1) }, worker));
  if (fatal) throw fatal;
  const out = raws.filter(Boolean);
  diag.rawCount = out.length;
  cache = { key, at: Date.now(), value: out };
  return out;
}

/**
 * 把一份遥测文档写进 RS 账户根的 `ufs-nodes/`（整份写入，与 cpp-daemon reporter 同语义）。
 *
 * 注意「整份写入」不等于「只看这一次采集」：调用方要先跟上一份合并（web/telemetry-offline.js），
 * 把这次没采到的盘/卷标成 Online:false 留住，否则盘一拔历史就没了。
 *
 * 只由用户点「上报遥测」触发，不做定时、不做归并后自动写：
 * 这个目录不属于同步组数据组（`ufs-nodes/` 在账户根、与 basePath 同级），
 * 写它不会产生任何数据组同步 diff，但也没必要自己反复刷。
 *
 * 写完清掉读缓存并立即读回，避免「写成功但页面还是旧的」被当成失败。
 */
export async function putUfsNodeFile(credentials, fileName, payload) {
  if (!credentials?.href || !credentials?.token) {
    throw new Error('未找到 RemoteStorage 凭据：请先在同步面板连接一个含 RemoteStorage 后端的同步组');
  }
  const name = String(fileName || '').replace(/^\/+/, '');
  if (!name || name.includes('/')) throw new Error(`遥测文件名非法：${fileName}`);
  await ensureClient();
  const Ctor = globalThis.ZenRSClient.RemoteStorageFileSystem;
  const fs = getRsFs(Ctor, credentials);
  const path = `${UFS_DIR}/${name}`;
  const text = JSON.stringify(payload, null, 2);
  await fs.writeFile(path, text);
  cache = { key: '', at: 0, value: null };
  const back = await decodeFileText(await fs.readFile(path));
  return { path, bytes: text.length, text: back };
}

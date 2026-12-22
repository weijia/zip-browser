// 只读探测本机主机名与各盘的「稳定卷身份」。
//
// 目录结构清单 v2 用 volumeId（盘根 .dir-struct-id 的内容）作为卷分片文件名、
// file-tags 文件名与跨主机去重依据。dir-struct-gen 在  /api/drives 里用同样的
// readVolumeId() 逻辑（标记文件优先，回退卷序列号），这里保持一致，否则本工具
// 导出的 file-tags 会挂到另一把 key 上、读取侧命中不到。
//
// 与 dir-struct-gen 的差别：本程序的读接口（GET /api/hostinfo、/api/drives）绝不写标记，
// 写入只发生在显式动作 POST /api/volume-marker 里（见 volume-marker.js）。
// 标记位置为三级：盘根 → codes → archive，都没有才回退卷序列号；
// 两者都取不到时返回 null，由前端回退 <host>::<盘符>。

import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { listDrives } from './fs-service.js';
import { IS_POSIX, VOLUME_MARKER } from './platform.js';
import { readMarker, readMarkerAsync } from './volume-marker.js';
import { PS_UTF8_PREFIX, decodeConsole } from './win-text.js';

export { VOLUME_MARKER };

const execFileAsync = promisify(execFile);

/** Windows 卷序列号（vol / fsutil），与 dir-struct-gen getVolumeSerial 同口径。 */
function volumeSerial(root) {
  if (process.platform !== 'win32') return null;
  const match = /^([A-Za-z]):/.exec(root || '');
  if (!match) return null;
  const letter = match[1];
  const parse = (out) => {
    let hit = /([0-9A-F]{4}-[0-9A-F]{4})/i.exec(String(out));
    if (hit) return hit[1].toUpperCase();
    hit = /0x([0-9A-F]{8})/i.exec(String(out));
    if (hit) {
      const hex = hit[1].toUpperCase();
      return `${hex.slice(0, 4)}-${hex.slice(4)}`;
    }
    return null;
  };
  try {
    // cmd 的输出是 OEM 码页（中文机器 cp936），不能直接 toString() 当 UTF-8 读。
    const out = decodeConsole(execFileSync('cmd', ['/c', 'vol', `${letter}:`], {
      windowsHide: true, timeout: 3000,
    }));
    const serial = parse(out);
    if (serial) return serial;
  } catch { /* 尝试 fsutil */ }
  try {
    const out = decodeConsole(execFileSync('cmd', ['/c', 'fsutil', 'fsinfo', 'volumeinfo', `${letter}:\\`], {
      windowsHide: true, timeout: 3000,
    }));
    return parse(out);
  } catch { return null; }
}

/**
 * 只读：优先标记文件（盘根 → codes → archive），其次卷序列号。
 * 返回 { id, via, error }，让上层能区分「这个盘没有身份」和「这次没读出来」——
 * 后者要沿用上次成功值，不能当成空。
 * via = `marker:root|marker:codes|marker:archive|serial`，页面据此显示身份来源。
 */
export function readVolumeIdDetailed(root) {
  if (!root) return { id: null, via: null, error: '没有盘符' };
  const marker = readMarker(root);
  if (marker.id) return { id: marker.id, via: marker.via, error: '', path: marker.path };
  const serial = volumeSerial(root);
  if (serial) return { id: serial, via: 'serial', error: '' };
  return { id: null, via: null, error: '卷序列号读不出（vol / fsutil 均失败或超时）' };
}

/** 只读：优先标记文件，其次卷序列号，都没有返回 null。 */
export function readVolumeId(root) {
  return readVolumeIdDetailed(root).id;
}

const ZERO_SERIAL_RE = /^0+$/;

/**
 * 物理磁盘 SN：盘符 → 所在磁盘的 SerialNumber。
 * 走三条 CIM 关联（DiskDrive → DiskDriveToDiskPartition → LogicalDiskToPartition）在本地拼链；
 * 不用 Get-Disk——这台机器上 Get-Disk 单次约 6 秒，会把这个接口拖到十几秒。
 * 全零 SN（老盘常见 00000000000000000000）视为读不到，但仍保留盘条目：
 * 盘本身有 PNPDeviceID 等标识，SN 只是其中一条 alias，不能因为 SN 读不到就整盘丢掉。
 */
const DISK_QUERY = [
  // 重定向的 stdout 默认走 OEM 代码页，中文卷标（如「资料」）到这边会变成乱码；
  // 先把输出编码钉成 UTF-8（见 win-text.js），Node 侧按 utf8 解码才对得上。
  PS_UTF8_PREFIX,
  '$ErrorActionPreference="SilentlyContinue";',
  '$d = Get-CimInstance Win32_DiskDrive | ForEach-Object { [pscustomobject]@{ deviceId = $_.DeviceID; index = $_.Index; model = $_.Model; serial = $_.SerialNumber; pnp = $_.PNPDeviceID; bus = $_.InterfaceType; media = $_.MediaType; size = $_.Size; caption = $_.Caption; status = $_.Status; firmware = $_.FirmwareRevision; parts = $_.Partitions } };',
  '$dp = Get-CimInstance Win32_DiskDriveToDiskPartition | ForEach-Object { [pscustomobject]@{ disk = $_.Antecedent.DeviceID; partition = $_.Dependent.DeviceID } };',
  '$pl = Get-CimInstance Win32_LogicalDiskToPartition | ForEach-Object { [pscustomobject]@{ partition = $_.Antecedent.DeviceID; logical = $_.Dependent.DeviceID } };',
  // 卷容量与剩余空间：取本地固定盘（3）和可移动盘（2）。网络盘/光驱（4/5）的体积与占用没有意义，仍然排除。
  // 为什么必须带 2：分层归档盘常常是 USB 盒里的 2.5/3.5 吋盘，Windows 把整块 USB 盘的卷报成 DriveType=2。
  // 只认 3 的做法会让这些盘的每一条卷都「容量未知」，而它们恰恰是要被算进 Archive 的那些盘。
  '$ld = Get-CimInstance Win32_LogicalDisk | Where-Object { $_.DriveType -eq 2 -or $_.DriveType -eq 3 } | ForEach-Object { [pscustomobject]@{ id = $_.DeviceID; size = $_.Size; free = $_.FreeSpace; label = $_.VolumeName; fs = $_.FileSystem; driveType = $_.DriveType } };',
  // MachineGuid 顺手一起取：单独起 reg.exe 在本机首次会卡住事件循环约 1.6 秒（AV 扫可执行文件），
  // 反正这条 PowerShell 已经在跑了，多读一个注册表值几乎不花钱。
  '$mg = (Get-ItemProperty -Path "HKLM:\\SOFTWARE\\Microsoft\\Cryptography" -Name MachineGuid).MachineGuid;',
  '[pscustomobject]@{ disks = @($d); diskPart = @($dp); partLogical = @($pl); logicals = @($ld); machineGuid = $mg } | ConvertTo-Json -Compress -Depth 5',
].join(' ');

/** 测试钩子：断言编码前缀没被后来的改动吃掉。 */
export const __hostInfoInternals = { DISK_QUERY, volumeSerial };

/**
 * 管理员用 smartctl 采集到的真 SN，按物理盘号覆盖 WMI 的全零值。
 * 文件不入同步组：只属于这台机器，换了机器就是无效数据。
 * 格式：{ "1": "WD-WCAZAK926835", "2": "080305BB2200WBCVZR5C" }
 */
const SERIAL_OVERRIDE_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'data',
  'disk-serial-override.json',
);

function readSerialOverride() {
  try {
    const raw = JSON.parse(fs.readFileSync(SERIAL_OVERRIDE_PATH, 'utf8'));
    const out = {};
    for (const [k, v] of Object.entries(raw || {})) {
      const s = String(v ?? '').trim();
      if (/^\d+$/.test(k) && s) out[k] = s;
    }
    return out;
  } catch { return {}; }
}

/** SN 是否可作为身份：非全零、非空、不是重复填充。 */
function trustedSerial(value) {
  const s = String(value || '').trim();
  if (!s || ZERO_SERIAL_RE.test(s)) return false;
  // 老盘桥有时吐出 "        " 或 "000000000000" 加尾随空格
  if (/^[0\s]+$/.test(s)) return false;
  return s.length >= 6;
}

/**
 * 一次 PowerShell 查询，缓存 30 秒：disks / physicalDisks / volumeUsage 三个视图都从它派生，避免重复起进程。
 *
 * 2026-12-15 改异步：以前用 execFileSync 起 powershell，单次冷查询 2.6 秒，
 * 这 2.6 秒里整个 Node 事件循环被卡住，连 /api/drives、version.json 这种无关静态请求都要排队等 3 秒多。
 * 现在：① 用 execFile（异步）；② 同一次刷新并发去重，N 个请求只起一个进程；
 * ③ 有旧值时立刻返回旧值、后台刷新（stale-while-revalidate），请求路径上不再等 PowerShell。
 */
const DISK_TTL_MS = 30000;

let diskCache = { at: 0, value: null };
let diskPending = null;

/**
 * 纯函数：给定缓存状态，决定「这次返回什么值」「要不要发起后台刷新」。
 * 抽出来是为了能直接测过期/并发语义，不用真的起 PowerShell（测试机上也不该起）。
 */
export function planDiskRead({ cache, now, ttlMs = DISK_TTL_MS, hasPending = false }) {
  const value = cache?.value || null;
  if (!value) return { value: null, refresh: !hasPending };
  const fresh = now - Number(cache.at || 0) < ttlMs;
  return { value, refresh: !fresh && !hasPending };
}

async function loadDiskTable() {
  if (process.platform !== 'win32') return null;
  let raw;
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', DISK_QUERY], {
      windowsHide: true, timeout: 20000, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024,
    });
    raw = decodeConsole(stdout).trim();
  } catch { return null; }
  if (!raw) return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  const table = {
    disks: Array.isArray(parsed?.disks) ? parsed.disks : [],
    diskParts: Array.isArray(parsed?.diskPart) ? parsed.diskPart : [],
    partLogicals: Array.isArray(parsed?.partLogical) ? parsed.partLogical : [],
    logicals: Array.isArray(parsed?.logicals) ? parsed.logicals : [],
    override: readSerialOverride(),
  };
  // 同一条 PowerShell 已顺带取到 MachineGuid：填进缓存后，/api/local-identity 的同步取用
  // 也不必再去起 reg.exe（首次起 reg 会卡事件循环 1.6 秒）。
  const guid = String(parsed?.machineGuid || '').trim();
  if (guid && machineIdCache === null) machineIdCache = guid;
  diskCache = { at: Date.now(), value: table };
  return table;
}

/** 起一次刷新（并发去重），返回同一个 in-flight promise。 */
function refreshDiskTable() {
  if (diskPending) return diskPending;
  diskPending = loadDiskTable().finally(() => { diskPending = null; });
  return diskPending;
}

/** 同步取缓存值：只读内存，永远不阻塞。列表类函数都从这里拿表。 */
function readDiskTableCache() {
  return diskCache.value;
}

/**
 * 需要盘表的地方（/api/hostinfo、遥测）先 await 这个：
 * 有值立刻返回（过期也先给旧值 + 后台刷新），没值才真等一次查询。
 */
export async function ensureDiskTable() {
  const plan = planDiskRead({ cache: diskCache, now: Date.now(), hasPending: Boolean(diskPending) });
  if (plan.refresh) {
    const pending = refreshDiskTable();
    if (!plan.value) return pending;
    void pending.catch(() => {});   // 后台刷新失败就继续用旧值，不抛给请求
  }
  return plan.value;
}

/** 启动预热：服务器一起来就把盘表查好，首个页面请求直接命中缓存。 */
export function warmDiskTable() {
  void ensureDiskTable().catch(() => {});
}

/** 盘符 → 所在磁盘的可信 SN（供 /api/hostinfo 的 disks 字段与卡片悬浮提示用）。 */
export function listDiskSerials() {
  const table = readDiskTableCache();
  if (!table) return {};
  const { disks, diskParts, partLogicals } = table;

  const letterByPartition = new Map();
  for (const link of partLogicals) {
    const partition = String(link?.partition || '').toLowerCase();
    const letter = String(link?.logical || '').toUpperCase().replace(/:$/, '').slice(0, 1);
    if (partition && /^[A-Z]$/.test(letter)) letterByPartition.set(partition, letter);
  }

  const out = {};
  for (const link of diskParts) {
    const diskKey = String(link?.disk || '').toLowerCase();
    const letter = letterByPartition.get(String(link?.partition || '').toLowerCase());
    if (!diskKey || !letter) continue;
    const disk = disks.find((d) => String(d?.deviceId || '').toLowerCase() === diskKey);
    if (!disk) continue;
    const overrideSerial = table.override[String(disk.index ?? '')] || '';
    const serial = overrideSerial || String(disk.serial || '').trim();
    if (!trustedSerial(serial)) continue;
    out[letter] = {
      serial,
      model: String(disk.model || '').trim() || null,
      diskNumber: Number.isFinite(disk.index) ? disk.index : null,
      serialSource: overrideSerial ? 'smartctl' : 'wmi',
    };
  }
  return out;
}

/**
 * 按物理盘归并：盘号 → { 型号、各标识、所属盘符与卷 }。
 * 一块盘会被多个盘符共用（D/E/I 都在同一块 WD20EARX 上），所以身份必须落在盘上，
 * 不能像串行映射那样一个 SN 只认一个卷。
 */
export function listPhysicalDisks(volumeIdByLetter = {}) {
  const table = readDiskTableCache();
  if (!table) return {};

  const { disks, diskParts, partLogicals, override } = table;
  const logicalByLetter = new Map();
  for (const item of table.logicals || []) {
    const id = String(item?.id || '').toUpperCase().replace(/:$/, '').slice(0, 1);
    const size = Number(item?.size);
    const free = Number(item?.free);
    if (!/^[A-Z]$/.test(id) || !Number.isFinite(size) || size <= 0) continue;
    logicalByLetter.set(id, { size, free: Number.isFinite(free) ? Math.min(Math.max(free, 0), size) : null });
  }

  const lettersByPartition = new Map();
  for (const link of partLogicals) {
    const partition = String(link?.partition || '').toLowerCase();
    const letter = String(link?.logical || '').toUpperCase().replace(/:$/, '').slice(0, 1);
    if (!partition || !/^[A-Z]$/.test(letter)) continue;
    if (!lettersByPartition.has(partition)) lettersByPartition.set(partition, []);
    lettersByPartition.get(partition).push(letter);
  }

  const out = {};
  for (const disk of disks) {
    const key = String(disk?.index ?? '');
    if (!/^\d+$/.test(key)) continue;
    const deviceId = String(disk?.deviceId || '').toLowerCase();
    const letters = [];
    for (const link of diskParts) {
      if (String(link?.disk || '').toLowerCase() !== deviceId) continue;
      for (const letter of lettersByPartition.get(String(link?.partition || '').toLowerCase()) || []) {
        if (!letters.includes(letter)) letters.push(letter);
      }
    }
    const wmiSerial = String(disk?.serial || '').trim();
    const overrideSerial = override[key] || '';
    const serial = overrideSerial || wmiSerial;
    // 占用率按「该盘下各卷容量之和」算，未分配空间不算已用；整块盘都没卷时回退盘容量。
    let volumeSizeBytes = 0;
    let freeBytes = 0;
    let seenFree = false;
    for (const letter of letters) {
      const logical = logicalByLetter.get(letter);
      if (!logical) continue;
      volumeSizeBytes += logical.size;
      if (logical.free != null) { freeBytes += logical.free; seenFree = true; }
    }
    const usableBytes = volumeSizeBytes > 0 ? volumeSizeBytes : (Number.isFinite(Number(disk?.size)) ? Number(disk.size) : null);
    const usedBytes = usableBytes != null && seenFree ? Math.max(0, usableBytes - freeBytes) : null;
    out[key] = {
      diskNumber: Number(key),
      model: String(disk?.model || '').trim() || null,
      serial: trustedSerial(serial) ? serial : null,
      wmiSerial: wmiSerial || null,
      serialSource: overrideSerial ? 'smartctl' : (trustedSerial(wmiSerial) ? 'wmi' : null),
      pnpDeviceId: String(disk?.pnp || '').trim() || null,
      busType: String(disk?.bus || '').trim() || null,
      mediaType: String(disk?.media || '').trim() || null,
      sizeBytes: Number.isFinite(Number(disk?.size)) ? Number(disk.size) : null,
      letters: letters.sort(),
      volumeIds: letters.map((l) => volumeIdByLetter[l]).filter(Boolean),
      // 占用：容量取已格式化卷之和，used/free 为各卷累加；usedPercent 由前端直接展示。
      volumeSizeBytes: volumeSizeBytes > 0 ? volumeSizeBytes : null,
      usedBytes,
      freeBytes: usedBytes != null ? freeBytes : null,
      usedPercent: usedBytes != null && usableBytes ? usedBytes / usableBytes : null,
    };
  }
  return out;
}

/**
 * 盘符 → 容量 / 剩余 / 占用。取本地固定盘与可移动盘（DriveType 2/3）：
 * USB 盒里的归档盘在 Windows 眼里就是可移动盘，把它们排除掉会让这些盘的水位永远是「未知」。
 * 网络盘和光驱（4/5）的体积对「占用百分比」没有意义，仍然不取。
 */
export function listVolumeUsage() {
  const table = readDiskTableCache();
  if (!table) return {};
  const out = {};
  for (const item of table.logicals || []) {
    const letter = String(item?.id || '').toUpperCase().replace(/:$/, '').slice(0, 1);
    const size = Number(item?.size);
    const free = Number(item?.free);
    if (!/^[A-Z]$/.test(letter) || !Number.isFinite(size) || size <= 0) continue;
    const freeBytes = Number.isFinite(free) ? Math.min(Math.max(free, 0), size) : null;
    out[letter] = {
      sizeBytes: size,
      freeBytes,
      usedBytes: freeBytes == null ? null : size - freeBytes,
      usedPercent: freeBytes == null ? null : (size - freeBytes) / size,
    };
  }
  return out;
}

/**
 * 本机上报遥测时用的身份（uuid + device_name）。
 *
 * 存在 server/data/local-identity.json —— 和 disk-serial-override.json 同一个约定：
 * **本机专属文件，不进同步组**。uuid 必须和已有遥测里这条主机的 device_uuid 一致，
 * 否则 ufs-nodes/ 下会多出一台同名主机，卷被拆到两条下面。
 *
 * 读不到就返回空，由调用方（面板）先按主机名去遥测里对齐，再调 writeLocalIdentity 落盘。
 */
function localIdentityPath() {
  // 测试用：ZB_LOCAL_IDENTITY 指到临时文件，避免动到真实的本机身份。
  const override = String(process.env.ZB_LOCAL_IDENTITY || '').trim();
  if (override) return override;
  return path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'local-identity.json');
}

function cleanIdentity(raw) {
  const uuid = String(raw?.uuid ?? '').trim();
  const name = String(raw?.name ?? '').trim();
  return {
    uuid: /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/.test(uuid) ? uuid : '',
    name: name.slice(0, 80),
    at: String(raw?.at ?? ''),
  };
}

export function readLocalIdentity() {
  try {
    return cleanIdentity(JSON.parse(fs.readFileSync(localIdentityPath(), 'utf8')));
  } catch {
    return { uuid: '', name: '', at: '' };
  }
}

export function writeLocalIdentity({ uuid, name } = {}) {
  const clean = cleanIdentity({ uuid, name, at: new Date().toISOString() });
  if (!clean.uuid) throw new Error('uuid 必须是标准 36 位 UUID');
  const target = localIdentityPath();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify({ uuid: clean.uuid, name: clean.name, at: clean.at }, null, 2)}\n`, 'utf8');
  return clean;
}

const round2 = (n) => (Number.isFinite(n) ? Math.round(n * 100) / 100 : null);
const gbOf = (bytes) => {
  const n = Number(bytes);
  return Number.isFinite(n) && n > 0 ? round2(n / 1024 ** 3) : null;
};
/** 单卷报出 ≥1 PiB 视为虚拟盘占位值（FUSE 挂载常见），不计入容量、也不往遥测里写。 */
const VIRTUAL_VOLUME_GB = 1024 * 1024;

/**
 * 纯函数：把 WMI 表拼成 cpp-daemon reporter 同款遥测文档。
 *
 * 字段名必须与 `tray-app/cpp-daemon/src/plugins/reporter/reporter.cpp:1158-1216`
 * 逐字一致（host_info / physical_disks / logical_disks / disk_partition_mappings），
 * 否则读取侧（web/ufs-nodes-reader.js）拼不出主机→盘→卷，页面会多出一台主机。
 */
export function buildTelemetryPayload(table, { uuid, name, hostname, platformVersion = '', machine = '', serialNumber = '' } = {}) {
  const now = new Date().toISOString();
  const disks = Array.isArray(table?.disks) ? table.disks : [];
  const diskParts = Array.isArray(table?.diskParts) ? table.diskParts : [];
  const partLogicals = Array.isArray(table?.partLogicals) ? table.partLogicals : [];
  const logicals = Array.isArray(table?.logicals) ? table.logicals : [];
  const override = table?.override || {};

  const serialOf = (disk) => {
    const key = String(disk?.index ?? '');
    const overrideSerial = String(override[key] ?? '').trim();
    if (overrideSerial) return overrideSerial;
    const wmiSerial = String(disk?.serial ?? '').trim();
    return wmiSerial || null;
  };

  const physicalDisks = disks.map((disk) => ({
    DeviceID: String(disk?.deviceId ?? ''),
    Caption: String(disk?.caption ?? '').trim() || null,
    Model: String(disk?.model ?? '').trim() || null,
    SerialNumber: serialOf(disk),
    SizeGB: gbOf(disk?.size),
    InterfaceType: String(disk?.bus ?? '').trim() || null,
    MediaType: String(disk?.media ?? '').trim() || null,
    Partitions: Number.isFinite(Number(disk?.parts)) ? Number(disk.parts) : null,
    Status: String(disk?.status ?? '').trim() || null,
    FirmwareRevision: String(disk?.firmware ?? '').trim() || null,
  }));

  const logicalDisks = [];
  for (const item of logicals) {
    const size = Number(item?.size);
    // Number(null) 是 0：剩余读不到时必须显式判空，否则会被当成「剩下 0 字节」，
    // 页面上就成了「满了」，比显示未知更糟。
    const freeRaw = item?.free;
    const freeNum = (freeRaw == null || freeRaw === '') ? null : Number(freeRaw);
    const hasSize = Number.isFinite(size) && size > 0;
    if (hasSize && size / 1024 ** 3 >= VIRTUAL_VOLUME_GB) continue; // 1 PiB 占位值：不写
    const hasFree = freeNum != null && Number.isFinite(freeNum) && hasSize;
    const free = hasFree ? Math.min(Math.max(freeNum, 0), size) : null;
    const used = hasFree ? Math.max(0, size - free) : null;
    logicalDisks.push({
      DeviceID: String(item?.id ?? ''),
      VolumeName: String(item?.label ?? '').trim(),
      FileSystem: String(item?.fs ?? '').trim(),
      SizeGB: gbOf(size),
      FreeSpaceGB: free == null ? null : gbOf(free),
      UsedSpaceGB: used == null ? null : gbOf(used),
      UsagePercent: used == null ? null : round2((used / size) * 100),
      // 采到的盘类型照实写：USB 盒里的归档盘是 2（可移动），写成 3 会让读端以为它是内置盘。
      DriveType: Number.isFinite(Number(item?.driveType)) ? Number(item.driveType) : 3,
    });
  }
  const reportedLetters = new Set(logicalDisks.map((d) => d.DeviceID.toUpperCase()));

  const partitionToDisk = new Map();
  for (const link of diskParts) {
    const partition = String(link?.partition ?? '').toLowerCase();
    if (partition) partitionToDisk.set(partition, String(link?.disk ?? ''));
  }
  const diskByDevice = new Map(disks.map((disk) => [String(disk?.deviceId ?? '').toLowerCase(), disk]));
  const logByLetter = new Map(logicals.map((item) => [String(item?.id ?? '').toUpperCase(), item]));

  const mappings = [];
  for (const link of partLogicals) {
    const partition = String(link?.partition ?? '');
    const physicalDisk = partitionToDisk.get(partition.toLowerCase());
    if (!physicalDisk) continue;
    const disk = diskByDevice.get(physicalDisk.toLowerCase());
    const logicalDisk = String(link?.logical ?? '').toUpperCase();
    if (!disk || !logicalDisk) continue;
    if (!reportedLetters.has(logicalDisk)) continue; // 虚拟盘占位卷没上报，映射也不留孤儿
    mappings.push({
      PhysicalDisk: String(disk.deviceId ?? ''),
      PhysicalDiskModel: String(disk.model ?? '').trim() || null,
      PhysicalDiskSerial: serialOf(disk),
      Partition: partition,
      LogicalDisk: logicalDisk,
      VolumeName: String(logByLetter.get(logicalDisk)?.label ?? '').trim(),
    });
  }

  return {
    host_info: {
      device_uuid: String(uuid || ''),
      device_name: String(name || ''),
      hostname: String(hostname || ''),
      platform: IS_POSIX ? 'Linux' : 'Windows',
      platform_version: platformVersion,
      machine,
      serial_number: serialNumber,
    },
    collection_time: now,
    last_updated: now,
    physical_disks: physicalDisks,
    logical_disks: logicalDisks,
    disk_partition_mappings: mappings,
  };
}

/**
 * 本机稳定标识（Windows 注册表 MachineGuid / Linux machine-id）。
 *
 * 身份注册表按主机分片，分片键 = 主机名 + 这个标识的短前缀。只用主机名不够：
 * 镜像装出来的两台机同名，会写到同一片里互相覆盖。读不到就返回空串，
 * 分片键退化成纯主机名——不猜、也不编一个假的。
 */
let machineIdCache = null;
let machineIdPending = null;

export function getMachineId() {
  if (machineIdCache !== null) return machineIdCache;
  machineIdCache = '';
  try {
    if (IS_POSIX) {
      for (const candidate of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        try {
          const value = String(fs.readFileSync(candidate, 'utf8')).trim();
          if (value) { machineIdCache = value; break; }
        } catch { /* 换下一个候选路径 */ }
      }
    } else {
      const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], {
        windowsHide: true, timeout: 3000, encoding: 'utf8',
      });
      const hit = /MachineGuid\s+REG_SZ\s+([0-9A-Fa-f-]{8,})/.exec(String(out));
      if (hit) machineIdCache = hit[1];
    }
  } catch { /* 读不到就退化为纯主机名 */ }
  return machineIdCache;
}

/**
 * 异步版：`reg query` 在这台机上要 0.7–1.5 秒（execFileSync 那版会卡住事件循环）。
 * /api/hostinfo 走这条，启动预热也会先把它煨热，`/api/local-identity` 的同步取用随后都是内存读。
 */
async function loadMachineIdAsync() {
  let value = null;
  try {
    if (IS_POSIX) {
      for (const candidate of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        try {
          const read = String(fs.readFileSync(candidate, 'utf8')).trim();
          if (read) { value = read; break; }
        } catch { /* 换下一个候选路径 */ }
      }
    } else {
      const { stdout } = await execFileAsync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], {
        windowsHide: true, timeout: 3000, encoding: 'utf8',
      });
      const hit = /MachineGuid\s+REG_SZ\s+([0-9A-Fa-f-]{8,})/.exec(String(stdout));
      if (hit) value = hit[1];
    }
  } catch { /* 读不到就退化为纯主机名 */ }
  if (machineIdCache === null) machineIdCache = value || '';
  return machineIdCache;
}

export async function ensureMachineId() {
  if (machineIdCache !== null) return machineIdCache;
  // 优先蹭盘表那条 PowerShell（DISK_QUERY 顺带取 MachineGuid）：
  // reg.exe 在本机首次启动会阻塞事件循环约 1.6 秒，能不起就不起。
  await ensureDiskTable().catch(() => null);
  if (machineIdCache !== null) return machineIdCache;
  if (!machineIdPending) {
    machineIdPending = loadMachineIdAsync().finally(() => { machineIdPending = null; });
  }
  return machineIdPending;
}

/**
 * 生成一份可直接 PUT 到 `ufs-nodes/{uuid}_disks.json` 的遥测文档。
 * 表读不到（WMI 失败）时抛错——空数组上报出去等于把主机清空，比不报更糟。
 */
export async function getTelemetryPayload({ uuid, name } = {}) {
  const table = await ensureDiskTable();
  if (!table) throw new Error('读不到本机磁盘表（WMI 查询失败），不生成空遥测');
  let hostname = '';
  try { hostname = os.hostname() || ''; } catch { /* 保持空 */ }
  return buildTelemetryPayload(table, {
    uuid,
    name,
    hostname,
    platformVersion: String(os.release() || ''),
    machine: String(os.arch() || ''),
  });
}

/**
 * 卷身份缓存：每盘一次 vol 调用，11 个盘串行要 10 秒上下，60 秒内复用。
 *
 * 失败不覆盖上次成功值：某个盘这次没读出来时沿用它的旧 ID 并在响应里标 stale。
 * 否则一次抖动就会让「所有卷源文件都解析不出」——2026-12-06 那次 noSource 303 就是这个形状：
 * 紧挨着的两次发布一次成功、一次全灭，说明不是配置错，而是单次读取失败被当成了「没有卷」。
 */
let volumesCache = { at: 0, value: null, errors: [], stale: false };
const VOLUMES_TTL_MS = 60000;
/** 卷身份并发度：vol/fsutil 是外部进程，开太多会互相抢 IO；4 路在这台机上够用。 */
const VOLUME_PROBE_LIMIT = 4;

/** 异步版卷序列号：逻辑同 volumeSerial，只是不再卡事件循环。 */
async function volumeSerialAsync(root) {
  if (process.platform !== 'win32') return null;
  const match = /^([A-Za-z]):/.exec(root || '');
  if (!match) return null;
  const letter = match[1];
  const parse = (out) => {
    let hit = /([0-9A-F]{4}-[0-9A-F]{4})/i.exec(String(out));
    if (hit) return hit[1].toUpperCase();
    hit = /0x([0-9A-F]{8})/i.exec(String(out));
    if (hit) {
      const hex = hit[1].toUpperCase();
      return `${hex.slice(0, 4)}-${hex.slice(4)}`;
    }
    return null;
  };
  const run = async (cmd, args) => {
    const { stdout } = await execFileAsync('cmd', ['/c', cmd, ...args], {
      windowsHide: true, timeout: 3000, encoding: 'buffer', maxBuffer: 1024 * 1024,
    });
    return parse(decodeConsole(stdout));
  };
  try {
    const serial = await run('vol', [`${letter}:`]);
    if (serial) return serial;
  } catch { /* 尝试 fsutil */ }
  try { return await run('fsutil', ['fsinfo', 'volumeinfo', `${letter}:\\`]); } catch { return null; }
}

/** 异步版 readVolumeIdDetailed：标记文件与序列号都走异步 IO（网络盘上同步读会卡事件循环）。 */
async function readVolumeIdDetailedAsync(root) {
  if (!root) return { id: null, via: null, error: '没有盘符' };
  const marker = await readMarkerAsync(root);
  if (marker.id) return { id: marker.id, via: marker.via, error: '', path: marker.path };
  const serial = await volumeSerialAsync(root);
  if (serial) return { id: serial, via: 'serial', error: '' };
  return { id: null, via: null, error: '卷序列号读不出（vol / fsutil 均失败或超时）' };
}

/** 小并发池：保持结果顺序，按 index 写回。 */
async function mapWithLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function readVolumes() {
  const at = Date.now();
  const drives = await listDrives().catch(() => []);
  const previous = volumesCache.value || {};
  const previousSources = volumesCache.sources || {};
  const volumes = {};
  const sources = {};
  const errors = [];
  let stale = false;
  const letters = [];
  for (const drive of drives) {
    const letter = String(drive?.letter || '').toUpperCase();
    if (/^[A-Z]$/.test(letter)) letters.push(letter);
  }
  // 11 个盘逐盘 execFileSync 要 6 秒上下，且全程卡事件循环；这里 4 路并发 + 异步。
  const details = await mapWithLimit(letters, VOLUME_PROBE_LIMIT, (letter) => readVolumeIdDetailedAsync(`${letter}:\\`).catch(() => ({ id: null, error: '读卷身份异常' })));
  letters.forEach((letter, i) => {
    const detail = details[i] || {};
    if (detail.id) {
      volumes[letter] = detail.id;
      // 身份从哪来：marker:root / marker:codes / marker:archive / serial。
      // 页面上要能让用户看到「这块盘的 ID 是从子目录标记读到的」，所以单独带一份。
      sources[letter] = detail.via || '';
      return;
    }
    errors.push({ letter, reason: detail.error || '读不到卷身份' });
    // 盘还枚举得到、只是这次读不出身份：保留上次成功值，别把「不知道」当成「没有」。
    if (previous[letter]) {
      volumes[letter] = previous[letter];
      sources[letter] = previousSources[letter] || '';
      stale = true;
    }
  });
  return { at, value: volumes, sources, errors, stale };
}

let volumesPending = null;

/** 卷身份也走 stale-while-revalidate：有旧值先给旧值，后台再刷新。 */
async function ensureVolumes() {
  const now = Date.now();
  const fresh = volumesCache.value && now - volumesCache.at < VOLUMES_TTL_MS;
  if (fresh) return volumesCache;
  if (!volumesPending) {
    volumesPending = readVolumes()
      .then((snapshot) => { volumesCache = snapshot; return snapshot; })
      .finally(() => { volumesPending = null; });
  }
  if (volumesCache.value) {
    void volumesPending.catch(() => {});
    return volumesCache;
  }
  return volumesPending;
}

export async function getHostInfo() {
  let host = 'pc';
  try { host = os.hostname() || 'pc'; } catch { /* 保持兜底 */ }
// POSIX（Android/Termux、Linux、macOS）没有盘符：卷身份只取存储根的 .dir-struct-id，
  // 由 listDrives() 直接挂在每个挂载项上，这里不再按字母索引。
  if (IS_POSIX) return { host, machineId: getMachineId(), pathStyle: 'posix', volumes: {} };
  // 盘表、卷身份、MachineGuid 三路并行；全部异步，冷启动时其他请求不用排队。
  const [snapshot, machineId] = await Promise.all([
    ensureVolumes(),
    ensureMachineId().catch(() => getMachineId()),
    ensureDiskTable().catch(() => null),
  ]);
  const volumes = snapshot.value || {};
  return {
    host,
    machineId,
    pathStyle: 'windows',
    volumes,
    // 每个盘符的身份来源（marker:root / marker:codes / marker:archive / serial）。
    volumeSources: snapshot.sources || {},
    // volumesAt 是这份映射的采样时刻；volumesStale 表示其中有盘沿用了上次的成功值。
    volumesAt: snapshot.at,
    volumesStale: snapshot.stale,
    volumeErrors: snapshot.errors,
    disks: listDiskSerials(),
    // 盘级身份：一块盘一条，带 SN / PNPDeviceID / 所属盘符与卷，供注册表整盘落库。
    physicalDisks: listPhysicalDisks(volumes),
    // 盘符级占用：容量、剩余、已用百分比，供卷视图与磁盘 SN 视图直接展示。
    volumeUsage: listVolumeUsage(),
  };
}

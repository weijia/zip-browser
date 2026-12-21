import fs from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { HttpError } from './util.js';
import { isStaticAllowed, isArchiveName } from './mime.js';
import { detectTags } from './tag-rules.js';
import { probeArchiveEncryption } from './archive-flags.js';
import { P, paths, IS_POSIX, posixRoots, withinRoots, readVolumeMarker } from './platform.js';

const execFileAsync = promisify(execFile);
// 一个目录里最多探测这么多压缩包，避免成百上千个归档把列目录拖慢。
const ARCHIVE_PROBE_LIMIT = 200;
// 目录自动标签探测：与 dir-struct-gen 的 probeDir 同口径（只读直接子项名、1.5s 超时），
// 并发受控，避免列目录被几百个子目录的 readdir 拖住。
const DIR_TAG_TIMEOUT_MS = 1500;
const DIR_TAG_CONCURRENCY = 8;
const DIR_TAG_MAX_DIRS = 400;
// 重定向的 stdout 默认按 OEM 代码页（简体中文机器是 cp936）输出，Node 按 utf8 解码会把
// 中文卷标解成乱码（`资料` → `����`）。先把输出编码钉成 UTF-8，调用处再按 utf8 读。
const PS_COMMAND = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; '
  + 'Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,VolumeName,Size,FreeSpace,DriveType | ConvertTo-Json -Compress';

const allowedPrefixes = new Set();

function pathError(err) {
  return err instanceof HttpError ? err : new HttpError(400, err?.message || 'invalid path');
}

/**
 * 归一化本机绝对路径。
 * Windows 只认盘符路径（C:\…）；POSIX（Android/Termux、Linux、macOS）只认绝对路径，
 * 且必须落在 ZIP_BROWSER_ROOTS 允许的存储根内，避免浏览器变成读全盘 /data 的通道。
 */
export function normalizeLocalPath(input) {
  let abs;
  try {
    abs = paths.normalize(input);
  } catch (err) {
    throw pathError(err);
  }
  if (IS_POSIX) {
    const roots = posixRoots();
    if (!withinRoots(abs, roots)) {
      throw new HttpError(403, `路径不在允许的存储根内（ZIP_BROWSER_ROOTS）：${abs}`);
    }
  }
  return abs;
}

export function fsUrlToLocalPath(rest) {
  let abs;
  try {
    abs = paths.fromUrl(rest);
  } catch (err) {
    throw pathError(err);
  }
  return normalizeLocalPath(abs);
}

export function localPathToUrl(abs) {
  try {
    return paths.toUrl(abs);
  } catch (err) {
    throw new HttpError(400, err?.message || 'cannot map path to url');
  }
}

export function allowDirectory(abs) {
  const normalized = paths.key(abs);
  const hasSep = normalized.endsWith(paths.sep);
  if (normalized === '/' ) {
    allowedPrefixes.add('/');
    return;
  }
  allowedPrefixes.add(hasSep ? normalized : `${normalized}${paths.sep}`);
}

export function isPathAllowed(abs) {
  const target = paths.key(abs);
  for (const prefix of allowedPrefixes) {
    if (target === prefix || target.startsWith(prefix)) return true;
    if (prefix.length > 1 && prefix.endsWith(paths.sep) && target === prefix.slice(0, -1)) return true;
  }
  return false;
}

/**
 * 批量放行真实存在的本机路径（或其父目录）。
 * UFS 快照是持久化的，而 allowedPrefixes 只在服务进程内存中；服务重启后
 * 「本次会话已打开」的授权全部丢失，发布这类用户显式动作需要重新放行。
 * 只 stat、不读内容；路径必须真实存在，不存在的条目逐条返回失败原因。
 */
export async function allowPaths(paths) {
  const list = (Array.isArray(paths) ? paths : []).slice(0, 500);
  const results = await mapLimit(list, 16, async (raw) => {
    try {
      const abs = normalizeLocalPath(raw);
      const stat = await fs.stat(abs);
      const parent = stat.isDirectory() ? abs : P.dirname(abs);
      allowDirectory(parent);
      return { path: abs, ok: true, allowed: parent };
    } catch (err) {
      return { path: String(raw ?? ''), ok: false, reason: String(err?.message || err) };
    }
  });
  return { results };
}

export function isFileReadable(abs) {
  return isPathAllowed(abs) && isStaticAllowed(P.basename(abs));
}

/**
 * 批量探测本机路径是否存在。只做 stat，不列目录、不读文件。
 * UFS 年份页需要给目录根标注「可访问 / 已删除 / 无此卷」，但逐行请求会打爆服务，
 * 所以这里一次最多处理 200 条，并发固定。
 */
export async function statLocalPaths(paths) {
  const list = [];
  for (const raw of Array.isArray(paths) ? paths.slice(0, 200) : []) {
    try {
      const abs = normalizeLocalPath(raw);
      if (!list.includes(abs)) list.push(abs);
    } catch {
      // 非法路径直接跳过，不能让一条坏路径拖垮整批探测
    }
  }
  const states = await mapLimit(list, 16, async (abs) => {
    try {
      const stat = await fs.stat(abs);
      return {
        path: abs,
        exists: true,
        isDir: stat.isDirectory(),
        isFile: stat.isFile(),
        mtime: Number(stat.mtimeMs) || null,
        reason: null,
      };
    } catch (err) {
      return {
        path: abs,
        exists: false,
        isDir: false,
        isFile: false,
        mtime: null,
        reason: err?.code === 'ENOENT' ? 'not-found' : (err?.code === 'EACCES' ? 'denied' : 'error'),
      };
    }
  });
  return { states };
}

function driveKind(type) {
  switch (Number(type)) {
    case 2: return '可移动';
    case 4: return '网络映射';
    case 5: return '光驱';
    case 6: return '内存盘';
    default: return '本地磁盘';
  }
}

// --- 磁盘元数据缓存 ---------------------------------------------------------
// 枚举盘符与剩余空间靠 fs.access / fs.statfs，毫秒级；WMI 只补三样东西：
// 卷标、DriveType、总容量兜底。这三样几乎不随使用变化，而 Get-CimInstance 每次
// 要起一个 powershell.exe 进程（本机实测 2.8–3.0 秒）—— 这是「进此电脑要等很久」
// 的全部成本。所以只缓存 WMI 结果：TTL 5 分钟，过期后台刷新不阻塞，缓存里没有
// 的盘符（刚插的 U 盘）才当场补一次。口径见 docs/data-model-v2.md §7.2。
export const DRIVE_META_TTL_MS = 5 * 60 * 1000;
// 查询失败后这么久内不再重试，避免每次请求都重打一次 4 秒超时的 PowerShell。
export const DRIVE_META_RETRY_MS = 60 * 1000;

const driveMeta = { at: 0, byLetter: new Map(), failedAt: 0 };
let driveMetaInflight = null;
let queryDriveMeta = readDriveMetaFromWmi;

async function readDriveMetaFromWmi() {
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', PS_COMMAND],
    { timeout: 4000, windowsHide: true, maxBuffer: 1024 * 1024, encoding: 'utf8' },
  );
  const cleaned = String(stdout).replace(/^\uFEFF/, '').trim();
  const byLetter = new Map();
  if (!cleaned) return byLetter;
  const parsed = JSON.parse(cleaned);
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  for (const row of rows) {
    const letter = String(row.DeviceID || '').replace(':', '').toUpperCase();
    if (!letter) continue;
    byLetter.set(letter, {
      label: String(row.VolumeName || ''),
      type: Number(row.DriveType) || 3,
      size: Number(row.Size) || 0,
      free: Number(row.FreeSpace) || 0,
    });
  }
  return byLetter;
}

export function driveMetaFresh(now = Date.now()) {
  return Boolean(driveMeta.at) && now - driveMeta.at < DRIVE_META_TTL_MS;
}

/** 失败退避：与成功时间分开记，否则一次失败会把 TTL 也顺延 5 分钟。 */
function driveMetaBackoff(now = Date.now()) {
  return Boolean(driveMeta.failedAt) && now - driveMeta.failedAt < DRIVE_META_RETRY_MS;
}

/** 重查 WMI。wait=false 时只发起、不等结果（过期刷新走这条），并发调用共用一次查询。 */
export async function refreshDriveMeta({ force = false, wait = false } = {}) {
  if (!force) {
    if (driveMetaFresh()) return false;
    if (driveMetaBackoff()) return false;
  }
  if (!driveMetaInflight) {
    driveMetaInflight = queryDriveMeta()
      .then((byLetter) => {
        if (byLetter instanceof Map) {
          driveMeta.byLetter = byLetter;
          driveMeta.at = Date.now();
          driveMeta.failedAt = 0;
        }
      })
      .catch(() => {
        // 旧值继续用，退避期内不再重打。
        driveMeta.failedAt = Date.now();
      })
      .finally(() => { driveMetaInflight = null; });
  }
  if (wait) await driveMetaInflight;
  return true;
}

/**
 * 把缓存的 WMI 元数据并进已枚举的盘符。剩余空间永远来自调用方的实时 statfs；
 * 只有 statfs 完全失败（这个挂载不支持 statfs）时才退回缓存值，且 total 与 free
 * 必须成对使用同源缓存，否则会出现「总容量 512G / 可用 0B / 占用 100%」的误报。
 */
export function applyDriveMeta(found, byLetter = driveMeta.byLetter) {
  for (const drive of found) {
    const meta = byLetter.get(String(drive.letter || '').toUpperCase());
    if (!meta) continue;
    drive.label = meta.label || '';
    drive.type = meta.type || drive.type;
    drive.kind = driveKind(drive.type);
    if (!drive.total && meta.size) {
      drive.total = meta.size;
      drive.free = meta.free || 0;
    }
  }
  for (const drive of found) {
    if (!drive.total || drive.total > 64 * 1024 ** 4 || drive.total < drive.free) {
      drive.total = 0;
      drive.free = 0;
    }
  }
  return found;
}

/** 仅供测试：替换 WMI 查询、读/改缓存状态，避免真起 PowerShell。 */
export const __driveMetaInternals = {
  setQuery(fn) { queryDriveMeta = fn; },
  reset() {
    driveMeta.at = 0;
    driveMeta.byLetter = new Map();
    driveMeta.failedAt = 0;
    driveMetaInflight = null;
    queryDriveMeta = readDriveMetaFromWmi;
  },
  backdate(ms) { driveMeta.at = Date.now() - ms; },
  backdateFailure(ms) { driveMeta.failedAt = Date.now() - ms; },
  snapshot() {
    return { at: driveMeta.at, failedAt: driveMeta.failedAt, byLetter: new Map(driveMeta.byLetter) };
  },
  // 供测试断言：卷标乱码是 PowerShell 输出编码造成的，命令里必须先钉 UTF-8。
  psCommand() { return PS_COMMAND; },
};


// POSIX 侧的「磁盘」= 允许浏览的存储根（Android 上是内部存储、/sdcard、家目录等）。
const POSIX_LABELS = new Map([
  ['/storage/emulated/0', '内部存储'],
  ['/sdcard', '内部存储（旧路径）'],
  ['/storage', '存储'],
  ['/tmp', '临时目录'],
  ['/data/data/com.termux/files/home/storage/shared', '共享存储（Termux）'],
]);

async function listPosixMounts() {
  const out = [];
  for (const root of posixRoots()) {
    try {
      const stat = await fs.stat(root);
      if (!stat.isDirectory()) continue;
    } catch {
      continue;
    }
    let total = 0;
    let free = 0;
    try {
      const usage = await fs.statfs(root);
      total = Number(usage.blocks) * Number(usage.bsize);
      free = Number(usage.bavail) * Number(usage.bsize);
    } catch {
      // statfs 在某些 FUSE 挂载点上不可用，保持容量未知
    }
    if (!Number.isFinite(total) || total < free || total > 64 * 1024 ** 4) {
      total = 0;
      free = 0;
    }
    const normalized = root.length > 1 ? root.replace(/\/+$/, '') : root;
    out.push({
      letter: '',
      path: normalized,
      label: POSIX_LABELS.get(normalized) || P.basename(normalized) || normalized,
      total,
      free,
      type: 3,
      kind: '本地磁盘',
      volumeId: readVolumeMarker(normalized),
    });
  }
  return out;
}

export async function listDrives() {
  if (IS_POSIX) return listPosixMounts();
  const found = [];
  for (let code = 65; code <= 90; code += 1) {
    const letter = String.fromCharCode(code);
    const root = `${letter}:\\`;
    try {
      await fs.access(root, constants.R_OK);
      const stat = await fs.stat(root);
      if (!stat.isDirectory()) continue;
    } catch {
      continue;
    }
    let total = 0;
    let free = 0;
    try {
      const usage = await fs.statfs(root);
      total = Number(usage.blocks) * Number(usage.bsize);
      free = Number(usage.bavail) * Number(usage.bsize);
    } catch {
      // statfs is unavailable on some mounts; metadata comes from PowerShell below
    }
    found.push({ letter, path: root, label: '', total, free, type: 3, kind: driveKind(3) });
  }

  // 冷缓存阻塞一次拿卷标（进程刚起，只此一次）；之后过期只后台刷，本次用旧值。
  if (!driveMeta.at) await refreshDriveMeta({ wait: true });
  else refreshDriveMeta().catch(() => {});

  // 枚举出的盘符不在缓存里 = 新插的盘，补一次；失败退避期内不重试。
  const hasUnknown = found.some((drive) => !driveMeta.byLetter.has(drive.letter));
  if (hasUnknown && !driveMetaBackoff()) {
    await refreshDriveMeta({ force: true, wait: true });
  }

  return applyDriveMeta(found);
}

// 单个目录的自动标签：直接子项名 → 规则表；读失败/超时按「无标签」处理（同 dir-struct-gen）。
async function readDirTagsSafe(dir) {
  let timer = null;
  try {
    const names = await Promise.race([
      fs.readdir(dir),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('tag-probe-timeout')), DIR_TAG_TIMEOUT_MS);
      }),
    ]);
    return detectTags(names);
  } catch {
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 批量探测目录自动标签：dir -> tags[]。
 * 每批 DIR_TAG_CONCURRENCY 个并行，单目录 1.5s 超时；超过 DIR_TAG_MAX_DIRS 的只探测前 N 个。
 */
export async function detectTagsForDirs(dirs) {
  const out = {};
  const list = (Array.isArray(dirs) ? dirs : [])
    .filter((dir) => typeof dir === 'string' && dir.trim())
    .slice(0, DIR_TAG_MAX_DIRS);
  for (let index = 0; index < list.length; index += DIR_TAG_CONCURRENCY) {
    const batch = list.slice(index, index + DIR_TAG_CONCURRENCY);
    const results = await Promise.all(batch.map((dir) => readDirTagsSafe(dir)));
    batch.forEach((dir, offset) => { out[dir] = results[offset]; });
  }
  return out;
}

export async function listDirectory(abs) {
  let entries;
  try {
    entries = await fs.readdir(abs, { withFileTypes: true });
  } catch (err) {
    throw new HttpError(err.code === 'ENOENT' ? 404 : 403, `cannot open directory: ${err.message}`);
  }
  // 大目录逐项 stat 很慢；并行有上限，既不串行等 N 次，也不一次打开太多句柄。
  const items = (await mapLimit(entries, 32, async (entry) => {
    if (entry.isSymbolicLink()) return null;
    const full = P.join(abs, entry.name);
    try {
      const stat = await fs.stat(full);
      const dir = stat.isDirectory();
      const archive = !dir && isArchiveName(entry.name);
      return {
        name: entry.name,
        path: full,
        dir,
        size: dir ? 0 : stat.size,
        mtime: stat.mtimeMs,
        // 创建时间：Archive 按它决定年份目录。NTFS 上是真值，个别文件系统返回 0 或等于 mtime。
        birthtime: Number(stat.birthtimeMs) || null,
        archive,
        // zip 字段保留为 archive 的别名，避免旧前端/测试失效。
        zip: archive,
      };
    } catch {
      // skip unreadable entries instead of failing the whole listing
      return null;
    }
  })).filter(Boolean);
  const probes = items.filter((item) => item.archive).map((item) => ({ item, size: item.size, mtimeMs: item.mtime }));
  items.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, 'zh-CN'));
  allowDirectory(abs);
  // 压缩包加密标记：只对归档做「读头尾若干 KB」的轻量探测，判不准返回 unknown。
  if (probes.length) {
    const limited = probes.slice(0, ARCHIVE_PROBE_LIMIT);
    const results = await Promise.all(limited.map(({ item, size, mtimeMs }) => probeArchiveEncryption(item.path, {
      size, mtimeMs,
    }).catch(() => 'unknown')));
    limited.forEach(({ item }, index) => { item.encrypted = results[index]; });
    for (const { item } of probes.slice(ARCHIVE_PROBE_LIMIT)) item.encrypted = 'unknown';
  }
  // 自动标签口径与 dir-struct-gen 一致：只看该目录的直接子项名，不递归读盘。
  // 子目录行也要带自己的自动标签（dir-struct-gen 是每行都能看到的），这里按批量并发探测。
  const dirItems = items.filter((item) => item.dir);
  if (dirItems.length) {
    const tagsByDir = await detectTagsForDirs(dirItems.map((item) => item.path));
    for (const item of dirItems) item.tags = tagsByDir[item.path] || [];
  }
  for (const item of items) if (!item.dir) item.tags = [];
  return { path: abs, items, tags: detectTags(entries.map((entry) => entry.name)) };
}

function mapLimit(items, limit, fn) {
  return new Promise((resolve, reject) => {
    const out = new Array(items.length);
    let cursor = 0;
    let active = 0;
    let finished = 0;
    const pump = () => {
      while (active < limit && cursor < items.length) {
        const index = cursor;
        cursor += 1;
        active += 1;
        Promise.resolve(fn(items[index], index)).then((value) => {
          out[index] = value;
          finished += 1;
          active -= 1;
          if (finished === items.length) resolve(out);
          else pump();
        }, reject);
      }
    };
    if (!items.length) resolve(out);
    else pump();
  });
}

export async function findIndexFile(abs) {
  for (const name of ['index.html', 'index.htm', 'default.html']) {
    const candidate = P.join(abs, name);
    if (!isStaticAllowed(name)) continue;
    try {
      const stat = await fs.stat(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      // try next
    }
  }
  return null;
}

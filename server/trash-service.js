import { P } from './platform.js';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { HttpError } from './util.js';
import { normalizeLocalPath, isPathAllowed } from './fs-service.js';
import { ROOT_DIR } from './config.js';
import { PS_UTF8_PREFIX, decodeConsole } from './win-text.js';

const execFileAsync = promisify(execFile);

/** 单次最多处理 10 项：误勾选时把影响面控制在最小。 */
export const MAX_TRASH_BATCH = 10;
/**
 * 这里**不再**按文件大小前置拦截。
 *
 * 曾经拍过一个「超过 1 GiB 就拒」的阈值，理由是怕回收站装不下、被 Windows 降级成永久删除。
 * 真机上这个阈值把正常搬运全堵死了：一块盘的回收站配额是 9.3 GiB，2.25 GiB 的包本来能好好进去，
 * 结果「搬目录」复制完却删不掉旧文件，留下永久尾巴。
 *
 * 现在交给回收站自己判：`DeleteFile/DeleteDirectory` 用的是
 * `SendToRecycleBin + UICancelOption.ThrowException`，装不下会抛异常而不是弹框永久删；
 * 抛出来的错误原样返回给前端。再加上 `reconcileWithDisk` 回盘核对（报成功但文件还在 → 判失败），
 * 这两道已经足够，不需要自己再定一个拍脑袋的上限。
 */
const POWERSHELL_TIMEOUT_MS = 30_000;
const DISK_QUERY = `${PS_UTF8_PREFIX}Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,DriveType,FileSystem | ConvertTo-Json -Compress`;

function encodedCommand(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** 测试钩子：断言磁盘查询脚本带着 UTF-8 输出前缀（否则中文卷标/文件系统名会乱码）。 */
export const __trashInternals = { DISK_QUERY };

/** Win32_LogicalDisk.DriveType：3 = 本地固定磁盘，其它都不可靠（可移动 2 / 网络 4 / 光驱 5 / RAM 6）。 */
export const isRecyclableDriveType = (type) => Number(type) === 3;

/** 回收站只存在于 NTFS / ReFS。FAT32、exFAT 上 Windows 会跳过回收站直接永久删除。 */
export const isRecyclableFileSystem = (name) => ['NTFS', 'REFS'].includes(String(name || '').trim().toUpperCase());

/**
 * 这块卷能不能真的用回收站；返回 '' 表示可以，否则返回给用户看的原因。
 * 判定不看命令返回码——不可用的卷上「移入回收站」可能直接变成永久删除。
 */
export function recycleBlockReason(info, letter = '') {
  const prefix = letter ? `${letter}: ` : '';
  if (!info) return `${prefix}读不到这块盘的属性，无法确认回收站是否可用`;
  if (!isRecyclableDriveType(info.driveType)) {
    return `${prefix}不是本地固定磁盘（可移动盘 / 网络盘 / 光驱没有回收站）`;
  }
  if (!isRecyclableFileSystem(info.fileSystem)) {
    return `${prefix}文件系统 ${info.fileSystem || '未知'} 不支持回收站（只有 NTFS / ReFS 有）`;
  }
  return '';
}

let diskPromise = null;
async function getDisks() {
  if (!diskPromise) {
    diskPromise = (async () => {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCommand(DISK_QUERY)],
        { timeout: 20000, windowsHide: true, maxBuffer: 256 * 1024 },
      );
      const text = decodeConsole(stdout).replace(/^\uFEFF/, '').trim();
      const parsed = JSON.parse(text || '[]');
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      const map = new Map(rows
        .filter((row) => row && row.DeviceID)
        .map((row) => [String(row.DeviceID).toUpperCase().replace(/:$/, ''), {
          driveType: Number(row.DriveType),
          fileSystem: String(row.FileSystem || ''),
        }]));
      if (!map.size) throw new Error('no logical disks reported');
      return map;
    })().catch((err) => {
      diskPromise = null; // 允许下次重试
      throw err;
    });
  }
  return diskPromise;
}

/**
 * 探测失败（超时 / 拿不到卷信息）时不拒绝删除：
 * 这台机器上第一次拉起 powershell 加载模块可能超过 8s，硬拒会把 NTFS 盘也拦掉。
 * 探测只是「提前把不可用的盘挡在门外」的优化；拿不准就走真正的回收站调用，
 * 真不支持时 PowerShell 会抛 NotSupported，逐项结果里标 unsupported 再问用户。
 */
async function recycleSupportForPath(abs) {
  const letter = /^([A-Za-z]):/.exec(String(abs || ''))?.[1];
  if (!letter) return { ok: true, reason: '', uncertain: true };
  let disks;
  try {
    disks = await getDisks();
  } catch (err) {
    return { ok: true, reason: '', uncertain: true, error: String(err?.message || err) };
  }
  const reason = recycleBlockReason(disks.get(letter.toUpperCase()), letter);
  return { ok: !reason, reason };
}

function key(value) {
  return String(value).replace(/\//g, '\\').toLowerCase().replace(/\\+$/, '');
}

/**
 * 刚刚被 /api/trash 腾空的目录（目录键 → 时间戳）。
 *
 * 清空目录这个动作不放开任意路径：只认两种目录，10 分钟内有效——
 * 1. 这次真有文件被删走的那个目录；
 * 2. 调用方在同一请求里显式点名、且与已删文件同属一棵树的祖先/后代目录
 *    （退役整棵之后，`...\WIN系统专用` 自己可能没有直属文件，但它确实是刚被腾空的那棵树的根）。
 * 没被这次删动过的原生空目录一律不碰——兄弟目录、用户自己的空文件夹都不受影响。
 */
const RECENTLY_EMPTIED = new Map();
const EMPTIED_TTL_MS = 10 * 60 * 1000;

function parentKeyOf(filePath) {
  const abs = String(filePath).replace(/\//g, '\\');
  const cut = abs.lastIndexOf('\\');
  return cut > 2 ? key(abs.slice(0, cut)) : '';
}

function rememberEmptiedDirs(results, extraDirs) {
  const now = Date.now();
  for (const [dirKey, at] of RECENTLY_EMPTIED) {
    if (now - at > EMPTIED_TTL_MS) RECENTLY_EMPTIED.delete(dirKey);
  }
  const emptied = new Set();
  for (const row of results || []) {
    if (!row?.ok || !row.path) continue;
    const dirKey = parentKeyOf(row.path);
    if (dirKey) emptied.add(dirKey);
  }
  for (const dirKey of emptied) RECENTLY_EMPTIED.set(dirKey, now);
  for (const raw of extraDirs || []) {
    const k = key(raw);
    if (!k) continue;
    for (const dirKey of emptied) {
      if (k === dirKey || k.startsWith(`${dirKey}\\`) || dirKey.startsWith(`${k}\\`)) {
        RECENTLY_EMPTIED.set(k, now);
        break;
      }
    }
  }
}

/** 这个目录正是某个「刚腾空的目录」吗（不接受后代，避免把兄弟目录一起放进来）。 */
function isEmptiedDir(abs) {
  const k = key(abs);
  const at = RECENTLY_EMPTIED.get(k);
  return Boolean(at) && Date.now() - at <= EMPTIED_TTL_MS;
}

function protectedKeys() {
  const drive = String(process.env.SystemDrive || 'C:').replace(/[\\/]+$/, '');
  const home = os.homedir();
  const values = [
    `${drive}\\`,
    `${drive}\\Users`,
    `${drive}\\Windows`,
    `${drive}\\Program Files`,
    `${drive}\\Program Files (x86)`,
    `${drive}\\ProgramData`,
    `${drive}\\$Recycle.Bin`,
    `${drive}\\System Volume Information`,
    process.env.SystemRoot,
    process.env.ProgramData,
    process.env.APPDATA,
    process.env.LOCALAPPDATA,
    home,
    P.join(home, 'Desktop'),
    P.join(home, 'Documents'),
    P.join(home, 'Downloads'),
    ROOT_DIR,
    P.join(ROOT_DIR, 'server'),
    P.join(ROOT_DIR, 'web'),
    P.join(ROOT_DIR, 'node_modules'),
    P.join(ROOT_DIR, 'tests'),
  ];
  return new Set(values.filter(Boolean).map(key));
}

const PROTECTED = protectedKeys();

// 系统目录整棵子树都不允许删除（桌面/文档等用户目录只禁止删目录本身，里面的文件仍可删）。
const PROTECTED_TREES = new Set([
  `${String(process.env.SystemDrive || 'C:').replace(/[\\/]+$/, '')}\\Windows`,
  `${String(process.env.SystemDrive || 'C:').replace(/[\\/]+$/, '')}\\Program Files`,
  `${String(process.env.SystemDrive || 'C:').replace(/[\\/]+$/, '')}\\Program Files (x86)`,
  `${String(process.env.SystemDrive || 'C:').replace(/[\\/]+$/, '')}\\ProgramData`,
  process.env.SystemRoot,
  process.env.ProgramData,
  process.env.APPDATA,
  process.env.LOCALAPPDATA,
].filter(Boolean).map(key));

export function isProtectedPath(abs) {
  const k = key(abs);
  return /^[a-z]:$/.test(k) || PROTECTED.has(k);
}

export function isInsideProtectedTree(abs) {
  const k = key(abs);
  for (const root of PROTECTED_TREES) {
    if (k === root || k.startsWith(`${root}\\`)) return true;
  }
  return false;
}

function assertDeletable(abs) {
  if (isProtectedPath(abs) || isInsideProtectedTree(abs)) {
    throw new HttpError(400, `此位置受保护，不允许删除：${abs}`);
  }
}

/**
 * 校验删除目标。三条硬约束：
 * 1. dir 必须是在本次会话里通过 /api/list 打开过的目录；
 * 2. 每个目标必须是 dir 的直接子项（不能靠 ../ 越权删别处）；
 * 3. 盘根、系统/用户特殊目录、程序自身关键目录、符号链接一律拒绝。
 *
 * permanent 为 true 时跳过回收站相关的限制（卷能力探测），
 * 路径安全约束一条不减。
 */
export async function validateTrashTargets(dirInput, pathsInput, { permanent = false } = {}) {
  if (!Array.isArray(pathsInput) || pathsInput.length === 0) {
    throw new HttpError(400, '没有选择要删除的项目');
  }
  if (pathsInput.length > MAX_TRASH_BATCH) {
    throw new HttpError(400, `一次最多删除 ${MAX_TRASH_BATCH} 项，请分批操作`);
  }
  const dir = normalizeLocalPath(dirInput);
  if (!isPathAllowed(dir)) throw new HttpError(403, '该目录未在当前会话中打开，拒绝删除');
  // 所有目标都是 dir 的直接子项，必然同盘。
  const letter = /^([A-Za-z]):/.exec(dir)?.[1];
  if (!letter && !permanent) throw new HttpError(400, '无法识别磁盘盘符');

  const dirKey = key(dir);
  const seen = new Set();
  const items = [];
  for (const raw of pathsInput) {
    const abs = normalizeLocalPath(raw);
    const targetKey = key(abs);
    if (targetKey === dirKey) throw new HttpError(400, '不能删除当前目录本身');
    if (key(P.dirname(abs)) !== dirKey) {
      throw new HttpError(400, `只能删除当前目录下的直接子项：${abs}`);
    }
    assertDeletable(abs);
    if (seen.has(targetKey)) continue;

    let stat;
    try {
      stat = await fs.lstat(abs);
    } catch {
      throw new HttpError(404, `文件不存在：${abs}`);
    }
    if (stat.isSymbolicLink()) throw new HttpError(400, `不支持删除链接或重解析点：${abs}`);
    if (!stat.isDirectory() && !stat.isFile()) throw new HttpError(400, `不是普通文件或目录：${abs}`);
    // 不按文件大小前置拦截：回收站装不下时 DeleteFile 走 UICancelOption.ThrowException，
    // 会抛异常而不是弹框永久删除；再由 reconcileWithDisk 回盘核对。
    seen.add(targetKey);
    items.push({ i: items.length, p: abs, d: stat.isDirectory() });
  }
  if (!items.length) throw new HttpError(400, '没有可删除的项目');
  return { dir, items };
}

/**
 * 生成 PowerShell 脚本：路径以 base64(JSON) 内嵌，避免引号/中文/特殊字符注入命令行。
 * 只用 Windows 自带的 VisualBasic.FileIO + SendToRecycleBin，绝不 fs.rm / 永久删除。
 */
export function buildTrashScript(items) {
  const payload = Buffer.from(JSON.stringify(items), 'utf8').toString('base64');
  const deleteArgs = '[Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin, [Microsoft.VisualBasic.FileIO.UICancelOption]::ThrowException';
  return [
    "$ErrorActionPreference = 'Stop'",
    // 独立 powershell.exe 进程默认不加载 Microsoft.VisualBasic，必须显式载入程序集。
    // -AssemblyName 只加载 GAC 里已有的程序集，不编译自定义代码。
    'Add-Type -AssemblyName Microsoft.VisualBasic',
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    `$items = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')) | ConvertFrom-Json`,
    'foreach ($item in @($items)) {',
    '  $result = @{ i = [int]$item.i; ok = $false; e = "" }',
    '  try {',
    '    if ($item.d) {',
    `      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($item.p, ${deleteArgs})`,
    '    } else {',
    `      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($item.p, ${deleteArgs})`,
    '    }',
    '    $result.ok = $true',
    '  } catch { $result.e = [string]$_.Exception.Message }',
    '  [Console]::Out.WriteLine(($result | ConvertTo-Json -Compress))',
    '}',
  ].join('\n');
}

export function parseTrashOutput(stdout, items) {
  const byIndex = new Map();
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const text = line.trim();
    if (!text.startsWith('{')) continue;
    try {
      const row = JSON.parse(text);
      byIndex.set(Number(row.i), { ok: Boolean(row.ok), error: String(row.e || '') });
    } catch {
      // 忽略 PowerShell 的其它输出
    }
  }
  return items.map((item) => ({
    path: item.p,
    ok: byIndex.get(item.i)?.ok === true,
    error: byIndex.get(item.i)?.error || (byIndex.has(item.i) ? '' : '回收站未返回结果'),
  }));
}

/**
 * 找 Windows PowerShell 的可执行文件。
 *
 * 不能只靠 `powershell.exe` 走 PATH：进程的 PATH 里没有 `System32\WindowsPowerShell\v1.0`
 * 时（从别的 shell 起服务就是这样），`spawn powershell.exe` 直接 ENOENT，
 * 结果是一个文件都退役不了，报错却只有一句「回收站调用失败」。
 */
function powershellExe() {
  const root = process.env.SystemRoot || 'C:\\Windows';
  const candidates = [
    P.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    P.join(root, 'Sysnative', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ];
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      // 探测失败当没有，继续下一个
    }
  }
  return 'powershell.exe';
}

async function runPowerShell(items) {  const script = buildTrashScript(items);
  // -EncodedCommand 是 PowerShell 官方的 Unicode 安全传参方式（UTF-16LE + base64）。
  const encoded = encodedCommand(script);
  try {
    const { stdout } = await execFileAsync(
      powershellExe(),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { timeout: POWERSHELL_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 },
    );
    return parseTrashOutput(decodeConsole(stdout), items);
  } catch (err) {
    // 可能已经删掉了其中一部分，所以不能抛 500 让前端误判为「全部失败」；
    // 返回逐项结果，前端随后重列目录即可看到真实状态。
    const detail = decodeConsole(err?.stderr).trim().slice(0, 200);
    return items.map((item) => ({
      path: item.p,
      ok: false,
      error: `回收站调用失败：${err?.message || err}${detail ? ` · ${detail}` : ''}`,
    }));
  }
}

/** 回收站用不了时统一回一种结果，让前端好判断「要不要问用户永久删除」。 */
function unsupportedResult(items, reason) {
  return {
    ok: false,
    trashed: 0,
    failed: items.length,
    unsupported: true,
    reason,
    results: items.map((item) => ({ path: item.p, ok: false, unsupported: true, error: reason })),
  };
}

/** PowerShell 的「这个系统不支持该功能」/ NotSupported 之类，一律标成 unsupported。 */
const UNSUPPORTED_RE = /不支持|not supported|0x80070032|找不到回收站|没有回收站|recycle ?bin/i;

function markUnsupported(results) {
  return results.map((row) => (
    row.ok || !UNSUPPORTED_RE.test(row.error || '') ? row : { ...row, unsupported: true }
  ));
}

/** 永久删除：直接 fs.rm，不经过回收站。路径安全已在 validateTrashTargets 里校验过。 */
async function permanentDelete(items) {
  const out = [];
  for (const item of items) {
    try {
      // 目录连同内容一起删；force:false 保证「盘上已经没有」时如实报错，交给回盘核对处理。
      // eslint-disable-next-line no-await-in-loop -- 逐项删除，单项失败不影响其它项
      await fs.rm(item.p, { recursive: Boolean(item.d), force: false, maxRetries: 0 });
      out.push({ path: item.p, ok: true, error: '' });
    } catch (err) {
      out.push({ path: item.p, ok: false, error: String(err?.message || err) });
    }
  }
  return out;
}

/** options.run / options.runPermanent 仅供测试注入，生产永远走真实删除。 */
export async function trashPaths(input = {}, options = {}) {
  const permanent = Boolean(input.permanent);
  const { dir, items } = await validateTrashTargets(input.dir, input.paths, { permanent });

  if (permanent) {
    const raw = await (options.runPermanent || permanentDelete)(items);
    const results = await reconcileWithDisk(raw);
    rememberEmptiedDirs(results, input.rmdirDirs);
    const trashed = results.filter((row) => row.ok).length;
    return {
      ok: trashed === results.length,
      trashed,
      failed: results.length - trashed,
      permanent: true,
      results,
    };
  }

  if (process.platform !== 'win32' && !options.run) {
    return unsupportedResult(items, '当前系统没有 Windows 回收站');
  }
  const support = await recycleSupportForPath(dir);
  if (!support.ok) return unsupportedResult(items, support.reason);

  const raw = await (options.run || runPowerShell)(items);
  const results = markUnsupported(await reconcileWithDisk(raw));
  rememberEmptiedDirs(results, input.rmdirDirs);
  const trashed = results.filter((row) => row.ok).length;
  return {
    ok: trashed === results.length,
    trashed,
    failed: results.length - trashed,
    unsupported: results.some((row) => row.unsupported),
    results,
  };
}

/**
 * 别信命令的返回码，信盘上的事实。
 *
 * 真机上遇到过一次：回收站调用报告成功，文件却原样躺在那里、剩余空间一点没变
 * （那块盘上有东西在拦删除）。如果照抄返回码，账上会写 deleted、页面上说「搬完了」，
 * 而旧文件还在——这正是「副本数对不上」的来源。所以每一项都回盘上再查一次：
 * - 报成功但文件还在 → 判失败，并把原因说清楚；
 * - 报失败但文件已经没了 → 按成功算（可能只是退出码/输出解析的问题）。
 */
export async function reconcileWithDisk(results) {
  const fixed = [];
  for (const row of results) {
    let exists = false;
    try {
      const stat = await fs.lstat(row.path);
      exists = Boolean(stat);
    } catch {
      exists = false;
    }
    if (row.ok && exists) {
      fixed.push({
        ...row,
        ok: false,
        error: `删除命令报告成功，但文件仍在盘上（${row.path}）：这块盘/这个目录现在删不掉东西，先查有没有备份、同步或杀毒软件在保护它`,
      });
    } else if (!row.ok && !exists) {
      fixed.push({ ...row, ok: true, error: '' });
    } else {
      fixed.push(row);
    }
  }
  return fixed;
}

/**
 * 把「已经空了」的目录从深往浅摘掉。
 *
 * 为什么只做空目录：`fs.rmdir` 在非空时自己抛 ENOTEMPTY，所以这里没有「先列一遍再判断空不空」
 * 的竞态 —— 别人刚往里面放的文件不会被一起删掉。删不动的记 `kept`，不算失败。
 *
 * 认两种路径，各有各的理由：
 * - `<盘符>:\ufs\<层>\<年>\...`（至少四段）：落点镜像树是程序自己造的壳，层以下可以消失，
 *   `ufs` 根与层根不动；
 * - 或者落在「刚被 /api/trash 腾空的那棵目录树」里（见 `RECENTLY_EMPTIED`）：退役整棵
 *   原生目录之后清空壳用，10 分钟内有效，没被这次删动过的原生空目录一律不碰。
 * 其余路径（含 `C:\Users\vivia\Documents` 这类保护目录）一个都不动。
 */
export async function rmdirEmptyDirs({ paths } = {}) {
  if (!Array.isArray(paths) || paths.length === 0) return { ok: true, removed: [], kept: [] };
  if (paths.length > MAX_TRASH_BATCH * 20) {
    throw new HttpError(400, `一次最多清理 ${MAX_TRASH_BATCH * 20} 个目录，请分批`);
  }
  const seen = new Set();
  const list = [];
  for (const raw of paths) {
    const abs = normalizeLocalPath(raw);
    if (!P.isAbsolute(abs)) continue;
    const k = key(abs);
    const segments = k.split('\\').filter(Boolean);
    // ufs 镜像树只认层以下；原生目录只认刚被这次删除腾空的那棵树，且至少三段（盘符\a\b）。
    const inUfs = segments.length >= 4 && segments[1] === 'ufs';
    const inEmptied = segments.length >= 3 && isEmptiedDir(abs);
    if (!inUfs && !inEmptied) continue;
    if (seen.has(k)) continue;
    if (isProtectedPath(abs) || isInsideProtectedTree(abs)) continue;
    seen.add(k);
    list.push(abs);
  }
  // 深的先删：父目录要等子目录空出来才可能变空。
  list.sort((a, b) => key(b).split('\\').length - key(a).split('\\').length);
  const removed = [];
  const kept = [];
  for (const abs of list) {
    try {
      await fs.rmdir(abs);
      removed.push(abs);
    } catch (error) {
      const code = String(error?.code || '');
      kept.push({
        path: abs,
        reason: code === 'ENOTEMPTY' || code === 'EEXIST' ? '非空' : (code || error?.message || '删不掉'),
      });
    }
  }
  return { ok: true, removed, kept };
}

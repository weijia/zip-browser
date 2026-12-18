import { P } from './platform.js';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { HOST, PORT, TOKEN, ACCESS_CODE, WEB_DIR, ROOT_DIR } from './config.js';
import { IS_POSIX, PATH_STYLE } from './platform.js';
import { basicAuthAccepted, isLoopbackRequest, sendAccessChallenge } from './access.js';
import { json, fail, readJson, requireToken, sendBuffer, HttpError } from './util.js';
import { mimeOf } from './mime.js';
import {
  listDrives,
  listDirectory,
  normalizeLocalPath,
  detectTagsForDirs,
  statLocalPaths,
  allowPaths,
} from './fs-service.js';
import {
  openArchive,
  unlockArchive,
  listArchiveEntries,
  closeArchive,
} from './archive.js';
import { handleContent } from './content.js';
import { handleThumb } from './thumb.js';
import { getVersionInfo } from './version.js';
import { getHostInfo, getMachineId, getTelemetryPayload, readLocalIdentity, warmDiskTable, writeLocalIdentity } from './hostinfo.js';
import { applyMarkerChange, markerPreflight } from './volume-marker-api.js';
import { trashPaths, rmdirEmptyDirs } from './trash-service.js';
import {
  readCache, saveEntry as saveDriveEntry, updateEntry as updateDriveEntry,
  deleteEntry as deleteDriveEntry, ensureCacheRoot, ensureDataDir,
  importEntries as importDriveEntries,
} from './drive-cache.js';
import { openInExplorer } from './explorer-service.js';
import { readSnapshot, writeSnapshot, SNAPSHOT_MAX_BYTES } from './shard-snapshot-store.js';
import { scanPaths, listTreeLevel, readMtimes } from './manifest-scan.js';
import { startScanJob, scanJobStatus, cancelScanJob, streamScanJob } from './scan-jobs.js';
import { streamUfsScan, hashLocalFile } from './ufs-scan.js';
import { publishFiles } from './ufs-publish.js';
import { copyInto, copyMany } from './tier-copy.js';
import { readTierLayout } from './tier-layout.js';
import { scanSubtree } from './subtree-scan.js';
import { checkWebdavQuota, checkWebdavCredential, probeWebdav, uploadWebdav } from './webdav-upload.js';
import {
  createVault,
  unlockVault,
  getEntries,
  getPassword,
  saveEntry,
  addEntry,
  updateEntry,
  deleteEntry,
  lock,
} from './vault-service.js';

const MAIN_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  // 同步组（RemoteStorage / Gitee / WebDAV）要访问用户配置的远端地址，
  // 不能只放行 'self'；本机 API 仍由 X-Local-Token 保护。
  "connect-src 'self' https: http:",
  "form-action 'none'",
  "object-src 'none'",
].join('; ');

// UFS 批量发布一次可能带上千个文件的元数据（只有路径/hash，不含文件内容），
// readJson 默认的 64 KiB 不够；只给这两个批量入口放宽，其他接口保持原限制。
const BATCH_JSON_LIMIT = 16 * 1024 * 1024;

// 第三方浏览器 bundle 走固定映射表，不接受任意路径，避免变成读文件的通道。
const VENDOR_FILES = new Map([
  ['/vendor/zen-fs-config.js', path.join(ROOT_DIR, 'node_modules', 'zen-fs-config', 'dist', 'zen-fs-config.js')],
  // 同步组配置组件及其远端后端 UMD：随源码入库，离线可用，不走 CDN。
  // 注意：zen-fs-config-ui 内部自带一份 zen-fs-config，但它只导出 UI 辅助函数，
  // 不导出 createConfigRepo；上面的 zen-fs-config.js 仍需保留给 /annotations 与密码库。
  ['/vendor/zen-fs-config-ui.js', path.join(WEB_DIR, 'vendor', 'zen-fs-config-ui.js')],
  ['/vendor/zen-fs-remotestoragejs.global.js', path.join(WEB_DIR, 'vendor', 'zen-fs-remotestoragejs.global.js')],
  // 独立 RS 客户端：暴露 RemoteStorageFileSystem 类，供主机磁盘面板按需加载直读 ufs-nodes/。
  ['/vendor/zen-rs-client.global.js', path.join(WEB_DIR, 'vendor', 'zen-rs-client.global.js')],
  ['/vendor/zen-fs-gitee.global.js', path.join(WEB_DIR, 'vendor', 'zen-fs-gitee.global.js')],
]);

async function serveVendor(res, pathname) {
  const file = VENDOR_FILES.get(pathname);
  if (!file) throw new HttpError(404, 'not found');
  const buffer = await fs.readFile(file);
  res.writeHead(200, {
    'Content-Type': 'text/javascript; charset=utf-8',
    'Content-Length': buffer.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(buffer);
}

function escHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

function bindHintText() {
  const local = HOST === '127.0.0.1' || HOST === '::1' || HOST === 'localhost';
  const suffix = ACCESS_CODE ? ' · 已启用访问码' : '';
  if (local) return `仅监听 127.0.0.1${suffix}`;
  return `监听 ${HOST}${suffix || ' · 未启用访问码'}`;
}

// 自带服务注入宿主配置：Windows 保持盘符模式；POSIX（Android/Termux、Linux、macOS）
// 切成 POSIX 路径 + 挂载点模式，并关掉只对 Windows 有意义的资源管理器与回收站。
function hostConfigForPlatform() {
  if (!IS_POSIX) return { pathStyle: 'windows', drivesMode: 'drives' };
  return {
    pathStyle: PATH_STYLE,
    drivesMode: 'mounts',
    labels: {
      root: '存储',
      sidebarRoot: '存储',
      mode: '本地存储',
      drivesTitle: '存储',
      drivesUnit: '个存储',
      drivesEmpty: '没有检测到可访问的存储',
      drivesHint: '当前运行在 POSIX 宿主（Android / Termux）：只列出 ZIP_BROWSER_ROOTS 允许的存储根，默认 /storage/emulated/0、/sdcard、/storage、/tmp 与家目录。',
    },
    features: { explorer: false, remove: false, admin: false, login: false, encoding: true },
  };
}

async function serveIndex(res) {
  const source = await fs.readFile(path.join(WEB_DIR, 'index.html'), 'utf8');
  const version = JSON.stringify(await getVersionInfo()).replace(/</g, '\\u003c');
  const hostConfig = JSON.stringify(hostConfigForPlatform()).replace(/</g, '\\u003c');
  const body = Buffer.from(source
    .replace('__ZIP_BROWSER_TOKEN__', TOKEN)
    .replace('__ZIP_BROWSER_VERSION__', version)
    .replace('__ZIP_BROWSER_HOST_CONFIG__', () => hostConfig)
    .replace('__ZIP_BROWSER_HOST__', () => escHtml(bindHintText())));
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'Content-Security-Policy': MAIN_CSP,
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

// 前端资源按扩展名直接放行：以前是手写白名单，新增模块忘了登记就会 404，
// 整个 ESM 图崩掉、页面停在「正在连接…」且没有任何报错线索。
// 允许 `web/` 根下与 `tags/*` 这类子目录资源；每段都必须是安全文件名，
// 用 resolve 后再校验仍在 WEB_DIR 内，挡掉 ../、绝对路径和编码穿越。
const WEB_ASSET_EXT = new Set(['.js', '.css', '.svg', '.webmanifest', '.png', '.ico']);

function webAssetOf(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/')) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\\') || decoded.includes('\0')) return null;
  const rel = decoded.replace(/^\//, '');
  if (!rel) return null;
  const segments = rel.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return null;
  const name = segments.pop();
  if (!WEB_ASSET_EXT.has(path.extname(name).toLowerCase())) return null;
  if (!segments.every((segment) => /^[A-Za-z0-9._-]+$/.test(segment))) return null;
  const full = path.resolve(WEB_DIR, ...segments, name);
  if (!full.startsWith(`${path.resolve(WEB_DIR)}${path.sep}`)) return null;
  return { name, full };
}

async function isWebAsset(pathname) {
  const asset = webAssetOf(pathname);
  if (!asset) return false;
  return fs.access(asset.full).then(() => true, () => false);
}

async function serveStatic(res, pathname) {
  const asset = webAssetOf(pathname);
  if (!asset) throw new HttpError(404, 'not found');
  const buffer = await fs.readFile(asset.full);
  res.writeHead(200, {
    'Content-Type': mimeOf(asset.name),
    'Content-Length': buffer.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(buffer);
}

async function handleApi(req, res, url) {
  requireToken(req);
  const pathname = url.pathname;

  if (req.method === 'GET' && pathname === '/api/drives') {
    // 磁盘列表同时展示本机磁盘与用户登记的网络存储（只有元信息，不缓存文件内容）。
    // 缓存目录读取失败时降级为空列表，不能拖垮磁盘枚举。
    let networkDrives = [];
    let cacheRoot = null;
    try {
      const cache = await readCache();
      cacheRoot = cache.cacheRoot;
      // 每条登记带上真正缓存内容目录（cached/<dir>/data）的绝对路径，
      // 前端据此把卡片做成可进入的目录；info.json 留在父目录，点进去看不到它。
      // visible=false 的登记只保留在「网盘信息登记」清单里，不进磁盘列表。
      networkDrives = await Promise.all(cache.entries
        .filter((entry) => entry.visible !== false)
        .map(async (entry) => ({
          ...entry,
          path: await ensureDataDir(cache.cacheRoot, entry.dir),
        })));
    } catch {
      // 忽略：codes/cached 不可读时仍返回本机磁盘。
    }
    return json(res, 200, { drives: await listDrives(), networkDrives, cacheRoot });
  }

  // v2 清单导出需要主机名与盘稳定身份（浏览器拿不到，且不允许写盘）。
  if (req.method === 'GET' && pathname === '/api/hostinfo') {
    return json(res, 200, await getHostInfo());
  }

  // 本机上报遥测的身份（uuid / device_name）：本机专属，存 server/data/local-identity.json，
  // 不进同步组——uuid 是「这台机器是谁」，写进数据组会被别的机器覆盖。
  if (req.method === 'GET' && pathname === '/api/local-identity') {
    return json(res, 200, { ...readLocalIdentity(), machineId: getMachineId(), hostname: os.hostname() });
  }
  if (req.method === 'POST' && pathname === '/api/local-identity') {
    const body = await readJson(req);
    try {
      return json(res, 200, writeLocalIdentity({ uuid: body?.uuid, name: body?.name }));
    } catch (err) {
      return json(res, 400, { error: err?.message || String(err) });
    }
  }
  // 遥测文档：字段与 cpp-daemon reporter 一致，前端拿到后直接 PUT 到 ufs-nodes/{uuid}_disks.json。
  if (req.method === 'GET' && pathname === '/api/hostinfo/telemetry') {
    const stored = readLocalIdentity();
    const uuid = url.searchParams.get('uuid') || stored.uuid;
    const name = url.searchParams.get('name') || stored.name;
    if (!uuid) return json(res, 400, { error: '缺少 uuid（先保存本机身份，避免和已有遥测变成两台主机）' });
    try {
      return json(res, 200, await getTelemetryPayload({ uuid, name }));
    } catch (err) {
      return json(res, 500, { error: err?.message || String(err) });
    }
  }

  // 卷身份标记：preflight 只读（身份现状 + 候选标记 + 为什么某个位置写不进），
  // 写走 POST，必须 confirm:true。读路径永不补写——标记属于「盘是谁」，
  // 顺手生成会把一块有历史的盘改到一个新身份上，旧标签全部失配。
  if (req.method === 'GET' && pathname === '/api/volume-marker/preflight') {
    return json(res, 200, await markerPreflight({
      letter: url.searchParams.get('letter'),
      deep: url.searchParams.get('deep') !== '0',
      maxDepth: Number(url.searchParams.get('maxDepth')) || undefined,
      occupied: url.searchParams.get('occupied') === '1',
    }));
  }
  if (req.method === 'POST' && pathname === '/api/volume-marker') {
    const body = await readJson(req);
    return json(res, 200, await applyMarkerChange({
      letter: body.letter,
      action: body.action,
      value: body.value,
      confirm: body.confirm === true,
      note: typeof body.note === 'string' ? body.note.slice(0, 200) : '',
    }));
  }

  if (req.method === 'GET' && pathname === '/api/list') {
    const abs = normalizeLocalPath(url.searchParams.get('path') || '');
    return json(res, 200, await listDirectory(abs));
  }

  // 分层落点的目录结构：一次走完整棵树（目录合计 + 摊平的文件相对路径），供「落点结构」块渲染。
  // 只读、不 hash；根不存在返回 exists:false（这块盘还没被写过，不是错误）。
  if (req.method === 'GET' && pathname === '/api/tier/layout') {
    const abs = normalizeLocalPath(url.searchParams.get('path') || '');
    const depth = Number(url.searchParams.get('depth')) || undefined;
    return json(res, 200, await readTierLayout(abs, { maxDepth: depth }));
  }

  // 删除前的现读核对：这棵目录现在盘上**每个**条目（不跳过 node_modules/.git/软链接）。
  // 只给「整目录进回收站」做判定用：看不全（软链、读不进的子目录、超上限）就返回 partial，
  // 前端据此退回逐个文件，不拿评估快照赌删除范围。
  if (req.method === 'GET' && pathname === '/api/subtree') {
    const abs = normalizeLocalPath(url.searchParams.get('path') || '');
    return json(res, 200, await scanSubtree(abs));
  }

  // 批量放行真实存在的本机路径：发布时用于恢复「本次会话已打开」授权。
  if (req.method === 'POST' && pathname === '/api/fs/allow') {
    const body = await readJson(req, BATCH_JSON_LIMIT);
    return json(res, 200, await allowPaths(body.paths));
  }

  // 批量取目录自动标签（导出 struct 时写入节点 tags，口径同 dir-struct-gen）。
  if (req.method === 'POST' && pathname === '/api/tags') {
    const body = await readJson(req);
    const paths = [];
    for (const item of Array.isArray(body.paths) ? body.paths : []) {
      try {
        paths.push(normalizeLocalPath(item));
      } catch {
        // 非法路径跳过，不因单个坏路径让整批探测失败
      }
    }
    return json(res, 200, { tags: await detectTagsForDirs(paths) });
  }

  // 网盘信息本地缓存：只登记类型/容量/配额等元信息，不缓存网盘文件内容。
  if (req.method === 'GET' && pathname === '/api/drive-cache/info') {
    return json(res, 200, await readCache());
  }
  if (req.method === 'POST' && pathname === '/api/drive-cache/save') {
    const body = await readJson(req);
    const { codesRoot, cacheRoot } = await ensureCacheRoot();
    const entry = await saveDriveEntry(cacheRoot, body);
    return json(res, 200, { codesRoot, cacheRoot, entry });
  }
  if (req.method === 'POST' && pathname === '/api/drive-cache/update') {
    const body = await readJson(req);
    const { cacheRoot } = await ensureCacheRoot();
    return json(res, 200, { entry: await updateDriveEntry(cacheRoot, body.dir, body) });
  }
  if (req.method === 'POST' && pathname === '/api/drive-cache/delete') {
    const body = await readJson(req);
    const { cacheRoot } = await ensureCacheRoot();
    return json(res, 200, await deleteDriveEntry(cacheRoot, body.dir));
  }
  // 从 zen-fs-config 同步清单批量落地：按条目 dir 原样建目录，不重算序号、已存在跳过。
  if (req.method === 'POST' && pathname === '/api/drive-cache/import') {
    const body = await readJson(req);
    const { codesRoot, cacheRoot } = await ensureCacheRoot();
    const result = await importDriveEntries(cacheRoot, body.entries);
    return json(res, 200, { codesRoot, cacheRoot, ...result });
  }

  // 分片快照：页面重载后只读新增片，靠的就是这一对读写。
  // 快照只是本机加速用的派生数据，读不到一律当没有；写失败也只影响速度，不影响正确性。
  if (req.method === 'GET' && pathname === '/api/shard-cache') {
    const { cacheRoot } = await ensureCacheRoot();
    const root = path.join(cacheRoot, 'shard-snapshots');
    return json(res, 200, { value: await readSnapshot(root, url.searchParams.get('key') || '') });
  }
  if (req.method === 'POST' && pathname === '/api/shard-cache') {
    // 上限按快照的真实量级给（最大目标 8301 条 / 约 4 MiB），不能用 readJson 默认的 64 KiB。
    const body = await readJson(req, SNAPSHOT_MAX_BYTES);
    const { cacheRoot } = await ensureCacheRoot();
    const root = path.join(cacheRoot, 'shard-snapshots');
    if (!body?.key) return json(res, 400, { error: '缺少 key' });
    const result = await writeSnapshot(root, body.key, body.value);
    return json(res, 200, { ok: true, path: result.path });
  }

  // 清单生成：物理扫描只在用户显式点「重新扫描并生成」时触发。
  if (req.method === 'GET' && pathname === '/api/mft/tree') {
    return json(res, 200, await listTreeLevel(url.searchParams.get('path') || ''));
  }
  if (req.method === 'POST' && pathname === '/api/mft/scan') {
    const body = await readJson(req);
    return json(res, 200, await scanPaths(body.paths, {
      recursive: body.recursive !== false,
      sizeFull: body.sizeFull === true,
      timeoutMs: Number(body.timeoutMs) || undefined,
      maxFiles: Number(body.maxFiles) || undefined,
      hash: body.hash === true,
    }));
  }
  if (req.method === 'POST' && pathname === '/api/mft/mtimes') {
    const body = await readJson(req);
    return json(res, 200, { mtimes: await readMtimes(body.paths) });
  }

  // UFS 目录采集：一条 NDJSON 流递归返回目录/文件节点与文件 SHA-256。
  // 只接受本会话已打开过的目录，避免把任意路径的哈希变成远程探测接口。
  if (req.method === 'POST' && pathname === '/api/ufs/scan') {
    const body = await readJson(req);
    return await streamUfsScan(req, res, body.path, {
      maxDepth: Number(body.maxDepth) || undefined,
      // hash:false 只采目录树与体积；hash 留给发布阶段按需补算。
      hash: body.hash !== false,
    });
  }
  if (req.method === 'POST' && pathname === '/api/ufs/hash') {
    const body = await readJson(req);
    return json(res, 200, await hashLocalFile(body.path, { hash: body.hash !== false }));
  }
  // UFS public 发布：只写已登记网盘的缓存目录，逐文件返回结果。
  if (req.method === 'POST' && pathname === '/api/ufs/publish') {
    const body = await readJson(req, BATCH_JSON_LIMIT);
    return json(res, 200, await publishFiles(body));
  }

  // 分层搬运：一次只搬一个文件，由看板上的按钮逐条触发（不自动跑、不删源）。
  if (req.method === 'POST' && pathname === '/api/tier/copy') {
    const body = await readJson(req);
    return json(res, 200, await copyInto(body));
  }
  // 目录级搬运：同一目录同一目标层的一批文件一次请求，服务端仍逐文件校验（hash/越界/幂等）。
  if (req.method === 'POST' && pathname === '/api/tier/copy-batch') {
    const body = await readJson(req, BATCH_JSON_LIMIT);
    return json(res, 200, await copyMany(body));
  }
  // 配置模板：生成草稿配置时用，只读仓库里的那份，不让浏览器凭空造规则。
  if (req.method === 'GET' && pathname === '/api/tier/config-template') {
    const file = path.join(ROOT_DIR, 'configs', 'tier-config.template.json');
    const text = await fs.readFile(file, 'utf8');
    return json(res, 200, JSON.parse(text));
  }

  // WebDAV 远端上传：预检额度与执行上传分开，前端确认框先显示预计流量。
  if (req.method === 'POST' && pathname === '/api/drive/webdav/quota') {
    const body = await readJson(req);
    return json(res, 200, await checkWebdavQuota(body));
  }
  // 只校验凭据（条目存在、密码非空、服务端认证通过），不上传；发布前预检用它。
  if (req.method === 'POST' && pathname === '/api/drive/webdav/credential') {
    const body = await readJson(req);
    return json(res, 200, await checkWebdavCredential(body));
  }
  if (req.method === 'POST' && pathname === '/api/drive/webdav/probe') {
    const body = await readJson(req, BATCH_JSON_LIMIT);
    return json(res, 200, await probeWebdav(body));
  }
  if (req.method === 'POST' && pathname === '/api/drive/webdav/upload') {
    const body = await readJson(req, BATCH_JSON_LIMIT);
    return json(res, 200, await uploadWebdav(body));
  }

  // UFS 本地状态批量探测：只 stat 路径，不列目录；UFS 年份页一次请求拿全部标记。
  if (req.method === 'POST' && pathname === '/api/local/state') {
    const body = await readJson(req);
    return json(res, 200, await statLocalPaths(body.paths));
  }

  // 目录体积长任务：启动立即返回 jobId，进度走 NDJSON 长连接。
  if (req.method === 'POST' && pathname === '/api/scan/jobs') {
    const body = await readJson(req);
    const result = await startScanJob(body.paths, {
      refresh: body.refresh === true,
      exactSize: body.exactSize === true,
      timeoutMs: Number(body.timeoutMs) || 0,
      maxDepth: Number(body.maxDepth) || undefined,
    });
    return json(res, 202, result);
  }
  if (req.method === 'GET' && pathname.startsWith('/api/scan/jobs/')) {
    const match = /^\/api\/scan\/jobs\/([^/]+)(?:\/(stream))?$/.exec(pathname);
    if (!match) throw new HttpError(404, 'unknown scan job api');
    const jobId = decodeURIComponent(match[1]);
    if (match[2] === 'stream') return await streamScanJob(req, res, jobId, url);
    return json(res, 200, scanJobStatus(jobId));
  }
  if (req.method === 'POST' && /^\/api\/scan\/jobs\/[^/]+\/cancel$/.test(pathname)) {
    const jobId = decodeURIComponent(pathname.split('/')[4] || '');
    return json(res, 200, cancelScanJob(jobId));
  }

  // 写操作：把当前目录的直接子项送进 Windows 回收站（可还原）。
  // permanent:true 是用户在「这块盘没有回收站」确认后的显式永久删除，不进回收站。
  if (req.method === 'POST' && pathname === '/api/trash') {
    const body = await readJson(req);
    return json(res, 200, await trashPaths({
      dir: body.dir,
      paths: body.paths,
      permanent: body.permanent === true,
      // 整棵退役时的收尾：把这棵树里随后要清的目录一起报备，删成功后它们才允许被 rmdir-empty 摘掉。
      rmdirDirs: Array.isArray(body.rmdirDirs) ? body.rmdirDirs : undefined,
    }));
  }

  // 写操作：把镜像落点树里已经空了的目录摘掉（只删空目录，非空一律跳过）。
  // 搬/撤之后留下的空壳靠这个收尾，不动任何文件。
  if (req.method === 'POST' && pathname === '/api/rmdir-empty') {
    const body = await readJson(req);
    return json(res, 200, await rmdirEmptyDirs({ paths: body.paths }));
  }

  // 只调起系统资源管理器（GUI），不读写文件内容、不执行用户提供的命令。
  if (req.method === 'POST' && pathname === '/api/explorer/open') {
    const body = await readJson(req);
    return json(res, 200, await openInExplorer(body));
  }

  if (req.method === 'GET' && pathname === '/api/download') {
    const abs = normalizeLocalPath(url.searchParams.get('path') || '');
    const stat = await fs.stat(abs).catch(() => {
      throw new HttpError(404, 'file not found');
    });
    if (!stat.isFile()) throw new HttpError(400, 'not a file');
    if (stat.size > 256 * 1024 * 1024) throw new HttpError(413, 'file too large to download');
    const buffer = await fs.readFile(abs);
    return sendBuffer(req, res, buffer, {
      contentType: mimeOf(abs),
      attachment: true,
      name: P.basename(abs),
    });
  }

  if (req.method === 'POST' && pathname === '/api/zip/open') {
    const body = await readJson(req);
    const abs = normalizeLocalPath(body.path || '');
    return json(res, 200, await openArchive(abs, {
      password: typeof body.password === 'string' ? body.password : undefined,
      encoding: typeof body.encoding === 'string' ? body.encoding : undefined,
    }));
  }

  if (req.method === 'POST' && pathname === '/api/zip/unlock') {
    const body = await readJson(req);
    try {
      const result = await unlockArchive(body.id, body.password);
      return json(res, 200, result);
    } catch (err) {
      if (err instanceof HttpError && err.status === 401) return json(res, 401, { ok: false, error: err.message });
      throw err;
    }
  }

  if (req.method === 'GET' && pathname === '/api/zip/tree') {
    return json(res, 200, listArchiveEntries(url.searchParams.get('id') || ''));
  }

  if (req.method === 'POST' && pathname === '/api/zip/close') {
    const body = await readJson(req);
    return json(res, 200, { closed: await closeArchive(body.id) });
  }

  if (pathname.startsWith('/api/vault/')) {
    return await handleVault(req, res, url);
  }

  throw new HttpError(404, 'unknown api');
}

async function handleVault(req, res, url) {
  const pathname = url.pathname;
  const body = req.method === 'POST' ? await readJson(req) : {};
  try {
    if (pathname === '/api/vault/create') {
      return json(res, 200, await createVault(body.master, body.name));
    }
    if (pathname === '/api/vault/unlock') {
      return json(res, 200, await unlockVault(body.data, body.master));
    }
    if (pathname === '/api/vault/entries') {
      return json(res, 200, { entries: getEntries(body.sessionId) });
    }
    if (pathname === '/api/vault/password') {
      return json(res, 200, getPassword(body.sessionId, body.entryId));
    }
    if (pathname === '/api/vault/save') {
      return json(res, 200, await saveEntry(body.sessionId, body.entry || {}));
    }
    if (pathname === '/api/vault/add') {
      return json(res, 200, await addEntry(body.sessionId, body.entry || {}));
    }
    if (pathname === '/api/vault/update') {
      return json(res, 200, await updateEntry(body.sessionId, body.entryId, body.entry || {}));
    }
    if (pathname === '/api/vault/delete') {
      return json(res, 200, await deleteEntry(body.sessionId, body.entryId));
    }
    if (pathname === '/api/vault/lock') {
      return json(res, 200, lock(body.sessionId));
    }
    throw new HttpError(404, 'unknown vault api');
  } catch (err) {
    // 主密码错误等统一返回 401，不暴露内部错误细节
    const code = err?.code || err?.message;
    const isAuth = code === 'InvalidKey' || code === 'BadSignature' || err?.status === 401;
    return json(res, isAuth ? 401 : 400, { error: isAuth ? '主密码错误' : (err.message || '请求失败') });
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${HOST}:${PORT}`);
    const pathname = url.pathname;

    // 本机探活端点：不含任何本地信息，仅回环可访问，且豁免访问码（start.bat 用它判断服务已启动）。
    if (req.method === 'GET' && pathname === '/health') {
      if (!isLoopbackRequest(req)) throw new HttpError(404, 'not found');
      return json(res, 200, { ok: true });
    }
    // 访问码放在最外层：连 /thumb /fs /zip 这些不校验 token 的静态资源也要过。
    if (ACCESS_CODE && !basicAuthAccepted(req.headers.authorization, ACCESS_CODE)) {
      return sendAccessChallenge(res);
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      return await serveIndex(res);
    }
    // 版本探测不需要 token：只暴露源码指纹与修订号，没有任何本地文件信息
    if (req.method === 'GET' && pathname === '/version.json') {
      return json(res, 200, await getVersionInfo());
    }
    if (req.method === 'GET' && pathname.startsWith('/vendor/')) {
      return await serveVendor(res, pathname);
    }
    if (req.method === 'GET' && await isWebAsset(pathname)) {
      return await serveStatic(res, pathname);
    }
    if (pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (pathname.startsWith('/thumb/')) return await handleThumb(req, res, url);
    if (pathname.startsWith('/fs/') || pathname.startsWith('/zip/')) {
      const handled = await handleContent(req, res, url);
      if (handled) return;
    }
    throw new HttpError(404, 'not found');
  } catch (err) {
    fail(res, err);
  }
});

server.on('clientError', (err, socket) => {
  socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

function lanUrls() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list || []) {
      if ((item.family === 'IPv4' || item.family === 4) && !item.internal) {
        out.push(`http://${item.address}:${PORT}/`);
      }
    }
  }
  return out;
}

server.listen(PORT, HOST, async () => {
  // 预热：盘表（PowerShell 约 2.6 秒）与卷身份（每盘一次 vol）都提前在后台查好，
  // 首个页面请求的 /api/hostinfo 直接命中缓存，不再等子进程。
  warmDiskTable();
  void getHostInfo().catch(() => {});
  const info = await getVersionInfo().catch(() => null);
  const label = info ? ` v${info.version} (${info.sha})` : '';
  const local = HOST === '127.0.0.1' || HOST === '::1' || HOST === 'localhost';
  console.log(`本地文件浏览器${label}已启动: http://${HOST}:${PORT}/`);
  if (!local) {
    const urls = lanUrls();
    console.log(`局域网访问地址: ${urls.length ? urls.join('  ') : '(未发现局域网 IPv4)'}`);
  }
  if (ACCESS_CODE) {
    console.log('已启用访问码认证（Basic Auth，用户名任意）· 请仅在可信网络使用 · Ctrl+C 停止');
  } else if (local) {
    console.log('浏览 + 删除到回收站 · 仅监听 127.0.0.1 · Ctrl+C 停止');
  } else {
    console.log('警告: 已监听外部地址但未设置 ZIP_BROWSER_ACCESS_CODE，任何能连上的机器都可浏览本机磁盘 · Ctrl+C 停止');
  }
});

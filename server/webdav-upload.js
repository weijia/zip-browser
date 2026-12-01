// WebDAV 上传：把 UFS public 已经落到本机中转站的文件 PUT 到登记的 WebDAV 网盘。
// 凭据只从 KeePass 引用按当前 vault session 现取，不落盘、不写日志。
// 目的路径：<登记 url + remotePath>/public/<年>/<bundleKey>/<rel>。
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { HttpError } from './util.js';
import { readCache, DATA_DIRNAME } from './drive-cache.js';
import { getPassword } from './vault-service.js';
import { validateDestRel } from './ufs-publish.js';
import { billingPeriod, planQuota } from '../web/drive-quota.js';

const LEDGER_FILE = 'upload-ledger.json';
const BACKEND = 'WebDav';
const MAX_FILES = 200;
const TIMEOUT_MS = 60_000;
const CONCURRENCY = 3;

function trimSlash(value) {
  return String(value || '').replace(/[\\/]+$/, '');
}

/** 远端根：url 已经带上的路径不重复拼；remotePath 指到 public 时也不再重复一层。 */
export function remoteRoot(entry) {
  const base = trimSlash(entry?.url);
  if (!base || !/^https?:\/\//i.test(base)) throw new HttpError(400, 'WebDAV 服务地址未填写或无效');
  let remote = String(entry?.remotePath || '').trim().replace(/\\/g, '/');
  if (remote && !remote.startsWith('/')) remote = `/${remote}`;
  remote = trimSlash(remote);
  try {
    const parsed = new URL(base);
    const basePath = trimSlash(parsed.pathname);
    if (!remote || basePath === remote || basePath.endsWith(`${remote}/`) || basePath.endsWith(remote)) return base;
    if (remote === '/public' && basePath.endsWith('/public')) return base;
    return `${base}${remote}`;
  } catch {
    throw new HttpError(400, 'WebDAV 服务地址无效');
  }
}

function encodeRel(rel) {
  return String(rel).split('/').filter(Boolean).map((part) => encodeURIComponent(part)).join('/');
}

export function remoteFileUrl(entry, destRel) {
  const root = remoteRoot(entry);
  const clean = String(destRel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const basePath = trimSlash(new URL(root).pathname);
  const prefix = basePath.endsWith('/public') ? '' : '/public';
  return `${root}${prefix}/${encodeRel(clean)}`;
}

async function getTarget(target, options = {}) {
  const cache = typeof options.readCache === 'function' ? await options.readCache() : await readCache();
  const entry = cache.entries.find((item) => item.dir === target);
  if (!entry) throw new HttpError(404, '网盘未登记');
  if (entry.backend !== BACKEND) throw new HttpError(400, '该网盘不是 WebDAV 后端');
  if (!entry.url || !entry.username || !entry.keepassId) {
    throw new HttpError(400, '请先在网盘登记里补全 URL、账号和密码库条目引用');
  }
  return {
    entry,
    cacheRoot: cache.cacheRoot,
    dataDir: path.join(cache.cacheRoot, target, DATA_DIRNAME),
  };
}

function basicAuth(sessionId, entry, options = {}) {
  const hit = typeof options.getPassword === 'function'
    ? options.getPassword(entry.keepassId)
    : getPassword(sessionId, entry.keepassId);
  const password = typeof hit === 'string' ? hit : String(hit?.password || '');
  return `Basic ${Buffer.from(`${entry.username}:${password}`).toString('base64')}`;
}

async function dav(url, method, headers, bodyFactory) {
  const send = () => fetch(url, {
    method,
    headers,
    body: bodyFactory ? bodyFactory() : undefined,
    duplex: bodyFactory ? 'half' : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch((err) => ({ retryable: true, status: 0, error: err }));
  let response = await send();
  for (let attempt = 0; attempt < 2 && (response.status === 429 || response.status >= 500 || response.retryable); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
    response = await send();
  }
  if (response.retryable) throw new Error(`WebDAV 请求失败：${response.error?.message || '网络错误'}`);
  return response;
}

async function ensureDirs(root, dirs, headers) {
  const made = new Set();
  const sorted = [...new Set(dirs)].sort((a, b) => a.length - b.length);
  for (const dir of sorted) {
    if (!dir || made.has(dir)) continue;
    const url = `${root}/${encodeRel(dir)}`;
    const response = await dav(url, 'MKCOL', headers);
    // 405/409 = 目录已存在（不同服务端实现不同），409 也可能是父目录尚未建好，按下一轮顺序继续。
    if (!response.ok && ![405, 409].includes(response.status)) {
      throw new HttpError(502, `创建远端目录失败（${response.status}）：${dir}`);
    }
    made.add(dir);
  }
}

async function remoteSize(url, headers, localSize) {
  let response = await dav(url, 'HEAD', headers);
  if (response.status === 405) {
    response = await dav(url, 'PROPFIND', { ...headers, Depth: '0' }, () =>
      '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getcontentlength/></d:prop></d:propfind>');
  }
  if (response.status === 404) return null;
  if (!response.ok) return null;
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length === localSize) return localSize;
  if (response.status === 207) {
    const xml = await response.text();
    const match = /<d:getcontentlength>\s*(\d+)\s*<\/d:getcontentlength>/i.exec(xml);
    if (match && Number(match[1]) === localSize) return localSize;
  }
  return null;
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => run()));
  return results;
}

async function readLedger(dir, periodKey) {
  try {
    const doc = JSON.parse(await fs.readFile(path.join(dir, LEDGER_FILE), 'utf8'));
    const row = doc?.periods?.[periodKey];
    return Number(row?.uploadedBytes) || 0;
  } catch {
    return 0;
  }
}

async function addLedger(dir, periodKey, bytes) {
  if (!bytes) return;
  const file = path.join(dir, LEDGER_FILE);
  let doc = {};
  try { doc = JSON.parse(await fs.readFile(file, 'utf8')); } catch { /* 首次新建 */ }
  const periods = doc && typeof doc.periods === 'object' && doc.periods ? doc.periods : {};
  const row = periods[periodKey] || {};
  periods[periodKey] = {
    ...row,
    uploadedBytes: (Number(row.uploadedBytes) || 0) + bytes,
    updatedAt: Date.now(),
  };
  await fs.mkdir(dir, { recursive: true });
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify({ v: 1, periods }, null, 2));
  await fs.rename(tmp, file);
}

/** 预检：返回本账期剩余额度、已用流量和本次预估是否允许。 */
export async function checkWebdavQuota(body, options = {}) {
  const { entry, dataDir } = await getTarget(String(body?.target || ''), options);
  const estimatedBytes = Math.max(0, Number(body?.estimatedBytes) || 0);
  const period = billingPeriod(entry.quotaResetDay, Date.now());
  const usedBytes = await readLedger(dataDir, period.key);
  const plan = planQuota({
    upRemaining: entry.upRemaining,
    resetDay: entry.quotaResetDay,
    usedBytes,
    estimatedBytes,
  });
  return { target: entry.dir, period: period.key, ...plan };
}

/** 执行上传：文件必须已经 Publish 到本机中转站，逐文件结果隔离。 */
export async function uploadWebdav(body, options = {}) {
  const target = String(body?.target || '').trim();
  const files = Array.isArray(body?.files) ? body.files : [];
  if (!files.length) throw new HttpError(400, '没有待上传文件');
  if (files.length > MAX_FILES) throw new HttpError(400, `单次最多上传 ${MAX_FILES} 个文件`);
  const sessionId = String(body?.vaultSessionId || '');
  if (!sessionId) throw new HttpError(401, '请先解锁密码库再上传');

  const { entry, dataDir } = await getTarget(target, options);
  const prepared = files.map((item) => {
    const bundleId = String(item?.bundleId || '');
    const year = String(item?.year || '');
    const destRel = String(item?.destRel || '');
    const rel = validateDestRel(destRel, bundleId, year);
    const parts = destRel.split('/').filter(Boolean);
    return {
      key: String(item?.key || `${bundleId}|${rel.join('/')}|${target}`),
      destRel,
      rel,
      localPath: path.join(dataDir, 'public', parts[0], parts[1], ...rel),
      remoteUrl: remoteFileUrl(entry, destRel),
      size: Number(item?.size) || 0,
    };
  });

  const estimates = await Promise.all(prepared.map(async (item) => {
    try { return (await fs.stat(item.localPath)).size; } catch { return 0; }
  }));
  const estimatedBytes = estimates.reduce((sum, size) => sum + size, 0);
  const quota = await checkWebdavQuota({ target, estimatedBytes }, options);
  if (!quota.allowed) throw new HttpError(409, quota.reason);

  const headers = { Authorization: basicAuth(sessionId, entry, options) };
  const root = remoteRoot(entry);
  const prefix = trimSlash(new URL(root).pathname).endsWith('/public') ? '' : 'public/';
  const dirs = prepared.flatMap((item) => {
    const chain = item.destRel.split('/').filter(Boolean).slice(0, -1);
    return chain.map((_, index) => `${prefix}${chain.slice(0, index + 1).join('/')}`);
  });
  await ensureDirs(root, dirs, headers);

  const uploaded = await mapLimit(prepared, CONCURRENCY, async (item) => {
    try {
      const stat = await fs.stat(item.localPath);
      const existing = await remoteSize(item.remoteUrl, headers, stat.size);
      if (existing === stat.size) {
        return { key: item.key, action: 'skipped', bytes: 0, remoteUrl: item.remoteUrl, reason: '远端已存在同大小文件' };
      }
      const put = await dav(item.remoteUrl, 'PUT', {
        ...headers,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(stat.size),
      }, () => createReadStream(item.localPath));
      if (!put.ok) throw new Error(`HTTP ${put.status}`);
      await put.arrayBuffer().catch(() => {});
      return { key: item.key, action: 'uploaded', bytes: stat.size, remoteUrl: item.remoteUrl };
    } catch (err) {
      return { key: item.key, action: 'failed', bytes: 0, remoteUrl: item.remoteUrl, reason: String(err?.message || err) };
    }
  });

  const bytes = uploaded.reduce((sum, item) => sum + (item.action === 'uploaded' ? item.bytes : 0), 0);
  await addLedger(dataDir, quota.period, bytes);
  return { target, results: uploaded, quota, bytes, period: quota.period };
}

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
import {
  billingPeriod, planQuota, selectWithinBudget, formatBytes,
} from '../web/drive-quota.js';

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

/**
 * 请求体里带的登记覆盖项。
 * 权威是数据组 `/drive-registry.json`（浏览器端能读，服务端读不到）；
 * 本机 info.json 只是缓存，缺字段时才回落到它。
 */
function inlineEntryOf(body, target) {
  const raw = body?.entry;
  if (!raw || typeof raw !== 'object') return null;
  const pick = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);
  const out = {};
  for (const key of [
    'backend', 'label', 'url', 'username', 'keepassId', 'remotePath',
    'upQuota', 'downQuota', 'upRemaining',
  ]) {
    const value = pick(raw[key]);
    if (value) out[key] = value;
  }
  if (Number.isInteger(raw.quotaResetDay)) out.quotaResetDay = raw.quotaResetDay;
  return Object.keys(out).length ? { dir: target, ...out } : null;
}

async function getTarget(target, options = {}, body = {}) {
  const cache = typeof options.readCache === 'function' ? await options.readCache() : await readCache();
  const cached = cache.entries.find((item) => item.dir === target) || null;
  const inline = inlineEntryOf(body, target);
  const entry = inline ? { ...(cached || {}), ...inline, dir: target } : cached;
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
  return `Basic ${Buffer.from(`${entry.username}:${resolvePassword(entry, sessionId, options)}`).toString('base64')}`;
}

/**
 * 从密码库现取目标网盘的密码。
 *
 * 这里失败必须说清「是凭据的问题、去改哪个网盘」，不能让它冒成一句
 * 「条目不存在」——那会被上层包成「远端探测失败」，看起来像文件或远端出错。
 */
function resolvePassword(entry, sessionId, options = {}) {
  let hit;
  try {
    hit = typeof options.getPassword === 'function'
      ? options.getPassword(entry.keepassId)
      : getPassword(sessionId, entry.keepassId);
  } catch (err) {
    const raw = String(err?.message || err);
    const missing = raw === '条目不存在' || /not found/i.test(raw);
    const dir = entry.dir || '该网盘';
    if (missing) {
      throw new HttpError(
        409,
        `凭据失效：密码库里找不到 ${dir} 引用的条目（keepassId ${entry.keepassId || '(空)'}）。`
        + `请打开「网盘信息 → ${dir} → 编辑」，重新选择密码库条目后保存。`,
        'VAULT_ENTRY_MISSING',
      );
    }
    throw new HttpError(409, `凭据读取失败（${dir}）：${raw}`, 'VAULT_ENTRY_ERROR');
  }
  const password = typeof hit === 'string' ? hit : String(hit?.password || '');
  if (!password) {
    throw new HttpError(
      409,
      `凭据不完整：${entry.dir || '该网盘'} 引用的密码库条目 ${entry.keepassId || '(空)'} 没有密码。`
      + `请打开「网盘信息 → ${entry.dir || '该网盘'} → 编辑」补上密码后保存。`,
      'VAULT_ENTRY_EMPTY',
    );
  }
  return password;
}

/**
 * 只校验凭据，不上传：确认「条目存在 + 密码非空 + URL/账号/密码能过服务端认证」。
 * 发布前的预检走它，凭据没配好就在这一步停住，不要把每个文件都标成失败。
 */
export async function checkWebdavCredential(body, options = {}) {
  const target = String(body?.target || '').trim();
  const sessionId = String(body?.vaultSessionId || '');
  if (!sessionId) throw new HttpError(401, '请先解锁密码库再检查网盘凭据');
  const { entry } = await getTarget(target, options, body);
  const auth = basicAuth(sessionId, entry, options);
  if (!String(entry.url || '').trim()) {
    throw new HttpError(400, `${entry.dir || target} 没填 WebDAV 地址，请在「网盘信息 → ${entry.dir || target} → 编辑」补上`, 'DRIVE_URL_MISSING');
  }
  const response = await dav(String(entry.url || '').replace(/\/+$/, '') + '/', 'PROPFIND', {
    Authorization: auth,
    Depth: '0',
  }, () => '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>', [0]);
  if (!response || !response.status) {
    throw new HttpError(502, `连不上 ${entry.dir || target}（${entry.url || '地址为空'}），请检查网络或地址`, 'REMOTE_UNREACHABLE');
  }
  if (response.status === 401 || response.status === 403) {
    throw new HttpError(
      401,
      `${entry.dir || target} 拒绝了这个账号密码（HTTP ${response.status}）：密码库条目里的密码可能已过期。`
      + `请打开「网盘信息 → ${entry.dir || target} → 编辑」更新后保存。`,
      'VAULT_PASSWORD_REJECTED',
    );
  }
  if (response.status >= 500) {
    throw new HttpError(502, `${entry.dir || target} 暂时不可用（HTTP ${response.status}），稍后重试`, 'REMOTE_UNAVAILABLE');
  }
  // 404/405 只说明这个地址不支持 PROPFIND，认证本身已经过了，不当作失败。
  return { ok: true, target: entry.dir || target, status: response.status };
}

// 坚果云对短时间内的连续建目录/上传会限流返回 503。写请求用较长的指数退避给它恢复窗口；
// PUT 的 bodyFactory 每次重试都重新创建流，重试是安全的。
const DAV_RETRY_DELAYS = [400, 1000, 2500, 5000, 8000];

async function dav(url, method, headers, bodyFactory, delays = DAV_RETRY_DELAYS) {
  const send = () => fetch(url, {
    method,
    headers,
    body: bodyFactory ? bodyFactory() : undefined,
    duplex: bodyFactory ? 'half' : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch((err) => ({ retryable: true, status: 0, error: err }));
  let response = await send();
  for (const delay of delays) {
    if (!(response.status === 429 || response.status >= 500 || response.retryable)) break;
    await new Promise((resolve) => setTimeout(resolve, delay));
    response = await send();
  }
  if (response.retryable) throw new Error(`WebDAV 请求失败：${response.error?.message || '网络错误'}`);
  return response;
}

/**
 * 目录是否已存在：PROPFIND Depth:0 → 207 存在、404 不存在；
 * 405/501（服务端不支持）或限流未恢复时返回 null，让调用方回退到 MKCOL 判定。
 * 探测用短退避，避免服务端持续 503 时每个目录都卡很久。
 */
async function remoteDirExists(url, headers) {
  const response = await dav(url, 'PROPFIND', { ...headers, Depth: '0' }, () =>
    '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>',
    [200, 600]);
  if (response.status === 404) return false;
  if (response.status === 207) return true;
  return null;
}

async function ensureDirs(root, dirs, headers) {
  const made = new Set();
  const sorted = [...new Set(dirs)].sort((a, b) => a.length - b.length);
  for (const dir of sorted) {
    if (!dir || made.has(dir)) continue;
    const url = `${root}/${encodeRel(dir)}`;
    // 坚果云对已存在的目录再发 MKCOL 会限流返回 503；先探测，存在就跳过。
    const exists = await remoteDirExists(url, headers);
    if (exists === true) {
      made.add(dir);
      continue;
    }
    const response = await dav(url, 'MKCOL', headers);
    // 405/409 = 目录已存在（不同服务端实现不同），409 也可能是父目录尚未建好，按下一轮顺序继续。
    if (!response.ok && ![405, 409].includes(response.status)) {
      throw new HttpError(502, `创建远端目录失败（${response.status}）：${dir}`);
    }
    made.add(dir);
  }
}


/**
 * 远端单文件状态：存在性 + 长度 + ETag。HEAD 不被支持时退到 PROPFIND Depth:0。
 * 只用探测，不写任何东西。
 */
export async function remoteStat(url, headers) {
  let response = await dav(url, 'HEAD', headers);
  if (response.status === 404) return { exists: false, size: null, etag: '' };
  if (response.status === 405 || response.status === 501) {
    response = await dav(url, 'PROPFIND', { ...headers, Depth: '0' }, () =>
      '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop>'
      + '<d:getcontentlength/><d:getetag/></d:prop></d:propfind>');
    if (response.status === 404) return { exists: false, size: null, etag: '' };
    if (!response.ok) return { exists: false, size: null, etag: '', error: `HTTP ${response.status}` };
    const xml = await response.text();
    const length = /<d:getcontentlength>\s*(\d+)\s*<\/d:getcontentlength>/i.exec(xml);
    const etag = /<d:getetag>\s*([^<]*)\s*<\/d:getetag>/i.exec(xml);
    return { exists: true, size: length ? Number(length[1]) : null, etag: etag ? etag[1].trim() : '' };
  }
  if (!response.ok) return { exists: false, size: null, etag: '', error: `HTTP ${response.status}` };
  const length = Number(response.headers.get('content-length'));
  return {
    exists: true,
    size: Number.isFinite(length) ? length : null,
    etag: String(response.headers.get('etag') || ''),
  };
}

/** 把请求里的文件列表整理成带本地路径与远端 URL 的条目；形状不合法整批拒绝。 */
function prepareItems(files, entry, dataDir, target) {
  return files.map((item) => {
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
      // 同一个文件换了内容：发布器会带这个标记，允许覆盖这一步的旧副本。
      overwrite: item?.overwrite === true,
    };
  });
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
  const { entry, dataDir } = await getTarget(String(body?.target || ''), options, body);
  const estimatedBytes = Math.max(0, Number(body?.estimatedBytes) || 0);
  const period = billingPeriod(entry.quotaResetDay, Date.now());
  const usedBytes = await readLedger(dataDir, period.key);
  const plan = planQuota({
    upRemaining: entry.upRemaining,
    upQuota: entry.upQuota,
    resetDay: entry.quotaResetDay,
    usedBytes,
    estimatedBytes,
  });
  return { target: entry.dir, period: period.key, ...plan };
}

/**
 * 远端三态预检：只探测，不上传。
 * 发布器拿它和本地副本记录比对，决定「写 / 跳过 / 冲突」。
 */
export async function probeWebdav(body, options = {}) {
  const target = String(body?.target || '').trim();
  const files = Array.isArray(body?.files) ? body.files : [];
  if (!files.length) throw new HttpError(400, '没有待探测文件');
  if (files.length > MAX_FILES) throw new HttpError(400, `单次最多探测 ${MAX_FILES} 个文件`);
  const sessionId = String(body?.vaultSessionId || '');
  if (!sessionId) throw new HttpError(401, '请先解锁密码库再探测远端');

  const { entry, dataDir } = await getTarget(target, options, body);
  const prepared = prepareItems(files, entry, dataDir, target);
  const headers = { Authorization: basicAuth(sessionId, entry, options) };
  const results = await mapLimit(prepared, CONCURRENCY, async (item) => {
    try {
      const stat = await remoteStat(item.remoteUrl, headers);
      return {
        key: item.key,
        destRel: item.destRel,
        exists: Boolean(stat.exists),
        remoteSize: Number.isFinite(stat.size) ? stat.size : null,
        etag: stat.etag || '',
        reason: stat.error || '',
      };
    } catch (err) {
      return { key: item.key, destRel: item.destRel, exists: null, remoteSize: null, etag: '', reason: String(err?.message || err) };
    }
  });
  return { target, results };
}

/**
 * 执行上传：文件必须已经 Publish 到本机中转站，逐文件结果隔离。
 * 远端路径只写一次：已存在就绝不 PUT——同大小记 skipped，不同大小记 conflict。
 * allowPartial=true 时只上传装得下的整文件，装不下的记 deferred 顺延；绝不切分单个文件。
 */
export async function uploadWebdav(body, options = {}) {
  const target = String(body?.target || '').trim();
  const files = Array.isArray(body?.files) ? body.files : [];
  if (!files.length) throw new HttpError(400, '没有待上传文件');
  if (files.length > MAX_FILES) throw new HttpError(400, `单次最多上传 ${MAX_FILES} 个文件`);
  const sessionId = String(body?.vaultSessionId || '');
  if (!sessionId) throw new HttpError(401, '请先解锁密码库再上传');
  const allowPartial = body?.allowPartial === true;

  const { entry, dataDir } = await getTarget(target, options, body);
  const prepared = prepareItems(files, entry, dataDir, target);

  // 中转站现在「上传完就删」，所以文件不在是常态：可能上一次已经传完并清理了。
  // 这里把「在不在」和「多大」分开记，下面探测时按远端状态决定是 skipped 还是失败。
  const staged = await Promise.all(prepared.map(async (item) => {
    try {
      const stat = await fs.stat(item.localPath);
      return { size: stat.size, present: true };
    } catch {
      return { size: 0, present: false };
    }
  }));
  const estimates = staged.map((row) => row.size);
  const estimatedBytes = estimates.reduce((sum, size) => sum + size, 0);
  const quota = await checkWebdavQuota({ target, estimatedBytes, entry: body?.entry }, options);
  // 非 partial 保持原行为：超额度整批拒绝。partial 交给下面的挑文件逻辑。
  if (!quota.allowed && !allowPartial) throw new HttpError(409, quota.reason);

  const headers = { Authorization: basicAuth(sessionId, entry, options) };

  // 1) 先探测三态（不写任何东西）：远端已存在的不占额度，冲突的也不写。
  const probed = await mapLimit(prepared, CONCURRENCY, async (item, index) => {
    const size = estimates[index] || 0;
    const present = staged[index].present;
    try {
      const stat = await remoteStat(item.remoteUrl, headers);
      if (stat.error && /^HTTP (401|403)$/.test(stat.error)) {
        throw new HttpError(401, 'WebDAV 认证失败，请检查网盘登记的应用密码');
      }
      // 中转站没有这个文件：要么上一轮传完被清掉了，要么根本没 publish。
      // 远端在 → 就是前者，按已上传处理；远端不在 → 如实报错，让调用方重新 publish。
      if (!present) {
        if (stat.exists) {
          return {
            item, size: stat.size ?? 0,
            action: 'skipped',
            result: {
              key: item.key, action: 'skipped', bytes: 0, remoteUrl: item.remoteUrl,
              reason: '中转站已清理，远端已有该文件',
            },
          };
        }
        return {
          item, size: 0,
          action: 'failed',
          result: {
            key: item.key, action: 'failed', bytes: 0, remoteUrl: item.remoteUrl,
            reason: '中转站没有这个文件，请重新发布后再上传',
          },
        };
      }
      if (!stat.exists) return { item, size, need: true };
      // 内容已更新：沿用探测到的 ETag 做前置条件，只覆盖「还是刚才那份」的旧副本。
      if (item.overwrite) return { item, size, need: true, etag: stat.etag || '', overwritten: true };
      if (stat.size === size) {
        return { item, size, action: 'skipped', result: { key: item.key, action: 'skipped', bytes: 0, remoteUrl: item.remoteUrl, reason: '远端已存在同大小文件' } };
      }
      return {
        item, size,
        action: 'conflict',
        result: {
          key: item.key, action: 'conflict', bytes: 0, remoteUrl: item.remoteUrl,
          reason: `远端已有不同大小的文件（远端 ${stat.size ?? '未知'} / 本地 ${size}），拒绝覆盖`,
        },
      };
    } catch (err) {
      if (err instanceof HttpError) throw err;
      return { item, size, need: true, probeError: String(err?.message || err) };
    }
  });

  // 用本地实测字节数填 size，不信任请求里可能缺/虚报的 size。
  const need = probed.filter((row) => row.need).map((row) => ({ ...row.item, size: row.size, ifMatch: row.etag || '' }));
  const needBytes = need.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
  // 额度以真正需要上传的字节数重算：已 skipped 的不该吃掉保底余额。
  const spendQuota = allowPartial
    ? await checkWebdavQuota({ target, estimatedBytes: needBytes }, options)
    : quota;
  const pick = allowPartial
    ? selectWithinBudget(need, spendQuota.known ? spendQuota.spendableBytes : null)
    : { selected: need, deferred: [], bytes: needBytes, known: spendQuota.known };
  const accepted = new Set(pick.selected.map((item) => item.key));
  const deferredRows = pick.deferred.map((item) => ({
    item,
    result: {
      key: item.key,
      action: 'deferred',
      bytes: 0,
      remoteUrl: item.remoteUrl,
      reason: spendQuota.known
        ? `本期可用只剩 ${formatBytes(spendQuota.spendableBytes)}（含 ${formatBytes(spendQuota.reserveBytes)} 保底），顺延到下个账期`
        : '本期上行额度未知，顺延到下个账期',
    },
  }));

  // 2) 只为真正要写的文件建目录链（含 public 自身）。
  const acceptedItems = probed
    .filter((row) => row.need && accepted.has(row.item.key))
    .map((row) => row.item);
  const root = remoteRoot(entry);
  const prefix = trimSlash(new URL(root).pathname).endsWith('/public') ? '' : 'public/';
  const baseChain = prefix ? prefix.split('/').filter(Boolean) : [];
  const dirs = acceptedItems.flatMap((item) => {
    const chain = [...baseChain, ...item.destRel.split('/').filter(Boolean).slice(0, -1)];
    return chain.map((_, index) => chain.slice(0, index + 1).join('/'));
  });
  if (acceptedItems.length) await ensureDirs(root, dirs, headers);

  // 3) PUT 整文件；If-None-Match: * 兜底探测与写入之间的竞态。
  const uploadedRows = acceptedItems.length
    ? await mapLimit(acceptedItems, CONCURRENCY, async (item) => {
      try {
        const stat = await fs.stat(item.localPath);
        const put = await dav(item.remoteUrl, 'PUT', {
          ...headers,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(stat.size),
          // 新文件用 If-None-Match 抢独占；覆盖旧副本用 If-Match 锁住刚才探测到的那一份
          // （服务端不给 ETag 时就只能不带前置条件，直接覆盖）。
          ...(item.overwrite
            ? (item.ifMatch ? { 'If-Match': item.ifMatch } : {})
            : { 'If-None-Match': '*' }),
        }, () => createReadStream(item.localPath));
        if (put.status === 412) {
          return { item, result: { key: item.key, action: 'conflict', bytes: 0, remoteUrl: item.remoteUrl, reason: '远端路径在写入前已被占用，拒绝覆盖' } };
        }
        if (!put.ok) throw new Error(`HTTP ${put.status}`);
        await put.arrayBuffer().catch(() => {});
        return { item, result: { key: item.key, action: 'uploaded', bytes: stat.size, remoteUrl: item.remoteUrl } };
      } catch (err) {
        return { item, result: { key: item.key, action: 'failed', bytes: 0, remoteUrl: item.remoteUrl, reason: String(err?.message || err) } };
      }
    })
    : [];

  // 4) 按原始请求顺序拼回，调用方不必自己对齐。
  const byKey = new Map();
  for (const row of probed) if (row.result) byKey.set(row.item.key, row.result);
  for (const row of deferredRows) byKey.set(row.item.key, row.result);
  for (const row of uploadedRows) byKey.set(row.item.key, row.result);
  const results = prepared.map((item) => byKey.get(item.key)).filter(Boolean);

  const bytes = uploadedRows.reduce((sum, row) => sum + (row.result.action === 'uploaded' ? row.result.bytes : 0), 0);
  await addLedger(dataDir, spendQuota.period, bytes);

  // 5) 中转站用完即删：数据已经在远端了，本地这条留着只有一个后果——它多半是
  //    publish 时 fs.link() 出来的硬链接，和源文件共享同一个 inode。于是「退役原版」
  //    只是把 5 个名字减到 4 个，一个字节都释放不出来。
  //    只删确认已经在远端的（uploaded / skipped）；conflict、failed、deferred 保留，
  //    它们还要重试，删了就得重新 publish。
  const doneKeys = new Set();
  for (const row of uploadedRows) if (row.result.action === 'uploaded') doneKeys.add(row.item.key);
  for (const row of probed) if (row.action === 'skipped') doneKeys.add(row.item.key);
  let droppedStaging = 0;
  for (const item of prepared) {
    if (!doneKeys.has(item.key)) continue;
    try {
      await fs.unlink(item.localPath);
      droppedStaging += 1;
    } catch (err) {
      // ENOENT：上一轮已经删过，或并发上传的另一次请求删掉了，都不算错。
      if (String(err?.code || '') !== 'ENOENT') {
        // 删不掉不影响本次上传结果（远端已经写完），只是中转站会残留，留给清理脚本。
        item.keepReason = String(err?.message || err);
      }
    }
  }

  return {
    target, results, quota: spendQuota, bytes, period: spendQuota.period,
    skippedCount: probed.filter((row) => row.action === 'skipped').length,
    deferredCount: deferredRows.length,
    deferredBytes: pick.deferred.reduce((sum, item) => sum + (Number(item.size) || 0), 0),
    droppedStaging,
  };
}


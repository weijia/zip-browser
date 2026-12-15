// UFS public 标签文件 → public_target 网盘中转站的发布流程。
// 只由显式按钮/命令触发；模块内没有定时器、没有后台轮询。

import {
  listBundleYears,
  listBundles,
  readBundle,
} from './ufs-store.js';
import { formatBytes } from './drive-quota.js';
import { getConnectedFs, fetchLocalHostInfo } from './manifest-sync.js';
import { letterMapFromVolumes, describeMissingVolumes } from './volume-letters.js';
import {
  listShards,
  appendShard,
  readUfsTags,
  readNetDriveTags,
  setNetDriveTag,
  safeKey,
  stamp,
} from './tags-sharded.js';
import {
  appendCopyRecords,
  buildCopyIndex,
  bundleKeyFor,
  makeCopyRecord,
  normalizeHash,
  readCopyRecords,
  verdictAtRemote,
} from './copy-store.js';
import { fileKeyFromSource } from './file-key.js';
import { PUBLIC_TAG as PUBLIC_TAG_NAME, PUBLIC_TARGET_TAG } from './tags/constants.js';

// 模块可能被 Node 测试直接导入，顶层不假设 window 存在。
const ZB_HOST = (typeof window !== 'undefined' && window.ZB_HOST) || {};
const BASE = String(ZB_HOST.basePath || '').replace(/\/+$/, '');
const AUTH_MODE = ZB_HOST.auth === 'bearer';
const PUBLIC_TAG = PUBLIC_TAG_NAME;
const TARGET_TAG = PUBLIC_TARGET_TAG;

/** 服务端约定的凭据类错误码：这些原因要直接呈现「怎么去修」，不要归到远端故障。 */
const VaultIssueCodes = new Set([
  'VAULT_ENTRY_MISSING',
  'VAULT_ENTRY_EMPTY',
  'VAULT_ENTRY_ERROR',
  'VAULT_PASSWORD_REJECTED',
]);
// 服务端对授权和发布都有 500 条/次的限制；按批切分，避免大批次被 413/400 拒绝。
const BATCH_CHUNK = 500;

export function chunked(values) {
  return chunkBy(values, BATCH_CHUNK);
}
export function chunkBy(values, size) {
  const step = Math.max(1, Number(size) || BATCH_CHUNK);
  const out = [];
  for (let i = 0; i < values.length; i += step) out.push(values.slice(i, i + step));
  return out;
}
const isWebDav = (target) => String(target?.backend || '') === 'WebDav';

/**
 * 读数据组里的网盘登记，按 dir 建索引。
 * 只取上传需要的连接参数：服务端的本机 info.json 只是缓存，可能滞后或是空的。
 */
async function readRegistryConfig(connected) {
  const fp = connected?.fp;
  if (!fp || typeof fp.readFile !== 'function') return new Map();
  try {
    const raw = await fp.readFile('/drive-registry.json', 'utf8');
    const text = typeof raw === 'string' ? raw : await raw?.text?.();
    const doc = JSON.parse(String(text || '{}'));
    const list = Array.isArray(doc?.entries) ? doc.entries : [];
    const map = new Map();
    for (const entry of list) {
      const dir = String(entry?.dir || '');
      if (!dir) continue;
      map.set(dir, {
        id: typeof entry.id === 'string' ? entry.id : null,
        backend: entry.backend || '',
        label: entry.label ?? null,
        url: entry.url ?? null,
        username: entry.username ?? null,
        remotePath: entry.remotePath ?? null,
        keepassId: entry.keepassId ?? null,
        upQuota: entry.upQuota ?? null,
        downQuota: entry.downQuota ?? null,
        upRemaining: entry.upRemaining ?? null,
        quotaResetDay: Number.isInteger(entry.quotaResetDay) ? entry.quotaResetDay : null,
      });
    }
    return map;
  } catch {
    return new Map();
  }
}

function apiUrl(url) {
  const value = String(url || '');
  if (/^https?:/i.test(value)) return value;
  if (value.startsWith('/') && BASE && !value.startsWith(`${BASE}/`)) return `${BASE}${value}`;
  return value;
}

function authHeaders() {
  if (!AUTH_MODE) return { 'X-Local-Token': window.__LOCAL_TOKEN__ || '' };
  const token = localStorage.getItem('zb-token');
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function api(url, options = {}) {
  const headers = { ...authHeaders(), ...(options.headers || {}) };
  if (options.body) headers['Content-Type'] = 'application/json';
  const response = await fetch(apiUrl(url), {
    ...options,
    headers,
    credentials: 'same-origin',
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data?.error || `请求失败 ${response.status}`);
    // 带上状态码与错误码：凭据类失败（409/VAULT_*）要和远端失败分开处理。
    error.status = response.status;
    if (data?.code) error.code = String(data.code);
    throw error;
  }
  return data;
}

function winJoin(root, rel) {
  const parts = String(rel || '').split('/').filter((part) => part && part !== '.' && part !== '..');
  if (!parts.length) return root;
  return `${String(root || '').replace(/[\\/]+$/, '')}\\${parts.join('\\')}`;
}

/**
 * 卷映射 + 这次读取的状态。
 * 与 volumeLetters() 的区别：失败不再吞成空 Map，而是把原因交给调用方记进预检结果。
 */
export async function volumeLettersInfo({ force = false } = {}) {
  let info = null;
  let error = '';
  try {
    info = await fetchLocalHostInfo({ force });
  } catch (err) {
    error = String(err?.message || err);
  }
  return {
    letters: letterMapFromVolumes(info?.volumes),
    error,
    // 这份映射的采样时刻与新鲜度：stale 表示后端沿用了上次的成功值。
    at: Number(info?.volumesAt) || 0,
    stale: info?.stale === true || info?.volumesStale === true,
    volumeErrors: Array.isArray(info?.volumeErrors) ? info.volumeErrors : [],
  };
}

/** 建立 volumeId → 本机盘符的反向映射；只依赖运行时 hostInfo。 */
export async function volumeLetters(options = {}) {
  return (await volumeLettersInfo(options)).letters;
}

/** UFS 节点 → 本机绝对路径；无法解析时返回 null（不猜盘符）。 */
export function resolveSource(source, nodeRel, letters) {
  const kind = String(source?.kind || '');
  if (kind === 'zip') return null;
  if (kind === 'volume') {
    const letter = letters.get(String(source.volumeId || ''));
    if (!letter) return null;
    return winJoin(`${letter}:\\`, `${source.rel || ''}/${nodeRel || ''}`);
  }
  if (kind === 'local' && source.path) return winJoin(source.path, nodeRel);
  return null;
}

function isTagged(tags, nodeRel) {
  if (!tags.length) return false;
  if (tags.includes('')) return true;
  if (tags.includes(nodeRel)) return true;
  return tags.some((tagged) => tagged && nodeRel.startsWith(`${tagged}/`));
}

async function hashIfNeeded(node, localPath) {
  if (node.hash) return node.hash;
  const data = await api('/api/ufs/hash', {
    method: 'POST',
    body: JSON.stringify({ path: localPath }),
  }).catch(() => null);
  return data?.hash || null;
}

/** 预检：收集候选与目标，不写任何文件。 */
export async function preparePublish() {
  const connected = getConnectedFs();
  if (!connected?.fp) throw new Error('数据同步组尚未就绪');

  const fs = connected.fp;
  const years = await listBundleYears(fs);
  // 卷身份要留痕：读不到时记进 errors，不能静默变成「这些文件没有源」。
  let volumeInfo = await volumeLettersInfo();
  const hostId = String(ZB_HOST.host || 'pc');

  // 目标：所有打 public_target 的网盘登记（大小写敏感）。
  // 读取失败必须留痕，不能静默变成「没有目标网盘」。
  const errors = [];
  if (volumeInfo.error) errors.push({ stage: 'hostinfo', message: volumeInfo.error });
  else if (!volumeInfo.letters.size) errors.push({ stage: 'hostinfo', message: '本机卷身份为空：/api/hostinfo 没有返回任何盘符' });
  let driveData = { networkDrives: [] };
  try {
    driveData = await api('/api/drives');
  } catch (err) {
    errors.push({ stage: 'drives', message: String(err?.message || err) });
  }
  const targets = [];
  const registry = await readRegistryConfig(connected);
  for (const entry of driveData.networkDrives || []) {
    const dir = String(entry?.dir || '');
    if (!dir) continue;
    const tags = await readNetDriveTags(connected, dir);
    if (tags.has(TARGET_TAG)) targets.push({
      dir,
      name: entry.name || dir,
      backend: String(entry.backend || ''),
      config: registry.get(dir) || null,
    });
  }

  // 候选先收集、后落路径：这样「一次读不到卷映射」可以整批重试，而不是把文件判死。
  const candidates = [];
  const skipped = { zip: 0, legacy: years.reduce((n, row) => n + Number(row.legacy || 0), 0), noSource: 0 };
  for (const row of years) {
    const { bundles } = await listBundles(fs, String(row.year));
    for (const bundle of bundles) {
      const bundleId = String(bundle.id || '');
      if (!bundleId) continue;
      const tags = await readUfsTags(connected, bundleId);
      const tagged = [...tags.entries()].filter(([, list]) => list.includes(PUBLIC_TAG)).map(([rel]) => rel);
      if (!tagged.length) continue;
      const { nodes } = await readBundle(fs, bundle.bundlePath);
      // bundleKey 只由 bundle 身份决定：同一个目录永远同一个目录，
      // 内容变化在原地覆盖，不再靠内容指纹另开一代目录。
      const bundleKey = bundleKeyFor(bundleId);
      for (const node of nodes) {
        if (node.type !== 'file') continue;
        if (String(bundle.source?.kind || '') === 'zip') { skipped.zip += 1; continue; }
        if (!isTagged(tagged, node.rel)) continue;
        candidates.push({
          bundleId,
          year: String(row.year),
          rel: node.rel,
          bundleKey,
          fileKey: fileKeyFromSource(bundle.source, node.rel, hostId),
          source: bundle.source,
          size: Number(node.size) || 0,
          mtime: Number(node.mtime) || 0,
          hash: node.hash || null,
        });
      }
    }
  }

  // 有解析不出的就强制重读一次卷映射（跳过前端缓存）。卷 ID 不变、变的是盘符，
  // 一次失败很可能只是读盘身份抖了一下；重试成功就整批复用，不再要求用户重点一次。
  const resolveAll = (map) => candidates.map((item) => resolveSource(item.source, item.rel, map));
  let paths = resolveAll(volumeInfo.letters);
  if (paths.some((item) => !item)) {
    const retry = await volumeLettersInfo({ force: true });
    if (retry.letters.size && !retry.error) {
      volumeInfo = retry;
      paths = resolveAll(volumeInfo.letters);
    } else if (retry.error && !volumeInfo.error) {
      errors.push({ stage: 'hostinfo', message: `重读本机盘信息失败：${retry.error}` });
    }
  }

  const files = [];
  const missingVolumes = new Set();
  candidates.forEach((candidate, index) => {
    const localPath = paths[index];
    if (!localPath) {
      skipped.noSource += 1;
      const volumeId = String(candidate.source?.volumeId || '');
      if (volumeId) missingVolumes.add(volumeId);
      return;
    }
    const { source, ...rest } = candidate;
    files.push({ ...rest, localPath });
  });

  return {
    connected,
    targets,
    files,
    skipped,
    errors,
    years: years.length,
    // 预检的自证信息：这份映射什么时候采的、是不是沿用了上次的值、缺的是哪个卷。
    volumeInfo: {
      at: volumeInfo.at,
      stale: volumeInfo.stale,
      error: volumeInfo.error,
      volumeErrors: volumeInfo.volumeErrors,
      letters: [...volumeInfo.letters.entries()].map(([id, letter]) => ({ id, letter })),
    },
    missingVolumes: [...missingVolumes],
  };
}

function buildDestRel(file) {
  return `${file.year}/${file.bundleKey}/${file.rel.split('/').filter(Boolean).join('/')}`;
}

/**
 * 探测失败该显示什么。
 * 凭据类（密码库缺条目、密码被拒）的错误原文已经写明去哪儿修，原样给用户；
 * 其它原因才是「远端探测失败」，别把两件事混成一句。
 */
export function probeFailureReason(err) {
  const message = String(err?.message || err || '未知原因');
  return VaultIssueCodes.has(String(err?.code || '')) ? message : `远端探测失败：${message}`;
}

/** 预检失败也写一片状态，让发布历史能看到失败尝试与原因。 */
async function appendPreflightFailure(connected, reason, summary) {
  const now = Date.now();
  const runId = stamp(now);
  const host = typeof window !== 'undefined' ? String(window.ZB_HOST?.host || 'pc') : 'pc';
  await appendShard(connected, `ufs-public-state/${safeKey(runId)}`, 'publish', {
    version: 1,
    at: now,
    host,
    targets: (summary?.targets || []).map((target) => target.dir),
    results: {},
    preflight: { reason, summary },
  }, { at: now, host });
  return runId;
}

/**
 * 执行：逐目标「探测 → 判定 → 写」，失败隔离。
 * 远端路径只写一次：已存在且内容相同记 skipped，内容不同记 conflict 并拒绝覆盖。
 * 一次运行追加一片状态；每个目标追加一片副本记录。
 */
export async function executePublish(plan, options = {}) {
  const { connected, targets, files } = plan;
  if (!connected?.fp) throw new Error('数据同步组尚未就绪');
  if (!targets.length) return { ok: false, reason: 'no-target', results: [] };

  // 服务重启会清空内存白名单，UFS 快照里的源路径会全部变成「本次会话未打开」。
  // 点发布是用户显式授权：先把真实存在的源路径批量放行，不存在的逐条记失败。
  const unauthorized = new Map();
  const sourcePaths = [...new Set(files.map((file) => file.localPath).filter(Boolean))];
  for (const group of chunked(sourcePaths)) {
    const auth = await api('/api/fs/allow', {
      method: 'POST',
      body: JSON.stringify({ paths: group }),
    }).catch((err) => ({
      results: group.map((p) => ({ path: p, ok: false, reason: String(err?.message || err) })),
    }));
    for (const item of auth.results || []) {
      if (!item?.ok) unauthorized.set(String(item?.path || '').toLowerCase(), String(item?.reason || '授权失败'));
    }
  }

  // 先补齐 hash（没 hash 的节点发布前算一次），失败的文件单独记失败。
  // 没有 hash 就无法做「只写一次」判定，只能拒绝，不能退回覆盖。
  const prepared = [];
  for (const file of files) {
    const destRel = buildDestRel(file);
    const denied = unauthorized.get(String(file.localPath || '').toLowerCase());
    if (denied) {
      prepared.push({ ...file, destRel, remotePath: destRel, hash: null, error: `源路径不可访问：${denied}` });
      continue;
    }
    try {
      const hash = await hashIfNeeded(file, file.localPath);
      prepared.push({ ...file, destRel, remotePath: destRel, hash });
    } catch (err) {
      prepared.push({ ...file, destRel, remotePath: destRel, hash: null, error: String(err?.message || err) });
    }
  }

  const now = Date.now();
  const runId = stamp(now);
  const host = String(ZB_HOST.host || 'pc');
  const vaultSessionId = options.vaultSessionId || '';
  const items = [];
  const webdavRuns = [];
  let copies = 0;
  let recordError = '';

  for (const target of targets) {
    const targetId = target.dir;
    const keyOf = (file) => `${file.bundleId}|${file.rel}|${targetId}`;
    const index = buildCopyIndex(await readCopyRecords(connected, targetId).catch(() => []));
    const records = [];
    // stage 说明这条结论产生在哪一步：probe（远端探测/判定）、stage（本机中转）、upload（PUT 远端）。
    const emit = (file, extra) => items.push({
      fileKey: file.fileKey,
      contentHash: normalizeHash(file.hash),
      size: Number(file.size) || 0,
      targetId,
      remotePath: file.remotePath,
      stage: 'probe',
      ...extra,
    });
    const remember = (file, status) => {
      const record = makeCopyRecord({
        fileKey: file.fileKey,
        contentHash: file.hash,
        size: file.size,
        targetId,
        targetKind: target.backend,
        remotePath: file.remotePath,
        runId,
        publishedAt: now,
        verifiedAt: now,
        status,
      });
      if (record) records.push(record);
      return record;
    };

    // 1) 判定：哪能写、哪跳过、哪冲突。远端探测只读。
    const staged = [];
    const upload = [];
    const overwrite = new Set();
    let probe = new Map();
    // 只发选中的「文件 × 目标」：待发布清单按组/单文件发布时传进来，其余不探测也不上传。
    const onlyPairs = options.onlyPairs instanceof Set ? options.onlyPairs : null;
    const scope = onlyPairs ? prepared.filter((file) => onlyPairs.has(keyOf(file))) : prepared;
    if (isWebDav(target)) {
      for (const group of chunkBy(scope, 100)) {
        const data = await api('/api/drive/webdav/probe', {
          method: 'POST',
          body: JSON.stringify({
            target: targetId,
            entry: target.config || null,
            files: group.map((file) => ({
              key: keyOf(file), bundleId: file.bundleId, year: file.year, destRel: file.destRel,
            })),
            vaultSessionId,
          }),
        }).catch((err) => ({
          results: group.map((file) => ({
            key: keyOf(file),
            exists: null,
            reason: probeFailureReason(err),
            code: String(err?.code || ''),
          })),
        }));
        for (const item of data.results || []) probe.set(item.key, item);
      }
    }

    for (const file of scope) {
      if (file.error) { emit(file, { action: 'failed', reason: file.error }); continue; }
      if (!file.fileKey) { emit(file, { action: 'failed', reason: '解析不出文件身份（fileKey）' }); continue; }
      if (!file.hash) { emit(file, { action: 'failed', reason: '缺少内容哈希，无法判定是否可写' }); continue; }
      if (!isWebDav(target)) { staged.push(file); continue; }

      const hit = probe.get(keyOf(file));
      if (!hit) { emit(file, { action: 'failed', reason: '远端探测未返回结果' }); continue; }
      if (hit.exists === null) { emit(file, { action: 'failed', reason: `远端探测失败：${hit.reason || '未知原因'}` }); continue; }
      if (!hit.exists) { staged.push(file); upload.push(file); continue; }

      const { verdict, record } = verdictAtRemote(index, {
        targetId, remotePath: file.remotePath, contentHash: file.hash, fileKey: file.fileKey,
      });
      if (verdict === 'same') {
        if (!record) remember(file, 'skipped');
        emit(file, { action: 'skipped', reason: '远端已是同一内容' });
        continue;
      }
      if (verdict === 'update') {
        // 同一路径、同一个文件换了内容：覆盖这一份副本，别另开目录。
        overwrite.add(keyOf(file));
        staged.push(file);
        upload.push(file);
        continue;
      }
      if (verdict === 'write') {
        // 远端有东西、我们没记录：只能按大小判断。同大小按同内容补记，否则冲突。
        if (hit.remoteSize !== null && hit.remoteSize === Number(file.size)) {
          remember(file, 'skipped');
          emit(file, { action: 'skipped', reason: '远端已有同大小文件，补记副本' });
        } else {
          emit(file, {
            action: 'conflict',
            reason: `远端路径已被占用（远端 ${hit.remoteSize ?? '未知'} / 本地 ${file.size}），拒绝覆盖`,
          });
        }
        continue;
      }
      emit(file, {
        action: 'conflict',
        reason: `同一远端路径已有内容 ${String(record?.contentHash || '').slice(0, 12)}，拒绝覆盖`,
      });
    }

    // 2) 本机中转站：staged 才写；中转站自己也是只写一次。
    const stageResults = new Map();
    for (const group of chunked(staged)) {
      const data = await api('/api/ufs/publish', {
        method: 'POST',
        body: JSON.stringify({
          target: targetId,
          files: group.map((file) => ({
            source: file.localPath,
            bundleId: file.bundleId,
            year: file.year,
            rel: file.rel,
            destRel: file.destRel,
            hash: file.hash,
          })),
        }),
      }).catch((err) => ({
        results: group.map((file) => ({
          key: keyOf(file), action: 'failed', reason: String(err?.message || err),
        })),
      }));
      for (const item of data.results || []) stageResults.set(item.key, item);
    }

    if (!isWebDav(target)) {
      for (const file of staged) {
        const result = stageResults.get(keyOf(file));
        if (!result) { emit(file, { action: 'failed', reason: '中转站未返回结果' }); continue; }
        if (result.action === 'conflict') { emit(file, { action: 'conflict', stage: 'stage', reason: result.reason || '拒绝覆盖' }); continue; }
        if (result.action === 'failed') { emit(file, { action: 'failed', stage: 'stage', reason: result.reason || '中转失败' }); continue; }
        // 账里已经有「这个路径上就是这份内容」的记录时，这次落盘只是把中转文件重新铺一遍
        // （上传器清过中转站），不是新事实，不再追加一行——否则每发布一次就多一整套行。
        const alreadyKnown = verdictAtRemote(index, {
          targetId, remotePath: file.remotePath, contentHash: file.hash, fileKey: file.fileKey,
        }).verdict === 'same';
        if (!alreadyKnown) remember(file, result.action === 'skipped' ? 'skipped' : 'active');
        if (result.action !== 'skipped' && !alreadyKnown) copies += 1;
        emit(file, {
          action: result.action,
          stage: 'stage',
          bytes: result.action === 'skipped' ? 0 : Number(result.size) || 0,
        });
      }
    } else {
      // 3) WebDAV：中转站落好才 PUT 远端；逐文件失败隔离。
      const ready = [];
      for (const file of upload) {
        const result = stageResults.get(keyOf(file));
        if (!result) { emit(file, { action: 'failed', reason: '中转站未返回结果' }); continue; }
        if (result.action === 'conflict' || result.action === 'failed') {
          emit(file, { action: result.action, stage: 'stage', reason: result.reason || '中转失败' });
          continue;
        }
        ready.push(file);
      }
      for (const group of chunkBy(ready, 100)) {
        const data = await api('/api/drive/webdav/upload', {
          method: 'POST',
          body: JSON.stringify({
            target: targetId,
            entry: target.config || null,
            files: group.map((file) => ({
              key: keyOf(file), bundleId: file.bundleId, year: file.year,
              destRel: file.destRel, size: file.size,
              // 同一文件换了内容：允许覆盖这一份副本（服务端仍会用探测到的 ETag 兜底）。
              overwrite: overwrite.has(keyOf(file)),
            })),
            vaultSessionId,
            allowPartial: true,
          }),
        }).catch((err) => ({
          results: group.map((file) => ({ key: keyOf(file), action: 'failed', reason: String(err?.message || err) })),
        }));
        for (const result of data.results || []) {
          const file = group.find((item) => keyOf(item) === result.key);
          if (!file) continue;
          // 顺延的文件远端还没写，绝不能记 active 副本；否则下次会因「记录已存在」跳过。
          if (result.action === 'deferred') {
            emit(file, { action: 'deferred', stage: 'upload', reason: result.reason || '顺延到下个账期' });
            continue;
          }
          if (result.action === 'uploaded' || result.action === 'skipped') {
            const updated = overwrite.has(keyOf(file));
            remember(file, 'active');
            copies += 1;
            emit(file, {
              action: updated ? 'updated' : result.action,
              stage: 'upload',
              bytes: Number(result.bytes) || 0,
              reason: result.reason || (updated ? '同一路径的内容已更新，覆盖旧副本' : ''),
            });
            continue;
          }
          emit(file, { action: result.action, stage: 'upload', reason: result.reason || '上传失败' });
        }
        if (data.quota) webdavRuns.push({
          target: targetId, quota: data.quota, bytes: data.bytes || 0,
          deferredBytes: data.deferredBytes || 0, deferredCount: data.deferredCount || 0,
        });
      }
    }

    if (records.length) {
      try {
        await appendCopyRecords(connected, { targetId, records, runId, at: now, host });
      } catch (err) {
        recordError = recordError || String(err?.message || err);
      }
    }
  }

  const out = {
    version: 2,
    runId,
    at: now,
    host,
    targets: targets.map((target) => target.dir),
    items,
    recordError,
  };
  await appendShard(connected, `ufs-public-state/${safeKey(runId)}`, 'publish', out, { at: now, host });
  // 副本记录已落盘：通知界面从 /copies 重建徽标（不在这里回写选择集）。
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent('zb:copies-change', { detail: { runId } }));
    } catch { /* 无 DOM 环境忽略 */ }
  }
  return {
    ok: true,
    runId,
    results: items,
    items,
    targets: targets.map((target) => target.dir),
    webdav: webdavRuns,
    copies,
    recordError,
  };
}

/**
 * 只把选中的那部分交给执行：`only.files` 是 `bundleId|rel`，`only.targets` 是目标目录名。
 * 传空集合等于什么都没选，调用方要自己判（UI 会禁用按钮）。
 */
export function narrowPlan(plan, only) {
  if (!only || (!only.files && !only.targets)) return plan;
  const targets = only.targets
    ? plan.targets.filter((target) => only.targets.has(target.dir))
    : plan.targets;
  const files = only.files
    ? plan.files.filter((file) => only.files.has(`${file.bundleId}|${file.rel}`))
    : plan.files;
  return { ...plan, targets, files };
}

/**
 * 「待发布」清单：把预检结果按目标逐条判一遍，给 UI 摆成树。
 *
 * 判定只用本地副本账，不发请求：账上同一路径、同一内容 → known（发布时仍会探测远端，
 * 远端丢了就照常上传）；账上是另一份内容 → conflict；没有记录 → write。
 * 单文件 bundle 的 destRel 会缺文件名，服务端必然拒绝，这里直接标 blocked，别让它进执行。
 */
export async function readPublishQueue() {
  const plan = await preparePublish();
  const rows = [];
  for (const target of plan.targets) {
    const index = buildCopyIndex(await readCopyRecords(plan.connected, target.dir).catch(() => []));
    for (const file of plan.files) {
      const destRel = buildDestRel(file);
      let status = 'write';
      let reason = '';
      if (!file.fileKey) {
        status = 'blocked';
        reason = '解析不出文件身份（fileKey）';
      } else if (!String(file.rel || '').trim()) {
        status = 'blocked';
        reason = '单文件 bundle 的目标路径缺文件名，服务端会拒绝';
      } else if (!file.hash) {
        status = 'pending-hash';
        reason = '发布时补算内容哈希';
      } else {
        const { verdict, record } = verdictAtRemote(index, {
          targetId: target.dir, remotePath: destRel, contentHash: file.hash, fileKey: file.fileKey,
        });
        if (verdict === 'same') {
          status = 'known';
          reason = '账上已是同一内容（发布时仍会探测远端）';
        } else if (verdict === 'update') {
          status = 'update';
          reason = '同一路径的内容已变，发布时覆盖旧副本';
        } else if (verdict === 'conflict') {
          status = 'conflict';
          reason = `同一路径已有另一份内容 ${String(record?.contentHash || '').slice(0, 12)}`;
        }
      }
      rows.push({
        bundleId: String(file.bundleId || ''),
        bundleName: String(file.bundleId || ''),
        // 单文件 bundle 的 rel 是空串，文件名只能从源路径尾巴取，否则树上只剩 bundleId。
        name: String(file.localPath || '').split(/[\\/]/).pop() || '',
        rel: String(file.rel || ''),
        size: Number(file.size) || 0,
        hash: file.hash || null,
        localPath: file.localPath || '',
        destRel,
        targetId: target.dir,
        targetName: target.name,
        status,
        reason,
      });
    }
  }
  return {
    ok: plan.targets.length > 0,
    targets: plan.targets.map((target) => ({ dir: target.dir, name: target.name, backend: target.backend })),
    rows,
    skipped: plan.skipped,
    volumeInfo: plan.volumeInfo,
    missingVolumes: plan.missingVolumes || [],
    errors: plan.errors || [],
  };
}

/** 命令入口：预检 → 确认 → 执行。UI 按钮也走这里，保证逻辑同源。 */
export async function runPublicPublish(options = {}) {
  const progress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  progress('正在准备发布（扫描 UFS 与网盘登记）…');
  const plan = narrowPlan(await preparePublish(), options.only);
  const summary = {
    targets: plan.targets,
    files: plan.files.length,
    skipped: plan.skipped,
    years: plan.years,
    // 把「卷映射从哪来、新不新、缺哪个卷」一并写进状态片，下次不用猜。
    volumeInfo: plan.volumeInfo || null,
    errors: plan.errors || [],
  };
  if (!plan.targets.length || !plan.files.length) {
    let reason;
    if (!plan.targets.length) {
      const driveError = (plan.errors || []).find((item) => item.stage === 'drives');
      reason = driveError
        ? `没有目标网盘：读取网盘登记失败（${driveError.message}）`
        : '没有目标网盘：请先给网盘登记打上 public_target 标签';
    } else {
      const parts = [];
      if (plan.skipped.zip) parts.push(`zip 源 ${plan.skipped.zip} 个暂不支持`);
      if (plan.skipped.legacy) parts.push(`旧分片 ${plan.skipped.legacy} 个`);
      if (plan.skipped.noSource) {
        const info = plan.volumeInfo || {};
        const letters = new Map((info.letters || []).map((item) => [item.id, item.letter]));
        const detail = describeMissingVolumes({
          volumeIds: plan.missingVolumes || [],
          letters,
          error: info.error || '',
          volumeErrors: info.volumeErrors || [],
        });
        parts.push(`源路径解析不出 ${plan.skipped.noSource} 个${detail ? `：${detail}` : ''}`);
      }
      reason = `没有可发布文件${parts.length ? `（${parts.join('、')}）` : '：请先给 UFS 节点打上 public 标签'}`;
    }
    let runId = null;
    try {
      runId = await appendPreflightFailure(plan.connected, reason, summary);
    } catch {
      // 历史写入失败不能挡住用户看到原因；状态栏仍然显示。
    }
    progress(`发布未执行：${reason}`, true);
    return { ok: false, reason, summary, runId };
  }
  progress(`已扫描 ${plan.files.length} 个文件，正在检查网盘额度…`);
  // WebDAV 目标：发布前先按「账期初剩余 - 本期已用」估算，避免白传后才发现超额。
  const webdavTargets = plan.targets.filter(isWebDav);
  const estimatedBytes = plan.files.reduce((sum, file) => sum + (Number(file.size) || 0), 0);
  const quotaChecks = [];
  for (const target of webdavTargets) {
    try {
      const check = await api('/api/drive/webdav/quota', {
        method: 'POST',
        body: JSON.stringify({ target: target.dir, entry: target.config || null, estimatedBytes }),
      });
      quotaChecks.push({ target: target.dir, name: target.name, ...check });
    } catch (err) {
      quotaChecks.push({
        target: target.dir, name: target.name, allowed: true, level: 'unknown',
        reason: `流量预检失败：${String(err?.message || err)}`,
      });
    }
  }
  summary.webdav = quotaChecks;
  // 额度不够不再整体拦掉：服务端 HEAD 后只传装得下的整文件（含 300 MB 保底），其余顺延到下个账期。
  // 只有「目标一个文件都装不下」才在确认框里明确提示，让用户自己决定。

  if (!options.autoConfirm) {
    const lines = [
      `将发布 ${plan.files.length} 个文件到 ${plan.targets.length} 个网盘：${plan.targets.map((t) => t.name).join('、')}。`,
      `跳过：zip 源 ${plan.skipped.zip} 个、旧分片 ${plan.skipped.legacy} 个、源不可用 ${plan.skipped.noSource} 个。`,
      ...quotaChecks.map((check) => {
        if (check.known !== true) return `WebDAV「${check.name}」：${check.reason}（额度未知，不按额度切批）`;
        const cap = `WebDAV「${check.name}」：本期剩余 ${formatBytes(check.remainingBytes)}（账期 ${check.period || '未知'}），预留 ${formatBytes(check.reserveBytes)} 保底后可传 ${formatBytes(check.spendableBytes)}。`;
        return check.allowed === false
          ? `${cap}预计 ${formatBytes(estimatedBytes)}，本次只传装得下的整文件，其余顺延到下个账期。`
          : `${cap}预计 ${formatBytes(estimatedBytes)}，可全部上传。`;
      }),
      '确认继续？',
    ];
    progress('等待确认发布…');
    if (typeof window !== 'undefined') {
      // 内嵌预览里 window.confirm 不渲染，优先用页面内确认框（由 app.js 注册）。
      const ask = typeof options.confirm === 'function'
        ? options.confirm
        : typeof window.ZB?.confirmDialog === 'function' ? window.ZB.confirmDialog : null;
      const approved = ask
        ? await ask(lines.join('\n'), { title: '发布 public 文件' })
        : window.confirm(lines.join('\n'));
      if (!approved) {
        progress('已取消发布');
        return { ok: false, reason: 'cancelled', summary };
      }
    }
  }

  let executeOptions = options;
  if (webdavTargets.length && !options.vaultSessionId) {
    progress('等待密码库解锁…');
    try {
      const { ensureVaultSession } = await import('./vault.js');
      executeOptions = { ...options, vaultSessionId: await ensureVaultSession() };
    } catch (err) {
      const reason = String(err?.message || err);
      progress(`发布未执行：${reason}`, true);
      return { ok: false, reason, summary };
    }
  }
  // 凭据预检：条目缺了/密码空了/账号密码被远端拒绝，都在这一步停住并说清去哪儿修。
  // 不先查的话，每个文件都会各自失败一次，报的还是「远端探测失败」，最容易看错。
  if (webdavTargets.length) {
    const sessionId = String(executeOptions.vaultSessionId || '');
    for (const target of webdavTargets) {
      try {
        await api('/api/drive/webdav/credential', {
          method: 'POST',
          body: JSON.stringify({ target: target.dir, entry: target.config || null, vaultSessionId: sessionId }),
        });
      } catch (err) {
        const message = String(err?.message || err);
        progress(`发布未执行：${message}`, true);
        return {
          ok: false,
          reason: 'credential',
          message,
          credentialTarget: { targetId: target.dir, targetName: target.name || target.dir, code: String(err?.code || '') },
          summary,
        };
      }
    }
  }
  progress(`正在发布 ${plan.files.length} 个文件到 ${plan.targets.length} 个网盘…`);
  let result;
  try {
    result = await executePublish(plan, executeOptions);
  } catch (err) {
    progress(`发布失败：${String(err?.message || err)}`, true);
    throw err;
  }
  if (result.ok) {
    const okCount = (result.results || []).filter((r) => ['linked', 'uploaded', 'copied', 'overwritten', 'updated', 'skipped'].includes(r.action)).length;
    progress(`发布完成：${okCount} 个成功，${(result.results || []).length} 条结果（目标 ${plan.targets.map((t) => t.name).join('、')}）`);
  } else {
    progress(`发布未完成：${result.reason || '未知原因'}`, true);
  }
  return { ...result, summary };
}

/**
 * 读发布历史：跨所有 runId 与年目录枚举状态片，按片名升序返回每次运行。
 * 状态片只追加不覆盖，因此这里读到的是完整历史；计数中的「成功」= linked + copied。
 */
export async function readPublishHistory(connected = getConnectedFs()) {
  if (!connected?.fp) throw new Error('数据同步组尚未就绪');
  const base = 'ufs-public-state';
  const runs = (await connected.fp.readdir(connected.pathFor(base)).catch(() => [])).map(String);
  const shards = [];
  for (const run of runs) {
    for (const shard of await listShards(connected, `${base}/${safeKey(run)}`)) {
      shards.push({ run, ...shard });
    }
  }
  shards.sort((a, b) => a.path.localeCompare(b.path) || a.run.localeCompare(b.run));
  return shards.map(({ run, path, doc }) => {
    // v2 是 items[]（一条一行），v1 是 results 对象；两种都按动作计数。
    const values = Array.isArray(doc?.items)
      ? doc.items
      : Object.values(doc?.results && typeof doc.results === 'object' ? doc.results : {});
    const count = (action) => values.filter((item) => item?.action === action).length;
    return {
      run,
      shard: path,
      at: Number(doc?.at) || 0,
      host: typeof doc?.host === 'string' ? doc.host : '',
      targets: Array.isArray(doc?.targets) ? doc.targets.map(String) : [],
      counts: {
        total: values.length,
        linked: count('linked'),
        copied: count('copied'),
        uploaded: count('uploaded'),
        overwritten: count('overwritten'),
        updated: count('updated'),
        skipped: count('skipped'),
        conflict: count('conflict'),
        failed: count('failed'),
      },
      items: Array.isArray(doc?.items) ? doc.items : [],
      results: Array.isArray(doc?.items) ? {} : (doc?.results || {}),
      recordError: typeof doc?.recordError === 'string' ? doc.recordError : '',
      preflight: doc?.preflight && typeof doc.preflight === 'object'
        ? { reason: String(doc.preflight.reason || ''), summary: doc.preflight.summary || null }
        : null,
    };
  });
}

/** 网盘标签入口：给登记条目打/取消 public_target。 */
export async function setPublicTarget(dir, enabled) {
  const connected = getConnectedFs();
  if (!connected?.fp) throw new Error('数据同步组尚未就绪');
  return setNetDriveTag(connected, dir, TARGET_TAG, enabled, {
    host: String(window.ZB_HOST?.host || 'pc'),
  });
}

export function installPublisherCommand() {
  const zb = window.ZB || (window.ZB = {});
  zb.runPublicPublish = runPublicPublish;
  zb.setPublicTarget = setPublicTarget;
}

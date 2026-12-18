// 分层看板上的「动作执行」：把待写队列里的一行真正复制到目标卷，并写一条副本记账。
//
// 一次只做一件事：复制一个文件、重新算 hash、把结果落进 /copies。
// 不删源、不批量、不自动重试 —— 删源和批量是另外两层，得单独确认。
//
// 为什么必须记账：`diffSpec` 判断「这份副本够不够」只认 /copies 里 status=active 的记录，
// 记不上账的话文件已经复制过去了，看板还会一直显示「待写」，下次又会重搬一遍。

import { appendCopyRecords, makeCopyRecord, TIER_ROOT_DIRNAME, TIER_CONFIG_PATH } from './copy-store.js';
import { getConnectedFs, getDataGroupFs, getActiveDataGroup } from './manifest-sync.js';
import { recordedVolumesFromDoc, freePercentOf, storageTags, parseQuotaSize } from './tier-storage.js';import {
  isNetRef,
  netDirOf,
  normalizeStorageRef,
  storageRefOfNet,
  storageRefOfVolume,
} from './storage-ref.js';

/** 单卷 ≥1 PiB 是虚拟盘占位值（本机 U: 实测 2^50），不能当落点。 */
const IMPLAUSIBLE_BYTES = 2 ** 50;
/** 剩余不到 1 GiB 的卷挂上去也放不下东西（本机 K: 只剩 1 MiB），按钮置灰。 */
const MIN_USABLE_BYTES = 1024 ** 3;
/** 一次 /api/tier/copy-batch 最多带多少个文件（与请求体限额相称）。 */
const COPY_BATCH_SIZE = 200;
/** /api/trash 一次最多 10 项，多的分批。 */
const TRASH_BATCH_SIZE = 10;

/**
 * 按本机盘的类型推荐层位：内置盘 → Stage/Hot，外接 USB 盘 → Cold。
 *
 * 只做「能自证」的判断：盘的总线类型和容量都来自 /api/hostinfo，判不出来就留空。
 * Archive 要求异地，属于人的决定，永远不自动填。
 */
export function recommendTierDisks(hostInfo) {
  const volumes = hostInfo?.volumes || {};
  const usage = hostInfo?.volumeUsage || {};
  const busOfLetter = new Map();
  for (const disk of Object.values(hostInfo?.physicalDisks || {})) {
    for (const letter of Array.isArray(disk?.letters) ? disk.letters : []) {
      busOfLetter.set(String(letter).replace(/:$/, '').toUpperCase(), String(disk?.busType || '').toUpperCase());
    }
  }

  const rows = [];
  for (const [letter, volumeId] of Object.entries(volumes)) {
    if (!volumeId) continue;
    const key = String(letter).replace(/:$/, '').toUpperCase();
    const row = usage[key] || usage[letter] || null;
    const sizeBytes = Number(row?.sizeBytes) || 0;
    if (sizeBytes >= IMPLAUSIBLE_BYTES) continue; // 虚拟盘，不当落点
    rows.push({ letter: key, volumeId: String(volumeId), bus: busOfLetter.get(key) || '', sizeBytes });
  }
  rows.sort((a, b) => b.sizeBytes - a.sizeBytes);

  const usb = rows.filter((row) => row.bus === 'USB');
  // 总线未知的行不参与「内置盘」排序（否则会按容量把 D: 之类当成内置盘）。
  const internal = rows.filter((row) => row.bus && row.bus !== 'USB');
  // 完全没有总线信息时退一步：只认系统盘（C），其余不猜。
  const hot = internal[0] || rows.find((row) => row.letter === 'C') || null;
  const cold = usb[0] || null;

  const vol = (row) => (row ? [`vol:${row.volumeId}`] : []);
  const notes = [];
  if (hot) notes.push(`内置盘 ${hot.letter}:（${hot.bus || '总线未知'}）→ Stage / Hot`);
  else notes.push('没认出内置盘：Stage / Hot 留空');
  if (cold) notes.push(`外接盘 ${cold.letter}:（USB）→ Cold`);
  else notes.push('没有外接 USB 盘：Cold 留空');
  notes.push('Archive 要求异地，留空等你指定');
  notes.push('Warm 留空（没有中间层需求就先不用）');

  return {
    disks: { Stage: vol(hot), Hot: vol(hot), Warm: [], Cold: vol(cold), Archive: [] },
    notes,
  };
}

/** 用模板 + 推荐层位拼出一份可用的配置；规则部分原样保留。 */
export function buildDraftConfig({ template, hostInfo, at = Date.now() } = {}) {
  if (!template || typeof template !== 'object') throw new Error('缺少配置模板，无法生成');
  const { disks, notes } = recommendTierDisks(hostInfo);
  const config = JSON.parse(JSON.stringify(template));
  config.tiers = (Array.isArray(config.tiers) ? config.tiers : []).map((tier) => ({
    ...tier,
    disks: Array.isArray(disks[tier.id]) ? [...disks[tier.id]] : [],
  }));
  config.generated = { by: 'tier-dashboard', at: new Date(at).toISOString(), notes };
  return { config, notes };
}

/** 写进数据组：先建目录（后端不一定认 recursive），再整体覆写。 */
export async function writeTierConfig(config, { fp, path = TIER_CONFIG_PATH } = {}) {
  const fs = fp || getDataGroupFs() || getConnectedFs()?.fp;
  if (!fs || typeof fs.writeFile !== 'function') throw new Error('数据同步组未就绪，写不了配置');
  // 这个路径被别的登记表写进去过三次（旧配置回灌、drive-registry、device-registry），
  // 每次都能把整页分层判成「没有分层配置」。写入前先看形状：带着 `devices`/`entries` 的
  // 是登记表，不是配置——宁可在这里报错，也不让整份文档覆盖掉规则。
  const looksRegistry = !Array.isArray(config?.tiers) && (Array.isArray(config?.devices) || Array.isArray(config?.entries));
  if (looksRegistry) {
    throw new Error('拒绝写入：这份文档是登记表（devices/entries），不是分层配置，不能存到配置路径');
  }
  const dir = String(path).split('/').slice(0, -1).join('/');
  if (dir && typeof fs.mkdir === 'function') {
    try { await fs.mkdir(dir, { recursive: true }); }
    catch { try { await fs.mkdir(dir); } catch { /* 已存在或建不了，交给 writeFile 报错 */ } }
  }
  // mtime 由后端自己维护：Gitee/RemoteStorage 适配层的 writeFile 会顺手写同名 `.mtime`
  // 伴生文件（Gitee 存 `String(ms)`），syncAll 再按它比新旧。这里只管内容，不碰时间戳。
  await fs.writeFile(path, `${JSON.stringify(config, null, 2)}\n`);
  return path;
}

/** 推送最多等这么久：后端掉线时 flush 可能一直不 settle，页面不能跟着卡住。 */
const CONFIG_FLUSH_TIMEOUT = 8000;

/**
 * 写配置并**推送到远端**，返回「写没写成、推没推上去」两件事。
 *
 * `writeTierConfig` 只保证文件进了数据组在本机的副本，别的设备要等一次 flush 才能看见。
 * 这两件事必须分开报：后端离线时 writeFile 成功、flush 失败，若只回一句「已保存」，
 * 用户会以为那台机器上已经生效。flush 超时按「可能还在传」处理，不当成写失败。
 */
export async function writeTierConfigSynced(config, { fp, path, group: groupOption } = {}) {
  const target = await writeTierConfig(config, { fp, path });
  let group = null;
  if (groupOption !== undefined) {
    group = groupOption;
  } else {
    try {
      group = await getActiveDataGroup();
    } catch (error) {
      return { path: target, synced: false, reason: `拿不到当前数据组：${error?.message || error}` };
    }
  }
  if (!group) return { path: target, synced: false, reason: '没有已连接的数据组' };
  if (typeof group.flush !== 'function') return { path: target, synced: false, reason: '当前数据组没有 flush()' };
  let timer = null;
  try {
    const outcome = await Promise.race([
      Promise.resolve(group.flush()).then(() => 'ok', (error) => `err:${error?.message || error}`),
      new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), CONFIG_FLUSH_TIMEOUT); }),
    ]);
    if (outcome === 'ok') return { path: target, synced: true, reason: '' };
    if (outcome === 'timeout') return { path: target, synced: false, reason: `推送超时（>${CONFIG_FLUSH_TIMEOUT / 1000}s，后台可能还在传）` };
    return { path: target, synced: false, reason: outcome.replace(/^err:/, '') };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 目标卷上的落脚根：`<盘符>:\ufs`（根目录名见 copy-store 的 TIER_ROOT_DIRNAME）。 */
export function destRootFor(letter) {
  const drive = String(letter || '').replace(/:$/, '').toUpperCase();
  return drive ? `${drive}:\\${TIER_ROOT_DIRNAME}` : '';
}

/** 把执行结果拼成一句给人看的话。 */
export function describeCopyResult(result, row) {
  const name = row?.name || '文件';
  switch (result?.action) {
    case 'copied':
      return `${name} 已复制到 ${result.destPath}`;
    case 'exists':
      return `${name} 目标已有一份且内容一致，跳过复制（已补记账）`;
    case 'dry-run':
      return `${name} 预检通过，落点 ${result.destPath}`;
    case 'conflict':
      return `${name} 复制冲突：${result.reason}`;
    case 'missing-source':
      return `${name} 源文件不在了：${result.reason}`;
    default:
      return `${name} 复制失败：${result.reason || result.action || '未知原因'}`;
  }
}

/**
 * 执行一条待写动作。
 * @param {object} row   看板队列行（含 fileKey/rel/year/bundleId/sourcePath/diskId/to/hash/size）
 * @param {object} deps  { api, status }
 */
export async function runCopyAction(row, { api, status } = {}) {
  if (typeof api !== 'function') throw new Error('缺少 api 通道，无法执行');
  if (!row?.fileKey) throw new Error('动作缺少 fileKey');
  if (!row.sourcePath) throw new Error('缺少源文件绝对路径，无法执行');
  if (!row.executable) throw new Error(`这条动作当前不能执行：${(row.blockers || []).join('；') || '原因未知'}`);

  const destRoot = destRootFor(row.targetLetter);
  if (!destRoot) throw new Error('目标盘不在本机，不能作为落点');

  // 源文件来自快照、不是本次会话打开过的路径：先按 fs-service 的规矩放行一次。
  // 服务端仍会再校验一遍（isPathAllowed），这里只是把「要写这个源」显式说出来。
  await api('/api/fs/allow', { method: 'POST', body: JSON.stringify({ paths: [row.sourcePath] }) });

  const result = await api('/api/tier/copy', {
    method: 'POST',
    body: JSON.stringify({
      sourcePath: row.sourcePath,
      destRoot,
      tier: row.to,
      year: row.year,
      bundleId: row.bundleId,
      rel: row.rel,
    }),
  });

  const message = describeCopyResult(result, row);
  if (typeof status === 'function') status(message, result?.ok !== true);
  if (result?.ok !== true) return { ok: false, result, message };

  const connected = getConnectedFs();
  if (!connected?.fp) {
    return {
      ok: false,
      result,
      message: `${message}，但数据同步组未就绪，副本没有记账（看板仍会显示待写）`,
    };
  }

  const remotePath = String(result.destRel || '');
  const targetId = row.diskId.startsWith('vol:') ? row.diskId : `vol:${row.diskId}`;
  const record = makeCopyRecord({
    fileKey: row.fileKey,
    contentHash: result.hash || row.hash,
    size: result.size || row.size,
    targetId,
    targetKind: 'volume',
    remotePath,
    status: 'active',
  });
  if (!record) {
    return { ok: false, result, message: `${message}，但副本记录字段不全（缺 hash 或路径），没有记账` };
  }

  try {
    await appendCopyRecords(connected, { targetId: record.targetId, records: [record] });
  } catch (error) {
    return { ok: false, result, message: `${message}，但副本记账失败：${error?.message || error}` };
  }

  return { ok: true, result, record, message: `${message}，已记账` };
}
// ---- 按目录执行（一组的 N 个文件一次搬完） ----

/** 一组执行结果的一句话摘要：成功多少、跳过多少、停在哪。 */
export function describeGroupResult(group, response) {
  const total = Number(response?.total) || group?.fileCount || 0;
  const copied = Number(response?.copied) || 0;
  const existed = Number(response?.existed) || 0;
  const done = copied + existed;
  const label = `${group?.path || '目录'} → ${group?.tier || '?'}（${group?.targetLetter || '?'}:）`;
  if (!response) return `${label}：没有拿到结果`;
  if (!response.stopped) {
    return `${label}：${done}/${total} 个文件已到位（新复制 ${copied}、已存在 ${existed}）`;
  }
  const stop = response.stopped;
  const where = String(stop.sourcePath || stop.rel || '').split(/[\\/]/).pop() || '未知文件';
  return `${label}：已到位 ${done}/${total}，停在「${where}」——${stop.reason || stop.action || '未知原因'}；其余未动`;
}

/**
 * 执行一整组（同目录同目标层）。
 * 逐文件仍然由服务端 copyInto 校验，客户端只多做一件事：把成功的那些**逐条**记账。
 * 少记一条，下次评估就会把同一个文件再列一遍。
 */
export async function runCopyGroup(group, { api, status, connected: connectedOverride = null } = {}) {
  if (typeof api !== 'function') throw new Error('缺少 api 通道，无法执行');
  const rows = (group?.rows || []).filter((row) => row.executable);
  if (!rows.length) throw new Error('这一组里没有可执行的文件');
  const destRoot = destRootFor(group.targetLetter);
  if (!destRoot) throw new Error('目标盘不在本机，不能作为落点');
  const sourceDir = group.sourceDir || '';
  if (!sourceDir) throw new Error('缺少源目录绝对路径，无法整组放行');

  // 一个目录放行一次（不是每个文件一次），服务端仍会逐文件复核 isPathAllowed。
  await api('/api/fs/allow', { method: 'POST', body: JSON.stringify({ paths: [sourceDir] }) });

  const response = await api('/api/tier/copy-batch', {
    method: 'POST',
    body: JSON.stringify({
      destRoot,
      tier: group.tier,
      year: group.year,
      bundleId: group.bundleId,
      items: rows.map((row) => ({ sourcePath: row.sourcePath, rel: row.rel })),
    }),
  });

  const message = describeGroupResult(group, response);
  if (typeof status === 'function') status(message, response?.ok !== true);

  const done = (response?.results || []).filter((row) => row?.ok === true);
  const connected = connectedOverride || getConnectedFs();
  if (!done.length) return { ok: false, response, message };
  if (!connected?.fp) {
    return { ok: false, response, message: `${message}，但数据同步组未就绪，副本没有记账（看板仍会显示待写）` };
  }

  const byRel = new Map(rows.map((row) => [row.rel, row]));
  const targetId = group.diskId.startsWith('vol:') ? group.diskId : `vol:${group.diskId}`;
  const records = [];
  let unrecorded = 0;
  for (const result of done) {
    const row = byRel.get(result.rel);
    if (!row) { unrecorded += 1; continue; }
    const record = makeCopyRecord({
      fileKey: row.fileKey,
      contentHash: result.hash || row.hash,
      size: result.size || row.size,
      targetId,
      targetKind: 'volume',
      remotePath: String(result.destRel || ''),
      status: 'active',
    });
    if (record) records.push(record); else unrecorded += 1;
  }

  try {
    // 一次写一片：N 个文件 N 条记录，但只有一次落盘。
    await appendCopyRecords(connected, { targetId, records });
  } catch (error) {
    return { ok: false, response, message: `${message}，但副本记账失败：${error?.message || error}` };
  }

  const tail = unrecorded ? `；${unrecorded} 条缺 hash/路径没有记账` : '';
  const ok = response?.ok === true && !unrecorded;
  return { ok, response, records, message: `${message}，已记账 ${records.length} 条${tail}` };
}

/**
 * 搬一棵子树：把 N 组按顺序一组一组跑，还是走 runCopyGroup（一次 copy-batch、逐文件记账）。
 *
 * 为什么串行而不并行：一组 = 一个目标盘一个目标层，落点根只认一个；并行写同一块盘
 * 既抢带宽又让「停在哪一组」说不清。所以这里只负责顺序、进度与「第一组失败就停」，
 * 单组的语义一个字没改。
 */
export async function runCopySubtree(groups, { api, status, onProgress, connected = null } = {}) {
  // 同盘副本的组是「挪」（复制 + 删源），不能混进这条「再写一份副本」的串行里。
  const list = (Array.isArray(groups) ? groups : []).filter((group) => group?.executable && group?.kind !== 'spread');
  if (!list.length) return { ok: false, doneGroups: 0, doneFiles: 0, stopped: null, message: '这棵子树里没有可执行的组' };
  let doneGroups = 0;
  let doneFiles = 0;
  const records = [];
  for (const [index, group] of list.entries()) {
    const where = group.dir || '（bundle 根目录）';
    if (typeof onProgress === 'function') onProgress({ index, total: list.length, group });
    if (typeof status === 'function') {
      status(`搬 ${where} → ${group.tier}（第 ${index + 1}/${list.length} 组，本组 ${group.executableCount || 0} 个文件）`);
    }
    // 组内的逐条提示会盖掉这一层的进度，只把失败放出去。
    const result = await runCopyGroup(group, {
      api,
      connected,
      status: (message, bad) => {
        if (bad && typeof status === 'function') status(message, true);
      },
    });
    if (!result.ok) {
      return {
        ok: false,
        doneGroups,
        doneFiles,
        records,
        stopped: { index, group, message: result.message },
        message: `停在第 ${index + 1}/${list.length} 组（${where} → ${group.tier}）：${result.message}；前面 ${doneGroups} 组已搬完`,
      };
    }
    doneGroups += 1;
    records.push(...(result.records || []));
    doneFiles += (result.response?.results || []).filter((row) => row?.ok === true).length;
  }
  return { ok: true, doneGroups, doneFiles, records, stopped: null, message: `这棵子树已搬完 ${doneGroups} 组、${doneFiles} 个文件` };
}

// ---- 界面上改层位（点选即保存） ----

/**
 * 编辑面板的数据：每层一行，列出「当前挂了哪些卷」和「可选的卷」。
 *
 * 一个「卷」才是这里的存储单位：它有盘符只是本机的一种挂法，网盘、FUSE 挂载、
 * 换台机器之后都可能没有盘符。所以选项一律以卷为主、盘符只作为它的一种标签，
 * 容量/剩余/总线这些信息都带进选项里，别让人只看一个字母就要猜这是哪块存储。
 *
 * 可选卷 = 本机此刻枚举到并可信的卷 + 数据组里记录过的卷（网盘、别的主机、这次没挂的盘），
 * 再加上配置里已经引用的卷。前两者给人选，虚拟盘（≥1 PiB）和空壳卷列出来但不让当落点；
 * 后者只为了「那一层当前挂着什么」有个名字，不能因为读不到就退化成「<id>:」。
 */
export function tierEditorModel({ rawConfig, hostInfo, recorded = [], aliases = {}, netDrives = [] } = {}) {
  const tiers = Array.isArray(rawConfig?.tiers) ? rawConfig.tiers : [];
  if (!tiers.length) return null;
  const volumes = hostInfo?.volumes || {};
  const usage = hostInfo?.volumeUsage || {};
  const busOfLetter = new Map();
  for (const disk of Object.values(hostInfo?.physicalDisks || {})) {
    for (const letter of Array.isArray(disk?.letters) ? disk.letters : []) {
      busOfLetter.set(String(letter).replace(/:$/, '').toUpperCase(), String(disk?.busType || '').toUpperCase());
    }
  }

  /** 总线 → 人话。盘符本身不说明这是内置硬盘还是插着的数据线盘。 */
  const kindOfBus = (bus) => {
    if (!bus) return '本地卷';
    if (bus.includes('USB')) return 'USB 盘';
    if (bus.includes('NVME') || bus.includes('RAID')) return '内置盘';
    if (bus.includes('SATA') || bus.includes('SCSI') || bus.includes('IDE')) return '本地卷';
    return bus;
  };
  /** 没有盘符的卷：短 id 只用来区分，不能当成盘符写成「xxxx:」。 */
  const storageLabel = (volumeId) => `存储 ${String(volumeId).replace(/^vol:/, '').slice(0, 8)}`;

  const byVolume = new Map();
  /** storageRef（vol: / net:）→ option。层位配置里存的是引用，查当前挂载也按引用查。 */
  const byRef = new Map();
  const options = [];
  const pushOption = (option, ref) => {
    option.storageRef = ref;
    byRef.set(ref, option);
    options.push(option);
  };
  for (const [letter, volumeId] of Object.entries(volumes)) {
    if (!volumeId) continue;
    const id = String(volumeId);
    const key = String(letter).replace(/:$/, '').toUpperCase();
    const row = usage[key] || usage[letter] || null;
    const sizeBytes = Number(row?.sizeBytes) || 0;
    // 容量报成 ≥1 PiB 的盘（FUSE / rclone 这类网盘挂载常见）：不是假的存储，
    // 只是容量是占位值。列出来让人看得见、认得出，但禁止把它选成落点——
    // 拿一个假容量去算水位，选盘会算出荒唐结果。
    const placeholder = sizeBytes >= IMPLAUSIBLE_BYTES;
    // 空间见底的卷仍然列出来，但点不动——静默隐藏会让人以为盘没插上。
    // 拿不到容量的卷（网络盘/虚拟挂载）不拦，只在悬停里说明，挂不挂由人决定。
    const freeBytes = Number(row?.freeBytes) || 0;
    const blocked = placeholder
      ? '容量报成 ≥1 PiB（占位值），不参与选盘'
      : (sizeBytes > 0 && freeBytes < MIN_USABLE_BYTES
        ? `只剩 ${Math.floor(freeBytes / 1024 ** 2)} MiB，不够放东西`
        : '');
    const option = {
      letter: key,
      label: `${key}:`,
      volumeId: id,
      storageRef: storageRefOfVolume(id),
      kind: placeholder ? '网盘 / 挂载（占位）' : kindOfBus(busOfLetter.get(key) || ''),
      bus: busOfLetter.get(key) || '',
      sizeBytes: placeholder ? 0 : sizeBytes,
      freeBytes: placeholder ? 0 : freeBytes,
      placeholder,
      blocked,
      known: true,
      source: 'local',
      recorded: false,
      freePercent: placeholder ? null : freePercentOf({ sizeBytes, freeBytes }),
      alias: String(aliases?.[`vol:${id}`] || aliases?.[id] || '').trim(),
      volumeName: '',
      fileSystem: '',
      hostname: '',
    };
    option.tags = storageTags(option);
    byVolume.set(id, option);
    pushOption(option, option.storageRef);
  }

  // 系统记录过、但这台机器此刻没枚举到的卷（网盘、别的主机的盘、这次没挂的盘）：
  // 它们照样是能挂到层上的存储，容量/剩余/主机都从数据组文档里带过来。
  for (const rec of Array.isArray(recorded) ? recorded : []) {
    const id = String(rec?.volumeId || '').replace(/^vol:/, '').trim();
    if (!id || byVolume.has(id)) continue;
    const sizeBytes = Number(rec.sizeBytes) || 0;
    const freeBytes = Number(rec.freeBytes) || 0;
    const placeholder = sizeBytes >= IMPLAUSIBLE_BYTES;
    const blocked = placeholder
      ? '容量报成 ≥1 PiB（占位值），不参与选盘'
      : (sizeBytes > 0 && freeBytes < MIN_USABLE_BYTES
        ? `只剩 ${Math.floor(freeBytes / 1024 ** 2)} MiB，不够放东西`
        : '');
    const recordedAlias = String(rec.alias || aliases?.[`vol:${id}`] || aliases?.[id] || '').trim();
    const option = {
      letter: '',
      label: recordedAlias || rec.volumeName || storageLabel(id),
      volumeId: id,
      storageRef: storageRefOfVolume(id),
      kind: '记录卷',
      bus: '',
      sizeBytes: placeholder ? 0 : sizeBytes,
      freeBytes: placeholder ? 0 : freeBytes,
      placeholder,
      blocked,
      known: false,
      source: 'record',
      recorded: true,
      freePercent: placeholder ? null : freePercentOf({ sizeBytes, freeBytes, percent: rec.percent }),
      alias: recordedAlias,
      volumeName: String(rec.volumeName || '').trim(),
      fileSystem: String(rec.fileSystem || '').trim(),
      hostname: String(rec.hostname || '').trim(),
      recordDrive: String(rec.drive || '').trim(),
    };
    option.tags = storageTags(option);
    byVolume.set(id, option);
    pushOption(option, option.storageRef);
  }

  // 登记过的网盘（drive-registry 的 networkDrives）：没有盘符、没有 volumeId，
  // 但同样是层位目标。统一用 net:<dir>，和标签账里的 net:<dir> 是同一个引用。
  for (const item of Array.isArray(netDrives) ? netDrives : []) {
    const dir = String(item?.dir || '').trim();
    if (!dir) continue;
    const ref = storageRefOfNet(dir);
    if (byRef.has(ref)) continue;
    const sizeBytes = parseQuotaSize(String(item?.total || '')) || 0;
    const freeBytes = parseQuotaSize(String(item?.free || '')) || 0;
    const label = String(item?.label || item?.name || item?.email || dir).trim() || dir;
    const option = {
      letter: '',
      label,
      volumeId: ref,
      storageRef: ref,
      kind: `网盘（${String(item?.backend || 'WebDAV').trim() || 'WebDAV'}）`,
      bus: '',
      sizeBytes,
      freeBytes,
      placeholder: false,
      blocked: '',
      known: false,
      source: 'net',
      recorded: true,
      freePercent: freePercentOf({ sizeBytes, freeBytes }),
      alias: label,
      volumeName: '',
      fileSystem: '',
      hostname: String(item?.sourceHost || '').trim(),
      netDir: dir,
      netBackend: String(item?.backend || '').trim(),
      netAddress: String(item?.address || '').trim(),
    };
    option.tags = storageTags(option);
    pushOption(option, ref);
  }

  // 配置里引用、记录里也没有的卷：仍然是一个存储，不能因为没盘符就从界面上消失、
  // 更不能退化成「<id>:」。
  for (const tier of tiers) {
    for (const diskId of Array.isArray(tier?.disks) ? tier.disks : []) {
      const ref = normalizeStorageRef(diskId);
      if (!ref || byRef.has(ref)) continue;
      const net = isNetRef(ref);
      const bare = ref.replace(/^vol:/, '');
      const option = {
        letter: '',
        label: net ? ref : storageLabel(bare),
        volumeId: net ? ref : bare,
        storageRef: ref,
        kind: net ? '网盘（未登记）' : '网盘 / 挂载',
        bus: '',
        sizeBytes: 0,
        freeBytes: 0,
        blocked: '',
        known: false,
        source: 'config',
        recorded: false,
        freePercent: null,
        alias: '',
        volumeName: '',
        fileSystem: '',
        hostname: '',
        netDir: net ? netDirOf(ref) : '',
      };
      option.tags = storageTags(option);
      pushOption(option, ref);
    }
  }
  options.sort((a, b) => {
    const rank = (option) => option.letter ? 0 : (isNetRef(option.storageRef) ? 1 : 2);
    return rank(a) - rank(b)
      || (a.letter || 'zz').localeCompare(b.letter || 'zz')
      || a.label.localeCompare(b.label, 'zh-CN')
      || a.volumeId.localeCompare(b.volumeId);
  });

  return {
    path: TIER_CONFIG_PATH,
    options,
    tiers: tiers.map((tier) => ({
      id: String(tier.id || ''),
      offsite: tier.offsite === true,
      alwaysOnline: tier.alwaysOnline === true,
      disks: (Array.isArray(tier.disks) ? tier.disks : []).map((diskId) => {
        const ref = normalizeStorageRef(diskId);
        const option = byRef.get(ref);
        return {
          diskId: ref,
          storageRef: ref,
          letter: option?.letter || '',
          label: option?.label || (isNetRef(ref) ? ref : storageLabel(ref.replace(/^vol:/, ''))),
          kind: option?.kind || (isNetRef(ref) ? '网盘' : '网盘 / 挂载'),
          freeBytes: Number(option?.freeBytes) || 0,
          online: Boolean(option?.known),
        };
      }),
    })),
  };
}

/**
 * 切换某一层与某个卷的关系，返回新配置（不改原对象）。
 * 只动 `tiers[].disks`，其余字段（规则矩阵、护栏、信任策略）原样保留。
 */
export function toggleTierDisk(config, tierId, volumeId, enabled) {
  const target = normalizeStorageRef(volumeId);
  let changed = false;
  const tiers = (Array.isArray(config?.tiers) ? config.tiers : []).map((tier) => {
    if (String(tier.id) !== String(tierId)) return tier;
    const current = (Array.isArray(tier.disks) ? tier.disks : []).map(normalizeStorageRef).filter(Boolean);
    const has = current.includes(target);
    if (enabled && !has) {
      changed = true;
      return { ...tier, disks: [...current, target] };
    }
    if (!enabled && has) {
      changed = true;
      return { ...tier, disks: current.filter((diskId) => diskId !== target) };
    }
    return tier;
  });
  return { config: { ...config, tiers }, changed };
}

// ---------------------------------------------------------------------------
// 规则矩阵（ruleEngine.baseMatrix）与标签取值（labels.*）的编辑
//
// 全部是纯函数：入参配置 → 新配置，不改原对象、不读写盘。落地由调用方 writeTierConfig。
// 一条硬约束：`copies` 与 `keep: index-only` 互斥——有副本就不可能有「仅索引」，
// 反过来设了「仅索引」就把 copies 清掉，免得写出一格自相矛盾的规则。
// ---------------------------------------------------------------------------

const TIER_RET_DEFAULT = ['hard', 'normal', 'easy'];
const TIER_USE_DEFAULT = ['frequent', 'migration', 'rare'];

function cloneConfig(config) {
  return JSON.parse(JSON.stringify(config || {}));
}

function matrixOf(config) {
  config.ruleEngine = config.ruleEngine || {};
  config.ruleEngine.baseMatrix = config.ruleEngine.baseMatrix || {};
  return config.ruleEngine.baseMatrix;
}

function labelValuesOf(config, dim) {
  config.labels = config.labels || {};
  config.labels[dim] = config.labels[dim] || {};
  const fallback = dim === 'ret' ? TIER_RET_DEFAULT : TIER_USE_DEFAULT;
  if (!Array.isArray(config.labels[dim].values) || !config.labels[dim].values.length) {
    config.labels[dim].values = [...fallback];
  }
  return config.labels[dim].values;
}

function cleanCopies(copies) {
  return (Array.isArray(copies) ? copies : [])
    .map((copy) => ({
      tier: String(copy?.tier || '').trim(),
      count: Math.max(1, Number(copy?.count) || 1),
      offsite: copy?.offsite === true,
    }))
    .filter((copy) => copy.tier)
    .map((copy) => (copy.offsite
      ? { tier: copy.tier, count: copy.count, offsite: true }
      : { tier: copy.tier, count: copy.count }));
}

/** 只改目标格的 `copies`，同格的其他字段（hash/avoid/extraBackups/sizeExceptions）原样保留。 */
export function setTierCellCopies(config, { ret, use, copies } = {}) {
  const retId = String(ret || '');
  const useId = String(use || '');
  if (!retId || !useId) return config;
  const next = cloneConfig(config);
  const matrix = matrixOf(next);
  const cell = { ...(matrix[retId]?.[useId] || {}) };
  cell.copies = cleanCopies(copies);
  if (cell.copies.length) delete cell.keep;
  matrix[retId] = { ...(matrix[retId] || {}), [useId]: cell };
  return next;
}

/** `keep: "index-only"` 开关。打开就清空 copies（互斥）。 */
export function setTierCellKeep(config, { ret, use, keep } = {}) {
  const retId = String(ret || '');
  const useId = String(use || '');
  if (!retId || !useId) return config;
  const next = cloneConfig(config);
  const matrix = matrixOf(next);
  const cell = { ...(matrix[retId]?.[useId] || {}) };
  if (keep === 'index-only' || keep === true) {
    cell.keep = 'index-only';
    delete cell.copies;
  } else {
    delete cell.keep;
  }
  matrix[retId] = { ...(matrix[retId] || {}), [useId]: cell };
  return next;
}

/**
 * 补齐缺失格：新加的标签值不会自己长出规则，缺格又会被 resolveSpec 静默按 normal 处理。
 * 这里按 `normal[同一个 use]`（再不行 `normal.migration`）克隆一份，让它变成一条明写的规则。
 */
export function fillTierMatrix(config) {
  const next = cloneConfig(config);
  const matrix = matrixOf(next);
  const rows = [...labelValuesOf(next, 'ret')].map(String);
  const cols = [...labelValuesOf(next, 'use')].map(String);
  const filled = [];
  for (const ret of rows) {
    for (const use of cols) {
      if (matrix?.[ret]?.[use]) continue;
      const template = matrix?.normal?.[use] || matrix?.normal?.migration || { copies: [] };
      matrix[ret] = { ...(matrix[ret] || {}), [use]: JSON.parse(JSON.stringify(template)) };
      filled.push(`${ret}.${use}`);
    }
  }
  return { config: next, filled };
}

/** 加一个标签取值（ret 或 use），同时补齐矩阵，避免「加了值等于没加」。 */
export function addTierLabelValue(config, { dim, value } = {}) {
  const dimId = String(dim || '');
  const label = String(value || '').trim();
  if ((dimId !== 'ret' && dimId !== 'use') || !label) {
    return { config, filled: [], error: '取值不能为空' };
  }
  const next = cloneConfig(config);
  const values = labelValuesOf(next, dimId);
  if (values.map(String).includes(label)) {
    return { config, filled: [], error: `${label} 已经在 ${dimId} 里了` };
  }
  values.push(label);
  const filled = fillTierMatrix(next);
  return { config: filled.config, filled: filled.filled };
}

/**
 * 删一个标签取值：连带删掉矩阵里对应的行/列（留着就是死配置），
 * 若 `unknownCell.to` 指向它则退回 normal。最后一个取值不许删。
 */
export function removeTierLabelValue(config, { dim, value } = {}) {
  const dimId = String(dim || '');
  const target = String(value || '');
  if ((dimId !== 'ret' && dimId !== 'use') || !target) {
    return { config, removedCells: [], error: '取值不能为空' };
  }
  const next = cloneConfig(config);
  const values = labelValuesOf(next, dimId);
  if (!values.map(String).includes(target)) {
    return { config, removedCells: [], error: `${target} 不在 ${dimId} 里` };
  }
  if (values.length <= 1) {
    return { config, removedCells: [], error: `${dimId} 至少要留一个取值` };
  }
  const matrix = matrixOf(next);
  const removedCells = [];
  const index = values.findIndex((item) => String(item) === target);
  values.splice(index, 1);
  if (dimId === 'ret') {
    for (const use of Object.keys(matrix[target] || {})) removedCells.push(`${target}.${use}`);
    delete matrix[target];
    if (String(next.ruleEngine.unknownCell?.to || '') === target) {
      next.ruleEngine.unknownCell = { ...next.ruleEngine.unknownCell, to: 'normal' };
    }
  } else {
    for (const ret of Object.keys(matrix)) {
      if (!matrix[ret] || typeof matrix[ret] !== 'object') continue;
      if (!(target in matrix[ret])) continue;
      delete matrix[ret][target];
      removedCells.push(`${ret}.${target}`);
    }
  }
  return { config: next, removedCells };
}

/** `unknownCell` 写成对象形式（字符串旧值一并清掉），从此这条兜底真的可调。 */
export function setTierUnknownCell(config, { to, audit } = {}) {
  const next = cloneConfig(config);
  next.ruleEngine = next.ruleEngine || {};
  next.ruleEngine.unknownCell = {
    to: String(to || 'normal') || 'normal',
    audit: audit !== false,
  };
  return next;
}

function aliasesOf(config) {
  config.labels = config.labels || {};
  const current = config.labels.aliases;
  if (!current || typeof current !== 'object' || Array.isArray(current)) config.labels.aliases = {};
  return config.labels.aliases;
}

const ALIAS_DIMS = ['ret', 'use', 'size', 'sec'];

/** 四个下拉槽位拼回 `["ret:normal","use:rare"]`，空槽位不写。 */
function aliasMapping(dims) {
  const out = [];
  for (const dim of ALIAS_DIMS) {
    const value = String(dims?.[dim] || '').trim();
    if (value) out.push(`${dim}:${value}`);
  }
  return out;
}

/**
 * 普通标签 → 维度标签的别名，例如 `ARCHIVE` → `ret:normal` + `use:rare`。
 * 校验目标值必须在本维度取值里：不然 `parseTierTags` 会按 value-not-in-config 丢掉，
 * 页面上看起来配好了，实际一点用没有。
 */
export function setTierAlias(config, { alias, dims } = {}) {
  const name = String(alias || '').trim();
  if (!name) return { config, error: '别名不能为空' };
  if (/^(ret|use|size|sec):/i.test(name)) {
    return { config, error: `${name} 长得像维度标签，别名请用普通词（例如 ARCHIVE）` };
  }
  const mapped = aliasMapping(dims);
  if (!mapped.length) return { config, error: '至少给一个维度选个取值' };
  for (const item of mapped) {
    const [dim, value] = item.split(/:(.+)/);
    const allowed = labelValuesOf(config, dim).map(String);
    if (allowed.length && !allowed.includes(value)) {
      return { config, error: `${dim} 没有 ${value}，可选：${allowed.join('/')}` };
    }
  }
  const next = cloneConfig(config);
  const aliases = aliasesOf(next);
  // 只改大小写也算同一个别名，别在配置里留下 ARCHIVE 与 Archive 两条。
  const lower = name.toLowerCase();
  for (const key of Object.keys(aliases)) {
    if (key !== name && key.toLowerCase() === lower) delete aliases[key];
  }
  aliases[name] = mapped;
  return { config: next };
}

/** 删别名。最后一个删掉后把 `labels.aliases` 一并收走，免得配置里留个空壳。 */
export function removeTierAlias(config, { alias } = {}) {
  const name = String(alias || '').trim();
  const next = cloneConfig(config);
  const aliases = aliasesOf(next);
  const keys = Object.keys(aliases);
  const hit = keys.includes(name) ? name : keys.find((key) => key.toLowerCase() === name.toLowerCase());
  if (!hit) return { config, error: `${name || '空'} 不在别名里` };
  delete aliases[hit];
  if (!Object.keys(aliases).length) delete next.labels.aliases;
  return { config: next, removed: hit };
}

// ---- 撤副本 / 再平衡（先复制后删，账本只追加） ----

/** 目标卷上某个落点的绝对路径：`<盘符>:\ufs\<remotePath>`。 */
export function copyAbsolutePath(letter, remotePath) {
  const drive = String(letter || '').replace(/:$/, '').trim().toUpperCase();
  const rel = String(remotePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!drive || !rel) return '';
  return `${drive}:\\${TIER_ROOT_DIRNAME}\\${rel.split('/').join('\\')}`;
}

/**
 * 把一批文件送进回收站：服务端要求每个 path 都是 dir 的**直接子项**，
 * 所以先按文件各自的父目录分组（同一父目录再按 10 个一批），逐个目录调用。
 * 返回成功/失败明细——失败必须能落到提示里，不能默默当成删掉了。
 */
async function trashFilesUnder(api, letter, items = []) {
  const groups = new Map();
  for (const item of items) {
    const remotePath = String(item?.remotePath || '').replace(/\\/g, '/');
    const abs = copyAbsolutePath(letter, remotePath);
    if (!abs) continue;
    const cut = abs.lastIndexOf('\\');
    const dirAbs = cut > 2 ? abs.slice(0, cut) : abs;
    const groupKey = dirAbs.toLowerCase();
    if (!groups.has(groupKey)) groups.set(groupKey, { dir: dirAbs, items: [] });
    groups.get(groupKey).items.push({ ...item, abs });
  }
  const trashed = [];
  const failures = [];
  if (!groups.size) return { trashed, failures };

  // 这些目录未必在本次会话里「打开」过，先统一放行；服务端仍会逐个校验子项关系。
  await api('/api/fs/allow', {
    method: 'POST',
    body: JSON.stringify({ paths: [...new Set([...groups.values()].map((group) => group.dir))] }),
  });

  for (const group of groups.values()) {
    for (let index = 0; index < group.items.length; index += TRASH_BATCH_SIZE) {
      const chunk = group.items.slice(index, index + TRASH_BATCH_SIZE);
      let rows = [];
      try {
        const trash = await api('/api/trash', {
          method: 'POST',
          body: JSON.stringify({ dir: group.dir, paths: chunk.map((item) => item.abs) }),
        });
        rows = Array.isArray(trash?.results) ? trash.results : [];
      } catch (error) {
        for (const item of chunk) failures.push({ ...item, error: error?.message || String(error) });
        continue;
      }
      for (const [offset, item] of chunk.entries()) {
        if (rows[offset]?.ok === true) trashed.push(item);
        else failures.push({ ...item, error: rows[offset]?.error || '回收站没有接受' });
      }
    }
  }
  if (trashed.length) {
    // 文件走了，镜像目录可能整个变空壳：顺手从深往浅摘掉，只删空的。
    await pruneEmptyDirs(api, letter, trashed.map((item) => item.remotePath));
  }
  return { trashed, failures };
}

/**
 * 删完文件之后，把镜像落点里因此变空的目录从深往浅摘掉。
 *
 * 只做收尾：清不掉（非空 / 权限）一律当没事，绝不因为清目录失败去改动作的成败。
 * 候选路径都在 `<盘符>:\ufs\` 下，服务端还会再校验一次段数与位置。
 */
async function pruneEmptyDirs(api, letter, remotePaths = []) {
  const upper = String(letter || '').replace(/:.*$/, '').toUpperCase();
  if (!upper || !remotePaths.length) return { removed: [] };
  const candidates = [];
  const seen = new Set();
  for (const remotePath of remotePaths) {
    const parts = String(remotePath || '').replace(/\\/g, '/').split('/').filter(Boolean);
    // 从文件的父目录一路往上，到 <层>/<年> 为止；层根和 ufs 根本身不动。
    for (let depth = parts.length - 1; depth >= 2; depth -= 1) {
      const rel = parts.slice(0, depth).join('/');
      const abs = `${upper}:\\ufs\\${rel.replace(/\//g, '\\')}`;
      const k = abs.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      candidates.push(abs);
    }
  }
  if (!candidates.length) return { removed: [] };
  try {
    const result = await api('/api/rmdir-empty', { method: 'POST', body: JSON.stringify({ paths: candidates }) });
    return { removed: Array.isArray(result?.removed) ? result.removed : [] };
  } catch {
    return { removed: [] };
  }
}

/** 一句话概括回收站结果：成功多少、第一个失败原因。 */
function describeTrash(trash, paths) {
  const results = Array.isArray(trash?.results) ? trash.results : [];
  const failed = results.filter((row) => !row.ok);
  if (trash?.ok === true && !failed.length) return { ok: true, message: '', results };
  const first = failed[0];
  return {
    ok: false,
    message: first?.error || `回收站没有接受 ${paths?.length || 0} 项中的 ${failed.length} 项`,
    results,
  };
}

/**
 * 退役原版：把源盘上那份送进回收站。
 *
 * 前提由判定层把住（要求层已达标、bundle 的 hash 与副本记录对得上）；这里只做执行。
 * 不记账：源本来就没有副本记录，删掉之后靠存在性核对自然变成 ghost，页面如实显示
 * 「原版不在了」，而不是继续假装它在。
 */
export async function runRetireSource({ item } = {}, { api, status } = {}) {
  if (typeof api !== 'function') throw new Error('缺少 api 通道，无法执行');
  const abs = String(item?.path || '');
  const letter = String(item?.letter || '').replace(/:$/, '').toUpperCase();
  const name = String(item?.name || abs.split(/[\\/]/).pop() || '');
  if (!abs || !letter) throw new Error('这条退役计划缺源文件路径');
  const cut = abs.lastIndexOf('\\');
  const dir = cut > 3 ? abs.slice(0, cut) : abs;

  await api('/api/fs/allow', { method: 'POST', body: JSON.stringify({ paths: [dir, abs] }) });
  const trash = await api('/api/trash', { method: 'POST', body: JSON.stringify({ dir, paths: [abs] }) });
  const described = describeTrash(trash, [abs]);
  if (!described.ok) {
    const message = `退役 ${name} 失败：${described.message}`;
    if (typeof status === 'function') status(message, true);
    return { ok: false, message };
  }

  const message = `已退役原版 ${name}（${letter}:），归档层那几份没动`;
  if (typeof status === 'function') status(message);
  return { ok: true, message };
}

const canRetireRow = (row) => row?.retirable === true || (row?.retirable == null && row?.hashOk === true);

/** 文件所在目录（绝对路径），`absDir` 缺字段时的兜底。 */
function dirOfPath(abs) {
  const text = String(abs || '').replace(/\//g, '\\').replace(/\\+$/, '');
  const cut = text.lastIndexOf('\\');
  return cut > 2 ? text.slice(0, cut) : '';
}

/**
 * 子树判定：`absDir` 等于 `root`，或者落在 `root` 下面。
 *
 * 必须按目录边界比，不能用 `startsWith(root)`：那样 `C:\apps` 会连 `C:\apps2` 一起吞进来。
 * 大小写不敏感（Windows 路径），尾部反斜杠先去掉再比。
 */
export function dirInSubtree(absDir, root) {
  const dir = String(absDir || '').replace(/\\+$/, '').toLowerCase();
  const base = String(root || '').replace(/\\+$/, '').toLowerCase();
  if (!dir || !base) return false;
  return dir === base || dir.startsWith(`${base}\\`);
}

/**
 * 从「原版该退役」的候选里挑出此刻真能退的那些（有源路径、有盘符、hash 对得上）。
 *
 * 给了 `root` 就只挑这棵子树里的——目录行上「退役这层可退的 N 个」用它，
 * 计数口径与 `planRedundancy` 的 `retireDirs[].retirable`（子树口径）一致。
 */
export function pickRetirable(rows, root = '') {
  const list = Array.isArray(rows) ? rows : [];
  return list.filter((row) => {
    if (!row?.path || !row?.letter || !canRetireRow(row)) return false;
    if (!root) return true;
    return dirInSubtree(row.absDir || dirOfPath(row.path), root);
  });
}

/**
 * 整目录送回收站的判定（纯函数，不碰文件系统）。
 *
 * 输入是「刚现读的盘上内容」（`files` / `dirs`，绝对路径）和「这次要退的文件」（`retire`）。
 * 一个目录能整棵送，条件是它下面**现在**每一个文件都在 `retire` 里；只要有一个不在
 * （评估之后新进来的、本来就没副本的、被跳过没看的），这个目录连同它的所有祖先都不能整棵送——
 * 整棵删会把它一起删掉。
 *
 * 只取最靠上的那几个：祖先已经整棵送了，就不必再单独列后代。
 * 返回 `sweeps: [{ dir, files }]`（每个目录带它下面的文件）和 `keep`（还得逐个送的文件）。
 * 空目录不在这里处理，仍交给 `/api/rmdir-empty`。
 */
export function planDirSweeps({ root, files = [], dirs = [], retire = [] } = {}) {
  const norm = (value) => String(value || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const rootKey = norm(root);
  const list = Array.isArray(files) ? files.map(String) : [];
  if (!rootKey) return { sweeps: [], keep: list };

  const retireSet = new Set((Array.isArray(retire) ? retire : []).map(norm));
  const dirByKey = new Map();
  for (const dir of dirs) dirByKey.set(norm(dir), String(dir));
  if (!dirByKey.has(rootKey)) dirByKey.set(rootKey, String(root));

  // 从某个目录一路往上，收到 root（含 root）；不在 root 下面的目录直接不算。
  const chainOf = (start) => {
    const out = [];
    let cur = String(start);
    for (let guard = 0; cur && guard < 64; guard += 1) {
      const key = norm(cur);
      if (key !== rootKey && !key.startsWith(`${rootKey}\\`)) break;
      out.push(cur);
      if (key === rootKey) break;
      const cut = cur.lastIndexOf('\\');
      if (cut <= 0) break;
      cur = cur.slice(0, cut);
    }
    return out;
  };

  const stats = new Map();
  for (const file of list) {
    const cut = file.lastIndexOf('\\');
    const chain = cut > 0 ? chainOf(file.slice(0, cut)) : [];
    if (!chain.length) continue;
    const inRetire = retireSet.has(norm(file));
    for (const dir of chain) {
      const key = norm(dir);
      if (!stats.has(key)) stats.set(key, { total: 0, covered: 0 });
      const row = stats.get(key);
      row.total += 1;
      if (inRetire) row.covered += 1;
    }
  }

  const covered = [...stats.entries()]
    .filter(([, row]) => row.total > 0 && row.total === row.covered)
    .map(([key]) => dirByKey.get(key) || key)
    .sort((a, b) => a.split('\\').length - b.split('\\').length);

  const picked = [];
  for (const dir of covered) {
    const key = norm(dir);
    if (picked.some((hit) => key === norm(hit) || key.startsWith(`${norm(hit)}\\`))) continue;
    picked.push(dir);
  }

  const under = (file, dirKey) => norm(file).startsWith(`${dirKey}\\`);
  const sweeps = picked.map((dir) => ({ dir, files: list.filter((file) => under(file, norm(dir))) }));
  const keep = list.filter((file) => !picked.some((dir) => under(file, norm(dir))));
  return { sweeps, keep };
}

/**
 * 退役整棵目录：把子树里每个可退役的文件送进回收站，再把腾空的目录自底向上摘掉。
 *
 * 只在这棵树里**每个**文件都能退时按钮才出现（判定在 `planRedundancy` 的 `retireDirs`），
 * 所以这里不再挑三拣四：传进来的 `rows` 就是这棵树的全部文件。
 * 一组（同一父目录）失败就停在那组并报出来——不能把半个目录删掉还说成功。
 * 清目录复用 `/api/rmdir-empty`：服务端只认「刚被这次删除腾空的那棵树」，不是通用删目录口子。
 *
 * 整目录送：先 `/api/subtree` 现读一遍这棵树，`planDirSweeps` 只有「现在的每个文件都在
 * 清单里」才把那个目录整个送进回收站（一次请求、可整棵还原），否则退回逐个文件。
 * 读不到 / 看不全（软链、读不进的子目录、超过上限）一律不整棵送——不拿快照赌删除范围。
 */
export async function runRetireDir({ dir, rows } = {}, deps = {}) {
  return runRetireTree({ root: String(dir || ''), rows, removeDirs: true, keepGoing: false }, deps);
}

/**
 * 按范围退役（「退役这层可退的 N 个」）：删法和 `runRetireDir` 同一条路——
 * 先现读子树、整棵都在清单里的目录整棵送，剩下的逐片送。
 *
 * 两处不同，都是这条路的语义决定的：
 * 1. 不摘目录：子树里还有退不了的文件，摘了就把它们变成父目录没了的碎片；
 * 2. 失败不打断：某一个目录失败只记下来，继续送后面的，最后汇总报。
 */
export async function runRetireScope({ root, rows } = {}, deps = {}) {
  return runRetireTree({ root: String(root || ''), rows, removeDirs: false, keepGoing: true }, deps);
}

/**
 * 退役一棵树的执行体：整棵优先、逐片兜底。
 *
 * `removeDirs` 决定删完要不要摘空壳目录；`keepGoing` 决定某一组失败是停下还是记账继续。
 */
export async function runRetireTree({ root: rootInput, rows, removeDirs = true, keepGoing = false } = {}, { api, status } = {}) {
  if (typeof api !== 'function') throw new Error('缺少 api 通道，无法执行');
  const root = String(rootInput || '');
  const list = (Array.isArray(rows) ? rows : []).filter((row) => row?.path && canRetireRow(row));
  if (!root || !list.length) throw new Error('这棵目录没有可退役的文件');

  // 1) 现读这棵树，决定哪些目录可以整棵送。
  //    根未必在本会话里打开过（退役页是评估出来的路径），先放行一次，`/api/subtree` 才读得到。
  try {
    await api('/api/fs/allow', { method: 'POST', body: JSON.stringify({ paths: [root] }) });
  } catch {
    // 放行失败照旧去读；读不到也只是退回逐个送，不影响正确性。
  }
  let plan = { sweeps: [], keep: [] };
  try {
    const scan = await api(`/api/subtree?path=${encodeURIComponent(root)}`);
    if (scan?.exists && !scan.partial) {
      const absOf = (rel) => (rel ? `${root}\\${String(rel).replace(/\//g, '\\')}` : root);
      plan = planDirSweeps({
        root,
        files: (scan.files || []).map(absOf),
        dirs: (scan.dirs || []).map(absOf),
        retire: list.map((row) => String(row.path)),
      });
    }
  } catch {
    // 服务端没这个口子、或这棵树当前没放行：按老路子逐个送，不影响正确性。
  }

  const normPath = (value) => String(value || '').toLowerCase();
  const sweptFiles = new Set();

  // 2) 整棵目录直接进回收站；送不成的，那批文件留在 `rest` 里逐个送。
  const swept = [];
  for (const item of plan.sweeps) {
    const parent = item.dir.slice(0, item.dir.lastIndexOf('\\'));
    if (!parent) continue;
    try {
      await api('/api/fs/allow', { method: 'POST', body: JSON.stringify({ paths: [parent, item.dir] }) });
      const trash = await api('/api/trash', { method: 'POST', body: JSON.stringify({ dir: parent, paths: [item.dir] }) });
      const described = describeTrash(trash, [item.dir]);
      if (!described.ok) throw new Error(described.message);
      swept.push({ dir: item.dir, files: item.files.length });
      for (const file of item.files) sweptFiles.add(normPath(file));
    } catch {
      // 有文件被占用、或整棵被拒：这一棵退回逐个送，不在这里判死。
    }
  }

  const rest = list.filter((row) => !sweptFiles.has(normPath(row.path)));
  const sweptCount = swept.reduce((sum, item) => sum + item.files, 0);

  // 3) 剩下的逐个（同一父目录按 10 个一片）送。
  const groups = new Map();
  for (const row of rest) {
    const abs = String(row.path);
    const cut = abs.lastIndexOf('\\');
    if (cut <= 3) continue;
    const parent = abs.slice(0, cut);
    const k = parent.toLowerCase();
    if (!groups.has(k)) groups.set(k, { dir: parent, paths: [], seen: new Set() });
    const group = groups.get(k);
    // 同一份文件可能在清单里出现多次（多个 bundle 记了同一条源路径）：
    // 重复送会把「第二次 404」带进来，所以先按路径去重。
    const pathKey = abs.toLowerCase();
    if (group.seen.has(pathKey)) continue;
    group.seen.add(pathKey);
    group.paths.push(abs);
  }
  if (rest.length && !groups.size) throw new Error('这些文件没有可用的父目录');

  // 组目录 → 这棵树的根：这一段链就是「这组删完之后可能要清的空壳」，
  // 随 trash 一起报备给服务端，`rmdir-empty` 才认它们；根以上一个都不碰。
  const rootKey = root.toLowerCase();
  const chainToRoot = (start) => {
    const out = [];
    let cur = start;
    for (let guard = 0; cur && guard < 32; guard += 1) {
      const k = cur.toLowerCase();
      if (k !== rootKey && !k.startsWith(`${rootKey}\\`)) break;
      out.push(cur);
      if (k === rootKey) break;
      const cut = cur.lastIndexOf('\\');
      if (cut <= 0) break;
      cur = cur.slice(0, cut);
    }
    return out;
  };

  const done = [];
  const gone = [];
  const failures = [];
  for (const group of groups.values()) {
    const rmdirDirs = chainToRoot(group.dir);
    await api('/api/fs/allow', { method: 'POST', body: JSON.stringify({ paths: [group.dir, ...group.paths] }) });
    // 回收站接口一次最多收 10 项（服务端护栏，误勾选时把影响面压到最小）：
    // 一个目录里常有好几十个文件，整组塞过去会被整片拒掉。这里按 10 个一片送。
    //
    // 清单是「评估那一刻」的快照，里面可能已经有文件被删过 / 挪走了。
    // 服务端一遇到不存在的路径就整单 404（先全量校验，一个都不删），
    // 那会让同一片里 9 个还在的文件也被挡住——所以把「文件不存在」的那一个
    // 挑出来记成跳过，其余重试；跳过不是失败，它本来就已经不用退了。
    const landedTotal = () => done.reduce((sum, item) => sum + item.landed, 0);
    let landed = 0;
    let pending = [...group.paths];
    while (pending.length) {
      const chunk = pending.slice(0, TRASH_BATCH_SIZE);
      const sliceNo = Math.floor((group.paths.length - pending.length) / TRASH_BATCH_SIZE) + 1;
      let described;
      let missing = '';
      try {
        const trash = await api('/api/trash', { method: 'POST', body: JSON.stringify({ dir: group.dir, paths: chunk, rmdirDirs }) });
        described = describeTrash(trash, chunk);
      } catch (error) {
        const text = error?.message || String(error);
        const found = /文件不存在[：:]\s*(.+)$/.exec(text);
        if (error?.status === 404 && found) missing = found[1].trim();
        described = { ok: false, message: text, results: [] };
      }
      if (missing) {
        const key = missing.toLowerCase();
        const rest = pending.filter((path) => path.toLowerCase() !== key);
        if (rest.length === pending.length) {
          // 报了不存在的路径，却不在这一片里：换个理由重试没有意义，直接算失败。
          missing = '';
        } else {
          gone.push(missing);
          pending = rest;
          continue;
        }
      }
      const rows = Array.isArray(described.results) ? described.results : [];
      const okRows = rows.filter((row) => row?.ok === true);
      const goneRows = rows.filter((row) => row?.ok !== true && /文件不存在/.test(String(row?.error || '')));
      landed += okRows.length;
      if (!described.ok && okRows.length + goneRows.length !== chunk.length) {
        const where = group.paths.length > TRASH_BATCH_SIZE ? `，第 ${sliceNo} 片` : '';
        if (keepGoing) {
          // 范围退役：这一片失败只记账，接着送后面的组——这条路要的是「能退的都退掉」，
          // 一片失败不该把后面几十个能干的一起挡住。
          failures.push(`${group.dir}${where}：${described.message}`);
          break;
        }
        const message = `退役整棵停在第 ${done.length + 1} 组（${group.dir}${where}）：${described.message}`;
        if (typeof status === 'function') status(message, true);
        return { ok: false, message, trashed: landedTotal() + landed + sweptCount, skipped: gone.length, removed: 0, swept: swept.length };
      }
      if (goneRows.length) {
        for (const row of goneRows) gone.push(String(row?.path || ''));
      }
      pending = pending.slice(chunk.length);
    }
    done.push({ ...group, landed, rmdirDirs });
  }

  // 自底向上：从各组的父目录一路收到这棵树的根，根以上一个都不碰。
  // 整棵送掉的目录也要把它的父目录链路带上——那一棵走了之后父目录可能就空了。
  const dirs = new Set();
  for (const group of done) {
    for (const item of group.rmdirDirs) dirs.add(item);
  }
  for (const item of swept) {
    const parent = item.dir.slice(0, item.dir.lastIndexOf('\\'));
    for (const dir of chainToRoot(parent)) dirs.add(dir);
  }
  const ordered = [...dirs].sort((a, b) => b.split('\\').length - a.split('\\').length);
  let removed = 0;
  // 范围退役不摘目录：子树里还留着退不了的文件，摘了就是「父目录没了」的碎片。
  if (removeDirs && ordered.length) {
    try {
      const out = await api('/api/rmdir-empty', { method: 'POST', body: JSON.stringify({ paths: ordered }) });
      removed = Array.isArray(out?.removed) ? out.removed.length : 0;
    } catch {
      // 清目录失败不影响「文件已经退役」这件事，只是源盘上留下空壳，页面上看得出来。
    }
  }

  const total = done.reduce((sum, item) => sum + item.landed, 0) + sweptCount;
  const skipped = gone.length;
  const sweepNote = swept.length ? `，其中 ${swept.length} 个目录整棵进回收站` : '';
  if (keepGoing) {
    const message = `已退役 ${root} 里现在能退的 ${total} 个文件${sweepNote}${skipped ? `，另有 ${skipped} 个评估之后已经不在（跳过）` : ''}${failures.length ? `，${failures.length} 片失败（${failures[0]}）` : ''}；腾空的目录不摘（这棵树下还有退不了的），归档层那几份没动`;
    if (typeof status === 'function') status(message, failures.length > 0);
    return { ok: failures.length === 0, message, trashed: total, skipped, removed: 0, swept: swept.length, failed: failures.length };
  }
  const message = `已退役 ${root} 整棵 ${total} 个文件${sweepNote}${skipped ? `，另有 ${skipped} 个评估之后已经不在（跳过）` : ''}${removed ? `，顺手摘掉 ${removed} 个空目录` : ''}；归档层那几份没动`;
  if (typeof status === 'function') status(message);
  return { ok: true, message, trashed: total, skipped, removed, swept: swept.length };
}

/**
 * 撤掉一份副本：文件进回收站（可还原），再写一条 `status:'deleted'` 的记录。
 *
 * 顺序不能反：先删文件再写记录，中途断掉就会出现「记录说在、文件没了」的假事实，
 * 而 `diffSpec` 正是拿记录判断「还差几份」的。反过来断掉最多是记录还当它是 active。
 */
export async function runDropCopy({ record, letter } = {}, { api, status, connected } = {}) {
  if (typeof api !== 'function') throw new Error('缺少 api 通道，无法执行');
  const fileKey = String(record?.fileKey || '');
  const targetId = String(record?.targetId || '');
  const remotePath = String(record?.remotePath || '');
  if (!fileKey || !targetId || !remotePath) throw new Error('这条副本记录缺 fileKey / targetId / remotePath，撤不了');
  const abs = copyAbsolutePath(letter, remotePath);
  if (!abs) throw new Error('不知道这块盘是哪个盘符，撤不了');
  const dir = abs.slice(0, abs.lastIndexOf('\\'));
  const name = String(record.remoteName || remotePath.split('/').pop() || fileKey);

  // 目录与文件都要先放行一次：回收站接口要求 dir 在本会话里打开过。
  await api('/api/fs/allow', { method: 'POST', body: JSON.stringify({ paths: [dir, abs] }) });
  const trash = await api('/api/trash', { method: 'POST', body: JSON.stringify({ dir, paths: [abs] }) });
  const described = describeTrash(trash, [abs]);
  if (!described.ok) {
    const message = `撤 ${name} 失败：${described.message}`;
    if (typeof status === 'function') status(message, true);
    return { ok: false, message, records: [] };
  }

  const conn = connected || getConnectedFs();
  if (!conn?.fp) return { ok: false, message: `${name} 已进回收站，但数据组未就绪，没有记账（看板仍会当成还有一份）`, records: [] };
  const rec = makeCopyRecord({
    fileKey,
    contentHash: record.contentHash,
    size: record.size,
    targetId,
    targetKind: record.targetKind || 'volume',
    remotePath,
    status: 'deleted',
  });
  if (!rec) return { ok: false, message: `${name} 已进回收站，但记录缺 hash，没改账`, records: [] };
  try {
    await appendCopyRecords(conn, { targetId: rec.targetId, records: [rec] });
  } catch (error) {
    return { ok: false, message: `${name} 已进回收站，但副本记账失败：${error?.message || error}`, records: [] };
  }
  const message = `已撤掉 ${name}（${targetId}），记录标 deleted，空间回到回收站之后才算真正释放`;
  if (typeof status === 'function') status(message);
  await pruneEmptyDirs(api, letter, [remotePath]);
  return { ok: true, record: rec, records: [rec], message };
}

/**
 * 把一份副本从一块盘搬到另一块盘（再平衡的最小一步）。
 *
 * 四步顺序固定：复制并校验 → 写新 active 记录 → 删旧文件 → 写旧 deleted 记录。
 * 第 3 步失败时停在「两份都在」，并把话说明白；绝不在没复制成功时先删旧文件。
 */
export async function runMigrateCopy(move = {}, { api, status, connected } = {}) {
  if (typeof api !== 'function') throw new Error('缺少 api 通道，无法执行');
  const fileKey = String(move.fileKey || '');
  const remotePath = String(move.remotePath || '');
  const fromDiskId = String(move.fromDiskId || '');
  const toDiskId = String(move.toDiskId || '');
  const fromLetter = String(move.fromLetter || '').replace(/:$/, '').toUpperCase();
  const toLetter = String(move.toLetter || '').replace(/:$/, '').toUpperCase();
  const name = String(move.name || remotePath.split('/').pop() || fileKey);
  if (!fileKey || !remotePath || !fromDiskId || !toDiskId) throw new Error('这条迁移计划缺 fileKey / remotePath / 盘');
  if (!fromLetter || !toLetter) throw new Error('迁移两端都得有盘符');
  if (fromDiskId === toDiskId) throw new Error('迁移两端是同一块盘');

  const sourcePath = copyAbsolutePath(fromLetter, remotePath);
  const destRoot = destRootFor(toLetter);
  await api('/api/fs/allow', { method: 'POST', body: JSON.stringify({ paths: [sourcePath] }) });
  const result = await api('/api/tier/copy', {
    method: 'POST',
    body: JSON.stringify({ sourcePath, destRoot, destRel: remotePath }),
  });
  if (result?.ok !== true) {
    const message = `搬 ${name} 到 ${toLetter}: 失败：${result?.reason || result?.action || '未知原因'}`;
    if (typeof status === 'function') status(message, true);
    return { ok: false, message, records: [] };
  }

  const conn = connected || getConnectedFs();
  if (!conn?.fp) return { ok: false, message: `${name} 已复制到 ${toLetter}:，但数据组未就绪，没有记账`, records: [] };
  const hash = result.hash || move.contentHash;
  const size = Number(result.size) || Number(move.size) || 0;
  const added = makeCopyRecord({
    fileKey,
    contentHash: hash,
    size,
    targetId: toDiskId,
    targetKind: 'volume',
    remotePath,
    status: 'active',
  });
  if (!added) return { ok: false, message: `${name} 已复制到 ${toLetter}:，但记录缺 hash，没有记账`, records: [] };
  try {
    await appendCopyRecords(conn, { targetId: added.targetId, records: [added] });
  } catch (error) {
    return { ok: false, message: `${name} 已复制到 ${toLetter}:，但新记录写失败：${error?.message || error}（两份都在）`, records: [] };
  }

  // 到这里新盘已有实体 + 记录，才允许动旧盘。
  const oldAbs = sourcePath;
  const oldDir = oldAbs.slice(0, oldAbs.lastIndexOf('\\'));
  await api('/api/fs/allow', { method: 'POST', body: JSON.stringify({ paths: [oldDir, oldAbs] }) });
  const trash = await api('/api/trash', { method: 'POST', body: JSON.stringify({ dir: oldDir, paths: [oldAbs] }) });
  const described = describeTrash(trash, [oldAbs]);
  if (!described.ok) {
    const message = `${name} 已在 ${toLetter}: 落地并记账，但旧文件没删成（${described.message}）——两份都还在，可以再点一次`;
    if (typeof status === 'function') status(message, true);
    return { ok: false, message, records: [added] };
  }

  const removed = makeCopyRecord({
    fileKey,
    contentHash: hash,
    size,
    targetId: fromDiskId,
    targetKind: 'volume',
    remotePath,
    status: 'deleted',
  });
  let records = [added];
  if (removed) {
    try {
      await appendCopyRecords(conn, { targetId: removed.targetId, records: [removed] });
      records = [added, removed];
    } catch (error) {
      return {
        ok: false,
        message: `${name} 已搬到 ${toLetter}:，旧文件也已删除，但旧盘的 deleted 记账失败：${error?.message || error}`,
        records,
      };
    }
  }
  const message = `已把 ${name}（${formatMoved(size)}）从 ${fromLetter}: 搬到 ${toLetter}:：先复制校验、再删旧`;
  if (typeof status === 'function') status(message);
  return { ok: true, records, record: added, message };
}

/**
 * 按目录搬：一个目录（含子树里的文件清单）一次请求搬到另一块盘的同一相对位置。
 *
 * 为什么以目录为单位：文件级搬运会把一个目录拆得七零八落——只搬走两三个大文件、
 * 剩下的留在满盘上，既看不出「这个目录到底在哪儿」，中断以后也没法按目录复核。
 * 顺序仍然是「先复制校验 → 记新盘 active → 删旧文件 → 记旧盘 deleted」，与单文件一致。
 */
export async function runMigrateDir(move = {}, deps = {}) {
  const { api, status, connected } = deps;
  if (typeof api !== 'function') throw new Error('缺少 api 通道，无法执行');
  const dirRel = String(move.dirRel || '').replace(/\\/g, '/');
  const files = (Array.isArray(move.files) ? move.files : [])
    .filter((file) => file?.fileKey && file?.remotePath);
  const fromDiskId = String(move.fromDiskId || '');
  const toDiskId = String(move.toDiskId || '');
  const fromLetter = String(move.fromLetter || '').replace(/:$/, '').toUpperCase();
  const toLetter = String(move.toLetter || '').replace(/:$/, '').toUpperCase();
  if (!dirRel || !files.length) throw new Error('这条搬迁计划缺目录或文件清单');
  if (!fromDiskId || !toDiskId || fromDiskId === toDiskId) throw new Error('搬迁两端必须是两块不同的盘');
  if (!fromLetter || !toLetter) throw new Error('搬迁两端都得有盘符');

  const sourceDir = copyAbsolutePath(fromLetter, dirRel);
  const destRoot = destRootFor(toLetter);
  await api('/api/fs/allow', { method: 'POST', body: JSON.stringify({ paths: [sourceDir] }) });

  const results = [];
  for (let index = 0; index < files.length; index += COPY_BATCH_SIZE) {
    const chunk = files.slice(index, index + COPY_BATCH_SIZE);
    const batch = await api('/api/tier/copy-batch', {
      method: 'POST',
      body: JSON.stringify({
        destRoot,
        items: chunk.map((file) => ({
          sourcePath: copyAbsolutePath(fromLetter, file.remotePath),
          rel: String(file.remotePath).split('/').pop() || '',
          destRel: file.remotePath,
        })),
      }),
    });
    const rows = Array.isArray(batch?.results) ? batch.results : [];
    results.push(...rows.map((row, offset) => ({ ...row, file: chunk[offset] || null })));
    if (batch?.ok !== true) break;
  }

  const copied = results.filter((row) => row.ok === true);
  const failed = results.filter((row) => row.ok !== true);
  const dirName = dirRel.split('/').pop() || dirRel;

  const conn = connected || getConnectedFs();
  const writeRecords = async (rows, targetId, statusOf) => {
    if (!conn?.fp) return { written: [], error: '数据组未就绪' };
    const records = rows
      .map((row) => makeCopyRecord({
        fileKey: row.file?.fileKey,
        contentHash: row.hash || row.file?.contentHash,
        size: Number(row.size) || Number(row.file?.size) || 0,
        targetId,
        targetKind: 'volume',
        remotePath: row.destRel || row.file?.remotePath,
        status: statusOf,
      }))
      .filter(Boolean);
    if (!records.length) return { written: [], error: '记录缺 hash' };
    try {
      await appendCopyRecords(conn, { targetId, records });
      return { written: records, error: '' };
    } catch (error) {
      return { written: [], error: error?.message || String(error) };
    }
  };

  if (failed.length) {
    // 以目录为单位搬，必须整目录成功才算成功；失败时旧文件一个都不删，只把已经复制过去的那部分记上账。
    const active = await writeRecords(copied, toDiskId, 'active');
    const message = `搬目录 ${dirName} 时停了：${copied.length}/${files.length} 份已复制到 ${toLetter}:，${failed.length} 份失败（${failed[0]?.reason || failed[0]?.action || '未知原因'}）；旧文件一个都没删${active.error ? `，新记录也没记上（${active.error}）` : ''}`;
    if (typeof status === 'function') status(message, true);
    return { ok: false, records: active.written, message };
  }

  const added = await writeRecords(copied, toDiskId, 'active');
  if (added.error) {
    return {
      ok: false,
      records: [],
      message: `${dirName}（${copied.length} 份）已复制到 ${toLetter}:，但新记录写失败：${added.error}（两份都在，旧文件没删）`,
    };
  }

  // 到这里新盘已有实体 + 记录，才允许动旧盘。
  // 回收站接口只收「dir 的直接子项」，而再平衡的单位是 <层>/<年>/<vol_卷>，
  // 里面的文件通常是嵌套的（Users\vivia\Documents\…）。直接把根目录 + 嵌套文件发过去，
  // 服务端会以「只能删除当前目录下的直接子项」整批拒掉——旧文件留在盘上、账也没标 deleted，
  // 页面上就还是两份 active。所以按文件各自的父目录分组再删。
  const { trashed, failures: trashFailures } = await trashFilesUnder(api, fromLetter, copied.map((row) => ({
    row,
    remotePath: row.destRel || row.file?.remotePath,
  })));

  const trashedKeys = new Set(trashed.map((item) => String(item.remotePath).toLowerCase()));
  const removed = trashed.length
    ? await writeRecords(
      copied.filter((row) => trashedKeys.has(String(row.destRel || row.file?.remotePath).toLowerCase())),
      fromDiskId,
      'deleted',
    )
    : { written: [], error: '' };

  const records = [...added.written, ...removed.written];
  if (trashFailures.length) {
    const message = `${dirName} 已在 ${toLetter}: 落地并记账，但旧盘还有 ${trashFailures.length}/${copied.length} 份没删掉（${trashFailures[0].error}）——两份都还在，可以再点一次`;
    if (typeof status === 'function') status(message, true);
    return { ok: false, records, message };
  }
  if (removed.error) {
    return {
      ok: false,
      records,
      message: `${dirName} 已搬到 ${toLetter}:，旧文件也已删除，但旧盘的 deleted 记账失败：${removed.error}`,
    };
  }
  const message = `已把目录 ${dirName}（${files.length} 份，${formatMoved(move.totalBytes || move.size || 0)}）从 ${fromLetter}: 搬到 ${toLetter}:：先复制校验、再删旧`;
  if (typeof status === 'function') status(message);
  return { ok: true, records, message };
}

/** 按目录撤：整个目录里的文件一起进回收站，再逐份写 deleted 记录。 */
export async function runDropDir(move = {}, deps = {}) {
  const { api, status, connected } = deps;
  if (typeof api !== 'function') throw new Error('缺少 api 通道，无法执行');
  const dirRel = String(move.dirRel || '').replace(/\\/g, '/');
  const files = (Array.isArray(move.files) ? move.files : []).filter((file) => file?.fileKey && file?.remotePath);
  const fromDiskId = String(move.fromDiskId || '');
  const fromLetter = String(move.fromLetter || '').replace(/:$/, '').toUpperCase();
  if (!dirRel || !files.length) throw new Error('这条撤销计划缺目录或文件清单');
  if (!fromDiskId || !fromLetter) throw new Error('不知道这块盘和盘符，撤不了');

  const dirName = dirRel.split('/').pop() || dirRel;
  const conn = connected || getConnectedFs();
  // 同一条纪律：回收站只收「dir 的直接子项」，嵌套文件按各自父目录分组删。
  const { trashed, failures } = await trashFilesUnder(api, fromLetter, files);
  if (!trashed.length) {
    const message = `撤目录 ${dirName} 失败：${failures[0]?.error || '回收站没有接受任何一项'}`;
    if (typeof status === 'function') status(message, true);
    return { ok: false, records: [], message };
  }
  if (!conn?.fp) {
    return { ok: false, records: [], message: `${dirName} 已有 ${trashed.length} 份进回收站，但数据组未就绪，没有记账` };
  }
  const records = trashed
    .map((item) => makeCopyRecord({
      fileKey: item.file?.fileKey || item.fileKey,
      contentHash: item.file?.contentHash || item.contentHash,
      size: item.file?.size ?? item.size,
      targetId: fromDiskId,
      targetKind: 'volume',
      remotePath: item.remotePath || item.file?.remotePath,
      status: 'deleted',
    }))
    .filter(Boolean);
  try {
    await appendCopyRecords(conn, { targetId: fromDiskId, records });
  } catch (error) {
    return { ok: false, records: [], message: `${dirName} 已进回收站，但记账失败：${error?.message || error}` };
  }
  const message = failures.length
    ? `撤掉目录 ${dirName} 里的 ${trashed.length}/${files.length} 份，${failures.length} 份没删成（${failures[0].error}）`
    : `已撤掉目录 ${dirName}（${trashed.length} 份），记录标 deleted，空间回到回收站之后才算真正释放`;
  if (typeof status === 'function') status(message, failures.length > 0);
  return { ok: failures.length === 0, records, message };
}

/**
 * 目录列不出来时，从 `<盘符>:\ufs` 往下逐级确认「这条路径到底存不存在」。
 *
 * 光看 list 报错分不清两件事：路径真没了（ENOENT），还是路径在、只是读不进去（权限/IO）。
 * 这两种的结论完全相反——前者文件必然不在（可以标 deleted），后者什么都不能说。
 * 做法是拿一个确定可读的祖先（根已经列成功过）往下走：走到某一级、父目录里没有这个名字，
 * 就证明路径确实不存在；一路都在、只有目标目录列不出来，那就是权限问题，判「说不清」。
 */
async function walkToDir(api, rootAbs, dirAbs) {
  const root = String(rootAbs).replace(/[\\/]+$/, '');
  const target = String(dirAbs).replace(/[\\/]+$/, '');
  if (!target.toLowerCase().startsWith(`${root.toLowerCase()}\\`)) {
    return { kind: 'unknown', reason: '落点不在 <盘符>:\\ufs 之下，不核' };
  }
  const segments = target.slice(root.length + 1).split(/\\+/).filter(Boolean);
  let current = root;
  for (const segment of segments) {
    let items;
    try {
      const listing = await api(`/api/list?path=${encodeURIComponent(current)}`);
      items = Array.isArray(listing?.items) ? listing.items : [];
    } catch (error) {
      return { kind: 'unknown', reason: `核对 ${current} 时就读不到（${error?.message || error}）` };
    }
    const hit = items.find((entry) => entry?.dir && String(entry?.name || '').toLowerCase() === segment.toLowerCase());
    if (!hit) return { kind: 'missing', at: current, segment };
    current = `${current}\\${hit.name || segment}`;
  }
  // 每一级都在，只有这一级本身列不出来：可能是权限，也可能刚好被占用——都说不清。
  return { kind: 'present' };
}

/**
 * 副本对账：拿账上这块盘的 active 记录，去盘上逐个核对「文件还在不在」。
 *
 * 只做一件事：**卷还是那块卷、父目录还在、文件确实不在** → 写一条 deleted。
 * 三层判定缺一不可，任何一层含糊都算「无法核对」，一条都不改：
 * - 没有盘符 = 盘没挂载，直接退出（盘符会被别的卷复用，不能拿字母当身份）；
 * - `<盘符>:\ufs` 读不到 = 卷不对或根不在，整盘跳过；
 * - 父目录读不到 = 目录被改名/整体移走，这份文件的下落说不清，跳过。
 *
 * 从不删文件、从不复制：这是「账跟不上盘」的修补，不是清理动作。
 */
export async function runReconcileDisk(disk = {}, deps = {}) {
  const { api, status, connected } = deps;
  if (typeof api !== 'function') throw new Error('缺少 api 通道，无法执行');
  const diskId = String(disk.diskId || '');
  const letter = String(disk.letter || '').replace(/:$/, '').trim().toUpperCase();
  if (!diskId) throw new Error('不知道要对哪块盘');
  if (!letter) {
    const message = `${diskId} 现在没有盘符（没挂载），一条记录都不动`;
    if (typeof status === 'function') status(message);
    return { ok: false, checked: 0, missing: 0, records: [], message };
  }
  const records = (Array.isArray(disk.records) ? disk.records : [])
    .filter((record) => record && record.status === 'active'
      && String(record.targetId) === diskId && record.remotePath);
  if (!records.length) {
    return { ok: true, checked: 0, missing: 0, records: [], message: `${letter}: 上没有需要核对的记录` };
  }

  // 按父目录分组：一次 list 拿一个目录的全部条目，比逐文件 stat 快，也不会打成请求风暴。
  const groups = new Map();
  for (const record of records) {
    const abs = copyAbsolutePath(letter, record.remotePath);
    if (!abs) continue;
    const cut = abs.lastIndexOf('\\');
    const dirAbs = cut > 2 ? abs.slice(0, cut) : abs;
    const key = dirAbs.toLowerCase();
    if (!groups.has(key)) groups.set(key, { dir: dirAbs, items: [] });
    groups.get(key).items.push({ record, abs });
  }
  if (!groups.size) {
    return { ok: true, checked: 0, missing: 0, records: [], message: '这些记录没有可用的落点路径，没法核' };
  }

  const rootAbs = `${letter}:\\${TIER_ROOT_DIRNAME}`;
  try {
    await api('/api/fs/allow', {
      method: 'POST',
      body: JSON.stringify({ paths: [rootAbs, ...new Set([...groups.values()].map((group) => group.dir))] }),
    });
    await api(`/api/list?path=${encodeURIComponent(rootAbs)}`);
  } catch (error) {
    const message = `读不到 ${rootAbs}（${error?.message || error}）——这块盘现在的卷可能不是账上那一块，${records.length} 条记录一条都不动`;
    if (typeof status === 'function') status(message, true);
    return { ok: false, checked: 0, missing: 0, records: [], message };
  }

  const missing = [];      // 父目录在、名字确实不在（或整段路径已不在）→ 可以标 deleted
  const unreadable = [];   // 目录读不到又证不出不存在 → 说不清，不动账
  const changed = [];      // 名字在但大小/类型对不上 → 内容已经换人，也不动账
  for (const group of groups.values()) {
    let items;
    try {
      const listing = await api(`/api/list?path=${encodeURIComponent(group.dir)}`);
      items = Array.isArray(listing?.items) ? listing.items : [];
    } catch (error) {
      // 目录读不到要分两种：路径确实没了 → 文件必然不在；路径还在但读不进去 → 不动。
      const verdict = await walkToDir(api, rootAbs, group.dir);
      if (verdict.kind === 'missing') {
        for (const item of group.items) {
          missing.push({ ...item, dir: group.dir, reason: `路径不存在：${verdict.at} 里没有 ${verdict.segment}` });
        }
      } else {
        for (const item of group.items) {
          unreadable.push({
            ...item,
            dir: group.dir,
            reason: verdict.kind === 'present'
              ? `目录还在但读不到（${error?.message || error}），文件在不在说不清`
              : `目录读不到（${verdict.reason || error?.message || error}）`,
          });
        }
      }
      continue;
    }
    const files = new Map();
    for (const entry of items) {
      if (entry?.dir) continue;
      files.set(String(entry?.name || '').toLowerCase(), entry);
    }
    for (const item of group.items) {
      const name = String(item.abs.split('\\').pop() || '').toLowerCase();
      const hit = files.get(name);
      if (!hit) {
        missing.push({ ...item, dir: group.dir });
        continue;
      }
      const size = Number(item.record.size);
      const actual = Number(hit.size);
      if (Number.isFinite(size) && size > 0 && Number.isFinite(actual) && actual !== size) {
        changed.push({ ...item, dir: group.dir, reason: `同名文件大小变了（账上 ${size}｜盘上 ${actual}）` });
        continue;
      }
      unreadable.push({ ...item, dir: group.dir, reason: '文件还在，不用动' , present: true });
    }
  }

  const present = unreadable.filter((item) => item.present);
  const unknown = unreadable.filter((item) => !item.present);
  let deletedRecords = [];
  if (missing.length) {
    const conn = connected || getConnectedFs();
    if (!conn?.fp) {
      const message = `核对完：${missing.length} 条确实不在盘上，但数据组未就绪，没有记账`;
      if (typeof status === 'function') status(message, true);
      return { ok: false, checked: records.length, missing: missing.length, records: [], message, missingItems: missing };
    }
    const rows = missing
      .map((item) => makeCopyRecord({
        fileKey: item.record.fileKey,
        contentHash: item.record.contentHash,
        size: item.record.size,
        targetId: diskId,
        targetKind: item.record.targetKind || 'volume',
        remotePath: item.record.remotePath,
        status: 'deleted',
      }))
      .filter(Boolean);
    try {
      await appendCopyRecords(conn, { targetId: diskId, records: rows });
      deletedRecords = rows;
    } catch (error) {
      const message = `${missing.length} 条确实不在盘上，但记账失败：${error?.message || error}`;
      if (typeof status === 'function') status(message, true);
      return { ok: false, checked: records.length, missing: missing.length, records: [], message, missingItems: missing };
    }
  }

  const bytes = missing.reduce((sum, item) => sum + (Number(item.record.size) || 0), 0);
  const parts = [];
  if (missing.length) parts.push(`${missing.length} 条判为盘上已不在，已标 deleted（${formatMoved(bytes)}）`);
  else parts.push('没有需要标 deleted 的记录');
  if (present.length) parts.push(`${present.length} 条仍在盘上`);
  if (changed.length) parts.push(`${changed.length} 条同名但大小不符，没动`);
  if (unknown.length) parts.push(`${unknown.length} 条目录读不到，没动`);
  const message = `对账 ${letter}:：${parts.join('；')}`;
  if (typeof status === 'function') status(message, changed.length > 0 || unknown.length > 0);
  return {
    ok: unknown.length === 0,
    checked: records.length,
    missing: missing.length,
    records: deletedRecords,
    message,
    missingItems: missing,
    unknownItems: unknown,
    changedItems: changed,
  };
}

function formatMoved(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GiB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
  return `${Math.max(1, Math.round(value / 1024))} KiB`;
}

/** 一块盘上的计划按目录串行搬走；遇到第一个目录失败就停，并说清停在哪。 */
export async function runRebalanceDisk(moves = [], deps = {}) {
  const list = Array.isArray(moves) ? moves : [];
  if (!list.length) return { ok: true, done: 0, failed: 0, records: [], message: '这块盘没有可搬的副本' };
  const records = [];
  let done = 0;
  let files = 0;
  for (const move of list) {
    if (typeof deps.onProgress === 'function') deps.onProgress({ done, total: list.length, move });
    const result = await runMigrateDir(move, deps);
    records.push(...(result.records || []));
    if (!result.ok) {
      return { ok: false, done, failed: 1, records, message: `搬到第 ${done + 1}/${list.length} 个目录时停了：${result.message}` };
    }
    done += 1;
    files += Number(move.count) || (Array.isArray(move.files) ? move.files.length : 0);
  }
  const bytes = list.reduce((sum, move) => sum + (Number(move.totalBytes ?? move.size) || 0), 0);
  return {
    ok: true,
    done,
    failed: 0,
    records,
    message: `搬完 ${done} 个目录（${files} 份，${formatMoved(bytes)}）`,
  };
}

/** 一块盘上计划里的目录直接撤掉（不找新落点）。 */
export async function runDropDisk(moves = [], deps = {}) {
  const list = Array.isArray(moves) ? moves : [];
  if (!list.length) return { ok: true, done: 0, failed: 0, records: [], message: '这块盘没有可撤的副本' };
  const records = [];
  let done = 0;
  let files = 0;
  for (const move of list) {
    if (typeof deps.onProgress === 'function') deps.onProgress({ done, total: list.length, move });
    const result = await runDropDir(move, deps);
    records.push(...(result.records || []));
    if (!result.ok) {
      return { ok: false, done, failed: 1, records, message: `撤到第 ${done + 1}/${list.length} 个目录时停了：${result.message}` };
    }
    done += 1;
    files += Number(move.count) || (Array.isArray(move.files) ? move.files.length : 0);
  }
  return { ok: true, done, failed: 0, records, message: `撤掉 ${done} 个目录（${files} 份）` };
}

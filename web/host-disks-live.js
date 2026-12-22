// 「主机磁盘管理」页打开时直接读设备上报（RemoteStorage 账户根 ufs-nodes/*.json），
// 现场归并成跟「写回」时同一份 host-disks 文档，只用于显示，不写回数据组。
//
// 为什么另起一份而不是改写回流程：写回会落盘、撤墓碑、留下「我改过」的痕迹；
// 这里只是想把「盘和卷现在长什么样」读准，不该因为打开一次页面就改动数据组。
//
// 目录不在数据组 basePath 下（见 ufs-nodes-reader.js 顶部说明），必须用 RS 客户端直连；
// 读不到 RS（没连组 / 没凭据）就抛错，由页面退回到数据组文档或本机缓存。

import { fetchUfsNodesRaw, normalizeUfsNodes, getLastReadDiagnostic } from './ufs-nodes-reader.js';
import { mergeHostsWithVolumes, buildHostDiskDocument } from './host-disk-merge.js';
import { mappingBySerial, hostAliasIndex, diskAliasIndex, hostLabelIndex, localMountsFromRegistry } from './device-indexes.js';

/**
 * 纯函数：设备上报原始记录 + 清单卷 + 注册表 → 同一份 host-disks 文档。
 * 测试直接喂 raws / volumes，不必连网。
 *
 * `localHost` 优先由调用方从身份注册表算（localMountsFromRegistry），/api/hostinfo 只作兜底：
 * 文档里的 localHost 是「最后一个写回的人」，注册表才是本机自己那片。
 */
export function buildLiveDoc({
  raws = [], volumes = [], registry = null, localHost = null, hostname = null, at = Date.now(), source = 'zip-browser',
} = {}) {
  const list = Array.isArray(raws) ? raws : [];
  const { hosts, smartDisks } = normalizeUfsNodes(list);
  const labels = hostLabelIndex(registry);
  const local = localMountsFromRegistry(registry, hostname) || localHost;
  const merge = mergeHostsWithVolumes(
    hosts,
    Array.isArray(volumes) ? volumes : [],
    mappingBySerial(registry),
    hostAliasIndex(registry),
    diskAliasIndex(registry),
    local,
    { smartDisks, hostLabel: (id) => labels.get(String(id).toLowerCase()) || null },
  );
  const doc = buildHostDiskDocument(merge, source);
  return { doc, stats: merge.stats, rawCount: list.length, at };
}

/** 读清单卷（与面板同一条路径：数据组 struct/*.json），读不到返回空而不是让整页失败。
 *  同时把文件名带回来：页面上每条卷的来源要指名到 struct/<base>.json，不能笼统写「来自遥测」。 */
async function loadVolumes(manifest) {
  const connected = manifest?.getConnectedFs?.();
  if (!connected?.fp || typeof connected.fp.readdir !== 'function') return { volumes: [], files: [], volumeSources: {} };
  const { fp, pathFor } = connected;
  let names = [];
  try { names = await fp.readdir(pathFor('struct')); } catch { return { volumes: [], files: [], volumeSources: {} }; }
  const docs = [];
  const files = [];
  const { collectVolumes } = await import('./manifest-volume-import.js');
  for (const name of (Array.isArray(names) ? names : []).map(String).filter((n) => /\.json$/i.test(n))) {
    try {
      const raw = JSON.parse(await fp.readFile(pathFor(`struct/${name}`), 'utf8'));
      if (raw && typeof raw === 'object') {
        const base = name.replace(/\.json$/i, '');
        docs.push({ base, raw });
        files.push({ name: `struct/${name}`, base, volumeId: String(raw.volumeId || '') });
      }
    } catch { /* 单文件跳过，与面板一致 */ }
  }
  const volumes = collectVolumes(docs);
  // volumeId → 它落在哪些清单分片里（collectVolumes 保留 shardBases）。
  const volumeSources = {};
  for (const row of volumes) {
    const bases = Array.isArray(row.shardBases) ? row.shardBases : [];
    const list = bases.map((base) => `struct/${base}.json`);
    if (list.length && row.volumeId) volumeSources[row.volumeId] = list;
  }
  return { volumes, files, volumeSources };
}

/**
 * 打开页面时读一次设备上报并现场归并。
 *
 * options.force=true 时跳过 ufs 读取缓存（用户点「重新读取」）。
 * 返回 { doc, stats, rawCount, at, localError }；RS 不可用时抛错，调用方负责降级。
 */
export async function loadLiveHostDisks({ force = false } = {}) {
  const [manifest, reg, hd] = await Promise.all([
    import('./manifest-sync.js'),
    import('./device-registry-store.js'),
    import('./host-disks-browser.js'),
  ]);
  const { getRsCredentials } = manifest;
  const creds = getRsCredentials();
  if (!creds?.href || !creds?.token) {
    throw new Error('同步组没有 RemoteStorage 凭据，读不到 ufs-nodes/ 的设备上报');
  }
  const at = Date.now();
  const raws = await fetchUfsNodesRaw(creds, { force });
  // 逐份记录文件名与身份：页面的「数据来源」要指名到 ufs-nodes/<file>.json。
  const diag = getLastReadDiagnostic();
  const files = (diag?.files || [])
    .filter((rec) => rec && rec.name)
    .map((rec) => ({
      name: String(rec.name),
      kind: rec.kind || '',
      identity: rec.identity || '',
      hostname: rec.hostname || '',
      error: rec.readError || rec.parseError || '',
    }));
  const { volumes, files: structFiles, volumeSources } = await loadVolumes(manifest);
  const registry = reg.createDeviceRegistryStore({
    readFs: () => manifest.getDataGroupFs(),
    flush: async () => {
      const group = await manifest.getActiveDataGroup();
      if (group && typeof group.flush === 'function') await group.flush();
    },
  });
  try { await registry.reload(); } catch { /* 注册表读不到只少几条别名，不阻断 */ }
  let localHost = null;
  let localError = '';
  try {
    localHost = await manifest.fetchLocalHostInfo();
  } catch (error) {
    localError = error?.message || String(error);
  }
  // 本机主机名的三个来源：注册表上下文（本机分片名就是它）/ 本机身份文件 / /api/hostinfo。
  const hostname = registry.hostContext?.hostname || localHost?.host || null;
  let built = buildLiveDoc({ raws, volumes, registry: registry.data, localHost, hostname, at });
  try { built.doc = hd.attachVolumeAliases(built.doc); } catch { /* 别名是锦上添花 */ }
  return { ...built, localError, sources: { files, structFiles, volumeSources } };
}

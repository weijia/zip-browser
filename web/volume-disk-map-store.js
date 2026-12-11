// 「这个卷归哪块盘」的人工指定。
//
// 卷和盘本来就是两层：一块盘可以切多个卷，遥测里 `disk_partition_mappings` 只覆盖
// 逻辑盘（盘符）那一层；有些卷（清单里的 OpenList 卷、拔盘后只剩记录的卷）根本没有
// 物理盘记录，页面就说不清它在哪块盘上。这里给人工一个入口：归到已有磁盘，或者手建一块盘。
//
// 存在数据同步组的 /host-disks/volume-disk-map.json，不写进 host-disks.v2.json：
// 后者是遥测归并产物，整份重建会把人工指定冲掉。
// 本机留 localStorage 副本，组没连上也能先改，连上后再补写。

export const VOLUME_DISK_MAP_PATH = 'host-disks/volume-disk-map.json';
const LOCAL_KEY = 'zb:volume-disk-map';

const lower = (value) => String(value ?? '').trim().toLowerCase();
const bareVol = (value) => String(value ?? '').trim().replace(/^vol:/i, '');

/** 卷行 → 稳定 key（只认 volumeId；盘符不是身份，不拿它兜底）。 */
export function volumeDiskKey(row = {}) {
  const id = bareVol(row.volumeId || row.id || '');
  return id ? `vol:${id}` : '';
}

function cleanEntry(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const serial = String(value.serial ?? '').trim();
  const diskId = String(value.diskId ?? '').trim();
  const deviceId = String(value.deviceId ?? '').trim();
  const model = String(value.model ?? '').trim();
  const hostname = String(value.hostname ?? '').trim();
  // 一个身份都没有的条目就是坏数据；不编一块「无名盘」出来。
  if (!serial && !diskId && !deviceId) return null;
  return {
    serial,
    diskId,
    deviceId,
    model,
    hostname,
    manual: Boolean(value.manual),
    updatedAt: String(value.updatedAt || ''),
  };
}

/** 只认能落到某块盘上的条目；键统一成 vol:<id>。 */
export function normalizeVolumeDiskMap(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const items = source.items && typeof source.items === 'object' && !Array.isArray(source.items)
    ? source.items
    : source;
  const out = {};
  for (const [key, value] of Object.entries(items)) {
    const id = bareVol(key);
    if (!id) continue;
    const entry = cleanEntry(value);
    if (!entry) continue;
    out[`vol:${id}`] = entry;
  }
  return out;
}

/** 序列化：键排序、不写文档级 updatedAt（原因同 storage-meta：少造一次提交）。 */
export function serializeVolumeDiskMap(map) {
  const items = normalizeVolumeDiskMap(map);
  const sorted = {};
  for (const key of Object.keys(items).sort()) sorted[key] = items[key];
  return JSON.stringify({ v: 1, items: sorted }, null, 2);
}

function sameEntry(a, b) {
  if (!a || !b) return false;
  return a.serial === b.serial && a.diskId === b.diskId && a.deviceId === b.deviceId
    && a.model === b.model && a.hostname === b.hostname && a.manual === b.manual;
}

function readLocal() {
  try { return normalizeVolumeDiskMap(JSON.parse(localStorage.getItem(LOCAL_KEY) || 'null')); } catch { return {}; }
}
function writeLocal(map) {
  try { localStorage.setItem(LOCAL_KEY, JSON.stringify(normalizeVolumeDiskMap(map))); } catch { /* 隐私模式 */ }
}

const isExists = (err) => /EEXIST|already exists|exists/i.test(String(err?.message || err));

async function ensureDir(fp, dir) {
  try { await fp.mkdir(dir, { recursive: true }); } catch (err) { if (!isExists(err)) throw err; }
}

/** 写文本：照 host-disks-panel 的口径，不用 unlink / rename，刷新目录后直接覆盖。 */
async function writeText(fp, path, text) {
  const dir = path.slice(0, path.lastIndexOf('/')) || '/';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try { await fp.writeFile(path, text); return; } catch (err) {
      if (!isExists(err)) throw err;
      await fp.readdir(dir).catch(() => {});
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  throw new Error(`写入 ${path} 失败：同名文件一直无法覆盖`);
}

async function readRemote() {
  const { getConnectedFs } = await import('./manifest-sync.js');
  const connected = getConnectedFs();
  if (!connected?.fp) return { map: null, error: '同步组未连接' };
  try {
    const text = await connected.fp.readFile(connected.pathFor(VOLUME_DISK_MAP_PATH), 'utf8');
    const parsed = typeof text === 'string' ? JSON.parse(text) : null;
    return { map: normalizeVolumeDiskMap(parsed), error: '' };
  } catch (err) {
    if (/ENOENT|not found|不存在/i.test(String(err?.message || err))) return { map: {}, error: '' };
    return { map: null, error: err?.message || String(err) };
  }
}

/** 读人工指定：数据组优先，读不到用本机副本；永远不抛。 */
export async function loadVolumeDiskMap() {
  const { map, error } = await readRemote();
  if (map) {
    writeLocal(map);
    return { map, from: 'group', error: '' };
  }
  return { map: readLocal(), from: 'local', error };
}

/** 改一个卷的归属：entry 为 null 表示取消关联。先写本机，再写数据组。 */
export async function saveVolumeDiskMap(key, entry = null) {
  const id = bareVol(key);
  if (!id) throw new Error('缺少卷 ID');
  const { map, error: readError } = await readRemote();
  const base = map || readLocal();
  const next = { ...base };
  let changed = true;
  if (!entry) delete next[`vol:${id}`];
  else {
    const clean = cleanEntry(entry);
    if (!clean) throw new Error('至少要填 SN、盘 ID 或设备 ID 之一，才能算一块盘');
    clean.updatedAt = new Date().toISOString();
    changed = !sameEntry(base[`vol:${id}`], clean);
    // 一模一样就别刷时间戳，也别重写文件。
    next[`vol:${id}`] = changed ? clean : base[`vol:${id}`];
  }
  writeLocal(next);

  const { getConnectedFs } = await import('./manifest-sync.js');
  const connected = getConnectedFs();
  if (!connected?.fp) return { map: next, saved: false, error: '同步组未连接：指定只存在本机' };
  // 读失败（不是「没有」）就别整份覆盖：base 只是本机残留副本。
  if (readError) {
    return { map: next, saved: false, error: `读不到数据组里的卷盘指定（${readError}），这次只写本机，避免覆盖其他设备` };
  }
  if (!changed && serializeVolumeDiskMap(next) === serializeVolumeDiskMap(base)) {
    return { map: next, saved: false, skipped: true, error: '' };
  }
  try {
    const path = connected.pathFor(VOLUME_DISK_MAP_PATH);
    await ensureDir(connected.fp, path.slice(0, path.lastIndexOf('/')));
    await writeText(connected.fp, path, serializeVolumeDiskMap(next));
    return { map: next, saved: true, error: '' };
  } catch (err) {
    return { map: next, saved: false, error: err?.message || String(err) };
  }
}

// 增量首读：用本机快照记住「上次读到哪些片、重放出了什么」，
// 这次只列目录、只读新增片。
//
// 正确性的全部依据只有一条：片名唯一且只追加（见 sharded-store.js 顶部）。
// 于是「老片内容不变」成立，唯一要处理的是合并规则——同一条记录的新状态会以同一个 id
// 重新出现（`copyIdFor(fileKey, hash, targetId)` 不含状态），所以必须 last-wins。
//
// 快照只是加速：加载失败、版本不符、写不进去，全都退回全量读，绝不把错误抛给调用方。

export const SNAPSHOT_VERSION = 1;

/** 记录身份：优先 `id`；没有 `id` 的记录用「文件 + 目标」凑一个，保证可去重。 */
function idOf(record) {
  const id = String(record?.id || '');
  if (id) return id;
  return `${String(record?.fileKey || '')}\u0000${String(record?.targetId || '')}`;
}

/**
 * 合并：按 id 去重，**后出现的覆盖先出现的**，返回顺序按首次出现。
 * @param {Array} prev 快照里的旧记录
 * @param {Array<Array>} shardRecords 新片里的记录（按片名升序，后面的更新）
 */
export function mergeRecords(prev = [], shardRecords = []) {
  const order = [];
  const byId = new Map();
  const put = (record) => {
    if (!record) return;
    const id = idOf(record);
    if (!byId.has(id)) order.push(id);
    byId.set(id, record);
  };
  for (const record of Array.isArray(prev) ? prev : []) put(record);
  for (const list of Array.isArray(shardRecords) ? shardRecords : []) {
    for (const record of Array.isArray(list) ? list : []) put(record);
  }
  return order.map((id) => byId.get(id));
}

async function readDoc(store, path) {
  const text = await store.readFile(path, 'utf8').catch(() => '');
  if (!text) return null;
  try {
    const doc = JSON.parse(text);
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : null;
  } catch {
    return null;
  }
}

/**
 * 对一个分片目录做增量对账。
 *
 * @param {object} options
 * @param {object} options.store sharded-store 实例（要 `listShardIndex` / `mapLimit` / `readFile`）
 * @param {string} options.baseDir 分片目录
 * @param {string} options.key 快照键
 * @param {{load: Function, save: Function}} options.adapter 快照存取
 * @param {(doc: object) => Array} options.readRecords 从片文档里取记录数组
 * @returns {Promise<{records: Array, readShards: number, reusedShards: number, snapshot: object}>}
 */
export async function reconcileShardDir({ store, baseDir, key, adapter, readRecords }) {
  const probe = (name, detail) => {
    try {
      performance.mark(name, detail ? { detail } : undefined);
    } catch {
      /* 计时不可用时忽略 */
    }
  };
  probe(`zb:shard:list-start`, { key });
  const index = await store.listShardIndex(baseDir);
  probe(`zb:shard:listed`, { key, entries: index.length });

  let snapshot = null;
  try {
    snapshot = adapter?.load ? await adapter.load(key) : null;
  } catch {
    snapshot = null;
  }
  const usable = snapshot
    && snapshot.v === SNAPSHOT_VERSION
    && Array.isArray(snapshot.names)
    && Array.isArray(snapshot.records);
  probe(`zb:shard:snapshot`, {
    key,
    usable: Boolean(usable),
    names: usable ? snapshot.names.length : 0,
    records: usable ? snapshot.records.length : 0,
  });

  const known = new Set(usable ? snapshot.names.map(String) : []);
  const fresh = usable ? index.filter((entry) => !known.has(entry.name)) : index;

  const docs = await store.mapLimit(fresh, (entry) => readDoc(store, entry.path));
  const freshRecords = docs.map((doc) => (doc ? readRecords(doc) : []));
  const records = usable ? mergeRecords(snapshot.records, freshRecords) : mergeRecords([], freshRecords);
  probe(`zb:shard:merged`, { key, fresh: fresh.length, total: index.length, records: records.length });

  const next = {
    v: SNAPSHOT_VERSION,
    at: Date.now(),
    names: index.map((entry) => entry.name),
    records,
  };
  if (!usable || fresh.length) {
    try {
      await adapter?.save?.(key, next);
    } catch {
      // 写不进去只是下次还要全读，不影响这次结果。
    }
  }
  return {
    records,
    readShards: fresh.length,
    reusedShards: usable ? index.length - fresh.length : 0,
    snapshot: next,
  };
}

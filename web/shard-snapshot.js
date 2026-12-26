// 增量首读：用本机快照记住「上次读到哪些片、重放出了什么」，
// 这次只列目录、只读新增片。
//
// 正确性的全部依据只有一条：**片文件的内容不变**（见 sharded-store.js 顶部）。
// 于是「老片内容不变」成立，唯一要处理的是合并规则——同一条记录的新状态会以同一个 id
// 重新出现（`copyIdFor(fileKey, hash, targetId)` 不含状态），所以必须 last-wins。
//
// 但「片会消失」：整片被别的片取代时会被清理（`deleteCopyShard`，见 copy-store.js 的
// `planSupersededShards`）。快照如果只记「合并后的记录」，被清掉那片里的旧事实就会一直
// 被重放——表现正是「删掉的副本又回来了」（2026-12-26：58D0-CCB4 的 3 份已删副本一直在）。
// 所以快照按**片**存记录，每次按当前片集重放：片没了，它带来的记录一起没了。
//
// 快照只是加速：加载失败、版本不符、写不进去，全都退回全量读，绝不把错误抛给调用方。

export const SNAPSHOT_VERSION = 2;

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
 * 快照存的是「每一片读出来什么」，不是「合并后剩什么」：合并每次现算。
 * 这样片被清掉时，它带来的记录跟着消失；同 id 的新状态（deleted 等）只要写在新片里，
 * 合并时 last-wins 就生效。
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
  const usable = Boolean(
    snapshot
    && snapshot.v === SNAPSHOT_VERSION
    && Array.isArray(snapshot.shards)
    && snapshot.shards.every((shard) => shard && typeof shard.path === 'string' && Array.isArray(shard.records)),
  );
  probe(`zb:shard:snapshot`, {
    key,
    usable,
    shards: usable ? snapshot.shards.length : 0,
    records: usable ? snapshot.shards.reduce((sum, shard) => sum + shard.records.length, 0) : 0,
  });

  // 快照里已知的片，按路径索引：路径里带年 / 月，比片名更唯一。
  // `ok:false` 的片（上次读 / 解析失败）不算读到过，这次重试。
  const known = new Map();
  if (usable) {
    for (const shard of snapshot.shards) {
      if (shard.ok === false) continue;
      known.set(shard.path, { name: String(shard.name || ''), path: shard.path, records: shard.records, ok: true });
    }
  }
  const present = new Set(index.map((entry) => entry.path));
  const fresh = index.filter((entry) => !known.has(entry.path));
  // 已经不在目录里的片（被清理 / 合并掉了）：连带它写下的记录一起忘掉。
  const kept = [...known.values()].filter((shard) => present.has(shard.path));

  const docs = await store.mapLimit(fresh, (entry) => readDoc(store, entry.path));
  const readShards = fresh.map((entry, i) => ({
    name: String(entry.name || ''),
    path: entry.path,
    records: docs[i] ? readRecords(docs[i]) : [],
    ok: Boolean(docs[i]),
  }));

  const shards = [...kept, ...readShards]
    .sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
  const records = mergeRecords([], shards.map((shard) => shard.records));
  probe(`zb:shard:merged`, { key, fresh: fresh.length, total: index.length, records: records.length, dropped: known.size - kept.length });

  const next = {
    v: SNAPSHOT_VERSION,
    at: Date.now(),
    shards,
  };
  if (!usable || fresh.length || kept.length !== known.size) {
    try {
      await adapter?.save?.(key, next);
    } catch {
      // 写不进去只是下次还要全读，不影响这次结果。
    }
  }
  return {
    records,
    readShards: fresh.length,
    reusedShards: usable ? kept.length : 0,
    snapshot: next,
  };
}

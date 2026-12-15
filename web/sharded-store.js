// 分片存储的读封装：挂在 `connected` 上，内存里做两级缓存。
//
// 为什么敢缓存：分片只追加、片名唯一（`appendShard` 用时间戳+随机后缀，`sealPeriod` 也是新建
// `merged-*` 片），所以「同一个路径读到的内容永不变化」。于是：
//   - 目录清单：有效期内的重复列举直接返回上次结果（实测列一次 0.2–2.5 秒，波动大）；
//   - 片内容：按路径永久缓存，不设上限、不淘汰（设计 §9 已定）。
//
// 写新片会立刻作废所在目录的清单；片内容缓存不用动，因为新片是新名字。

// 清单有效期 5 分钟：实测列一个目录约 2 秒，8 个目标 × 2 层就是 16 次、33 秒；
// 片内容才是大头（2239 片 / 15.7 MiB / 225 秒），但它已经按路径永久缓存了。
const DEFAULT_LIST_TTL_MS = 300000;
const DEFAULT_LIMIT = 6;

const YEAR_RE = /^\d{4}$/;
const MONTH_RE = /^\d{2}$/;
const JSON_RE = /\.json$/i;

/**
 * 固定窗口并发：同时在飞的调用数不超过 limit，结果按入参顺序返回。
 *
 * 单独导出是因为「一串小读串行跑」是本模块之外也反复踩到的坑（ufs 扫描一个 bundle
 * 一个 bundle 地读）。实测同一批读，串行 100 秒级、6 并发降到 20 秒级。
 */
export async function runWithLimit(items, fn, limit = DEFAULT_LIMIT) {
  const list = Array.isArray(items) ? items : [];
  const out = new Array(list.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(Number(limit) || 1, list.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < list.length) {
      const index = cursor;
      cursor += 1;
      out[index] = await fn(list[index], index);
    }
  });
  await Promise.all(workers);
  return out;
}

/** 与 `tags-sharded.js` 同一口径：先片名、同名片名再按路径。 */
const byShardName = (a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path);

/** 测试预加载（`tests/setup-scan-cache.mjs`）会把清单 TTL 置 0：假 fs 会绕过 store 直接改文件。 */
function listTtlFromEnv() {
  const raw = globalThis.__ZB_SHARD_LIST_TTL_MS;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : DEFAULT_LIST_TTL_MS;
}

/**
 * @param {object} options
 * @param {{fp: object, pathFor: (p: string) => string}} options.connected 注入式文件接口
 * @param {number} [options.listTtlMs] 目录清单有效期（毫秒）
 * @param {number} [options.limit] 同时在飞的请求上限
 * @param {() => number} [options.now] 时钟，测试用
 */
export function createShardStore({ connected, listTtlMs, limit = DEFAULT_LIMIT, now = Date.now } = {}) {
  const lists = new Map();
  const docs = new Map();
  const stats = { readdir: 0, readFile: 0, write: 0, listHits: 0, fileHits: 0 };
  const ttl = listTtlMs ?? listTtlFromEnv();

  /** 作废某个目录（含其所有子目录）的清单；不传参则全作废。 */
  function invalidate(dir) {
    if (!dir) {
      lists.clear();
      return;
    }
    const self = String(dir);
    for (const key of [...lists.keys()]) {
      if (key === self || key.startsWith(`${self}/`)) lists.delete(key);
    }
  }

  async function readdir(dir) {
    const hit = lists.get(dir);
    if (hit && now() - hit.at < ttl) {
      stats.listHits++;
      return hit.names.slice();
    }
    const names = (await connected.fp.readdir(connected.pathFor(dir)).catch(() => [])).map(String);
    stats.readdir++;
    lists.set(dir, { names, at: now() });
    return names.slice();
  }

  async function readFile(path, enc = 'utf8') {
    const hit = docs.get(path);
    if (hit !== undefined) {
      stats.fileHits++;
      return hit;
    }
    const text = await connected.fp.readFile(connected.pathFor(path), enc);
    stats.readFile++;
    docs.set(path, text);
    return text;
  }

  /** 新建一片（不覆盖已有路径），随后作废所在目录的清单。 */
  async function writeNew(dir, path, text) {
    await connected.fp.mkdir(connected.pathFor(dir), { recursive: true }).catch(() => {});
    await connected.fp.writeFile(connected.pathFor(path), text);
    stats.write++;
    invalidate(dir);
    return path;
  }

  /** 固定窗口并发：同时在飞的调用数不超过 limit（与导出的 runWithLimit 同一实现）。 */
  async function mapLimit(items, fn) {
    return runWithLimit(items, fn, limit);
  }

  /** 读一片：坏 JSON / 非对象一律返回 null，调用方不用 try。 */
  async function readShardDoc(path) {
    const text = await readFile(path, 'utf8').catch(() => '');
    if (!text) return null;
    let doc;
    try {
      doc = JSON.parse(text);
    } catch {
      return null;
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
    return doc;
  }

  /**
   * 只列不读：返回按片名升序的 `{name, path}`。
   * 增量首读靠它——差出新增片，只读新增的那些。
   */
  async function listShardIndex(baseDir) {
    const years = (await readdir(baseDir)).filter((name) => YEAR_RE.test(name)).sort();
    const index = [];
    for (const year of years) {
      const yearDir = `${baseDir}/${year}`;
      for (const name of await readdir(yearDir)) {
        if (MONTH_RE.test(name)) {
          const monthDir = `${yearDir}/${name}`;
          for (const file of (await readdir(monthDir)).filter((n) => JSON_RE.test(n))) {
            index.push({ name: file, path: `${monthDir}/${file}` });
          }
          continue;
        }
        if (!JSON_RE.test(name)) continue;
        index.push({ name, path: `${yearDir}/${name}` });
      }
    }
    index.sort(byShardName);
    return index;
  }

  /**
   * 跨年（含年下月目录）枚举所有片，按片名升序。
   * 行为与 `tags-sharded.listShards` 一致：月片与平铺片一起收，排序只看片名——
   * 片名里带完整 `YYYYMMDD-HHMMSS`，按路径排会把 `2026/x.json` 排到 `2026/12/y.json` 之后。
   */
  async function listShards(baseDir) {
    const index = await listShardIndex(baseDir);
    const docs = await mapLimit(index, (entry) => readShardDoc(entry.path));
    const shards = [];
    index.forEach((entry, i) => {
      if (!docs[i]) return;
      shards.push({ name: entry.name, path: entry.path, doc: docs[i] });
    });
    return shards;
  }

  return { readdir, readFile, writeNew, invalidate, mapLimit, listShardIndex, listShards, stats, listTtlMs: ttl, limit };
}

const storesByConnected = new WeakMap();

/**
 * 一个 `connected` 实例配一个 store：缓存跟着文件接口走，不跟着模块走。
 * `app.js` 里 `connected` 是单例，于是整页共用同一份缓存；测试里每个用例新建一个，
 * 天然互不干扰（见 Review Focus 第 4 条）。
 */
export function shardStoreFor(connected) {
  let store = storesByConnected.get(connected);
  if (!store) {
    store = createShardStore({ connected });
    storesByConnected.set(connected, store);
  }
  return store;
}

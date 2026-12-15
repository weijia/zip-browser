// 分片存储的读封装：挂在 `connected` 上，内存里做两级缓存。
//
// 为什么敢缓存：分片只追加、片名唯一（`appendShard` 用时间戳+随机后缀，`sealPeriod` 也是新建
// `merged-*` 片），所以「同一个路径读到的内容永不变化」。于是：
//   - 目录清单：有效期内的重复列举直接返回上次结果（实测列一次 0.2–2.5 秒，波动大）；
//   - 片内容：按路径永久缓存，不设上限、不淘汰（设计 §9 已定）。
//
// 写新片会立刻作废所在目录的清单；片内容缓存不用动，因为新片是新名字。

const DEFAULT_LIST_TTL_MS = 60000;
const DEFAULT_LIMIT = 6;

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

  return { readdir, readFile, writeNew, invalidate, stats, listTtlMs: ttl, limit };
}

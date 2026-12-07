// 进程内唯一的索引服务入口。所有需要文件 hash 的地方都从这里取，
// 这样「同一文件被多个入口各算一遍」在源头就不存在了。
//
// 分工：dir-index 负责去重、排队、新鲜度判定；这里只负责
// 「用哪个缓存目录」「每个卷一个实例」「失败时怎么退」。
import path from 'node:path';
import { createNodeSource, createIndexService } from 'dir-index';
import { createSqliteStore } from 'dir-index/sqlite';
import { cacheRoot, volumeIdFor, volumeRootFor } from './dir-index-store.js';

const services = new Map(); // 缓存目录 + 卷 → Promise<service>

// 一卷一个 SQLite 库；与同层的 `indexKey` 目录（目录扫描缓存）和平共处。
export const HASH_DB_NAME = 'hash.db';

function serviceDirFor(abs, cacheDir) {
  return path.join(cacheDir || cacheRoot(), 'dir-index', volumeIdFor(volumeRootFor(abs)));
}

/**
 * 取某卷的索引服务。同一缓存目录、同一卷只建一次；并发调用共享同一个 Promise。
 * cacheDir 只给测试与显式指定用，生产走 cacheRoot()。
 */
export async function getIndexService(abs, { cacheDir = '', concurrency = 4 } = {}) {
  const dir = serviceDirFor(abs, cacheDir);
  const key = dir.toLowerCase();
  const existing = services.get(key);
  if (existing) return existing;

  const pending = (async () => {
    // 卷内所有文件的 hash 都进同一个库：一个卷一个 hash.db，不再按 sha1 前两位摊成几百个 .jsonl。
    const store = await createSqliteStore({ file: path.join(dir, HASH_DB_NAME) });
    return createIndexService({ source: createNodeSource(), store, concurrency });
  })();
  services.set(key, pending);
  try {
    return await pending;
  } catch (err) {
    // 建不起来就别占位：下一次调用重新试。
    services.delete(key);
    throw err;
  }
}

/** 带来源的 hash：`{ hash, source }`，source 为 cache / computed / coalesced。索引不可用时返回 null。 */
export async function hashInfoOf(abs, { priority = 'scan', signal, cacheDir = '' } = {}) {
  let service;
  try {
    service = await getIndexService(abs, { cacheDir });
  } catch {
    return null;
  }
  return await service.hash(abs, { priority, signal });
}

/** 取 `sha256:<hex>` 形式的 hash；索引本身建不起来时返回 null，由调用方决定是否自己读。 */
export async function hashOf(abs, options = {}) {
  const info = await hashInfoOf(abs, options);
  return info ? info.hash : null;
}

/** 同 hashOf，但只返回 64 位 hex（复制、发布那两个入口要的形状）。 */
export async function hashHexOf(abs, options = {}) {
  const hash = await hashOf(abs, options);
  return hash ? String(hash).replace(/^sha256:/i, '').toLowerCase() : '';
}

/** 缓存命中情况，调试与测试用。 */
export async function indexServiceStats() {
  const out = {};
  for (const [key, pending] of services) {
    try {
      out[key] = (await pending).stats();
    } catch {
      out[key] = { error: true };
    }
  }
  return out;
}

/** 关掉所有实例；进程退出与测试收尾用。 */
export async function closeIndexServices() {
  const all = [...services.values()];
  services.clear();
  for (const pending of all) {
    try {
      const service = await pending;
      await service.close();
    } catch {
      // 本来就是坏的，关不掉也不影响收尾。
    }
  }
}
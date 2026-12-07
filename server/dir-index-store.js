// dir-index 的项目侧薄封装：统一本机缓存位置、卷隔离与缓存键签名。
// 只依赖公开 npm 包 dir-index；不写数据同步组，不引入平台专属 API。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { foldKey, safeSegment } from 'dir-index';
import { openDirIndexSqlite } from 'dir-index/sqlite';

// 扫描规则变化时 +1，避免不同规则的缓存互相污染。
export const INDEX_SCHEMA = 1;

// 程序根目录 = `server/` 的上一级，也就是 start.bat 所在处。
// 用 import.meta.url 而不是 cwd：从别的目录起服务时缓存也必须落在同一个地方。
export const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SCAN_CACHE_DIRNAME = 'scan-cache';

/** 平台用户缓存：程序目录不可写时的退路（只读介质、Program Files）。 */
function platformCacheRoot() {
  const base = process.env.LOCALAPPDATA
    || process.env.XDG_CACHE_HOME
    || path.join(os.homedir(), '.cache');
  return path.join(base, 'zip-browser', SCAN_CACHE_DIRNAME);
}

/** 目标已存在就看它可不可写，不存在就看父目录能不能建——不在这里创建目录。 */
function usable(target) {
  try {
    const stat = fs.statSync(target);
    if (!stat.isDirectory()) return false;
    fs.accessSync(target, fs.constants.W_OK);
    return true;
  } catch (err) {
    if (err?.code !== 'ENOENT') return false;
  }
  try {
    fs.accessSync(path.dirname(target), fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

let resolved = null;

/**
 * 本机扫描缓存根目录。
 *
 * 默认跟着程序走：`<程序目录>/scan-cache` —— 整个目录拷走就带着缓存，卸载时一起消失，
 * 也不用去 AppData 里翻。`ZIPB_SCAN_CACHE` 显式指定时优先（换盘、测试注入都用它）；
 * 程序目录不可写时退回平台用户缓存。
 */
export function cacheRoot() {
  const override = String(process.env.ZIPB_SCAN_CACHE || '').trim();
  if (override) return path.resolve(override);
  if (!resolved) {
    const preferred = path.join(APP_ROOT, SCAN_CACHE_DIRNAME);
    resolved = usable(preferred) ? preferred : platformCacheRoot();
  }
  return resolved;
}

/** 卷 ID 用词法盘根隔离；同一盘上不同 root 由包内部的 root 键继续隔离。 */
export function volumeIdFor(abs) {
  const root = volumeRootFor(abs);
  return safeSegment(foldKey(root));
}

/** 卷根（盘根）。hash 是纯内容事实，不该跟着扫描根变。 */
export function volumeRootFor(abs) {
  return path.parse(path.resolve(String(abs || ''))).root || path.sep;
}

/**
 * 打开「目录级」索引：按扫描根与选项隔离，schema/rules 参与键。
 *
 * 存储是 SQLite：一个卷一个 `dir.db`（`<cacheDir>/dir-index/<vol>/dir.db`），
 * 每个 indexKey 在里面占一段行（dirs / files 两表按 index_key 分区），
 * 不再为每个根路径散出一个目录 + meta.json + shards/*.json。
 * 用完必须 close()，否则 Windows 上删缓存目录会 EBUSY。
 *
 * 文件 hash 不走这里 —— 那是内容事实、按卷共用，统一由 server/index-service.js
 * 的 IndexService 持有，避免同一文件被多个入口各算一遍。
 */
export async function openScanIndex(root, options = {}, cacheDir = '') {
  return openDirIndexSqlite({
    root,
    cacheDir: cacheDir || cacheRoot(),
    volumeId: volumeIdFor(root),
    options: { schema: INDEX_SCHEMA, ...options },
  });
}

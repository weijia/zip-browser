// 缓存文件读写：原子写、损坏回退、稳定键。
// 不假设缓存目录在哪，也不自动删除任何东西；生命周期由调用方掌握。
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { IS_WIN } from './paths.js';

export const CACHE_VERSION = 1;

/** 读 JSON；文件不存在或内容损坏都返回 null —— 缓存损坏一律回退全量扫描。 */
export async function readJson(file) {
  try {
    const text = await fs.readFile(file, 'utf8');
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/** 先写 .tmp 再 rename；Windows 上目标被占用时先 unlink 后重试。 */
export async function writeJsonAtomic(file, data) {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  await fs.writeFile(tmp, JSON.stringify(data), 'utf8');
  try {
    await fs.rename(tmp, file);
  } catch (err) {
    const code = String(err?.code || '');
    if (IS_WIN && ['EPERM', 'EACCES', 'EEXIST'].includes(code)) {
      await fs.unlink(file).catch(() => {});
      await fs.rename(tmp, file);
    } else {
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }
  }
}

/** 稳定序列化：对象键排序，保证同一份 options 得到同一个键。 */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

/** 索引目录名：根路径 + 选项 + 卷 ID 共同决定，不同选项互不污染。 */
export function indexKey(rootKey, optionsKey, volumeId) {
  return crypto.createHash('sha256')
    .update(`${String(rootKey)}\0${String(optionsKey)}\0${String(volumeId || '')}`)
    .digest('hex').slice(0, 20);
}

/** 分片键：用相对路径的第一段，根目录单独一片。 */
export function shardKeyOf(rel) {
  const first = String(rel ?? '').split('/')[0];
  return first || '__root__';
}

/** 分片文件名：固定长度，避开非法字符与中文文件名长度问题。 */
export function shardFileName(key) {
  return `${crypto.createHash('sha1').update(String(key)).digest('hex').slice(0, 16)}.json`;
}

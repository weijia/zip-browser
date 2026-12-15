// 本机分片快照：`<cacheRoot>/shard-snapshots/<key>.json`。
//
// 只存「算出来的结果 + 已读片名清单」，不存盘上数据的权威副本——它随时可以被删掉重算。
// 所以坏文件、版本不符、key 奇怪都不算错误：读不到就当没有快照，退回全量读。
import fs from 'node:fs/promises';
import path from 'node:path';

export const SNAPSHOT_VERSION = 1;

const KEY_MAX = 120;

/** 快照文件名只允许 `[A-Za-z0-9._-]`，长度截断；路径穿越在规整这一步就被拆掉。 */
export function safeSnapshotKey(key) {
  const cleaned = String(key ?? '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._]+/, '');
  return cleaned.slice(0, KEY_MAX) || 'snapshot';
}

export function snapshotPath(root, key) {
  return path.join(String(root), `${safeSnapshotKey(key)}.json`);
}

export async function readSnapshot(root, key) {
  try {
    const value = JSON.parse(await fs.readFile(snapshotPath(root, key), 'utf8'));
    if (!value || typeof value !== 'object' || value.v !== SNAPSHOT_VERSION) return null;
    return value;
  } catch {
    return null;
  }
}

export async function writeSnapshot(root, key, value) {
  const dir = String(root);
  await fs.mkdir(dir, { recursive: true });
  const target = snapshotPath(dir, key);
  const tmp = `${target}.tmp-${process.pid}`;
  await fs.writeFile(tmp, JSON.stringify(value));
  await fs.rename(tmp, target);
  return { path: target };
}

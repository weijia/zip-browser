// 量一次 /copies 全部目标的读取成本：请求次数、字节数、耗时。
//
// 两种模式：
//   默认               —— 直接 listShards，等价于「没有快照」的全量读
//   --snapshot <dir>   —— 走增量对账（快照落 <dir>），第二次跑只该读新增片
//
// 每一遍都新建 store（缓存清零），所以「第二遍」等于页面重载后的第一次读。
// 只读脚本：不往数据组写任何东西（fp.writeFile 直接抛错）。
import { createShardStore } from '../web/sharded-store.js';
import { reconcileShardDir } from '../web/shard-snapshot.js';
import { readSnapshot, writeSnapshot } from '../server/shard-snapshot-store.js';

const BASE = 'https://storage.5apps.com/weijia/app_data/folders';
const TOKEN = process.env.ZB_TOKEN || 'f22b31e1ec086667aaf08d226b24fbff';

const argv = process.argv.slice(2);
const snapshotDir = argv.includes('--snapshot') ? argv[argv.indexOf('--snapshot') + 1] : '';
const passes = argv.includes('--second-only') ? [2] : [1, 2];

const stats = { readdir: 0, readFile: 0, bytes: 0 };

async function get(path) {
  const url = `${BASE}/${path.split('/').filter(Boolean).map(encodeURIComponent).join('/')}${path.endsWith('/') ? '/' : ''}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${TOKEN}` },
    signal: AbortSignal.timeout(180000),
  });
  if (!res.ok) throw new Error(`${res.status} ${path}`);
  return res;
}

const fp = {
  async readdir(dir) {
    stats.readdir++;
    const items = JSON.parse(await (await get(`${dir}/`)).text()).items || {};
    return Object.keys(items).map((key) => key.replace(/\/+$/, ''));
  },
  async readFile(path) {
    stats.readFile++;
    const buf = new Uint8Array(await (await get(path)).arrayBuffer());
    stats.bytes += buf.length;
    return new TextDecoder().decode(buf);
  },
  async mkdir() {},
  async writeFile() {
    throw new Error('只读脚本，不许写');
  },
};

const connected = { fp, pathFor: (p) => p };
const adapter = snapshotDir
  ? {
      load: (key) => readSnapshot(snapshotDir, key),
      save: (key, value) => writeSnapshot(snapshotDir, key, value),
    }
  : null;

const targets = (await fp.readdir('copies')).filter((name) => !name.includes('.'));
console.log(`目标 ${targets.length} 个；模式 ${adapter ? `增量（快照 ${snapshotDir}）` : '全量'}`);

for (const round of passes) {
  const store = createShardStore({ connected, limit: 6 });
  const before = { ...stats };
  const t0 = Date.now();
  let shards = 0;
  let records = 0;
  const results = await store.mapLimit(targets, async (target) => {
    const baseDir = `copies/${target}`;
    if (!adapter) return store.listShards(baseDir);
    return reconcileShardDir({
      store,
      baseDir,
      key: `copies-${target}`,
      adapter,
      readRecords: (doc) => (Array.isArray(doc?.records) ? doc.records : []),
    });
  });
  for (const result of results) {
    if (Array.isArray(result)) {
      shards += result.length;
    } else {
      shards += result.readShards + result.reusedShards;
      records += result.records.length;
    }
  }
  const ms = Date.now() - t0;
  console.log(
    `第${round}遍: ${(ms / 1000).toFixed(1)}s  ${shards} 片  ${records ? `${records} 条记录  ` : ''}` +
      `readdir ${stats.readdir - before.readdir}  readFile ${stats.readFile - before.readFile}  ` +
      `${((stats.bytes - before.bytes) / 1048576).toFixed(2)} MiB`,
  );
}

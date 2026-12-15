// 量一次：接 sharded-store 之后，把 /copies 全部目标读一遍要多少次请求、多少秒；
// 紧接着读第二遍，看 readFile 增量是不是 0。
//
// 只读脚本：不写任何东西（fp.writeFile 直接抛错）。
// 数据组的目录列举是 GET <dir>/ 返回 { items: { ... } }，所以 fp.readdir 走它。
import { createShardStore } from '../web/sharded-store.js';

const BASE = 'https://storage.5apps.com/weijia/app_data/folders';
const TOKEN = process.env.ZB_TOKEN || 'f22b31e1ec086667aaf08d226b24fbff';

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
    const text = await (await get(`${dir}/`)).text();
    const items = JSON.parse(text).items || {};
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

function snapshot() {
  return { readdir: stats.readdir, readFile: stats.readFile, bytes: stats.bytes };
}

function delta(after, before) {
  return {
    readdir: after.readdir - before.readdir,
    readFile: after.readFile - before.readFile,
    mib: +(((after.bytes - before.bytes) / 1048576).toFixed(2)),
  };
}

const connected = { fp, pathFor: (p) => p };
const store = createShardStore({ connected, limit: 6 });

const targets = (await fp.readdir('copies')).filter((name) => !name.includes('.'));
console.log(`目标 ${targets.length} 个：${targets.join(', ')}`);

async function pass(label) {
  const before = snapshot();
  const t0 = Date.now();
  const result = await store.mapLimit(targets, (target) => store.listShards(`copies/${target}`));
  const ms = Date.now() - t0;
  const shards = result.reduce((sum, list) => sum + list.length, 0);
  console.log(
    `${label}: ${(ms / 1000).toFixed(1)}s  ${shards} 片  ` +
      `readdir ${delta(snapshot(), before).readdir}  readFile ${delta(snapshot(), before).readFile}  ` +
      `${delta(snapshot(), before).mib} MiB`,
  );
  return { ms, shards, ...delta(snapshot(), before) };
}

const first = await pass('第一遍');
const second = await pass('第二遍（应只命中缓存）');
console.log('');
console.log(`结论：第二遍 readFile 增量 ${second.readFile}（期望 0），耗时从 ${(first.ms / 1000).toFixed(1)}s 降到 ${(second.ms / 1000).toFixed(1)}s`);

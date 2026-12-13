import test from 'node:test';
import assert from 'node:assert/strict';
import {
  listShards,
  planShards,
  sealPeriod,
  isSealablePeriod,
  shardPeriod,
  setFileTags,
  readFileTagState,
  fileTagsShardDir,
} from '../web/tags-sharded.js';
import { appendCopyRecords, readCopyRecords, copiesDir } from '../web/copy-store.js';

function memoryFs() {
  const files = new Map();
  const dirs = new Set();
  return {
    files,
    dirs,
    async readdir(p) {
      const prefix = `${p.replace(/\/$/, '')}/`;
      const out = new Set();
      for (const dir of dirs) if (dir.startsWith(prefix)) out.add(dir.slice(prefix.length).split('/')[0]);
      for (const file of files.keys()) if (file.startsWith(prefix)) out.add(file.slice(prefix.length).split('/')[0]);
      return [...out];
    },
    async mkdir(p) { dirs.add(p.replace(/\/$/, '')); },
    async readFile(p) {
      if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return files.get(p);
    },
    async writeFile(p, text) { files.set(p, text); },
  };
}

const connected = (fp) => ({ fp, pathFor: (p) => p });

const OCT = Date.UTC(2026, 9, 10, 8, 0, 0);   // 2026-10-10
const OCT2 = Date.UTC(2026, 9, 20, 8, 0, 0);  // 2026-10-20
const DEC = Date.UTC(2026, 11, 3, 8, 0, 0);   // 2026-12-03
const APR = Date.UTC(2027, 3, 5, 8, 0, 0);    // 2027-04-05（封 2026-10 合规）

test('shardPeriod：从片名 / 路径 / 片内 period 取月份', () => {
  assert.equal(shardPeriod({ name: 'tags-20261010-080000-abcdef.json', path: 'x/2026/tags-20261010-080000-abcdef.json' }), '2026-10');
  assert.equal(shardPeriod({ name: 'a.json', path: 'x/2026/11/a.json' }), '2026-11');
  assert.equal(shardPeriod({ name: 'merged-20261101-000000-abcdef.json', doc: { merged: true, period: '2026-10' } }), '2026-10');
  assert.equal(shardPeriod({ name: '0000-legacy.json', path: 'file-tags/v.json' }), '');
});

test('listShards：年目录平铺片与月目录片一起枚举，按片名升序', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  const dir = 'file-tags/v1';
  await fs.fp.mkdir(`${dir}/2026/01`, { recursive: true });
  await fs.fp.mkdir(`${dir}/2026/12`, { recursive: true });
  await fs.fp.writeFile(`${dir}/2026/tags-20260110-000000-aaaaaa.json`, '{}');
  await fs.fp.writeFile(`${dir}/2026/12/tags-20261215-000000-bbbbbb.json`, '{}');
  await fs.fp.writeFile(`${dir}/2026/01/tags-20260105-000000-cccccc.json`, '{}');
  const names = (await listShards(fs, dir)).map((shard) => shard.name);
  assert.deepEqual(names, [
    'tags-20260105-000000-cccccc.json',
    'tags-20260110-000000-aaaaaa.json',
    'tags-20261215-000000-bbbbbb.json',
  ]);
});

test('setFileTags：新片落在 <年>/<月>/ 下，读回一致', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  await setFileTags(fs, 'vol-1', [{ rel: 'A/x.txt', tags: ['重要'] }], { at: DEC, host: 'pc' });
  const [path] = [...fp.files.keys()];
  assert.match(path, /^file-tags\/vol-1\/2026\/12\/tags-20261203-\d{6}-[0-9a-f]{6}\.json$/);
  const state = await readFileTagState(fs, 'vol-1');
  assert.deepEqual(state.tags.get('A/x.txt'), ['重要']);
});

test('planShards：有声明清单的封口片时跳过同桶普通片', () => {
  const plain = [
    { name: 'tags-20261010-080000-aaaaaa.json', path: 't/2026/10/tags-20261010-080000-aaaaaa.json', doc: { events: [{ op: 'set', key: 'a', tags: ['1'] }] } },
    { name: 'tags-20261020-080000-bbbbbb.json', path: 't/2026/10/tags-20261020-080000-bbbbbb.json', doc: { events: [{ op: 'set', key: 'b', tags: ['2'] }] } },
  ];
  const merged = {
    name: 'merged-20261101-000000-cccccc.json',
    path: 't/2026/10/merged-20261101-000000-cccccc.json',
    doc: { merged: true, period: '2026-10', sealed: plain.map((s) => s.name).sort(), events: [] },
  };
  const plan = planShards([...plain, merged]);
  assert.equal(plan.kept.length, 1);
  assert.equal(plan.kept[0].doc.merged, true);
  assert.deepEqual(plan.sealedPeriods, ['2026-10']);
  assert.deepEqual(plan.anomalies, []);
});

test('planShards：出现未声明的同桶片 → 降级全读并记 anomaly', () => {
  const declared = { name: 'tags-20261010-080000-aaaaaa.json', path: 't/2026/10/tags-20261010-080000-aaaaaa.json', doc: { events: [] } };
  const late = { name: 'tags-20261025-080000-dddddd.json', path: 't/2026/10/tags-20261025-080000-dddddd.json', doc: { events: [] } };
  const merged = {
    name: 'merged-20261101-000000-cccccc.json',
    path: 't/2026/10/merged-20261101-000000-cccccc.json',
    doc: { merged: true, period: '2026-10', sealed: [declared.name], events: [] },
  };
  const plan = planShards([declared, late, merged]);
  assert.equal(plan.anomalies.length, 1);
  assert.equal(plan.anomalies[0].reason, 'late-shard');
  assert.deepEqual(plan.sealedPeriods, []);
  // 降级：读全部普通片，封口片本身被丢弃（避免与普通片重复重放）
  assert.deepEqual(plan.kept.map((shard) => shard.name), [declared.name, late.name]);
});

test('planShards：取不到月份的旧整表基线永不被跳过', () => {
  const legacy = { name: '0000-legacy.json', path: 'file-tags/v.json', doc: { events: [{ op: 'set', key: 'x', tags: ['1'] }] } };
  const merged = {
    name: 'merged-20261101-000000-cccccc.json',
    path: 't/2026/10/merged-20261101-000000-cccccc.json',
    doc: { merged: true, period: '2026-10', sealed: [], events: [] },
  };
  const plan = planShards([legacy, merged]);
  assert.equal(plan.kept.length, 2);
});

test('isSealablePeriod：只放行当前月 - 2 及更早，跨年正确', () => {
  const now = Date.UTC(2026, 0, 15); // 2026-01
  assert.equal(isSealablePeriod('2025-11', now), true);
  assert.equal(isSealablePeriod('2025-12', now), false);
  assert.equal(isSealablePeriod('2026-01', now), false);
  assert.equal(isSealablePeriod('2026-13', now), false);
  assert.equal(isSealablePeriod('', now), false);
});

test('sealPeriod：封口后读取结果不变，旧片仍在（不删）', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  await setFileTags(fs, 'vol-1', [{ rel: 'A/1.txt', tags: ['x'] }], { at: OCT });
  await setFileTags(fs, 'vol-1', [{ rel: 'A/2.txt', tags: ['y'] }], { at: OCT2 });
  await setFileTags(fs, 'vol-1', [{ rel: 'A/2.txt', tags: [] }], { at: OCT2 + 1000 });
  const before = await readFileTagState(fs, 'vol-1');
  assert.deepEqual([...before.tags.entries()].sort(), [['A/1.txt', ['x']]]);

  const result = await sealPeriod(fs, fileTagsShardDir('vol-1'), '2026-10', { at: APR });
  assert.equal(result.ok, true);
  assert.match(result.path, /^file-tags\/vol-1\/2026\/10\/merged-20270405-\d{6}-[0-9a-f]{6}\.json$/);
  // 旧片一个都没少：3 普通 + 1 封口
  assert.equal(fp.files.size, 4);

  const after = await readFileTagState(fs, 'vol-1');
  assert.deepEqual([...after.tags.entries()].sort(), [['A/1.txt', ['x']]]);
  assert.deepEqual(after.sealedPeriods, ['2026-10']);
  assert.equal(after.shards.length, 1);
  assert.equal(after.shards[0].doc.merged, true);
});

test('force 重封：把封口后补写的片收进来，不丢已有内容', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  const dir = fileTagsShardDir('vol-3');
  await setFileTags(fs, 'vol-3', [{ rel: 'a', tags: ['x'] }], { at: OCT });
  assert.equal((await sealPeriod(fs, dir, '2026-10', { at: APR })).ok, true);

  // 离线端补写一片（片名仍属 10 月，但不在 sealed 清单里）
  await setFileTags(fs, 'vol-3', [{ rel: 'b', tags: ['y'] }], { at: OCT2 });
  const broken = await readFileTagState(fs, 'vol-3');
  assert.equal(broken.anomalies.length, 1, '未声明的片要被发现');
  assert.deepEqual([...broken.tags.keys()].sort(), ['a', 'b'], '降级全读，两片都能看到');

  const reseal = await sealPeriod(fs, dir, '2026-10', { at: APR + 3600_000, force: true });
  assert.equal(reseal.ok, true);
  const after = await readFileTagState(fs, 'vol-3');
  assert.deepEqual(after.anomalies, []);
  assert.deepEqual([...after.tags.entries()].sort(), [['a', ['x']], ['b', ['y']]]);
  const sealedDoc = JSON.parse(fp.files.get(reseal.path));
  assert.equal(sealedDoc.sealed.length, 2, '两次封口收编的片名要并起来');
  assert.equal(sealedDoc.events.length, 2, '旧封口内容 + 新片事件都在');
});

test('sealPeriod：重复封口 / 空月份 / 太新的月份分别返回', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  const dir = fileTagsShardDir('vol-2');
  const now = Date.UTC(2026, 11, 20); // 2026-12 → 可封 2026-10 及更早
  await setFileTags(fs, 'vol-2', [{ rel: 'a', tags: ['t'] }], { at: OCT });
  assert.deepEqual((await sealPeriod(fs, dir, '2026-09', { at: now })).reason, 'empty');
  assert.equal((await sealPeriod(fs, dir, '2026-10', { at: now })).ok, true);
  assert.equal((await sealPeriod(fs, dir, '2026-10', { at: now })).reason, 'already-sealed');
  await assert.rejects(() => sealPeriod(fs, dir, '2026-11', { at: now }), /尚未封口/);
});

test('copies：封口后 readCopyRecords 跳过旧片但仍取全量记录', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  const rec = (name) => ({
    id: `copy-${name}`,
    fileKey: `k-${name}`,
    remotePath: `/${name}.zip`,
    contentHash: `h${name}`,
    publishedAt: OCT,
    status: 'active',
  });
  await appendCopyRecords(fs, { targetId: 'WebDav-2', runId: 'r1', host: 'pc', records: [rec('a')], at: OCT });
  await appendCopyRecords(fs, { targetId: 'WebDav-2', runId: 'r2', host: 'pc', records: [rec('b')], at: OCT2 });
  assert.equal((await readCopyRecords(fs, 'WebDav-2')).length, 2);

  const sealed = await sealPeriod(fs, copiesDir('WebDav-2'), '2026-10', { at: APR, kind: 'copy-batch' });
  assert.equal(sealed.ok, true);
  const records = await readCopyRecords(fs, 'WebDav-2');
  assert.equal(records.length, 2);
  assert.deepEqual(records.map((r) => r.fileKey).sort(), ['k-a', 'k-b']);
});
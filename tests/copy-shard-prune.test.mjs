import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendCopyRecords,
  deleteCopyShard,
  planSupersededShards,
  readCopyShardInventory,
} from '../web/copy-store.js';

function memoryFs() {
  const files = new Map();
  const dirs = new Set();
  return {
    files,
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
    async unlink(p) {
      if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      files.delete(p);
    },
  };
}

const connected = (fp) => ({ fp, pathFor: (p) => p });

function record(id, publishedAt, extra = {}) {
  return {
    v: 1,
    kind: 'copy',
    id,
    fileKey: `vol:v/${id}.apk`,
    contentHash: 'abcd',
    size: 100,
    targetId: 'WebDav-2',
    targetKind: 'webdav',
    remoteDir: 'public/2026/dir',
    remoteName: `${id}.apk`,
    remotePath: `2026/dir/${id}.apk`,
    runId: 'run',
    publishedAt,
    status: 'active',
    ...extra,
  };
}

test('整片被取代才判老片；有一条对不上就不动', () => {
  const shards = [
    { path: 'copies/T/2026/old.json', name: 'old.json', records: 2, items: [{ id: 'cp_a', at: 10 }, { id: 'cp_b', at: 10 }] },
    { path: 'copies/T/2026/new.json', name: 'new.json', records: 2, items: [{ id: 'cp_a', at: 20 }, { id: 'cp_b', at: 20 }] },
    // 半新半旧：cp_c 只在它自己这儿有，删了就是丢事实。
    { path: 'copies/T/2026/half.json', name: 'half.json', records: 2, items: [{ id: 'cp_a', at: 5 }, { id: 'cp_c', at: 5 }] },
    // 没有任何可比的 id：宁可留着。
    { path: 'copies/T/2026/loose.json', name: 'loose.json', records: 2, items: [{ id: '', at: 5 }, { id: '', at: 6 }] },
  ];
  const out = planSupersededShards(shards);
  assert.deepEqual(out.map((row) => row.name), ['old.json']);
  assert.equal(out[0].supersededBy, 'copies/T/2026/new.json');
  assert.equal(out[0].records, 2);
});

test('同一 id 时间相等不算取代（后写的没更新，看不出谁新）', () => {
  const out = planSupersededShards([
    { path: 'copies/T/2026/a.json', name: 'a.json', items: [{ id: 'cp_a', at: 7 }] },
    { path: 'copies/T/2026/b.json', name: 'b.json', items: [{ id: 'cp_a', at: 7 }] },
  ]);
  assert.deepEqual(out, []);
});

test('清单按目标读两代分片，删掉一片后清单里就没有它了', async () => {
  const fp = memoryFs();
  const c = connected(fp);
  const oldPath = await appendCopyRecords(c, {
    targetId: 'WebDav-2',
    at: Date.UTC(2026, 11, 3, 1, 32, 7),
    records: [record('cp_a', 100), record('cp_b', 100)],
  });
  const newPath = await appendCopyRecords(c, {
    targetId: 'WebDav-2',
    at: Date.UTC(2026, 11, 6, 3, 18, 18),
    records: [record('cp_a', 200), record('cp_b', 200)],
  });
  const before = await readCopyShardInventory(c);
  assert.equal(before.shards.length, 2);
  assert.deepEqual(before.superseded.map((row) => row.path), [oldPath]);

  await deleteCopyShard(c, oldPath);
  assert.equal(fp.files.has(oldPath), false, '只删这一片，不碰别的东西');
  assert.equal(fp.files.has(newPath), true);

  const after = await readCopyShardInventory(c);
  assert.equal(after.shards.length, 1);
  assert.deepEqual(after.superseded, [], '删完就没有可删的了');
});

test('每个目标各读各的：蓝奏那一片不会因为 WebDAV 有更新的片被判旧', async () => {
  const fp = memoryFs();
  const c = connected(fp);
  const lanzou = await appendCopyRecords(c, {
    targetId: 'Lanzou-1',
    at: Date.UTC(2026, 11, 6, 3, 18, 18),
    records: [record('cp_a', 300, { targetId: 'Lanzou-1', targetKind: 'lanzou' })],
  });
  await appendCopyRecords(c, {
    targetId: 'WebDav-2',
    at: Date.UTC(2026, 11, 7, 3, 18, 18),
    records: [record('cp_a', 400)],
  });
  const inv = await readCopyShardInventory(c);
  assert.equal(inv.shards.length, 2);
  assert.deepEqual(inv.superseded, [], '同 id 但不同目标，两条分别是两份副本，谁也不能删');
  assert.ok(inv.shards.some((shard) => shard.path === lanzou));
});

test('换过目录代际的两片不算「被取代」：删了另一条路径就查不回来', () => {
  // 同 id、同内容，只在远端路径上差一代（`…-fxcvr3/` 与 `…-fxcvr3-00f9cf52/`）。
  // 按「同 id 留最新」看是同一份副本，但两条路径各自都是事实，整片删掉就是丢坐标。
  const out = planSupersededShards([
    {
      path: 'copies/Lanzou-1/2026/old.json',
      name: 'old.json',
      target: 'Lanzou-1',
      items: [{ id: 'cp_a', at: 10, remotePath: '2026/vol_x-fxcvr3/a.apk' }],
    },
    {
      path: 'copies/Lanzou-1/2026/new.json',
      name: 'new.json',
      target: 'Lanzou-1',
      items: [{ id: 'cp_a', at: 20, remotePath: '2026/vol_x-fxcvr3-00f9cf52/a.apk' }],
    },
  ]);
  assert.deepEqual(out, []);

  // 同一条路径被后写的片重复陈述一遍，才算真的多余。
  const dup = planSupersededShards([
    { path: 'copies/Lanzou-1/2026/a.json', name: 'a.json', target: 'Lanzou-1', items: [{ id: 'cp_a', at: 10, remotePath: '2026/k/a.apk' }] },
    { path: 'copies/Lanzou-1/2026/b.json', name: 'b.json', target: 'Lanzou-1', items: [{ id: 'cp_a', at: 20, remotePath: '2026/k/a.apk' }] },
  ]);
  assert.deepEqual(dup.map((row) => row.name), ['a.json']);
});

test('只能删 copies/ 下的分片', async () => {
  const fp = memoryFs();
  const c = connected(fp);
  await assert.rejects(() => deleteCopyShard(c, 'ufs-nodes/host.json'), /只能删 copies\//);
  await assert.rejects(() => deleteCopyShard(c, 'copies/../../etc/passwd'), /只能删 copies\//);
  await assert.rejects(() => deleteCopyShard({ fp: null }, 'copies/x/y.json'), /数据同步组尚未就绪/);
});
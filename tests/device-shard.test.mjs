import test from 'node:test';
import assert from 'node:assert/strict';

const store = await import('../web/device-store.js');

/**
 * 内存版数据组：只实现分片用到的 readFile / writeFile / mkdir / readdir。
 * writeFile 不自动建父目录（与真实 fs 一致），这样才能验证"目录不存在"的分支。
 */
function fakeGroup(seed = {}) {
  const files = new Map(Object.entries(seed));
  const dirs = new Set(['/']);
  const fs = {
    async readFile(path) {
      if (!files.has(path)) {
        const err = new Error(`ENOENT: no such file or directory, open '${path}'`);
        err.code = 'ENOENT';
        throw err;
      }
      return files.get(path);
    },
    async writeFile(path, text) {
      const dir = path.slice(0, path.lastIndexOf('/'));
      if (!dirs.has(dir)) {
        const err = new Error(`ENOENT: no such file or directory, open '${path}'`);
        err.code = 'ENOENT';
        throw err;
      }
      files.set(path, String(text));
    },
    async mkdir(path) {
      let cur = '';
      for (const part of String(path).split('/').filter(Boolean)) {
        cur += `/${part}`;
        dirs.add(cur);
      }
    },
    async readdir(path) {
      const base = path.replace(/\/$/, '') || '/';
      if (!dirs.has(base)) {
        const err = new Error(`ENOENT: no such file or directory, scandir '${path}'`);
        err.code = 'ENOENT';
        throw err;
      }
      return [...files.keys()]
        .filter((f) => f.startsWith(`${base === '/' ? '' : base}/`))
        .map((f) => f.slice(base === '/' ? 1 : base.length + 1))
        .filter((name) => !name.includes('/'));
    },
  };
  return { files, dirs, fs };
}

const registryOf = (...devices) => ({ v: 1, updatedAt: '2026-12-01T00:00:00.000Z', devices });

test('device-shard：分片文件名 = 主机名 + 机器标识前 8 位，读不到标识就不编后缀', () => {
  assert.equal(
    store.shardName({ hostname: 'LAPTOP-91PR81Q2', machineId: '1C2D3E4F-AAAA-BBBB-CCCC' }),
    'laptop-91pr81q2-1c2d3e4f.json',
  );
  // 中文/空格/斜杠这类不能进文件名的字符整段压成一个 '-'，首尾不留
  assert.equal(store.shardName({ hostname: 'PC 家用/主机' }), 'pc.json');
  assert.equal(store.shardName({ hostname: 'PC-1' }), 'pc-1.json');
  assert.equal(store.shardName({}), null);
});

test('device-shard：合并分片按 id+type 归并，别名与 links 取并集', () => {
  const a = registryOf({
    id: 'SN-1', type: 'disk', primaryName: '旧型号',
    aliases: [{ value: 'SN-1', kind: 'serial', source: 'user' }],
    links: { volumeIds: ['VOL-A'] },
    updatedAt: '2026-12-01T00:00:00.000Z',
  });
  const b = registryOf({
    id: 'SN-1', type: 'disk', primaryName: '新型号',
    aliases: [{ value: 'PNP-1', kind: 'other', source: 'wmi' }],
    links: { volumeIds: ['VOL-B'] },
    updatedAt: '2026-12-05T00:00:00.000Z',
  });
  const merged = store.mergeRegistryParts([a, b]);
  assert.equal(merged.devices.length, 1);
  const disk = merged.devices[0];
  assert.equal(disk.primaryName, '新型号', '新的一份为准');
  assert.deepEqual(disk.aliases.map((x) => x.value).sort(), ['PNP-1', 'SN-1']);
  assert.deepEqual(disk.links.volumeIds.sort(), ['VOL-A', 'VOL-B']);
  assert.equal(merged.updatedAt, '2026-12-05T00:00:00.000Z');
});

test('device-shard：本机分片只收自己的实体与判不出归属的，别人的实体留在别人片里', () => {
  const registry = registryOf(
    { id: 'VOL-A', type: 'volume', primaryName: 'A', aliases: [{ value: 'PC-A', kind: 'hostname', source: 'user' }], updatedAt: '2026-12-01T00:00:00.000Z' },
    { id: 'VOL-B', type: 'volume', primaryName: 'B', aliases: [{ value: 'PC-B', kind: 'hostname', source: 'user' }], updatedAt: '2026-12-01T00:00:00.000Z' },
    { id: 'VOL-C', type: 'volume', primaryName: 'C', aliases: [{ value: 'VOL-C', kind: 'volumeId', source: 'user' }], updatedAt: '2026-12-01T00:00:00.000Z' },
    { id: 'SN-X', type: 'disk', primaryName: 'X', aliases: [{ value: 'SN-X', kind: 'serial', source: 'user' }], links: { volumeIds: ['VOL-B'] }, updatedAt: '2026-12-01T00:00:00.000Z' },
  );
  const out = store.partitionRegistry(registry, { hostname: 'PC-A', machineId: '', volumeIds: ['VOL-A'] });
  assert.deepEqual(out.devices.map((d) => d.id).sort(), ['VOL-A', 'VOL-C']);
});

test('device-shard：两台机各写自己那片，互不覆盖，读回来自动合并', async () => {
  const group = fakeGroup();
  const ctxA = { hostname: 'PC-A', machineId: 'aaaa1111', volumeIds: ['VOL-A'] };
  const ctxB = { hostname: 'PC-B', machineId: 'bbbb2222', volumeIds: ['VOL-B'] };

  const a = store.createDeviceRegistryStore({ readFs: () => group.fs, hostContext: ctxA });
  await a.init();
  a.upsert({ volumeId: 'VOL-A', serial: 'SNA', hostname: 'PC-A', drive: 'C' });
  await a.flush();

  const b = store.createDeviceRegistryStore({ readFs: () => group.fs, hostContext: ctxB });
  await b.init();
  assert.ok(b.data.devices.some((d) => d.id === 'VOL-A'), 'B 启动时应读到 A 写的片');
  b.upsert({ volumeId: 'VOL-B', serial: 'SNB', hostname: 'PC-B', drive: 'D' });
  await b.flush();

  const aShard = JSON.parse(group.files.get('/device-registry/pc-a-aaaa1111.json'));
  const bShard = JSON.parse(group.files.get('/device-registry/pc-b-bbbb2222.json'));
  assert.deepEqual(aShard.devices.map((d) => d.id), ['VOL-A'], 'A 的片不能长出别人的实体');
  assert.deepEqual(bShard.devices.map((d) => d.id), ['VOL-B'], 'B 的片只装自己的实体');

  await a.reload();
  assert.deepEqual(a.data.devices.map((d) => d.id).sort(), ['VOL-A', 'VOL-B']);
});

test('device-shard：旧单文件只读一次做迁移来源，迁移后一个字节都不动', async () => {
  const legacy = JSON.stringify(registryOf(
    { id: 'VOL-A', type: 'volume', primaryName: 'A', aliases: [{ value: 'PC-A', kind: 'hostname', source: 'user' }], updatedAt: '2026-12-01T00:00:00.000Z' },
    { id: 'SN-X', type: 'disk', primaryName: 'X', aliases: [{ value: 'SN-X', kind: 'serial', source: 'user' }], updatedAt: '2026-12-01T00:00:00.000Z' },
  ), null, 2);
  const group = fakeGroup({ '/device-registry.json': legacy });
  const s = store.createDeviceRegistryStore({
    readFs: () => group.fs,
    hostContext: { hostname: 'PC-A', machineId: 'aaaa1111', volumeIds: ['VOL-A'] },
  });
  await s.init();
  assert.deepEqual(s.data.devices.map((d) => d.id).sort(), ['SN-X', 'VOL-A'], '启动时读到旧单文件');

  s.upsert({ volumeId: 'VOL-A', drive: 'C' });
  await s.flush();

  assert.equal(group.files.get('/device-registry.json'), legacy, '旧文件必须原地不动');
  const shard = JSON.parse(group.files.get('/device-registry/pc-a-aaaa1111.json'));
  assert.deepEqual(shard.devices.map((d) => d.id).sort(), ['SN-X', 'VOL-A'], '无归属实体跟着本机走，不丢');
});

test('device-shard：还不知道自己是谁时不落盘，坏分片不影响其它分片', async () => {
  const group = fakeGroup({
    '/device-registry/pc-b-bbbb2222.json': '{ 半个 JSON',
    '/device-registry/pc-c-cccc3333.json': JSON.stringify(registryOf(
      { id: 'VOL-C', type: 'volume', primaryName: 'C', aliases: [{ value: 'PC-C', kind: 'hostname', source: 'user' }], updatedAt: '2026-12-01T00:00:00.000Z' },
    )),
  });
  group.dirs.add('/device-registry');

  const anonymous = store.createDeviceRegistryStore({ readFs: () => group.fs });
  await anonymous.init();
  assert.deepEqual(anonymous.data.devices.map((d) => d.id), ['VOL-C'], '坏片跳过，好片照常合并');
  anonymous.upsert({ volumeId: 'VOL-Z', hostname: 'PC-Z' });
  await anonymous.flush();
  assert.equal(anonymous.shardPath(), null);
  assert.equal(group.files.size, 2, '没有主机上下文时一个文件都不新增');
});
test('device-shard：内容没变就不重写分片——面板上重复点同一条不会抬 mtime', async () => {
  const group = fakeGroup();
  const writes = [];
  const writeFile = group.fs.writeFile;
  group.fs.writeFile = async (path, text) => { writes.push(path); return writeFile(path, text); };

  const ctx = { hostname: 'PC-A', machineId: 'AAAABBBB-CCCC', volumeIds: ['VOL-A'] };
  const s = store.createDeviceRegistryStore({ readFs: () => group.fs, hostContext: ctx });
  await s.init();
  assert.equal(writes.length, 0, '刚 init 完什么都不该写');

  s.upsert({ volumeId: 'VOL-A', serial: 'SNA', hostname: 'PC-A', drive: 'C' });
  await s.flush();
  assert.equal(writes.length, 1, '第一次真的变了，要写');
  const first = group.files.get('/device-registry/pc-a-aaaabbbb.json');
  assert.ok(first, '分片按主机上下文命名');

  // 同样的输入再写一遍：内容一字不差，就不该再落盘，也不该再 flush 一次。
  // 先等一会儿，确保 `updatedAt` 真的跳了毫秒——时间戳变了不算内容变化。
  await new Promise((resolve) => setTimeout(resolve, 8));
  s.upsert({ volumeId: 'VOL-A', serial: 'SNA', hostname: 'PC-A', drive: 'C' });
  await s.flush();
  await new Promise((resolve) => setTimeout(resolve, 8));
  s.upsert({ volumeId: 'VOL-A', serial: 'SNA', hostname: 'PC-A', drive: 'C' });
  await s.flush();
  assert.equal(writes.length, 1, '内容没变就跳过 writeFile');
  assert.equal(group.files.get('/device-registry/pc-a-aaaabbbb.json'), first, '文件内容原地不动');

  // 真变了还是要写。
  s.upsert({ volumeId: 'VOL-A', serial: 'SNA', hostname: 'PC-A', drive: 'E' });
  await s.flush();
  assert.equal(writes.length, 2, '盘符改了就得落盘');
  assert.notEqual(group.files.get('/device-registry/pc-a-aaaabbbb.json'), first);
});

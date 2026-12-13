import test from 'node:test';
import assert from 'node:assert/strict';

const usage = await import('../web/volume-marker-usage.js');

const VOL_A = '04978ade-ee2b-48bf-8404-84e290139858';
const VOL_B = '8f2c1b30-1234-4a5b-8c6d-7e8f90a1b2c3';

/**
 * 内存版数据组：只实现 readdir / readFile 两个方法，路径用 `/<...>` 的扁平表。
 * 目录表单独维护，readdir 拿不到就抛 ENOENT（与 zen-fs 行为一致）。
 */
function fakeGroup({ files = {}, dirs = {} } = {}) {
  return {
    // 统一成单个前导斜杠：测试表用 '/struct'、'/file-tags/<id>/2026' 这种键，
// 模块内部拼的是不带前导斜杠的相对路径，两边在这里对齐。
    pathFor: (p) => `/${String(p).replace(/^\/+/, '')}`,
    fp: {
      async readdir(dir) {
        if (!(dir in dirs)) {
          const err = new Error(`ENOENT: no such directory '${dir}'`);
          err.code = 'ENOENT';
          throw err;
        }
        return dirs[dir];
      },
      async readFile(file) {
        if (!(file in files)) {
          const err = new Error(`ENOENT: no such file '${file}'`);
          err.code = 'ENOENT';
          throw err;
        }
        return files[file];
      },
    },
  };
}

test('bundleBelongsVolume：必须带 / 边界，不能把 abc 算到 abcd 头上', () => {
  assert.equal(usage.bundleBelongsVolume(`vol:${VOL_A}/2026/x.zip`, VOL_A), true);
  assert.equal(usage.bundleBelongsVolume(`vol:${VOL_A}`, VOL_A), true);
  assert.equal(usage.bundleBelongsVolume(`vol:${VOL_A}0/2026/x.zip`, VOL_A), false);
  assert.equal(usage.bundleBelongsVolume('local:pc:C:/x', VOL_A), false);
});

test('collectMarkerUsage：数清单分片与文件标签，副本账按 bundleId 归位', async () => {
  const group = fakeGroup({
    dirs: {
      '/struct': [`${VOL_A}.1796000000000.json`, `${VOL_B}.1796000000001.json`, 'pc.json', `${VOL_A}.notes.json`],
      [`/file-tags/${VOL_A}`]: ['2026'],
      [`/file-tags/${VOL_A}/2026`]: ['tags-20260101-000000-aaaaaa.json'],
      '/file-tags': [VOL_A],
      '/copies': ['WebDav-2'],
      '/copies/WebDav-2': ['2026'],
      '/copies/WebDav-2/2026': ['copies-20260101-000000-bbbbbb.json'],
    },
    files: {
      [`/file-tags/${VOL_A}/2026/tags-20260101-000000-aaaaaa.json`]: JSON.stringify({
        version: 2,
        events: [
          { op: 'set', key: 'Photos', tags: ['public'] },
          { op: 'set', key: 'Docs', tags: ['keep'] },
          { op: 'set', key: 'Old', tags: [] },
        ],
      }),
      '/copies/WebDav-2/2026/copies-20260101-000000-bbbbbb.json': JSON.stringify({
        version: 1,
        records: [
          // readCopyRecords 只收同时有 fileKey + remotePath 的记录，缺一个就当坏片跳过。
          { id: 'c1', bundleId: `vol:${VOL_A}/codes/a.zip`, fileKey: 'codes/a.zip', remotePath: '2026/a.zip', targetId: 'WebDav-2' },
          { id: 'c2', bundleId: `vol:${VOL_B}/codes/b.zip`, fileKey: 'codes/b.zip', remotePath: '2026/b.zip', targetId: 'WebDav-2' },
          { id: 'c3', bundleId: 'local:pc:C:/x/y.zip', fileKey: 'C:/x/y.zip', remotePath: '2026/y.zip', targetId: 'WebDav-2' },
        ],
      }),
    },
  });
  const got = await usage.collectMarkerUsage({ connected: group, volumeIds: [VOL_A, VOL_B] });
  assert.equal(got.usage[VOL_A].shards, 1);
  assert.equal(got.usage[VOL_A].tags, 2, '空标签的事件不算一条');
  assert.equal(got.usage[VOL_A].copies, 1);
  assert.deepEqual(got.usage[VOL_A].errors, []);
  assert.equal(got.usage[VOL_B].shards, 1);
  assert.equal(got.usage[VOL_B].tags, 0);
  assert.equal(got.usage[VOL_B].copies, 1);
});

test('copyBelongsToVolume：现行记录只有 fileKey，也要算到这个卷名下', () => {
  assert.equal(usage.copyBelongsToVolume({ fileKey: `vol:${VOL_A}/codes/a.zip` }, VOL_A), true);
  assert.equal(usage.copyBelongsToVolume({ fileKey: `vol:${VOL_B}/codes/a.zip` }, VOL_A), false);
  assert.equal(usage.copyBelongsToVolume({ bundleId: `vol:${VOL_A}/2026/x.zip`, fileKey: 'codes/x.zip' }, VOL_A), true);
  assert.equal(usage.copyBelongsToVolume({ fileKey: 'C:/x/y.zip' }, VOL_A), false, '老的本机路径无法归卷，不猜');
});

test('collectMarkerUsage：没连上数据组时三类都带原因，不返回 0 冒充「没有」', async () => {
  const got = await usage.collectMarkerUsage({ connected: null, volumeIds: [VOL_A] });
  assert.match(got.usage[VOL_A].errors.join(), /没有连上数据同步组/);
  assert.equal(usage.describeMarkerUsage(got.usage[VOL_A]).includes('名下没有记录'), false);
});

test('collectMarkerUsage：某一类读失败只影响这一类', async () => {
  const group = fakeGroup({
    dirs: { '/struct': [`${VOL_A}.1.json`] },
    files: {},
  });
  // 副本账目录读成 EIO（不是 ENOENT）：listCopyTargets 只在 ENOENT 时当空账，
  // 其它错误必须冒出来，否则「账读不到」会被当成「没搬过」。
  const original = group.fp.readdir;
  group.fp.readdir = async (dir) => {
    if (dir === '/copies') {
      const err = new Error('EIO: disk error');
      err.code = 'EIO';
      throw err;
    }
    return original(dir);
  };
  const got = await usage.collectMarkerUsage({ connected: group, volumeIds: [VOL_A] });
  assert.equal(got.usage[VOL_A].shards, 1);
  assert.match(got.usage[VOL_A].errors.join(), /读副本账失败/);
  assert.match(usage.describeMarkerUsage(got.usage[VOL_A]), /清单分片 1 个/);
});

test('describeMarkerUsage：三类都有、全零、带错误三种说法', () => {
  assert.equal(usage.describeMarkerUsage({ tags: 12, shards: 4, copies: 3, errors: [] }), '标签 12 条 · 清单分片 4 个 · 副本账 3 条');
  assert.equal(usage.describeMarkerUsage({ tags: 0, shards: 0, copies: 0, errors: [] }), '名下没有记录');
  assert.match(usage.describeMarkerUsage({ tags: 2, shards: 0, copies: 0, errors: ['读副本账失败：x'] }), /标签 2 条；读副本账失败：x/);
});
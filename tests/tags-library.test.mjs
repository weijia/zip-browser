import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANNOTATIONS_DATA_PATH,
  STORAGE_META_PATH,
  fileTagPath,
  fileTagsDir,
  netDriveTagsDir,
  ufsTagsDir,
  volumeTagsDir,
} from '../web/tags/paths.js';
import {
  bindDisk,
  bindNetDrive,
  bindPartition,
  bindStorageRow,
  bindUfsNode,
  bindVolume,
  storageMetaKey,
} from '../web/tags/bindings.js';
import { readTagView, writeBindingTags } from '../web/tags/store.js';
import { addTags, matchTags, parseTagText, removeTags } from '../web/tags/values.js';
import { PUBLIC_TAG, PUBLIC_TARGET_TAG, isSystemTag } from '../web/tags/constants.js';
import { readVolumeTags, setVolumeTags } from '../web/tags-sharded.js';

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
  };
}

const connected = (fp) => ({ fp, pathFor: (p) => p });
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);

test('tags/paths：所有标签路径只有一个真源，并保持旧路径不变', () => {
  assert.equal(ufsTagsDir('vol:abc/Photos'), 'ufs-tags/vol_abc_Photos-su3ie0');
  assert.equal(netDriveTagsDir('WebDav-2'), 'net-drive-tags/WebDav-2');
  assert.equal(volumeTagsDir('vol-1'), 'volume-tags/vol-1');
  assert.equal(fileTagsDir('vol-1'), 'file-tags/vol-1');
  assert.equal(fileTagPath('vid-1'), 'file-tags/vid-1.json');
  assert.equal(STORAGE_META_PATH, 'host-disks/storage-meta.json');
  assert.equal(ANNOTATIONS_DATA_PATH, '/annotations.json');
});

test('tags/bindings：卷、网盘、UFS、分区、磁盘各自拿到稳定 key 与命名空间', () => {
  const volume = bindVolume('vol:BBBB-2222');
  assert.equal(volume.scope, 'volume');
  assert.equal(volume.key, 'vol:BBBB-2222');
  assert.equal(volume.metaKey, 'vol:BBBB-2222');
  assert.equal(volume.path, volumeTagsDir('BBBB-2222'), 'vol: 前缀不能进目录名');
  assert.equal(volume.supportsNote, true);

  const net = bindNetDrive('159-1');
  assert.equal(net.scope, 'net');
  assert.equal(net.key, 'net:159-1');
  assert.equal(net.path, netDriveTagsDir('159-1'));
  assert.equal(net.supportsNote, true);

  const netPrefixed = bindNetDrive('net:WebDav-2');
  assert.equal(netPrefixed.key, 'net:WebDav-2');
  assert.equal(netPrefixed.path, netDriveTagsDir('WebDav-2'), 'net: 前缀不能进目录名');

  const ufs = bindUfsNode('bundle-1', 'a/b');
  assert.equal(ufs.scope, 'ufs-node');
  assert.equal(ufs.path, ufsTagsDir('bundle-1'));
  assert.equal(ufs.legacyPaths[0], `ufs-tags/${ufs.path.split('/')[1]}.json`);
  assert.equal(ufs.supportsNote, false);

  const part = bindPartition({
    hostname: 'NAS',
    hostRaw: { hostname: 'NAS' },
    disk: { serial: 'SN002' },
    deviceId: 'X:',
  });
  assert.equal(part.scope, 'partition');
  assert.equal(part.key, 'part:NAS/SN002/X:');
  assert.equal(part.metaKey, part.key);

  const disk = bindDisk({ disk: { serial: 'SN001' }, hostname: 'A' });
  assert.equal(disk.scope, 'disk');
  assert.equal(disk.key, 'disk:SN001');
  assert.equal(disk.metaKey, disk.key);
});

test('tags/bindings：存储行绑定与旧的 storageMetaKey 完全兼容', () => {
  assert.equal(storageMetaKey({ kind: 'volume', volumeId: 'vol:BBBB-2222' }), 'vol:BBBB-2222');
  assert.equal(
    storageMetaKey({ kind: 'partition', hostname: 'NAS', deviceId: 'X:', hostRaw: { hostname: 'NAS' }, disk: { serial: 'SN002' } }),
    'part:NAS/SN002/X:',
  );
  assert.equal(storageMetaKey({ kind: 'net', dir: '159-1', label: '159' }), 'net:159-1');
  assert.equal(storageMetaKey({ kind: 'disk', serial: 'SN001', hostname: 'A' }), 'disk:SN001');
  assert.equal(storageMetaKey({ kind: 'disk', diskId: 'D1', hostname: 'A' }), 'disk:D1');
  assert.equal(bindStorageRow({ kind: 'net', dir: '159-1' }).key, 'net:159-1');
});

test('tags/values：解析、追加、移除、匹配都不改标签大小写与顺序', () => {
  assert.deepEqual(parseTagText('系统盘, 常用  备份、系统盘'), ['系统盘', '常用', '备份']);
  assert.deepEqual(parseTagText('', { maxCount: 8, maxLength: 16 }), []);
  assert.deepEqual(addTags(['冷备'], ['仓库盘', '冷备']), ['冷备', '仓库盘']);
  assert.deepEqual(removeTags(['冷备', '仓库盘'], ['冷备']), ['仓库盘']);
  assert.equal(matchTags(['冷备', '仓库盘'], ['冷备', '仓库盘'], 'and'), true);
  assert.equal(matchTags(['冷备'], ['冷备', '仓库盘'], 'and'), false);
  assert.equal(matchTags(['冷备'], ['冷备', '仓库盘'], 'or'), true);
  assert.equal(matchTags(['冷备'], [], 'and'), false, '空选择不是全选');
});

test('tags/constants：系统标签名集中定义，不靠各处字面量', () => {
  assert.equal(PUBLIC_TARGET_TAG, 'public_target');
  assert.equal(PUBLIC_TAG, 'public');
  assert.equal(isSystemTag(PUBLIC_TARGET_TAG), true);
  assert.equal(isSystemTag('冷备'), false);
});

test('tags/store：主账有片时按更新时间决胜，笔记不混进标签', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  await setVolumeTags(fs, 'vol-1', ['冷备'], { at: T0, host: 'pc' });

  const view = await readTagView(fs, bindVolume('vol-1'), {
    storageMeta: { 'vol:vol-1': { tags: ['仓库盘'], note: '重要资料' } },
  });
  assert.deepEqual(view.tags, ['冷备']);
  assert.equal(view.authority, 'volume-tags');
  assert.equal(view.found, true);
  assert.equal(view.note, '重要资料');
  assert.equal(view.sources.length, 2);
  assert.ok(!view.tags.includes('重要资料'));
});

test('tags/store：meta-only 的分区/磁盘绑定只读 storage-meta', async () => {
  const disk = await readTagView(null, bindDisk({ serial: 'SN001' }), {
    storageMeta: { 'disk:SN001': { tags: ['仓库盘'], note: '备份盘' } },
  });
  assert.deepEqual(disk.tags, ['仓库盘']);
  assert.equal(disk.note, '备份盘');

  const part = await readTagView(null, bindPartition({
    hostname: 'NAS', hostRaw: { hostname: 'NAS' }, disk: { serial: 'SN002' }, deviceId: 'X:',
  }), {
    storageMeta: { 'part:NAS/SN002/X:': { tags: ['系统'], note: '' } },
  });
  assert.deepEqual(part.tags, ['系统']);
});

test('tags/store：写卷标签只落在卷标签分片，不碰 storage-meta', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  const result = await writeBindingTags(fs, bindVolume('vol-1'), ['新标签'], { at: T0, host: 'pc' });
  assert.match(result.path, /^volume-tags\/vol-1\/2026\/tags-/);
  assert.deepEqual(await readVolumeTags(fs, 'vol-1'), ['新标签']);
  assert.ok([...fp.files.keys()].every((key) => key.startsWith('volume-tags/')));
});

test('tags/store：写 UFS 节点标签只写该节点 rel，不影响同 bundle 其他节点', async () => {
  const fp = memoryFs();
  const fs = connected(fp);
  await writeBindingTags(fs, bindUfsNode('bundle-1', 'a/b'), ['旅行'], { at: T0, host: 'pc' });
  const doc = JSON.parse([...fp.files.values()][0]);
  assert.deepEqual(doc.events, [{ op: 'set', rel: 'a/b', tags: ['旅行'] }]);
});

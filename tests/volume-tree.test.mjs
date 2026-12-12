import test from 'node:test';
import assert from 'node:assert/strict';

const vt = await import('../web/volume-tree.js');

test('mergeChildren：目录取并集、文件按 updatedAt 取新、目录优先排序', () => {
  // 时间差要超过 5 分钟容差才算「更新」：多机时钟不同步时不可比。
  const older = 1_700_000_000_000;
  const newer = older + 30 * 60 * 1000;
  const merged = vt.mergeChildren([
    [
      { name: 'b.txt', type: 'file', size: 10, updatedAt: older },
      { name: 'Docs', type: 'folder', children: [{ name: 'x.md', type: 'file', size: 1 }] },
    ],
    [
      { name: 'b.txt', type: 'file', size: 20, updatedAt: newer },
      { name: 'a.txt', type: 'file', size: 5, updatedAt: older - 1000 },
      { name: 'docs', type: 'folder', children: [{ name: 'y.md', type: 'file', size: 2 }] },
    ],
  ]);
  assert.deepEqual(merged.map((n) => `${n.type === 'folder' ? 'd' : 'f'}:${n.name}`),
    ['d:Docs', 'f:a.txt', 'f:b.txt'], '目录在前，名字按 zh-CN 数字序');
  // 大小写不同的同名目录按同一项合并（Windows 卷大小写不敏感），保留先出现的大小写
  assert.equal(merged.filter((n) => n.type === 'folder').length, 1);
  const docs = merged[0];
  assert.deepEqual(docs.children.map((c) => c.name).sort(), ['x.md', 'y.md'], '目录 children 取并集');
  assert.equal(merged.find((n) => n.name === 'b.txt').size, 20, '较新的 updatedAt 覆盖大小');
  assert.equal(merged.find((n) => n.name === 'a.txt').size, 5);
});

test('mergeStructTrees：同名目录统计取 max、sources 合并、根部信息取第一份非空', () => {
  const tree = vt.mergeStructTrees([
    { name: 'C:', volumeId: 'V1', sources: ['zip-browser'], fileCount: 3, totalSize: 300, sizePartial: true,
      children: [{ name: 'Users', type: 'folder', fileCount: 2, totalSize: 100, leaf: false, children: [] }] },
    { name: '', sources: ['dir-struct-gen'], fileCount: 10, totalSize: 1000,
      children: [{ name: 'Users', type: 'folder', fileCount: 8, totalSize: 900, leaf: false, children: [] },
        { name: 'Windows', type: 'folder', children: [] }] },
  ]);
  assert.equal(tree.name, 'C:');
  assert.equal(tree.volumeId, 'V1');
  assert.deepEqual(tree.sources.sort(), ['dir-struct-gen', 'zip-browser']);
  assert.equal(tree.fileCount, 10);
  assert.equal(tree.totalSize, 1000);
  assert.equal(tree.sizePartial, true);
  const users = tree.children.find((n) => n.name === 'Users');
  assert.equal(users.fileCount, 8);
  assert.equal(users.totalSize, 900);
  assert.equal(users.leaf, false, '任一份说还有子目录，就不是末级');
});

test('mergeStructTrees：没有可用分片时返回 null', () => {
  assert.equal(vt.mergeStructTrees([]), null);
  assert.equal(vt.mergeStructTrees([{ name: 'x' }]), null);
});

test('findTreeNode：按路径段下钻；找不到返回 null；空段返回虚拟根', () => {
  const tree = [{ name: 'Users', type: 'folder', children: [{ name: 'me', type: 'folder', children: [] }] }];
  assert.equal(vt.findTreeNode(tree, []).virtualRoot, true);
  assert.deepEqual(vt.findTreeNode(tree, ['Users', 'me']).name, 'me');
  assert.equal(vt.findTreeNode(tree, ['Users', 'nope']), null);
  // 文件不当作目录下钻
  assert.equal(vt.findTreeNode([{ name: 'a.txt', type: 'file' }], ['a.txt']), null);
});

test('mergeStructTrees：时间差 ≤5 分钟不算更新，按 part.id 大者优先', () => {
  const older = 1_700_000_000_000;
  const newer = older + 2 * 60 * 1000; // 只差 2 分钟：不可比
  const tree = vt.mergeStructTrees([
    // part.id 更大的一份时间稍早，仍应赢：多机时钟不同步，id 才是兜底依据
    { volumeId: 'V1', part: { id: 'host-b', generatedAt: older },
      children: [{ name: 'big.bin', type: 'file', size: 200, updatedAt: older }] },
    { volumeId: 'V1', part: { id: 'host-a', generatedAt: newer },
      children: [{ name: 'big.bin', type: 'file', size: 100, updatedAt: newer }] },
  ]);
  const file = tree.children.find((n) => n.name === 'big.bin');
  assert.equal(file.size, 200, '5 分钟容差内按 part.id 取 host-b');
});

test('mergeStructTrees：时间差超过 5 分钟时，新的那份覆盖（即使 part.id 更小）', () => {
  const older = 1_700_000_000_000;
  const newer = older + 30 * 60 * 1000;
  const tree = vt.mergeStructTrees([
    { volumeId: 'V1', part: { id: 'host-b', generatedAt: older },
      children: [{ name: 'big.bin', type: 'file', size: 200, updatedAt: older }] },
    { volumeId: 'V1', part: { id: 'host-a', generatedAt: newer },
      children: [{ name: 'big.bin', type: 'file', size: 100, updatedAt: newer }] },
  ]);
  assert.equal(tree.children.find((n) => n.name === 'big.bin').size, 100);
});

test('mergeStructTrees：统计值取「子树值」与「可见子项之和」的较大者', () => {
  const tree = vt.mergeStructTrees([
    // 父目录只报 5 个文件，但可见子项加起来 7 个 → 取 7，避免「父小于子」
    { volumeId: 'V1', children: [
      { name: 'a', type: 'folder', fileCount: 4, totalSize: 400, children: [] },
      { name: 'b', type: 'folder', fileCount: 3, totalSize: 300, sizePartial: true, children: [] },
    ] },
  ]);
  assert.equal(tree.fileCount, 7);
  assert.equal(tree.totalSize, 700);
  assert.equal(tree.sizePartial, true, '任一侧是下界，合并后仍是下界');

  // 子树值更大时保留子树值：没被单独列出的文件也计入
  const tree2 = vt.mergeStructTrees([
    { volumeId: 'V2', fileCount: 100, totalSize: 10_000, children: [
      { name: 'only', type: 'folder', fileCount: 2, totalSize: 20, children: [] },
    ] },
  ]);
  assert.equal(tree2.fileCount, 100);
  assert.equal(tree2.totalSize, 10_000);
});

test('structVolumeIndex：按主机索引列卷，分片数取 files 并集，未索引分片按前缀并入或计 orphan', () => {
  const docs = {
    'RICHARD.json': { source: 'RICHARD', generatedAt: 2000, mounts: [
      { volumeId: 'V-C', letter: 'C', files: ['V-C.1700000000000', 'V-C.1700000001000'] },
      { volumeId: 'V-D', letter: 'd', files: ['V-D.1700000000000'] },
    ] },
    'zip-browser.ZHANG.json': { source: 'ZHANG', generatedAt: 1500, mounts: [
      { volumeId: 'V-C', letter: 'C', files: ['V-C.1700000002000'] },
      { volumeId: 'V-E', files: ['V-E.1700000000000'] },
    ] },
    'notes.json': { hello: 'not an index' },
  };
  const got = vt.structVolumeIndex([
    ...Object.keys(docs),
    'V-C.1700000003000.json', // 没被索引引用，按前缀归到 V-C
    'V-Z.1700000000000.json', // 完全归不上任何卷 → orphan
  ], (name) => docs[name] || null);
  const c = got.volumes.find((v) => v.volumeId === 'V-C');
  assert.equal(c.drive, 'C:');
  assert.equal(c.shards, 4, '索引里 3 份 + 前缀并入 1 份');
  assert.deepEqual(c.sources.sort(), ['RICHARD', 'ZHANG']);
  assert.equal(c.generatedAt, 2000);
  const d = got.volumes.find((v) => v.volumeId === 'V-D');
  assert.equal(d.drive, 'D:', '小写盘符统一成大写');
  const e = got.volumes.find((v) => v.volumeId === 'V-E');
  assert.equal(e.drive, '', '没有盘符的卷仍然列出');
  assert.equal(got.orphans, 1);
  // 有盘符的排前面，按盘符排序
  assert.deepEqual(got.volumes.map((v) => v.volumeId), ['V-C', 'V-D', 'V-E']);
});

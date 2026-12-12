import test from 'node:test';
import assert from 'node:assert/strict';

const view = await import('../web/ufs-struct-view.js');

test('parseStructPath：根 / 卷 / 卷内目录 / 非 struct 路径', () => {
  assert.deepEqual(view.parseStructPath('/ufs/struct'), { view: 'root' });
  assert.deepEqual(view.parseStructPath('/ufs/struct/'), { view: 'root' });
  const vol = view.parseStructPath('/ufs/struct/04978ade-ee2b-48bf-8404-84e290139858');
  assert.equal(vol.view, 'dir');
  assert.equal(vol.volumeId, '04978ade-ee2b-48bf-8404-84e290139858');
  assert.equal(vol.rel, '');
  const dir = view.parseStructPath('/ufs/struct/V1/Photos/2024');
  assert.equal(dir.view, 'dir');
  assert.deepEqual(dir.segments, ['Photos', '2024']);
  assert.equal(dir.rel, 'Photos/2024');
  assert.equal(view.parseStructPath('/ufs/2026').view, 'none');
  assert.equal(view.parseStructPath('/ufs').view, 'none', '根 /ufs 仍走 bundle 列表');
});

test('structPath：编码每一段，且与 parseStructPath 互逆', () => {
  const path = view.structPath('V 1', 'a b/c#d');
  assert.equal(path, '/ufs/struct/V%201/a%20b/c%23d');
  const back = view.parseStructPath(path);
  assert.equal(back.volumeId, 'V 1');
  assert.equal(back.rel, 'a b/c#d');
});

test('structVolumeLabel：有盘符带盘符，没有就只写 volumeId', () => {
  assert.equal(view.structVolumeLabel({ drive: 'D:', volumeId: 'V-D' }), 'D: · V-D');
  assert.equal(view.structVolumeLabel({ letter: 'c', volumeId: 'V-C' }), 'C: · V-C');
  assert.equal(view.structVolumeLabel({ volumeId: 'V-E' }), 'V-E');
  // 网盘卷的 letter 是「/BAIDU-130:」这种挂载标识，不是盘符，不能当前缀
  const net = view.structVolumeLabel({ letter: '/BAIDU-130:', volumeId: 'openlist-baidu-130' });
  assert.equal(net, 'openlist-baidu-130');
  assert.match(view.structVolumeMeta({ letter: '/BAIDU-130:', volumeId: 'openlist-baidu-130' }), /挂载标识 \/BAIDU-130:/);
  // 真盘符时不重复写「挂载标识」
  assert.equal(view.structVolumeMeta({ drive: 'C:', volumeId: 'V-C' }).includes('挂载标识'), false);
});

test('structVolumeMeta：分片 / 来源 / 最终生成时间 / 挂载 / bundle 引用', () => {
  const meta = view.structVolumeMeta({
    shards: 3, sources: ['RICHARD', 'ZHANG'], generatedAt: 1_700_000_000_000, drive: 'C:', volumeId: 'V-C',
  }, { bundleCount: 2, mountedLetter: 'C' });
  assert.match(meta, /分片 3 份/);
  assert.match(meta, /来源 RICHARD、ZHANG/);
  assert.match(meta, /本机 C:/);
  assert.match(meta, /2 个 bundle 引用此卷/);
  // 没挂载时明说，不显示空白
  assert.match(view.structVolumeMeta({ volumeId: 'V-X' }), /本机未挂载/);
});

test('structSummaryText：卷数与原因，读不到时不装成 0 块卷', () => {
  assert.match(view.structSummaryText({ ok: true, volumes: [] }), /还没有目录清单/);
  assert.match(view.structSummaryText({ ok: true, volumes: [{ generatedAt: 1 }, {}], orphans: 2 }), /2 块卷/);
  assert.match(view.structSummaryText({ ok: true, volumes: [{ generatedAt: 1 }], orphans: 2 }), /2 份分片未挂在/);
  assert.match(view.structSummaryText({ ok: false, error: '同步组未连接' }), /同步组未连接/);
});

test('structVolumeRowsHtml：行上带点击动作与 struct 路径，没有卷时返回空串', () => {
  const html = view.structVolumeRowsHtml([{ volumeId: 'V-C', drive: 'C:', shards: 2, sources: ['RICHARD'] }], {
    mounted: new Map([['v-c', 'C']]),
    bundleCount: new Map([['v-c', 1]]),
  });
  assert.match(html, /data-action="ufs-struct-open"/);
  assert.match(html, /data-path="\/ufs\/struct\/V-C"/);
  assert.match(html, /C: · V-C/);
  assert.match(html, /本机 C:/);
  assert.match(html, /1 个 bundle 引用此卷/);
  assert.equal(view.structVolumeRowsHtml([]), '');
  // 危险字符要转义，不能拼进属性
  const risky = view.structVolumeRowsHtml([{ volumeId: 'V"<x>' }]);
  assert.equal(risky.includes('V"<x>'), false);
  assert.match(risky, /V%22%3Cx%3E/);
});

test('structDirRowHtml：目录可点、文件只占位', () => {
  const dir = view.structDirRowHtml({ name: 'Photos', meta: '文件 12', path: '/ufs/struct/V1/Photos', kind: 'folder' });
  assert.match(dir, /data-action="ufs-struct-open"/);
  assert.match(dir, /data-path="\/ufs\/struct\/V1\/Photos"/);
  assert.match(dir, /icon-dir/);
  const file = view.structDirRowHtml({ name: 'a.jpg', meta: '1.2 MB', kind: 'file' });
  assert.equal(file.includes('data-action'), false, '文件行没有点击动作');
  assert.match(file, /icon-file/);
  assert.match(file, /ufs-struct-file/);
});

test('structPathFromTreePath：/tree/... 换成 /ufs/struct/...，保留原有编码', () => {
  assert.equal(view.structPathFromTreePath('/tree/V1'), '/ufs/struct/V1');
  assert.equal(view.structPathFromTreePath('/tree/V1/Photos/2024'), '/ufs/struct/V1/Photos/2024');
  // 卷 id / 段里带空格时 describeTreePath 已编码，转换不能二次编码
  assert.equal(view.structPathFromTreePath('/tree/V%201/a%20b'), '/ufs/struct/V%201/a%20b');
  // 非 /tree 路径原样返回，调用方不用先判断
  assert.equal(view.structPathFromTreePath('/ufs/2026'), '/ufs/2026');
});

test('结构清单的目录行与 describeTreePath 的合并结果对得上（跨模块）', async () => {
  const disks = await import('../web/host-disks-browser.js');
  const treeCache = {
    ok: true,
    drive: 'C',
    tree: [{ name: 'Photos', type: 'folder', children: [{ name: '2024', type: 'folder', children: [] }] }],
  };
  const rendered = await disks.describeTreePath({}, '/tree/V1/Photos', {
    treeCache,
    readFiles: async () => ({ found: true, files: [{ name: 'a.jpg', size: 1024 }] }),
  });
  const folderSection = (rendered.sections || []).find((section) => /^目录/.test(section.title));
  assert.ok(folderSection, '要有目录分组');
  const row = folderSection.rows[0];
  assert.equal(row.label, '2024');
  // 行 path 是 /tree/...，换壳后必须能解析回同一卷同一层
  const ufsPath = view.structPathFromTreePath(row.path);
  const parsed = view.parseStructPath(ufsPath);
  assert.equal(parsed.view, 'dir');
  assert.equal(parsed.volumeId, 'V1');
  assert.equal(parsed.rel, 'Photos/2024');
  assert.match(view.structDirRowHtml({ name: row.label, meta: row.meta, path: ufsPath, kind: 'folder' }), /data-path="\/ufs\/struct\/V1\/Photos\/2024"/);
  // 文件分组存在但行不可点（占位）
  const fileSection = (rendered.sections || []).find((section) => /^文件/.test(section.title));
  const fileRow = fileSection.rows.find((item) => item.label === 'a.jpg');
  assert.ok(fileRow);
  assert.equal(view.structDirRowHtml({ name: fileRow.label, meta: fileRow.meta, kind: 'file' }).includes('data-action'), false);
});
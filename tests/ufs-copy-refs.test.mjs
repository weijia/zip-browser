import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ufsRefValue, parseUfsRef, ufsRefId, ufsRefLabel, matchUfsDirFiles,
} from '../web/ufs-copy-model.js';
import {
  cleanCopyRef, emptyCopyRefs, addCopyRef, copyRefsFor,
} from '../web/manifest-selection.js';
import { normalizeDocCopyRefs } from '../web/file-list-export.js';

const BUNDLE = 'ufs/2026/ufs-20261207-101500-abc123.jsonl';
const VALUE = '/ufs/2026/ufs-20261207-101500-abc123.jsonl/Photos/a.jpg';

test('ufs 引用 value 由 bundle 路径 + 节点 rel 拼出，能反解回同一对', () => {
  assert.equal(ufsRefValue(BUNDLE, 'Photos/a.jpg'), VALUE);
  assert.deepEqual(parseUfsRef(VALUE), {
    bundlePath: BUNDLE,
    bundleName: 'ufs-20261207-101500-abc123.jsonl',
    year: '2026',
    rel: 'Photos/a.jpg',
  });
  // 其它写法一律视为非法，避免 store 里出现解析不出的引用
  assert.equal(ufsRefValue('copies/2026/x.jsonl', 'a.jpg'), '');
  assert.equal(ufsRefValue(BUNDLE, ''), `/${BUNDLE}`);
  assert.equal(parseUfsRef('https://example.com/a.jpg'), null);
  assert.equal(parseUfsRef('app_data/drive/a.jpg'), null);
});

test('同一份 UFS 快照的引用 id 稳定，不靠随机数去重', () => {
  assert.equal(ufsRefId(VALUE), ufsRefId(VALUE));
  assert.notEqual(ufsRefId(VALUE), ufsRefId(`${VALUE}2`));
  assert.match(ufsRefId(VALUE), /^cp_ufs_[0-9a-z]+$/);
  assert.equal(ufsRefLabel(parseUfsRef(VALUE)), 'UFS 2026 · 20261207-101500-abc123');
});

test('副本引用接受 ufs 类型，但只认 /ufs/…jsonl[/rel] 形状', () => {
  const ref = cleanCopyRef({ kind: 'ufs', value: VALUE, hash: 'SHA256:' + 'a'.repeat(64) });
  assert.equal(ref.kind, 'ufs');
  assert.equal(ref.value, VALUE);
  assert.equal(ref.hash, `sha256:${'a'.repeat(64)}`);
  assert.equal(cleanCopyRef({ kind: 'ufs', value: '/ufs/2026/notabundle/a.jpg' }), null);
  // 非 ufs 类型不带 hash，避免 url/path 引用混进内容指纹
  assert.equal(cleanCopyRef({ kind: 'url', value: 'https://example.com/a.jpg', hash: 'b'.repeat(64) }).hash, undefined);
});

test('ufs 副本引用能存进选择集并按文件取回', () => {
  let state = emptyCopyRefs();
  state = addCopyRef(state, 'C:\\Photos\\a.jpg', cleanCopyRef({ kind: 'ufs', value: VALUE }));
  const refs = copyRefsFor(state, 'c:/photos/a.jpg');
  assert.equal(refs.length, 1);
  assert.equal(refs[0].kind, 'ufs');
  assert.equal(refs[0].value, VALUE);
});

test('本层同名匹配：大小写不敏感、只比直接子文件、标出大小差异与同名重复', () => {
  const localFiles = [
    { path: 'C:\\Photos\\A.JPG', name: 'A.JPG', size: 100 },
    { path: 'C:\\Photos\\b.jpg', name: 'b.jpg', size: 200 },
    { path: 'C:\\Photos\\only-local.jpg', name: 'only-local.jpg', size: 300 },
  ];
  const nodes = [
    { type: 'dir', rel: '', name: 'Photos' },
    { type: 'file', rel: 'a.jpg', name: 'a.jpg', size: 100, hash: 'sha256:aaa' },
    { type: 'file', rel: 'b.jpg', name: 'b.jpg', size: 999 },
    { type: 'file', rel: 'sub/a.jpg', name: 'a.jpg', size: 100 },
  ];
  const rows = matchUfsDirFiles({ localFiles, nodes, rel: '', bundlePath: BUNDLE });
  assert.deepEqual(rows.map((row) => row.localName), ['A.JPG', 'b.jpg']);
  assert.equal(rows[0].sameSize, true);
  assert.equal(rows[0].rel, 'a.jpg', '子目录里的同名文件不参与本层匹配');
  assert.equal(rows[0].value, `/ufs/2026/ufs-20261207-101500-abc123.jsonl/a.jpg`);
  assert.equal(rows[1].sameSize, false, '大小不同要标出来，让调用方默认不勾');
  assert.equal(rows[0].duplicates, 1);
});

test('导出到 file-list 片时保留 ufs 类型与 hash，其它类型的 hash 被丢掉', () => {
  const refs = normalizeDocCopyRefs([
    { id: 'r1', kind: 'ufs', value: VALUE, hash: `sha256:${'c'.repeat(64)}`, addedAt: 1 },
    { id: 'r2', kind: 'url', value: 'https://example.com/a.jpg', hash: `sha256:${'d'.repeat(64)}`, addedAt: 2 },
  ]);
  assert.equal(refs.length, 2);
  const ufs = refs.find((ref) => ref.id === 'r1');
  assert.equal(ufs.kind, 'ufs');
  assert.equal(ufs.hash, `sha256:${'c'.repeat(64)}`);
  assert.equal(refs.find((ref) => ref.id === 'r2').hash, undefined);
});

test('选中子目录时只匹配该目录的直接子文件，同名多条只取第一条并计数', () => {
  const nodes = [
    { type: 'file', rel: 'sub/a.jpg', name: 'a.jpg', size: 10 },
    { type: 'file', rel: 'sub/a.jpg', name: 'a.jpg', size: 11 },
  ];
  const rows = matchUfsDirFiles({
    localFiles: [{ path: 'C:\\x\\a.jpg', name: 'a.jpg', size: 10 }],
    nodes,
    rel: 'sub',
    bundlePath: BUNDLE,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].duplicates, 2);
  assert.equal(rows[0].sameSize, true, '按第一条节点比较大小');
});
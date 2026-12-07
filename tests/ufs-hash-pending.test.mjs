import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeBundleNode, makeBundle } from '../web/ufs-store.js';

test('采集没算 hash 的文件节点标成「待补算」，而不是当成失败或缺失', () => {
  const node = normalizeBundleNode({ type: 'file', rel: 'a.txt', name: 'a.txt', size: 3, mtime: 100 });
  assert.equal(node.hash, undefined);
  assert.equal(node.hashError, undefined);
  assert.equal(node.hashPending, true);
});

test('已经有 hash 的文件节点不标待补算', () => {
  const node = normalizeBundleNode({ type: 'file', rel: 'a.txt', name: 'a.txt', hash: 'sha256:abc' });
  assert.equal(node.hash, 'sha256:abc');
  assert.equal(node.hashPending, undefined);
});

test('hash 算失败的文件节点仍是失败，不能混进待补算', () => {
  const node = normalizeBundleNode({ type: 'file', rel: 'a.txt', name: 'a.txt', hashError: 'EACCES' });
  assert.equal(node.hashError, 'EACCES');
  assert.equal(node.hashPending, undefined);
});

test('bundle 摘要分开统计待补算与失败，体积照旧完整', () => {
  const bundle = makeBundle(
    { id: 'b1', name: 'root', type: 'dir', source: { kind: 'volume', volumeId: 'C:', rel: 'root' }, addedAt: 1 },
    [
      { type: 'dir', rel: '', name: 'root' },
      { type: 'file', rel: 'a.txt', name: 'a.txt', size: 3, mtime: 100 },
      { type: 'file', rel: 'b.txt', name: 'b.txt', hash: 'sha256:def', size: 4, mtime: 100 },
      { type: 'file', rel: 'c.txt', name: 'c.txt', hashError: 'EACCES', size: 5, mtime: 100 },
    ],
  );
  assert.equal(bundle.summary.files, 3);
  assert.equal(bundle.summary.size, 12);
  assert.equal(bundle.summary.hashPending, 1);
  assert.equal(bundle.summary.hashFailed, 1);
});
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { ufsTagKey } from '../web/tags-sharded.js';
import { checkWebdavQuota, uploadWebdav, remoteRoot, remoteFileUrl } from '../server/webdav-upload.js';

function fakeDav() {
  const files = new Map();
  const dirs = new Set();
  const server = http.createServer(async (req, res) => {
    const expected = `Basic ${Buffer.from('davuser:davpass').toString('base64')}`;
    if (req.headers.authorization !== expected) {
      res.writeHead(401).end('unauthorized');
      return;
    }
    const url = decodeURIComponent(req.url);
    if (req.method === 'MKCOL') {
      dirs.add(url);
      res.writeHead(201).end();
      return;
    }
    if (req.method === 'HEAD') {
      const body = files.get(url);
      if (body === undefined) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Length': String(body.length) }).end();
      return;
    }
    if (req.method === 'PUT') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      files.set(url, Buffer.concat(chunks));
      res.writeHead(201).end();
      return;
    }
    res.writeHead(405).end();
  });
  return { server, files, dirs };
}

test('WebDAV 路径拼接：不重复 remotePath，也不重复 public 层', () => {
  const base = remoteRoot({ url: 'https://dav.example.com/dav/', remotePath: '/dav' });
  assert.equal(base, 'https://dav.example.com/dav');
  assert.equal(
    remoteFileUrl({ url: 'https://dav.example.com', remotePath: '/public' }, '2026/abc/a b.txt'),
    'https://dav.example.com/public/2026/abc/a%20b.txt',
  );
});

test('WebDAV 上传到中转站文件，HEAD 幂等跳过，配额记账与超额拒绝', async () => {
  const dav = fakeDav();
  await new Promise((resolve) => dav.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${dav.server.address().port}`;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-webdav-'));
  const key = ufsTagKey('bundle-1');
  const destRel = `2026/${key}/dir/file.txt`;
  const stagedDir = path.join(root, 'WebDav-1', 'data', 'public', '2026', key, 'dir');
  await fs.mkdir(stagedDir, { recursive: true });
  const content = Buffer.from('hello webdav');
  await fs.writeFile(path.join(stagedDir, 'file.txt'), content);

  let upRemaining = '1 GB';
  const options = {
    readCache: async () => ({
      cacheRoot: root,
      entries: [{
        dir: 'WebDav-1', backend: 'WebDav', url: base, username: 'davuser',
        keepassId: 'kp-1', remotePath: '/dav', upRemaining, quotaResetDay: 5,
      }],
    }),
    getPassword: () => 'davpass',
  };
  const request = {
    target: 'WebDav-1',
    files: [{ key: 'bundle-1|dir/file.txt|WebDav-1', bundleId: 'bundle-1', year: '2026', destRel }],
    vaultSessionId: 'test-session',
  };

  try {
    const first = await uploadWebdav(request, options);
    assert.equal(first.results[0].action, 'uploaded', first.results[0].reason);
    assert.equal(first.bytes, content.length);
    assert.deepEqual(dav.files.get(`/dav/public/${destRel}`), content);
    assert.ok(dav.dirs.size >= 3, '应创建 public/年/bundleKey 目录');

    const quota = await checkWebdavQuota({ target: 'WebDav-1', estimatedBytes: 1 }, options);
    assert.equal(quota.usedBytes, content.length);
    assert.equal(quota.budgetBytes, 1024 ** 3);

    const second = await uploadWebdav(request, options);
    assert.equal(second.results[0].action, 'skipped');
    assert.equal(second.bytes, 0);

    upRemaining = '1 B';
    await assert.rejects(() => uploadWebdav(request, options), /超过本期剩余/);
  } finally {
    dav.server.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { ufsTagKey } from '../web/tags-sharded.js';
import { checkWebdavQuota, probeWebdav, uploadWebdav, remoteRoot, remoteFileUrl } from '../server/webdav-upload.js';

function fakeDav(options = {}) {
  const files = new Map();
  const dirs = new Set();
  const mkcolCalls = [];
  // 可选：前 N 次 MKCOL 返回 503，用于验证限流重试。
  let mkcol503Left = Number(options.mkcol503 || 0);
  const server = http.createServer(async (req, res) => {
    const expected = `Basic ${Buffer.from('davuser:davpass').toString('base64')}`;
    if (req.headers.authorization !== expected) {
      res.writeHead(401).end('unauthorized');
      return;
    }
    const url = decodeURIComponent(req.url);
    if (req.method === 'PROPFIND') {
      // 与真 WebDAV 一致：目录存在回 207，不存在回 404。
      const parent = url.replace(/\/$/, '');
      const exists = [...dirs].some((d) => d === parent || d.startsWith(`${parent}/`))
        || [...files.keys()].some((f) => f.startsWith(`${parent}/`));
      res.writeHead(exists ? 207 : 404).end();
      return;
    }
    if (req.method === 'MKCOL') {
      mkcolCalls.push(url);
      if (mkcol503Left > 0) {
        mkcol503Left -= 1;
        res.writeHead(503).end('throttled');
        return;
      }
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
      // 真实 WebDAV 对 If-None-Match: * 在目标已存在时返回 412。
      if (req.headers['if-none-match'] === '*' && files.has(url)) {
        res.writeHead(412).end();
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      files.set(url, Buffer.concat(chunks));
      res.writeHead(201).end();
      return;
    }
    res.writeHead(405).end();
  });
  return { server, files, dirs, mkcolCalls };
}

test('WebDAV 路径拼接：不重复 remotePath，也不重复 public 层', () => {
  const base = remoteRoot({ url: 'https://dav.example.com/dav/', remotePath: '/dav' });
  assert.equal(base, 'https://dav.example.com/dav');
  assert.equal(
    remoteFileUrl({ url: 'https://dav.example.com', remotePath: '/public' }, '2026/abc/a b.txt'),
    'https://dav.example.com/public/2026/abc/a%20b.txt',
  );
});

test('远端目录已存在时跳过 MKCOL，避免坚果云对重复建目录返回 503', async () => {
  const dav = fakeDav();
  await new Promise((resolve) => dav.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${dav.server.address().port}`;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-webdav-'));
  const key = ufsTagKey('bundle-1');
  const destRel = `2026/${key}/dir/file.txt`;
  const stagedDir = path.join(root, 'WebDav-1', 'data', 'public', '2026', key, 'dir');
  await fs.mkdir(stagedDir, { recursive: true });
  await fs.writeFile(path.join(stagedDir, 'file.txt'), Buffer.from('hello'));

  // 远端 public 及整条目录链都已存在。
  dav.dirs.add('/dav/public');
  dav.dirs.add('/dav/public/2026');
  dav.dirs.add(`/dav/public/2026/${key}`);
  dav.dirs.add(`/dav/public/2026/${key}/dir`);

  const options = {
    readCache: async () => ({
      cacheRoot: root,
      entries: [{
        dir: 'WebDav-1', backend: 'WebDav', url: base, username: 'davuser',
        keepassId: 'kp-1', remotePath: '/dav', upRemaining: '1 GB', quotaResetDay: 5,
      }],
    }),
    getPassword: () => 'davpass',
  };
  const request = {
    target: 'WebDav-1',
    files: [{ key: `bundle-1|dir/file.txt|WebDav-1`, bundleId: 'bundle-1', year: '2026', destRel }],
    vaultSessionId: 'test-session',
  };

  try {
    const result = await uploadWebdav(request, options);
    assert.equal(result.results[0].action, 'uploaded', result.results[0].reason);
    assert.equal(dav.mkcolCalls.length, 0, '目录已存在时不应再发 MKCOL');
  } finally {
    dav.server.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('MKCOL 遇到 503 会退避重试成功', async () => {
  const dav = fakeDav({ mkcol503: 1 });
  await new Promise((resolve) => dav.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${dav.server.address().port}`;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-webdav-'));
  const key = ufsTagKey('bundle-1');
  const destRel = `2026/${key}/file.txt`;
  const stagedDir = path.join(root, 'WebDav-1', 'data', 'public', '2026', key);
  await fs.mkdir(stagedDir, { recursive: true });
  await fs.writeFile(path.join(stagedDir, 'file.txt'), Buffer.from('hello'));

  const options = {
    readCache: async () => ({
      cacheRoot: root,
      entries: [{
        dir: 'WebDav-1', backend: 'WebDav', url: base, username: 'davuser',
        keepassId: 'kp-1', remotePath: '/dav', upRemaining: '1 GB', quotaResetDay: 5,
      }],
    }),
    getPassword: () => 'davpass',
  };
  const request = {
    target: 'WebDav-1',
    files: [{ key: `bundle-1|file.txt|WebDav-1`, bundleId: 'bundle-1', year: '2026', destRel }],
    vaultSessionId: 'test-session',
  };

  try {
    const result = await uploadWebdav(request, options);
    assert.equal(result.results[0].action, 'uploaded', result.results[0].reason);
    assert.ok(dav.mkcolCalls.length >= 2, '503 后应重试 MKCOL');
  } finally {
    dav.server.close();
    await fs.rm(root, { recursive: true, force: true });
  }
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
    assert.equal(second.droppedStaging, 0, '中转站已清空时不应再删一遍');

    // 中转站上传成功后就该被清掉：留着硬链接会让「退役原版」永远释放不出空间。
    const stagedFile = path.join(stagedDir, 'file.txt');
    await assert.rejects(() => fs.stat(stagedFile), /ENOENT/);

    // 要再传一次必须重新 publish（重新落中转站）。
    await fs.writeFile(stagedFile, content);
    upRemaining = '1 B';
    await assert.rejects(() => uploadWebdav(request, options), /超过本期可用/);
  } finally {
    dav.server.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('同一远端路径只写一次：探测报存在，异内容拒绝覆盖', async () => {
  const dav = fakeDav();
  await new Promise((resolve) => dav.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${dav.server.address().port}`;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-webdav-'));
  const key = ufsTagKey('bundle-1');
  const destRel = `2026/${key}/dir/file.txt`;
  const stagedDir = path.join(root, 'WebDav-1', 'data', 'public', '2026', key, 'dir');
  await fs.mkdir(stagedDir, { recursive: true });
  await fs.writeFile(path.join(stagedDir, 'file.txt'), Buffer.from('local content'));

  const options = {
    readCache: async () => ({
      cacheRoot: root,
      entries: [{
        dir: 'WebDav-1', backend: 'WebDav', url: base, username: 'davuser',
        keepassId: 'kp-1', remotePath: '/dav', upRemaining: '1 GB', quotaResetDay: 5,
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
    const absent = await probeWebdav(request, options);
    assert.equal(absent.results[0].exists, false);

    // 远端已被别的内容占住（大小不同）
    const remote = Buffer.from('someone else wrote a much longer body here');
    dav.files.set(`/dav/public/${destRel}`, remote);

    const present = await probeWebdav(request, options);
    assert.equal(present.results[0].exists, true);
    assert.equal(present.results[0].remoteSize, remote.length);

    const uploaded = await uploadWebdav(request, options);
    assert.equal(uploaded.results[0].action, 'conflict');
    assert.equal(uploaded.bytes, 0);
    assert.deepEqual(dav.files.get(`/dav/public/${destRel}`), remote, '远端内容必须原样保留');
    // 冲突时不能删中转站：那份文件还得留着重新对账或换路径重试。
    assert.equal(uploaded.droppedStaging, 0);
    await fs.stat(path.join(stagedDir, 'file.txt'));
  } finally {
    dav.server.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('同一文件换了内容：带 overwrite 标记时原地覆盖旧副本', async () => {
  const dav = fakeDav();
  await new Promise((resolve) => dav.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${dav.server.address().port}`;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-webdav-'));
  const key = ufsTagKey('bundle-1');
  const destRel = `2026/${key}/dir/file.txt`;
  const stagedDir = path.join(root, 'WebDav-1', 'data', 'public', '2026', key, 'dir');
  await fs.mkdir(stagedDir, { recursive: true });
  await fs.writeFile(path.join(stagedDir, 'file.txt'), Buffer.from('new content'));

  const options = {
    readCache: async () => ({
      cacheRoot: root,
      entries: [{
        dir: 'WebDav-1', backend: 'WebDav', url: base, username: 'davuser',
        keepassId: 'kp-1', remotePath: '/dav', upRemaining: '1 GB', quotaResetDay: 5,
      }],
    }),
    getPassword: () => 'davpass',
  };
  const request = {
    target: 'WebDav-1',
    files: [{
      key: 'bundle-1|dir/file.txt|WebDav-1', bundleId: 'bundle-1', year: '2026',
      destRel, overwrite: true,
    }],
    vaultSessionId: 'test-session',
  };

  try {
    const old = Buffer.from('old content');
    dav.files.set(`/dav/public/${destRel}`, old);

    const result = await uploadWebdav(request, options);
    assert.equal(result.results[0].action, 'uploaded', result.results[0].reason);
    assert.equal(String(dav.files.get(`/dav/public/${destRel}`)), 'new content', '旧副本应被新内容替换');
  } finally {
    dav.server.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('部分上传：留 300MB 保底，装不下的整文件顺延，单文件不切分', async () => {
  const dav = fakeDav();
  await new Promise((resolve) => dav.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${dav.server.address().port}`;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zb-webdav-'));
  const key = ufsTagKey('bundle-1');
  const stagedDir = path.join(root, 'WebDav-1', 'data', 'public', '2026', key);
  await fs.mkdir(stagedDir, { recursive: true });
  // 账期剩余刻意压到不足 300MB：保底后可用为 0，全部文件都应顺延。
  const small = Buffer.from('small file');
  await fs.writeFile(path.join(stagedDir, 'a.txt'), small);
  await fs.writeFile(path.join(stagedDir, 'b.txt'), Buffer.from('another small file'));

  const options = {
    readCache: async () => ({
      cacheRoot: root,
      entries: [{
        dir: 'WebDav-1', backend: 'WebDav', url: base, username: 'davuser',
        keepassId: 'kp-1', remotePath: '/dav', upRemaining: '100 MB', quotaResetDay: 5,
      }],
    }),
    getPassword: () => 'davpass',
  };
  const fileOf = (name) => ({
    key: `bundle-1|dir/${name}|WebDav-1`, bundleId: 'bundle-1', year: '2026', destRel: `2026/${key}/${name}`,
  });
  const request = {
    target: 'WebDav-1',
    files: [fileOf('a.txt'), fileOf('b.txt')],
    vaultSessionId: 'test-session', allowPartial: true,
  };

  try {
    // 非 partial：超保底后整批拒绝（保持旧行为）。
    await assert.rejects(() => uploadWebdav({ ...request, allowPartial: false }, options), /超过本期可用/);

    // partial：全部顺延，远端一个字节都没写，账本也不记。
    const deferred = await uploadWebdav(request, options);
    assert.equal(deferred.deferredCount, 2);
    assert.equal(deferred.bytes, 0);
    assert.equal(deferred.quota.spendableBytes, 0);
    assert.equal(deferred.quota.reserveBytes, 300 * 1024 ** 2);
    assert.ok(deferred.results.every((row) => row.action === 'deferred'));
    assert.equal(dav.files.size, 0, '顺延的文件不该出现在远端');

    // 放宽额度到够用：整文件上传，单个文件完整性不受影响。
    const roomy = {
      ...options,
      readCache: async () => ({
        cacheRoot: root,
        entries: [{
          dir: 'WebDav-1', backend: 'WebDav', url: base, username: 'davuser',
          keepassId: 'kp-1', remotePath: '/dav', upRemaining: '1 GB', quotaResetDay: 5,
        }],
      }),
    };
    const done = await uploadWebdav(request, roomy);
    assert.equal(done.deferredCount, 0);
    assert.ok(done.results.every((row) => row.action === 'uploaded'));
    assert.deepEqual(dav.files.get(`/dav/public/2026/${key}/a.txt`), small);
  } finally {
    dav.server.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

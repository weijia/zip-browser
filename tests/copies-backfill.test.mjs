import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildUfsHashMap,
  collectHistoryItems,
  extractShareCode,
  fileKeyFromBundle,
  findLegacyRef,
  formatReport,
  planBackfill,
} from '../web/copies-backfill.js';
import { makeCopyRecord } from '../web/copy-store.js';

test('collectHistoryItems 兼容 v2 items 与 v1 results', () => {
  const rows = [
    {
      run: 'r2', at: 200, targets: ['Lanzou-1'],
      items: [{ fileKey: 'vol:v1/a.jpg', targetId: 'Lanzou-1', action: 'linked', hash: 'sha256:aa', size: 10, remotePath: '2026/k/a.jpg' }],
      results: {},
    },
    {
      // readPublishHistory 对 v1 会返回 items: []（空数组）+ results{}，必须回退到 results。
      run: 'r1', at: 100, targets: ['WebDav-1'], items: [], results: {
        'vol:v1/b.jpg|WebDav-1': { action: 'uploaded', hash: 'sha256:bb', size: 20, destRel: '2025/k/b.jpg' },
      },
    },
  ];
  const items = collectHistoryItems(rows);
  assert.equal(items.length, 2);
  assert.equal(items[0].item.fileKey, 'vol:v1/a.jpg');
  assert.equal(items[1].item.key, 'vol:v1/b.jpg|WebDav-1');
});

test('fileKeyFromBundle 按 bundleId + rel 反推', () => {
  assert.equal(fileKeyFromBundle('vol:v1/Photos', 'a.jpg'), 'vol:v1/Photos/a.jpg');
  assert.equal(fileKeyFromBundle('vol:v1', '2024/a.jpg'), 'vol:v1/2024/a.jpg');
  assert.equal(fileKeyFromBundle('local:pc:D:\\x', 'a.jpg'), 'local:pc:D:/x/a.jpg');
});

test('extractShareCode 从 note 抓提取码', () => {
  assert.equal(extractShareCode('提取码 88ro'), '88ro');
  assert.equal(extractShareCode('提取码：abcd1234'), 'abcd1234');
  assert.equal(extractShareCode('无提取码'), '');
});

test('findLegacyRef 按 host-relative 路径大小写不敏感匹配', () => {
  const refs = {
    'D:/Photos/a.jpg': [
      { id: 'r1', kind: 'url', value: 'https://wwbch.lanzouw.com/iPOS04hngjaf', note: '提取码 88ro', label: '蓝奏云' },
      { id: 'r2', kind: 'path', value: '/x/y' },
    ],
  };
  const hit = findLegacyRef(refs, 'd:/photos/A.JPG', 'Lanzou-1');
  assert.equal(hit.id, 'r1');
  assert.equal(findLegacyRef(refs, 'D:/Photos/b.jpg', 'Lanzou-1'), null);
  // 卷映射缺失盘符：用 fileKey 路径尾部（无盘符）也能匹配到 C:/... 的引用。
  const byTail = findLegacyRef(refs, 'photos/a.jpg', 'Lanzou-1');
  assert.equal(byTail.id, 'r1');
});

test('planBackfill: v2 WebDAV uploaded → active path 记录', () => {
  const historyRows = [{
    run: 'r1', at: 1000, targets: ['WebDav-2'],
    items: [{
      fileKey: 'vol:v1/a.jpg', targetId: 'WebDav-2', action: 'uploaded',
      hash: 'sha256:9f2c', size: 12345, remotePath: '2026/bundle/a.jpg',
    }],
  }];
  const plan = planBackfill({
    historyRows,
    entries: [{ dir: 'WebDav-2', backend: 'WebDav', name: '坚果云' }],
  });
  assert.equal(plan.records.length, 1);
  const r = plan.records[0];
  assert.equal(r.status, 'active');
  assert.equal(r.contentHash, '9f2c');
  assert.equal(r.locator, undefined, 'WebDAV 不写 locator');
  assert.equal(r.targetKind, 'WebDav');
  assert.equal(plan.duplicates.length, 0);
});

test('planBackfill: 蓝奏云 linked + 手工分享链接 → active share 记录', () => {
  const historyRows = [{
    run: 'r2', at: 2000, targets: ['Lanzou-1'],
    items: [{
      fileKey: 'vol:v1/b.jpg', targetId: 'Lanzou-1', action: 'linked',
      hash: 'sha256:abcd', size: 50, remotePath: '2026/bundle/b.jpg',
    }],
  }];
  const letters = new Map([['v1', 'D']]);
  const legacyRefs = {
    'D:/b.jpg': [{ id: 'r1', kind: 'url', value: 'https://wwbch.lanzouw.com/iPOS04hngjaf', note: '提取码 88ro' }],
  };
  const plan = planBackfill({
    historyRows,
    legacyRefs,
    letters,
    entries: [{ dir: 'Lanzou-1', backend: 'Lanzou', name: '蓝奏云' }],
  });
  assert.equal(plan.records.length, 1);
  const r = plan.records[0];
  assert.equal(r.locator, 'share');
  assert.equal(r.share.url, 'https://wwbch.lanzouw.com/iPOS04hngjaf');
  assert.equal(r.share.code, '88ro');
  assert.equal(r.status, 'active');
});

test('planBackfill: legacyRefs 带 { refs } 外壳时也能匹配蓝奏云链接', () => {
  const historyRows = [{
    run: 'r2b', at: 2001, targets: ['Lanzou-1'],
    items: [{
      fileKey: 'vol:v1/b.jpg', targetId: 'Lanzou-1', action: 'linked',
      hash: 'sha256:abcd', size: 50, remotePath: '2026/bundle/b.jpg',
    }],
  }];
  const letters = new Map([['v1', 'D']]);
  // selectionStore.get('copies') 的形状是 { v, updatedAt, refs }，不是裸 refs map。
  const legacyRefs = {
    v: 1,
    updatedAt: 2001,
    refs: {
      'D:/b.jpg': [{ id: 'r1', kind: 'url', value: 'https://wwbch.lanzouw.com/iPOS04hngjaf', note: '提取码 88ro' }],
    },
  };
  const plan = planBackfill({ historyRows, legacyRefs, letters, entries: [] });
  assert.equal(plan.records.length, 1);
  assert.equal(plan.records[0].locator, 'share');
  assert.equal(plan.records[0].share.code, '88ro');
});

test('planBackfill: 蓝奏云找不到分享链接时跳过且不产出 share', () => {
  const historyRows = [{
    run: 'r3', at: 3000, targets: ['Lanzou-1'],
    items: [{
      fileKey: 'vol:v1/c.jpg', targetId: 'Lanzou-1', action: 'copied',
      hash: 'sha256:eeee', size: 60, remotePath: '2026/bundle/c.jpg',
    }],
  }];
  const plan = planBackfill({ historyRows, legacyRefs: null, entries: [] });
  // 蓝奏云没有分享链接时整条跳过：本地缓存路径拼出的 URL 打不开，不能写成 path 记录。
  assert.equal(plan.records.length, 0);
  assert.equal(plan.skipped.length, 1);
  assert.match(plan.skipped[0].reason, /未找到分享链接/);
});

test('planBackfill: v1 results 反推 fileKey 并映射 status', () => {
  const historyRows = [{
    run: 'r4', at: 4000, targets: ['WebDav-1'],
    results: {
      'vol:v1/Photos/d.jpg|WebDav-1': { action: 'uploaded', hash: 'sha256:1234', size: 80, destRel: '2025/k/d.jpg' },
    },
  }];
  const plan = planBackfill({ historyRows, entries: [{ dir: 'WebDav-1', backend: 'WebDav' }] });
  assert.equal(plan.records.length, 1);
  assert.equal(plan.records[0].fileKey, 'vol:v1/Photos/d.jpg');
  assert.equal(plan.records[0].remotePath, '2025/k/d.jpg');
  assert.equal(plan.records[0].status, 'active');
});

test('planBackfill: failed/deferred 不写；缺字段跳过', () => {
  const historyRows = [{
    run: 'r5', at: 5000, targets: ['WebDav-1'],
    items: [
      { fileKey: 'vol:v1/e.jpg', targetId: 'WebDav-1', action: 'failed', hash: 'sha256:11', remotePath: '2026/k/e.jpg' },
      { fileKey: 'vol:v1/f.jpg', targetId: 'WebDav-1', action: 'deferred', hash: 'sha256:22', remotePath: '2026/k/f.jpg' },
      { fileKey: 'vol:v1/g.jpg', targetId: 'WebDav-1', action: 'uploaded', remotePath: '2026/k/g.jpg' },
    ],
  }];
  const plan = planBackfill({ historyRows });
  assert.equal(plan.records.length, 0);
  assert.equal(plan.skipped.length, 3);
});

test('planBackfill: UFS 节点补回历史 uploaded 缺失的 hash', () => {
  const bundles = [{
    meta: { id: 'vol:v1/Photos' },
    nodes: [
      { type: 'dir', rel: '', name: 'Photos' },
      { type: 'file', rel: 'a.jpg', name: 'a.jpg', hash: 'sha256:abcd1234' },
    ],
  }];
  const ufsHashMap = buildUfsHashMap(bundles);
  assert.equal(ufsHashMap.get('vol:v1/Photos/a.jpg'), 'abcd1234');
  const historyRows = [{
    run: 'r5b', at: 5001, targets: ['WebDav-2'],
    items: [{
      fileKey: 'vol:v1/Photos/a.jpg', targetId: 'WebDav-2', action: 'uploaded',
      size: 10, remotePath: '2026/k/a.jpg',
    }],
  }];
  const plan = planBackfill({
    historyRows, ufsHashMap, entries: [{ dir: 'WebDav-2', backend: 'WebDav' }],
  });
  assert.equal(plan.records.length, 1);
  assert.equal(plan.records[0].contentHash, 'abcd1234');
  assert.equal(plan.hashRebuilt, 1);
  assert.equal(plan.skipped.length, 0);
});

test('planBackfill: 已存在的副本进 duplicates，不重复产出', () => {
  const historyRows = [{
    run: 'r6', at: 6000, targets: ['WebDav-2'],
    items: [{
      fileKey: 'vol:v1/h.jpg', targetId: 'WebDav-2', action: 'uploaded',
      hash: 'sha256:5678', size: 90, remotePath: '2026/k/h.jpg',
    }],
  }];
  const existing = [makeCopyRecord({
    fileKey: 'vol:v1/h.jpg', contentHash: 'sha256:5678', targetId: 'WebDav-2',
    remotePath: '2026/k/h.jpg', status: 'active',
  })];
  const plan = planBackfill({ historyRows, existingRecords: existing });
  assert.equal(plan.records.length, 0);
  assert.equal(plan.duplicates.length, 1);
  assert.match(plan.duplicates[0].reason, /已存在/);
});

test('planBackfill: 同一历史内重复事实只写一条', () => {
  const item = {
    fileKey: 'vol:v1/i.jpg', targetId: 'WebDav-2', action: 'uploaded',
    hash: 'sha256:9999', size: 100, remotePath: '2026/k/i.jpg',
  };
  const historyRows = [
    { run: 'r7', at: 7000, targets: ['WebDav-2'], items: [item] },
    { run: 'r8', at: 8000, targets: ['WebDav-2'], items: [{ ...item }] },
  ];
  const plan = planBackfill({ historyRows });
  assert.equal(plan.records.length, 1);
  assert.equal(plan.duplicates.length, 1);
  assert.match(plan.duplicates[0].reason, /本次历史内重复/);
});

test('makeCopyRecord: share 型写 locator/share，path 型不写', () => {
  const shared = makeCopyRecord({
    fileKey: 'vol:v1/x.jpg', contentHash: 'aa', targetId: 'Lanzou-1', remotePath: '2026/k/x.jpg',
    locator: 'share', share: { url: 'https://x.lanzou.com/abc', code: '1234' },
  });
  assert.equal(shared.locator, 'share');
  assert.deepEqual(shared.share, { url: 'https://x.lanzou.com/abc', code: '1234' });

  const path = makeCopyRecord({
    fileKey: 'vol:v1/y.jpg', contentHash: 'bb', targetId: 'WebDav-2', remotePath: '2026/k/y.jpg',
  });
  assert.equal(path.locator, undefined);
  assert.equal(path.share, undefined);

  const badShare = makeCopyRecord({
    fileKey: 'vol:v1/z.jpg', contentHash: 'cc', targetId: 'Lanzou-1', remotePath: '2026/k/z.jpg',
    locator: 'share', share: { url: 'not-a-url' },
  });
  assert.equal(badShare.locator, undefined, '非法 URL 时退回 path');
});

test('formatReport 输出三项计数与明细', () => {
  const plan = {
    records: [{ targetId: 'WebDav-2', status: 'active', locator: undefined, fileKey: 'vol:v1/a.jpg', contentHash: 'abcdef123456', remotePath: '2026/k/a.jpg' }],
    skipped: [{ reason: '缺字段', key: 'vol:v1/b.jpg' }],
    duplicates: [{ id: 'cp_x', reason: '已存在', key: 'vol:v1/c.jpg' }],
  };
  const text = formatReport(plan);
  assert.match(text, /待写入 1 条/);
  assert.match(text, /跳过 1 条/);
  assert.match(text, /重复 1 条/);
  assert.match(text, /WebDav-2 \| active \| path/);
});

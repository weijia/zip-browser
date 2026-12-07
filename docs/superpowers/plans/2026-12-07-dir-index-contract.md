# dir-index 契约落地实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 `dir-index` 从"JSON 分片缓存库"升级为带统一契约的索引服务（Source / Store / Service），并接入 zip-browser 的四个哈希入口与扫描任务。

**Architecture:** 核心只做判定与存储，平台差异由 Source 的 `capabilities` 声明并通过 `unknown` 统一降级；Service 负责 single-flight、写队列、优先级与取消，且不持有模块级全局状态。旧的 `src/indexer.js` 保留为 deprecated，迁移完成后删除。

**Tech Stack:** Node ESM、`node:test`、`node:sqlite`（可选子路径）、现有 `package.json` scripts。

**Spec:** `docs/superpowers/specs/2026-12-07-dir-index-contract-design.md`

## Global Constraints

- `dir-index` 核心零第三方依赖；`engines` 保持 `>=18`，不得整体抬高。
- hash 字符串固定 `sha256:` + 64 位小写十六进制；其他格式视为非法记录，拒写。
- descriptor 判定字段为 `null` 时结果为 `unknown`；`unknown` 与 `stale` 一律重算，`unknown` 永不返回缓存值。
- 不写 0 / `Date.now()` 作为缺失时间戳的替身。
- 核心不得使用 Node 20+ API（`AbortSignal.any`、`fs.glob` 等）。
- 不引入模块级全局状态；每个对象实例化，显式 `close()`。
- 每个任务结束时 `node --test packages/dir-index/test/*.test.mjs` 必须全绿；每个任务一次 commit。
- `node:sqlite` 测试需带 `--disable-warning=ExperimentalWarning`。

## Review Focus

1. 第三方工具写入的 `mtime = 0` 或负值（解压、同步盘）——必须判 `unknown` 并重算，绝不能返回旧 hash。
2. Windows 上大小写不同的同一路径（`C:\A\b.txt` 与 `c:\a\B.TXT`）——必须落到同一条记录。
3. junction / symlink 指向同一目录——`realpath` 归一后不得重复计数。
4. 同键两个并发请求，其中一个 abort——另一个必须拿到结果。
5. Store 打不开（文件损坏、无权限）——所有请求退化为 `computed`，不得抛错中断扫描。

---

## Task 1: 错误类型与状态常量

**Files:**
- Create: `packages/dir-index/src/errors.js`
- Test: `packages/dir-index/test/errors.test.mjs`

**Interfaces:**
- Produces: `CODES`（`['missing','permission','io','aborted','unsupported','closed']`）、`class IndexError extends Error { code, path, detail }`、`toIndexError(err, absPath)`、`FRESHNESS = ['fresh','stale','unknown']`

- [ ] **Step 1: 写失败测试**

```js
test('toIndexError 把系统错误映射成固定五类', () => {
  assert.equal(toIndexError(Object.assign(new Error('x'), { code: 'ENOENT' }), 'a').code, 'missing');
  assert.equal(toIndexError(Object.assign(new Error('x'), { code: 'EACCES' }), 'a').code, 'permission');
  assert.equal(toIndexError(Object.assign(new Error('x'), { code: 'EBUSY' }), 'a').code, 'io');
  assert.equal(toIndexError(Object.assign(new Error('x'), { name: 'AbortError' }), 'a').code, 'aborted');
  assert.equal(toIndexError(new IndexError('closed', 'a'), 'a').code, 'closed');
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test packages/dir-index/test/errors.test.mjs`
Expected: FAIL — 模块不存在

- [ ] **Step 3: 实现 `src/errors.js`**

`toIndexError` 用映射表：`ENOENT→missing`，`EACCES/EPERM/NotAllowedError→permission`，`EIO/EBUSY/ETIMEDOUT/ENOSPC→io`，`AbortError→aborted`，其余默认 `io`；已是 `IndexError` 原样返回。

- [ ] **Step 4: 验证通过** — Run 同上，Expected: PASS

- [ ] **Step 5: 提交** — `git commit -m "feat(dir-index): 统一错误类型与五类错误码"`

---

## Task 2: 新鲜度判定（纯函数）

**Files:**
- Create: `packages/dir-index/src/freshness.js`
- Test: `packages/dir-index/test/freshness.test.mjs`

**Interfaces:**
- Consumes: `FRESHNESS`
- Produces: `normalizeMtime(v) -> number|null`、`judgeFile(cached, now) -> 'fresh'|'stale'|'unknown'`、`judgeDirEntries(cached, now) -> 'fresh'|'stale'|'unknown'`

- [ ] **Step 1: 写失败测试**

```js
test('normalizeMtime 把 0、负数、NaN、Infinity 归为 null', () => {
  for (const v of [0, -1, NaN, Infinity, undefined, null, '12']) assert.equal(normalizeMtime(v), null);
  assert.equal(normalizeMtime(1700000000123), 1700000000123);
});
test('文件 size 或 mtime 不同即 stale；mtime 未知即 unknown', () => {
  const cached = { size: 10, mtimeMs: 1000 };
  assert.equal(judgeFile(cached, { size: 10, mtimeMs: 1000 }), 'fresh');
  assert.equal(judgeFile(cached, { size: 11, mtimeMs: 1000 }), 'stale');
  assert.equal(judgeFile(cached, { size: 10, mtimeMs: 999 }), 'stale');
  assert.equal(judgeFile(cached, { size: 10, mtimeMs: null }), 'unknown');
  assert.equal(judgeFile({ size: 10, mtimeMs: 0 }, { size: 10, mtimeMs: 1000 }), 'unknown');
  assert.equal(judgeFile(null, { size: 10, mtimeMs: 1000 }), 'stale');
});
test('目录只比 mtime，缺 mtime 即 unknown', () => {
  assert.equal(judgeDirEntries({ mtimeMs: 5 }, { mtimeMs: 5 }), 'fresh');
  assert.equal(judgeDirEntries({ mtimeMs: 5 }, { mtimeMs: 6 }), 'stale');
  assert.equal(judgeDirEntries({ mtimeMs: 5 }, { mtimeMs: null }), 'unknown');
});
```

- [ ] **Step 2: 运行确认失败** — Expected: FAIL

- [ ] **Step 3: 实现** — 按 Spec §9 的判定表，`judgeFile` 先比 `size`，再比 mtime，任一为 `null` 返回 `unknown`。

- [ ] **Step 4: 验证通过** — Expected: PASS

- [ ] **Step 5: 提交** — `git commit -m "feat(dir-index): 统一新鲜度判定，unknown 不得当作 fresh"`

---

## Task 3: Node Source、路径键与能力声明

**Files:**
- Create: `packages/dir-index/src/source-node.js`、`packages/dir-index/src/keys.js`
- Test: `packages/dir-index/test/source-node.test.mjs`、`packages/dir-index/test/keys.test.mjs`

**Interfaces:**
- Consumes: `toIndexError`、`normalizeMtime`
- Produces: `createNodeSource({ caseFold } = {}) -> { capabilities, stat, readdir, openStream, realpath }`；`cacheKey(volumeId, relPath, { caseFold }) -> string`；`relPathOf(absPath, volumeRoot, { caseFold }) -> string`；descriptor 形状 `{kind:'file',size,mtimeMs,ino}` / `{kind:'dir',mtimeMs,childCount}`

- [ ] **Step 1: 写失败测试**

```js
test('stat 返回完整 descriptor，目录带 childCount', async () => {
  const src = createNodeSource();
  const d = await src.stat(dir);
  assert.equal(d.kind, 'dir');
  assert.equal(typeof d.mtimeMs, 'number');
  const f = await src.stat(file);
  assert.deepEqual(Object.keys(f).sort(), ['ino', 'kind', 'mtimeMs', 'size']);
  assert.equal(typeof f.ino, 'string');
});
test('mtime 缺失或非法时返回 null，而不是 0', async () => {
  const fake = { ...createNodeSource(), stat: async () => ({ kind: 'file', size: 1, mtimeMs: null, ino: null }) };
  assert.equal((await fake.stat('x')).mtimeMs, null);
});
test('stat 失败抛 IndexError(missing/permission)', async () => {
  const src = createNodeSource();
  await assert.rejects(src.stat(path.join(dir, 'nope')), (e) => e.code === 'missing');
});
test('readdir 只返回 name 与 kind', async () => {
  const rows = await createNodeSource().readdir(dir);
  assert.deepEqual(rows.sort((a, b) => a.name.localeCompare(b.name)).map((r) => r.kind), ['dir', 'file']);
});
test('abort 时 openStream 抛 aborted', async () => {
  const ac = new AbortController(); ac.abort();
  await assert.rejects(collect(createNodeSource().openStream(file, { signal: ac.signal })), (e) => e.code === 'aborted');
});
test('cacheKey 在 caseFold 下把同一路径的不同大小写折叠成同一个键', () => {
  const a = cacheKey('c:', relPathOf('C:\\Data\\Report.TXT', 'C:\\', { caseFold: true }), { caseFold: true });
  const b = cacheKey('c:', relPathOf('c:\\data\\report.txt', 'C:\\', { caseFold: true }), { caseFold: true });
  assert.equal(a, b);
  assert.equal(relPathOf('C:\\Data\\Report.TXT', 'C:\\'), 'Data/Report.TXT');
});
test('realpath 归一掉 . 与 .. 后返回绝对路径', async () => {
  assert.equal(await createNodeSource().realpath(path.join(dir, 'a', '..', 'a')), path.join(dir, 'a'));
});
```

- [ ] **Step 2: 运行确认失败** — Expected: FAIL

- [ ] **Step 3: 实现** — `capabilities` 按平台实测填：Windows 本地 `{dirMtime:true,fileMtime:true,mtimePrecision:'ns',ino:true,caseFold:process.platform==='win32'}`；`stat` 用 `fs.stat`，`ino` 转字符串，`mtimeMs` 过 `normalizeMtime`；`openStream` 用 `fs.createReadStream` 并监听 `signal`（中止时 `destroy` 并抛 `aborted`）。

- [ ] **Step 4: 验证通过** — Expected: PASS

- [ ] **Step 5: 提交** — `git commit -m "feat(dir-index): Node Source 与能力声明"`

---

## Task 4: JSON Store

**Files:**
- Create: `packages/dir-index/src/store-json.js`
- Test: `packages/dir-index/test/store-json.test.mjs`

**Interfaces:**
- Consumes: `IndexError`
- Produces: `createJsonStore({ dir }) -> { get, put, putMany, byHash, evict, stats, close }`；`Record` 见 Spec §7；分片键 `sha1(volumeId + '/' + relPath).slice(0,2)`，文件名 `<shard>.jsonl`，每行一条，读取时同键取最后一条。

- [ ] **Step 1: 写失败测试**

```js
test('put 后 get 命中，同键后写覆盖', async () => {
  const store = await createJsonStore({ dir: tmp });
  await store.put({ key: k('C:', 'a/b.txt'), kind: 'file', size: 3, mtimeMs: 100, hash: H });
  await store.put({ key: k('C:', 'a/b.txt'), kind: 'file', size: 4, mtimeMs: 101, hash: H2 });
  assert.equal((await store.get(k('C:', 'a/b.txt'))).size, 4);
});
test('非法记录拒写并计数，不落 0 值', async () => {
  const store = await createJsonStore({ dir: tmp });
  await store.put({ key: k('C:', 'x'), kind: 'file', size: 1, mtimeMs: 0, hash: H });
  await store.put({ key: k('C:', 'y'), kind: 'file', size: 1, mtimeMs: 5, hash: 'md5:aa' });
  assert.equal(await store.get(k('C:', 'x')), null);
  assert.equal(store.stats().rejected, 2);
});
test('putMany 失败时全部不生效', async () => { /* 注入 rename 抛错 */ });
test('byHash 找回全部路径', async () => { /* 两条同 hash */ });
test('evict 按 computedAt 删过期', async () => { /* 两条，一旧一新 */ });
test('close 后调用抛 closed', async () => { /* ... */ });
```

- [ ] **Step 2: 运行确认失败** — Expected: FAIL

- [ ] **Step 3: 实现** — 读：`readdir` 分片目录，逐行解析，同键后者覆盖；写：按分片聚合，先写 `<shard>.jsonl.tmp`，再 `rename`；`putMany` 在内存里保留旧内容，任一 rename 失败则回滚已替换分片后抛错；`stats` 维护 `entries/hits/misses/rejected`。

- [ ] **Step 4: 验证通过** — Expected: PASS

- [ ] **Step 5: 提交** — `git commit -m "feat(dir-index): JSON Store（readdir 为准、putMany 原子、拒写非法记录）"`

---

## Task 5: SQLite Store

**Files:**
- Create: `packages/dir-index/src/store-sqlite.js`
- Modify: `packages/dir-index/package.json`（`exports` 增加 `"./sqlite"`）
- Test: `packages/dir-index/test/store-sqlite.test.mjs`

**Interfaces:**
- Produces: `createSqliteStore({ file }) -> Store`（与 Task 4 同形）；表结构按 Spec §7；`WAL`、`busy_timeout=3000`

- [ ] **Step 1: 写失败测试**

```js
test('sqlite store 满足与 json 相同的基本语义', async () => {
  const store = await createSqliteStore({ file: dbFile });
  assert.equal(await store.get(k('C:', 'a')), null);
  await store.put({ key: k('C:', 'a'), kind: 'file', size: 1, mtimeMs: 10, hash: H });
  assert.equal((await store.get(k('C:', 'a'))).hash, H);
});
test('putMany 单事务：中途抛错全部回滚', async () => {
  const store = await createSqliteStore({ file: dbFile });
  await assert.rejects(store.putMany([valid, { key: k('C:', 'bad'), kind: 'file', size: 1, mtimeMs: 0 }]));
  assert.equal(await store.get(k('C:', 'valid')), null);
});
```

- [ ] **Step 2: 运行确认失败** — Run: `node --disable-warning=ExperimentalWarning --test packages/dir-index/test/store-sqlite.test.mjs`；Expected: FAIL

- [ ] **Step 3: 实现** — `DatabaseSync` + `PRAGMA journal_mode=WAL`；`putMany` 用 `BEGIN IMMEDIATE`/`COMMIT`，校验失败的记录在写库前抛错触发 `ROLLBACK`。

- [ ] **Step 4: 验证通过** — 同上命令，Expected: PASS

- [ ] **Step 5: 提交** — `git commit -m "feat(dir-index): 可选 SQLite Store（单事务、WAL）"`

---

## Task 6: Service（single-flight / 优先级 / 取消）

**Files:**
- Create: `packages/dir-index/src/service.js`
- Test: `packages/dir-index/test/service.test.mjs`

**Interfaces:**
- Consumes: `judgeFile`、`Source`、`Store`
- Produces: `createIndexService({ source, store, concurrency = 4, now = Date.now }) -> { hash, scan, stats, close }`；`hash()` 返回 `{ hash, source: 'cache'|'computed'|'coalesced' }`；`scan()` 返回 `Summary`

- [ ] **Step 1: 写失败测试**

```js
test('同键并发只读一次盘，第二个标记 coalesced', async () => {
  let reads = 0;
  const source = countingSource({ onOpen: () => { reads += 1; } });
  const [a, b] = await Promise.all([svc.hash(file), svc.hash(file)]);
  assert.equal(reads, 1);
  assert.deepEqual([a.source, b.source].sort(), ['coalesced', 'computed']);
});
test('mtime 未知时重算，不返回旧 hash', async () => { /* store 里 mtime 正常，source 报 null → 返回新 hash + computed */ });
test('同一路径的不同大小写只占一条缓存', async () => {
  await svc.hash('C:\\\\Data\\\\A.TXT');
  const second = await svc.hash('c:\\\\data\\\\a.txt');
  assert.equal(second.source, 'cache');
});
test('同键两订阅者，一个 abort 另一个仍拿到结果', async () => { /* ... */ });
test('优先级：publish 先于 background 出队', async () => { /* 用阻塞 source + 记录顺序 */ });
test('store 打不开时退化为 computed，不抛错', async () => { /* store.get 抛错 → hash 成功 */ });
test('scan 的 done 一定是最后一条事件', async () => { /* ... */ });
```

- [ ] **Step 2: 运行确认失败** — Expected: FAIL

- [ ] **Step 3: 实现** — `inflight: Map<key, {promise, subscribers}>`；写队列按 `priority` 取，同类 FIFO；微批：满 256 条或 500ms 落库；`scan` 用 `judgeDirEntries` 决定是否 `readdir`，`exactSize` 时逐层 `stat`；`close` 清队列并置 `closed`。

- [ ] **Step 4: 验证通过** — Expected: PASS

- [ ] **Step 5: 提交** — `git commit -m "feat(dir-index): IndexService（去重、优先级、取消、统计）"`

---

## Task 7: 契约一致性与导出

**Files:**
- Create: `packages/dir-index/test/conformance.test.mjs`
- Modify: `packages/dir-index/index.js`、`packages/dir-index/package.json`（version 0.2.0）、`packages/dir-index/README.md`
- Test: 全量

**Interfaces:**
- Produces: 公开导出 `createNodeSource / createJsonStore / createIndexService / judgeFile / judgeDirEntries / IndexError / CODES`

- [ ] **Step 1: 写参数化 conformance 测试**

对 `[json, sqlite] × [full, no-dirMtime, no-ino]` 跑 Spec §13 的 14 条用例，每条一个 `test()` 名，断言与 Spec 一致（尤其第 3、11、13 条）。

- [ ] **Step 2: 运行确认失败** — Expected: FAIL（sqlite 尚未导出或能力包装未实现）

- [ ] **Step 3: 实现导出与能力包装** — `index.js` 只做 re-export；`createNodeSource({ capabilities })` 支持覆盖（测试用）；`package.json` `exports` 增加 `"./sqlite"`，`version` 改 `0.2.0`，`scripts.test` 增加 `--disable-warning=ExperimentalWarning`。

- [ ] **Step 4: 验证通过** — Run: `npm test --workspace` 或 `node --test packages/dir-index/test/*.test.mjs`；Expected: 全绿

- [ ] **Step 5: 提交** — `git commit -m "feat(dir-index): 0.2.0 契约导出与 conformance 套件"`

---

## Task 8: 服务端接入 Service

**Files:**
- Create: `server/index-service.js`
- Modify: `server/{manifest-scan,ufs-scan,tier-copy,ufs-publish}.js`、`server/dir-index-store.js`（删除 `openHashIndex`）
- Test: `tests/hash-index-shared.test.mjs`（改写为走 service）

**Interfaces:**
- Produces: `getIndexService()` → 单例（懒建、进程内唯一）；`service.hash(abs, { signal }) -> { hash, source }`

- [ ] **Step 1: 改写测试**：断言 manifest 扫描写下的 hash 被发布入口命中（`source: 'cache'`），且两个并发请求 `computed` 只出现一次。

- [ ] **Step 2: 运行确认失败** — Expected: FAIL

- [ ] **Step 3: 实现**：`server/index-service.js` 用 `createNodeSource()` + `createJsonStore({ dir: cacheRoot()/dir-index-v2 })`；四个入口把 `cachedFileHash/rememberFileHashes` 换成 `service.hash`；`hashLocalFile` 保留为薄封装以兼容 `/api/ufs/hash`。

- [ ] **Step 4: 验证通过** — Run: `node --test tests/*.test.mjs`；Expected: 全绿

- [ ] **Step 5: 提交** — `git commit -m "refactor(server): 哈希入口统一走 IndexService"`

---

## Task 9: UFS 采集默认不哈希

**Files:**
- Modify: `server/index.js:277`（`hash: body.hash === true`）、`web/app.js`（`addUfsFromElement` 传 `hash:false`，节点标 `hashPending`）、`web/ufs-store.js`（保存 `hashPending`）
- Test: `tests/ufs-scan.test.mjs`

**Interfaces:**
- Consumes: `streamUfsScan(req, res, root, { hash })`

- [ ] **Step 1: 写测试**：默认请求（不带 `hash`）产出的 NDJSON 文件行没有 `hash`，`summary.hashSkipped === files`；带 `hash:true` 时照旧有 hash。

- [ ] **Step 2: 运行确认失败** — Expected: FAIL

- [ ] **Step 3: 实现**：路由默认改 `false`；web 采集时不发 `hash`；节点写入 `hashPending: true`；分层页 hash 列显示"待补算"。

- [ ] **Step 4: 验证通过** — Expected: PASS

- [ ] **Step 5: 提交** — `git commit -m "feat(ufs): 采集默认跳过哈希，发布时补算"`

---

## Task 10: 扫描汇总的 asOf / exact

**Files:**
- Modify: `server/scan-jobs.js`、`server/index.js`（scan 路由透传 `exactSize` / `refresh`）、`web/scan.js` 或调用处
- Test: `tests/scan-jobs.test.mjs`

**Interfaces:**
- Produces: `Summary` 增加 `{ asOf, exact }`；`startScanJob(paths, { exactSize, refresh })`

- [ ] **Step 1: 写测试**：缓存命中时 `exact === false` 且 `asOf` 等于上次 `computedAt`；`exactSize:true` 时数值与全量重扫一致且 `exact === true`；`refresh:true` 时目录部分不再复用。

- [ ] **Step 2: 运行确认失败** — Expected: FAIL

- [ ] **Step 3: 实现**：目录记录区分 `entries`（dir mtime 判定）与 `summary`（带 `asOf/exact`）；只有 `exactSize` 或首次扫描才把 `summary.exact` 置真。

- [ ] **Step 4: 验证通过** — `node --test tests/scan-jobs.test.mjs`；Expected: PASS

- [ ] **Step 5: 提交** — `git commit -m "feat(scan): 目录汇总带 asOf，支持 exactSize 精算"`

---

## Task 11: 文档与收尾

**Files:**
- Modify: `docs/design.md`（§2.5 重写为三层契约）、`packages/dir-index/README.md`
- Verify: 全量

- [ ] **Step 1: 更新文档**：写清 Source / Store / Service 的职责、unknown 语义、asOf 语义、hash:false 的取舍。
- [ ] **Step 2: 全量测试** — Run: `npm test`；Expected: 全绿
- [ ] **Step 3: 删除 deprecated**：确认 `src/indexer.js` 无引用后删除，同步清理 `openScanIndex`。
- [ ] **Step 4: 提交** — `git commit -m "docs(dir-index): 契约落地后的说明与清理"`
# 分片存储 实施计划（阶段 4）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让同一个分片目录在一次会话里只被真的读一遍——列表不重复列、片内容不重复读、多个目录并发列——把「打开分层存储等十几分钟」压到可接受范围。

**Architecture:** 新增 `web/sharded-store.js`：一个挂在 `connected` 上的读封装（`fp.readdir` / `fp.readFile` / 新建写），内含两级缓存（目录清单 TTL、片内容永久）与并发限流。`tags-sharded.js` 与 `copy-store.js` 内部改走它，对外签名与返回结构一个字节都不改；调用点零改动。

**Tech Stack:** 原生 ESM、`node --test`、零新增依赖、不碰 `dir-index`。

**Spec:** `docs/superpowers/specs/2026-12-15-concept-ontology-and-module-design.md` §9 阶段 4

## 为什么先做这一段

阶段 1/2（概念库 + 文件键）已合入 `main`。阶段 3（读双兼容 + `v: 2`）改的是**盘上数据格式**，阶段 4 改的是**读的方式**，两者互不依赖。先做 4 的原因是可测量：现在每次开页面都要把 `/copies` 的 2239 片、15.7 MiB 重读一遍（实测单连接约 18 KB/s，读一遍约 15 分钟；光列 27 个目录就 66.7 秒）。这一段做完，这些数字能当场降下来；阶段 3 做完不会让页面变快，只会让新旧记录并存。

## Global Constraints

- 只出 ESM、相对路径 import、`web/` 无构建步骤。
- 测试文件名 `tests/*.test.mjs`，命令前缀 `node --disable-warning=ExperimentalWarning --import ./tests/setup-scan-cache.mjs`。
- 不新增运行时依赖；不引入 `dir-index` 到浏览器侧。
- **不动盘上任何数据的格式与取值**：只读路径改写，写入仍走原有 `appendShard`（新建片，绝不覆盖已有片）。
- **对外签名不变**：`listShards(connected, baseDir)`、`appendShard(connected, baseDir, prefix, doc, options)`、`readAllCopyRecords(connected, ...)` 等所有既有导出保持入参、返回结构、异常行为不变。
- 缓存正确性只依赖一条事实：**片名唯一且内容不可变**（`appendShard` 用时间戳+随机后缀命名，`sealPeriod` 也是新建 `merged-*` 片，实测确认不覆盖）。
- 每个任务结束 `npm test` 全绿（当前基线：1081 项，1080 pass / 1 skip / 0 fail）。

## 我拍板的三个默认值（不同意就改，改起来都只有一行）

| 决定 | 取值 | 理由 |
|---|---|---|
| 目录清单缓存有效期 | **5 分钟**（初稿写 60 秒，实测后改），写后立即失效 | 实测列一个目录约 2 秒，8 个目标 × 2 层 = 16 次 = 33 秒；有效期直接决定「再次打开页面等多久」 |
| 片内容缓存 | **永久有效**（按路径），不设上限、不淘汰 | 片只增不改，名字即内容指纹；设计 §9 已定「不设上限」 |
| 并发上限 | **6** | 实测 4/8/12 并发耗时相近（1.8–2.2 秒）、全部 206 成功、无 429；6 是保守取值 |

## Review Focus

这四类最可能咬人，每类在拥有它的任务里配一条断言：

1. **写完立刻读**——`appendShard` 之后同一目录的 `listShards` 必须看见新片。写后不失效缓存 = 刚打的标签看不见。
2. **测试里的假 fs 直接改写文件**——绕过 store 的写入不会被感知。所以默认 TTL 必须能在测试里关掉（`tests/setup-scan-cache.mjs` 置 0），否则一堆既有测试会变成看旧数据。
3. **并发上限**——限流写成 `Promise.all` 就退化成无上限，远端会抖。要断言「同时在飞的请求数 ≤ limit」。
4. **同一个 `connected` 被多处持有**——`app.js` 里 `connected` 是单例，但测试里每个用例新建一个。缓存必须按 `connected` 实例隔离（`WeakMap`），不能是模块级单例。

---

### Task 1: 缓存 + 失效的地基

**Files:**
- Create: `web/sharded-store.js`
- Test: `tests/sharded-store.test.mjs`

**Interfaces:**
- Produces: `createShardStore({ connected, listTtlMs = 60000, limit = 6, now = Date.now }) -> store`
  - `store.readdir(dir) -> Promise<string[]>` 目录清单（带缓存）
  - `store.readFile(path, enc) -> Promise<string>` 片内容（带缓存，按路径永久）
  - `store.writeNew(dir, path, text) -> Promise<void>` 新建文件并把该目录缓存作废
  - `store.invalidate(dir)` 手动作废
  - `store.stats` → `{ readdir, readFile, write, listHits, fileHits }` 计数，供测试与验收脚本读

- [ ] **Step 1: 写测试**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { createShardStore } from '../web/sharded-store.js';

function fakeConnected() {
  const files = new Map();
  const calls = { readdir: 0, readFile: 0, write: 0 };
  return {
    files, calls,
    connected: {
      fp: {
        async readdir(dir) {
          calls.readdir++;
          const prefix = `${dir}/`;
          return [...files.keys()].filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
            .map((p) => p.slice(prefix.length));
        },
        async readFile(path) { calls.readFile++; return files.get(path); },
        async writeFile(path, text) { calls.write++; files.set(path, text); },
        async mkdir() {},
      },
      pathFor: (p) => p,
    },
  };
}

test('同一目录 60 秒内只列一次', async () => {
  const { connected, calls } = fakeConnected();
  const store = createShardStore({ connected, now: () => 1000 });
  await store.readdir('copies/a');
  await store.readdir('copies/a');
  assert.equal(calls.readdir, 1);
  assert.equal(store.stats.listHits, 1);
});

test('过了有效期要重列，旧片内容仍然命中缓存', async () => {
  const { connected, files, calls } = fakeConnected();
  let clock = 1000;
  files.set('copies/a/2026/x.json', '{"a":1}');
  const store = createShardStore({ connected, now: () => clock });
  await store.readdir('copies/a');
  await store.readFile('copies/a/2026/x.json', 'utf8');
  clock += 61000;
  await store.readdir('copies/a');
  await store.readFile('copies/a/2026/x.json', 'utf8');
  assert.equal(calls.readdir, 2);
  assert.equal(calls.readFile, 1, '片名唯一即内容不变，不该重读');
});

test('写新片后同目录立刻能看见，不用等 TTL', async () => {
  const { connected, calls } = fakeConnected();
  const store = createShardStore({ connected, now: () => 1000 });
  await store.readdir('copies/a');
  await store.writeNew('copies/a', 'copies/a/2026/new.json', '{}');
  const names = await store.readdir('copies/a');
  assert.deepEqual(names, ['new.json']);
  assert.equal(calls.readdir, 2);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --disable-warning=ExperimentalWarning --test tests/sharded-store.test.mjs`
Expected: FAIL，`Cannot find module '../web/sharded-store.js'`

- [ ] **Step 3: 实现**

模块级 `const cacheByConnected = new WeakMap()` 不要有；`createShardStore` 每次返回独立实例，缓存放在闭包里。清单缓存记 `{names, at}`，命中条件 `now() - at < listTtlMs`；片内容缓存 `Map<path, string>` 永久；`writeNew` 用 `connected.fp.mkdir` + `connected.fp.writeFile`，随后 `invalidate(所在目录)`。

- [ ] **Step 4: 跑测试与全量**

Run: `node --disable-warning=ExperimentalWarning --test tests/sharded-store.test.mjs` → 3/3 PASS
Run: `npm test` → 基线不变

- [ ] **Step 5: 提交**

```
git add web/sharded-store.js tests/sharded-store.test.mjs
git commit -m "feat(sharded-store): 目录清单与片内容的两级缓存"
```

---

### Task 2: 并发枚举与片读取

**Files:**
- Modify: `web/sharded-store.js`
- Test: `tests/sharded-store.test.mjs`

**Interfaces:**
- Produces: `store.listShards(baseDir) -> Promise<{name, path, doc}[]>`（跨年、含月目录，按片名升序，行为与 `tags-sharded.listShards` 逐字段一致）
- Produces: `store.mapLimit(items, fn) -> Promise<any[]>`（同时在飞 ≤ `limit`）

- [ ] **Step 1: 写测试**

```js
test('两次枚举同一目录，第二次的 readFile 为 0', async () => {
  const { connected, files, calls } = fakeConnected();
  files.set('copies/a/2026/copies-1.json', '{"records":[{"id":"1"}]}');
  files.set('copies/a/2026/12/copies-2.json', '{"records":[{"id":"2"}]}');
  const store = createShardStore({ connected, now: () => 1000 });
  const first = await store.listShards('copies/a');
  const afterFirst = calls.readFile;
  const second = await store.listShards('copies/a');
  assert.deepEqual(second.map((s) => s.path), first.map((s) => s.path));
  assert.equal(calls.readFile, afterFirst, '第二次不该再读片');
  assert.deepEqual(first.map((s) => s.name), ['copies-1.json', 'copies-2.json']);
});

test('同时在飞的请求数不超过上限', async () => {
  const { connected } = fakeConnected();
  let inFlight = 0, peak = 0;
  const slow = { ...connected, fp: { ...connected.fp, async readFile(p) { inFlight++; peak = Math.max(peak, inFlight); await new Promise((r) => setTimeout(r, 5)); inFlight--; return '{}'; } } };
  const store = createShardStore({ connected: slow, limit: 3 });
  await store.mapLimit([1, 2, 3, 4, 5, 6, 7, 8, 9], (n) => store.mapLimit([n], async () => n));
  assert.ok(peak <= 3, `峰值 ${peak} 超过上限`);
});
```

- [ ] **Step 2: 跑测试确认失败**

Expected: FAIL，`store.listShards is not a function`

- [ ] **Step 3: 实现**

年目录并发列 → 每个年目录里的条目串行判断（月目录再多一层），片的 `readFile` 走 `mapLimit`；排序规则照抄 `tags-sharded.js:133` 的 `byShardName`（先片名后路径），不要改成年月序。

- [ ] **Step 4: 跑测试**

Run: `node --disable-warning=ExperimentalWarning --test tests/sharded-store.test.mjs` → 5/5 PASS

- [ ] **Step 5: 提交**

```
git add web/sharded-store.js tests/sharded-store.test.mjs
git commit -m "feat(sharded-store): 并发枚举与分片计划"
```

---

### Task 3: 接到既有读取路径上（调用点零改动）

**Files:**
- Modify: `web/sharded-store.js`（加 `shardStoreFor(connected)`，`WeakMap` 共享实例）
- Modify: `web/tags-sharded.js`（`entries` / `readShard` / `appendShard` 内部改走 `shardStoreFor`）
- Modify: `web/copy-store.js`（`readCopyRecords` / `readAllCopyRecords` 内部改走 `shardStoreFor`）
- Modify: `tests/setup-scan-cache.mjs`（测试环境把清单 TTL 置 0：`globalThis.__ZB_SHARD_LIST_TTL_MS = 0`）
- Test: `tests/sharded-store.test.mjs`

**Interfaces:**
- Produces: `shardStoreFor(connected) -> store`（同一 `connected` 实例返回同一 store）
- Consumes: Task 1 的 `createShardStore`

- [ ] **Step 1: 写测试**

```js
test('同一个 connected 拿到同一个 store，不同 connected 互相隔离', () => {
  const a = fakeConnected().connected;
  const b = fakeConnected().connected;
  assert.equal(shardStoreFor(a), shardStoreFor(a));
  assert.notEqual(shardStoreFor(a), shardStoreFor(b));
});

test('readAllCopyRecords 连读两次，第二次不读片', async () => {
  // 用既有的假 connected + 一片真实记录，第二次断言 files 读取次数不增长
});
```

第二条按仓库里既有 `tests/copy-store.test.mjs` 的假 fs 写法来搭，不要另造一套。

- [ ] **Step 2: 跑测试确认失败**

Expected: FAIL，`shardStoreFor is not a function`

- [ ] **Step 3: 实现并接线**

`tags-sharded.js` 里 `entries`/`readShard`/`appendShard` 三个函数体改成 `const store = shardStoreFor(connected)` 后调用 `store.readdir` / `store.readFile` / `store.writeNew`；导出与签名不动。`copy-store.js` 同样只换内部实现。

- [ ] **Step 4: 跑全量**

Run: `npm test`
Expected: 全绿。任何既有用例失败，先判断是不是「假 fs 绕过 store 直接改文件」导致读到旧数据——是则在该用例里调 `shardStoreFor(connected).invalidate(dir)`，不要改实现去猜。

- [ ] **Step 5: 提交**

```
git add web/sharded-store.js web/tags-sharded.js web/copy-store.js tests/setup-scan-cache.mjs tests/sharded-store.test.mjs
git commit -m "refactor(sharded-store): 既有分片读写改走共享 store"
```

---

### Task 4: 拿真实数据组量一次

**Files:**
- Create: `scripts/measure-shard-reads.mjs`

- [ ] **Step 1: 写脚本**

对着真实数据组跑：先 `createShardStore` 读一遍 `/copies` 全部目标（记 readdir / readFile 次数与耗时），再读第二遍（期望 readFile 增量为 0）。脚本自带 Bearer 与 `https://storage.5apps.com/weijia/app_data/folders` 前缀，列目录 URL 必须带尾斜杠。

- [ ] **Step 2: 跑一次并记数字**

Run: `node scripts/measure-shard-reads.mjs`
Expected: 第二遍 readFile 增量 0；第一遍耗时接近此前实测的 6 并发下限（约 2 分钟），第二遍应降到秒级

- [ ] **Step 3: 把数字写回文档**

`docs/data-access-layer.md` §1 的耗时表补一行「接入 sharded-store 后」。

- [ ] **Step 4: 提交**

```
git add scripts/measure-shard-reads.mjs docs/data-access-layer.md
git commit -m "chore: 分片读取次数与耗时实测脚本"
```

---

## 自检记录

- **规格覆盖**：设计 §9 阶段 4「`sharded-store`，接入并发读与缓存」→ Task 1–3；完成判据「二次读同一切片的 `readFile` 调用数为 0」→ Task 2 Step 1 与 Task 4 Step 2 各验一次。未覆盖：发包成 `@zip-browser/sharded-store`（属阶段 2 剩余的 importmap 工作，单独计划）、`data-access` 门面（阶段 5）。
- **步骤扫描**：每个实现步给的是签名、缓存键与失效时机；没有「处理边界情况」这类空指令。
- **类型一致**：`createShardStore` 在 Task 1 定义，Task 2/3 用同一签名扩展；`shardStoreFor` 在 Task 3 定义并被 `tags-sharded` / `copy-store` 消费。
- **Review Focus**：四类输入分别落在 Task 1（写后失效、假 fs 绕过）、Task 2（并发上限）、Task 3（实例隔离）。
- **篇幅**：约 130 行，短于规格。

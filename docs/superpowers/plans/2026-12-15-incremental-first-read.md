# 增量首读 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 页面重载后不再把 2239 片全部重读一遍——只列目录、只读上次之后新出现的片；实测目标从 243 秒降到 40 秒以内。

**Architecture:** 本机落一份「片名清单 + 重放结果」快照（`<cacheRoot>/shard-snapshots/<key>.json`，服务端提供 `/api/shard-cache`）；`readCopyRecords` 在有快照适配器时走增量路径：列目录 → 差出新增片 → 只读新增片 → 按记录 id 合并（后写的覆盖先写的）→ 回写快照。快照只是加速手段：任何一步失败都退回原来的全量读，不影响正确性。

**Tech Stack:** 原生 ESM、`node --test`、零新增依赖。

**Spec:** `docs/superpowers/specs/2026-12-15-concept-ontology-and-module-design.md` §9 阶段 4 的余量（首读成本）

## 已实测的前提

- 片名唯一、只追加不改写（`appendShard` 时间戳+随机后缀；`sealPeriod` 也是新建 `merged-*` 片）→ 已读过的片内容永不变化，可以不重读。
- 冷读 243.4 秒 / 2239 片 / 15.75 MiB；其中列目录 16 次 33 秒。
- 所以增量路径的固定成本 ≈ 33 秒（列目录），剩下只与「新增片数」有关。

## Global Constraints

- 不改盘上数据格式；快照只落在**本机缓存目录**（与 `scan-cache` 同级），不进数据同步组。
- `readCopyRecords(connected, targetId)` 的入参、返回结构、异常行为不变；没装快照适配器时**逐字节等于旧路径**。
- 快照读/写失败、版本不符、JSON 坏掉 → 一律当作「没有快照」，退回全量读，不抛错给调用方。
- 每个任务 `npm test` 全绿（基线 1089 项，1088 pass / 1 skip / 0 fail）。

## Review Focus

1. **封口片与普通片重复**：某月封口后，`merged-*` 片包含同月普通片的记录。按 id 合并必须让「后出现的覆盖先出现的」，且不产生重复条目。
2. **记录 id 相同但状态变了**：`copyIdFor(fileKey, hash, targetId)` 只由内容与目标决定，状态变化是同 id 的新记录。合并必须 last-wins，不能 first-wins。
3. **快照比远端旧**：删除/回收掉的片不会出现在新清单里，快照里的记录会残留。这是可接受的（记录描述的是「曾经写过」这一事实），但**不能**因此让页面报错。
4. **并发与半写**：快照文件必须原子写（tmp + rename），否则中断留下半个 JSON。

---

### Task 1: 本机快照文件读写

**Files:**
- Create: `server/shard-snapshot-store.js`
- Test: `tests/shard-snapshot-store.test.mjs`

**Interfaces:**
- Produces: `safeSnapshotKey(key) -> string`、`snapshotPath(root, key) -> string`、`readSnapshot(root, key) -> object|null`、`writeSnapshot(root, key, value) -> {path}`
- 版本不匹配（`value.v !== 1`）返回 `null`；坏 JSON 返回 `null`

- [ ] **Step 1: 写测试**（写后读回、坏文件返回 null、路径穿越 `../x` 被规整、原子写不留 tmp）
- [ ] **Step 2: 跑测试确认失败**（模块不存在）
- [ ] **Step 3: 实现**：`fs.promises` 读；写用 `<path>.tmp-<pid>` + rename；`safeSnapshotKey` 把非 `[A-Za-z0-9._-]` 换成 `_`，长度截断 120。
- [ ] **Step 4: 跑测试 → 全量 → 提交**

---

### Task 2: `/api/shard-cache` 两个路由

**Files:**
- Modify: `server/index.js`（`GET /api/shard-cache?key=`、`POST /api/shard-cache`）
- Test: 不新增（路由是薄封装，逻辑在 Task 1 已测；用 `node -e` 手工验一次）

- [ ] **Step 1: 实现**：GET 返回 `{ value }`（无快照返回 `{ value: null }`）；POST 收 `{ key, value }`，写进 `cacheRoot()/shard-snapshots`。
- [ ] **Step 2: 手工验证**：起服务后 `Invoke-RestMethod` POST 再 GET 同一个 key。
- [ ] **Step 3: 提交**

---

### Task 3: 合并规则与增量对账

**Files:**
- Create: `web/shard-snapshot.js`
- Test: `tests/shard-snapshot.test.mjs`

**Interfaces:**
- Produces: `mergeRecords(prev, shardDocs) -> records[]`（按 id 去重、后出现覆盖先出现、保持首次出现顺序）
- Produces: `reconcileShardDir({ store, baseDir, key, adapter, readRecords }) -> { records, readShards, reusedShards, snapshot }`
  - `adapter.load(key) / adapter.save(key, value)`
  - `readRecords(doc)` 从片文档里取记录数组（副本片取 `doc.records`）

- [ ] **Step 1: 写测试**：无快照 → 全读并落快照；有快照 → 只读新增片（断言 `readFile` 增量 = 新增片数）；同 id 新状态覆盖旧状态且总数不变；坏快照 → 全读
- [ ] **Step 2: 跑测试确认失败**
- [ ] **Step 3: 实现**：`store.listShardIndex(baseDir)`（只列不读，Task 4 里补）与 `readRecords` 注入
- [ ] **Step 4: 跑测试 → 提交**

---

### Task 4: 接到 `readCopyRecords`（失败即退回全量）

**Files:**
- Modify: `web/sharded-store.js`（新增 `listShardIndex`，只列不读）
- Modify: `web/copy-store.js`（`setCopiesSnapshotAdapter(adapter)`；`readCopyRecords` 有适配器时走 `reconcileShardDir`，抛错则退回旧实现）
- Modify: `web/app.js`（启动时装上基于 `fetch('/api/shard-cache')` 的适配器）
- Test: `tests/shard-snapshot.test.mjs`、`tests/copy-store.test.mjs`

- [ ] **Step 1: 写测试**：不装适配器时 `readCopyRecords` 与旧行为一致（现有用例即证）；装上假适配器后第二次调用 `readFile` 增量为 0；适配器 `load` 抛错时仍返回全部记录
- [ ] **Step 2: 跑测试确认失败**
- [ ] **Step 3: 实现并接线**
- [ ] **Step 4: 全量 → 提交**

---

### Task 5: 量一次

**Files:**
- Modify: `scripts/measure-shard-reads.mjs`（加 `--snapshot <dir>`：用 Task 1 的 fs 实现做适配器，落临时目录）

- [ ] **Step 1: 跑两遍**（第二遍模拟页面重载：新建 store 与适配器，只保留快照文件）
- [ ] **Step 2: 把数字写回 `docs/data-access-layer.md`**
- [ ] **Step 3: 提交**

---

## 自检记录

- **规格覆盖**：本条对应 §9 阶段 4 完成判据之外的成本项（冷读 243 秒）；判据「二次读 readFile 为 0」在 Task 3/4 里各有断言。未覆盖：目录清单跨会话持久化（再压 33 秒）、缓存跨设备共享——都不在本次范围。
- **步骤扫描**：每步给签名与取值规则，无空指令。
- **退化路径**：任何适配器异常都退回全量读，Task 4 Step 1 有专门断言。

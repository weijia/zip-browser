# SDD ledger — plan: docs/superpowers/plans/2026-12-15-incremental-first-read.md

- BASE: bb4461e（分支 feat/incremental-first-read 起点，已含阶段 4）
- Spec: docs/superpowers/specs/2026-12-15-concept-ontology-and-module-design.md §9 阶段 4 之后的「跨会话缓存」

## Setup

- Ruling: 同前两轮，用本仓库的 feature 分支（4174 页面服务就跑在这个目录），不用 worktree。
- Ruling: 不调 skill 的 sdd 脚本（bash 本机禁用），手写本 ledger。

## Pre-flight

- T1 快照文件读写 → T3 对账要用 `readSnapshot`/`writeSnapshot` 的「坏了就当没有」语义；签名必须 `(root, key)` 与 `(root, key, value)`，否则适配器还得自己兜错。
- T2 服务端路由要落在 `ensureCacheRoot()` 之下（和 dir-index 缓存同一个根），否则换机器/换 `ZIPB_SCAN_CACHE` 就分叉。
- T3 `reconcileShardDir` 依赖 T1 的 `snapshot.names` 与 `records` 两个字段名；`store.listShardIndex`（只列不读）是本轮为它新拆出来的。
- T4 只改 `readCopyRecords` 的入口，不动 `planShards` 那条路径（要留作兜底）。
- 结论：无冲突。

## Progress

- T1 `server/shard-snapshot-store.js` + 5 条测试 — RED（模块不存在）→ 绿。
- T2 `GET/POST /api/shard-cache` 落 `<cacheRoot>/shard-snapshots/` — 临时实例（`PORT=4199` + 单独 `ZIPB_SCAN_CACHE`）验证：空读 → `value` 为 null、写 → `ok:true`、再读 → 命中原值；验完删掉探测快照。
- T3 `web/shard-snapshot.js`：`mergeRecords`（按 id、后覆盖前、顺序按首现）+ `reconcileShardDir` → `{records, readShards, reusedShards, snapshot}`，未变不重写 — RED → 绿；`sharded-store` 拆出 `listShardIndex`。
- T4 `readCopyRecords` 接适配器，`catch` 落回 `planShards` 全量路径 — RED → 绿。踩坑：一次误编辑删掉 `app.js` 的 `async function apiNdjson(...)` 签名行，`node --check` 抓到并修好。
- T5 实测（`scripts/measure-shard-reads.mjs --snapshot <tmp>`，每遍新建 store 模拟页面重载）：第1遍 199.7 秒 / 2239 片 / 17226 条 / 2239 次读片 / 15.75 MiB；第2遍 **35.1 秒、0 次读片、0 字节**。剩余 35 秒全是 16 次列目录。

## 浏览器实看与两个新事实

- 旧的服务进程（PID 16640，`cmd /k node server\index.js`，监听 4174）不含新路由 → 页面调它只会 404 并静默降级。为验证在 4174 上重启了应用服务（新代码），页面重载后 `C:\codes\cached\shard-snapshots\` 开始出现 `copies-*.json`，说明页面确实打到了新路由。
- **发现 1（真 bug，已修）**：服务端 `readJson` 默认只收 **64 KiB**，而快照落盘一份就能到 6.8 MiB。首轮实测里只有 4 个目标写出快照，最大的两个目标 `vol:A47A-8033`（8301 条）、`vol:78DD-162C`（8246 条）每次都 413 → reconcile 抛错 → 静默退回全量读。这也解释了「小目标秒开、大目标照旧慢」。修法：`SNAPSHOT_MAX_BYTES = 32 MiB`（放在 `shard-snapshot-store.js`，路由直接引用），并补 2 条测试（真实 8301 条的写入读出 + `readJson` 默认 413、抬限后收）。全量 **1101 项 / 1100 pass / 1 skip / 0 fail**。
- **发现 2（口径，未改）**：`/copies` 同一条账本会被读成两个键——物理目录名 `Lanzou-1`/`WebDav-2`（有数据）和配置里的 `net:Lanzou-1`/`net:WebDav-2`（空），另外 `_note` 也被当成目标建了空快照。两键不撞车、不影响正确性，属既有归一化问题，记在这里不动。
- 修完后重载：17 个快照键、共 13.38 MiB、记录合计 **17226 条**（与脚本口径逐字一致）；再重载一次，快照 mtime 全部未变（0 片重读、0 片重写），页面 `评估于 15:17:44`，数字与上一遍相同：**9664 个文件 · 122 条待写 · 2 台主机 / 5 盘 / 15 卷 · 剩 45.33 GiB**，控制台无 error。
- 备注：这一页的主线程太重（DOM 上万个节点），重载后 5 秒内 `evaluate`/`getPageText` 会 `DEADLINE_EXCEEDED`，秒级计时只能靠「服务端落盘时间 + 页面自报 `评估于` 时间戳」侧写，不能直接读 `performance.now()`。

## 已知语义差异（接受，未改）

增量路径不跑 `planShards`，返回的是所有片的记录并集（按 id 去重）。正常数据与旧路径等价；差异只在「封口月里封口后又补写的普通片」——旧路径丢弃、新路径显示且 last-wins，属更正确的结果。

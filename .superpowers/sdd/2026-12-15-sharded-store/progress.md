# SDD ledger — plan: docs/superpowers/plans/2026-12-15-sharded-store.md

- BASE: 709a9cb（分支 feat/sharded-store 起点，已含阶段 1/2）
- Spec: docs/superpowers/specs/2026-12-15-concept-ontology-and-module-design.md §9 阶段 4

## Setup

- Ruling: 同上一轮，用当前仓库的 feature 分支而不是 worktree（4174 页面服务跑在这个目录）。
- Ruling: 不调 skill 的 sdd 脚本（bash，本机禁用），手写本 ledger。

## Pre-flight

- T1 产出 `createShardStore` → T2 在同一实例上加 `listShards`/`mapLimit` → T3 用 `shardStoreFor` 共享给 `tags-sharded`/`copy-store`：签名一致。
- T3 依赖既有 `tags-sharded.listShards` 的排序口径（`byShardName`：先片名后路径）与「月目录 + 平铺片混排」行为 —— 这两条必须在 T2 里逐字保留，否则 `readFileTags`/`readCopyRecords` 的重放顺序会变。
- T4 只读真实数据组，不改代码路径。
- 结论：无冲突。

## Progress

- T1 `web/sharded-store.js`：两级缓存 + `writeNew` 写后失效 — RED（模块不存在）→ 3/3 绿。中途一条用例自己写错了层级（把片写进子目录还断言父目录列得到），改测试不改实现。
- T2 `mapLimit` + `listShards`（排序口径与 `tags-sharded` 逐字一致）— RED → 6/6 绿。**假 fs 的坑**：原 fake 只从「已知文件」推子项，不合成目录，`listShards` 因此永远列到空；改成按首段聚合才算真测。全量 1087 项 0 fail。
- T3 `shardStoreFor(connected)`（WeakMap）+ `tags-sharded` 的 `entries`/`readShard`/`listShards`/`appendShard` 全部改走 store；`tests/setup-scan-cache.mjs` 把清单 TTL 置 0 — RED（`shardStoreFor is not a function`）→ 8/8 绿；全量 1089 项 0 fail。**删代码反被抓**：我把 `byShardName` 从 `tags-sharded.js` 删掉，`planShards` 还在用它，`readCopyRecords` 当场报 `ReferenceError` —— 说明「接 store 后旧代码真跑过一遍」是必须的。
- T4 `scripts/measure-shard-reads.mjs` 对真实数据组实测：第一遍 243.4 秒 / 2239 片 / 15.75 MiB / 2239 次读片 / 16 次列目录；第二遍 **0.1 秒、0 次请求**。
- Ruling：清单 TTL 从初稿 60 秒改为 **5 分钟**。理由：实测列一个目录约 2 秒，8 目标 × 2 层 = 16 次 = 33 秒，60 秒 TTL 在「读一遍要 243 秒」的规模下等于每次都重列；改后第二遍 0.1 秒。
- 浏览器实看：`127.0.0.1:4174` 重载（v0.1.935）冷启动约 5 分钟，之后正常渲染「9664 个文件 · 122 条待写 · 2 台主机/5 盘/15 卷 · 剩 45.74 GiB」，控制台无错误。「重新评估」按钮点击被自动化挡下（`viewport=0x0`、元素 not-visible），未取到热缓存交互耗时，留待手工点一次。

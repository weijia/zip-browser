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

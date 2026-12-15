# SDD ledger — plan: docs/superpowers/plans/2026-12-15-file-key-and-concepts.md

- BASE: 14ceb95（分支 feat/file-key-and-concepts 起点）
- Spec: docs/superpowers/specs/2026-12-15-concept-ontology-and-module-design.md

## Setup

- Ruling: 在当前仓库建 feature 分支而不是 git worktree — 4174 端口的页面服务跑在这个目录，worktree 会让页面指向旧代码；分支可随时丢弃，代价更低。若放弃，`git checkout main` 即回到原状。
- Ruling: 不调用 skill 的 sdd 脚本（`sdd-workspace`/`task-brief` 是 bash，本机 Bash 工具禁用）— 手写同一目录 `.superpowers/sdd/<plan-basename>/progress.md`，格式与脚本一致。若脚本与手写格式将来不一致，需要人工对齐一次。

## Pre-flight

- T2 产出 `normalizeRel` → T3 消费：一致（T3 只在 `fileKeyFromSource` 内部调它）。
- T3 产出 `fileKeyFromSource` → T6 消费：签名 `(source, nodeRel, hostId)` 一致。
- T4 消费既有 `entryId(source, name)`（`web/ufs-store.js:35`）：测试里直接 import，不改其输出。
- T5 `samePath`、T7 巡检脚本与其它任务无共享接口。
- 结论：无冲突。

## Progress

- T1 `web/concepts/location.js` — RED（模块不存在）→ 实现 → 5/5 绿。提交 `feat(concepts): 位置与文件键的形状判断`。
- T2 `web/file-key.js` 承接 `normalizeRel`，`copy-store.js` 改为 `import` + `export {}` 转发 — RED（模块不存在）→ 绿（file-key + copy-store 23/23）；全量 `npm test` 1065 项 / 1064 pass / 1 skip / 0 fail。提交 `refactor(file-key): 规范化规则收到 file-key.js`。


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
- T3 `fileKeyFromSource` + `copy-store.volumeFileKey`、`tier-model.fileKeyForNode` 双委托 — 11/11 绿。**过程记录**：第一条「委托后与构造器一致」用例用 `rel: 'Photos/'` 写，旧实现也会裁尾斜杠，测试一开始就绿（等于没测），改用 `'a\b.jpg'` 才真正压住差异。全量 1072 项 0 fail。提交 `refactor(file-key): fileKeyFromSource 统一 volumeFileKey 与 fileKeyForNode`。
- T4 `fileKeyFromBundleId` + `copies-backfill.fileKeyFromBundle` 委托 — 14/14 绿；含「卷源两条构造路径逐字节一致」守卫（红=真 bug，不许改断言）与「本机源不可互推」记录。全量 1075 项 0 fail。提交 `refactor(file-key): fileKeyFromBundleId 统一包侧反推`。
- T5 `samePath` 严格相等 — 16/16 绿（`''`/`null` 不算同一条；不折叠 `./`、`//`、大小写、尾斜杠）。提交 `feat(file-key): samePath 严格相等，不做路径折叠`。
- T6 `app.js` 的 `fileKeyForLocalPath` 改走构造器（`rel` 传空串，`fileKeyFromSource` 自动裁尾斜杠）；加一条锁形状的测试。全量 1078 项 0 fail。提交 `refactor(app): 本机文件键改走 fileKeyFromSource`。
- T7 `scripts/check-legacy-names.mjs` + `tests/legacy-names.test.mjs` — 3/3 绿，CLI 可跑（退出码恒 0）。提交 `chore: 旧名使用点巡检脚本`。
- 加做（计划外，记一笔）：把剩下 4 处**调用点**（`ufs-public-publisher.js`、`file-copy-ui.js`、`tier-dashboard.js`、`scripts/tier-plan.mjs`）也切到 `fileKeyFromSource`，让旧名只剩委托定义与测试引用，符合设计 §7「收敛不是删除」。纯改名 + 改 import 路径，全量 1081 项 0 fail。提交 `refactor: 四处旧名调用点改走 fileKeyFromSource`。
- 浏览器实看：`127.0.0.1:4174` 重载后页面正常推进（「已合并 303 条旧网络副本…」），无模块加载错误；控制台只有 1 条 404（favicon 级资源，非 JS）。
- 遗留（本轮不做，属后续计划）：`web/app.js` 私有函数名 `fileKeyForLocalPath` 保留原名（它是本机定位入口，不是共享生成器，巡检会列出来属预期噪音）；`sharded-store` / `data-access` 各有独立计划。


# 数据访问层（DAL）设计

状态：草案，2026-12-15，待评审
范围：`web/` 下的读取路径。不涉及写分片格式、不改 `data-model-v2.md` 已定的实体结构。

## 0. 一句话

把所有「从数据组 fs 读事实 → 变成页面能用的结构」收进一个门面 `data-access.js`，路径身份收进 `path-identity.js`，缓存收进 `data-cache.js`；视图层只认门面，`fileKey` 全局只有一个生成器、一种比较规则。

## 1. 现状：三个问题

### 1.1 读账慢（有实测）

| 环节 | 代码 | 现状 |
|---|---|---|
| 列片 + 读片 | `tags-sharded.js:143-164` | 三层 `readdir` 后**逐片串行** `readFile` |
| 跨目标 | `copy-store.js:326-328` | 8 个目标**串行** `await` |
| 实际耗时 | 2026-12-15 实测 | 分片共 2239 片 / 15.7 MiB（平均 7.2 KB、最大 887 KB）；单连接吞吐约 18 KB/s，全量读一遍单连接约 15 分钟、6 并发约 2 分钟；小请求本身只要约 0.6 秒，**慢在字节量不是请求数** |
| 实物核对 | `tier-dashboard.js:1881` | 最多 300 个目录各一次 `/api/list`；`fs-service.js:402` 的 list 还会逐项 stat、给子目录打标签、对压缩包读头尾 |
| 接入 `sharded-store` 后 | `web/sharded-store.js`（2026-12-15 实测） | 第一遍 243.4 秒 / 2239 片 / 15.75 MiB / 2239 次读片；**第二遍 0.1 秒、0 次请求**（片内容按路径永久缓存，清单缓存 5 分钟）。另测出：仅列目录 16 次就要 33 秒，约 2 秒/次——所以清单有效期取 5 分钟而不是 60 秒 |
| 接入增量首读后 | `web/shard-snapshot.js` + `/api/shard-cache`（2026-12-15 实测） | **页面重载（进程内缓存全空）199.7 秒 → 35.1 秒**：2239 片里 0 片重读、0 字节重传，17226 条记录全部来自本机快照；剩下 35 秒全是列目录（16 次）。浏览器实测同一页重载约 40 秒出评估（`评估于 15:17:44`），数字与上一遍逐字相同（9664 个文件 · 122 条待写） |
| 快照的体量（同上一行，是必须知道的数） | 实测 17 个快照键共 13.38 MiB；最大的两个目标 `vol:A47A-8033`、`vol:78DD-162C` 各 6.8 MiB / 8301 与 8246 条 | 落盘一份就可能上 7 MiB，而服务端 `readJson` 默认只收 **64 KiB**：不显式抬限，大目标每次 413、静默退回全量读，表现成「小目标秒开、大目标照旧慢」。现在 `/api/shard-cache` 用 `SNAPSHOT_MAX_BYTES = 32 MiB` |

结论：慢在「几千次跨境串行请求」，不在计算。缓存 + 并发是唯一有效手段。`sharded-store` 已把片内容的重复读降到 0；增量首读再把「重载后重读」降到 0，剩下的固定成本是每次会话第一遍的列目录（16 次约 35 秒）。要再压只能把目录清单也持久化（并用后台对账掩盖），属于下一段。

### 1.2 `fileKey` 有五个生成器

| 位置 | 入参 | 状态 |
|---|---|---|
| `copy-store.js:34 volumeFileKey(source, nodeRel, hostId)` | bundle 源 + 节点 rel | 权威，导出 |
| `tier-model.js:374 fileKeyForNode(meta, rel, hostId)` | 同上 | 重复实现（注释自承「同规则，独立实现」） |
| `copies-backfill.js:77 fileKeyFromBundle(bundleId, rel)` | bundleId + rel | 等价拼法，但要先知道 bundleId |
| `app.js:1442 fileKeyForLocalPath(path)` | 本机绝对路径 | **唯一能处理盘符路径的实现，但是私有**，别处用不到 |
| `ufs-store.js:35 entryId(source, name)` | 源 + 名字 | 同构不同语义（bundle id） |

后果：任何一处规则微调（斜杠、尾斜杠、大小写）都会让「账上有副本、页面查不到」这类问题复现，且无法靠 review 发现。

### 1.3 同一路径有五种写法，没有解析入口

| 写法 | 例子 | 出现位置 |
|---|---|---|
| `fileKey` | `vol:A401-6B8F/Users/vivia/…/a.jpg` | 副本、退役、分层判定 |
| `local:` | `local:pc:C:\Users\vivia\a.jpg` | 非卷来源 |
| host-relative | `D:\Users\vivia\a.jpg` | 显示、执行器落盘 |
| bundle-relative | `SD卡/pic/a.jpg` | UFS 节点 |
| 引用写法 | `/ufs/2026/ufs-….jsonl/SD卡/pic/a.jpg` | `ufs-copy-model.js` 的 value |

`samePath` / `normalizePath` / `toFileKey` 全库零命中：没有解析入口，也没有「同一路径」判定。

## 2. 分层与模块边界

```
视图            tier-view · tier-dashboard · file-copy-ui · host-disks-*
                  │ 只调 data-access
领域模型         tier-model.diffSpec · tier-placement.planRedundancy
                  │ 纯函数，零 IO
数据访问层       data-access.js ── path-identity.js
                  └─ data-cache.js
                  │
数据源           zen-fs 数据组 fs：copies/ · ufs/ · tier/config/
```

边界约束（评审时按这三条看）：

1. 视图层不得直接 import `copy-store` / `tags-sharded` / `ufs-store` 的读取函数；迁移完成后由门面代劳。
2. `tier-model.js` / `tier-placement.js` 保持纯函数，不引入 fs、不引入缓存。
3. `path-identity.js` / `data-cache.js` 不得 import 任何业务模块（不认副本、不认层）。

### 2.1 与 `design.md` 模块清单的对照

`design.md` §2 的 11 组是**业务分组**（2.2 本机浏览、2.3 归档、2.4 标签与书签、2.7 主机/磁盘/卷身份、2.8 清单、2.9 UFS 与副本、2.11 分层存储…）。

本层**不是第 12 个业务分组**，而是这几组共用的**读取侧基础设施**——性质与 `server/platform.js`（「路径合法性与拼接的唯一判断点」）相同，只是作用在浏览器侧、作用在「事实的身份与读取」上。现在之所以会长出 5 个 fileKey 生成器，正是因为这几组各自读各自的那片 fs，没有一个共用层。

| 现有模块（design.md 分组） | 读侧迁入门面 | 留在原地 |
|---|---|---|
| `web/tags-sharded.js`（2.4） | `listShards` 拆成「枚举 / 读片」、缓存、并发 | `appendShard`、`planShards` 封口规则 |
| `web/copy-store.js`（2.9） | `readAllCopyRecords` / `readCopyRecords` 的 IO、索引构建 | `appendCopyRecords`、`copyIdFor` |
| `web/ufs-store.js`（2.9） | `/ufs` 目录枚举、按需读包 | `makeBundle`、写包 |
| `web/copies-backfill.js`（2.9） | 历史副本读取（改走门面） | 一次性回填流程 |
| `web/tier-storage.js`（2.11） | `tier-config.json` 读写 | 配置模型 |
| `web/device-store.js`（2.7） | 暂不迁；后续按需接入同一个分片读取器 | 全部 |
| `web/manifest-*.js`（2.8） | 暂不迁 | 全部 |

两条硬边界：

1. **写侧不动**：门面只提供 `invalidate()` 给写侧调用，写入仍由 `appendCopyRecords` / `appendShard` / `makeBundle` 负责，格式一个字节不改。
2. **UI 不动**：`tier-view` / `copy-view` / `host-disks-*` 的渲染函数签名不变，只是数据来源换成门面的返回值。

对 `design.md` 的影响：落地后在 §2 增加一组「数据访问层（跨组读侧基础设施）」，或并入 §2.1 作为公共件——**不新增业务分组**。

## 3. 路径身份 `path-identity.js`

### 3.1 权威表示

`fileKey` 是唯一权威身份：

```
fileKey = "vol:<volumeId>/<volume-rel>"     // 卷上文件
fileKey = "local:<hostId>:<绝对路径>"        // 非卷来源
```

盘符不进 fileKey；同一块盘换盘符，fileKey 必须不变（靠 `volumeId`）。

### 3.2 规则（五条，评审重点）

1. **严格相等**。`sameFileKey(a, b)` 就是 `a === b`。不做大小写折叠、不做斜杠容错、不做尾斜杠容错。输入必须先规范成上面的形式。
2. **单向换算**。`fileKeyOf(input)` 只做「已知表示 → fileKey」，换不出来返回空串，**绝不猜**：盘符没映射到 `volumeId` 时不退回 `local:`，也不拿 `hostId` 兜。
3. **盘符→卷**必须先经过 `volume-letters.js:letterMapFromVolumes`（`hostinfo.volumes`）。映射不到就是「这次不知道」，不是「这条路径无效」。
4. `local:` 必带 `hostId`：两台机器的 `C:\` 是两条路径。
5. 解析不了就 `null`，由调用方决定是忽略还是报给用户；本模块不抛异常。

### 3.3 API 与用例表

| API | 入参 → 出参 |
|---|---|
| `parsePath(input)` | string → `{kind:'volume'\|'local'\|'abs'\|'ufsRef', volumeId?, hostId?, rel?, bundle?}` 或 `null` |
| `fileKeyOf(input, ctx)` | + `ctx.letterToVolume: Map` → `vol:…` / `local:…` / `''` |
| `sameFileKey(a, b)` | → bool |
| `displayPath(fileKey, ctx)` | → `D:\…` 或原样（仅用于界面显示，绝不回写） |

用例表（`tests/path-identity.test.mjs` 逐行固化）：

| # | 输入 | 期望 |
|---|---|---|
| 1 | `vol:A401-6B8F/Users/a.jpg` | 原样返回，`parsePath.kind='volume'` |
| 2 | `D:\Users\a.jpg` + `D→A401-6B8F` | `vol:A401-6B8F/Users/a.jpg` |
| 3 | `D:\Users\a.jpg` + 无映射 | `''`（不猜） |
| 4 | `d:\users\a.jpg` + `D→A401-6B8F` | `vol:A401-6B8F/Users/a.jpg`？**否**——盘符与卷 ID 归一（大小写不敏感），但路径段保留原样，返回 `vol:A401-6B8F/users/a.jpg`；与 `Users` 版本**不相等** |
| 5 | `local:pc:C:\Users\a.jpg` | 原样；`sameFileKey` 与 `local:pc:c:\users\a.jpg` **不相等** |
| 6 | `/ufs/2026/ufs-1.jsonl/SD卡/a.jpg` | `{kind:'ufsRef', bundle:'ufs-1', rel:'SD卡/a.jpg'}` |
| 7 | `vol:A401-6B8F/Users//a.jpg` | `''` 或解析失败（空段不允许） |
| 8 | `vol:A401-6B8F/Users/a.jpg/` | `''`（尾斜杠不规范，不静默修正） |

> 第 4、5 条是刻意的：规范化是**输入侧**的责任，模块不替调用方猜意图。若将来确实出现同一文件两种大小写记录，按第 3.4 节处理。

### 3.4 大小写：不做容错（实测依据）

2026-12-15 抽样核对：`ufs-20261214-191054-6ee90e.jsonl` 的 7887 个文件按 `fileKeyForNode` 规则重算，与 D:/F: 两个目标最新 24 个分片里的副本记录比对——

- 80 条记录、80 个不同 fileKey，**全部精确命中**；
- 只差大小写的：**0**。

代码侧同样一致：`fileKey` 相关路径没有任何 `toLowerCase()/toUpperCase()`。

因此本设计**不引入大小写不敏感比较**。若将来出现不一致，那是数据 bug，处理方式是：

1. `npm run audit:filekey` 巡检发现并列出三张清单（账上有·bundle 算不出 / bundle 有·账上没有 / 同一内容两个 fileKey）；
2. 修数据（重写该 bundle 或该批记录），不改比较规则；
3. 页面遇到「账上有、任何 bundle 都算不出」的记录，列成「可疑」而不是静默丢弃。

### 3.5 巡检（可选，只读）

`scripts/audit-filekey.mjs` → `npm run audit:filekey`：对每个 bundle 重算 fileKey，与 copies 记录双向比对，输出上面三张清单。全量需 2000+ 次请求，建议只在本机网络好时跑；默认只跑最近 N 个分片。

## 4. 门面 `data-access.js`

### 4.1 导出 API

| API | 入参 → 出参 | 说明 |
|---|---|---|
| `readCopyIndex({targets?, force?})` | → `{index, sources, errors}` | `index = {byId, byFileKey, byRemote, byDir}`；内部并发 + 缓存 |
| `copiesOf(index, fileKey)` | → CopyRecord[] | 严格键，替代 `copy-store.copiesOfFile` |
| `liveCopiesOf(index, fileKey)` | → CopyRecord[] | 只留 `active/skipped` |
| `copiesInDir(index, targetId, remoteDir)` | → CopyRecord[] | 目录反查：真实记录里已有 `remoteDir`/`remoteName`，只是没建索引 |
| `readTierConfig()` / `writeTierConfig(cfg)` | → config | 写后自动 `invalidate('tier-config')` |
| `readBundles({force?})` | → `{bundles, errors}` | 列 `ufs/<年>/`，按需读包 |
| `readBundleNodes(bundleKey)` | → `{meta, nodes}` | 包内容永久缓存 |
| `invalidate(scope)` | `'copies/<target>'` · `'tier-config'` · `'ufs/<year>'` · `'all'` | 写后调用；跨标签页用 BroadcastChannel |

### 4.2 错误模型

- 读不到分片、目录不存在 → 返回空 + 进 `errors`，**不抛**：页面已按「空」渲染，抛异常会整块消失。
- 权限 / 网络错误同样进 `errors`，并在页面 `degraded` 里显示一行；不许把「读不到」当成「没有」。
- 唯一的硬错误：`connected.fp` 为空（数据组未就绪），调用方应显示「未连接」而不是空数据。

### 4.3 并发

- 同目标内分片并发 8；目标间并发 4（常量集中定义，便于压测）。
- 同一片/同一包的并发请求合并为一个 in-flight promise（照 `hostinfo-cache.js` 的写法：只缓存成功值，失败不写缓存）。

## 5. 缓存 `data-cache.js`

### 5.1 可缓存矩阵

| 对象 | 位置 | 可变性 | 策略 |
|---|---|---|---|
| 副本账分片 | `copies/<target>/<年>[/<月>]/*.json` | 只追加（`appendShard` 只新建） | 内容永久缓存 |
| UFS 包 | `ufs/<年>/*.jsonl` | 只新增 / 整包删 | 内容永久缓存 |
| 目录清单 | 同上的父目录 | 随写入变化 | 不缓存或 60s TTL；写后立即失效 |
| 分层配置 | `tier/config/tier-config.json` | 整体重写 | 写后失效 + 60s 兜底 |
| 实体核对结果 | 本机盘 | 随时变 | **不缓存** |

### 5.2 键

`<groupId>|<kind>|<path>`，例如 `default|copies|vol_A47A-8033/2026/copies-20261214-223214-6c7e38.json`。带 `groupId` 是为了换数据组不串账。

### 5.3 失效矩阵

| 触发 | 失效范围 |
|---|---|
| `appendCopyRecords` 成功 | 该 target 的清单 |
| `writeTierConfig` 成功 | `tier-config` |
| 删副本 / 删原版前 | 强刷该 target（`force: true`），不吃缓存 |
| 其他标签页写入 | BroadcastChannel；收不到时靠清单 TTL 兜底 |

### 5.4 配额

- **不设上限、不做 LRU 淘汰**：片不可变，淘汰只会让下次重读。
- `QuotaExceededError` → 当 miss 跳过，记一条 degraded；功能不受影响。
- 单条上限 8MB（异常记录不缓存）；`schema` 升版整体清空。

### 5.5 明确不缓存

- 实物核对（present/ghost/unknown）：只在本次评估内有效。
- 目录清单：可以 60s TTL，但「删除前」必须强刷。

## 6. 不变量

| # | 不变量 | 违反会怎样 |
|---|---|---|
| I1 | `fileKey` 只有一个生成器（`fileKeyOf`） | 查询与写入错位，副本「消失」 |
| I2 | `fileKey` 严格相等比较 | 误合并两个真实文件 / 静默漏查 |
| I3 | 只追加的片内容可永久缓存 | 缓存永不过期导致新片看不到（靠清单）、或误删（靠不缓存清单） |
| I4 | 实物核对永不持久化 | 「上周在、今天没了」被当成还在，撤错副本 |
| I5 | 读失败返回空 + `errors`，不抛 | 整块 UI 消失，用户以为没数据 |
| I6 | 域模型零 IO | 单测要起 fs mock，回归成本上升 |
| I7 | 缓存键含 `groupId` | 换组后读到别的组的账 |
| I8 | 视图层不直接读 fs | 又出现第二个缓存/第二套路径规则 |

## 7. 迁移步骤（每步可回退）

| 步 | 内容 | 验收 |
|---|---|---|
| 1 | `path-identity.js` + 用例表测试 | 8 条用例全过，零 IO |
| 2 | `data-cache.js` + 测试（L1/L2、失效、配额、schema） | 命中/失效可控，无业务依赖 |
| 3 | `data-access.js` 门面：先把现有 `readAllCopyRecords` **原样包一层** | 行为零变化，`npm test` 全绿 |
| 4 | 切换调用点：`copies-lookup` / `tier-dashboard` / `copies-backfill` / `file-copy-ui` | 页面功能不变 |
| 5 | 门面内加并发（8/4）+ 缓存 | 同会话二次评估 < 1s；刷新后首次 ≤ 3s |
| 6 | 删重复实现：`fileKeyForNode` / `volumeFileKey` / `fileKeyFromBundle` / `app.js:1442` 收敛到 `fileKeyOf` | grep 只剩一处生成器 |
| 7 | 加巡检脚本（可选） | 三张清单可输出 |

第 3 步单独存在的意义：先换入口不改行为，一旦出问题能确定是「接口替换」还是「缓存/并发」引入的。

## 8. 测试计划

- `tests/path-identity.test.mjs`：3.3 用例表逐条 + `displayPath` 不回写。
- `tests/data-cache.test.mjs`：命中不重复读、写后失效、`QuotaExceeded` 当 miss、`schema` 升版清空、损坏条目当 miss。
- `tests/data-access.test.mjs`（注入 fake `fp` 统计 `readFile`/`readdir` 次数）：
  1. 二次 `readCopyIndex` 的 `readFile` 调用数 = 0，只有 `readdir`；
  2. 新增一片 → 只读该片；
  3. `copiesInDir` 命中同一 `remoteDir` 的所有记录；
  4. 读失败 → 返回空 + `errors`，不抛；
  5. 并发去重：同一片 3 个并发请求只读 1 次。
- 回归：`tier-redundancy.test.mjs` 现有 51 项必须全绿（判定逻辑不变）。

## 9. 待拍板

| # | 问题 | 建议 |
|---|---|---|
| D1 | L2 用自建 IndexedDB 小封装，还是复用 zen-fs 的本地 CFS？ | 自建：项目现在没有自己的一层，vendor 里的不可控 |
| D2 | 目录清单允许 60s TTL 吗？ | 允许，但「删副本/删原版」前强制刷新 |
| D3 | `copiesInDir` 用内存 `byDir` 索引，还是落盘 `/copies/tree/<target>.json`？ | 先用内存索引（数据量小），落盘留到有跨端需求再说 |
| D4 | 怎么保证「视图层不直接 import copy-store」？ | 先靠 review + 文档；以后加一条 eslint no-restricted-imports |
| D5 | UFS 包内容要不要缓存？ | 要，但可以放到第 5 步之后单独一轮（单包 3.6MB，先看 L2 体积） |

## 10. 与现有文档的关系

- `docs/data-model-v2.md` §5.1（四套坐标）/ §5.2 问题 2（`remotePath` 无法按目录反查）：本文 §1.3、§4.1 给出收口方案；后续在 §6.2 补一节「路径表示与换算」，指向本文。
- `docs/design.md` §2（as-built 模块清单）：本文 §2.1 给出对照表；落地后 `design.md` 增补该层，不新增业务分组。
- `docs/tier-redundancy.md`：判定逻辑不变，只是数据来源改走门面。
- `docs/copies-volume-stats.md`：`fileKey` 用法不变。
- `docs/local-cache.md`（若单独立页）：只写 §5 的细节，作为本文附录。

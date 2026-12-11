# 冗余副本：判定与清理（方案，未实施）

> 目标：让「比规则要求多出来的那份副本」在页面上看得见、点得动、撤得安全。
> 现状是它一个字都不显示——`diffSpec` 在 `have >= want` 时只产 `keep`（`web/tier-model.js:638-641`），
> 而看板队列只收 `op === 'write'`（`:1480-1485`），`keep` 连一行都不占。

## 1. 三份事实的边界

判定必须同时用到三份数据，混用任何两份都会算错。

| 来源 | 回答什么 | 关键字段 | 不可信的时候 |
|---|---|---|---|
| `ufs/<年>/ufs-*.jsonl` | 原版本来就在哪、内容是什么 | `fileKey`、`size`、`hash`、`source.volumeId`、`rel` | `summary.partial`、`hashFailed > 0`、源卷不在本机 |
| `copies/<targetKey>/<年>/copies-*.json` | 我们往哪块盘、哪块网盘写过一份 | `fileKey`、`targetId`、`remotePath`、`contentHash`、`status`、`verifiedAt` | `status` 不是 `active`；落点盘不在任何 tier |
| `/api/hostinfo` | 盘现在在不在线、还剩多少 | `volumes`、`volumeUsage`、`physicalDisks` | 卷没挂载（盘符为空） |

`targetKey = safeKey(targetId)`，而 `targetId` 是**裸目录名**（`Lanzou-1`、`WebDav-2`），配置里同一个目标写作
`net:Lanzou-1`。两处名字不同是既定事实，账本按目录名分片，判定时靠 `diskToTier` 的裸名别名折回层。

**原版不进 `copies/` 账本。** 它在内存里合成一条 `placed` 项：`{tier, diskId, source: true, record: null}`（`web/tier-model.js:605-609`），
额外补三个只用于判定与展示的字段，不落盘：

| 字段 | 来源 | 用途 |
|---|---|---|
| `hostPath` | `盘符 + 源 rel` | 页面写「这一份在 `C:\Users\…`」、撤前核对 |
| `online` | `diskId` 是否出现在 `hostInfo.volumes` | 离线那份不能当可用副本算 |
| `contentHash` | ufs 行的 `hash` | 和副本比对，确认同名同物 |

理由（已确认，不再重复论证）：账本记录的身份是「我往 target 写过」，原版不是写的；账本不会自愈，UFS 每次扫描会；
`copyIdFor(fileKey, contentHash, targetId)`（`web/copy-store.js:187`）在「原版被复制到同一块盘」时会撞 id。

### 1.1 份数口径（唯一，2026-12-11 定）

`normal.rare` = `Archive ×2`，含义是**两份都在 Archive 层内、落在两块不同物理盘上**。
份数、异地、源这三件事都从这一句推出来，不再各有各的解释。

| 项 | 口径 | 落到哪里 |
|---|---|---|
| 计数单位 | **存储**，不是记录条数。同一 `targetId` 的多条 `active` 只算一份；同一物理盘上的多个卷（`J:`/`K:`）也只算一份 | `diffSpec` 的 `have` 按 `stores(p)` 去重 |
| 参与计数的状态 | 只有 `active`。`skipped` / `missing` / `conflict` / `deleted` / `failed` 都不算 | 与 `diffSpec:610-612` 同一口径 |
| 发布件 | **算副本，与层位副本同权**。两者都往 `/copies` 写 `active`，判定时一视同仁，没有 channel 之分 | 不需要 `channel` 字段 |
| 源 | 算一份，但只顶它自己所在的层 | 见 §2「源盘上的原版算不算」 |
| 物理盘认不出 | 按 `diskId` 各算一块，**不允许返回空串** | 见下 |
| `offsite` | 不再表示地理异地，等价于「同层 + 不同物理盘」 | `tier.offsite` 布尔字段只影响展示 |

两条曾经走过弯路，记在这里避免回潮：

- **给副本记录加 `channel: 'tier' | 'publish'` 让 `diffSpec` 过滤**——因为「发布件算副本」而作废，不要加。
- **`physicalKeyOf` 对未知盘返回空串**——`net:Lanzou-1`、`net:WebDav-2` 和不在本机的 `vol:` 在
  `hostInfo.physicalDisks` 里都查不到，返回空串会让它们全被当成同一块物理盘：第一份写下去之后，
  `usedPhysical.add('')` 把其余同类盘从 `fresh` 里全排掉，只剩一句误导性的
  「可用的盘都和已有副本在同一块物理盘上」。识别不出时应退化成 `diskId`。

## 2. 判定式（只算，不动盘）

对每个 `fileKey`：

```
placed      = [source 项（如果有）+ status === 'active' 且能折算出 tier 的记录]
want(tier)  = Σ spec.copies[tier].count
stores(p)   = 一块存储：同一 targetId 算一块；同一物理盘上的多个卷算一块；
              物理盘认不出时用 diskId 兜底（口径见 §1.1）
have(tier)  = |{ stores(p) : p ∈ placed 且 p.tier === tier }|   // 数存储，不数记录；含 source，但 source 只算在它自己那块存储所属的层
surplus(tier) = max(0, have(tier) − want(tier))
needCopies  = Σ want(tier) − (原版所在层本身要份数 ? 1 : 0)   // want 记的是副本份数，原版不算副本
haveCopies  = |{ p ∈ placed : p 不是原版 }|
budget      = max(0, haveCopies − needCopies)                 // 总账：这一轮最多能撤几份
droppable(tier) = surplus(tier) 的候选里被 budget 允许撤的那几份 // source 永不计入
```

**源盘上的原版算不算：算一份，但只算在它自己所在的层。**

C: 登记在 `Hot`，所以 `WIN系统专用` 的 3 个原版顶的是 `Hot` 的份额，**顶不了 `Archive ×2` 的那 2 份**。
`Archive` 必须由 Archive 盘上的副本凑够——这就是 `diffSpec:637` 按层过滤 `have` 的含义，
也是 `tier-model.js:603-609` 那段注释「不把源自身算进去，会给本来就在 Hot 盘上的文件再复制一份 Hot，多出 714 条假动作」的反面。

推论两条，必须落到代码里：

- `want` 里没有的层，只有原版一份时**不列行**：`surplus(Hot)=1` 但 `droppable=0`（K1 排除 source），
  页面按 `droppable > 0` 才出行。否则 801 个文件的 C: 原版会全被标成「Hot 多 1 份」。
- 规则要求 `Hot ×1` 时，C: 上那份直接算满足，不再往 C: 复制。


四条硬规则：

1. **按层算超额，但按总账封顶。** `want = Archive×2`、`have = Archive×1 + Hot×2` 时全局相等，
   但 Archive 缺一份、Hot 多两份——不能因为「总数一样」就当没事，只有 `have(tier) > want(tier)` 的层才出候选。
   反过来也不能只按层撤：`want = Cold×1 + Archive×1`、`have = Archive×3` 时 Archive 账面多 2 份，
   可 Cold 一份都没有——撤 2 份就只剩 1 份副本，低于规则要的 2 份，C: 上那份原版也补不上。
   所以 `droppable ≤ min(Σsurplus, haveCopies − needCopies)`；被总账卡住的那几份标 `capped`，
   页面写「得留着挪过去」，它本来就是该 `write` 到欠账那层的那一份。
2. **幽灵不算份额。** `status ∈ {missing, deleted, conflict, failed, skipped}` 一律不进 `have`
   （`diffSpec:610-612` 已经是这个口径，判定要复用，不许换成 `byFileKey.length`——`copiesOf`
   （`tier-model.js:1350`）就是把所有状态都数进去了，那列数字偏大）。
3. **证据不足不出 `drop`。** `spec.incomplete`（`:625-627`）、bundle `partial`、`hashFailed > 0`、
   `targetId` 折算不出 tier 的，全部跳过并在区块里标原因，不静默丢。
4. **份数够但质量不合格 ≠ 冗余。** 要求 `offsite` 时，如果「不同物理盘数 < count」，
   标 `thin`（风险），**不产生可撤动作**——撤只会更薄。

## 3. 保留集：先定留谁，剩下的才能撤

对每个 `fileKey`，按下面顺序挑出 `want(tier)` 份，其余进 `dropSet`。顺序即优先级，可单测。

| 序 | 规则 | 理由 |
|---|---|---|
| K1 | 原版（`source: true`）先留 | 唯一没经过我们校验、也不是我们写的事实；撤它没有保险 |
| K2 | 不同物理盘优先 | 一个盘两个卷不是两份，坏盘一起没 |
| K3 | 在线盘 > 离线盘 | 离线那份要拿回来才能用 |
| K4 | `verifiedAt` 新 > 旧 | 核过的比没核过的可信 |
| K5 | 落点符合当前规则路径 `…\ufs\<tier>\<年>\vol_…\` > 旧规则留下的路径 | 旧路径迟早要清，先撤旧 |
| K6 | 目标盘剩余空间占比大 > 小 | 先给满盘减压 |
| — | 平局按 `remotePath` 字典序 | 结果确定、可复现、可测 |

K1 的例外只有 `redundancy.allowSourceDrop`（默认 **关**），且开了也要求「撤完仍有 ≥ want 份、且分布在 ≥ count 块物理盘上」。

**顺序铁律：先核对存在性，再排序。** 真实数据已经证明了反过来会出事：

`WIN系统专用` 3 个文件、账本各 3 条 active（`1EFA-B734`(I:)、`58D0-CCB4`(G:)、`A47A-8033`(D:)），
但盘上只有 `D:\ufs\…` 和 `I:\ufs\…` 各有 3 个文件（各 2.32 GiB），`G:` 那份根本不存在。
若先按 K2「不同物理盘优先」排序，G: 恰好是唯一落在盘#2（F/G/H）上的副本，会被优先保留，
而真实存在的 D: 或 I: 副本会被判成多余撤掉——撤完就只剩 1 份。

所以 `planRedundancy()` 的内部顺序固定为：`active` → 逐条核对盘上是否存在（`present` / `ghost` / `unknown`）→
**只拿 `present` 的进排序** → 选 `keepSet` / `dropSet`。`ghost` 不参与份额，也不参与保留，归到对账。


## 4. 呈现：新区块「冗余副本」

判定单位是文件，呈现单位是目录——和「按目录搬」一致，键沿用 `groupActions` 的口径
（源卷 + bundle + 年 + 目录 + 层，`tier-model.js:1527`）。放在**分层页**，位置在「按目录搬」之后、「落点结构」之前。

目录行五列：

| 列 | 内容 |
|---|---|
| 目录 | 名字 + `N 个文件 · 多 M 份`；子节点默认折叠（与 `2.11 树形默认折叠` 同规则） |
| 要求 | `Archive ×2`（来自 `spec.copies`，多规则时全列） |
| 实际 | `Archive ×3`，小字标「多 1 份」 |
| 位置 | 每份一个：`D:\ufs\Archive\2026\…` + 物理盘标签；离线/未核对加角标 |
| 操作 | 「撤 1 份」（只撤这一组里优先级最低的那一份）、展开后每个候选行一个「撤这份」 |

文件行展示 `K` 序命中哪条（悬停写「留它的理由」），不展示内部编号。

空态三态，不许糊成一句：

- 没有账本：`还没有任何副本记录`（`copyIndex` 为空）
- 没有冗余：`当前布局没有多余副本`
- 有冗余但全不可撤：`有 N 份多余，但都不满足撤除条件（M 份在离线盘未核对 / K 份是原版）`

## 5. 执行：复用现有撤单，闸门加在前后

执行器已经具备，不新写删除逻辑：

- 单份：`runDropCopy({record, letter})`（`web/tier-actions.js:709`）——先 `/api/trash`（可还原），
  再写一条 `status:'deleted'` 记录；顺序固定，理由写在函数注释里。
- 目录：`runDropDir(move, deps)`（`:969`）——一次撤一组，`trashFilesUnder` 按目录直系子项分批。

新增的只有闸门：

**撤前（逐份）**

1. 落点盘有盘符；无盘符直接跳过（`runReconcileDisk:1063-1067` 同口径）。
2. 父目录能列出且文件在、`size` 与 `contentHash` 对得上 → 才可撤。
   目录读不到时按 `walkToDir` 分两种（`:1113-1129`）：证得出不存在才可撤，说不清的不动。
3. 该记录仍在 `dropSet` 内（判定后可能被新一次评估挪走）。

**撤后（每撤一份都重算）**

| 不变量 | 跌破时 |
|---|---|
| I1 `have(tier) >= want(tier)` | 立即停，报「再撤就不够份数」 |
| I2 `distinctPhysical(tier)` 不低于 `count`（`offsite` 时） | 立即停 |
| I3 原版不在 `dropSet` | 编译期保证：候选生成处直接排除 `source` |
| I4 至少一份在在线盘 | 立即停 |

批撤是**串行**的：撤一份 → 重算 → 再撤下一份，不走「一次算好 N 份一路删到底」。理由和 `runCopySubtree` 一致：
前一步失败后，后面基于旧事实的动作全部作废。

## 6. 与磁盘均衡的分工（不合并）

| | 磁盘均衡 `planRebalance` | 冗余副本 |
|---|---|---|
| 触发 | 盘过水位（`tier-placement.js:304-322`） | 与水位无关，有 `surplus` 就列 |
| 动作 | 同层换盘（复制 → 删旧） | 撤多余（进回收站） |
| 对象 | 账本里 `targetId === 本盘` 的副本（`:407`） | 账本副本 + 原版合成项 |
| 为什么不能合 | 一个块里混「搬」和「删」两类动作，点错一次代价不同；且均衡的 `own` 口径看不见原版 | — |

**本轮不做的**：把原版送进它该去的层（`copy-then-drop-source`）。它需要 `allowSourceDrop` 与跨层目标解析，
和「撤多余」是两件事，等这块跑通再说。

## 7. 已知缺口（做这块时顺手标出来，不静默）

1. ~~**层外副本**：`targetId` 折算不出 tier 的记录（盘被移出配置、或 K: 那种未登记盘），
   `diffSpec:613` 整条丢掉。冗余区块要单列「层外 N 份」，否则这批副本永远不可见。~~
   已补：`diffSpec` 多返回一个 `offTier`（不进 `placed`、不改判定），区块单列一句
   「另有 N 份副本（X）落在 I:、G:、D: 这些没登记层的盘上，不参与份数判定」。
2. **`copiesOf` 口径**：页面「已有副本」列把 `missing`/`conflict` 都算进去，和判定用的 `have` 会不一致。
   要么统一到 active，要么改列名，不能两个数字并存还不解释。
3. **数据分片的时效**：`copies/` 是分片追加，本地 clone 落后会让整块显示 0（今天已实测：
   本地 `copies/` 只有 `Lanzou-1`、`WebDav-2`，落后 origin 2435 个提交）。区块要有「账本落后」的提示，
   而不是显示成「没有冗余」。

## 8. 测试用例（先写，后改代码）

| 编号 | 用例 | 断言 |
|---|---|---|
| T1 | `have=3 / want=2`，同层 | 出 1 条 `drop`，`keepSet` 2 条 |
| T2 | Archive 缺 1、Hot 多 2 | Hot 只出 `drop`，Archive 仍出 `write`，互不抵消 |
| T3 | 三条记录里一条 `missing` | `have` 按 2 算，不出 `drop` |
| T4 | bundle `partial` / `hashFailed>0` | 零动作，标原因 |
| T5 | K1–K6 各一条 + 平局 | 保留集确定，平局按 `remotePath` 字典序 |
| T6 | `want=2 offsite`，两份同物理盘 | 标 `thin`，不出 `drop` |
| T7 | 撤前父目录读不到、`walkToDir` 说不清 | 不动，标「说不清」 |
| T8 | 撤到第 2 份时 I1 将跌破 | 停在第 2 份之前，报剩余份数 |
| T9 | `allowSourceDrop` 默认关 | 原版永不出现在候选里 |
| T10 | 渲染 | 默认折叠、目录行计数、三态空态、按钮只在可撤行出现 |

回归基线：现在 `npm test` 是 538 例 / 537 通过 / 1 skip，新增用例不得改变已有断言口径。

## 9. 分期

| 期 | 内容 | 是否动盘 |
|---|---|---|
| P0 | `planRedundancy()` 纯函数 + 单测；区块只读渲染 | 否 |
| P1 | 单文件「撤这份」接 `runDropCopy` + 撤前核对 | 是 |
| P2 | 目录批撤接 `runDropDir` + 串行重算 + 不变量闸门 | 是 |

P0 完成即可回答「到底有多少多余副本、能不能撤」，也是风险最低的一步。

## 10. 需要你先拍板的一条

**目录级按钮一次只撤 1 份（已定），不做「一次撤到 `want`」。**

理由来自实测：`WIN系统专用` 账面每文件 3 份、要求 2 份、看似多 3 份，实际盘上只有 D: / I: 各 3 个文件，
G: 那 3 条是幽灵。这种情况下「撤到 want」会试图删掉真实存在的 3 份，把一个本来合规的目录变成欠副本。
逐份撤 + 每步重算，账实不符时第一步就会停下，不会一路推到底。

| 位置 | 行为 |
|---|---|
| 目录行 | 「撤 1 份」：撤这一组里优先级最低、且核对过确实在盘上的那 1 份 |
| 文件行 | 「撤这份」：指定撤哪一块盘上的那一份 |
| 想把多份一次清掉 | 不用「撤到底」，反复点；份数多到这个程度本身说明规则或标签配错了，值得先看 |

已定，不再问：

- 原版那份**只写「原版 · C:」**，不在页面上展示绝对源路径（它永远不进可撤候选，位置不参与任何动作；且截图分享会带出用户名与目录结构）。
- `allowSourceDrop` **本轮不做，也不留配置位**。它要解决的是另一件事——「别处已有足够副本时把本盘原版撤掉腾空间」，属于「撤原版」，不是「撤多余副本」；字段是否需要，等那件事单独讨论时再定。本轮候选生成处直接排除 `source` 项，靠代码结构保证，不靠开关。

## 11. 实施进度

P0 已落地（`7865bc6`），全量 578 例 577 过 1 skip 0 fail：

| 位置 | 做了什么 |
|---|---|
| `web/tier-placement.js` | `planRedundancy()`：按层判定 + 总账夹取 + K1~K6 贪心保留集；`heldReason` 区分「只有原版」「账上有盘上没有」「得留着挪」 |
| `web/tier-model.js` | `dashboardView` / `composeTierView` 产出 `redundancy`，`redundancyExistence` 透传 |
| `web/tier-view.js` | `redundancyHtml()`：目录行六列；撤不了的按原因归堆成一句话；`capped` 行写「得留着挪过去」 |
| `web/tier-dashboard.js` | `probeCopyExistence()`：按父目录分组 list，缺失=`ghost`、读不到或 size 不符=`unknown` |
| `tests/tier-redundancy.test.mjs` | 22 例（含 T10b 原因分类、T11/T12/T12b/T19 渲染、T16/T17 总账夹取、T18 原版占名额） |

用 12-06 快照 + 真盘核对跑真实数据的结果：可撤 0 份、85 条「只有原版落在 Hot」。
`WIN系统专用` 正是 2 份合规（G: 那条是幽灵，不参与份额），与实测一致。

P1 / P2 未开始；`copiesOf` 与 `have` 的统计口径差异也还没合。

### 11.1 层外副本可见（`c7a…`，2026-12-07 补）

在线配置里 `Archive` 层一块盘都没登记，I:/G:/D: 上的副本在 `diffSpec` 里被整条丢掉，
页面上就成了「账上 957 条、冗余块 0 行」。补法是加法，不动判定：

- `diffSpec` 新增返回 `offTier: [{recordId, diskId, remotePath, size}]`，`placed` 口径不变；
- `planRedundancy` 汇总成 `offTier: {copies, bytes, disks[], unmapped}`；
- `redundancyHtml` 有一份层外副本也要出块，单列一句说明，否则「块消失」会被读成「没有副本」。

用在线配置 + 12-06 快照跑出来的：**554 份、9.23 GiB，落在 D:/G:/I:**；
换成完整的快照配置则是 **545 份、2.27 GiB、没有盘符**（`Cold` 空 + 网盘两条），
说明这批层外副本主要是配置缺层，不是账本坏了。

### 11.2 总账夹取（2026-12-07）

原来的 `droppable` 只按单层 `surplus` 算，`have=Archive×3`、`want=Cold×1 + Archive×1` 时会判「可撤 2 份」——
撤完只剩 1 份副本，比规则要的 2 份还少。补法（`tier-placement.js:578-585`）：

- `needCopies = Σ want − (原版所在层本身要份数 ? 1 : 0)`，`want` 记的是副本份数，原版不算副本；
- `haveCopies` 只数副本，`budget = max(0, haveCopies − needCopies)`；
- 每层仍按 K1~K6 挑保留集，剩下的进候选；**再按 `budget` 封顶**，撤谁先按「拿不准在不在 → 离线 → 核验旧 → 盘更满 → 路径不合层」排序（`:630-650`）；
- 没被预算放行的候选标 `capped`，`heldReason='capped'`，页面写「得留着挪过去」。

用「在线配置 + 补回 Archive 6 块盘」的临时配置重跑：`WIN系统专用` 3 个文件从「3 条各撤 1 份」变成
**0 份可撤、3 条 `capped`**——`Cold`(J:) 上 0 份，多出来的那份该 `write` 到 J:，不是删。

### 11.3 让「多一份但该挪」的目录出现在表里（2026-12-07）

改完 11.2 之后有个反效果：`surface` 只收 `droppable>0 || thin`，capped 行全被挡在表外，
只归成一句「N 条撤不了」。于是用户在自己那个目录上**什么都没看见**——账面明明多一份，
表里 0 行。三处改动：

- `surface` 加 `row.capped > 0`，`held` 相应排除（`tier-placement.js:728-729`）；
  行上带 `cappedTo: [{tier, missing, have}]`，说清「哪一层还欠几份」；
- 注列对纯 capped 行写成「`Cold 还欠 1 份`，多出来的 1 份该挪过去——撤了就低于规则要的总份数」；
  标题从「可撤 X 份」改成「N 个目录 · 超额 M 份 · 可撤 X 份 · 其中 K 份该挪不该撤」，
  否则「可撤 0 份」会被读成「没有冗余」。`surplusCopies/cappedCopies` 只数 `surface`，
  跟表里能看见的行对齐（内部行全算进来会出现「标题 88 份、表里 3 行」）；
- 目录列 = bundle 名 + bundle 内相对路径（`dirLabelOf()`）。原来只渲染 `spec.rel` 的父目录，
  bundle 根那一行显示成「(bundle 根)」、子目录只剩「2019版本」——用户没法把它和自己那个
  `Users/vivia/Documents/WIN系统专用` 对上。bundle 的卷内路径从 `bundleId`
  （`vol:卷ID/卷内路径`）解析，悬停给完整路径。分组键补 `bundleId`，不同 bundle 的同名目录不再混。

「层外副本」也拆成两句：`有盘符、但没登记进任何层`（配置缺口，勾进层就参与判定）和
`网盘目标、没有盘符`（本来就不进判定，不用管）。合成一个数字时，页面上那个「554 份」里
既有该修的 9 份、也有永远修不了的 545 份，用户认不出哪个是自己的目录。

### 11.4 同盘副本 / `spread`（2026-12-07）

份数够不等于隔离够。`normal.rare` 是 `Archive×2（异地）`，而 D:、E:、I: 是同一块物理盘
（`WD-WCAZAK926835`，盘#1）。两份落在 D: 和 I: 上，份数是 2、故障域是 1——**不同盘符不等于
不同硬盘**，那块盘坏一次两份一起丢。这类既不能撤（份数会掉到规则之下），也不是待写差量
（份数不用补），原来的判定里没有任何一类能装它，所以页面上什么都不会显示。

`planRedundancy` 新增第三个结果 `spread`（`tier-placement.js:596-660` 一带）：

- 只在 `wanted.offsite === true` 且 `count >= 2` 的层上算；
- **`present.length === wantCount` 才算**：多了是冗余（先撤）、少了是差量（先补），
  都轮不到「散不散」；
- 按 `physicalKeyOf` 把 present 分组，`distinct < wantCount` 就是挤在一起；
- 层里登记了第二块物理盘（`tierDisksOf(tier)` 的 `physicalKey` 去重后 ≥2）才报——
  只有一块盘时挪无可挪，报出来只是噪音；
- 每块物理盘各留一份（核验时间新的优先），多出来的进 `move`；`targets` 是层内
  另一块物理盘上的卷，按盘符排序。

页面把同盘副本**单独成一块**（`data-tier-block="spread"`），标题写「同盘副本 · N 个目录同盘 ·
M 份该挪」，说明里点明「不同盘符不等于不同硬盘」，表列「目录 / 份数 / 都在 / 可挪到 / 注」。
不挂在「冗余副本」名下：挂在一起时，标题里那句「3 个目录同盘」会被读成「冗余里有 3 个目录」，
而板上一行冗余都没有。同理，冗余块在没有任何冗余行时只印「0 个目录 · 超额 0 份 · 可撤 0 份」
和那几句「另有…」，不再印整段判定口径。只做判断，不给按钮。

配套修的另一处（否则这张表自证不了）：「存储总览 · 卷」表里「所在盘」一列原先直接取同步组的
`volume.links.diskIds[0]`，插拔换口之后会指错盘——真机上 `J:`/`K:` 被写成 WD 那块、
`D:/E:/I:` 被写成 Hitachi 那块，于是页面上读起来变成「D:/I: 在 Hitachi，要挪去的 F:/H: 也在
Hitachi」。现在本机卷以 `physicalDisks` 实测为准（序列号 → 注册表 → 实测的「盘#N」兜底），
远端拿不到实测才退回注册表，卷表与「磁盘」表用同一个标识（`tier-model.js` `buildFleet`）。

两条补充（2026-12-07 晚）：`targets` 会剔掉已到/超水位的盘（freeRatio < 0.1，与落点盘 90% 硬拒
同一条线），列了也搬不过去；表里「注」列允许折成两行（`td.tier-reason-wrap`），一整句话不能
截成「…才算真」。Archive 登记 6 块盘（D E I F H G），其中 G: 剩 3.94 GiB / 10.1%，仍在线内。

用快照配置（`Archive×2`、Archive 六盘）重跑：`WIN系统专用` 及其 `2019版本`、`2021版本`
三个目录各出一行 `spread`，`disks=[I,D]`、`physicalCount=1`、`move=1`、`targets=[F,G,H]`。
真实页面 Archive 只挂了 `D/E/I/F/H` 五块，所以会是 `F/H`。

### 11.5 同盘副本能「挪」（2026-12-07 晚）

只有判断、没有入口，等于让人自己开资源管理器去挪。现在 `spread` 的每一份该挪的副本都会变成
「按目录搬」里的一个可执行组（`tier-model.js` `spreadActionGroups`）：

- 按「源盘 + 目录」合并：同一目录下多份该挪的只出一行，一次搬整目录；
- 组形状与待写组一致，所以进同一棵树（`relDir` 去掉 `<层>/<年>/vol_<源卷>` 三段，
  与待写组的相对路径同口径），也天然出现在「按目录搬」里；
- 行上按钮是 `data-action="tier-spread-move"`「挪到 X:」，走的是 `runMigrateDir`
  ——复制到目标盘同层同年同路径 → 逐份校验 → 写新 `active` → 删旧进回收站 → 写旧 `deleted`，
  不是「再写一份副本」；
- 因此这类组**不计入** `execGroups`（「搬这棵子树 N 组」走的是复制，混进来就把两种语义搅在一起），
  目录行小字另写「同盘 N」，`runCopySubtree` 里也会把它们滤掉；
- `targets` 取第一块合格的盘（按盘符排序）作为按钮目标，其余候选仍写在「同盘副本」块的注里。

树的根也从 `bundleId` 换成**源卷**（`tier-view.js` `groupTree`）。原来以 bundle 为根时，
`bundle` 就是一个文件的那些（`apps/xxx.apk`，每个 apk 自成一个 bundle）会各占一个根，
页面上铺出十几行 `apps/….apk`，看不出它们本来就在同一个 `apps` 下；现在根是 `vol:<卷>`，
往下按 `relDir` 分段，`apps` 自然收成一个节点。`subtreeGroups` 的路径匹配同步改成
`vol:<卷>/<relDir>`，否则「搬这棵子树」会失配。

### 11.6 「撤 X: 这份」入口 + 空目录收尾（2026-12-07 夜）

**撤单份的入口。** 冗余副本块原来只把「撤哪块盘」写出来，那列只有盘符和路径文字，
`runDropCopy` 从上线起就没接过按钮——用户问到「在哪撤」时，页面上一个可点的地方都没有。
现在可撤的每一份给一个 `data-action="tier-drop-copy"` 按钮（`tier-view.js` `dropButtons`），
带齐 `file-key / target-id / remote-path / letter / size / content-hash`；
`planRedundancy` 的 `drop.map` 补了 `fileKey`（原来缺这个字段，`runDropCopy` 必报缺字段）。
缺 `fileKey` 的老数据**不出按钮**，宁可不给也不让人点下去才失败。

**空目录收尾。** 落点路径是 `<盘>/ufs/<层>/<年>/<vol_卷>/<卷内完整路径>`，删掉文件之后
这一长串镜像目录全留在盘上，而账上只记文件、不记目录，页面上看不出来。
现在删完文件顺手清：

- `server/trash-service.js` `rmdirEmptyDirs` + `POST /api/rmdir-empty`。只认
  `<盘符>:\ufs\...` 且至少四段（盘符/ufs/层/年），`ufs` 根与层根不动；
  用 `fs.rmdir` 自己判空（非空抛 `ENOTEMPTY`），所以没有「先列一遍再判断」的竞态，
  别人刚放进去的文件不会被顺手删掉。删不动的记 `kept` + 原因，不算失败。
- `web/tier-actions.js` `pruneEmptyDirs`：从每个删掉的文件的 `remotePath` 往上生成候选
  （到 `<层>/<年>` 为止），从深到浅交给服务端；接在 `trashFilesUnder`（搬目录、撤目录）
  与 `runDropCopy`（撤单份）之后。清目录失败只在内部吞掉，绝不反过来把搬/撤判成失败。

实测：I: 上 8 个空目录一次清完，只剩 `I:\ufs\Archive` 层根；对 D: 同一串路径调用
返回 0 删除 / 5 个「非空」，3 个文件 2375.3 MB 一个没动。

### 11.7 原版该退役：源盘那份错层的实体（2026-12-07 深夜）

**问题。** `WIN系统专用` 三个文件的标签是 `Archive×2（异地）`，D: 和 F: 各有一份副本；
按这份规则，C: 上的原版是**错层**的第三份。可它既不在「冗余副本」（那三处只认副本，
原版不进份数），也不在「磁盘均衡」（均衡搬的是副本），页面只在「注」里写一句
「85 条只有原版落在 Hot（原版撤不得）」——想删只能自己开资源管理器。
用户的判断是对的：**它在 Hot 不等于它该在 Hot**；既然打了 Archive 的标签，就该按 Archive 的算法算。

**判定（`tier-placement.js` `planRedundancy`）。** 一个文件能退役，要同时成立：

1. 原版所在层在规则里 `want === 0`（Hot 不被要）；
2. 所有 `want > 0` 的层 `have >= want`（Archive 2/2 已达标，且异地已满足）；
3. 源路径拼得出来（`spec.sourcePath`，由 `tier-model.js` `composeTierView` 用
   `volumeAbsolutePath(盘符, 源相对目录, 文件相对路径)` 补）；
4. 盘上核到源确实在（`sourceExistence` = `present`），且 bundle 的 hash 与副本记录的
   `contentHash` 对得上。

候选与可点**分开**：3、4 不成立也把候选列出来（界面写清为什么点不了），
只有 4 全过才给按钮。`retireFiles` / `retireBytes` 只统计可点的。

**hash 归一化（本轮修的真 bug）。** 副本记录入库时 `contentHash` 已去掉 `sha256:` 前缀
（`copy-store.js:13` `normalizeHash`），而 bundle 的 `hash` 带前缀。原先直接字符串比较，
于是真实数据里 3 条候选全部 `hashOk=false`、一个按钮都不给。现在比较前统一成裸小写十六进制。

**只核候选，不核全部。** 首版 `probeSourceExistence(files)` 对 838 个文件的父目录逐个
`/api/list`，还带 `maxDirs=300` 的截断——排在 300 个目录之后的一律 `unknown`，
于是页面上「另有 0 个」。现在两阶段：先用账面算一遍拿候选（纯计算），
只对候选的源路径做 `/api/fs/allow` + `/api/list`（本例 3 个目录）。

**入口。** 独立块 `data-tier-block="retire"`（不拼进冗余块：`patchTierStage` 只取
`holder.firstElementChild`，一块里拼两段会在增量 patch 时丢掉后一段），
按钮 `data-action="tier-retire-source"`「退役 X: 这份」→ `runRetireSource`：
`/api/fs/allow` → `/api/trash`（进回收站，可还原），**不记账**（源没有副本记录，
删后靠存在性核对自然变 ghost）。`renderTierHtml` 也要带上这一块，
否则整页首绘永远没有它，只有增量 patch 时才冒出来。

**实测（2026-12-07 深夜，真实数据 838 文件 / 配置 Archive×2 异地）。**
块标题「原版该退役 3 个可退役 · 2.32 GiB」，三行正是
`WIN安装教程.doc`（1.6 MiB）、`2019版本/通用安装教程.mp4`（66.3 MiB）、
`2021版本/PS 2021【必须win10】最新版.zip`（2.25 GiB），都在 `C:`、都写 Hot。
逐个退役后核对：

- C: 上三个文件都不在（进回收站，可还原）；
- `D:\ufs\Archive\2026\vol_A401-6B8F\...` 与 `F:\...` 各三份，字节数仍是
  1635328 / 69553843 / 2419474761，一个没少。

**没做（明确）。** 退役后源目录的空壳不自动清（`rmdirEmptyDirs` 只认 `ufs` 下，
源路径不适用）；不做批量退役（一次一个按钮，想清一批就一个一个点）。
这两条都在 §11.8 里补上了，但出发点不一样：目录级退役是**按目录**给按钮，
而不是把每一行都变成批量。

### 11.8 目录级退役：整棵目录一次退，顺手收掉空壳（2026-12-07 晚）

**为什么。** 退役的自然单位是目录：`WIN系统专用` 这棵树里三个文件都要退，
逐行点要三次、还要自己去删空目录。要求是「退役时显示成一个目录结构，
直接退役某一个有冗余副本的根目录」。

**判定（`web/tier-placement.js`）。**

- `retireDirChain(sourcePath, bundleId, rel)` 给每个文件算出它所在的目录链：
  从 bundle 根（`bundleRelOf(bundleId)` 的末节）一直到它直属的目录，每级一个绝对路径。
  `rel` 是 **bundle 内**相对路径（`spec.rel` 就是这个口径），所以绝对路径是
  `absDir` 按段数倒推（`prefix = absSegs.length - bundleSegs.length - relSegs.length`）。
  停在 bundle 根，不往 `C:\Users\vivia\Documents` 上爬——那几层是用户的。
- `retireDirs` 每项：`{ key, dir, depth, letter, tier, total, candidates, retirable, bytes, allRetirable }`。
  `total` / `retirable` / `bytes` 都是**子树口径**：一份文件记到它的每一级祖先目录头上，
  所以 `WIN系统专用` 的 `total` 是 3（含两个子目录里的文件），不是它直属的 1 个。
  `total` 由一遍独立的预统计得出，**包含不能退役的文件**——`allRetirable` 要求
  `retirable === total`，缺一个就只能逐行点，不能整棵删（否则目录里会留下碎片）。
- 排序按 `dir` 字典序：前缀相同则短的在前，天然就是树的先序。

**视图（`web/tier-view.js` `retireHtml`）。** 从一张平表改成树：
bundle 根 → 子目录 → 文件，缩进 `8 + depth * 18px`。目录行是
`tr.tier-dir-row`（根加 `tier-dir-root`），带 `data-dir-key` 与折叠按钮
（`data-action="tier-dir-toggle"`，缺省 `collapsed`），文件行带 `data-parent-key`
指向直属目录——和「按目录搬」「待写动作」同一套 `syncDirRows`，不再另写折叠逻辑。

目录行的操作列：

- `allRetirable` → `退役整棵 · N 个文件`（`data-action="tier-retire-dir"`，
  `data-dir` 放绝对目录，`data-files` / `data-size` 给确认框用）；
- 否则只写 `N/M 可退役`，说明「整棵删会把退不了的留在原地变成碎片」，展开逐行点。

文件行保留原来的「退役 X: 这份」。目录行的小字写「整棵可退役 · N 个文件 · 体积」
或「N/M 可退役 · 体积」。

**执行（`web/tier-actions.js` `runRetireDir`）。**

1. 按父目录分组（回收站接口只收**同一目录的直接子项**），一组一次 `/api/trash`；
2. 一组失败就停在那组并报出（已删的不回滚，页面刷新后如实显示）；
3. 每组随请求带 `rmdirDirs`（该组父目录到退役根的整条链），服务端记入白名单；
4. 全部成功后把这条链并起来、从深到浅交给 `/api/rmdir-empty`。

**服务端（`server/trash-service.js`）。** `rmdirEmptyDirs` 原来只认 `ufs` 树，
现在多认一类：`RECENTLY_EMPTIED`——`/api/trash` 成功后记下

- 这次**真有文件被删走**的父目录；
- 请求里显式报备（`rmdirDirs`）、且与已删文件**同属一棵树**（祖先或后代）的目录。

只认白名单里的**目录本身**，不接受它的后代（否则刚删掉 `Docs\2019\x` 就能顺手清掉兄弟目录
`Docs\Other`）；TTL 10 分钟；仍要求至少三段（`盘符\a\b`）、仍走 `isProtectedPath` /
`isInsideProtectedTree`（`Documents`、`home`、仓库目录都在保护名单里）、仍用
`fs.rmdir` 自己判空。这样「清空壳」能跟着退役走，但**没有**把 `rmdir-empty`
放开成「传任意绝对路径删空目录」。

**顺带修的真 bug。** 从非 Windows PowerShell 会话起的服务，`PATH` 里没有
`System32\WindowsPowerShell\v1.0`，`execFile('powershell.exe')` 直接 `ENOENT`，
所有退役/撤副本全部失败，报错只有一句「回收站调用失败」。现在 `powershellExe()`
先找 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`（再 `Sysnative`），
找不到才回退 PATH。

**测试。** T35（子树口径的 `retireDirs`：3/3 全可退、混一个 hash 不同就退化成 3/4）、
T36（树渲染：目录按钮出现条件、`data-parent-key` 挂载、部分可退只报数）、
`runRetireDir` 三例（分组、失败即停、不可点的行不跟着走）、`rmdirEmptyDirs`
来源白名单一例（刚腾空的自己与报备过的祖先可清，兄弟目录不动）。

**不做（明确）。** 目录级「撤副本」不照此办：同一目录的几份副本可能分散在不同盘，
`offsite` 还要求异地，按目录撤会把隔离打散；那一份仍然逐份撤。

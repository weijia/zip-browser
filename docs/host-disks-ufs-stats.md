# 主机磁盘页的「UFS 快照」统计

## 要解决的问题

`/ufs/` 里的 bundle 每份都在第一行 meta 里记了来源（`source`：卷 ID + 卷内相对路径，或本机绝对路径）和采集时的
统计（`summary`：目录数 / 文件数 / 体积 / 是否读不全）。但「主机磁盘管理」页以前只读
`host-disks.v2.json`、`ufs-nodes/*.json`、`struct/*.json`、`drive-registry` 与 `/api/hostinfo`，
**从不读 `/ufs/`**。结果是：

- 卷行只有清单（struct）那一份「文件数 / 记录总量」，看不出这个卷有没有 UFS 快照、覆盖了多少；
- 磁盘行、主机行、概览卡都没有「副本覆盖」这一维；
- 只在 UFS 里记过、struct 与遥测都没覆盖的卷（盘拔了、换机器了、还没扫描）整行都不出现。

## 数据从哪来

| 字段 | 位置 | 说明 |
| --- | --- | --- |
| `source.kind` | bundle 第一行 meta | `volume` / `local`（旧格式）/ 其它 |
| `source.volumeId` | 同上 | 卷根 `.dir-struct-id` 或卷序列号；`volume` 才有 |
| `source.rel` / `source.path` | 同上 | 卷内相对路径 / 本机绝对路径（仅供展示归属证据） |
| `summary.files` / `summary.dirs` / `summary.size` / `summary.partial` | 同上 | 采集时写好的统计；旧 bundle 可能缺 |

读取只走 `readBundleMeta`（只读文件头 16KB），不 `readBundle` 全量读节点：
几百份 bundle 也不会把页面拖死。`listBundles` 本来就返回整份 meta，所以汇总不需要额外 IO。

## 归属规则（按可信度）

1. `source.kind === 'volume'` 且 `volumeId` 与页面上的卷 ID 相等（大小写不敏感）→ 挂到那条卷；
2. `source.kind === 'local'`（或卷 ID 对不上时）→ 取路径盘符，与本机卷的盘符比 → 挂到那条卷；
3. 都对不上 → 归到「仅在 UFS 记录」的单列卷，容量写「未知」，**不硬塞给别的卷**；
4. 连盘符都取不到（`/vol/...` 这类虚拟路径）→ 计入 `unknown`，页面上写明「N 份没算进任何卷」。

## 页面上的呈现

- **概览卡**：新增「UFS 快照」＝份数，提示「覆盖 N 个卷 · X 文件 · Y 体积 · Z 个卷仅 UFS 有记录」；
  读不到时显示 `—` 并说明原因，不当成 0。
- **卷行**：`UFS 12 份 · 3,214 文件 · 5.6 GB`（有 `partial` 时补一句「有读不全的部分」）；
  详情里再摊开目录数、最近加入时间、记录时的路径、是否 partial。
- **分区行**：分区往往就是那个卷（`C:` 既是逻辑分区也登记成卷），按同一个卷 ID / 盘符对；
  被分区代表的卷不再单列，避免同一块空间算两遍。
- **磁盘行 / 主机卡**：把盘上（或主机上）各分区与卷的 UFS 份数、文件数、体积合计，附在行尾。
- **「所有存储」**：只出现在 UFS 里的卷单列，带「仅 UFS」徽标；容量未知、可钉住、可「指定磁盘」。
- 没有任何快照的行不显示这一维（不留空占位）。

## 代码落点

| 文件 | 作用 |
| --- | --- |
| `web/ufs-volume-stats.js` | `aggregateUfsBundles`（纯函数）、`driveOfPath`、`loadUfsVolumeStats`（读 + 60s 缓存）、`resetUfsVolumeStatsCache` |
| `web/host-disks-page.js` | `ufsBucketOf` / `ufsSummaryText` / `sumUfs` / `ufsOnlyStorageRows`；`hostDisksPageModel({ ufsStats })` 给卷 / 分区 / 磁盘 / 主机 / 存储行挂 `ufs`；`stats.ufs`；`view.ufsOnly` |
| `web/tier-dashboard.js` | `renderHostDisksPage` 里用 `loadUfsVolumeStats(fs, { force })` 读一次并塞进 `hostDisksModelInputs`；失败只记 `notes`，页面照常画 |

缓存口径：`listBundleYears` 的「年份 + 份数」一变就失效；同一份清单 60 秒内复用。
「重新读取」按钮（`force: true`）会跳缓存。

## 明确不做

- 不统计副本落在哪（`/copies/`）：那是另一份账，见 `docs/copies-volume-stats.md`。
- 不读 bundle 的节点行：文件级明细在 `此电脑` 页的快照评估里算，这一页只要「份数 / 覆盖量」。
- 不把 UFS 统计写回 `host-disks` 文档，也不进数据组：它每次都从 `/ufs/` 现算。
- 不统计旧格式 `ufs-*.json` 分片（v1）：那里没有 `summary`，只能数条目；需要时另开一维。
- 不把「仅在 UFS」的卷自动归到某块盘：盘已经不在记录里，归盘由人点「指定磁盘」决定。

## 测试

`tests/host-disks-ufs-stats.test.mjs`（10 项）：路径盘符识别、按卷 / 盘符 / 未知三类汇总、缺 `summary` 的旧 bundle、
卷行与磁盘行合计、按盘符回退、仅 UFS 卷单列与渲染、无 doc 时列卷、摘要文案、`ufsOnlyStorageRows` 去重与别名、
`loadUfsVolumeStats` 读目录与缓存命中。
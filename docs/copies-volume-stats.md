# 主机磁盘页的「副本落盘」统计

## 要解决的问题

副本记录（`/copies/<targetId>/<年>/copies-*.json`）里有目标（副本存在哪）和源（来自哪个卷），
但主机磁盘页以前完全不读 `/copies/`：卷行只有容量与清单统计，看不出「这块盘上存了多少副本」，
网盘行也只有登记容量，看不出实际存了多少份。UFS 快照那一维只回答了「文件从哪来」，没回答「副本落在哪」。

## 数据字段

| 字段 | 归属 | 用途 |
| --- | --- | --- |
| `targetId` = `vol:<volumeId>` | 目标卷 | 「存在本卷的副本」份数 / 体积 / 最近写入 |
| `targetId` = 其它（网盘登记目录名等） | 网盘 | 「存进这个网盘的副本」 |
| `fileKey` = `vol:<volumeId>/<rel>` | 源卷 | 「本卷文件复制出去」的份数（含复制到网盘的） |
| `status` | 两者 | `active` / `skipped` / `linked` 算「在」；`deleted` / `failed` 单独计数、不计体积 |
| `declared` / `snapshotHash` | 声明型 | `linked` 记录没算内容 hash；`snapshotHash` 留快照当时的指纹，供将来核对升级 |
| `size` / `publishedAt` | 两者 | 体积合计与最近时间 |

## 归属规则

- 目标：先看记录里的 `targetId`；老记录缺这个字段时退回分片所在目录名（`safeKey(targetId)`）。
- 网盘：目录名 / 去掉 `net:` 前缀 / 路径最后一段 / 网盘显示名，几种写法依次对，命中即算。
- 源：`fileKey` 以 `vol:` 开头才归卷；本机绝对路径（`C:/...`）这类老记录不猜。
- 一份文件复制到两块盘算两份（符合「副本数」的直觉）。

## 声明型副本（`status: linked`）

「UFS 同名副本」的真实用途是：文件已经单独传到某个网盘 / 落在某个卷上，重算 hash 代价太大，
用户只想把它**绑**成本机文件的副本。`makeCopyRecord()` 硬性要求 `contentHash`，绑不上，
于是加了一层声明型记录：

- `makeDeclaredCopyRecord()`：`contentHash: ''`、`declared: true`、`status: 'linked'`、`verifiedAt: 0`；
  id 不走内容寻址，按 `(fileKey, targetId, remotePath)` 算 `cp_decl_<20位>`，重复绑定自然去重。
- **两个口径分开**：`COPY_COUNT_STATUS = {active, skipped, linked}` 用于统计与展示；
  `COPY_LIVE_STATUS = {active, skipped}` 继续管「上传时要跳过哪些」「删除时算不算」等决策——
  一条没核对过的声明不该影响上传去重或删除判定。
- 统计里计入总份数，但单独给 `linked` / `linkedBytes`：卷行写 `本卷存副本 9 份（含声明 2）`，
  详情另起一行「其中声明副本 2 份（按 UFS 快照 / 指认登记，没核对内容 hash）」。
- 文件徽标 `副本 3 · D:（声明 1）`，`title` 里每条声明都注明「未核对」；文件详情的副本列表
  note 写「声明（UFS 快照，未核对）」。

写入时机：UFS 目录批量挂副本时，`saveUfsCopyRefs()` 写完引用后调 `writeDeclaredUfsCopies()`；
单文件走「+ 副本」弹窗，`manifest-builder` 存好引用后发 `zb:copyref-saved` 事件，`app.js`
再凭刚挑过的快照（`ufsPickCache`）补写——弹窗取消就不会留下没有引用的孤儿记录。

目标卷从 bundle 首行的 `source` 推：`kind: 'volume'` 直接用 `vol:<volumeId>` 与 `source.rel` 作基准目录；
`kind: 'local'` 用本机盘符反查卷；`zip` 源或对不上卷时**只留引用不写账**——宁缺一条，不猜目标。
`fileKey` 同样要能反查卷，反查不到就跳过这一条。

- **概览卡「副本落盘」**：总份数，提示体积、存在几个卷 / 几个网盘、另有几份已删 / 失败；读不到显示 `—`。
- **卷行**：`本卷存副本 12 份 · 3.4 GB`（有声明型时写 `12 份 · 3.4 GB（含声明 3）`）；本卷有文件复制出去时再加 `本卷文件出去 5 份`。
- **详情**：目标与源分开两行，带最近时间；已删 / 失败不进这里。
- **磁盘行 / 主机卡**：盘上 / 机上各卷的「存在」副本合计。
- **网盘行**：`存副本 N 份 · X`，详情里单列「存进这个网盘的副本」。
- 没有副本的行不显示这一维。

## 只在副本账里出现过的卷

副本记录里 `targetId = vol:<id>` 说明「东西确实写到这块盘上了」，但 struct 清单与主机遥测可能都没有它
（盘拔了、换机器了、还没扫描）。这种卷**不能只当成一个数字**——它必须作为一行出现在「所有存储」里：

- 标签带「仅副本」，容量写「未知」（不是 0），可钉住、可「指定磁盘」；
- 详情写清「这条卷的来历：有副本写到这块盘，但清单与遥测都没记到」；
- 概览卡的「副本落盘」提示里带 `N 个卷只有副本记录`。

已经在清单 / 遥测 / UFS 里出现过的卷不会重复列，只加这一种「只有副本记录」的。

## 代码落点

| 文件 | 作用 |
| --- | --- |
| `web/copies-volume-stats.js` | `volumeOfRef`、`aggregateCopyRecords`（纯函数）、`collectVolumeCopyStats`（`readAllCopyRecords` + 归属） |
| `web/host-disks-page.js` | `copiesOf` / `netCopiesOf` / `copySummaryText` / `copyAggText` / `sumCopies` / `copyOnlyStorageRows`；卷 / 分区 / 磁盘 / 主机 / 网盘行挂 `copies`；`stats.copies`；`view.copiesOnly` |
| `web/tier-dashboard.js` | `renderHostDisksPage` 里 `collectVolumeCopyStats(connected, { extraTargets })`，已知卷与网盘目标直接按路径读，不靠目录列举 |
| `web/volume-marker-usage.js` | 修「副本账 N 条」恒为 0：归属改为先看 `fileKey`，再兼容 `bundleId`（`copyBelongsToVolume`） |

## 顺手修的 bug

卷身份标记抽屉的「副本账」原按 `record.bundleId` 归卷，但 `makeCopyRecord()` 生成的记录只有
`fileKey`（`vol:<id>/rel`），没有 `bundleId` → 真实数据上这个数基本恒为 0。现在两种都认；
`bundleBelongsVolume` 保留（旧记录与测试直接用它）。

## 明确不做

- 不把副本数写回 `host-disks` 文档，也不进数据组：每次从 `/copies/` 现算。
- 不校验副本在盘上是否真的还在（那是「此电脑」页的核对 / 校验入口做的事）。
- 不把 `deleted` / `failed` 算进体积，只在概览卡给一个计数。

## 测试

`tests/copies-volume-stats.test.mjs`（6 项）：`vol:` 识别、目标 / 源 / 网盘三份汇总、`deleted` 不计体积、
卷行与磁盘 / 主机合计、网盘行多种目录名对上、缺 `copyStats` 不显示 0、读 `/copies/` 分片。
`tests/ufs-declared-copies.test.mjs`（7 项）：声明型记录的字段与稳定 id、缺字段拒绝、
统计认 `linked` 而事实口径不认、按卷单列 `linked`、卷行「含声明」、文件徽标标「未核对」。
`tests/volume-marker-usage.test.mjs` 增 1 项：只有 `fileKey` 的记录也要归到卷名下。

## 文件详情里的「存在哪块盘」

同一个口径也用在文件详情页的「网络副本」列表：

- 以前 `copy-view.buildDerived` 只保留「能拼出 URL」的副本记录，卷目标（`targetId = vol:<id>`）
  没有 URL，整条被丢掉 → 写到盘上的副本在详情里根本看不到。现在卷目标也会列出来，
  值写 `vol:<id>/<remotePath>`（稳定标识，不编造 `D:\…`），标签写 `卷 D:`。
- `file-copy-ui.copyPlaceOf(value, hostInfo)` 从引用值认出卷 / 盘符（`vol:<id>/…`、`/vol/<id>/…`、
  `D:\…`、`/D/…`），再用 `/api/hostinfo` 的 `volumes`（盘符 → 卷 ID）与 `disks[盘符].serial`
  补出磁盘 SN；`copyPlaceText()` 输出「存在 D: · 盘 SNxxx」，缺 SN 时退回「存在 G: · 卷 <id>」。
- 详情页先按缓存渲染，`/api/hostinfo` 晚到时只补画一次（仍停在同一份文件才重画），不会打断用户。
- UFS 快照引用不写位置行：它是清单快照，不占本机盘。

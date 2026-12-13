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
| `status` | 两者 | `active` / `skipped` 算「在」；`deleted` / `failed` 单独计数、不计体积 |
| `declared` / `source` | 两者 | `declared: true` = 绑定来的副本（远端本来就有，没上传过），页面上只在徽标加个「绑定」 |
| `size` / `publishedAt` | 两者 | 体积合计与最近时间 |

## 归属规则

- 目标：先看记录里的 `targetId`；老记录缺这个字段时退回分片所在目录名（`safeKey(targetId)`）。
- 网盘：目录名 / 去掉 `net:` 前缀 / 路径最后一段 / 网盘显示名，几种写法依次对，命中即算。
- 源：`fileKey` 以 `vol:` 开头才归卷；本机绝对路径（`C:/...`）这类老记录不猜。
- 一份文件复制到两块盘算两份（符合「副本数」的直觉）。

## 绑定的副本（`declared: true`）

「UFS 同名副本」的真实用途是：文件已经单独传到某个网盘 / 落在某个卷上，远端那份没法（也不值得）
再算一遍 hash，用户只想把它**绑**成本机文件的副本。

绑定就是把远端那份认到本地这份头上，所以记录就是一条普通副本记录：

- `makeBoundCopyRecord()` 内部就走 `makeCopyRecord()`：`contentHash` 是本机这份文件的 hash
  （远端跟它同一份内容，所以 hash 一样），`status: 'skipped'`（远端已有、我们没传），
  id 同样是内容寻址 `copyIdFor(fileKey, hash, targetId)`——一份内容只有一行，重复绑定自然去重。
- 只多两个标记：`declared: true`、`source`（`ufs` 快照 / `manual` 手工指认）。没有第二套状态、
  没有第二套统计口径：绑定副本和别的 `skipped` 一样计入份数与体积。
- 展示上只加一个小标记：文件徽标 `副本 3 · D: · 绑定 1`，`title` 里那条写「（绑定）」；
  文件详情副本列表 note 写「绑定（远端已有）」。卷行、概览卡、磁盘页的数字不区分来源。
- hash 来源：快照节点（+UFS 时算过就有）→ 否则现算本地这份文件（`/api/ufs/hash`，只读本地，不碰远端）。
  两样都拿不到就不会有记录——没有 hash 就没有内容身份，宁缺不造。

写入时机：UFS 目录批量挂副本时，`saveUfsCopyRefs()` 写完引用后调 `writeBoundUfsCopies()`；
单文件走「+ 副本」弹窗，`manifest-builder` 存好引用后发 `zb:copyref-saved` 事件，`app.js`
再凭刚挑过的快照（`ufsPickCache`）补写——弹窗取消就不会留下没有引用的孤儿记录。

目标卷从 bundle 首行的 `source` 推：`kind: 'volume'` 直接用 `vol:<volumeId>` 与 `source.rel` 作基准目录；
`kind: 'local'` 用本机盘符反查卷；`zip` 源或对不上卷时**只留引用不写账**——不猜目标。
`fileKey` 同样要能反查卷，反查不到就跳过这一条。

## 页面上的呈现

- **概览卡「副本落盘」**：总份数，提示体积、存在几个卷 / 几个网盘、另有几份已删 / 失败；读不到显示 `—`。
- **卷行**：`本卷存副本 12 份 · 3.4 GB`；本卷有文件复制出去时再加 `本卷文件出去 5 份`。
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
`tests/ufs-bound-copies.test.mjs`（5 项）：绑定记录 = skipped + 内容寻址 id + 标记、重复绑定幂等、
无 hash 拒绝、按卷汇总计入份数、徽标带「绑定 1」。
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

# zip-browser 需求文档（as-built）

版本：0.1.3 ｜ 核对日期：2026-12-06 ｜ 性质：**现状能力清单**，不是待办计划

## 0. 本文与其它文档的关系

| 文档 | 覆盖范围 |
|---|---|
| 本文 | 全部已实现能力的需求口径：谁用、做什么、怎么算做到 |
| `system-requirements.md` | 2026-12-02 的子集口径，只写纳入 / 备份 / 副本 / 双前端一致（对应本文 FR-08、FR-09） |
| `data-model.md` | 数据结构 as-built 权威（字段、路径、样例） |
| `data-model-v2.md` | 数据放置的设计取舍与理由 |
| `device-identity.md` | 主机 / 磁盘 / 卷身份域方案（尚未实现，属未来） |
| `design.md` / `testing.md` | 本文的架构实现侧与验证侧 |

编号约定：本文 FR 编号**重新编排**，不复用 `system-requirements.md` 的 FR-01~05；旧编号在 §7 给出映射。

## 1. 使用者与场景

只有一类使用者：在一台本机（Windows / Android-Termux / Linux / macOS）上浏览磁盘、勾选目录、把结果推到云端的同一个人。系统没有多角色权限模型，也没有多人协同编辑。

三个真实场景：

1. **找东西**：本机几块盘、几千个目录里，按标签 / 体积 / 压缩包内容快速定位。
2. **纳管**：把挑中的目录变成云端可检索的元数据（清单、文件列表、UFS 节点），换台机器也能看到。
3. **备份与查证**：把文件发布到多个网盘，之后任何时刻能回答「这份文件在哪些网盘、哪个路径、什么 hash」。

## 2. 能力总览

| # | 能力 | 入口 | 主要实现 | 状态 |
|---|---|---|---|---|
| FR-01 | 本机磁盘浏览 | 地址栏 / 侧栏目录树 | `server/fs-service.js`、`server/platform.js`、`web/app.js` | 已实现 |
| FR-02 | 归档内浏览与解密 | 双击 zip/7z/rar | `server/archive.js`、`zip-service.js`、`seven-service.js`、`web/zip-writer.js` | 已实现 |
| FR-03 | 标签与书签 | 顶部「标签」「书签」 | `web/tags-sharded.js`、`tag-filter.js`、`annotations-store.js`、`server/tag-rules.js` | 已实现 |
| FR-04 | 目录体积 / 树扫描 | 目录行「统计」 | `server/scan-jobs.js` | 已实现 |
| FR-05 | 网盘登记与配额 | 顶部「网盘信息」 | `web/drive-cache.js`、`drive-quota.js`、`drive-backends.js`、`server/drive-cache.js` | 已实现 |
| FR-06 | 主机 / 磁盘身份 | 顶部「主机磁盘」「导入清单卷」 | `server/hostinfo.js`、`web/device-registry-store.js`、`host-disk-merge.js`、`host-disks-*` | 已实现（含已知债） |
| FR-07 | 目录结构清单 v2 | 顶部「同步收藏」「清单生成」 | `web/manifest-sync.js`、`manifest-builder.js`、`manifest-payload.js`、`server/manifest-scan.js` | 已实现 |
| FR-08 | UFS 虚拟网盘（元数据纳入） | UFS 视图 | `web/ufs-store.js`、`ufs-nodes-reader.js`、`server/ufs-scan.js` | 已实现 |
| FR-09 | 副本发布与定位 | 勾选文件 → 发布 | `web/ufs-public-publisher.js`、`copy-store.js`、`copy-view.js`、`server/ufs-publish.js`、`webdav-upload.js` | 已实现（差一步，见 §6） |
| FR-09.1 | 待发布清单（树形 / 组级与单文件级发布） | UFS 页 → 待发布清单 | `web/ufs-publish-queue.js`、`ufs-public-publisher.js`（`readPublishQueue`/`narrowPlan`/`onlyPairs`）、`web/app.js` | 已实现 |
| FR-09.2 | 发布落点看板 | 待发布清单 → 发布按钮上方 | `web/ufs-publish-queue.js`（`destDirOf`/`buildQueueDestinations`）、`web/app.js`（`publishDestBoardHtml`）、`web/style.css` | 已实现 |
| FR-09.3 | 副本账本一致性与恢复 | `/copies` 账本 + 同步组 | `web/copy-store.js`、`zen-fs-config`（墓碑 / `.mtime` 侧车） | 已实现（恢复流程按此口径） |
| FR-10 | 密码库 | 顶部「密码库」「缺省密码」 | `web/vault.js`、`vault-sync.js`、`server/vault-service.js` | 已实现 |
| FR-11 | 对外访问与鉴权 | 启动参数 | `server/config.js`、`server/access.js`、`server/index.js` | 已实现 |
| FR-12 | 分层存储 | 顶部「分层」 | `web/tier-model.js`、`tier-view.js`、`tier-dashboard.js`、`scripts/tier-plan.mjs` | 只读评估（阶段 0/1） |
| FR-12.1 | 存储总览（主机 / 盘 / 卷 + 空间） | 顶部「分层」→ 存储总览 | `web/tier-model.js`（`buildFleet`）、`tier-view.js`、`tier-dashboard.js`、`server/hostinfo.js` | 已实现（只读） |
| FR-12.2 | 动作清单 + 逐条人工执行 | 顶部「分层」→ 待写动作 | `web/tier-model.js`（`copyActionState`）、`tier-actions.js`、`tier-view.js`、`server/tier-copy.js` | 已实现（单文件复制 + 记账） |
| FR-12.3 | 配置零手写 + 层位界面编辑 | 此电脑 → 分层配置 | `web/tier-actions.js`（`recommendTierDisks`/`buildDraftConfig`/`writeTierConfigSynced`/`tierEditorModel`/`toggleTierDisk`）、`tier-view.js`（`renderConfigHtml`/`configBlocks`）、`tier-dashboard.js`（`renderConfigPage`）、`server/index.js`（`/api/tier/config-template`） | 已实现（独立页，写回并 flush 推送数据同步组） |
| FR-12.4 | 目录级搬运 | 顶部「分层」→ 按目录搬 | `web/tier-model.js`（`groupActions`）、`tier-actions.js`（`runCopyGroup`）、`tier-view.js`（`groupsHtml`）、`server/tier-copy.js`（`copyMany`） | 已实现 |
| FR-12.5 | 规则矩阵界面编辑 | 此电脑 → 分层配置 → 规则矩阵 / 矩阵标签 / 标签取值 | `web/tier-model.js`（`matrixModel`/`unknownCellPolicy`）、`tier-actions.js`（`setTierCellCopies`/`setTierCellKeep`/`addTierLabelValue`/`removeTierLabelValue`/`setTierUnknownCell`/`fillTierMatrix`）、`tier-view.js`（`rulesHtml`/`matrixLegendHtml`/`labelsHtml`）、`tier-dashboard.js` | 已实现 |
    | FR-12.6 | 标签别名（普通标签 → 维度标签） | 此电脑 → 分层配置 → 标签别名 | `web/tier-model.js`（`parseTierTags` 展开别名、`normalizeConfig` 校验 `alias.*`、`resolveSpec` 记 `alias:` 规则路径）、`tier-actions.js`（`setTierAlias`/`removeTierAlias`）、`tier-view.js`、`tier-dashboard.js` | 已实现 |
| FR-12.7 | 主机磁盘管理（只读概览 + 完整面板入口） | 此电脑 → 分层配置 → 层位设置 → 主机磁盘管理 | `web/host-disks-page.js`（`hostDisksPageModel`/`renderHostDisksPageHtml`）、`tier-dashboard.js`（`renderHostDisksPage`）、`host-disks-panel.js`（`openHostDisksPanel`）、`web/app.js`（kind `host-disks`） | 已实现（只读，写操作仍在完整面板） |
| FR-13 | 非本机卷只读浏览 | 侧栏卷树 | `web/volume-tree.js`、`data-group-fs.js` | 已实现 |
| FR-14 | 杂项工具 | 更多菜单 | `server/thumb.js`、`image-viewer.js`、`markdown.js`、`trash-service.js`、`explorer-service.js`、`version.js`、`web/update-checker.js` | 已实现 |
| FR-15 | 卷身份标记（读三级 / 显式写入 / 冲突保护） | 主机磁盘管理 → 所有存储 → 身份标记… | `server/volume-marker.js`、`volume-marker-api.js`、`web/volume-marker-view.js`、`host-disks-page.js` | 已实现（见 §3 FR-15 的已知差距） |
| FR-16 | UFS 下的结构清单入口 | UFS 虚拟网盘 → 结构清单 | `web/ufs-struct-view.js`、`volume-tree.js`、`app.js` | 已实现 |

## 3. 功能需求

### FR-01 本机磁盘浏览（P0）

在浏览器里浏览本机所有盘符（POSIX 下是允许的存储根），支持返回 / 前进 / 地址栏输入 / 侧栏树 / 搜索。

- 一个目录里同时展示子目录、文件、可进入的归档；压缩包在列表里可「进入」，不是下载。
- 列目录要快：WMI 只用来补卷标、DriveType、总容量，结果缓存 5 分钟，过期后台刷新不阻塞（`server/fs-service.js:162-169`）。
- 路径安全：任何写入类接口只接受「本次会话已浏览过的路径」；`/api/fs/allow` 显式登记，之后才可读写（`server/index.js:196`、`server/manifest-scan.js:9`）。
- 跨平台：Windows 用盘符，POSIX 用绝对路径 + 挂载点；判断全部收敛在 `server/platform.js`，前端靠 `window.ZB_HOST.pathStyle` 分流。
- 当前目录可按文件名子串过滤（纯前端显隐，不重建行），过滤结果保留勾选与行内操作，可直接继续 archive / +ufs。

**验收**：冷启动进入「此电脑」不需要等 PowerShell 探测；插 U 盘后该盘当场出现；目录顺序稳定；超长路径与符号链接不卡死。

### FR-02 归档内浏览与解密（P0）

zip 走 `@zip.js/zip.js`，其余（7z / rar / tar.gz 等）走本机 7z 二进制，对前端是同一套 `/api/zip/*` 契约（`server/archive.js:29`）。

- 加密包：先试缺省密码 → 再试密码库里按路径指纹存的密码 → 都不行弹框要密码（`server/vault-service.js:192`、`/api/zip/unlock`）。
- 7z 一律显式传 `-p`（无密码传空串），避免交互式等待把请求挂死（`server/seven-service.js:66-67`）。
- 嵌套归档与封面探测走「临时打开不注册会话」的通道（`server/archive.js:119-120`、`zip-service.js:100`）。
- 归档可以新建 / 写入（`web/zip-writer.js`）。

**验收**：进入加密 zip 只输一次密码即可浏览和取单个文件；密码错误有明确提示而非白屏；关闭归档释放句柄。

### FR-03 标签与书签（P1）

- 标签分命名空间：目录标签、卷标签、网络盘标签各自成片，不互相覆盖（`web/tags-sharded.js`、`tag-filter.js`）。
- 分片形态：`<类别>/<身份>/<年>/[<月>/]tags-<YYYYMMDD-HHMMSS>-<6hex>.json`，每次变更只追加新片，不修改旧片。高频小写入（`file-tags`、`ufs-tags`）新片进 `<年>/<月>/`；`volume-tags`、`net-drive-tags`、`copies` 保持年层。历史片不迁移，读取侧 `listShards` 同时枚举年目录与月目录、结果按片名排序，所以新旧两种形态能自然交错（`web/tags-sharded.js:listShards`）。
- 合并 = 整月封口：`sealPeriod(connected, baseDir, 'YYYY-MM')` 只新写一个 `merged` 片（`{merged:true, period, sealed:[被收编片名]}`），不删任何旧片；只允许封「当前月 - 2」及更早的整月（`isSealablePeriod`，`force` 可越过）。读取侧统一走 `planShards`：某月有封口片就只读它、跳过同月普通片；若同月出现 `sealed` 清单外的普通片（离线端补写），该桶降级全读并记 `anomaly: late-shard`。
- 目录标签两来源：用户手动打的，和按「直接子项名」自动推断的（有 `.git` → git、有 `package.json` → node）。自动标签写 struct 节点，手动标签只写 file-tags（`server/tag-rules.js:1-3`）。
- 书签按主机 + 卷分片存放，跟目录清单共用同一套分片命名。
- 批量打标签：勾选若干文件/目录后，在勾选工具栏输入标签（逗号分隔）一次打给全部选中项；目录与文件共用 `fs:<path>` 键，`hide` 改完立即重列。
- 打标签与 archive 都是「放进 UFS」的入口：对象先在 `/ufs/` 有 bundle（没有就按归档口径建一个），标签同时写到 bundle 根节点；`hide` 是本机显示用标签，不写 UFS。归档时把该对象已有的本地标签一并带进 bundle。移除标签会同步从 bundle 根节点摘掉，bundle 本身保留。

**验收**：给一个目录打标签后，另一台机器连同一数据组能看到；标签筛选结果与树一致；自动标签不覆盖手动标签。

### FR-04 目录体积 / 树扫描（P2）

大目录不靠一个 HTTP 请求扫完：任务在后台跑，前端用 NDJSON 流拿进度，目录记录按批追加到本机缓存。缓存默认落在程序目录的 `scan-cache/`（`ZIPB_SCAN_CACHE` 可改到别处，程序目录不可写时退回用户缓存目录），**不写同步组**（`server/scan-jobs.js:2-10`）。

本机缓存全部是 SQLite，不再有 `.json` / `.jsonl` 散文件：任务快照与目录记录在 `scan-cache/jobs.db`（`server/scan-store.js`），目录级索引在一个卷一个的 `scan-cache/dir-index/<卷>/dir.db`，文件 hash 索引在同目录的 `hash.db`。

**验收**：扫一个十万文件的目录，页面不假死、可中断；中断后已完成部分仍可看。

### FR-05 网盘登记与配额（P1）

- 登记项：后端类型、容量、月度上下行配额与剩余流量，写在数据组根 `/drive-registry.json`（跨机唯一来源），本机 `codes/cached/<后端>-<序号>/info.json` 只是落地副本（`web/drive-cache.js:1-4`）。
- 数据组未连接时明确提示「只保存在本机」，不谎报已同步。
- 每个后端独立编号，条目可原地编辑（目录名不变）、可删除。
- 支持从清单导入的卷：backend 用清单里的 volumeId。

**验收**：登记一个新的 WebDAV 目标后，发布面板立刻可选；配额超限时按账期顺延而不是整体拒绝。

### FR-06 主机与磁盘身份（P1）

- 卷身份 `volumeId`：优先读盘根 `.dir-struct-id`，回退卷序列号，都取不到返回 null，前端回退 `<host>::<盘符>`。本程序**只读，绝不写** `.dir-struct-id`（`server/hostinfo.js:1-9`）。
- 物理盘：`listPhysicalDisks()` 输出 `diskNumber / model / serial / volumeIds[] / letters[]`（`server/hostinfo.js:179-249`）。
- 身份注册表：14 种别名 kind，按 host / disk / volume 分域去重，未知 kind 直接过滤（`web/device-registry-store.js`）。
- 主机磁盘面板：读 RemoteStorage 遥测 → 与本机卷清单归并 → 写回同步组（`web/host-disk-merge.js`、`host-disks-panel.js`）。

**验收**：同一个物理盘的两块分区能被识别为「同一块盘」；识别不出来的必须显式提示待人工分组，不许静默合并。

### FR-07 目录结构清单 v2（P0）

把「勾选了哪些目录」变成云端可读的目录树投影，两套入口共用同一套落盘：

- **同步收藏**（自动线）：收藏即同步，`manifest-sync.js` 监听收藏变化 → `manifest-payload.js` 组装 → 写 `struct/`。
- **清单生成**（手动线）：勾选目录 → `manifest-builder.js` 生成 v2 清单与文件列表 → 可先预览、再「上传到同步组」（`manifest-builder.js:1038/1081`）。

落盘形状：

- `struct/<host>.json`：主机索引（`version:2 / generator / source / generatedAt / mounts[{volumeId,letter,files[]}]`）。
- `struct/<volumeKey>.<时间戳>.json`：卷分片（`children[]` 树，节点带 mtime / fileCount / totalSize / tags）。
- `zip-browser.<host>.<volumeKey>.bookmarks.json`：书签分片，固定名覆盖写。
- 每份 JSON 旁边 13 字节 `.mtime` 伴生文件，供读取侧判新旧。
- `file-list/<volumeKey>/<盘符>/<层级>/files.json`：逐目录文件列表。

算法移植自独立应用 `dir-struct-gen`（`server/manifest-scan.js:4`、`server/tag-rules.js:1`），**主索引不叫 `<host>.json`**，那是 dir-struct-gen 自己的索引，同名会互相覆盖（`web/manifest-payload.js:9`）。

**验收**：勾选一个目录 → 生成 → 另一台机器在卷树里看到同一棵树；重复生成不产生无意义的新分片。

### FR-08 UFS 虚拟网盘（P0，= 旧 FR-01）

把目录「加入 UFS」= 云端有它的元数据，本地原始文件可以不在。

- 一次加入一个目录根，只写一份自包含 `.jsonl`，放 `/ufs/<加入年份>/`：首行根摘要（名称、来源、文件数、总大小、是否部分不可读），后续每行一个扁平节点，用 `rel` 推导父子（`web/ufs-store.js:1-7`）。
- 年份只做物理分桶，不再按文件 mtime 把同一目录拆到多个年份。
- 文件内容 hash 流式 SHA-256，并发固定，NDJSON 一条响应推完（`server/ufs-scan.js:2-7`）。
- UFS 视图支持树浏览、按标签筛、看副本徽标。
- 「archive」等于单个对象单独入 UFS：文件按创建时间落年份目录，目录整棵子树留在一个 bundle、按加入年；入完给根节点打 `archive` 标签（`docs/archive-to-ufs.md`）。

**验收**：新加入一个目录后另一台设备能看到文件列表与 hash；原始文件删掉不影响元数据可读。

### FR-09 副本发布与定位（P0，= 旧 FR-02/03/04/05）

一次发布到所有标记为 `public_target` 的目标，三步：落地本机缓存 → 上传 → 删本地副本。

- 中转：`codes/cached/<目标>/data/public/<年>/<bundleKey>/<相对路径>`；远端：`<登记 url + remotePath>/public/<年>/<bundleKey>/<相对路径>`。
- 同卷硬链接、跨卷复制，逐文件返回，单文件失败不影响整批（`server/ufs-publish.js:1-3`）。
- WebDAV 上传凭据按当前 vault 会话现取，不落盘、不写日志（`server/webdav-upload.js:2`）；按月配额，超出顺延。
- 副本事实源 `/copies/<targetKey>/<年>/copies-*.json`，只追加不改写；`copyId` 由 fileKey + contentHash + targetId 派生。
- 同一远端路径只写一次：内容变了发到新 bundle，旧记录保留、URL 不变。
- hash 与目录链互查：hash → 副本位置扫 `/copies`，hash → 本机目录链扫 `/ufs`；两处 hash 格式不同（UFS 带 `sha256:` 前缀），比较前统一 `normalizeHash()`。
- 显示层与 oneNAV 读同一套字段：文件行副本徽标（目标数 / 状态），点开看远端目录树 + 每条 remotePath / 状态 / 发布时刻 / 现拼 URL；oneNAV 只读，`/copies` 缺失只少徽标不报错。
- 凭据预检：发布前对每个 WebDAV 目标校验「密码库条目存在 + 密码非空 + 账号密码能过服务端认证」（`POST /api/drive/webdav/credential`）；不过就整体停在发布前，返回 `reason:'credential'` + 错误码（`VAULT_ENTRY_MISSING` / `VAULT_ENTRY_EMPTY` / `VAULT_PASSWORD_REJECTED` / `REMOTE_UNREACHABLE`），不进入逐文件循环；界面在清单顶部给出「去设置凭据」入口。

**验收**：一次发布 N 个目标可分别看结果；重新发布相同内容不重复上传；旧 bundle 副本记录与 URL 不变；oneNAV 与 zip-browser 显示一致。

### FR-09.1 待发布清单（P0）

UFS 页要能在发布前先看清「还剩哪些没传、为什么没传」，而不是点一次发布扫全盘。

- 清单完全由本地账本判定，不发远端请求（`web/ufs-public-publisher.js readPublishQueue()`），每行是「一个文件的某个目标」（键 `bundleId|rel|targetId`，`web/ufs-publish-queue.js queueRowKey()`）。
- 行状态五种：`write`（要新写）、`update`（同路径内容变了要覆盖）、`pending-hash`（发布时补算哈希）三种**可发布**；`known`（账上已是同一内容）不进树，只在统计行报「另有 N 条已记账」；`conflict`（同路径已有另一份内容）与 `blocked` 显示但不可发布，并给出理由。
- 树形三级：bundle → 按 `rel` 的真实目录层级逐段展开 → 文件；目录与 bundle 节点带「文件数 · 体积 · 可发布数」。
- 两级发布入口：目录/组节点的「发布这组」一次收该子树下所有可发布行；文件行的「发布」只发这一条。执行侧用 `narrowPlan(plan, only)` 收窄计划、`executePublish` 的 `onlyPairs` 逐对过滤，探测与主循环都只在收窄后的范围里跑。
- 多目标时提供「全部目标 / 各目标」筛选切片，切片同时作用于树与落点看板。
- 只有打了 `public` 标签、且源文件本机可用的文件才进候选；zip 源、旧分片、源不可用分别计入「已跳过」的三个计数。

**验收**：清单里的「可发布 N」与实际执行条数一致；组级发布只动该组；点完发布后该批行从清单消失、变成 `known` 计数。

### FR-09.2 发布落点看板（P1）

- 发布按钮上方显示一块「会写到哪个远端目录」的看板，按目标网盘分组，逐个列出落点目录 `public/<年>/<bundleKey>/`，每个目录带条数与体积（`web/ufs-publish-queue.js buildQueueDestinations()`）。
- 只统计可发布行；`known`/`conflict`/`blocked` 不计入，避免把不会落盘的量算进预期。
- 落点目录只取 `destRel` 的「年 / bundleKey」两段（`destDirOf()`），单文件 bundle 的 `rel` 为空也成立；服务端实际路径前面还要再套一层 `public/`，看板按最终路径显示。
- 每个目标最多列 6 个目录，其余折叠为「还有 N 个目录未列出」。

**验收**：改一次目标筛选，看板随之只剩该目标的目录与条数；看板里的条数之和等于「可发布 N」。

### FR-09.3 副本账本的一致性与恢复（P1）

账本是「这条路径上有一份副本」的事实源，恢复与删除都必须留下能让其它设备认同的证据。

- **目录代际只有一种标准**：`bundleKey = ufsTagKey(bundleId)`（`web/copy-store.js bundleKeyFor()`）。历史那一代 `<base>-<8位内容指纹>` 只为读兼容（`server/ufs-publish.js matchesBundleKey()` 仍认两种形状），**不再新建**，也不整片删除——换过代际的分片记的是另一条远端路径上的副本，删了就查不回来。
- **mtime 侧车**：Gitee 后端把文件 mtime 存在 `<file>.mtime`（`zen-fs-config/src/adapters.ts` 的 `writeFileWithMtime`）。恢复一个分片必须连侧车一起恢复，且值要晚于该路径墓碑的 `deletedAt`——`config-repo.ts isPathRecreatedAfterTombstone()` 用 `mtime > deletedAt + 3000ms` 判「删除后重建」，判不出来那一轮就会再删一次。
- **删除要经运行时**：墓碑由 zen-fs 的删除/写入路径产生与撤销（`clearTombstonesForWrite()`）；在 git 工作区直接删文件不会生成墓碑，持有该文件索引的设备会把它重新创建回来。
- 恢复后核对口径：目标目录分片、记录条数、是否为当前代路径、是否全 `active`，四项对上才算恢复成功。

**验收**：恢复的分片在下一轮同步后仍在，且对应墓碑被撤销；不出现同一条路径在两代目录里各记一份新记录。

### FR-10 密码库（P1）

- KDBX4（kdbxweb + hash-wasm Argon2id），两种模式：server 模式由本机 Node 解密（主密码只发给本机服务，不持久化）；browser 模式在浏览器内加解密（`web/vault.js:1-5`）。
- 库文件放共享配置同步组 `/vault`，随组同步；旧版本在独立组的 `/vault` 启动时一次性迁移。
- 24 小时滑动会话，用过就续期（`server/vault-service.js:22`）。
- 保存 zip 密码按「路径指纹」作 username 覆盖；手工新增账号条目总是新建，绝不覆盖（`vault-service.js:148/159`）；指纹公式前后端必须一致（`:192-193`）。

**验收**：解锁一次后 24 小时内不再问密码；锁屏后会话立即失效；同名条目不会被误覆盖。

### FR-11 对外访问与鉴权（P0）

- 默认只绑回环 `127.0.0.1`；要对局域网开放必须显式设 `ZIP_BROWSER_HOST=0.0.0.0` 或指定网卡 IP（`server/config.js:4-6`）。
- 端口 `PORT`，默认 4173；`ZIP_BROWSER_TOKEN` 用于本机接口鉴权，未设则每次启动随机生成；`ZIP_BROWSER_ACCESS_CODE` 为对外 Basic Auth 口令（`config.js:6-11`）。
- 静态文件走白名单：只暴露根级已知文件名，新增 `web/*.js` 必须同步加白名单（`server/index.js:445`）。
- 第三方浏览器 bundle 走固定映射表，不接受任意路径（`server/index.js:68`）。

**验收**：非白名单路径 404；无 token 的写接口被拒；局域网访问必须带口令。

### FR-12 分层存储（只读评估，P2）

- 5 个 tier：Stage / Hot / Warm / Cold / Archive；Cold 与 Archive 不允许常在线，Archive 额外要求异地。
- 规则链固定顺序 base → ensure → guardrail → validate；guardrail 有 G1（许可证文件必须替换式复制到 Cold 2 份 + Archive 1 份、禁止放在同步盘）、G2（隐私文件加密后增补）。
- 输出：每个文件给出「应放几份、放哪些 tier、缺什么」，`violations` 标违规，`waiting-offline` 标等离机，容量预检超水位给警告。
- 面板只读：不复制、不删除。离线脚本 `scripts/tier-plan.mjs` 用真实数据出报告。

**验收**：给定数据集，评估结果可复算；同一输入两次跑结果一致；面板明确写「只读」。

**边界**：写入器、pending、加密实际执行、事件触发与定时均未实现。"不同物理磁盘上的两份"目前判定不了（见 §6）。

### FR-12.1 存储总览（主机 / 磁盘 / 卷，P1）

看板第一屏是「事实」，不是「评估」，因此不依赖分层配置：

- 主机：本机标「本机」，显示主机名、盘数、卷数、总容量、剩余。
- 磁盘：型号、序列号、占用盘符、整盘容量与已用；本机数据取 `/api/hostinfo` 的 `physicalDisks`，插上新盘立刻可见。
- 卷：盘符、容量、剩余、已用百分比、卷 ID、在线状态、所在盘。
- 已知与未知分开：只有本机的空间才拿得到；远端主机、未挂载卷一律显示「—/未知」，不用 0 冒充。
- 单卷容量 ≥1 PiB 视为虚拟盘占位值（实测本机 `U:` 报 2^50 字节、已用 0）：原样展示并标 ⚠，不计入总容量。

**验收**：无 `tier-config` 时该块照常渲染；总容量只累加可信卷；页面不出现 `NaN` / `undefined`。

### FR-12.2 动作清单与逐条人工执行（P1）

评估算出来的每一条写动作都要能看见、能一条条点着做，不允许「知道该搬但只能手工复制」：

- 清单：`diffSpec` 产出的每个 `write` 动作一行，字段含文件、体积、迁往层、目标盘、加密、已有副本、依据。
- 可执行判定在模型里算好（`copyActionState`），阻塞原因必须写出来，不许静默禁用按钮：
  目标盘不在本机（离线只排队）、需要加密（G2 未实现）、来源是压缩包内条目、缺 `rel`/`source`。
- 执行范围：一条 = 一个文件。落点 `<盘符>:\ufs\<层>\<年>\<bundleKey>\<原相对路径>`；
  只复制不删源；目标已存在则比大小 + `sha256` 一致即跳过（幂等），不一致报冲突且不覆盖。
- 记账：执行成功后写一条 `targetId = vol:<目标卷>`、`status=active`、`remotePath=<落点相对路径>` 的副本记录；
  记不上账必须提示「文件已复制但看板仍显示待写」，不能假装成功。
- 安全：源必须已在本次会话放行（`isPathAllowed`）；`destRoot` 必须绝对路径；`rel` 拒绝 `..`、盘符、空段；最终路径再 `path.relative` 反查越界。

**验收**：清单数字与 `diffSpec` 队列一致；点一条 → 目标盘出现文件且 hash 一致 → 刷新后该条从清单消失；
重复点不会产生第二份；离线盘/加密项显示「不可执行 + 原因」。

### FR-12.3 配置零手写与层位界面编辑（P1）

配置不能靠人照着模板手敲 JSON，也不能只有「去线下改文件」一条路：

- 位置：数据组 fs 的根就是内容根，配置在 `tier/config/tier-config.json`（`web/copy-store.js:TIER_CONFIG_PATH`）；
  带 `app_data/` 前缀的旧路径只当迁移来源读，界面不再拿它当落点提示。
- 生成：缺配置时在「分层配置」页解释「配置里只有两样东西：`tiers[].disks` 盘位 + `ruleEngine` 规则」，给一个「生成草稿配置」按钮：
  服务端 `GET /api/tier/config-template` 返回仓库里的 `configs/tier-config.template.json`（规则只读，不让浏览器凭空造），
  前端 `recommendTierDisks` 按本机物理盘推荐（内置盘 → Stage/Hot，USB → Cold；Warm 与要求异地的 Archive 永远留空），
  `buildDraftConfig` 只替换 `tiers[].disks` 并写 `generated={by,at,notes}`。
- 编辑：`此电脑 → 分层配置`（独立页）里的「层位设置」每层一块，块内把可选卷逐块摆开（宽屏一行多块、窄屏一块一行），
  点一下就写回配置并重新评估，无「保存」按钮。
  可选卷不只本机盘符：`host-disks` 文档里记录过的卷（网盘、别的主机的盘、这次没挂载的盘）同样列出来，
  标成「记录卷」并带上记录时的容量/剩余/主机（`recordedVolumesFromDoc` + `tierEditorModel`）。
  块上方有筛选条：按标签（卷别名 / 卷标 / 类型 / 主机，来自系统记录）收窄，按剩余可用百分比筛档
  （≥50% / 20–50% / <20% / 容量未知），并按剩余百分比或剩余空间排序；筛选只改「看」，不写进配置（`filterEditorOptions`）。
  每块存储显示「剩多少 + 可用百分比」，并按 ≥50% 绿、20–50% 黄、<20% 红、未知灰上色（`freeBand`）。
  只改 `tiers[].disks`，`ruleEngine`/`mediaTrust`/`watermark` 一概不动。
  层位、规则矩阵、矩阵标签、标签取值、标签别名五块同在这一页：它们都改配置，凑在一起才不会改一行等整页重扫；
  看板只留「N 层 · N 格 · 取值 N · 别名 N」摘要与入口。
- 同步：每次保存都走 `writeTierConfigSynced`：写进组（`tier/config/tier-config.json`）后 `flush()` 推远端，最多等 8 秒。
  页面把「已写进本机副本」和「已推送」分开说：后端离线时明确显示「还没推送（原因）」，不会让人误以为别的设备已经生效。
- 选盘的单位是「一块存储」，不是一个盘符：选项上显示 `名字`（`D:`，没盘符的写 `存储 <卷 ID 前 8 位>`）+
  `类型 · 剩余`（`内置盘 / USB 盘 / 本地卷 / 网盘 / 挂载`），层上当前没挂卷时写「未设置」，不拿盘符占位。
- 可选卷的取舍：剩余 <1 GiB 的卷仍列出但按钮置灰并说明原因（本机 `K:`）；容量报成 ≥1 PiB 的占位值盘
  （本机 `U:`、以及 FUSE/rclone 这类网盘挂载）同样列出并标「不参与选盘」，但不可选——拿假容量算水位会算出荒唐结果；
  拿不到容量的卷不拦，悬停说明。
- 配置里挂的卷不在本机时，显示「存储 <卷 ID 前 8 位>」并标「网盘 / 挂载 · 本机没枚举到」，不假装在线、不拼成 `<卷 ID>:`。

**验收**：新机缺配置 → 点一次按钮得到可评估的配置（盘位与本机物理盘一致，规则与模板逐字节相同）；
页面上点「J:」挂到 Cold → 配置里 `tiers[Cold].disks` 出现该卷 → 待写清单随目标盘变化；再点一次摘掉 → 恢复原状。

### FR-12.4 目录级搬运（P1）

标签是打在节点上的（目录、甚至整棵树 `rel:""`），人想事情的单位也是目录，所以「动作清单」不能只给逐文件：

- 判定仍按文件：`resolveSpec` / `diffSpec` 的单位不变，一个目录里可能既有该去 Hot 又有该去 Cold 的。
- 呈现按目录：`groupActions(queue)` 把「同源卷 + 同目录 + 同目标层 + 同目标盘」的文件收成一组
  （真实数据 1513 个文件收成 30 组），组行显示目录、文件数、合计体积、目标层与盘。
- 组内混有不可执行项（加密、离线盘）时不整组拒绝：可执行的先走，被扣下的计数写在行内，仍留在逐文件明细里。
- 执行 `runCopyGroup`：一次 `POST /api/fs/allow` 放行整个源目录（不是每个文件一次）→
  一次 `POST /api/tier/copy-batch` 搬一批 → 服务端 `copyMany` 逐文件仍走 `copyInto`（hash/越界/幂等不变），
  遇第一个失败即停并回传停点 → 客户端把成功的**逐文件**记一条副本记录，一次落盘。
- 不删源：目录搬完源目录原样保留，删源是另一个动作。

**验收**：点「搬这个目录」→ 目标盘出现整棵子树且 hash 一致 → 这组从清单消失、单文件明细同步消失；
重跑返回 `exists` 不重复占空间；中途失败时提示「已到位 M/N，停在某文件——原因」，其余不动。

### FR-12.7 主机磁盘管理页（只读概览，P2）

弹窗只在「要改东西」时才该打开；「这台机器有几块盘、每块还剩多少、哪个卷叫什么」是每天都会问一遍的事，
所以单独一页（`kind: 'host-disks'`，入口在 `分层配置 → 层位设置`，面包屑 `此电脑 / 分层配置 / 主机磁盘管理`）：

- 数据源与层位设置同一份：`host-disks/host-disks.v2.json`（先 `loadHostDisksDoc`，退本机缓存并说明）；
  `/api/hostinfo` 只用来给卷打「本机」标记，取不到不影响页面。
- 九块，每块都能收起、并记住上次收没收起（`localStorage` 的 `zb:host-disks-fold`，只属于这台机器，
  不进数据组）：概览（主机 / 磁盘 / 卷 / 别名 / 网盘计数 + 来源与读取时间）、所有存储（卷 / 分区 / 网盘一张清单）、
  磁盘（一块物理盘一张卡，以 SN 为标题，见下）、主机（一台主机一张卡，卡内按磁盘分组，分区与卷各占一行，
  写「名字 + 盘符 / 剩多少 · 总共 / 来历」）、网盘、卷别名与分区别名、按树看（入口，见下）、
  读到的 JSON 文件（本次实际读了哪几份）、记录从哪来（路径与「只读」说明）。
- 「所有存储」顶部有过滤条：一个按名字的输入框（认显示名、盘符、卷 ID、主机、所属盘 SN / 型号，也认标签文字），
  一个按标签的下拉（选项就是当前行上的标签），加「清空」和「显示 N / N」计数；只显隐行、不改数据、不重读遥测，
  过滤条件留在本次会话里。没有匹配时给一句提示，不显示空白。
- 「所有存储」里网盘与卷对等：同一张清单、同一种行，用「卷 / 分区 / 网盘」标来源，按名称排序；
  网盘行写容量与剩余百分比，登记里填了上传 / 下载配额（`upQuota`/`downQuota`/`upRemaining`/`downRemaining`/
  `quotaResetDay`）就把「上传 10 GB/月 · 下载 30 GB/月 · 每月 1 日重算」照原文写出来，不折算。
- 「主机磁盘」只有一个入口：这一页。原来单开的「主机磁盘（数据组）」目录树并进来，作为页内「按树看」一块
  （`data-action="hd-open-tree"` → `kind: 'hd'`，面包屑 `此电脑 / 主机磁盘管理 / 按树看`）；
  此电脑首屏的卡片与侧栏那一项都撤掉，避免两个只读入口看同一份记录、名字还都叫「主机磁盘」。
  树仍按数据组里的 `host/… → disk/… → volume/…` 逐层点，卷里的目录结构与文件列表照旧只读浏览。
- 网盘也在这一页：网盘没有盘符、不在 host-disks 文档里，来自「网盘信息登记」（`/drive-registry.json`，
  由 `/api/drives` 的 `networkDrives` 带回）。每张卡写名称、后端 `#seq`、总容量 / 剩余（手填原文）、剩余百分比、
  目录与来源主机；容量文本认不出来就不给百分比（`parseQuotaSize` 返回 null，不写成 0%）。卡片上的「编辑」走原来的
  网盘信息弹窗（`data-action="net-drive-edit"`），只列「此电脑」里可见的登记，隐藏的仍在登记清单里。
  网盘清单与 host-disks 记录互不依赖：记录没读到，网盘照样显示。
- 同一块空间只画一次：`logicalDisks` 与 `volumes` 常指向同一个盘符（`C:`），分区优先，被分区占掉的卷不再单列
  （分区的别名取分区别名，没有就用同一盘符那条卷的别名）。
- 「磁盘」单独成一块（在「所有存储」之后、主机卡片之前，可折叠、记住开合）：一块物理盘一张卡，
  主标题是 SN（没有 SN 才退型号 / 盘 ID），说明行写型号、主机、盘上分区合计容量与剩余、分区数 / 卷数、温度与 SMART。
  盘身份只认 SN / 盘 ID，**不认盘符**——`host-disks.v2.json` 里的 `drive` 是卷 / 分区的挂载盘符（`C:`、`Z:`），
  一块盘挂多个卷就会有多个 `drive`，换盘符也不该把盘拆成另一块。点卡展开详情：SN、盘 ID、设备 ID、所属主机、
  分区合计容量 / 剩余、分区数 / 已登记卷数、SMART 报的盘容量、接口、介质、健康、温度，以及这块盘的来源文件。
  磁盘和卷、分区、网盘一样能就地打标签 / 写笔记（同一份 `host-disks/storage-meta.json`，key 用 `disk:<SN>`；
  没有 SN 才退盘 ID / 设备 ID），标签与笔记显示在盘卡上，「＋标签 / 笔记」就地编辑。
- 没有对应磁盘的卷（不是网盘、也没被分区覆盖）可以在「所有存储」行上「＋指定磁盘」：归到已有磁盘，或
  磁盘列表里也没记录时手建一块（SN 必填，型号 / 主机选填）。已归好的卷可以「改磁盘 / 解除」。
  只有下拉选到「新建一块盘」才展开手填字段；直接往 SN 框里填字、下拉没动，也按新建算，不会被当成空选择解绑。
  指定存在数据组 `host-disks/volume-disk-map.json`（本机副本兜底），key 是 `vol:<volumeId>`，只记录盘身份
  （SN / 盘 ID / 设备 ID），不改遥测、不改 `host-disks.v2.json`；手建盘在「磁盘」块里标「手建」，来源写这份文件。
  归好之后卷并进那块盘（分区数 / 卷数 / 合计容量都会算上），不再出现在「未归属的卷」里。
- 剩余可用按 ≥50% 绿、20–50% 黄、<20% 红、容量未知灰上色，与层位设置同一套口径（`freeBand`）。
- 写操作一份都不复制：识别 SN 映射、改卷/分区别名、写回组都在原面板里做；页面顶部「打开完整面板」等于点顶栏那个入口
  （`openHostDisksPanel` 走同一个按钮，不另建一套打开逻辑）。
- 打开这一页就读一次设备上报：RemoteStorage 账户根下 `ufs-nodes/*.json`（CPP daemon / home_cloud 上报的
  主机明细与 SMART 盘记录），现场 `normalize → merge → build` 成与写回同一份文档结构，只用于显示，
  **不写回数据组**。读不到（没连组 / 没 RS 凭据 / 网络失败）才退数据组里的 `host-disks.v2.json`，再退本机缓存；
  概览会写明「设备上报（实时归并）· 读到几点」和读了几份，降级时把原因写进「这份记录从哪来」。
  点「重新读取」跳过 ufs 读取的 2 分钟缓存重新拉一遍。目录树仍按数据组文档走，不跟实时归并变。
- 卷 / 分区 / 网盘的行都能点开详情（同页展开，不弹窗）：数据来源要**指名到文件**，不按整页来源一刀切——
  分区写它那台主机的 `ufs-nodes/<uuid>_disks.json`，卷写清单分片 `struct/<volumeId>.json`（有遥测来源时再并上
  对应的 `ufs-nodes/*.json`），网盘写 `/drive-registry.json`。另列「读到的 JSON 文件」一块：这次实际读过的
  `ufs-nodes/*.json`（带主机 / 类型）、`struct/*.json`、以及标签笔记的 `host-disks/storage-meta.json`。
  实时归并时 `generatedAt` 就是读到的时间，不能当上报时间，记录自身没写就显示「记录里没写」。
  再把这条记录里的字段逐个列出来（认得出的用中文名，
  对象拍平成 `k=v`，时间字段换成可读时间）；行上另补所属主机、所在磁盘 SN / 型号 / 健康 / 温度。
  再点一次收起，每次打开都是当前记录，不做跨次记忆。
- 「所有存储」每一行都能打标签、写一句笔记（就地展开输入，不弹窗）：标签用空格 / 逗号 / 顿号分隔，最多 8 个、
  每个 16 字；笔记最多 200 字。存在数据同步组的 `host-disks/storage-meta.json`（本机再留一份副本），
  按稳定 key 挂到存储上——卷用 `vol:<volumeId>`、分区用 `part:<主机>/<磁盘SN>/<盘符>`、网盘用 `net:<登记目录>`；
  重新归并遥测、写回 v2 都不会冲掉。组没连上时先存本机并提示，连上后补写。
  另外两本标签账要互相看得见：主机磁盘页读网盘标签与卷标签分片（`tags-sharded`）里的标签合并显示
  （`public_target` 单独着色，不改写回 storage-meta）；此电脑的磁盘卡读 `storage-meta`，把主机磁盘页打的标签
  以只读 chip 显示出来，笔记放 chip 的悬浮提示，同一份文件同一套 key，不另存一份。
- 宽屏按 360px 一列自动铺满（一台主机一张卡），窄屏一列；网盘卡 300px 一列；行内装不下就省略号，不藏「剩多少」。

**验收**：进这一页 → 读到设备上报就直接显示实时归并的主机 / 盘 / 卷（概览标「设备上报 · 实时归并」），
没凭据 / 没连组时退回数据组记录或本机缓存并写明原因；网盘数与「网盘信息」一致、容量与百分比能对上；
点「打开完整面板」→ 原管理窗口打开；点网盘卡「编辑」→ 网盘信息弹窗打开；点「重新读取」→ 读到刷新的记录；
点「打开目录树」→ 进到按树看（面包屑带「主机磁盘管理」），此电脑首屏与侧栏不再出现第二个「主机磁盘」入口；
点任一行 → 同页展开详情（来源 / 上报时间 / 全部字段 / 所属主机与所在磁盘），再点收起，行与行之间互不影响；
没连组时明确写「读的是本机缓存 / 都没有」，不留白屏。

### FR-13 非本机卷只读浏览（P1）

不在本机的卷，从数据组读：

- `/struct` 的主机索引 + 卷分片合成一棵树（同 volumeId 多分片取并集，文件属性按 updatedAt 取新）。
- `/file-list/<volumeKey>/<盘符>/<层级>/files.json` 提供逐目录文件列表（`web/volume-tree.js:1-9`）。
- 读取统一走 `web/data-group-fs.js` 的解码小工具，避免后端返回 string / Uint8Array / Blob 差异导致「解析失败」。

**验收**：清空本机缓存后仍能浏览远端卷的目录树与文件列表；后端返回类型不同也不报错。

### FR-14 杂项工具（P2）

- 缩略图与归档封面（`server/thumb.js`，`sharp` 可选，装不上退占位图，主流程不受影响）。
- 图片查看器、Markdown 预览（独立内嵌样式与 CSP，不依赖主页面）。
- 回收站删除（系统目录整棵子树禁删，用户目录只禁删目录本身，里面的文件可删）；磁盘没有回收站（U 盘/网络盘/光驱/exFAT）时先拦下并说明原因，用户确认后才走永久删除。
- 在资源管理器中打开（只调系统外壳，绝不拼 shell 命令行，路径必须已浏览过）。
- 版本指纹与更新提示（`server/version.js` 只把参与文件算进指纹，避免自引用循环；`web/update-checker.js` 轮询）。

### FR-15 卷身份标记（P1）

- 读：卷身份按 `<盘根>/.dir-struct-id` → `<盘根>/codes/.dir-struct-id` → `<盘根>/archive/.dir-struct-id` 顺序找，命中第一个即用；后两处只在目录已存在时查。都没有才回退卷序列号，再回退 `主机::盘符`。`GET /api/hostinfo` 的 `volumes` 与 `volumeSources`（`marker:root|codes|archive|serial`）就是这个结果，读路径永不补写。
- 写：`POST /api/volume-marker`，`action` 为 `create` / `restore` / `delete`，必须 `confirm:true`；`restore` 只按已知旧值回写，不生成新值。写入顺序与读取一致，盘根写不进才降级 `codes`、`archive`，三处都写不进就不写。每次动作追加审计 `LOCALAPPDATA/zip-browser/volume-marker-log.jsonl`。
- 冲突保护：写入值已被本机另一块盘解析到时 409（两块盘同身份会让副本账、层位份数、退役判断一起算错）。
- 界面：主机磁盘管理页「所有存储」里本机卷行显示「身份：盘根标记 / codes 子目录标记 / archive 子目录标记 / 卷序列号」，并提供「身份标记…」抽屉——列出候选位置、归属、**名下记录**（标签条数 / 清单分片数 / 副本账条数）与占用，让人选新建 / 用已有 ID / 沿用当前身份。
- 名下记录由 `web/volume-marker-usage.js` 在抽屉打开后异步统计（数据同步组 `fp.readdir` / `fp.readFile`）：`file-tags/<volumeId>` replay 后按 rel 计数、`struct/<volumeId>.<epoch>.json` 计数、`copies/*` 里 `bundleId` 以 `vol:<volumeId>/` 开头的记录计数。三类各自 try，读不到的那类把原因写进单元格，不返回 0 冒充「没有」。
- 规则文档：`my-data/docs/formats/dir-struct-manifest-format.md`「磁盘稳定身份」「标记位置」「什么时候写」「怎么让用户选」。

#### FR-15 已知差距

- 生成器侧（`FluentOS-On-Web/dir-struct-gen/serve.js`）仍是「列盘即写」，与本文「三查 + 显式确认」不一致；源码不在本机，需在那边改。

### FR-16 UFS 下的结构清单入口（P1）

`/ufs` 有两类来源，语义不同，并列而不合并：

- **年份 bundle**：用户点「+ufs」或归档产生的一次性快照，带标签、参与发布与副本账（不可变）。
- **结构清单**（`/ufs/struct`）：数据组 `struct/` 里每块盘的目录清单，同一卷的多份分片按规则合并，一直更新。

实现：

- `/ufs` 根页在年份目录之上多一行「结构清单」，副标题给「N 块卷 · 最近生成 … · 未挂索引的分片数」。
- `/ufs/struct` 列出卷：`盘符 · volumeId`、分片数、来源主机、最近生成时间、是否本机挂载、被多少 bundle 引用。卷清单只读主机索引（`mounts[].files`），不逐份解析整棵树（`web/volume-tree.js` `listStructVolumes` / `structVolumeIndex`）。索引里的 `letter` 只有是单个盘符（`C`、`c:`）时才当盘符拼进标题；网盘卷常写成 `/BAIDU-130:` 这类挂载标识，原值放副标题的「挂载标识 …」，不冒充盘符。
- `/ufs/struct/<volumeId>/<rel>` 复用 `describeTreePath`（`web/host-disks-browser.js`）的合并结果与措辞，只把外壳换成 UFS 面包屑；目录行继续在 `/ufs` 内下钻，另给「在磁盘管理里看」跳到 `/tree/...`。
- 只读：文件行是占位（体积来自 `file-list`，没导出就只显示名字），点不开内容；不提供发布/下载动作。
- 合并口径补齐到文档规则：5 分钟容差内按 `part.id` 兜底、统计值取「子树值」与「可见子项之和」较大者（`mergeStructTrees` / `finalizeCounts`）。
- 列表与卷树缓存 60 秒 / 5 分钟，「重新读取」按钮走 `invalidateVolumeTree()` 绕开缓存。

**验收**：数据组里有 struct 时 `/ufs` 根能看到「结构清单」，点进去能按卷浏览目录与文件占位；未连接数据组时给原因而不是 0 块卷；同一卷的多份分片在 UFS 与「磁盘管理 → 只读结构」两处显示一致。

## 4. 非功能需求

- **幂等**：相同内容 hash + 相同目标 + 相同远端路径，不重复上传、不重复记账；清单重复生成不产生无意义分片。
- **安全边界**：读写都限「已浏览路径 + 已登记目标」；凭据只从 vault 会话现取，不落盘不进日志；主密码不写配置组。
- **性能**：列目录无 WMI 阻塞；大目录扫描不占请求；hash 计算并发固定。
- **可靠**：副本记录串行写、失败可见；发布历史只追加，失败也留片；单文件失败不影响整批。
- **跨平台**：Windows / Android-Termux / Linux / macOS 同一套接口，差异收敛在 `server/platform.js`。
- **易用**：进度可见，确认操作用页面内弹窗，不用浏览器原生 confirm。

## 5. 明确不做

- 不做多用户 / 角色权限；能发布到哪个目标由数据组该目标的 `public_target` 标签决定。
- 不做网盘文件内容的本地镜像缓存（`codes/cached` 只存信息与发布中转）。
- 不改 iot 或其它项目的存储结构。
- 不让投影类数据（struct / file-list / copies）反写回业务事实。

## 6. 已知差距

| 需求 | 差距 |
|---|---|
| FR-09 | 上传成功后删除本地中转副本 **未实现**，同一份文件长期占两份空间 |
| FR-09 | 单文件 bundle 的 `destRel` 只拼到目录（`2026/<bundleKey>/`）缺文件名，服务端 `validateDestRel` 判 `parts.length<3` 直接 400；目前只能靠清单标 `blocked` 挡住，`buildDestRel()` 补文件名未做（实例：`D:\apps\微信输入法_3.2.0.apk`，29 个 apk / 约 1505 MB 卡在这条） |
| FR-09 | 归档不幂等：`archiveOne()` 无条件 `writeUfsBundle()`、`listBundles()` 不按 id 去重，重复归档会多出同 id 的 bundle（现实例：40 个 bundle 只有 34 个唯一 id） |
| FR-09.3 | WebDav 远端旧代目录 `public/2026/vol_BEDE-7CA6_codes_AllBackup-…-00f9cf52/` 里 12-06 那批 100 个文件（451 MB）与当前代 100/100 同大小重合，属纯重复，远端目录尚未清（清理不能靠删账本） |
| FR-09 | FR-04 的「目录链 hash」（目录本身算 hash）未定义、未实现；hash 反查只有读时现算，无落盘索引与专用界面 |
| FR-12 | 写入器只做到「单文件复制 + 记账」：无批量、无删源、无加密执行、无事件与定时；跨机搬运也要等目标机在线再点 |
| FR-12 | 「两份必须在不同物理磁盘」判定不了：`sameVolume()` 只比盘符根，tier 身份只有 volumeId，物理盘信息有采集但没进注册表也没被 tier 读 |
| FR-06 | `host-disks.v2.json` 的 `telemetry.diskId` 填的是卷 ID；`sanitizeRegistry` 会丢掉 `\\.\PHYSICALDRIVEn` 这种 kind；主机 key 优先级在 `host-disks-browser.js:383` 与 `host-disk-merge.js:581` 不一致 |
| FR-12 | unknown 卷当前策略未落配置：应为「不当作独立域（fail-closed）+ 提示用户人工分组」 |
| FR-07 | 同步收藏的幂等修复（`payloadSignature` 抹掉 generatedAt/revision，revision 只在真正落盘后推进）仍在 stash 未提交 |

## 7. 旧编号映射

| 旧 `system-requirements.md` | 本文 |
|---|---|
| FR-01 元数据纳入 | FR-08 |
| FR-02 备份到多网盘 | FR-09 |
| FR-03 查询副本位置 | FR-09 |
| FR-04 hash 与目录链 | FR-09 |
| FR-05 双前端同数据 | FR-09 的一条验收 |
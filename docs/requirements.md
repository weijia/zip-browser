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
| FR-10 | 密码库 | 顶部「密码库」「缺省密码」 | `web/vault.js`、`vault-sync.js`、`server/vault-service.js` | 已实现 |
| FR-11 | 对外访问与鉴权 | 启动参数 | `server/config.js`、`server/access.js`、`server/index.js` | 已实现 |
| FR-12 | 分层存储 | 顶部「分层」 | `web/tier-model.js`、`tier-view.js`、`tier-dashboard.js`、`scripts/tier-plan.mjs` | 只读评估（阶段 0/1） |
| FR-12.1 | 存储总览（主机 / 盘 / 卷 + 空间） | 顶部「分层」→ 存储总览 | `web/tier-model.js`（`buildFleet`）、`tier-view.js`、`tier-dashboard.js`、`server/hostinfo.js` | 已实现（只读） |
| FR-12.2 | 动作清单 + 逐条人工执行 | 顶部「分层」→ 待写动作 | `web/tier-model.js`（`copyActionState`）、`tier-actions.js`、`tier-view.js`、`server/tier-copy.js` | 已实现（单文件复制 + 记账） |
| FR-12.3 | 配置零手写 + 层位界面编辑 | 顶部「分层」→ 缺配置引导 / 层位设置 | `web/tier-actions.js`（`recommendTierDisks`/`buildDraftConfig`/`writeTierConfig`/`tierEditorModel`/`toggleTierDisk`）、`tier-view.js`、`tier-dashboard.js`、`server/index.js`（`/api/tier/config-template`） | 已实现 |
| FR-12.4 | 目录级搬运 | 顶部「分层」→ 按目录搬 | `web/tier-model.js`（`groupActions`）、`tier-actions.js`（`runCopyGroup`）、`tier-view.js`（`groupsHtml`）、`server/tier-copy.js`（`copyMany`） | 已实现 |
| FR-12.5 | 规则矩阵界面编辑 | 顶部「分层」→ 规则矩阵 / 标签取值 | `web/tier-model.js`（`matrixModel`/`unknownCellPolicy`）、`tier-actions.js`（`setTierCellCopies`/`setTierCellKeep`/`addTierLabelValue`/`removeTierLabelValue`/`setTierUnknownCell`/`fillTierMatrix`）、`tier-view.js`（`rulesHtml`）、`tier-dashboard.js` | 已实现 |
    | FR-12.6 | 标签别名（普通标签 → 维度标签） | 顶部「分层」→ 标签别名 | `web/tier-model.js`（`parseTierTags` 展开别名、`normalizeConfig` 校验 `alias.*`、`resolveSpec` 记 `alias:` 规则路径）、`tier-actions.js`（`setTierAlias`/`removeTierAlias`）、`tier-view.js`、`tier-dashboard.js` | 已实现 |
| FR-13 | 非本机卷只读浏览 | 侧栏卷树 | `web/volume-tree.js`、`data-group-fs.js` | 已实现 |
| FR-14 | 杂项工具 | 更多菜单 | `server/thumb.js`、`image-viewer.js`、`markdown.js`、`trash-service.js`、`explorer-service.js`、`version.js`、`web/update-checker.js` | 已实现 |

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

**验收**：一次发布 N 个目标可分别看结果；重新发布相同内容不重复上传；旧 bundle 副本记录与 URL 不变；oneNAV 与 zip-browser 显示一致。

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
- 生成：缺配置时页面解释「配置里只有两样东西：`tiers[].disks` 盘位 + `ruleEngine` 规则」，给一个「生成草稿配置」按钮：
  服务端 `GET /api/tier/config-template` 返回仓库里的 `configs/tier-config.template.json`（规则只读，不让浏览器凭空造），
  前端 `recommendTierDisks` 按本机物理盘推荐（内置盘 → Stage/Hot，USB → Cold；Warm 与要求异地的 Archive 永远留空），
  `buildDraftConfig` 只替换 `tiers[].disks` 并写 `generated={by,at,notes}`。
- 编辑：看板底部「层位设置」按层一行，列出可选卷，点一下就写回配置并重新评估，无「保存」按钮。
  只改 `tiers[].disks`，`ruleEngine`/`mediaTrust`/`watermark` 一概不动。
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
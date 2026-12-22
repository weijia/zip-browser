# zip-browser 设计文档（as-built）

版本：0.1.3 ｜ 核对日期：2026-12-06 ｜ 配套：`requirements.md`（做什么）、`data-model.md`（字段权威）

## 1. 总体形状

三层：浏览器页面（无构建、原生 ESM）→ 本机 Node 服务（唯一能碰本地文件的进程）→ zen-fs-config 数据组（跨机共享的云端文档）。

```
┌──────────────────────────────────────────────┐
│ 浏览器  web/*.js（42 个 ESM 模块，无打包）      │
│  列表/树/标签/清单/发布/密码库/分层 全部在这里    │
└───────────────┬──────────────────────────────┘
                │ 同源 fetch + X-Local-Token
┌───────────────▼──────────────────────────────┐
│ 本机 Node  server/index.js（27 个模块）        │
│  唯一能读盘、能起 7z、能算 hash、能上传的进程     │
└───────────────┬──────────────────────────────┘
                │ zen-fs-config repo（浏览器侧直连）
┌───────────────▼──────────────────────────────┐
│ 数据同步组（appId=dir-struct-gen）             │
│  /struct /file-list /ufs /copies /tags         │
│  /host-disks /device-registry                  │
│  （/selection.json 已退役，草稿只存本机）        │
└──────────────────────────────────────────────┘
```

关键约束：数据组由**浏览器**连（不是 server），所以 server 不持有任何云端凭据；server 只做「本机事实 + 重活」。这条约束决定了几乎所有模块的边界。

## 2. 模块清单

> 副本 / UFS / 卷身份的**领域动作层**与**按类型的存储接口**（`shared/*`，浏览器与 Node 共用）目前仍是设计稿，未实现；对象字段、接口形状、两种后端映射与迁移顺序见 `module-design.md`（v3）。本节描述的是 as-built，数据格式与落点不变。

### 2.1 壳层与状态

| 模块 | 职责 |
|---|---|
| `web/app.js` | 路由与视图分派、顶部按钮绑定、左树与列表协调、各 store 的 init 时序 |
| `web/location.js` | 位置快照（盘符 / 归档内 / 卷树 / 分层），地址栏与后退前进的依据 |
| `web/index.html` | 全部 DOM 骨架与弹窗；顶部按钮即入口清单（14 个能力入口 + 更多菜单） |

### 2.2 本机浏览

| 模块 | 职责 |
|---|---|
| `server/fs-service.js` | 列目录、盘符枚举、目录自动标签探测、WMI 元数据 5 分钟缓存 |
| `server/platform.js` | Windows 盘符 vs POSIX 绝对路径；路径合法性与拼接的唯一判断点 |
| `server/mime.js` | 扩展名 → 类型 → 处理引擎（zip / 7z / 直出） |
| `server/content.js` / `image-viewer.js` / `markdown.js` | 单文件内容响应、图片查看器外壳、Markdown 渲染 |
| `server/thumb.js` | 缩略图与归档封面；`sharp` 可选，缺模块退占位图 |
| `server/explorer-service.js` | 调起系统资源管理器；只调外壳、不拼命令行 |
| `server/trash-service.js` | 删除到回收站；系统目录整棵禁删；没有回收站的卷先拦下、用户确认后才永久删除 |

### 2.3 归档

| 模块 | 职责 |
|---|---|
| `server/archive.js` | 会话统一分发：同一套 `/api/zip/*` 按引擎路由到 zip.js 或 7z；另提供「临时打开不注册会话」给封面与嵌套探测 |
| `server/zip-service.js` | zip.js 引擎适配、会话表、临时打开 |
| `server/seven-service.js` | 7z 二进制定位（7z → 7za → 7zr）、`-slt` 输出解析、始终显式 `-p` |
| `server/archive-flags.js` | 识别 7z AES-256 coder，判断「加密」而不必真解压 |
| `web/zip-writer.js` | 前端新建 / 写入归档 |

### 2.4 标签与书签

| 模块 | 职责 |
|---|---|
| `web/tags/` | 标签机制库：路径 / 稳定键 / 作用域绑定 / 读写门面；命名空间仍分开。完整定义见 `docs/tags.md` |
| `web/tags-sharded.js` | 标签分片读写引擎（目录 / 卷 / 网络盘各自命名空间）；路径函数委托 `web/tags/paths.js` |
| `web/tag-filter.js` | 按标签筛选与计数 |
| `web/tag-row-target.js` | 标签视图子行的定位信息（`vol:` 卷键 ↔ 本机路径、父目录计算），纯函数 |
| `web/annotations-store.js` / `annotations-ui.js` | 书签与标注的存取与面板（`/annotations`） |
| `server/tag-rules.js` | 目录自动标签规则表（移植 dir-struct-gen，同口径） |
| `web/text-selection-guard.js` | 防止拖选文本触发误操作 |

### 2.5 扫描与长任务

| 模块 | 职责 |
|---|---|
| `server/scan-jobs.js` | 目录体积/树扫描任务，NDJSON 进度流，结果写本机缓存（不进同步组） |
| `server/index-service.js` | 按「缓存目录 + 卷」持有 `IndexService` 单例；所有 hash 入口与统计都从这里取 |
| `server/dir-index-store.js` | 本机缓存位置、卷隔离与键签名；目录级缓存仍在沿用 `dir-index` 0.1 的 `openScanIndex` |
| `packages/dir-index` | 独立发布的 npm 包 `dir-index`：只做「缓存还能不能用」的判定与读写，不遍历磁盘 |

`dir-index` 0.2 把包拆成三层，行为由 Source 声明的能力决定，不由平台分支决定：

* **Source**（`createNodeSource`）：读字节、给 descriptor（`{ kind, size, mtimeMs, ino }`）与 `capabilities`。能力缺失时 descriptor 字段必须是 `null`，不能拿真实值冒充——`dirMtime: false` 的平台（浏览器）连目录 mtime 都不该有。
* **Store**（`createJsonStore` / `createSqliteStore`）：只存取记录，不做判定。JSON 后端一个分片一个文件（`sha1(key)` 前两位），写走 `.tmp` + rename，Windows 上对 `EPERM/EBUSY/EACCES` 退让重试。
* **Service**（`createIndexService`）：唯一知道「什么算可以用」的一层。同键并发只读一次盘，`publish/scan/background` 三档优先级排队，`signal` 中止只影响本订阅者。

几条不可违背的口径：

* **`unknown` 一律重算**。descriptor 里 `mtimeMs` 为 `null` 表示「这个平台拿不到」，此时不能返回缓存值，只能重扫。`stale` 同理。
* **`asOf` 不是装饰**。目录 mtime 只证明子项集合没变，证明不了文件大小没变（NTFS 上追写、truncate 都不更新目录 mtime）。所以凡是从索引或汇总缓存里复用出来的体积，一律 `exact: false` 并带 `asOf`；`asOf` 取被复用子树里最早的那个时刻，一路冒泡到根。要「现在多大」就传 `exactSize: true`，逐层重算、不复用。
* **错误码只有六个**：`missing | permission | io | aborted | unsupported | closed`。失败不会被伪装成「未命中」。
* **哈希与体积分开**。哈希是内容事实，键里只有卷，manifest 扫描、UFS 采集、复制校验、发布补算算的是同一件事，必须落在同一份索引里；目录体积汇总的键里要带扫描根、`maxDepth`、规则版本。

缓存分两种，不要混用：

* **内容哈希索引**（`server/index-service.js` → `hashOf` / `hashHexOf`）：按卷共用。哈希是惰性的，没命中且调用方确实要 hash 时才读文件，算完回填；UFS 采集默认 `hash: false` 只取目录树与体积，缺 hash 的节点在界面上标「待补算」，留给发布阶段补。
* **目录级缓存**（`openScanIndex` → `openDirIndexSqlite`）：给 `scan-jobs` 用，逐层比 mtime，未变子树直接回放汇总，脏目录连祖先一起重算。回放出来的记录 `exact: false`，`asOf` 保留原值，因此页面上显示的是「截至某时」而不是「现在」。存储是一个卷一个 `scan-cache/dir-index/<卷>/dir.db`（`indexes` / `dirs` / `files` 三表按 `index_key` 分区），不再为每个扫描根散出 `meta.json` + `shards/*.json`；用完必须 `close()`。

旧表面 `openDirIndex`（JSON 版，包内保留给 Node 18 与浏览器场景）仍在，`openScanIndex` 已切到 SQLite 版（`server/dir-index-store.js`）。`scan-jobs` 的逐目录 batch、超时与 `totalSizeOnDisk` 还没迁到 Service，0.2 周期内保留，迁完即删。

### 2.6 网盘登记与配额

| 模块 | 职责 |
|---|---|
| `web/drive-cache.js` | 登记 UI + 写数据组根 `/drive-registry.json`（跨机唯一来源） |
| `web/drive-cache-store.js` | 登记数据的 store 层 |
| `web/drive-backends.js` | 后端类型枚举（与 OpenList 后端名共用命名空间） |
| `web/drive-quota.js` | 月度上下行配额计算与顺延 |
| `server/drive-cache.js` | 本机落地副本 `codes/cached/<后端>-<序号>/info.json` 的读写、编号分配、从清单导入卷 |
| `server/webdav-upload.js` | WebDAV PUT；凭据按 vault 会话现取 |

### 2.7 主机、磁盘、卷身份

| 模块 | 职责 |
|---|---|
| `server/hostinfo.js` | 只读探测主机名、机器标识 MachineGuid、各盘 volumeId、物理盘表（diskNumber/model/serial/volumeIds/letters） |
| `web/device-schema.js` | 数据形状：实体类型、别名 kind 表、身份型/属性型区分、`sanitizeRegistry` 结构校验 |
| `web/device-indexes.js` | 只读索引：SN→卷、别名→规范 ID、卷↔盘归属（`diskOfVolume` / `volumesOfDisk`） |
| `web/device-store.js` | 写入：五个 upsert / remove + 唯一 IO 壳（读全部分片合并，只写本机那一片） |
| `web/device-autoregister.js` | 启动即登记本机盘与卷：算计划 → 比对现状 → 只写有差异的部分 |
| `web/device-registry-store.js` | 兼容层，只做 re-export，调用方迁完再删 |
| `web/host-disk-merge.js` | 遥测与卷清单归并、别名套用、主机树与文档构建 |
| `web/host-disks-browser.js` | 主机磁盘浏览视图 |
| `web/host-disks-panel.js` | 主机磁盘面板（含手工补录序列号）；启动时等同步组就绪后自动登记 |
| `web/host.js` | 主机信息展示 |
| `web/manifest-volume-import.js` | 从清单导入卷、创建本地 Cache |

**注册表按主机分片**（多机同时自动登记不再互相覆盖）：

| 问题 | 做法 |
|---|---|
| 布局 | `/device-registry/<hostKey>.json`，`hostKey = 主机名规范化 + MachineGuid 前 8 位`；拿不到标识就只用主机名，不编后缀 |
| 每片内容 | 仍是完整 v1 结构 `{v, updatedAt, devices[]}`，外部格式不变，只把「一个文件」变成「一组文件」 |
| 读 | 列目录读全部片 → 按 `id + type` 归并（新的 `updatedAt` 为准，别名与 links 取并集）→ 上层看到的还是同一个 `devices[]` |
| 写 | 只写自己那片，且只写「属于本机」和「判不出归属」的实体；别人的实体留在别人的片里，不复制 |
| 归属判定 | host 看 deviceUuid/hostname；volume 看规范 ID 是否属于本机卷、hostname 别名；disk 看 `links.volumeIds` 与本机卷是否相交 |
| 无归属实体 | 面板手工加的 SN 映射没有主机痕迹，由看见它的主机持有，避免判不出就丢 |
| 旧单文件 | `/device-registry.json` 只在分片目录不存在时读一次当迁移来源；之后既不读也不写，原地保留 |
| 连上同步组之前 | 不落盘（还不知道自己是谁），连上后先重读再登记，避免用空快照覆盖自己那片 |

### 2.8 目录结构清单 v2

| 模块 | 职责 |
|---|---|
| `server/manifest-scan.js` | 物理扫描层：一次扫描产出 tree / files / summaries 三种结果；带环检测、深度上限、总超时 |
| `web/manifest-selection.js` | 选择集（勾了哪些目录） |
| `web/manifest-payload.js` | 组装 v2 文档与分片命名；`payloadSignature` 用于判「内容真变了没」 |
| `web/manifest-sync.js` | 收藏 → 清单的自动同步链路与节流 |
| `web/manifest-builder.js` | 手动「清单生成」面板：预览 → 上传到同步组 |
| `web/manifest-export.js` / `file-list-export.js` | struct 文档导出、file-list 分片导出 |

### 2.9 UFS 与副本

| 模块 | 职责 |
|---|---|
| `web/ufs-store.js` | `/ufs` 虚拟网盘数据层：一份 .jsonl 一个目录根，首行摘要 + 扁平节点 |
| `web/ufs-nodes-reader.js` | .jsonl → 内存树 |
| `server/ufs-scan.js` | 目录采集：递归 + 流式 SHA-256 + NDJSON 推节点 |
| `web/ufs-public-publisher.js` | 发布编排：选目标 → 落地 → 上传 → 记账 |
| `server/ufs-publish.js` | 受控写入：同卷硬链接、跨卷复制，逐文件返回 |
| `web/copy-store.js` | 副本事实读写与查询（`copyRefsFor`） |
| `web/copy-view.js` | 副本徽标与远端目录树 |
| `web/copies-backfill.js` | 历史发布 → `/copies` 的一次性回填工具 |
| `web/file-copy-ui.js` | 文件复制/发布交互 |

### 2.10 密码库

| 模块 | 职责 |
|---|---|
| `web/vault.js` | 密码库前端；server 模式走 `/api/vault/*`，browser 模式本地加解密；旧组 `/vault` 一次性迁移 |
| `web/vault-sync.js` | 库文件与同步组的对账计划 |
| `server/vault-service.js` | KDBX4 创建/解锁/列举/取密/增删；Argon2id；24h 滑动会话；路径指纹 |

### 2.11 分层存储

| 模块 | 职责 |
|---|---|
| `web/tier-model.js` | 规则内核：解析副本规格、合并规则链、校验、算差集、产出 write 队列、容量预检；另有 `buildFleet()` 归出「主机 → 盘 → 卷 + 空间」总览 |
| `web/tier-view.js` | 渲染（纯函数，输入快照输出 HTML 片段）：存储总览、卡片、告警、待写队列（含逐条「复制」按钮/不可执行原因）、盘与层 |
| `web/tier-dashboard.js` | 看板挂载与数据装配（含读身份注册表合并后的分片）；点击委托 → 执行一条动作 → 重读快照；`renderConfigPage` 挂「分层配置」独立页（只读配置 + 本机卷） |
| `web/tier-actions.js` | 执行一条动作：放行源 → `POST /api/tier/copy` → 写 `/copies` 记账；失败原样返回，不假装成功。另有撤副本 `runDropCopy`、换盘搬迁 `runMigrateCopy`、盘级批量 `runRebalanceDisk`/`runDropDisk`；配置侧 `recommendTierDisks`/`buildDraftConfig`/`writeTierConfig`/`tierEditorModel`/`toggleTierDisk` |
| `web/tier-placement.js` | 选盘与再平衡的纯函数：容量策略（水位/保底/权重）、`assessDisk` 三态、`rankDisks`、`pickPlacement`、`planRebalance`；不碰 DOM/fs，也不 import `tier-model`（避免循环依赖） |
| `server/tier-copy.js` | 受控写入：`sanitizeRel`/`buildDestPath` 防越界，`copyFile(EXCL)` + `sha256` 校验，重复执行幂等（`exists`） |
| `scripts/tier-plan.mjs` | 离线评估 CLI，输出 md + json 报告 |

**看板的两层**

1. 存储总览（主机与磁盘）：不依赖 `tier-config`，永远显示。数据来自身份注册表（谁属于谁）+ `/api/hostinfo`（本机实时空间、物理盘）。
2. 分层评估（Stage 水位 / 待写动作 / 盘与层）：需要配置，没有配置时只给「放哪里、模板在哪」的提示。

存储总览的层级与口径：

| 层级 | 字段来源 | 口径 |
|---|---|---|
| 主机 | 注册表 `host` 实体的 hostname 别名；无注册表时用 `hostinfo.host` | 本机用 `machineId` 或主机名比对，标「本机」 |
| 盘 | 本机取 `hostinfo.physicalDisks`（型号/SN/盘符/整盘容量/已用），远端取注册表 `disk` 实体 | 盘归属优先跟它上面的卷走，卷没了才看盘自己的 hostname |
| 卷 | 注册表 `volume` 实体 + 本机 `hostinfo.volumes` 兜底 | 本机在线与否看是否出现在 `hostinfo.volumes`；远端一律「未知」，不下结论 |
| 空间 | 只有本机拿得到：`hostinfo.volumeUsage` | 拿不到留 `null` 显示「—」，不用 0 冒充；单卷 ≥1 PiB 视为虚拟盘占位值，原样展示但**不计入总容量** |

**从「算」到「搬」的闭环**

清单与执行都只有一条事实来源：`diffSpec`。判断一份副本够不够只看 `/copies` 里有没有
`targetId` 能折算成目标层的记录，因此执行器写完文件必须补记一条，否则下次评估还会把同一件事再列一遍。

| 环节 | 谁做 | 关键约束 |
|---|---|---|
| 列出动作 | `dashboardView` 的 `queue` | 每个 `write` 一行；`copyActionState` 给出 `executable` 与 `blockers`（目标盘离线、需加密、来源是 zip、缺 `rel`） |
| 点按钮 | `tier-dashboard.js` 点击委托 | 一次只跑一条；按钮置灰防重复点击；成功后清缓存重新评估 |
| 复制 | `server/tier-copy.js` | 源必须 `isPathAllowed`；`destRoot` 绝对路径；`rel` 段拒绝 `..`/盘符/空段；最终 `path.relative` 反查越界；`COPYFILE_EXCL` 不覆盖；复制后重算 `sha256` 比对，不一致删目标 |
| 记账 | `web/tier-actions.js` | `targetId=vol:<目标卷>`、`status=active`、`remotePath=<层>/<年>/<bundleKey>/<rel>`；记账失败必须报错 |

**目录是一等公民，但不是判定单位**

标签挂在节点上（目录、整棵树 `rel:""` 都合法，`tier-model.js:249` 的继承规则），人对「搬哪一批」的直觉也是目录；
但落点和副本记录都是文件级，所以只在**呈现与执行**这一层收拢：

| 环节 | 谁做 | 关键约束 |
|---|---|---|
| 分组 | `tier-model.js:groupActions` | 键 = 源卷 + bundle + 年 + 目录 + 目标层 + 目标盘；混层自然拆行；按体积降序 |
| 组可执行性 | 同上 | 组内至少一个可执行即可整组点；`blockedCount` 写在行内，不静默丢 |
| 一次放行 | `tier-actions.js:runCopyGroup` | 放行的是源**目录**，一个请求；服务端仍逐文件 `isPathAllowed` |
| 批量复制 | `server/tier-copy.js:copyMany` | 逐文件复用 `copyInto`（hash/`EXCL`/幂等不变）；默认遇错即停，回传 `stopped` |
| 批量记账 | `web/tier-actions.js` | 成功几个记几条（`fileKey` 一条不能少），但只写一片：`appendCopyRecords({records})` |
| 子树批量 | `tier-actions.js:runCopySubtree` | 按路径前缀收拢子孙目录的组，**串行**逐组走 `runCopyGroup`；第一组失败即停并报「停在第 k/N 组」 |

1513 条文件动作在真实数据上收成 30 组（例：`NewBackup` 639 个文件一组、`铁北职高…/精装修/实训楼` 23 个文件一组）。
父目录自己没有待写文件时不会有组，但页面上仍给它「搬这棵子树 N 组」：`subtreeGroups()` 只认整段目录前缀，
`docs-sub` 不会被当成 `docs` 的子孙。

目录行自己就把四列填满，不让人去下面数组：**文件 / 体积**是整棵子树的合计（含不可执行文件），
小字写「几组 · 其中几组可执行」；**目标路径**是「本目录 → 落点」这一个路径（不是每组各算一个，
否则 16 个子目录会被数成 16 个不同落点），**目标盘**列盘符 + 物理盘。子树里混了层或年时，
路径写「N 个不同落点（层 / 年不同）」、悬停给完整清单，盘符全列出来——绝不挑一个写着，
让人误以为整棵子树只落一个地方。路径长了在单元格里截断（`td.tier-dest`），全文仍在 title 里。

**树形默认折叠：先看骨架，再要细节**

「按目录搬」和「待写动作」两块都是目录树，缺省**全部收起**，只留 bundle / 顶层目录那一排。
老规则是子树满 100 个文件才折（`AUTO_COLLAPSE_FILES`），可真实数据里绝大多数目录都不到 100 个文件，
于是一进页面就是几百行摊开——要折叠的人得一行行手点，要概览的人根本找不到自己那几行。

- 判定换成「有子节点就折」（`groupsHtml` / `queueBodyHtml` 里 `collapsed = !hidden && hasChildren`），
  与文件数无关；隐藏态在**渲染期**就写进 HTML（`hidden` 属性 + `data-collapsed="1"`），
  不是等挂上 DOM 再收，首屏不会先闪一屏再合拢。
- 块标题右上角有「全展开 / 全折叠」（`data-action="tier-dir-all"`）：把这一块所有 `data-dir-key`
  一次性写进 `dirState` 再就地同步，不发请求、不重算。用户点过的键在 `syncDirRows()` 里优先于渲染缺省，
  所以重新评估、就地换块之后仍是刚才看到的样子。
- 三角本身还是老路子：纯 DOM，状态按**路径**记（`data-dir-key`），不按行序号——规则一改行序全变，序号会串味。
- 「落点结构」独立页不折：那一页的用处就是一眼看到盘上长成什么样，折起来等于把它删了。

落点固定为 `<盘符>:\ufs\<层>\<年>\vol_<volumeId>\<bundle 内部层级…>\<原相对路径>`：一个卷上的分层目录自带说明书，
不依赖任何外部索引就能看出「这是什么、从哪来」。**只复制、不删源**；跨机搬运要等目标机在线再点，
离线盘的动作永远只排队。

bundle 这一段**按原本的层级铺开**，不是压成一个 key：`vol:BEDE-7CA6/codes/AllBackup` 落成
`J:\ufs\Cold\2026\vol_BEDE-7CA6\codes\AllBackup\…`。`ufsTagKey(bundleId)` 是**标签片的键**（一个键，
所以必须拍平），挪来当落点骨架就把整棵树压成了一串下划线，中文目录还会全变 `_`。落点用
`bundleDestSegments()`：只把 `vol:` 换成 `vol_`、只洗 Windows 非法字符（`<>:"\|?*` 与控制字符），
中文原样保留；洗干净（与原文不一致）就挂一段短哈希，免得 `a?b` 与 `a*b` 撞成同一目录。

页面上给人看的路径走同一个 `destPreview()`，与 `server/tier-copy.js:destRelFor` 逐字一致——
直接拿 `bundleId` 拼会出现 `vol:BEDE-7CA6/...` 这种带冒号的假路径，既不是真落点也不是合法路径。

旧形状（压平成一串）的目录不会自动搬：`copies` 里存的是实际 `destRel`/`remotePath`，记账不受影响，
但盘上已经按旧形状建出来的目录要人工清。

**副本按物理盘算，不按卷算**

`hostInfo.physicalDisks` 里一块盘可以挂好几个卷（本机 USB 那块 60G 同时是 `J:` 和 `K:`）。
按卷数副本等于把两份写在同一块盘上，坏盘一起没，所以：

- 要求异地的层（`tier.offsite` 或规则里的 `{count, offsite:true}`）只认**另一块物理盘**上的盘；
  候选盘全在已有副本那块盘上就出 `blocked`（`tier.blocked` 告警），理由写清是哪块盘，不静默降级成一份。
- 不要求异地的多份，若只能落在同一块物理盘，行上标「同盘」：写是照写，但页面不再假装它是两份冗余。
- 同一块物理盘上挂着不同层的卷时给 `disk.same-physical` 告警；其中一层要求异地就是 error。

**`normal.rare` 的唯一口径（2026-12-11 定）**

`Archive ×2` 只有一句话：两份都在 Archive 层内，**落在两块不同物理盘上**。份数、异地、源三件事都从这句推出来：

1. **份数按存储数，不按记录条数。** 同一 `targetId` 的多条 `active` 只算一份；同一物理盘上的两个卷（`J:`/`K:`）也只算一份。`diffSpec` 的 `have` 过去是 `placed.filter(p => p.tier === tier).length`，数的是记录，同一块盘两条记录会被算成两份。
2. **发布件算副本，与层位副本同权。** `ufs-public-publisher` 和层位 `runCopy` 都往 `/copies` 写 `active`，判定时一视同仁，所以不需要给记录加 `channel: 'tier'|'publish'`（这个方案原本提过，按这条作废）。
3. **物理盘认不出的盘各算一块。** `net:` 目标（`net:Lanzou-1`、`net:WebDav-2`）和不在本机的 `vol:` 在 `hostInfo.physicalDisks` 里都查不到，`physicalKeyOf` 拿不到 key。返回空串会让所有这类盘被当成同一块：第一份写下去后 `usedPhysical` 里多了个 `''`，其余同类盘全被从候选里排掉，最后报「可用的盘都和已有副本在同一块物理盘上」——这个理由是假的。识别不出时退化成 `diskId`。
4. **`offsite` 不再表示地理异地。** `{count, offsite:true}` 就等价于「同层 `count` 份 + 不同物理盘」；`tier.offsite` 布尔字段只影响展示，不参与判定，也不该写成「写在异地层上就算异地」。

**源只顶自己那一层**：`C:` 登记在 `Hot`，源就只算 Hot 的份额，顶不了 `Archive ×2`。推论是「层内只要 1 份、源就在那一层」时不往同一块盘再复制一份。

**选盘看剩余空间，不看配置顺序**

`tier.disks` 只是「这一层允许落在哪些盘」，不是落盘顺序。早先按 `pool[index % pool.length]` 轮转，
结果把副本写进了只剩 1.6 GB 的老 Hitachi（`G:`）——盘不是放不下，是**不该选它**。
选盘由 `web/tier-placement.js` 决定（纯函数，不碰 DOM/fs，也不 import `tier-model` 以免循环）：

| 函数 | 作用 |
|---|---|
| `placementPolicy(diskId, config)` | 读 `config.disks[diskId]` 的 `maxPercent`（默认 0.9）/`keepFreeBytes`（默认 0）/`weight`；`null` 表示不覆盖默认 |
| `capacityOf(diskId, {letterByVolume, volumeUsage})` | 盘 → 盘符 → 本机实时剩余；拿不到留 `null`，不用 0 冒充 |
| `assessDisk()` | 三态：`ok`（放得下且不越水位）/ `soft`（放得下但越水位）/ 硬失败（装不下）；无遥测时 `ok + unknown`、分数最低 |
| `rankDisks()` | 先按 ok/soft/失败分组，再按分数（剩余比例 × 权重）降序，最后按剩余字节与原顺序 |
| `pickPlacement()` | 给一行动作选盘；全部越水位时退 `soft` 并在 `reason` 里写「没有更合适的盘」 |
| `planRebalance()` | 给「已经超水位的盘」算搬迁计划（见下） |

**越水位是 soft，不是硬拒**。硬拒的实测后果是：所有盘都过 90% 时整层一个文件都搬不动，
真实数据上待写队列从 1181 掉到 770——等于把功能关掉。所以越水位仍然可写，只是排到最后，
并且行上标「勉强」、把 `placementReason` 写进 `reason`（`写完剩 X%`），让人自己判断要不要改盘位。

盘位策略与规则一样在界面里可看可改（`tiers[].disks` 之外新增 `disks[<卷>].maxPercent/keepFreeBytes/weight`）；
`dashboardView` 对所有层出 `disk.over-watermark` 告警，不只 Stage。

**已写满的盘怎么腾地方**

两条路，都要保证「该有的副本一份不少、账本始终对得上、数据是同步的」：

| 动作 | 做什么 | 顺序为什么是这个顺序 |
|---|---|---|
| 撤副本 `runDropCopy` | 删掉这块盘上的一份副本（`/api/trash` 进回收站，可还原），写一条 `status:'deleted'` 记录 | 先删文件、后写 `deleted`。反过来会出现「账本说没了、文件还在」，下次评估把同一件事当成「已满足」而不再提示 |
| 再平衡 `runMigrateCopy` | 同一份副本换盘：`/api/tier/copy` 带 `destRel` 复制并校验 → 写新盘 `active` → 删旧盘文件进回收站 → 写旧盘 `deleted` | 先复制校验再删。中途断掉最多多一份，**不会少**；第 3 步失败就停在「两份都在」并明确说出来，不假装成功 |

`/api/tier/copy` 因此支持可选的 `destRel`：落点相对路径**原样保留**（`buildDestPathFromRel`），
不按 `层/年/bundleId/rel` 重算——`remotePath` 是事实，重算就变成「同一内容两条不同路径」。
越界与非法段的拒绝规则不变（`sanitizeRel`：拒绝 `..`、空段、盘符、绝对路径）。

`planRebalance()` 的约束：只搬 `active` 记录；目标盘必须**同层**、非源盘、**非同一块物理盘**、
该 `fileKey` 在目标盘还没有副本（否则搬过去等于把两份挤在一块盘上）、写完不越目标盘水位
（含本次计划里已预定字节）；按体积降序搬到达标 `needBytes` 为止。

**单位是目录，不是文件**（`dirUnits`）：一条计划带一整个目录（含子树）的文件清单，
`/api/tier/copy-batch` 一次请求搬完；能整棵搬就整棵搬，整棵放不下才拆到子目录，
同一个目录里不会只挑几个文件搬走——否则盘上一个目录会被拆成两半，中断以后也没法按目录复核。
向上滚动到 `<层>/<年>/vol_<卷>` 就停（`UNIT_ROOT_SEGMENTS=3`）：再往上就是「把整层从这块盘搬走」，
既不现实也没法解释。目标盘上已经有一份的文件、以及同一物理盘上的盘，照样在选盘时被排除。
**点「搬 / 撤」之前要能看清搬什么**（2026-12-06）：确认框不再只有一句「撤掉目录 vol_xxx（3 份）」。
单目录给 `describeMove()`：目录名 + 份数体积 + 两头绝对路径（撤只给被删的那一头，绝不编一个落点）
+ 目录里每个文件按目录内相对路径列出（默认最多 8 条，超出写「还有 N 份」）；
盘级一次多个目录给 `describeMoves()`：一个目录一行（目录 · 份数体积 · `G: → I:` 或 `G: 上只撤`），
最多 6 行。两个函数都在 `web/tier-placement.js` 里，纯函数、有单测，页面和执行器共用同一份口径。

执行侧同样是「整目录成功才算成功」：目录里有一份复制失败，旧文件一个都不删，
只把已经复制过去的那些记成 `active`，并在提示里写清「N/M 份已复制，旧文件没删」。

**回收站只收「dir 的直接子项」**（2026-12-06 修）：`/api/trash` 的安全规则是「每个 path 必须是
`dir` 的直接子项」，而再平衡的单位是 `<层>/<年>/<vol_卷>`，里面的文件往往还带
`Users/vivia/Documents/…` 这类嵌套。把根目录 + 嵌套文件一起发过去会被 400 整批拒收：
旧文件留在盘上、`deleted` 也没写，页面上就成了「同一份副本在两块盘上都是 active」。
现在统一走 `trashFilesUnder()`：先按每份文件各自的父目录分组（同一父目录再按 10 个一批），
逐目录调用；任何一组失败都如实返回「旧盘还有 N/M 份没删掉」，不写 `deleted`、不当成功。

**不信返回码，信盘上的事实**（2026-12-07）：有块盘（G:，`vol:58D0-CCB4`）上
`File.Delete` / `cmd del` / `VisualBasic.FileSystem.DeleteFile` 三种删法都「成功」返回，
文件却原样还在、剩余空间一个字节没变（同机 C:/F:/H:/I: 都正常，G 上改名正常，卷不脏、磁盘健康）。
服务端照抄返回码会写出 `deleted`、页面说「搬完了」，而旧文件还在——这比报错更糟。
所以 `trashPaths()` 在 PowerShell 返回后再回盘上核对一次（`reconcileWithDisk`）：
报成功但文件还在 → 判失败，提示「这块盘/这个目录现在删不掉东西，先查有没有备份、同步或杀毒软件在保护它」；
报失败但文件已经没了 → 按成功算。调用方拿到的才是「盘上真实发生了没有」。

**回收站不可用时问一句，绝不硬删**（2026-12-07）：U 盘、网络盘、光驱，以及 exFAT / FAT32
这类没有回收站的文件系统上，`SendToRecycleBin` 要么报「这个系统不支持该功能」，要么干脆把删除
降级成永久删除。所以 `/api/trash` 先查卷属性（`Win32_LogicalDisk.DriveType` + `FileSystem`，
只有本地固定盘 + NTFS/ReFS 才算有回收站），判定不可用时一项都不动，返回 `unsupported:true`
和原因；PowerShell 抛出的「不支持」类错误也归一到同一个标记。前端收到后弹出第二个确认框，
把标题、警示与按钮换成「永久删除」的措辞；用户点确认才带 `permanent:true` 再请求一次，服务端
走 `fs.rm` 逐项删除，路径安全规则（受保护目录、直接子项、符号链接）一条不减，只放开卷能力与
1 GiB 上限。

页面上是「磁盘均衡」块（`data-tier-block="rebalance"`）：每块到/超水位的盘一行
（盘 / 已用 / 上限 / 要腾 / 计划「搬 N 个目录（M 份，X）」+ 前三个目录名 / 操作），
下面逐目录清单（目录 / 文件数 / 体积 / 从→到 + 两端绝对路径 / 其中几份），
**两处都能搬也能撤**：盘行的「搬这 N 个目录 / 只撤这 N 个目录」是整块盘一起动，
明细行的「搬这个目录 / 撤这个目录」只动那一个目录（`tier-migrate-dir` / `tier-drop-dir`，
都按 `data-move-index` 回查当前计划，计划变了就要求刷新，不拿旧计划动手）。
只写盘符太抽象，所以明细行还会写出 `G:\ufs\<层>\<年>\<vol_卷>` 与 `I:\…` 两条绝对路径；
没有层归属的 dropOnly 目录直接写「没有目标盘」，也不给「搬」按钮。
两块盘同时告警时，搬不动的那些（同层只有一块盘，例如 `Hot` 只有 `C:`）老实写「这块盘上没有可搬的副本」，
不给一个点了也没用的按钮。

**没登记进任何层的盘也要算进来**（2026-12-06 修）：`planRebalance` 的 `over` 原来只来自
`devices`，而 `devices` 由 `tiers[].disks` 展开——一块被移出层（或从没登记过）的盘，
哪怕已经 95.9%，也既不出现在「磁盘均衡」、也不触发 `disk.over-watermark`。
真实例子：`G:`（`vol:58D0-CCB4`）95.9%、上面还压着 3 份 2.32 GiB 的 Archive 副本，
配置里 Archive 只剩 `D:/E:/I:/F:/H:`，于是整块盘从这套规则里消失了。
现在 `dashboardView` 把「有容量遥测、不是虚拟盘、没有层归属」的卷作为 `unassigned` 传进
`planRebalance`，单列一行：`tier` 为空、标 `unassigned`，计划列写「不属于任何层 + 还压着几份副本」，
操作只给「只撤这 N 个目录」（这类 move 带 `dropOnly: true`、`toDiskId` 为空，绝不搬去另一块同样没归属的盘），
并额外报一条 `disk.unassigned-watermark`。要让它重新参与均衡，得先在盘位编辑里把它登记回某个层。

**账要跟得上盘：副本对账**（2026-12-07）：账本只认写进去的记录，用户在资源管理器里删掉文件、
把整个目录移走之后，那条记录还会一直是 `active`，页面上副本数就虚高（真实例子：`G:` 上
`…\vol_A401-6B8F\Users\vivia\Documents\WIN系统专用` 被手工删掉，账上 3 条仍 active、2.32 GiB）。
于是加了一块只读盘、只改账的「副本对账」：`dashboardView` 把 `active` 记录按 `targetId` 聚合成
`reconcile.disks`（只算本机 `vol:`，网盘 `net:` 不是本机路径，不参与），每块盘一行
（盘 / 账上记录 / 文件数 / 体积 / 怎么核 / 「对账这块盘」），能核对的排前面，没盘符的标「没有盘符，跳过」
并进 `degraded`——「盘没插」不等于「文件没了」，这一条不能含糊。

判定是三层，缺一不可，任何一层含糊都算「无法核对」，一条都不改：
① 有盘符（没挂载直接退出，盘符会被别的卷复用，不能拿字母当身份）；
② `<盘符>:\ufs` 能列出来（否则整盘跳过：卷已经不是账上那一块）；
③ 父目录能列出来（目录被改名/整体移走，这份文件的下落说不清，跳过）。
只有「③ 成功 + 名字确实不在」才写 `deleted`；同名但大小变了也不写（内容已经换人）。

**「目录不存在」和「目录读不到」必须分开**（2026-12-07）：真实场景里用户是把整个
`…\Documents\WIN系统专用` 目录删掉的，父目录这一层就列不出来了。若把它一律判成「无法核对」，
对账就永远清不掉这条幽灵记录。但 list 的报错分不清 ENOENT 和权限拒绝，于是 `walkToDir()` 从
`<盘符>:\ufs`（刚刚列成功过、确定可读）往下逐级走：走到某一级、父目录里没有这个名字，
就证明**这条路径确实不存在**——文件必然不在，可以标 `deleted`；一路都在、只有目标目录列不出来，
那是权限问题，判「说不清」，一条都不动。响应里缺 status 也能判，不依赖服务端的错误码。
实现是 `runReconcileDisk()`：按父目录分组，一个目录一次 `/api/list`（不是逐文件 stat），
先 `/api/fs/allow` 放行；一个目录读不到只影响它自己那几条，其余照常判、照常记账，
返回里分开给 `missing` / `unknown` / `changed`，提示写清「N 条判为已不在，已标 deleted；M 条目录读不到，没动」。

**落点结构：盘上到底长成了什么样**（2026-12-07）：落点路径是算出来的
（`<盘符>:\ufs\<层>\<年>\vol_<源卷>\<rel>`，`tierPathFor()` + `copyAbsolutePath()`），
数据组里只有源的清单（`ufs/`）和副本账（`copies/`），**没有任何地方记着「盘上现在是什么形状」**。
于是加了一块只读视图，并且它**独立成一页**（`此电脑 → 分层落点`，路由 `kind: 'layout'`）：
`server/tier-layout.js` 的 `readTierLayout()` 一次走完整棵树（`readdir` + `stat`，不 hash、不读内容），
`GET /api/tier/layout?path=<盘符>:\ufs` 返回目录节点（`files`/`bytes` 是整棵子树的合计）
与摊平的文件相对路径；`web/tier-model.js` 的 `layoutModel()` 再跟账对上，
逐目录给「盘上几份 / 账上几条 / 几份没记账 / 几条账上有盘上无」。

**为什么独立成页**：这一页讲的是「盘上的事实」，分层页讲的是「配置与规则」。放在分层页里，
就必须先连着数据组（配置在数据组里）才能打开，可它的主要内容并不依赖数据组。
现在独立页只依赖 `/api/drives` + `/api/hostinfo` + 每盘一次 `/api/tier/layout`，不读 ufs 快照，
**数据组没连上也能看**，只是「账上 / 与账的差」两列变成 `—`（不是 0）。
分层页里只留一行摘要（`X/Y 块盘有 ufs 根 · N 份 · 体积`）+「打开落点结构」按钮——
同一棵树在两处各画一遍，迟早有一处漏改。

几处必须说清的取舍：
① 独立页枚举的是**每一块本机盘**（不含网络映射盘），不是「配置里登记的层盘」：
一块没登记进配置的盘，`X:\ufs` 里照样可能有东西，只在配置里找就永远看不见它。层名只是「登记过就顺手标上」。
② 有没有 `ufs` 根，用 `/api/fs/allow` 的逐条 `ok` 回答（它对每个路径 stat 一次），
比先 GET 再猜 403 的含义可靠；根不存在返回 `exists:false`，页面写「还没有 X:\ufs」，不算错误、不进 `degraded`。
③ 深度默认 10 层——落点骨架只有 3 层，但真实内容常在 `Users/<用户>/Documents/<目录>/<版本>/` 里，
实测到文件要 8 层；设成 6 会显示「0 份」，比不显示更误导。
④ 清单被截断（深度/条目上限，或某层读不到）时，`ghost` 一律置 `null`：
「没列到」不等于「不存在」，宁可写「清单不全，不算」也不给一个 0。
⑤ 没有账本时 `records`/`unrecorded` 也是 `null`：盘上一份文件在账上一个字也没有，这句话
只有在「账真的读过」时才有意义。
⑥ 「没记账」= 盘上有、账上没有——这些文件既不算副本、也不会被搬或撤，是账与盘脱节里最隐蔽的一类。

**配置：界面里看懂并改掉**

配置本身只有两样东西：`tiers[].disks`（哪层落在哪些卷）与 `ruleEngine`（规则）。规则由模板给定，
真正要人决定的是盘位，所以入口做成「生成一次 + 点选微调」，不要求手写 JSON：

| 环节 | 谁做 | 关键约束 |
|---|---|---|
| 常量归属 | `web/copy-store.js` | `TIER_CONFIG_PATH='tier/config/tier-config.json'`、`TIER_CONFIG_LEGACY_PATH='app_data/…'`（只当迁移来源）。放在 copy-store 是为了让渲染层与执行侧共用一份，且不产生 `tier-actions ↔ tier-view` 循环依赖 |
| 缺配置引导 | `tier-view.js:configMissingHtml`（看板上另有 `missingConfigHtml` 只说一句「去分层配置」） | 说明「只有盘位 + 规则」，给「生成草稿配置」按钮；不再引导人去写旧路径 |
| 取模板 | `server/index.js:GET /api/tier/config-template` | 只读仓库里的 `configs/tier-config.template.json`；规则不由浏览器生成 |
| 推荐盘位 | `tier-actions.js:recommendTierDisks` | 按 `hostinfo.physicalDisks.busType`：内置 → Stage/Hot，USB → Cold；Warm 与要求异地的 Archive 永远留空；总线未知时只认系统盘；≥1 PiB 虚拟盘排除 |
| 写盘 | `tier-actions.js:writeTierConfig` | `mkdir` 先试 `recursive` 再退单层，最后 `writeFile(JSON+'\n')`；无数据组 fs 直接报「未就绪」 |
| 写盘 + 推送 | `tier-actions.js:writeTierConfigSynced` | 在写盘之后 `getActiveDataGroup().flush()`（8 s 超时）；返回 `{path, synced, reason}`，写成功与推送成功分开报 |
| 点选编辑 | `tier-actions.js:tierEditorModel/toggleTierDisk` + `tier-view.js:tierEditorHtml` | 只改 `tiers[].disks`，其余段原样保留；卷不存在则标「不在线」；剩余 <1 GiB 置灰；点击即写回并重算，无保存按钮 |

**配置编辑独立成页**（2026-12-07）：层位设置、规则矩阵、矩阵标签、标签取值、标签别名这五块都会**改配置**，
而看板讲的是「盘上、账上现在是什么样」——两者混在一页时，改一行要等整页重算，重算失败还会让人以为配置没保存上。
现在它们独立成 `此电脑 → 分层配置`（路由 `kind: 'tier-config'`）：
只依赖「组里的 `tier/config/tier-config.json` + `/api/hostinfo`」，不读 ufs 快照、不读副本账，所以打开很快；
看板上只留一行摘要（`N 层 · N 格 · 取值 N · 别名 N`）+「打开分层配置」按钮。

写入路径统一为 `tier-actions.js:writeTierConfigSynced`：先 `writeTierConfig` 落盘，再 `getActiveDataGroup().flush()`
推送到远端（最多等 8 秒）。返回里 `{ path, synced, reason }` 三件事分开说——
后端离线时 `writeFile` 成功、`flush` 失败，页面写「只写进本机副本，还没推送（原因）」，绝不把「已保存」当成「别的设备已经看得见」。

**层位设置的存储来源与筛选**（2026-12-08）：可选存储 = 本机枚举到的卷 ∪ `host-disks` 文档里记录过的卷 ∪ 配置引用的卷。
前两者给人选（本机优先，重复的以本机实测为准），最后那类只为了「这一层当前挂着什么」有名字、不退化成 `<id>:`。
纯函数都在 `web/tier-storage.js`（不依赖同步组，单测不用拉起浏览器链路）：

| 能力 | 函数 | 口径 |
|---|---|---|
| 记录 → 可选卷 | `recordedVolumesFromDoc(doc, aliases)` | 遥测 `usagePercent` 是「已用」，换成「可用 = 100 − 已用」；没容量记 0、百分比 null，不猜 |
| 剩余百分比 | `freePercentOf` / `freeBand` | 有容量就按 `free/size` 算；<20% 红、20–50% 黄、≥50% 绿、null 灰 |
| 标签 | `storageTags` / `optionTagCounts` | 名字（别名优先，没有才用卷标）+ 类型 + 主机；别名与卷标是同一样东西，不重复挂 |
| 筛选排序 | `filterEditorOptions` | 标签 + 剩余档（≥50/20–50/<20/未知）+ 排序（盘符/可用升降/剩余空间升降/标签）；「不知道」永远垫底 |
| 加载记录 | `tier-dashboard.js:readHostDisksForConfig` | 先读组里的 `host-disks` 文档，读不到退回本机面板缓存，再读不到就降级说明（不假装存储变少） |

筛选状态只活在 `configFilter`（模块内存）里，不写进 `tier-config.json`——它描述的是「怎么看」，
而某层当前挂的卷必须永远显示在该层的 `当前：` 上，不能因为筛掉就一起消失。
配置页顶部常驻这块状态；侧栏同步显示「上次保存已推送 / 未推送」。

**主机磁盘管理页**（2026-12-08）：`web/host-disks-page.js` 纯函数出视图与 HTML，`tier-dashboard.js:renderHostDisksPage`
负责 IO（先 `loadHostDisksDoc`、退 `hostDisksCachedDoc`、再 `/api/hostinfo` 打「本机」标记）；
路由是 `kind: 'host-disks'`（`app.js` 分派、面包屑 `此电脑 / 分层配置 / 主机磁盘管理`、`location.js` 的
`{k:'host-disks'}` hash，刷新后仍在这一页），入口在层位设置块（`data-action="tier-open-host-disks"`）、配置页工具条与侧栏。

原先单开的「主机磁盘（数据组）」页（`kind:'hd'`）并进这一页，只作为页内「按树看」一块的落点：
首屏卡片与侧栏那一项都撤掉，树页面包屑变成 `此电脑 / 主机磁盘管理 / 按树看`，页标题也统一成「按树看」。

| 决定 | 做法 | 原因 |
|---|---|---|
| 只读还是全功能 | 只读；顶部「打开完整面板」= `openHostDisksPanel()` 点顶栏入口 | 识别 SN、改别名、写回只有一套实现、一份状态，避免两处写盘 |
| 分区与卷重影 | 分区优先，盘符（`C:`/`c`/`C` 归一）被分区占掉的卷不再单列 | 同一块空间画两行，容量与百分比看起来像两份 |
| 容量口径 | `freePercentOf` + `freeBand`，与层位设置同一套 | 「剩多少」在两页必须一致，否则用户会以为数据错 |
| 宽窄屏 | `.hd-hosts` `repeat(auto-fill, minmax(360px,1fr))`；≤640px 一列，行内 meta 换到第二行 | 电脑上一屏看多台主机，手机上不横向滚 |
| 读不到记录 | 明确写「数据组与本机缓存都没有」，并给两个按钮；侧栏不写「所有卷都归到了主机」 | 空状态不能说成「没有卷」，那是在编事实 |
| 网盘从哪来 | `/api/drives` 的 `networkDrives`（drive-registry，另一本账），与 host-disks 文档并行读 | 网盘没有盘符、没有遥测，塞进 host-disk 树只会被当成「未归属卷」 |
| 网盘容量 | `parseQuotaSize` 认「1.5 TB / 1000GB / 2,000 GiB」，两段都认得出才算百分比，否则「?」 | 那串是登记时手填的文本；解析不出来按 0% 会误读成「满了」 |
| 网盘编辑 | 卡片上的 `data-action="net-drive-edit"` 走 app.js 原有分支（`driveCache.edit(dir)`） | 登记表单只有一份，页面只提供入口 |
| 隐藏的网盘 | 不列（`visible:false` 只在登记清单里），块下注明 | 与「此电脑」同一口径，避免同一批登记两处不一致 |
| 主机磁盘只有一个入口 | 目录树收进概览页「按树看」，首屏卡片与侧栏那条去掉；树仍走 `kind:'hd'`，只作为页内子视图 | 三个入口看同一份记录、两个都叫「主机磁盘」，用户无法判断该点哪个 |
| 块可折叠 | 每块是 `<details class="tier-block hd-fold" data-hd-fold="name">`，`summary` 上放标题与计数；状态存 `localStorage['zb:host-disks-fold']`（只管块名 + 布尔，脏值当没存过） | 一页九块，全摊开要滚很久；收起是看的人自己的习惯，不该跨端同步进数据组 |
| 所有存储清单 | 卷 / 分区 / 网盘收进同一个 `storages` 数组与同一种行，按名称排序，标签区分来源 | 网盘和卷都能存东西，分成两块会让人以为网盘是「附属信息」 |
| 网盘配额 | `quotaTextOf` 把上传 / 下载 / 剩余 / 重算日拼成一句，原样显示 | 这些都是手填文本，折算成百分比只会编出假数字 |
| 磁盘单独成块 | `hostDisksPageModel` 从 `hostRows[].disks` 抽出 `disks[]`：`serial` 做主键与标题，容量 / 剩余按盘上分区与未覆盖卷合计算 `percent`，分区数 / 卷数只做计数；`diskSpec` 渲染 `.hd-disks-list` 两列卡片（窄屏一列），详情复用 `detailHtml` 并带 SN / 盘 ID / 设备 ID / 主机 / 合计容量 / SMART 容量 / 接口 / 介质 / 健康 / 温度 | 盘是一层独立事实：一块盘可切多个卷、换盘符，按卷或盘符拆行会把同一块盘画成多条；盘身份只认 SN / 盘 ID，`drive` 只是卷的挂载名。盘卡的标签 / 笔记走同一份 `storage-meta.json`，key `disk:<SN>`（退盘 ID / 设备 ID） |
| 卷归盘（含手建盘） | 输入 `diskMap`（`host-disks/volume-disk-map.json`，key 是 `vol:<volumeId>`）；先按 SN / 设备 ID / 盘 ID 对已有盘，对上就把卷并进 `disk.volumes` 并从 `unassigned / orphans` 移除；对不上就造一块 `manual:true` 的盘（SN 必填，型号 / 主机选填），有主机名就挂进那台主机。`sourceFiles` 对人归卷只指 `volume-disk-map.json`，不借目标主机的 `ufs-nodes` 冒充。行上「＋指定磁盘 / 改磁盘 / 解除」就地编辑，保存后只重建 view，不重读遥测 | 清单卷（OpenList 等）和拔盘后的卷常常没有物理盘记录，不给人一个落点，它们永远停在「未归属」；指定是意图事实，不能塞进每次整份重建的 v2 快照 |
| 行内详情 | 每个卷 / 分区 / 网盘行外包 `data-hd-store`，内含默认隐藏的 `.hd-detail`：数据来源指名到具体文件（分区→`ufs-nodes/<uuid>_disks.json`、卷→`struct/<volumeId>.json` 并按主机并上遥测、网盘→`/drive-registry.json`；主机卡片没有逐行 `sourceFiles` 时按主机名 / UUID 去 `view.sources.files` 里对，且只认 `detail/disk` 不拿心跳冒充）、上报 / 更新、读到时间，再按 `FIELD_LABELS` 把原始记录逐字段列出（对象拍平成 `k=v`）；另有一块「读到的 JSON 文件」列出本次读过的 `ufs-nodes/*.json`、`struct/*.json` 与 `host-disks/storage-meta.json`。卷行把 `disk` 一起带上，所有存储与主机卡片里都能说清「这块盘在哪」 | 一条记录里的字段远比行上那几列多，摊在行里会撑爆；放进抽屉才看得下，又不用再开一个弹窗。整页一个来源标签会骗人：卷来自 `struct`、主机来自 `ufs-nodes`，必须逐行指名文件 |
| 打开页面即读设备上报 | `host-disks-live.js`：开页时用 `getRsCredentials()` 直连 RS，读 `ufs-nodes/*.json` → `normalizeUfsNodes` → `mergeHostsWithVolumes`（注册表 / 本机卷身份照旧）→ `buildHostDiskDocument`，得到与写回同构的文档，`from:'telemetry'`；失败按 `数据组文档 → 本机缓存` 降级，原因写进 notes。不发写操作 | 打开一页只为看清楚现状，不该因为看一眼就把数据组改动一遍；现场归并顺带保证「上报过的盘」一定出现，不用先去面板读+写回 |
| 存储标签 / 笔记 | 行内 chip + `＋标签 / 笔记` 就地编辑；存 `host-disks/storage-meta.json`（`{v:1, items:{key:{tags,note,updatedAt}}}`），本机 localStorage 副本兜底；key 用 `vol:<volumeId>` / `part:<主机>/<SN>/<盘符>` / `net:<dir>` / `disk:<SN>`（退盘 ID / 设备 ID）。主机磁盘页额外只读合并 `tags-sharded` 里的网盘标签与卷标签（`sharedTags`）；此电脑磁盘卡读同一份 storage-meta 显示 chip | 不塞进 v2：那份是归并产物，每次写回整份重建，人工标注一定丢；网盘 / 卷的 `public_target` 与发布流程共用分片，不能被复制成第二份真值，所以只合并显示、不回写 |
| 所有存储过滤 | 名字输入 + 标签下拉 + 清空 + `显示 N / N`；只看 `[data-hd-store-row]` 的 `data-hd-name` / `data-hd-tags` 做显隐，不重画、不重建模型 | 每敲一个字都重建 view 会丢输入焦点、还会重算排序；过滤是「看」的状态，不该进数据管道 |

### 2.12 基础设施

| 模块 | 职责 |
|---|---|
| `server/index.js` | HTTP 入口、路由表、静态白名单、请求体限额、POSIX 服务注入 |
| `server/config.js` | 环境变量：HOST / PORT / TOKEN / ACCESS_CODE |
| `server/access.js` | 本机 token 与对外 Basic Auth 的校验 |
| `server/util.js` | 通用小工具 |
| `server/version.js` | 版本指纹与 revision 串行写（防自引用循环） |
| `web/update-checker.js` | 轮询版本、提示更新 |
| `web/config-repo.js` | 数据组 repo 的单一连接点，单向发布给各 store（避免循环依赖） |
| `web/data-group-fs.js` | 数据组 readFile 返回值归一解码（string / Uint8Array / Buffer / Blob） |
| `web/volume-tree.js` | 非本机卷只读浏览：/struct 主机索引 + 卷分片合成树，/file-list 逐目录 |

## 3. 数据放置

四类数据，写入权限严格分开：

| 类别 | 例子 | 谁写 | 能否丢 |
|---|---|---|---|
| 业务事实 | `/ufs/*.jsonl` 节点、`/drive-registry.json`、`/device-registry/*.json` | 用户操作触发 | 不能 |
| 本机草稿 | 选择集 `dirs`/`files`（localStorage） | 用户在清单面板勾选 | 可丢（只影响面板勾选） |
| 投影 | `/struct/*`、`/file-list/*` | 由事实派生（含扫描） | 可重建 |
| 审计 | `/copies/*.json`、`ufs-public-state/*` | 只追加 | 不能（丢了就无法回答「副本在哪」） |
| 缓存 | `codes/cached/`、程序目录 `scan-cache/`（`jobs.db` + `dir-index/<卷>/{dir,hash}.db`）、WMI 缓存 | 本机进程 | 可丢 |

铁律：**投影不可反写事实**。struct 里出现的目录不等于选择集里有它。

同步组布局：

```
/ufs/<加入年份>/ufs-*.jsonl              一份 bundle 一个目录根
/struct/<host>.json                      主机索引（v2）
/struct/<volumeKey>.<时间戳>.json        卷分片（children 树）
/struct/zip-browser.<host>.<volumeKey>.bookmarks.json   书签（固定名覆盖）
/file-list/<volumeKey>/<盘符>/<层级>/files.json
/copies/<targetKey>/<年>/copies-<stamp>.json
/drive-registry.json
/device-registry/<hostKey>.json          身份主体：每台主机一片，多机互不覆盖
/device-registry.json                    旧版单文件（只读迁移来源，不再写）
/host-disks/host-disks.v2.json
/vault                                   共享配置组的 KDBX
```

## 4. 关键流程

### 4.1 打开一个归档

```
点击 zip → /api/zip/open（引擎判定 mime.js）
  ├ zip.js：注册会话，直接读中央目录
  └ 7z：execFile 7z l -slt -p""
失败(加密) → 试缺省密码 → 试 vault 路径指纹密码 → /api/zip/unlock
成功 → /api/zip/tree 拿树 → 前端渲染；读单文件走 /zip/<id>/<内部路径>
```

### 4.2 发布到 N 个目标

```
勾选文件 → 每个 public_target：
  ufs-publish：同卷硬链接 / 跨卷复制 → codes/cached/<t>/data/public/<年>/<bundle>/
  算 hash → webdav-upload：PUT <url+remotePath>/public/<年>/<bundle>/<rel>
  成功 → copy-store 追加 /copies/<targetKey>/<年>/copies-*.json
  失败 → 只进发布历史，不影响其它目标与其它文件
```

配额不足的按时段顺延，任务不丢。

**成功写进 `/copies` 的 `active` 记录就是一份副本**，和层位 `runCopy` 写的同权计入分层判定（口径见 §2.11）。所以同一个文件发到 `Lanzou-1` 和 `WebDav-2`，在 `Archive ×2` 下就是两份已达标，不需要再走层位复制；反过来，少发一个目标就少一份，`diffSpec` 会把它列进待写队列。失败只进发布历史，不产生副本。

### 4.3 清单生成

```
勾选目录 → /api/mft/scan（manifest-scan：一次扫出 tree/files/summaries）
→ manifest-payload 组装（主机索引 + 卷分片）
→ 预览 → 上传到同步组（与「同步收藏」共用同一落盘函数）
```

### 4.4 分层评估

```
数据集（卷映射 + 信任磁盘 + 卷树）
→ 每个文件算副本规格（baseMatrix 按 保留需求 × 使用频度）
→ ensureRules 追加（只增不减）
→ guardrails 改写（G1 许可证、G2 隐私加密）
→ validate 检查（3-2-1-1-0）
→ diffSpec 与现状比 → write 队列 + violations + 容量预检
```

**`validate` 与 `diffSpec` 分工，别混着读。** `validateSpec` 判的是**规则自洽**——规则里有没有写 `offsite` 条目、`copies` 加总与 `hardMinCopies` 是否矛盾；它**不判盘上实际有几份**。「3-2-1-1-0 通过」不等于现实达标，现实达标只看 `diffSpec` 的 `blocked` 与 write 队列。

这个分工曾经被误读成「validate 已经确认合规」：模板 `configs/tier-config.template.json` 是 `Cold×1 + Archive×1`，线上配置是 `Archive×2 + 8 块盘`，两套规则 `validate` 都判通过，而盘上真实份数是另一回事。模板与线上长期不一致就是这么来的——模板只是新装机的起点，**当前口径以线上为准**：`normal.rare` = `Archive×2`，两块不同物理盘（§2.11）。

## 5. 关键算法与约定

**volumeId 解析链**：盘根 `.dir-struct-id` → 卷序列号 → null（前端回退 `<host>::<盘符>`）。只读，绝不写标记文件（`server/hostinfo.js:1-9`）。

**canonical 选择**：主机 `deviceUuid || hostname || deviceName || 'unknown'`；盘 `diskId || serial || uuid`。冲突 fail-closed，不做静默合并。

**copyId 派生**：`fileKey + contentHash + targetId` 哈希。同内容同目标同路径 → 幂等；内容变 → 新 copyId。

**hash 归一**：UFS 带 `sha256:` 前缀，副本记录是裸 hex，比较前统一 `normalizeHash()`。

**扫描安全**：根路径必须 `normalizeLocalPath` + `isPathAllowed`；递归跳过符号链接与 junction，用 realpath 链检测环；深度上限 + 总超时；读不到的分支标 `incomplete`，绝不记 0。

**规则链顺序固定**：base → ensure → guardrail → validate。ensure 只增不减（用 `Math.max` 合并），guardrail 可改写（替换式复制、加密增补），validate 只判不改。

**WMI 缓存**：`Get-CimInstance` 一次 2.8–3.0 秒，是「进此电脑要等」的全部成本；只缓存卷标/DriveType/总容量，TTL 5 分钟，过期后台刷新，缺的盘符当场补一次。

## 6. 接口契约

HTTP 分三组（共 39 条路由）：

| 组 | 路由 |
|---|---|
| 浏览与内容 | `/api/drives`、`/api/hostinfo`、`/api/list`、`/api/fs/allow`、`/api/tags`、`/api/download`、`/api/explorer/open`、`/api/trash` |
| 归档 | `/api/zip/open|unlock|tree|close` |
| 内容直出（非 `/api`） | `/fs/<路径>`、`/zip/<会话id>/<包内路径>`、`/thumb/<路径>`、`/vendor/<固定映射>` |
| 数据与发布 | `/api/drive-cache/{info,save,update,delete,import}`、`/api/mft/{tree,scan,mtimes}`、`/api/ufs/{scan,hash,publish}`、`/api/drive/webdav/{quota,probe,upload}`、`/api/local/state`、`/api/scan/jobs`（GET/POST）、`/api/vault/{create,unlock,entries,password,save,add,delete,lock}` |

约定：

- 大量数据的入口单独放宽请求体（UFS 批量发布可能上千条），其它接口保持 64 KiB 默认上限。
- 静态文件白名单是**根级文件名数组**，新增 `web/*.js` 必须各加一条，否则 404。
- 所有写接口先过 `access`（token / Basic Auth），再过度「路径是否已浏览」。

## 7. 为什么这样选（取舍记录）

1. **一个目录根一份 .jsonl，而不是一个大 JSON**：追加与按需读取可控，单目录损坏不牵连整年数据；年份只做物理分桶，避免同目录被 mtime 拆散。
2. **卷分片带时间戳、主机索引固定名**：分片只增（历史可回溯），索引覆盖写（永远指向当前有效分片）。`zip-browser.` 前缀是为了不覆盖 dir-struct-gen 自己的 `<host>.json`。
3. **投影独立目录、不可反写**：清单是可重建的派生视图，混进事实会让「用户选了什么」不可考。
4. **/copies 只追加**：副本记录是审计事实，改动会破坏「旧 bundle URL 不变」的承诺。
5. **7z 走二进制、zip 走 JS**：7z 能读 rar/tar.gz 等，但只有二进制全支持；zip 走 zip.js 可流式、可写、不落临时文件。
6. **WMI 结果只缓存不阻塞**：见 §5。
7. **分层先只读**：规则争议最大（份数、磁盘独立性、加密触发），先把评估做准、让报告可复算，再谈自动搬动。
8. **数据组由浏览器连、server 只管本机**：server 出问题不会污染云端，云端凭据也不必落到 server 磁盘。
9. **副本记录读取逐组兜底、按已知目标直读**：写回与读回可能不在同一个 app-data 组（换过组、组重建、两个实例并存）。只读选中组时，「账写在别处」会表现成「搬完了但副本数没增加」，接着把已经搬过的文件又列成待办。读侧因此把所有已加载的数据组都读一遍再合并（`readCopyRecordsFromGroups`），按 `id` 去重、同 id 以 `publishedAt` 新的为准，并在有多个组给出记录时明确写进降级提示。另外 `copies/` 这层的目录列表可能落后：新建的目标目录第一次出现时不一定列得到，只按列表遍历会整个目标都漏掉，所以配置里已经点名的目标（层的挂盘、磁盘字典的键）按路径直接读（`extraTargets`）。同理，`copies/` 读失败不再静默当空——只有 `ENOENT/ENOTDIR/404` 才算「还没有副本」，其它错误必须冒出来。
10. **UFS 文件行显示分层副本，且「账没读到」不许写成 0**：分层页与 UFS 树看的是同一份 `copies/` 事实，读法收在 `web/copies-lookup.js`（`readCopiesAll`），行上按 `fileKey` 查（`file-copy-ui.js` 的 `ufsCopyFactBadgeHtml`），显示「副本 N · C: D:」。未连数据组时 `copyIndex` 为 `null`，行上显示「副本 ?」——显示 0 等于断言「一份副本都没有」。同理，分层页在没连组时只说「同步组还没连上」，不再说「数据链路是通的，只缺配置」（`composeTierView` 的 `noGroup`）。
11. **`dir-index` 分三层，判定权收进 Service**：判定散在调用方就会各自漂移——同一个 `unknown` 有人当缓存命中、有人当未命中。所以 descriptor → 判定的唯一算法留在包里；Server 只声明能力，Store 只管存取。代价是包必须承认「能力可能缺失」，`mtimeMs: null` 是合法状态而不是错误。

## 8. 已知设计债

- 物理盘信息有此采集但未进身份注册表，tier 也未读 → 「不同磁盘两份」无法判定。
- `sameVolume()` 只比 `path.parse().root`（盘符），判的是硬链接合法性，不是副本独立性。
- `sanitizeRegistry` 会丢弃没有对应 kind 的标识（如 `\\.\PHYSICALDRIVEn`），物理盘无法成为一等身份。
- 主机 canonical 优先级在两处实现不一致。
- `scan-jobs` 的目录级缓存仍走 `dir-index` 0.1 的 `openScanIndex`：它比 Service 多需要「逐目录 batch（带 parent/depth）、`totalSizeOnDisk`、每任务超时」，所以 0.2 的表面还没能替掉它。`src/indexer.js` 与 `openScanIndex` 因此暂不删除，等这批信息迁进 Service 后一起清。
- `host-disks.v2.json` 的 `telemetry.diskId` 被填成卷 ID，而归并逻辑把它当归并键。
- 清单同步的幂等修复未合入主干。
- 业务动作仍集中在 `web/app.js`（路由、渲染、身份换算、存储调用混在一起）：副本写入、UFS 加文件、卷身份各有第二份实现，且无法脱离 DOM 做单测。拆分方案见 `module-design.md`（设计稿，未实现）。
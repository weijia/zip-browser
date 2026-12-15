# 概念统一与模块全局设计

- 日期：2026-12-15
- 状态：待批准
- 影响范围：`docs/`（术语权威）、`web/`（读侧与命名）、`server/`（路径工具）、`packages/`（新增两个包）

## 1. 为什么现在做

不是一个词写得不好，是同一个词在不同地方指了两件事，然后这件事会变成 bug。

实测到的四处冲突：

1. **`fileKey` 有五个生成器**：`copy-store.js:34 volumeFileKey`、`tier-model.js:374 fileKeyForNode`、`copies-backfill.js:77 fileKeyFromBundle`、`app.js:1442 fileKeyForLocalPath`（私有）、`ufs-store.js:35 entryId`（语义不同却被当成同类用）。
2. **路径工具有四套**：`server/platform.js` 的 `createPathTools`、`packages/dir-index/src/paths.js` 的 `normalizeAbs/absKey/joinRel/isUnder`、`web/storage-ref.js` 的 `vol:`·`net:`、`web/copy-store.js` + `web/tags/paths.js` 的落地路径与标签键。四套各有一套规范化规则。
3. **`entryId` 三处同名不同义**：UFS 包条目键、密码库条目、UFS 存储的另一种条目。
4. **两套状态枚举并存且互不相识**：副本记录的 `status`（`active/skipped/conflict/missing/deleted/failed`）与核对结果的 `presence`（`present/ghost/unknown`）。

造成过的真实故障：`planRedundancy` 把 `unknown` 排除在份数之外 → 盘没插上时「明明有副本」被判成 0 份 → 原版永不进入退役区。修的是判定，根在「没核到」到底是事实还是状态没有定义。

结论：模块边界无法在概念有歧义时定下来。先定概念，再让模块与包从概念推出来。

## 2. 目标 / 非目标 / 反目标

**目标**

- 一张术语表：一个概念一个词、一个身份规则、一个权威属主。
- 概念落成代码：枚举、校验、身份构造集中在一处，任何人写新代码只能用这一处。
- 新写入只写新名；读取新旧都认；历史数据一条不改。
- 模块与包边界由概念分组推出，不由界面功能推出。
- 依赖方向单向、可机检（无环、无反向跨区）。

**非目标**

- 不改已有持久化数据，不做历史记录迁移。
- 不改界面文案、布局、交互。
- 不做「双写镜像」（同一条记录同时写新旧两个名）。
- 不在本轮重命名既有持久化字段。

**反目标（技术上能跑也算失败）**

- 术语表退化成「别名大全」：一个概念挂五个旧名而不指定哪个是权威名。
- 兼容层扩散：旧名兜底出现在多处，而不是收敛在一处适配函数里。
- 模块仍按界面功能切：`tier-*`、`manifest-*`、`host-disks-*` 各自成包。
- 为了「统一」引入大小写折叠、路径模糊匹配或近似比较。

## 3. 约束（可核对的事实）

- 数据组跨机共享，每台机只写自己那片：`/device-registry/<hostKey>.json`。别人的片不复制、不覆盖。
- `cpp-daemon` 不直连同步组，只把遥测经本机 HTTP 交给服务端（`tray-app/cpp-daemon/reporter.cpp:1197` 注明口径与本仓 `docs/local-telemetry-upload.md` 一致）。
- 浏览器无构建、原生 ESM，裸包名必须靠 importmap 或 `/vendor/*` 映射（先例：`server/index.js:74` 把 `/vendor/zen-fs-config.js` 指到 `node_modules`）。
- `dir-index` 是已发布的公共包（0.2.1），语义是通用目录索引，不得反向依赖本仓概念。
- `fileKey` 严格相等：实测 7887 个 bundle 节点与 80 条真实副本记录 80/80 精确命中，只差大小写的 0 条；代码里 `fileKey` 相关路径没有任何大小写折叠。
- 记录级版本字段已存在：副本记录是 `{ v: 1, kind: 'copy', id, fileKey, ... }`，注册表是 `{ v: 1, devices: [] }`。

## 4. 方案选择

三条路，用户选的是 C 的强化版。

| 方案 | 做法 | 代价 |
|---|---|---|
| A 只做文档共识 | 旧名全留，靠薄映射 | 零风险，但代码里长期两套词，新代码照样会长出第 6 个 `fileKey` |
| B 连标识符一起改名 | 函数名与字段名收敛 | 彻底，但要动已同步的字段，属跨机迁移，工时与风险大一个量级 |
| **C+ 读双写新（选定）** | 持久化字段不动，新写入只用新名，读取新旧都认 | 需要一个可验证的退场条件，以及一个能报出旧名使用点的巡检 |

选 C+ 的理由：数据字段是跨机共享资产，改名要全网一次性对齐；接口与内存层可以随版本渐进。C+ 比 C 多了「新写入只用新名」这一条，否则旧名会被无限续命。

明确否决：双写镜像。同一条记录挂两个名会让「哪个权威」变糊，且传输量长期翻倍。

## 5. 术语表

七组。每行的「属主」指谁有权写这个事实，别人只能读。

### 5.1 设备与遥测

| 概念 | 回答什么问题 | 身份规则 / 属主 | 现有落点 | 旧名（禁用） |
|---|---|---|---|---|
| 主机 host | 这是哪台机器 | `deviceUuid`（UUID，稳定不变）/ 该机自己 | `web/device-schema.js`、`/device-registry/<hostKey>.json` | machine, pc, node, client |
| 主机键 hostKey | 注册表按哪片存 | 规范化主机名 + MachineGuid 前 8 位，拿不到就只用主机名 / 该机自己 | `device-store` 片名 | shardOwner, hostKeyOf |
| 本机标识 localDeviceId | 本机认自己是谁 | 只读本机配置，**不进同步组** / 本机唯一 | `web/ufs-local-id.js` | uuid, deviceId |
| 采集器 agent | 谁在报遥测 | 无独立身份，按主机挂 / 本机 | `tray-app/cpp-daemon` | daemon, collector, reporter |
| 遥测快照 telemetry | 某机某刻的容量事实 | `hostKey` + 采集时刻 / 该机 | `host-disks/*`、`web/host-disk-merge.js` | report, usage, diskInfo |

### 5.2 位置

| 概念 | 回答什么问题 | 身份规则 / 属主 | 现有落点 | 旧名（禁用） |
|---|---|---|---|---|
| 物理盘 disk | 这块硬件是谁 | `serial`（如 `WD-WCAZAK926835`）/ 采集它的主机 | `server/hostinfo.js`、`device type=disk` | hdd, drive, physicalDisk |
| 卷 volume | 这块可写空间是谁 | `volumeId`（如 `A47A-8033`）/ 挂载它的主机 | `device type=volume`、`tier/config` | partition, disk（混用） |
| 盘符 letter | 本机怎么挂的 | 无身份，换机就变，禁止当键 | `web/volume-letters.js` | driveLetter, mount, root |
| 网盘 netDrive | 网络那一端是谁 | 名字（`WebDav-2`、`Lanzou-1`），与后端类型共命名空间 / 登记它的主机 | `web/drive-cache.js`、`/drive-registry.json` | remote, cloud, backend |
| 存储引用 storageRef | 到哪个存储 | `vol:<volumeId>` 或 `net:<name>`，由卷/网盘派生 / 派生 | `web/storage-ref.js` | volumeKey, ref, prefix |
| 路径 path | 具体到哪个位置 | 四种写法，见 §6.2，参数名不得只叫 `path` / 派生 | `platform`、`storage-ref`、`copy-store` | rel, nodeRel, remoteRel, localPath |
| 文件键 fileKey | 同一份文件在两台机上怎么认成同一份 | `vol:<volumeId>/<卷相对路径>`，严格相等、不折叠大小写 / 由卷与相对路径派生 | 5 处生成器，收敛到 `path-identity` | 五个生成函数名 |

### 5.3 对象

| 概念 | 回答什么问题 | 身份规则 / 属主 | 现有落点 | 旧名（禁用） |
|---|---|---|---|---|
| 文件 file | 哪一个内容实体 | 位置由 `fileKey` 定，内容由 `contentHash` 定 | — | item, entry, node（包内除外） |
| 原版 original | 要长期保留的那份 | `fileKey` / 它所在的层 | `tier-placement` 的 `sourcePath` | source, master, primary |
| 副本 copy | 备出来的那份 | `copyId = cp_<sha1(fileKey\0hash\0targetId)[0:20]>`，派生键 / 写入它的主机 | `/copies/<target>/<年>/copies-<stamp>.json` | replica, backup, duplicate |
| 副本记录 copyRecord | 一次落地的账 | `copyId` 唯一 | 同上，`{ v:1, kind:'copy', ... }` | copies entry |
| UFS 包 bundle | 一次采集的快照包 | `bundleId`（时间戳 + 随机六位）/ 采集它的主机 | `/ufs/<年>/<bundleId>.jsonl` | snapshot, 快照 |
| 包条目 bundleEntry | 包里的一个节点 | `entryKey = source + name` / 包所属主机 | `ufs-store.js:35 entryId` | entryId（与 copyId 混用） |

`entryKey` 与 `fileKey` 不可互换：前者是「哪个来源的哪个包」，后者是「哪个卷上的哪个文件」。

本机源（`source.kind = 'local'`）是历史遗留形态：当前代码只有卷源会建条目（`ufs-volume-stats.js:5` 明确把它标为「旧格式」），实测卷源的两条构造路径（发布侧 `volumeFileKey` 与包侧 `entryId + fileKeyFromBundle`）在四组入参上逐字节一致，只有本机源不一致。所以规范形态只有 `vol:` 一种，`local:` 键只出现在旧包里，按**禁写 + 重采收尾**处理，不建永久兼容层。

### 5.4 标记

| 概念 | 回答什么问题 | 身份规则 / 属主 | 现有落点 | 旧名（禁用） |
|---|---|---|---|---|
| 标签 tag | 谁被标成什么 | `tagKey`（作用域 + 短哈希）/ 打标的主机 | `web/tags-sharded.js` | label, mark, flag |
| 绑定 binding | 标签挂在哪类作用域 | scope：目录 / 卷 / 网盘 / 包 | `web/tags/bindings.js` | scope binding |
| 别名 alias | 同一实体的另一个名字 | 别名 → 规范 ID，取并集不取覆盖 / 看见它的主机 | `device-registry.aliases` | aliasList, nick |
| 清单 manifest | 哪些目录要纳入 | `payloadSignature` 判内容是否真变 / 发起同步的机 | `struct`、`file-list` 分片 | collection, fav, selection |

### 5.5 策略

| 概念 | 回答什么问题 | 身份规则 / 属主 | 现有落点 | 旧名（禁用） |
|---|---|---|---|---|
| 层 tier | 这份内容该待在哪 | 层名 `Stage/Hot/Warm/Cold/Archive`，是配置不是事实 | `tier/config/tier-config.json` | level, class, zone |
| 要求层 requirement | 至少要几份、在哪类层 | 别名 + `ret:` / `use:` 语法（如 `normal` + `rare`） | 同上 | policy, rules, spec |
| 退役判定 retire | 原版能不能删 | 派生：份数凑够且源已核到，不存盘 | `web/tier-placement.js` | delete, cleanup, evict |
| 目标 copyTarget | 副本写到哪个存储 | `targetId` | `copy-store` | target（混用） |
| 目标层 tierTarget | 层要往哪个层搬 | 层名 | `tier-*` | target（混用） |

「目标」必须拆开：一个是落地存储，一个是搬运方向，现在两处都叫 `target`。

### 5.6 事实

| 概念 | 回答什么问题 | 身份规则 / 属主 | 现有落点 | 旧名（禁用） |
|---|---|---|---|---|
| 内容哈希 contentHash | 内容是不是同一份 | sha256 十六进制小写 / 算它的主机 | `index-service`、副本记录 | hash, digest, checksum |
| 体积 size | 有多大 | 字节整数（不带单位后缀） | 各处 | bytes, length, sizeBytes |
| 存在态 presence | 那份东西现在在不在 | `present / ghost / unknown` 三值 / 核对它的主机 | `tier-dashboard.js:1881 probeCopyExistence` | exists, found, missing |
| 记录状态 status | 这笔账处在什么阶段 | `active/skipped/conflict/missing/deleted/failed` 六值 / 写入它的主机 | 副本记录 | state, result |
| 核对时刻 verifiedAt | 这些事实是什么时候的 | 毫秒时间戳 | 各处 | checkedAt, at, ts |
| 未核到 unverified | 有账但盘上没核到 | 计数，不是状态 | `tier-placement` | missing（旧用法） |

`presence=unknown` 是**事实的缺失**，不是「文件没了」；`status=missing` 是**账上的判断**。两者不可互相赋值。

### 5.7 运行

| 概念 | 回答什么问题 | 身份规则 / 属主 | 现有落点 | 旧名（禁用） |
|---|---|---|---|---|
| 连接 connection | 数据组连上没有 | 进程内句柄，无持久身份 | `web/manifest-sync.js` | fs, group, conn |
| 分片 shard | 只追加的记账单位 | 前缀 + 时间戳 + 随机；写完不可变 | `tags-sharded`、`copies`、`ufs` | chunk, part, segment |
| 缓存 cache | 能不能省掉一次读 | 键 = 文件键 + 内容版本；无上限、不淘汰 | 待建 `data-cache` | memo, store |
| 批任务 job | 一批动作的进度 | `jobId` | `server/scan-jobs.js` | task, batch |

## 6. 命名规则

1. 时间字段一律 `…At`，值一律毫秒整数；禁止 `time`、`ts`、`checkedAt` 混用。
2. 体量字段一律字节整数，名字里不带单位；`sizeBytes` 这种带单位的只在读外部数据时存在于局部变量。
3. 标识字段以 `Id` 结尾（`copyId`、`deviceUuid`），键字段以 `Key` 结尾（`fileKey`、`entryKey`、`tagKey`）。
4. 集合字段复数，单数只放单个实体。
5. 枚举只增不改义：要加值，加新枚举；已发布的值永不复用。
6. **四种路径必须分开命名**：
   - `absPath`——本机绝对路径（`D:\...`），只在服务端有
   - `volumeRel`——卷内相对路径，不带盘符与卷
   - `bundleRel`——包内相对路径
   - `remotePath`——远端存储里的路径
   任何函数参数名不得单独叫 `path`、`rel`、`nodeRel`。
7. 一个概念一个英文词。旧名只能出现在兼容层的读取分支里，且必须带 `legacy` 前缀。

## 7. 兼容协议（读双写新）

**写**：只写新名。记录级 `v` 从 1 升到 2，`kind` 保持不变。不写镜像字段。

**读**：按 `v` 分支。

- `v >= 2`：只认新名，缺字段视为缺省，不猜。
- `v === 1` 或 `v` 缺失：读旧名，转换成新名后交给上层。
- 同一记录新旧两处都有值却不一致：以新名为准，计一次 `legacyConflict`，巡检可查。

**老机保证**只有两条：不崩、不覆盖（各写自己那片）。不保证老机读懂新字段——这是升级驱动，不是兼容承诺。

**退场（修正，见 §7.1）**：读侧旧名分支不会自然消失，只能用「收敛到唯一一处」来控制，不能指望删掉。

**已有的 0 号版本**：`copies-lookup.js:18` 已经在做 `[TIER_CONFIG_PATH, TIER_CONFIG_LEGACY_PATH]` 双路径兜底，就是这套协议的雏形，只是没写下来。

### 7.1 旧名分支会不会被删掉

不会，除非某类对象整体退役。原因是分片只追加、历史记录一条不改：2026 年的旧片永远在数据组里，读到它就永远需要兜底。所以「退场」不是删除，是**收敛**：

1. 旧名读取只允许出现在一处（`web/legacy/read-*.js`），其它任何文件出现旧名即视为缺陷，巡检可机检。
2. 唯一的删除情形是对象级退役：某类分片整体移出读取路径（例如归档到不再参与统计的位置），该类型的 `legacy` 适配随之删除。

一个字段没被改名，就没有旧名分支。兼容成本只发生在真要改名的字段上，所以「该不该改名」本身要算账：改一个字段换来一个永久适配层。


## 8. 概念 → 模块 → 包

概念先落成代码，模块才长得出来。

**概念库（新）**：`web/concepts/*.js`，只放枚举、校验、身份构造，不读写、不碰 DOM。

- `device.js`、`location.js`、`object.js`、`mark.js`、`policy.js`、`fact.js`、`runtime.js` 各对应一组
- 导出形如 `PRESENCE`、`COPY_STATUS`、`makeFileKey()`、`parseStorageRef()`、`isValidBundleId()`
- 所有校验只在这里实现一次；别处出现第二份即视为缺陷

**三层依赖（只允许向下）**

```
视图（tier-view / copy-view / host-disks-*）
   ↓ 只读
门面 data-access（readCopyIndex / copiesOf / readBundles / readTierConfig）
   ↓
引擎 path-identity（位置组）  sharded-store（运行组：分片）  data-cache（运行组：缓存）
   ↓
概念库 concepts/*（纯类型、校验、身份构造）
```

**包边界**

| 包 | 内容 | 是否发布 | 理由 |
|---|---|---|---|
| `dir-index` | 目录索引缓存 | 已发布 0.2.1 | 通用、零依赖、不涉本仓概念 |
| `@zip-browser/path-identity` | 位置组全部规则：四种路径、`fileKey`、`samePath`、`bundleDestSegments`、`ufsTagKey` | 发布 | 服务端也要用（现有 4 条反向依赖里有 2 条是它） |
| `@zip-browser/sharded-store` | 分片枚举 / 读 / 追加 / 封口 / 合并 | 发布 | 浏览器侧通用，注入式 fs 接口 |
| `data-access` | 门面 + 缓存 | **暂不发布** | 含业务 schema，发布等于把数据格式承诺给外部 |

用 npm scope 而不是裸名：`path-identity`、`sharded-store` 这类通名在 registry 上几乎不可能拿到。

浏览器解析用 importmap 指向 `/vendor/<包>.js`，服务端加一条静态映射（照 `server/index.js:74` 的先例），改包不需要改任何 import 语句。

## 9. 分阶段落地

| 阶段 | 内容 | 完成判据 |
|---|---|---|
| 0 | 本文件定稿，术语表成为权威 | 用户批准 |
| 1 | 概念库 `concepts/*`，零行为变更；巡检脚本能列出全部旧名使用点 | `npm test` 基线不变；巡检输出旧名清单 |
| 2 | `path-identity` 合并四套路径工具与五个 `fileKey` 生成器 | 行为等价，用例表全绿（含刻意失败用例） |
| 3 | 读双兼容 + 新写入 `v: 2`，先在副本记录一种上试点 | 旧记录读出结果与改前逐字段一致 |
| 4 | `sharded-store`，接入并发读与缓存 | 二次读同一切片的 `readFile` 调用数为 0 |
| 5 | 门面 `data-access`，视图层改走门面 | 视图层不再直接 import `copy-store` / `ufs-store` |

每阶段独立可回退。任一阶段发现问题，退回到上一阶段而不是在阶段内打补丁。

## 10. 留给实现者的判断

- 概念库要不要同时产出 `.d.ts`，供 C++ 侧或 TS 侧核对（现在没有 TS 消费者）。
- `legacyRead` / `legacyConflict` 计数落哪：localStorage 还是本机文件。倾向本机文件，因为它要跨机器汇总才有意义。
- `data-access` 的缓存是否复用 `dir-index` 的 Store 抽象，还是独立一套键值。
- 术语表是否要在 `docs/` 单独成篇（`docs/concepts.md`）并从本文件引用，避免设计文档被当成术语手册查。

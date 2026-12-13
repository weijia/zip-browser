# UFS public 标签文件发布到 public_target 网络存储

更新时间：2026-11-27（第四轮：onenav 读写侧同步改造）
状态：需求 + 设计 + **第一、二、三阶段实现完成**（发布功能 + onenav 分片读写 + UFS 树内打标签；旧标签迁移未做）
适用代码：`C:\codes\nodejs\zip-browser`（前端 `web/`，服务端 `server/`）、`C:\codes\nodejs\onenav`（`src/components/apps/filebrowser/`）

实现落点：
- zip-browser：`web/tags-sharded.js`、`web/ufs-public-publisher.js`、`server/ufs-publish.js`；`web/app.js`（UFS 页发布按钮、网盘卡片标签按钮、命令入口）、`server/index.js`（路由 + 静态白名单）、`tests/ufs-public-publish.test.mjs`。
- onenav：`src/components/apps/filebrowser/sharded-tags.ts`（与 zip-browser `tags-sharded.js` 逐字对齐）、`fetch.ts`（`getFileTags/putFileTags`）、`ufs.ts`（`readUfsTags/putUfsTags`）、`sharded-tags.test.ts`。
验证：zip-browser `npm test` 214 项、`npm run dist` 成功；onenav `npm test` 201 项（新增 10 项）、`npm run build` 成功。

## 0. 口径修正（先读这一节）

1. **磁盘/文件用户标签**的事实源是同步组数据组里的 `app_data/folders/file-tags/<key>.json`（旧单片格式；新格式见 §3.0）：
   ```json
   { "tags": { "C:/Photos/2024": ["旅行", "public"] } }
   ```
   `<key>` = `volumeId`（有 `.dir-struct-id` 时即 UUID，否则卷序列号 / `主机::盘符` 经安全化）。旧片的路径键是 host-relative；统一后新片改用**卷内相对路径 `rel`**（§3.0a），旧片只读兼容。
2. **UFS 快照标签**的事实源是**并列的** `app_data/folders/ufs-tags/<ufsTagKey>.json`，不是 `file-tags/`，也不是 zip-browser 自己的 `/annotations.json`：
   ```json
   {
     "version": 1,
     "bundleId": "vol:<volumeId>/<rel>",
     "updatedAt": 1730000000000,
     "tags": {
       "": ["public"],
       "子目录/文件.jpg": ["public", "精选"]
     }
   }
   ```
   根节点 `rel` 为空串；写侧是 onenav `UfsView`，读侧实现在 `onenav/src/components/apps/filebrowser/ufs.ts`。
3. 本需求只消费 **UFS 快照标签里的 `public`**；不读 `annotations.json`，不把 `public` 写回 bundle，也不改写 `file-tags/`。
4. **网络存储目前没有打标签功能**：`/drive-registry.json` 的条目字段里没有 tags，卡片也没有入口。因此 `public_target` 是本次要新增的能力，不能假设已经存在。
5. **全局写入原则（2026-11-27 确认）**：所有写进数据组的可变数据一律**按年目录分片**，且**只追加新文件、不修改已有文件**。这条原则适用于标签、网络存储标签、发布状态、迁移记录；已有的 `/ufs/<年>/ufs-*.jsonl` 就是符合该原则的范例（`ufs-store.js` 注释：「所有文件只新增、不改写」）。

## 0.5 全局写入原则：按年分片 + 只追加不覆盖

- 统一路径形态：`<类别>/<身份>/<年>/<时间戳>-<随机后缀>.json`；没有稳定身份的类别用 `<类别>/<年>/...`。
- 每次变更**新建一个片**；覆盖、原地修改、删除已有片都属于违规。删除标签表示为追加一条 `remove` 事件，不删旧片。
- 片名用 `YYYYMMDD-HHMMSS-<6 位十六进制随机>`，与 `web/ufs-store.js:shardFileName()` 同风格，避免多端并发撞名。
- 读取侧统一动作：**列举所有年目录** → 取片 → **按片名字符串升序排序** → 重放合并成当前状态。不用文件系统 mtime，也不用片内 `at`/`host` 参与排序——片名本身就是可比较的确定性键，两端排出的顺序天然一致。**读取侧必须能合并多片**，这是本原则的配套要求，不是可选项。
- **时间精度不需要严格（回答「跨主机时间需要这么严格吗」）**：年份目录只是**物理分桶**，目的是别把一个目录塞太多文件；某片因时钟偏差落到相邻年份目录也无妨，因为读取侧枚举所有年份。真正需要"顺序"的只有同一 key 的多次事件谁覆盖谁——只要**所有主机按片名排出的顺序一致**，结论就一致。两台主机时钟不同确实可能把"真实上谁更晚"判反，但这只在两台机器于偏差窗口内写**同一个 key** 时才有影响：这种情况极罕见，而且结果是两端一致地选了其中一份，不会各自算出不同状态。**因此不引入 `seq`、逻辑时钟或服务端发号**；片内 `at`/`host` 保留作审计来源，不参与排序。所谓"onenav 同步改造片序"因此只是要求它**按片名排序、能跨年目录枚举**，不需要实现复杂比较器。
- 结论：`file-tags/<volumeId>.json` 这种「一卷一文件、整表覆盖写」**不符合**本原则；`volumeId` 作为身份**段**（目录名/文件名前缀）仍然合理，因为它是跨主机一致的稳定卷身份。改为 `file-tags/<volumeId>/<年>/tags-<ts>-<rand>.json`。
- **时间桶何时从「年」升到「年-月」**：单个年目录预计超过 300 片或超过 2 MB 时加一层 `<YYYY-MM>/`（打标签这类高频小写入属于此类）；读写代码必须按「枚举所有年 / 年月目录」实现，不写死层级。**历史片不迁移**：已写入的仍留在年目录，只有新片进月目录，因此读侧排序必须按片名（片名含完整 `YYYYMMDD-HHMMSS`），不能按路径排序。哪些类别按月、哪些保持年、哪些根本不该进数据组，见 `my-data/docs/formats/data-group-inventory.md`。
- **合并的语义是「整月封口」，不是「把旧片拼成一片再删掉」**：封口只新写一个 `merged` 片（带 `period: 'YYYY-MM'`），读侧看到就对该月桶二选一、跳过桶内普通片；旧片默认保留，删除是独立的 `reclaim` 动作。只封「当前月减 2」及更早的整月，判定用片名月份而非墙钟，两端结果才一致。老读取方把 `merged` 片当普通片重放仍然正确（幂等），只是变慢。
  - 实现在 `web/tags-sharded.js`：`listShards`（年 + `年/月` 两级枚举、按片名排序）、`shardPeriod`（片属于哪个月）、`planShards`（桶级二选一裁剪，返回 `kept`/`skipped`/`sealedPeriods`/`anomalies`）、`isSealablePeriod`、`sealPeriod`（只写不删；`force` 可越过月份门槛）。
  - 封口片里带 `sealed: [被收编的片名...]` 作为声明清单。读侧若发现同月有**没被声明**的普通片（有端离线很久才补写，片名可能早于封口时间，不能靠时间比较），该桶降级全读并记 `anomaly: late-shard`，同时丢弃封口片本身，避免事件重复重放。`force` 重封以旧封口片内容为底、只收编清单外的片，`sealed` 取并集（旧片被 reclaim 删掉也不丢内容）。
  - 写入侧落到月层：`setFileTags`、`setUfsNodesTags`（`{ ...options, monthly: true }`）；`setVolumeTags`、`setNetDriveTag(s)`、`appendCopyRecords` 保持年层。
  - `web/copy-store.js:readCopyRecords` 也走 `planShards`，副本批片将来封口时读侧自动跳过旧片；`readCopyShardInventory` / `planSupersededShards` 仍直读 `listShards`（要看到全部物理片）。

## 1. 背景与目标

zip-browser 能把本地目录/文件以 UFS bundle 形式登记到数据组 `/ufs/<年份>/ufs-*.jsonl`；onenav 能给 bundle 的任意节点打用户标签。用户希望把其中标记为 `public` 的文件，放到一个被标记为 `public_target` 的网络存储里，作为一次明确的“发布”动作。

本轮明确不做定时：不要 `setInterval`、不要后台轮询、不要自动运行。触发方式是一个**手动按钮**，另留一个可编程命令入口，便于以后接命令或自动化。

## 2. 需求

### P0 必须满足

1. **手动触发**
   - UFS 页面提供“发布 public 文件”按钮。
   - 点击后先做预检并显示摘要，用户确认后才执行。
   - 没有定时器；页面打开、关闭、刷新都不会自动发布。

2. **来源识别**
   - 枚举数据组 `/ufs/<年>/ufs-*.jsonl`。旧格式 `/ufs/<年>/ufs-*.json` 分片本期不解析，但**预检摘要必须列出有多少个旧分片被跳过**，不能静默忽略（§2 非目标 4）。
   - 用 bundle 的 `meta.id` 按 `ufsTagKey` 规则定位 `/ufs-tags/<key>.json`，读取 `tags` 映射。
   - **大小写敏感**：标签字符串严格匹配 `public`（`Public` / `PUBLIC` 不算），路径 `rel` 也保留原始大小写、严格比较（§3.0a）。
   - 节点命中规则：
     - 根节点 `rel === ''` 带 `public` → 该 bundle 内全部文件节点；
     - 目录节点带 `public` → 该 `rel` 前缀下的全部文件节点；
     - 文件节点带 `public` → 仅该文件节点。

3. **目标识别（支持多目标）**
   - 新增网络存储标签能力；给网盘登记条目打上 `public_target`。
   - 精确按 `public_target` 匹配（大小写敏感）。
   - 命中 0 个：提示“未找到目标”，不写任何文件。
   - 命中 1 个：发布到该目标。
   - 命中 **≥2 个：发布到全部目标**（扇出），不再报错。每个目标有独立的幂等状态与结果；某个目标失败只影响该目标，其余目标继续。预检摘要列出全部目标名，用户确认的是这一整批目标。

4. **发布动作（优先硬链接，跨卷回退复制）**
   - `cached/<dir>/data` 是**本机中转站**，不是网盘本体；网盘不可达时它仍在本机，因此在同卷时可以用**硬链接**代替复制：目标路径与源文件指向同一份数据字节，不占额外空间，上传器照常读到内容。
   - 规则：
     1. 源与目标缓存根**同卷**（Windows 同盘符且同文件系统）→ 用 `fs.link()` 建硬链接；
     2. **跨卷** → `EXDEV`，自动回退为真实复制（`fs.copyFile()`）；
     3. 链接失败（权限、平台不支持等）→ 回退复制；
     4. 结果里记录实际用的 `method: 'link' | 'copy'`，便于审计。
   - 不默认使用**符号链接**：Windows 创建符号链接通常需要开发者模式或管理员权限；跨盘符后绝对目标路径会随盘符漂移失效；源卷未挂载时变悬空链接；部分上传/备份工具默认跳过符号链接。若确实需要，作为显式配置项 `linkMode: 'symlink'` 后续再加，不进本期默认路径。
   - 目标路径 `<目标缓存根>/data/public/<年>/<bundleKey>/<rel>`：**保留原目录层级，并在 `public/` 下先按年分片**。`bundleKey` = `ufsTagKey(bundleId)`，与标签文件同名，避免同源多次加入互相覆盖。
   - `<年>` 取 **bundle 的加入年**（即从 `/ufs/<年>/` 枚举到该 bundle 的那一年），不取文件 mtime 年：加入年稳定，文件 mtime 变了也不会让目标路径搬家、留下孤儿文件。年份从 UFS 枚举时顺带得到，不需要额外读数据。
   - 分层顺序固定为 `public/<年>/<bundleKey>/<rel>`：顶层是少量年份目录，中间隔离来源，底层保留原始相对路径。
   - 目标路径必须做安全化：拒绝绝对路径、`..`、盘符、尾部空格/点；只保留相对段，重复段折叠，不跟随符号链接逃逸。
   - 不改写 UFS bundle、不改写标签文件、不改动源目录。硬链接下修改源文件会同步影响中转文件；若源文件被"写临时文件+改名"方式替换，硬链接会留住旧 inode，靠 §4.4 的 hash/size/mtime 复检发现并重建链接。

5. **幂等**
   - 数据组写入发布状态片，按 `bundleId + '|' + rel + '|' + target` 记录 `{ hash, size, mtime, method, publishedAt }`（多目标各自独立，§3.4）。
   - 节点有 `hash` 时以 hash 为准；没有 hash 时先算 SHA-256 再比较。
   - 状态一致且目标文件存在时跳过；不一致时覆盖目标文件并更新状态。

6. **失败隔离**
   - 单个文件失败（源不存在、卷未挂载、权限不足、目标目录不可写）只记失败，不中断整批。
   - 结果摘要给出：总数、成功、跳过、失败，以及失败原因列表。

### P1 应该满足

1. 预检阶段显示：命中文件数、目标网盘名、预计字节数、将跳过数。
2. 执行过程显示进度，结束后保留最近一次结果摘要。
3. 提供可编程命令入口（例如 `window.zb.runPublicPublish()` / 自定义事件），供后续命令行或自动化调用；它与按钮走同一段逻辑。

### 非目标

1. 不做定时、不做后台轮询、不做页面关闭后继续运行的任务。
2. 不实现“取消 public 标签就删除目标端文件”；默认只停止更新。
3. 不处理 bundle 中 `source.kind === 'zip'` 的节点：包内条目不是磁盘上的独立文件，既不能硬链接也不能直接复制，必须先解包到临时文件；本期跳过并在结果里逐条标注，不静默忽略。外层 `.zip` 文件本身若作为 UFS 文件节点出现，按普通文件处理。
4. 不处理旧格式 `/ufs/<年>/ufs-*.json` 分片：它只有条目摘要、没有节点级 `rel`/`hash`，无法可靠定位到单个文件；本期跳过，但预检报告其数量。
5. 不通过 RemoteStorage HTTP PUT 直接写远端；本设计的写入端是本机受控 API + 网盘缓存目录。不默认使用符号链接（理由见 §2 P0-4）。
6. 不修改 `file-tags/` / `ufs-tags/` 的既有语义。

## 3. 数据与格式约定

### 3.0 三类标签的分片改造（与 onenav 共用的数据组）

按 §0.5 原则，三类标签统一改成「`<类别>/<身份>/<年>/<ts>-<rand>.json` + 事件片」：

| 类别 | 新路径 | 片内关键字段 |
|---|---|---|
| 卷/文件标签 | `file-tags/<volumeId>/<年>/tags-<ts>-<rand>.json` | `{version, at, host, events:[{op:'set'\|'remove', rel:'Photos/2024', tags:[...]}]}` |
| 卷自身标签 | `volume-tags/<volumeKey>/<年>/tags-<ts>-<rand>.json` | `{version, kind:'volume-tags', at, host, volumeId, events:[{op:'set'\|'remove', rel:'', tags:[...]}]}` |
| UFS 快照标签 | `ufs-tags/<bundleKey>/<年>/tags-<ts>-<rand>.json` | `{version, at, host, bundleId, events:[{op:'set'\|'remove', rel:'子目录/a.jpg', tags:[...]}]}` |
| 网络存储标签 | `net-drive-tags/<netDriveKey>/<年>/tags-<ts>-<rand>.json` | `{version, at, host, events:[{op:'set'\|'remove', tag:'<任意标签>'}]}`；`public_target` 是其中一个普通标签 |

- `<bundleKey>` = `ufsTagKey(bundleId)`，与 UFS 标签现状同名规则。
- `<netDriveKey>` = `netDriveKey(dir)`：网盘登记名允许中文，而字符净化只会保留 `[A-Za-z0-9._-]`，纯中文名会全部塌成 `unknown` 导致多个网盘共用一套标签、发布时扇出到错误目标。因此净化结果与原名不一致时追加 `shortHash(原名)` 后缀（与 `ufsTagKey` 同口径）；纯 ASCII 安全名保持原名，已有数据不受影响。
- `events[]` 是相对上一片的增量，不是整表快照；`op:'set'` 覆盖该 rel/tag 的标签数组，`op:'remove'` 清空。`rel` 一律是**不含盘符的相对路径**（卷标签为卷内相对，UFS 标签为 bundle 内相对，根节点为空串）；详见 §3.0a。
- 旧格式 `file-tags/<key>.json`、`ufs-tags/<key>.json`（整表 `{tags:{...}}`）移入只读兼容：读取侧先读旧单片作基线，再按片名升序重放新片；写入只产生新片。旧片不删、不改。
- **跨项目影响（必须同步改，否则数据不统一）**：onenav 的 `fetch.ts:getFileTags/putFileTags`、`ufs.ts:readUfsTags/putUfsTags` 目前是「固定路径 + 整表覆盖写」，读取侧要改为列目录+重放，写入侧要改为追加事件片；`FileBrowserApp.tsx` 与 `UfsView.tsx` 的调用签名若需变化一并调整。这两个项目连的是同一个数据组，任一侧不改就会互相覆盖。
- 这一改造是 §1 需求能成立的前置：发布逻辑读的是重放后的标签视图，不关心底层是旧片还是新片。

### 3.0a 路径模型：标签键必须适应不同环境（2026-11-27 追加）

**问题**：`annotations.json` 的 `fs:` key 与现有 `file-tags` 的路径键都含盘符（`fs:c:\photos\2024`、`C:/Photos/2024`）。`normalizeLocal` 只统一斜杠与大小写，是**写法级规范化**，不是跨机器适配——同一块物理盘插到另一台机器，盘符可能从 `C:` 变成 `E:`，标签键就对不上。统一后若沿用这种键，等于把 annotations 的局限搬进共享标签。

**原则**：标签键只存**跨环境稳定**的两样东西——稳定卷身份 `volumeId` + **卷内相对路径 `rel`（不含盘符）**。本机绝对路径是运行时派生值，绝不落进标签键。

| 标签类别 | 身份（键的一部分） | 路径键 | 环境适应性 |
|---|---|---|---|
| 卷/文件标签 `file-tags` | 目录名 `<volumeId>`（卷根 `.dir-struct-id` UUID，跨机器稳定） | 卷内 `rel`，如 `Photos/2024`，无盘符 | 换机器后按当前盘符重解，标签命中 |
| 卷自身标签 `volume-tags` | 目录名 `<volumeKey>` = `netDriveKey(volumeId)` | 无路径键，`rel` 恒为空串 | 跟着卷走；换机器、换盘符都不变 |
| UFS 标签 `ufs-tags` | `<bundleKey>`（bundleId 派生，与机器无关） | bundle 内 `rel` | 天然稳定，无需改 |
| 网盘标签 `net-drive-tags` | `netDriveKey(dir)`（网盘登记名的稳定键） | 无路径键，只有 `tag` | 登记名改一下就会换 key，改名需连同标签目录一起迁 |

**本机路径反解（复用现有代码，不另造）**：
- `web/app.js:relInVolume(abs)` 把本机绝对路径拆成 `{letter, rel}`；`localVolumeForPath()` 用 `hostInfo.volumes[letter]` 得到 `volumeId`；`localPathForVolume(volumeId, rel)` 用当前 `volumes` 映射反查盘符、拼回 `X:\<rel>`。
- 打标签：`本机路径 → relInVolume → {volumeId, rel}` → 写 `file-tags/<volumeId>/...` 的 `events[].rel`。
- 读标签/跳转：`{volumeId, rel} → localPathForVolume → 本机路径`；未挂载时返回 null，按 §4.8 记为 volume-not-mounted，不猜盘符。
- 发布源文件解析同样走这条链（§4.2），与 UFS `source.volumeId + rel` 完全同构。

**规范化与兼容**：
- `rel` 统一 `/` 分隔、去首尾斜杠，**保留原始大小写**（2026-11-27 确认大小写敏感）。不按 Windows 语义折叠：Linux 卷上 `Photos` 与 `photos` 是两个不同目录，折叠会撞键。原有 `annotations.json` 里已被 `normalizeLocal` 小写的旧 key，迁移时只能作为"历史写法"匹配到同名原样目录，不能反过来把新键改写为小写。
- 标签字符串同样大小写敏感：`public` 与 `Public` 是不同标签。
- 磁盘根本身用空串 `''`（与 UFS 根节点一致）。
- 旧 host-relative 标签（`C:/Photos/2024`）读取时按上表折算成 `{volumeId, rel}` 再参与重放；卷未挂载无法折算的按 §4.8 记 pending，不丢弃。旧片不删不改。
- `volumeId` 的查找顺序（`server/hostinfo.js readVolumeIdDetailed` → `server/volume-marker.js`）：`<盘根>/.dir-struct-id` → `<盘根>/codes/.dir-struct-id` → `<盘根>/archive/.dir-struct-id`（后两处仅在目录已存在时查）→ 卷序列号 → 无。命中位置记在 `via`（`marker:root|codes|archive` / `serial`），`/api/hostinfo` 另带 `volumeSources` 供页面对每个盘符显示「身份来源」。
- 无 `.dir-struct-id` 的卷回退为 `主机::盘符`，此时 `volumeId` 本身含盘符、跨机器不稳定——这是既有约束，文档标注为"该卷不保证跨环境"，不强行修复。只读盘根写不进标记时，标记可放在该卷的 `codes`/`archive` 子目录（见 `my-data/docs/formats/dir-struct-manifest-format.md`「磁盘稳定身份」）；这两种目录被删掉，该盘就会退回本回退路径。
- **只读的口径**：源文件内容只读——不读内容、不改文件、不创建目录（`codes`/`archive` 只为放标记而创建是不允许的）。元数据可写，但只走显式动作并留审计：`/api/volume-marker` 的 `create / restore / delete` 会写 `LOCALAPPDATA/zip-browser/volume-marker-log.jsonl`，缺 `confirm:true` 一律 409。`GET /api/hostinfo`、`/api/drives`、扫描任务这些读路径永不补写——顺手生成会把一块有历史的盘改到新身份上，旧标签全部失配。
- **写完读回校验**：rclone / FUSE 挂载的网络盘（本机 `O:`=teracloud、`R:`=webdav-1 都是 `FUSE-rclone`）上 `write()` 会先落本地缓存直接返回成功，真实上传在后台失败，文件根本没到远端——只看返回值会把没写进去报成成功。写入后必须读回比对内容（约 3 次 × 120ms 重试），不一致记 `ESILENT`、降级下一个候选位置；`unlink` 同样要读回复查。三个位置都写不进时 409 的 `message` 里带上每个位置的失败原因（`路径 → 原因`），界面原样显示，不再只说「写入失败」。

### 3.0b UFS 视图的两类来源：归档 bundle 与结构清单

`/ufs` 下并列两类内容，**语义不同，不互相转换**：

| 来源 | 位置 | 语义 | 可变性 |
|---|---|---|---|
| 归档 bundle | `/ufs/<加入年份>/…` | 用户点「+ufs」或归档时生成的一次性快照，带标签、参与发布与副本账（`vol:<volumeId>/…`） | 加入后不再生长，只追加新条目 |
| 结构清单 | 数据组 `struct/`，界面入口 `/ufs/struct` | 每块盘每轮扫描生成的分片，同一 `volumeId` 多份分片合并成一棵目录树 | 一直更新，同一卷不断累积新分片 |

不把 struct 分片转成 bundle 的原因：分片每次生成都新增，转成 bundle 会在年份目录里造出成百上千个「伪加入」条目，并让副本账与发布清单开始引用并不存在的「加入动作」。

结构清单的读取口径：

- 卷列表只读主机索引 `struct/<host>.json` 的 `mounts[]`（`volumeId`、`letter`、`files`），不逐份解析整棵树；未被任何索引引用的分片按 `<volumeKey>.<createdTime>.json` 前缀并入同名卷，归不上的只计数为 orphan（`web/volume-tree.js` `listStructVolumes` / `structVolumeIndex`）。
- 进入某卷时才合并分片（`loadVolumeTree` → `mergeStructTrees`），合并规则以 `my-data/docs/formats/dir-struct-manifest-format.md` §分片合并规则为准，包括 5 分钟时间容差内按 `part.id` 兜底、统计值取「子树值」与「可见子项之和」的较大者。
- 卷行标题只在索引的 `letter` 是单个盘符（`C` / `c:`）时写成「C: · <volumeId>」；网盘卷常把挂载标识写成 `/BAIDU-130:` 这类路径，不当盘符拼进标题，原值改放副标题的「挂载标识 …」。
- 目录与文件行复用「磁盘管理 → 只读结构」（`/tree/<volumeId>/<rel>`）的渲染结果，只换成 UFS 面包屑；文件是占位，体积来自 `file-list`，清单里没有内容。
- 缓存：卷列表 60 秒、卷树 5 分钟；「重新读取」调用 `invalidateVolumeTree()`。数据组未连接时明确报原因，不显示「0 块卷」。

### 3.1 UFS bundle

首行 meta 关键字段：`id`、`name`、`source`、`addedAt`、`rootNodeId`、`summary`。后续每行一个节点：`{ type, id, rel, name, parentId, mtime?, size?, hash?, hashError?, partial? }`。

`source.kind === 'volume'` 时，`source = { kind:'volume', volumeId, rel }`；`source.kind === 'local'` 时为绝对路径。发布时要据此反解本机源文件。

### 3.2 `ufsTagKey` 规则（必须与 onenav 完全一致）

```
raw = String(bundleId || 'unknown')
safe = raw.replace(/[^A-Za-z0-9._-]/g, '_')
          .replace(/_+/g, '_')
          .replace(/^_+|_+$/g, '')
          .slice(0, 64)
shortHash = FNV-1a 32bit(raw) >>> 0，转 base36
key = `${safe || 'bundle'}-${shortHash}`
```

标签文件：`/ufs-tags/<key>.json`。读取失败（不存在、损坏、401/403）一律按空标签处理，不阻断发布。

### 3.3 网络存储标签（新增）

与现有标签并列新增 `/net-drive-tags/`，按 §3.0 分片：

```
net-drive-tags/<netDriveKey>/<年>/tags-<ts>-<rand>.json
```

```json
{
  "version": 1,
  "at": 1730000000000,
  "host": "my-pc",
  "events": [
    { "op": "set", "tag": "public_target" }
  ]
}
```

- `<dir>` 与 `/drive-registry.json` 条目的 `dir` 一致，只做安全化（`[^A-Za-z0-9._-]` → `_`）。
- 读取某网盘当前标签 = 列 `net-drive-tags/<netDriveKey>/` 下所有年目录的片 → 按片名升序重放 `events`（`set` 加入、`remove` 移除）。
- 不塞进 `/file-tags/`（**已定**）：那套键空间是 `volumeId + 卷内相对路径 rel`（§3.0a），网络存储登记不是磁盘卷，混用会让筛选和路径解析产生歧义。独立命名空间还能避免"网盘登记名恰好等于某 volumeId"时的键碰撞。
- UI 在网盘卡片和“网盘信息登记”面板提供标签编辑入口；每次编辑追加一片，走数据组写 + flush。

### 3.4 发布状态文件

同样按年分片、只追加：

```
ufs-public-state/<runId>/<年>/publish-<ts>-<rand>.json
```

`runId` = 一次发布运行的标识（时间戳 + 随机）；一次运行写一片，记录本次对所有文件的判定：

```json
{
  "version": 1,
  "at": 1730000000000,
  "host": "my-pc",
  "targets": ["RemoteStorage-1", "WebDav-2"],
  "results": {
    "vol:xxx/相对路径|子目录/文件.jpg|RemoteStorage-1": {
      "action": "linked" | "copied" | "skipped" | "failed",
      "method": "link" | "copy",
      "hash": "sha256:...",
      "size": 12345,
      "mtime": 1730000000000,
      "destRel": "2024/bundle-key/trip/a.jpg",
      "reason": "仅 failed 时填写"
    }
  }
}
```

- 多目标时每个目标一条 `results` 项，键含 `target`；一次运行仍只写一片。
- **幂等判断不靠重放全部状态片**：对每个 `bundleId|rel|target` 取最近一次 `action != failed` 的片中记录（按片名排序，跨年目录枚举，§0.5），hash/size/mtime 一致且目标文件存在则跳过。`method` 只作审计，不参与幂等比较——从 link 切到 copy 不算内容变化。
- 保留整段历史便于回溯“某文件曾发布到哪个目标”；不删旧片、不覆盖。
- 状态只用于幂等与审计，不是文件清单的事实源。源标签撤销或 bundle 移出后，状态片保留，不清空、不删目标文件。

## 4. 设计

### 4.1 总体链路

```
[UFS 页面按钮 / 命令]
        ↓
读取 /ufs 年份与 bundle meta
        ↓
按 bundleId 重放 /ufs-tags/<bundleKey>/<年>/*.json 的事件片，筛出 public 节点
        ↓
重放 /net-drive-tags/<netDriveKey>/<年>/*.json 找 public_target（0 个 → 停止；N 个 → 全部目标）
        ↓
预检摘要（含目标列表、旧分片/zip 节点跳过数）→ 用户确认
        ↓
逐目标 × 逐文件：解析源路径 → 调服务端受控写入 API（优先 link，跨卷回退 copy）
        ↓
追加一片 /ufs-public-state/<runId>/<年>/... → 结果摘要
```

浏览器负责标签、目标选择、幂等状态和进度；服务端只做“把一个已批准的源文件写入某个已登记网盘缓存目录”的受控动作（同卷硬链接、跨卷复制）。三类标签的读都走「跨年目录枚举 → 按片名升序 → 重放事件片」，不假设单一文件存在（§0.5）。

### 4.2 源路径解析

- `source.kind === 'volume'`：用 `volumeId` 在主机磁盘映射里找到本机盘符/挂载点，拼接 `source.rel` 与节点 `rel`。找不到挂载点时记为失败并跳过该文件。
- `source.kind === 'local'`：直接用 `source.path` 拼接节点 `rel`；仍须经过服务端白名单校验。
- `source.kind === 'zip'`：本期跳过并在结果里明确标注“zip 源暂不支持”。
- **已知限制（不列入待确认）**：UFS bundle 可能来自别的主机，其 `volumeId` 或绝对路径在本机不存在/未挂载；这类节点逐条记为失败（原因 `volume-not-mounted` / `source-not-allowed`），不猜盘符、不跳过整批。这是"网盘不一定可达、源盘也不一定挂载"的正常情况。

### 4.2a 卷身份解析与缓存（2026-12-12 追加）

`source.kind === 'volume'` 能不能落到本机路径，**只取决于「卷 ID → 盘符」这份映射里有没有这个卷 ID**，与文件当前在不在盘上无关。映射唯一来源是 `GET /api/hostinfo` 的 `volumes`；卷 ID 是卷的身份（盘根 `.dir-struct-id`，没有则用卷序列号），换盘符、换机器都不变——同一块盘在旧机叫 `V:`、现在叫 `C:`，解析结果都成立，不能按盘符写死、也不能按机器归属猜。

服务端：

- `volumes` 短时缓存（60s），`volumesAt` 给出采样时刻；
- 某个盘这次读不出卷身份（`vol` / `fsutil` 失败或超时）时，**保留上次成功值**并在 `volumeErrors` 里记 `{ letter, reason }`，同时置 `volumesStale: true`。「读不到」不等于「没有这个盘」，不能把前者的结果写成空。

浏览器：

- `fetchLocalHostInfo({ force, ttl, allowStale })` 缓存 5 分钟（`web/hostinfo-cache.js`，纯逻辑可单测），并发调用共用同一个在飞请求（single-flight）；
- **只缓存成功结果**：请求失败时回退上次成功值并附 `stale: true` / `staleReason`，绝不用空结果覆盖已知映射；
- `allowStale: false` 用于「必须如实报错」的界面（磁盘面板刷新 / 收集 SN）：读不到就抛出来由界面提示，不吃旧值；
- 显式刷新（磁盘面板刷新、收集 SN、发布预检、解析失败重试）传 `force: true` 绕过缓存。

预检 `preparePublish()`：

1. 先收集候选（`public` 标签 ∩ 文件节点），再统一解析路径；
2. 有解析不出的，**强制重读一次**卷映射再解析一遍，仍不出的才计入 `skipped.noSource`；
3. `noSource` 的文案必须说清缺的是哪个卷、本机识别到哪些卷、以及读盘失败的原因，例如：
   `源路径解析不出 303 个：卷 BEDE-7CA6 在本机没有对应盘符；本机已识别 C/BEDE-7CA6、D/4f7c29f5…`；
4. `errors` 里补 `stage: 'hostinfo'` 的条目，预检状态片（`ufs-public-state/*`）的 `summary` 带上 `volumeInfo`（`at` / `stale` / `error` / `letters` / `volumeErrors`）与 `missingVolumes`。

判据：同一份数据前后两次发布一次成功、一次 `files: 0` + `noSource: N`（2026-12-01、2026-12-06 各一次），说明是单次读取抖动被当成了「没有源」，不是配置错。修好之后这种抖动只会让那一次变 `stale`，不会再把整批判成无源。

回归用例：`tests/volume-letters.test.mjs`（映射/缺卷描述、「同一块盘换盘符仍解析」）、`tests/hostinfo-cache.test.mjs`（缓存复用、`force` 绕过、失败回退 stale、无历史值必抛、`allowStale: false` 必抛、single-flight、`reset`）。

### 4.3 服务端受控写入 API（新增，link/copy）

建议 `POST /api/ufs/publish`，单次提交一个目标的一批文件；多目标由浏览器循环调用 N 次（互不影响）：

```json
{
  "target": "RemoteStorage-1",
  "files": [
    {
      "source": "C:\\Photos\\2024\\trip\\a.jpg",
      "bundleId": "vol:xxx/Photos",
      "year": 2024,
      "destRel": "2024/bundle-key/trip/a.jpg",
      "hash": "sha256:..."
    }
  ]
}
```

服务端约束：

1. 沿用 `X-Local-Token` 鉴权。
2. `source` 必须过 `normalizeLocalPath` + `isPathAllowed`；不允许任意路径。
3. `target` 必须能在 `/drive-registry.json` 或本机 `info.json` 里查到对应 `cached/<dir>/data` 目录；不接受用户直接传绝对路径。`cacheRoot` 由 `resolveCodesRoot()` 决定（Windows 优先 `D:\codes\cached`，否则 `C:\codes\cached`），不硬编码。
4. `destRel` 安全化后必须仍在目标 `data/public/` 之内，拒绝 `..` 逃逸；并校验其形状为 `<年>/<bundleKey>/<rel>`——服务端用 `ufsTagKey(bundleId)` 重算 `bundleKey` 与第二段比对，`<年>` 必须是合法的 4 位年份，防止调用方伪造路径。
5. 写入策略：`path.parse(source).root === path.parse(destAbs).root`（且同文件系统）→ `fs.link(source, destAbs)`；捕获 `EXDEV`/`EPERM`/`EMLINK` → `fs.copyFile()` 回退。逐文件返回 `{ action, method, hash, size, reason }`，不因为一个失败回滚整批。
6. 覆盖写前先删目标文件再建链接：`fs.link` 不接受已存在的目标路径；删除只作用于中转站，不影响源文件。
7. 目标 `<dir>/data/public/<年>/<bundleKey>/` 不存在时由服务端递归创建；不要要求用户先手工建目录。

### 4.4 幂等判断顺序

1. 状态文件里没有该 key → 写入（link 或 copy）。
2. 有 key 但目标文件不存在 → 写入。
3. 有 key、目标文件存在，但节点 hash 与记录 hash / 目标文件 hash 不一致 → 删目标后重建。
4. 无节点 hash 时先计算源文件 hash，再重复 2/3。
5. **硬链接额外校验**：源文件若被"写临时文件+改名"替换，目标链接仍指向旧 inode；记录里的 size/mtime 与实际源文件不一致时强制重建。
6. 全部一致 → 跳过并计入“跳过”。`method` 不同（link↔copy）但内容一致仍算跳过。

### 4.5 触发方式

- UI：UFS 页面顶部按钮“发布 public 文件”。
- UI：同一行的“待发布清单”（§4.5a）可以只发布某一组或某一个文件。
- 命令：同一函数暴露为 `window.zb.runPublicPublish()`，返回摘要对象；可选自定义事件 `zb:publish-public`。
- 任何实现里都不得出现 `setInterval` / `setTimeout` 自触发循环；唯一入口是用户点击或显式命令调用。

### 4.5a 待发布清单（`web/ufs-publish-queue.js` + `readPublishQueue`）

发布前先看得见“到底哪些文件没传”，并能按组或按单文件发布：

- **数据**：`readPublishQueue()` = 预检候选 × 每个目标，逐条给一个状态，不发请求：
  `write`（账上没有）/ `update`（同路径内容变了，发布会覆盖）/ `pending-hash`（发布时补算 hash）/
  `known`（账上同一路径同一内容，发布时仍会探测远端，远端丢了照常上传）/
  `conflict`（同路径已有另一份内容）/ `blocked`（解析不出 fileKey，或单文件 bundle 的 destRel 缺文件名）。
- **摆法**：`buildQueueTree()` 按 `bundle → 子目录 → 文件` 摆成树，目录行带该子树的文件数与体积；
  缺省折叠，可“全展开”。
- **粒度**：bundle 行和目录行有“发布这组”，文件行有“发布”，顶部有“发布全部可发布”。
  选择集是 `bundleId|rel|targetId`（文件 × 目标），由 `filesFilterOfKeys` / `targetsFilterOfKeys`
  拆成 `plan` 级过滤，执行时再用 `onlyPairs` 逐对过滤——**不会顺带把同一文件发到没选中的目标**。
- **不可发布的不会进执行**：单文件 bundle 在这里就被标 `blocked`，不会等到服务端 400 才发现。
- 只发布子集时，状态片与副本记录只写这次真正处理的那几条，和整批发布同一套幂等口径。

### 4.5b 凭据预检与「去设置凭据」（2026-12-12 追加）

发布失败最常见的一类不是远端问题，而是**密码库里的条目对不上**，之前会被包成一句「远端探测失败：条目不存在」，看不出该改哪儿。

- **预检端点**：`POST /api/drive/webdav/credential`，只做三件事——条目在不在、密码空不空、用这组账号密码对 `<url>/` 发一次 `PROPFIND` 能否通过。不上传、不建目录。
- **错误码**（响应体同时带 `error` 与 `code`，前端按 `code` 分类）：
  `VAULT_ENTRY_MISSING`（库里没有该 keepassId）、`VAULT_ENTRY_EMPTY`（条目没密码）、
  `VAULT_PASSWORD_REJECTED`（远端 401/403）、`REMOTE_UNREACHABLE` / `REMOTE_UNAVAILABLE`（网络或对端不可用）、`DRIVE_URL_MISSING`。
- **执行前的闸门**：`runPublicPublish()` 在真正发布前对每个 WebDAV 目标跑一次预检；任一目标不过就整体返回
  `{ ok:false, reason:'credential', message, credentialTarget }`，**不进入逐文件循环**，避免同一个原因重复报 N 遍。
- **界面**：待发布清单顶部出现提示条（`.pq-cred`），原文写明是哪个网盘、哪个 keepassId、该去哪儿改，
  并带「去设置凭据」（`data-action="net-drive-edit"`）与「知道了」两个按钮。
- **探测阶段兜底**：即使预检被绕过，`probeWebdav` 抛出的凭据类错误也会经 `probeFailureReason()` 原样呈现，不再加「远端探测失败：」前缀（其它错误照旧加）。

### 4.6 建议新增/修改的代码落点（本轮未改）

| 文件 | 作用 |
|---|---|
| `web/tags-sharded.js`（新） | 通用「列目录 → 排序 → 重放事件片」读取器 + 追加片写入器；`ufsTagKey()` 从 onenav 逐字对齐搬过来 |
| `web/ufs-public-publisher.js`（新） | 候选收集、目标选择、预检、调用复制 API、写状态片、结果摘要（含 `readPublishQueue` / `narrowPlan` / `onlyPairs`） |
| `web/ufs-publish-queue.js`（新） | 待发布清单的纯函数：摆树、收键、汇总、键拆过滤器 |
| `web/drive-cache-store.js` / `web/drive-cache.js` | 网盘标签读写与面板编辑入口（改为追加片） |
| `web/annotations-store.js` | `fs:`/`zip:` 旧标签的只读迁移源；迁移到 `file-tags/<volumeId>/...` 为追加片 |
| `web/app.js` / `web/index.html` | UFS 页按钮、网盘卡片标签徽章、结果展示、命令入口 |
| `server/index.js` + `server/ufs-publish.js`（新） | 受控写入 API（link/copy）、路径校验、逐文件结果 |
| `tests/ufs-public-publish.test.mjs`（新） | 标签筛选、目标选择、路径安全、幂等、失败隔离、事件片重放 |
| **onenav** `fetch.ts` / `ufs.ts` / `FileBrowserApp.tsx` / `UfsView.tsx` | 配套改造：`getFileTags/putFileTags`、`readUfsTags/putUfsTags` 改为跨年目录枚举 + 按片名排序 + 重放读取、追加片写入；不需要额外比较器（§0.5） |

如新增前端文件，必须同步更新 `server/index.js` 静态文件白名单，并重跑发布构建脚本。

### 4.7 zip 标签的独立规则（回答“Zip 需要单独定规则是什么意思”）

`file-tags` 的键是 `volumeId + 卷内相对路径 rel`（§3.0a），前提是文件在磁盘上真实存在、能定位到某块卷。zip 内条目不满足这个前提：

- zip 内文件路径在 `annotations.json` 里是 `zip:<zip 路径>#<包内路径>` 形式的**伪路径**，包内路径不属于任何卷的目录树，套不进 `volumeId + 卷内 rel`。
- zip 文件本身（外层 `.zip`）在磁盘上有真实路径，可以照常走 `file-tags/<volumeId>/...`；**包内条目**才需要独立规则。
- 建议独立命名空间 `zip-tags/<zipKey>/<年>/tags-<ts>-<rand>.json`：
  - `<zipKey>` = zip 文件内容的稳定标识（优先完整 SHA-256，其次 `volumeId + 卷内 rel` 的哈希），保证 zip 被移动/改名后标签仍跟随。
  - 片内事件 `path` 用包内路径（如 `docs/readme.md`），不带 `zip:` 前缀和外层路径。
- 读取侧：外层 zip 走 `file-tags`，包内条目走 `zip-tags`，两者不混；本次发布需求不涉及 zip 内条目（见 §2 非目标 3）。

### 4.8 `fs:` 旧标签迁移与未挂载卷（回答“保留旧 key 等待处理是什么意思”）

`annotations.json` 的旧 key 形如 `fs:c:\photos\2024`（规范化过的绝对路径字符串），统一后的 `file-tags` 键是 `volumeId + 卷内相对路径 rel`（§3.0a，不含盘符）。迁移要做两件事，正好复用 `app.js:relInVolume` 的两段输出：

1. **找到卷身份**：`relInVolume` 拆出盘符 `C:`，用 `hostInfo.volumes['C']` 得到 `volumeId`（卷根 `.dir-struct-id` UUID v4）；没有该文件的老卷回退到 `主机::盘符` 安全化值。
2. **换算路径**：取 `relInVolume` 的 `rel` 段，`Photos/2024`——**去掉盘符、只用卷内相对路径**，作为 `file-tags` 事件片的 `rel`。不写 `C:/Photos/2024`。

“没挂载的盘保留旧 key 等待处理”指第 1 步做不到：

- 移动硬盘/U 盘/网络盘当前没插、没连接，或盘符已变，本机枚举不到该卷，也就读不到 `.dir-struct-id`，无法得到 `volumeId`。
- 此时**不能猜**一个 volumeId 写进新格式（猜错会把标签挂到别的卷上），也不能丢掉旧 key。
- 处理：该 key 仍留在 `/annotations.json` 的 `tags` 里只读保留，不迁移、不删除；在迁移状态里记一条 `pending`（追加片到 `migration/<年>/...`，字段 `{key, tags, reason:'volume-not-mounted', at}`），等卷挂上后重跑迁移补上。
- 迁移是追加不是搬运：新 `file-tags` 片写入成功后，旧 `/annotations.json` 条目保留，直到确认新片已落稳才可在未来版本标为过期；本期不删旧数据。

## 5. 验收标准

1. 代码里搜索不到 `setInterval` 与发布相关的自触发调用。
2. 只在按钮被点击（或命令被显式调用）时产生发布动作。
3. `/ufs-tags/<key>.json` 里根节点打 `public`，bundle 内全部文件节点成为候选。
4. 目录节点打 `public`，只有该前缀下的文件节点成为候选；文件节点打 `public`，只有该文件成为候选。
5. 没有 `public_target` 目标时不写文件；1 个目标发布到该目标；2 个及以上目标全部发布，预检列出全部目标，单个目标失败不影响其余目标。
6. 目标文件路径形如 `data/public/<年>/<bundleKey>/<rel>`，保留原目录层级且按年分片；不越出 `<目标>/data/public/`，`..`、绝对路径、盘符被拒绝。年份取 bundle 加入年。
7. 重复点击发布，第二次全部计入“跳过”，不重复写入。
8. 源文件和目标文件内容一致（hash 校验通过）；同卷时结果为 `linked`、跨卷时为 `copied`，结果摘要能看到实际 `method`。
9. 单个文件/单个目标失败不影响其余，摘要里能看到失败原因。
10. zip 源节点与旧格式 `.json` 分片被跳过，且摘要里给出各自被跳过的数量，不被静默忽略。
11. 大小写敏感：`Public` 不算 `public`，`Photos` 与 `photos` 是两条不同的键。

## 6. 已确认口径（本轮）

1. **写入一律按年分片、只追加新文件、不修改已有文件**（§0.5）：适用于 `file-tags`、`ufs-tags`、`net-drive-tags`、`ufs-public-state`、迁移状态；已有 `/ufs/<年>/` 符合该原则。
2. `volumeId` 作为身份段合理，`volumeId.json` 单片覆盖写不合理，改为按年事件片（§3.0）。
3. zip 内条目用独立 `zip-tags/` 命名空间，不混进 `file-tags/` 的卷路径键空间（§4.7）。
4. 未挂载卷的 `fs:` 旧 key 保留在 `annotations.json`，记 `pending` 待补迁，不猜 volumeId、不丢标签（§4.8）。
5. **标签键适应不同环境**：身份用 `volumeId`（跨机器稳定），路径用卷内相对 `rel`（不含盘符），本机绝对路径运行时由 `volumes` 映射解析（§3.0a）；`annotations` / 现有 `file-tags` 的 host-relative 键只作只读折算源。
6. 不做定时，只有按钮 + 显式命令入口。
7. **中转站写入优先硬链接**：源与 `cached/<dir>/data` 同卷用 `fs.link`，跨卷/失败回退 `fs.copyFile`，结果记录 `method`；不默认用符号链接（§2 P0-4、§4.3）。
8. **多目标扇出**：所有打 `public_target` 的网盘都发布，各自独立幂等与失败隔离；0 个不写（§2 P0-3）。
9. **zip 源节点与旧格式 `.json` 分片本期跳过，但必须在预检/摘要里报告数量**，不能静默（§2 非目标 3/4）。
10. **大小写敏感**：标签字符串和路径 `rel` 都保留原样、严格比较，不做小写折叠（§3.0a）。
11. **网盘标签固定在独立命名空间 `net-drive-tags/`**，不塞进 `file-tags/`（§3.3）。
12. **目标路径 = `data/public/<年>/<bundleKey>/<rel>`**：按年分片 + 保留原目录层级；年份取 bundle 加入年，不取文件 mtime（§2 P0-4）。

## 7. 待确认项（每项已给推荐；未被否决则按推荐实现）

> 以下是**推荐**而非已定需求。实现默认按推荐值走；你不同意时直接推翻对应条目即可，不需要重新讨论其他项。

1. **中转站之后是否立即上传**
   - **推荐**：本期不做。发布动作只写本机 `cached/<dir>/data/public/`（§2 P0-4），上传交给既有网盘同步机制或用户手动触发。
   - 理由：网盘不一定可达，把上传塞进发布会让"发布"这个明确动作受网络状态影响；两步解耦也便于先验证发布链路。

2. **onenav 是否同步改造（排期）**
   - **推荐**：**发布功能先做，onenav 改造随后**。发布本身不依赖 onenav 改造——`ufs-tags` 目前由 onenav 写入，zip-browser 读"旧单片作基线 + 新片覆盖"即可；`net-drive-tags` 是 zip-browser 独占的新命名空间，不碰 onenav。
   - **但标签统一/迁移必须等 onenav**：`file-tags` 改成卷内 rel 事件片后，onenav 仍按旧单片读会看不到新标签。建议顺序：① 发布功能；② onenav 读取侧（跨年目录枚举 + 按片名排序 + 重放）；③ onenav 写入侧（追加片）；④ 旧标签迁移。

3. **兼容期是否合并旧片**
   - **推荐**：不合并，旧整表片永久只读保留；读取时"旧片为基线、新片按序覆盖"（§3.0）。
   - 理由：合并会写新片并需要标记旧片作废，反而增加复杂度；旧片数量有限，读取成本可忽略。若将来真要压缩，另做显式"压缩"功能（追加一张基线片 + tombstone），不改本期设计。

4. **硬链接的语义副作用**
   - **推荐**：接受现状——中转站是**可再生成的缓存**，不是归档快照；源改了中转内容跟着变是符合预期的。源文件被"写临时文件+改名"替换后靠 size/mtime 复检重建（§4.4-5），延迟发现可接受。
   - 若将来要求不可变副本，加显式 `linkMode: 'copy'` 选项，默认仍是 link。

5. **符号链接**
   - **推荐**：本期不做，保留为未来显式 `linkMode: 'symlink'`。
   - 理由：§2 P0-4 列出的 Windows 权限、盘符漂移、悬空链接、上传器跳过等问题，收益（跨卷也能省空间）不足以抵消运维成本。

## 8. 实现状态（2026-11-27）

已实现（第一阶段）：
- `web/tags-sharded.js`：`ufsTagKey`、按年分片事件片读写、跨年目录枚举 + 按片名排序重放；`readUfsTags` 同时读 onenav 旧单片作基线，保证 onenav 已打的 `public` 立即生效。
- `web/ufs-public-publisher.js`：预检、目标扇出、候选展开、hash 补齐、幂等、逐文件隔离、状态片、命令入口。
- `server/ufs-publish.js` + `POST /api/ufs/publish`：token 鉴权、源路径白名单、目标登记与 `destRel` 形状校验、同卷 `fs.link` / 跨卷 `fs.copyFile`、内容一致跳过、逐文件结果。
- `web/app.js`：UFS 首页/年份页「发布 public 文件」按钮、网盘卡片 `public_target` 切换按钮、`window.zb.runPublicPublish()` / `setPublicTarget()`。
- 测试与构建：`npm test` 214 项通过（本需求新增 9 项），`npm run dist` 生成 44 文件产物。

已实现（第二阶段：onenav 读写侧同步改造，2026-11-27）：
- `src/components/apps/filebrowser/sharded-tags.ts`（新）：`stamp` / `safeKey` / `listShards`（跨年枚举 + 片名升序）/ `appendShard` / `replayTagMap`（旧整表片基线 + 事件片重放）/ `readShardedMap` / `appendTagDiff`，与 zip-browser `web/tags-sharded.js` 逐字对齐。
- `fetch.ts`：`getFileTags` 改为跨年枚举 + 重放读取（旧单片 `file-tags/<sanitizeKey>.json` 作基线，新片目录用 `safeKey`）；`putFileTags` 改为整表 diff 成 set/remove 事件片追加，调用签名不变。
- `ufs.ts`：`readUfsTags` / `putUfsTags` 同样改造；清空标签用 `remove` 事件表达，不再 `unlink` 旧片。调用方 `FileBrowserApp.tsx` / `UfsView.tsx` 无需改动。
- `sharded-tags.test.ts`（新）：10 项测试覆盖 safeKey/stamp、重放与乱序、跨年枚举、diff 追加、清空语义、旧片损坏降级。
- 验证：onenav `npm test` 201 项全绿、`npm run build` 成功（`tsc -b` 通过）。

已实现（第三阶段：zip-browser UFS 树内打标签，2026-11-27）：
- `web/tags-sharded.js` 新增 `setUfsNodeTags(connected, bundleId, rel, tags)`：整表写回 diff 成单个 `set`/`remove` 事件片追加，不改旧片；标签大小写原样保留、去重；清空标签用 `remove` 表达。片格式与 onenav `appendTagDiff` 一致。
- `web/app.js`：UFS 树每行（目录/文件）与「整份快照」行都显示标签 chip + `+标签` 就地输入（逗号/顿号分隔，回车确认、Esc 取消）；标签编辑走事件委托并 `stopPropagation`，不会误触行导航；`public` 标签高亮。渲染树时用 `getConnectedFs()` 加载标签表，写入后即时刷新。
- `web/style.css`：新增 `.tz-public` 高亮样式。
- 测试：`setUfsNodeTags` 追加片/读回/清空/大小写敏感（新增 2 项）；`npm test` 217 项（216 通过 1 跳过）、`npm run dist` 44 文件成功。

意义：至此 `public` 标签可在 zip-browser 与 onenav 任一端的 UFS 视图里打，两端写的是同一份 `ufs-tags/` 事件片，发布流程读到的结果一致；不再需要跳到 onenav 打标签。

已实现（第四阶段：月层分片 + 整月封口合并，2026-12-13）：
- `web/tags-sharded.js`：`listShards` 改成「年目录 + `年/月` 目录」两级枚举，结果按片名排序（旧平铺片与月片自然交错，历史不迁移）；`appendShard` 新增 `options.monthly`（写 `<年>/<月>/`）与 `options.dir`（封口片写回被封的那个月）；新增 `shardPeriod` / `planShards` / `isSealablePeriod` / `sealPeriod`。
- 读取侧四个函数（`readVolumeTagState`、`readUfsTagState`、`readFileTagState`、`readNetDriveTagState`）改走 `planShards`，返回值多出 `sealedPeriods` / `anomalies`；`shards` 字段是**实际读过的片**（已裁剪），要看物理全量请直接用 `listShards`。
- `web/copy-store.js`：`readCopyRecords` 接 `planShards`。
- 写入侧：`setFileTags`、`setUfsNodesTags` 传 `monthly: true`（这两类是高频小写入）；卷标签、网盘标签、副本批片保持年层。
- `sealPeriod` 是**工具函数，不挂 UI 入口**：目前在调试台/脚本里按需调用（`sealPeriod(connected, baseDir, 'YYYY-MM', { at, force })`），返回 `{ ok, path, shards, records|events }` 或 `{ ok: false, reason: 'empty' | 'already-sealed' | 'mixed-shards' }`。
- 测试：`tests/shard-buckets.test.mjs`（新增 10 项）覆盖两级枚举、月目录落盘、封口裁剪、`late-shard` 降级、旧整表基线不被跳过、月份门槛与跨年、封口后旧片仍在、副本批片封口后仍能读全；`npm test` 951 项全过。

未实现（按推荐排期）：
- `annotations.json` 的 `fs:`/`zip:` 旧标签迁移。
- 中转站到真实网盘的上传（§7-1）。
- 显式 `linkMode: 'copy' | 'symlink'` 选项（§7-4/5）。
- 封口片的 `reclaim`（删旧片）与定期自动封口的触发入口——目前只有 `sealPeriod` 这个手动动作。

跨端互操作性说明：onenav 写的新事件片（`ufs-tags/<key>/<年>/tags-*.json`）zip-browser 的 `readUfsTags` 已能直接读取；zip-browser 写的发布状态片 onenav 不消费，互不干扰。两端的 `ufsTagKey`、`stamp`、`safeKey`、片名排序与事件结构均逐字一致，因此同一份标签在两端读出结果相同。

修复记录（2026-11-27，提交 `775b4fb`）：
- 现象：在 UFS 树行内标签输入框按 Enter 确认时，控制台报 `Failed to execute 'remove' on 'Element': The node to be removed is no longer a child of this node. Perhaps it was moved in a 'blur' event handler?`，页面加载/交互中断。
- 根因：`Enter` 分支调用 `input.remove()` 触发 `blur`，`blur` 又调用 `finish()`，同一输入框被二次删除。
- 修复：`finish` 增加一次性 `done` 标志；删除前先解绑 `keydown` / `blur` 监听；删除用 `parentNode.removeChild()` 并判空；`refreshUfsTags` 与根节点刷新跳过正含 `.row-tag-input` 的编辑区，避免重绘吞掉正在输入的 DOM。
- 验证：语法检查、`npm test` 217 项（216 通过 1 跳过）、`npm run dist` 44 文件成功；已推送 `git@github.com:weijia/zip-browser.git main`，`origin/main` 同步至 `775b4fb`。


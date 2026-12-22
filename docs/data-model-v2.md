# zip-browser 持久化数据模型审计与统一设计（v2 草案）

> 状态：设计草案（代码已按本稿落地，正式结构见 `docs/data-model.md`）。
> 审计基线：`main` 分支 `4b0a516`，工作区干净；以代码实际行为为准，不把文档里的"计划态"当成已实现。
> 范围：数据同步组、配置同步组、localStorage、server 本机磁盘，以及 `struct` / `file-list` 等对外投影格式。
> 目标：先找出"同一事实被几处各写一份"，再给出一套可迁移、可回退、不过度改外部协议的结构。

***

## 0. 结论先行



1. **真正需要重构的是 4 组，不是全部 20 类**：

* `selection.json`：把 “选择草稿、导出作业、副本记录” 三种生命周期完全不同的东西塞在一个整份覆盖写的文件里。

* 副本记录：没有内容 hash、没有版本、没有 target id，同一文件改内容重发会丢新 URL，直接挡住 FR-03。

* 网盘登记 / 主机磁盘 / 设备身份：同一份身份、容量、配额、别名在 3～4 个地方各写一份。

* 标签：`annotations`、`file-tags`、`struct tags`、`ufs-tags`、`net-drive-tags` 看起来都叫 “标签”，实际是 5 种不同事实，必须分命名空间而不是合并成一张表。

1. **当前最大的问题不是 “重复”，而是 “同一事实有多个可写入口”**。只读投影、审计日志、本机缓存可以重复；能写同一事实的两份数据才会互相覆盖。

2. **文档明显超前于代码**（评审时的状态）。`docs/file-info-storage.md` §2.3 / §3 / §4 描述的 `/copy-refs/*.json`、`copyShardKey()`、`writeCopyShards()`、页面内 `confirmDialog()` 在评审时**不存在**；当时实际是 `/selection.json` 内联 `copies.refs`。`file-tags` 的按年分片当时也只有 `fileTagsDir()` 这个未被调用的函数。**2026-12-02 已按本稿落地**：副本改为 `/copies` 事实源、发布三态、`file-tags` 分片生效；现状见 `docs/data-model.md`。

3. **统一模型的核心不是 “都塞进一个 JSON”，而是五类事实各有唯一所有者**：

* 身份事实（设备、卷、网盘目标、文件 key）

* 内容事实（size / mtime / hash）

* 意图事实（选择、书签、用户标签、public 标记）

* 结果事实（副本、发布运行、流量账）

* 投影事实（`struct`、`file-list`、`host-disks`、外部标签视图；可重建，禁止反写）

1. **推荐的文件身份统一为**`fileKey`：`vol:<volumeId>/<rel>`、`zip:<volumeId>/<zipRel>#<entry>`，盘符路径只做显示和迁移别名。没有 `hostId` 的 `fs:<绝对路径>` 必须补主机维度，否则两台机器同路径会撞键。

2. **推荐把 “正在勾选的选择” 留在本机，只有点击导出 / 上传时才冻结成不可变**`ExportJob`**写入数据组**。这能同时解决 `selection.json` 的整份覆盖、跨端冲突、以及 “只是选择为什么要进数据组” 的疑问。

3. **副本必须内容寻址，并且有自己的顶层位置**：`copy = (fileKey, contentHash, targetId, remotePath)`，写到 `/copies/...`，不再挂在 `selection` 下面。**远端路径只允许写一次**：同一 `remotePath` 发现内容不同即判冲突，不覆盖；不再为“旧版本”设计任何版本段或归档区。

4. **命名按事实类别，不按流程阶段**：`selection` 是旧流程词（“勾选 / 选择”），既不代表草稿也不代表作业，本次全部弃用。作业 `/export/jobs/`、副本 `/copies/`、草稿留在本机。

5. **远端路径由 `(年, bundleId, rel)` 决定、不版本化**：同一份文件换了内容就在原路径更新；路径被别的文件占着才拒绝。历史版本看副本记录里的 `contentHash`，不靠换目录。

6. 已按“需求能实现即可”删掉 12 处多余设计（§5.3），加上此前的归档版本化，共 17 个概念退出模型。还剩 4 个点待定（§10）：草稿是否跨设备、`file-tags` 是否与 onenav 同步改分片、副本保留策略、路径改名范围。



***

## 1. 审计口径

### 1.1 四层存储没有变



| 层                 | 位置                                                               | 性质                               |
| ----------------- | ---------------------------------------------------------------- | -------------------------------- |
| L1 localStorage   | 浏览器本机                                                            | UI 偏好、离线兜底、遗留镜像；不参与跨设备判断         |
| L2 配置同步组（无 appId） | `.configc`、`.metac` 下的组描述与后端配置                                   | **只存数据同步组的同步后端 / 身份信息**，不承载业务文件  |
| L3 数据同步组（有 appId） | appId `dir-struct-gen`：`repo` 的 key-value 命名空间 + app-data 组 `fs` | 业务事实与投影的主场；`/vault` 也属于这一层，不是配置组 |
| L4 server 本机磁盘    | `/codes/cached/...`、`scan-cache/`                                 | 服务端运行时数据、上传中转、扫描缓存               |

> 口径修正：配置同步组只保存各数据同步组的后端 / 身份描述，不承载业务文件；带 
>
> `appId`
>
>  的命名空间（包括 
>
> `/vault`
>
> 、
>
> `/annotations`
>
> 、
>
> `/selection`
>
> 、
>
> `/ufs`
>
> ）都是数据同步组。旧版本文档与部分代码注释曾把 
>
> `/vault`
>
>  叫 “配置组 / 配置同步组”，按这个口径是不准确的，后面统一改称 “appId 数据组”。

### 1.2 本次使用的四种 “重复” 分类



| 类型         | 定义                    | 处理                                     |
| ---------- | --------------------- | -------------------------------------- |
| **A 真重复**  | 同一事实有两处**可写**，且没有明确主从 | 必须收敛为一个所有者，另一方改只读或删除                   |
| **B 派生投影** | 从事实源生成，可重建，只读         | 保留；加 `generatedFrom` / `revision`，禁止反写 |
| **C 审计日志** | 保留历史动作，不表示 “当前状态”     | 保留；查询当前状态时不得拿它当唯一来源                    |
| **D 本机缓存** | 只在本机有意义、可重建或易失        | 保留在本机；不得跨设备当权威                         |

只有 A 类需要 “清理”；B/C/D 类看起来重复，但不应合并。

### 1.3 代码与文档的偏差（先修认知，再改结构）



| 文档说法                                                                  | 代码实际                                                   | 影响                            |
| --------------------------------------------------------------------- | ------------------------------------------------------ | ----------------------------- |
| `/copy-refs/<xx>.json` 分片，`selection.json` 只留 `copies:{sharded:true}` | `/selection.json` 内联 `copies.refs`，无分片代码               | 设计不能按文档迁移；先决定 “补实现” 还是 “废弃文档” |
| `writeCopyShards()`、`copyShardKey()`、`unlink` 空片                      | 不存在                                                    | 文档 §4 “当前未提交改动” 已丢失，不能作为基线    |
| 页面内 `confirmDialog()`                                                 | 不存在，发布仍是原流程                                            | 同上                            |
| `file-tags/<volumeKey>/<年>/tags-*.json`                               | 只有 `fileTagsDir()`，无人调用；生产是 `/file-tags/<key>.json` 整表 | 外部格式升级未落地                     |
| `drive-registry` 有 localStorage UI 镜像                                 | 生产 `fileMode` 下 `writeLocal` 直接 return，仅测试用            | 文档高估了本地镜像                     |
| `annotations` 有 localStorage 镜像                                       | 生产不再写，仅遗留 / 测试                                         | 同上                            |
| `selection` 文件头说 “三套配置组键”                                             | 生产已改数据组单文件                                             | 注释误导；旧键也在 appId 数据组里，不是配置组    |

**建议**：先把 `docs/file-info-storage.md` 改成 “已实现 / 计划中 / 已废弃” 三态，否则后面每轮设计都会把计划态当现状。



***

## 2. 全量结构清单

> “写者” 指当前代码里真正会写它的模块；“性质” 按 §1.2 分类。



| #  | 结构 / 路径                                                                                                                                                            | 层     | 主要写者                                         | 内容                                | 性质                | 审计结论                                            |
| -- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----- | -------------------------------------------- | --------------------------------- | ----------------- | ----------------------------------------------- |
| 1  | `/selection.json`                                                                                                                                                  | L3    | `manifest-selection.js`                      | `dirs`、`files`、`copies.refs` 三套状态 | A                 | 三种生命周期混在一个整份覆盖文件；必须拆                            |
| 2  | `/annotations.json`                                                                                                                                                | L3    | `annotations-store.js`                       | `tags`、`paths`、`bookmarks`        | A（tags）c B（paths） | 标签与 `file-tags` 双写；书签路径重复存两份                    |
| 3  | `/device-registry.json`                                                                                                                                            | L3    | `device-registry-store.js`                   | 设备、别名、links                       | 身份事实              | 与 `host-disks` 的 `manualSerial` / 本地别名重复        |
| 4  | `/drive-registry.json`                                                                                                                                             | L3    | `drive-cache-store.js`                       | 网盘目标 + 容量 + 配额 + 导入卷快照            | A                 | 目标配置 + 稳定 id + 连接参数 + 运行时容量，四种东西仍需拆；连接参数（url/username/keepassId）只存这里，`dir` 是物理位置会漂、身份用 `id = <backend>:<label>`                   |
| 5  | `/host-disks/host-disks.v2.json` + `.mirror.json` + 旧 `host-disks.json`                                                                                            | L3    | `host-disks-browser.js`、`host-disk-merge.js` | 主机、磁盘、卷、别名、统计                     | A（别名）c B（拓扑快照）    | 手工 SN、卷别名与设备注册表双写；mirror 是为绕墓碑的有意备份             |
| 6  | `/ufs/<年>/ufs-<ts>-<6hex>.jsonl`                                                                                                                                   | L3    | `ufs-store.js`                               | bundle meta + 扁平节点                | 内容事实              | 最健康的结构；缺全局 `fileKey`、目录 hash、hostId             |
| 7  | `/ufs-tags/<bundleKey>/<年>/tags-*.json` + 旧单片                                                                                                                      | L3    | onenav                                       | UFS 节点标签事件                        | 意图事实（外部）          | 分片 / 重放已实现；zip-browser 只读，归 onenav              |
| 8  | `/net-drive-tags/<safeDir>/<年>/tags-*.json`                                                                                                                        | L3    | zip-browser                                  | 网盘目标标签事件                          | 意图事实（外部）          | `public_target` 的事实源；不要复制进 drive-registry       |
| 9  | `/file-tags/<volumeKey>.json`（计划分片 `/file-tags/<volumeKey>/<年>/`）                                                                                                  | L3    | `manifest-export.js`                         | 用户磁盘 / 文件标签整表                     | A / 外部            | 与 annotations 双写；整表覆盖违反追加原则；分片未实现               |
| 10 | `/struct/<host>.json`、`/struct/<volumeKey>.<ts>.json`、书签固定分片                                                                                                       | L3    | `manifest-sync.js`、`manifest-export.js`      | 主机索引、卷分片、书签投影                     | B（投影）             | 单向导出；书签与 annotations 重复，但属投影                    |
| 11 | `/file-list/<volumeKey>/<层级>/files.json`、`_picked.json`、回退哈希片                                                                                                      | L3    | `file-list-export.js`                        | 文件列表、`files[].copies`、picked      | B（投影）             | `copies` 是副本记录的投影，不能独立写；`picked` 与 selection 重复 |
| 12 | `/ufs-public-state/<runId>/<年>/publish-*.json`                                                                                                                     | L3    | `ufs-public-publisher.js`                    | 发布结果、失败原因、WebDAV 用量               | C（审计）             | 结构可用；上传条目缺 hashcsize；key 用 `                   |
| 13 | 数据组（appId=`dir-struct-gen`）`/vault`、`/defaultPassword`                                                                                                             | L3    | `vault-sync.js`                              | KDBX base64、缺省密码                  | 数据组小对象            | 不是配置组；配置组只存后端描述符。独立域，不参与本次文件模型                  |
| 14 | localStorage 一批键                                                                                                                                                   | L1    | 各 store                                      | 偏好、遗留镜像、离线队列                      | D                 | 多数是测试 / 遗留；`hd-*` 别名仍是真兜底                       |
| 15 | `/codes/cached/<backend>-<seq>/info.json`                                                                                                                           | L4    | `server/drive-cache.js`                      | 网盘目标在本机的落地配置 + 运行时容量              | A / D             | 已降级为运行时缓存：不再是连接参数权威。url/username/keepassId 一律不在此编辑，上传请求由前端从 drive-registry 带 `entry` 过来，本机值只在缺省时回落       |
| 16 | `/codes/cached/<dir>/data/upload-ledger.json`                                                                                                                       | L4    | `server/webdav-upload.js`                    | 账期已上传字节                           | C（计费计数）           | 与发布运行里的 `bytes` 重复，但一个用于限额、一个用于审计，可保留           |
| 17 | `/codes/cached/<dir>/data/public/<年>/<bundleKey>/<rel>`                                                                                                             | L4    | `ufs-public-publisher.js` / server           | 上传中转文件                            | D                 | 路径无版本段；必须靠“只写一次”约束，否则重发即覆盖本地中转 |
| 18 | `scan-cache/jobs.db` + `scan-cache/dir-index/<卷>/{dir,hash}.db`                                                                                                       | L4    | `server/scan-store.js` / `server/scan-jobs.js` / `server/index-service.js` | 扫描作业快照、目录索引、文件 hash 索引（SQLite） | D                 | 可重建，不应跨设备                                       |
| 19 | 旧路径：`/annotations`、`/manifest-selection`、`/file-list-selection`、`/file-copy-refs`、`/drive-cache.json`、`/host-disks/host-disks.json`、appId=`zip-browser` 的 `/vault` | L3    | 旧版本                                          | 历史数据                              | D / 迁移            | 只读兼容；需要一次性迁移和明确下线版本                             |
| 20 | 数据组自带的 IndexedDB 本地副本                                                                                                                                              | L1/L3 | zen-fs-config                                | 远端文件的本地镜像                         | D                 | 不是业务结构；不要把它当第二事实源                               |



***

## 3. 重复矩阵：同一事实到底有几份

> “可写” 是判断关键。只读投影再多也不可怕；两份都能写才可怕。



| 事实                                       | 出现位置                                                                                                                       | 可写？                       | 建议权威                                    | 处理                                                                     |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------- | --------------------------------------- | ---------------------------------------------------------------------- |
| 卷身份 `volumeId`                           | `device-registry` aliases、`host-disks` volumes、`drive-registry` 条目、`struct` 主机索引、`file-list` 文档、`ufs` meta、`file-tags` key | 前 3 处可写                   | `device-registry`                       | 其他位置只引用；`host-disks` 不再存手工映射                                           |
| 文件路径 / 大小 cmtimechash                    | `ufs` 节点、`file-list` 文件项、`struct` 目录树（部分）、发布结果、`selection` 文件项、`drive-registry` 的 `fileCount / totalSize`                    | 多处                        | `ufs`                                   | `file-list` / `struct` 投影；`selection` 改 `fileKey`；`drive-registry` 移除卷统计 |
| 文件标签（磁盘 / zip 用户标签）                       | `annotations.tags`、`file-tags`、`file-list.files[].tags`、`struct` 节点 `tags`（自动）                                             | 前两处可写                     | **建议**`file-tags`；`struct` 只放自动标签 | `annotations` 只留书签；`file-list` / `struct` 投影                             |
| UFS 节点标签                                 | `ufs-tags` 事件片、`struct` / `file-list` 导出标签                                                                                   | 只有 `ufs-tags` 可写          | `ufs-tags`（onenav）                      | zip-browser 只读；导出时合并展示                                                 |
| 网盘 `public_target`                       | `net-drive-tags`、`drive-registry` 条目的 UI 展示、发布器内存                                                                          | 只有 `net-drive-tags` 可写    | `net-drive-tags`                        | 不要给 registry 加 `publicTarget` 字段，避免第二写入口                               |
| 书签                                       | `annotations.bookmarks`、`struct` 书签固定分片、`file-tags` 的 `书签` 保留标签                                                            | 前两处可写？`struct` 是导出        | `annotations`                           | `struct` / `file-tags` 只做单向导出；onenav 若也写书签，需明确导入方向                       |
| 选择集                                      | `selection.json.dirs/files`、`file-list._picked.json`、旧 appId 数据组三键、localStorage 三键                                         | 多处（生产主要 `selection.json`） | **新的**`ExportJob`                 | 草稿本机；冻结 job 唯一；旧键只读                                                    |
| 副本 URL / 远端路径                            | `selection.copies.refs`、`file-list.files[].copies`、发布结果 `remoteUrl`、本机 `data/public`                                       | 前两处可写                     | **新的 CopyRecord**                       | `file-list` 投影；发布结果审计；本机中转按 hash 版本化                                   |
| 网盘目标配置（url / remotePath / keepassId）        | `drive-registry`、`info.json`                                                                                               | 两处                        | `drive-registry`                        | 已落地：上传请求由前端带 `entry`（来自 registry），`info.json` 只在缺省时回落；身份用 `id = <backend>:<label>`，`dir` 只表示物理位置           |
| 网盘运行时容量（totalcfreecremaining）            | `drive-registry`、`info.json`                                                                                               | 两处                        | 本机 `info.json`                          | registry 只留 “配额政策”，不留 “当前剩余”                                           |
| 网盘导入卷统计（fileCount / totalSizechasChildren） | `drive-registry`、`host-disks`、`struct`                                                                                     | 多处                        | 最新扫描投影                                  | registry 不留任何计数，需要时从扫描 / `file-list` 现算                           |
| 设备 / 磁盘拓扑                                | `device-registry`、`host-disks`、`hostinfo` API、localStorage `hd-*`                                                          | 多处                        | `device-registry` + 实时 telemetry        | `host-disks` 纯投影；手工编辑写 registry                                        |
| 卷 / 分区别名                                 | `device-registry` aliases、`host-disks.volumeAliases / partitionAliases`、localStorage                                         | 多处                        | 卷别名进 registry；分区别名进本机 UI 偏好             | 去掉 doc 内可写别名                                                           |
| 发布流量                                     | `upload-ledger`、发布结果 `webdav.bytes`、`drive-registry.upRemaining`                                                           | 多处                        | 计费用 ledger；审计用 run                      | count 与 audit 分离，禁止拿 run 当限额唯一来源                                       |
| `updatedAt` / 修订号                        | 各文档各条目                                                                                                                     | —                         | 每个实体自己的 `updatedAt`；投影用 `revision`      | 不再用整份 state 的时间戳污染所有分片                                                 |

### 3.1 重点：副本其实有 4 个 “半份” 记录

当前一次 WebDAV 发布成功后，信息被拆到：



1. `selection.copies.refs[path]`：`{id,kind:'url',value:url,label,note,addedAt}`，`note` 里塞了 `destRel`；

2. 发布结果 `results[key].remoteUrl / destRel / bytes`；

3. `file-list.files[].copies`（如果该文件在某个已导出片里）；

4. 本机 `data/public/.../<rel>` 的实际文件。

没有一个地方同时有 `fileKey + contentHash + targetId + remotePath + size + runId`。所以 “查某个文件的所有副本”“按 hash 反查哪些文件有副本” 都只能靠猜或扫。**这是 FR-03 / FR-04 的根因，不是 UI 问题。**

另外，这四份记录都**没有保存 “网盘副本的目录树”**：



* `selection.copies.refs` 以本地源路径为 key；`destRel` 只写在 `note` 文本里，没有 `targetId` / `remotePath` 结构字段。

* 发布结果里的 `destRel` 是逐文件平铺的，能推导出 `<年>/<bundleKey>/<rel>` 这几级前缀，但没有目录节点记录；空目录、目录改名、目录权限都不会留下。

* `file-list.files[].copies` 只是 `selection.copies` 的投影，字段同样没有远端目录结构。

* 本机 `data/public/...` 或 WebDAV 上的目录是真实文件系统，不是 zip-browser 元数据里的可查询对象。

所以现状是：**能查到 “某个文件传到了哪个 URL / 哪个 destRel”，不能直接查到 “这个网盘上有哪些目录、目录下有哪些副本”。** 后者只能扫描所有副本引用、解析 `destRel` 前缀，而且空目录会丢。

目标设计里这个能力只要两个东西：`CopyRecord.remoteDircremoteName`（结构化路径）+ `/copies/tree/`（目录→文件聚合）。

### 3.2 重点：标签不是一种东西



| 命名空间               | 语义                           | 谁写                        | 谁读                 | 不应混入                          |
| ------------------ | ---------------------------- | ------------------------- | ------------------ | ----------------------------- |
| `file-tags`        | 用户给磁盘目录 / 文件 czip 条目打的标签     | zip-browser（导出）、onenav（读） | zip-browser、onenav | 自动分类、public 发布权限              |
| `ufs-tags`         | 用户给 UFS 快照节点打的标签             | onenav                    | zip-browser 发布器    | 磁盘路径标签                        |
| `net-drive-tags`   | 网盘目标的策略标签（如 `public_target`） | zip-browser               | zip-browser、onenav | 文件标签                          |
| `struct tags`      | 按目录直接子项名识别的自动标签 / 书签投影       | zip-browser 导出            | onenav             | 用户手打标签（文档硬性要求不回写）             |
| `annotations.tags` | 历史本地标签                       | zip-browser               | zip-browser        | **建议废弃，统一到**`file-tags` |

把它们合成一张表会丢失 “作用域”，也会让 “取消收藏” 和 “删除用户标签” 互相误删。正确做法是**统一 key、统一事件格式，但保留命名空间**。



***

## 4. 缺失字段：不是冗余，而是信息不够



| 实体              | 缺什么                                                                | 直接后果                                    | 建议                                              |
| --------------- | ------------------------------------------------------------------ | --------------------------------------- | ----------------------------------------------- |
| `CopyRecord`    | `contentHash`、`size`、`targetId`、`remotePath` 结构字段、`status`、`runId` | 改内容重发时 `id` 不变，新 URL 被旧记录挤掉；无法按 hash 反查 | 全量补齐；`id` 由 `(fileKey,contentHash,targetId)` 派生 |
| `CopyRecord`    | `remoteDir` / `remoteName` 拆分                        | 字符串只能做前缀扫描，无法按目录反查                      | 拆分；目录聚合走 `/copies/tree/`                       |
| `CopyRecord`    | 目录记录                                                              | 原设想用 `CopyDirRecord` 补空目录                            | 已删：发布器不建空目录，该能力不存在                          |
| `CopyRecord`    | `remotePath` 唯一性约束                                                | 同一远端路径被再次发布即覆盖，旧副本永久消失                  | 由 `(年,bundleKey,rel)` 唯一决定；冲突即拒绝，不覆盖                |
| `UFS` file node | 全局 `fileKey`                                                       | 同一文件出现在两个 bundle 时无法去重 / 合并             | 节点加 `key`；`id` 保留兼容                             |
| `UFS` dir node  | `dirHash`                                                          | FR-04 的 “目录内容 hash” 无法回答                | 可选字段，自底向上算                                      |
| `UFS` meta      | `hostId`、`scanId`、`hashAlgo`                                       | 跨主机来源、重建索引、算法升级都缺依据                     | 加可选字段                                           |
| `UFS` 错误        | `hashError` 是自由文本                                                  | 只能人工排查                               | 保持现状；不加枚举字段                          |
| `ExportJob`     | `jobId`、`status`、`frozenAt`、`fileKey`                              | 无法判断 “这是草稿还是已提交作业”                      | 冻结 job 必须有；草稿不进数据组                              |
| `Target`        | 稳定 `targetId`                                                      | `dir` 改名后标签、缓存、副本全断                     | 加 `id`；`dir` 只作不可变别名                            |
| `Target` 生命周期   | `deletedAt` / `status`                                             | 删除后又被旧端合并回来                             | 墓碑化，不物理删                                        |
| `DevicecVolume` | `deletedAt` / `status`                                             | 同上                                      | 同上                                              |
| 所有文档            | `revision` / `generatedFrom`                                       | 无法判断投影是否过期、能否幂等重建                       | 投影加；事实源用 `updatedAt`                            |
| 所有 key          | `hostId`                                                           | `fs:C:\...` 在两台机器撞键                     | `local:<hostId>:<abs>`；有卷时用 `fileKey`           |
| 所有时间            | 单位 / 类型不统一                                                         | 排序、比较、去重都可能错                            | 内部统一 ms；外部合同保留 ISO                              |
| 发布 upload 条目    | `hash`、`size`                                                      | 上传完成后无法确认内容                             | 补                                               |
| `file-list`     | `copies` 的来源标记                                                     | 无法知道是投影还是手工塞的                           | 加 `copiesFrom:'copy-store'` 或只由生成器写             |



***

## 5. 语义冲突与风险



1. `updatedAt`**两套单位**：`device-registry`、`host-disks` 用 ISO8601 字符串；`selection`、`annotations`、`drive-registry`、`ufs`、发布结果用毫秒数字。跨文档比较必须先归一，否则 `"2026-..." > 1764...` 这类比较会静默出错。

2. `v` / `version`**两套字段**：`ufs` 用 `v`，发布结果用 `version`，`struct` 用 `version`，`host-disks` 用 `version`，`selection` 用 `v`。新结构统一 `v`；外部合同保留原字段。

3. **路径规范化三套**：`selection` 用 `C:/...` 小写 key；`annotations` 用 `fs:c:\...`；`file-tags` 用 host-relative `C:/...`；`ufs` 用 `rel`。同一文件可能落在不同片 / 不同 key。

4. `volumeKey`**回退**`<host>::<盘符>`：盘符一变就换 key；如果卷身份没解析出来，`struct`、`file-list`、`file-tags` 会同时分叉。

5. `dir`**兼任目标 ID**：`drive-registry` 以 `dir` 合并，`net-drive-tags` 以 `safeDir` 分片，缓存目录以 `dir` 命名；一旦允许改 `dir`，所有引用断。必须把 `dir` 定义为不可变 ID，展示名单独放 `label`。

6. `fileCount / totalSizecfreecupRemaining`**是易失值**：写进 registry 后，任何一端看到旧值都可能做错配额判断；它们不是配置。

7. `selection.copies`**既是容器又是分片标记**：文档里的 `copies:{sharded:true}` 与旧内联 `refs` 并存，读侧必须兼容两种形态，容易把 “空” 误判成 “没有副本”。

8. **删除与墓碑**：数据组的 `unlink` 会写 tombstone；`host-disks.mirror` 就是为此存在。新结构若删旧片 / 旧文件，必须评估 tombstone 传播，不能简单 `unlink` 后又在同路径重建。

9. **整份覆盖 vs 追加分片**：`UFS_PUBLIC_PUBLISH.md` 已把 “数据组可变数据按年分片、只追加” 定为全局原则；但 `selection.json`、`annotations.json`、`drive-registry.json`、`file-tags/<key>.json` 仍是整份覆盖。需要明确哪些是 “小配置例外”，哪些必须改。

10. **投影被当事实源读**：发布器从 `file-list.files[].copies` 读副本、UI 从 `struct` 读书签，都会让投影反客为主；一旦投影过期，事实就错。

### 5.1 路径坐标系现状：同一文件至少有四套写法

以 `D:\Photos\2024\a.jpg`（卷 `vol-1`）为例：



| 结构                     | 路径 / 身份写法                                                                               | 相对基准                       | 卷身份      | 主机          | 说明                                                                   |
| ---------------------- | --------------------------------------------------------------------------------------- | -------------------------- | -------- | ----------- | -------------------------------------------------------------------- |
| UFS bundle `source`    | `{kind:"volume",volumeId:"vol-1",rel:"Photos",path:"D:\\Photos"}`                       | `rel` 相对卷根；`path` 仅用于显示    | 有        | 无           | `entryId` = `vol:vol-1cPhotos`                                       |
| UFS node               | `{rel:"2024ca.jpg",id:"f:2024ca.jpg"}`                                                  | `rel` 相对 **bundle 根**，不是卷根 | 节点自身没有   | 无           | 卷级路径只能是 `source.rel + "c" + node.rel`；`f:2024ca.jpg` 只在当前 bundle 内唯一 |
| `struct`               | `mounts:[{volumeId:"vol-1",letter:"D",files:[...]}]`，树节点只存 `name`                       | 卷根；盘符段被丢掉                  | 有        | 无           | 路径靠 `letter + 逐级 name` 重建，没有显式 `rel`；树里只有文件夹，没有文件行                   |
| `file-list`            | 文档头 `{volumeId:"vol-1",letter:"D",dir:"D:cPhotos"}`；文件行 `{path:"D:cPhotosc2024ca.jpg"}` | 文件行是 **host-relative**，含盘符 | 只有文档头有   | 有（`source`） | 同一份文档里，文件行不携带 `volumeId`，路径仍按盘符走                                     |
| `file-tags`            | 分片 key = `volumeKey`；标签表 key = `D:cPhotosc2024ca.jpg`                                   | host-relative              | 分片 key 有 | 分片 key 有    | 与 `struct` 自动标签、`ufs-tags` 不是同一语义                                    |
| `selection` / `copies` | `D:cphotosc2024ca.jpg` 小写                                                               | host-relative              | 无        | 无           | 换主机或盘符即失效                                                            |
| `annotations`          | `fs:d:\photos\2024\a.jpg`                                                               | 本机绝对路径                     | 无        | 无           | 与 `selection` 只差 `fs:` 前缀和大小写                                        |

结论：**没有统一。** 目前只有 “卷级身份” 在 UFS bundle、`struct`、`file-list` 文档头里用了 `volumeId`；到了文件 / 目录节点，路径又分别退回 bundle-relative、卷相对树、host-relative、本机绝对路径四套坐标。同一个文件可以被写成 `vol-1cPhotosc2024ca.jpg`、`2024ca.jpg`、`D:cPhotosc2024ca.jpg`、`d:\photos\2024\a.jpg` 四种值，彼此不能直接比较。

真正要统一，最小条件是所有结构都从同一个 `fileKey` 派生：



```
fileKey = "vol:<volumeId>/<volume-rel>"
```

其中 `volume-rel` 是相对卷根的路径（不含盘符、不含主机）。UFS 节点需要 `source.rel + node.rel` 归一成 `volume-rel`；`struct` 只存卷内树，投影时拼 `fileKey`；`file-list` 可以保留 `path` 作为显示字段，但文件行必须同时写 `fileKey`；`selection` / `annotations` 只存 `fileKey` + 可选 display path。

### 5.2 设计稿自身的三个问题（本轮评审发现）

对照 §6.4 E 的 `CopyRecord` 和 §10 D2 的远端路径规则，本稿有三处没设计完（问题 1 已按新结论改写，问题 3 随之消失）：

**问题 1：原稿用“版本段”解决覆盖，方向就错了——已改为“一个路径只写一次”。**

原 D2 有两条路：`public/<年>/<bundleKey>/.versions/<hash12>/<rel>`（否定）、`.archive/<年>/<bundleKey>/<hash12>/<rel>`（一时推荐）。两条都是“允许覆盖、再想办法留旧版”，本质是为一个不该发生的动作设计补偿机制。

`public/<年>/<bundleKey>/<rel>` 的唯一性已经由 `(年, bundleKey, rel)` 决定。只要**禁止第二次写入同一路径**，就不需要任何版本段或归档区：

```text
可浏览区（与源目录一一对应，且只写一次）
public/<年>/<bundleKey>/<rel>
```

写入规则（2026-12-10 修订）：

| 远端现状 | 内容相同 | 内容不同、同 `fileKey` | 内容不同、不同 `fileKey` |
|---|---|---|---|
| 不存在 | 正常写入，记 `active` | 正常写入，记 `active` | 正常写入，记 `active` |
| 已存在 | 幂等跳过，记 `skipped`，不改记录 | **原地覆盖**，记 `active`（新 `contentHash`） | **冲突，拒绝写入**，记 `conflict` + 现有 `contentHash` |

`remotePath` 由 `(年, bundleId, rel)` 唯一决定，同一份文件的新内容就落在原路径上。

> **2026-12-10 变更**：`bundleKey` 去掉内容指纹，只保留 `ufsTagKey(bundleId)`。原方案（下面这段）用“换 bundleKey”解决内容变化，实测代价是：bundle 内任一文件的 size/mtime 变动会让整包换目录、几百个文件重传一遍，旧目录还删不掉——Lanzou-1 下 `-fxcvr3` 与 `-fxcvr3-00f9cf52` 两代 303 条记录就是这么产生的。现在目录 = 目录身份，内容版本交给记录的 `contentHash`。

原方案的取舍（保留为历史依据）：

```
bundleKey = ufsTagKey(bundleId) + "-" + sha1(按 rel 排序的 "rel\0size\0mtime" 清单).slice(0,8)
```

- 内容没变 → 清单不变 → 同一个 `bundleKey` → 同一路径 → 探测后记 `skipped`，重复发布不搬字节；
- 内容变了（size 或 mtime 变）→ 新指纹 → 新 `bundleKey` → 新路径，旧路径与旧记录原样保留；
- 标签仍按 `bundleId` 寻址（`bundleKey` 前缀就是 `ufsTagKey(bundleId)`），指纹不影响打标签。

指纹只看“这次扫到什么”，不含扫描时刻，所以同一次内容的重复扫描不会造出重复目录。代价是 bundle 内任一文件变化都会让整包换目录、其余文件重传一次——这是“路径不可变”换来的必然成本，不接受就得回到版本段。

服务端只校验 `bundleKey` 形状：等于 `ufsTagKey(bundleId)`（旧路径），或等于它加 `-` 加 8 位小写十六进制。不允许客户端借这一段跳到别的 bundle 目录。

顺带的好处：`CopyRecord` 不再需要 `archivePath`、`moved` 事件、`hash12` 版本段；`remotePath` 一旦写入就是常量，`copyId` 由 `(fileKey, contentHash, targetId)` 派生也永远稳定。

**问题 2：**`remotePath`**是一个字符串，无法按目录反查。**

`/copies/<xx>/<sha1(fileKey)>.jsonl` 只能按文件查；“这个网盘目录下有哪些副本”“这个目录有没有空子目录” 只能全表扫字符串前缀。需要：



* `remotePath` 拆成 `remoteDir` + `remoteName` + `remoteRel`（完整相对路径）；

* 目录反查不建索引：直接读 `/copies/tree/<targetKey>.json`。

* 目录不单独记录：不创建空目录，目录结构全部由文件路径派生。

**问题 3（已随问题 1 消失）：**`copyId`**不能由路径派生。**

原稿里 `id` 含 `remotePath`，目录改名即断链。新规则下 `remotePath` 写入后不允许再变（改名 = 新路径 + 旧路径 `deleted`），所以 `id` 由 `(fileKey, contentHash, targetId)` 派生即可；不再需要 `moved` 事件，也不需要 `slot`——同一内容在同一目标同一路径只能存在一份。

### 5.3 已删掉的多余设计（第一轮精简，已采纳）

判断标准：**去掉它，会不会丢失一个真实能力？** 只增加概念、不增加能力的，一律删除。以下 12 项已从目标模型中去掉，正文其他章节同步改过。

| # | 删除项 | 原来的“理由” | 为什么是多余的 | 现在怎么满足 |
|---|---|---|---|---|
| 1 | `/index/target/<targetId>/<dirHash>.jsonl` | 目录→文件反查 | 与 `/copies/tree/<targetKey>.json` 同义，还要逐目录算 `dirHash`、建一片 | 直接读 `tree` 按路径找节点 |
| 2 | `ExportJob.files` 全量展开、`sourceRefs`、`stats`、2000 上限 | 冻结“这次导出包含哪些文件” | job 应冻结“用户选了什么”。展开结果随磁盘变化，冻结它既不准确，又让不可变 job 依赖可重建投影 | job 只存 `dirs[]` + 手选散文件 + `options`；导出时现场展开 |
| 3 | `jobKind` | 区分清单 / 列表 / 发布 | job 就是选择集；产物类型是调用参数 | 参数放导出器 |
| 4 | `annotations.entries` 的 `kind` / `path` / `zipPath` / `entry` | 保存描述符 | 四个字段都能从 `fileKey` 还原 | `entries[fileKey] = { label }` |
| 5 | `PublishRun.quota[]` | 记录本次用量 | 与 `upload-ledger` 是同一批字节的第三份计数 | 只留 `items[].bytes`；配额读 ledger |
| 6 | `CopyRecord.url` | 方便点开 | 可由 `endpoint + remotePath` 拼出；改域名后记录会指向错地址 | 读时派生 |
| 7 | `drive-registry.importedFrom.fileCount / totalSize` | 记录导入时的规模 | 历史计数不参与任何判断，还容易被当成当前值 | 需要时从扫描 / `file-list` 现算 |
| 8 | `hashErrorCode` | 便于统计失败原因 | 自由文本已够排查，枚举维护成本更高 | 保留 `hashError` |
| 9 | `CopyDirRecord` + `/copies/dirsc` | 保住空目录、记录目录改名 | 发布器只建文件所需目录，空目录从不存在；目录不可改名 | 目录结构由 `remoteDir` 派生 |
| 10 | `/index/hash/` 落盘索引 | 按 hash 反查得快 | 索引是可重建投影，落盘等于为尚未出现的性能问题增加一份会漂移的数据 | 读时遍历 UFS 建内存表，缓存本机 |
| 11 | `/copies/<xx>/<sha1(fileKey)>.jsonl` 两级分片 | 照对象存储分桶 | 副本天然按目标查询，按 fileKey 哈希分片会让“列出某目标全部副本”枚举 256 个目录 | `/copies/<targetKey>/copies-<年>.jsonl` |
| 12 | `host-disks.mirror` | 绕开 `unlink` 墓碑 | 新结构不做物理删，墓碑风险消失 | 单文件 `host-disks.v3.json` |

连带取消的还有上一轮的 `archivePath` / `.archive/` / `.versions` / `moved` / `slot`，原因是“同一 `remotePath` 只写一次”已从根上禁止覆盖（§5.2 问题 1）。

**一处需要同步改的外部措辞**：`system-requirements.md` FR-03 的验收写“同一路径改了内容重新发布后，旧版本副本仍可查到，两者 URL 不同”。新规则下“同一路径重发不同内容”是被拒绝的，旧版本可查是通过**发新 bundle（新路径）**实现。需求文档这句应改为“旧 bundle 的副本记录保留、URL 不变；新内容作为新 bundle 单独成条”，否则需求与设计互相矛盾。

***

## 6. 目标模型

### 6.1 五类事实与唯一所有者



| 类别 | 事实                                             | 唯一所有者                                          | 允许的派生 / 消费                                      |
| -- | ---------------------------------------------- | ---------------------------------------------- | ----------------------------------------------- |
| 身份 | 设备、卷、卷别名                                       | `/device-registry.json`                        | `host-disks` 快照、`struct` mounts、`file-list` 文档头 |
| 身份 | 网盘目标（urlcremotePathckeepasscquotaPolicy）       | `/drive-registry.json`                         | server `info.json` 缓存、UI 列表                     |
| 身份 | 文件                                             | `fileKey`（`vol:` / `zip:` / `local:`）          | 所有结构引用它，不反向定义                                   |
| 内容 | sizecmtimechash                                | `/ufs` bundle                                  | `file-list`、索引、副本、发布                            |
| 意图 | 选择草稿                                           | 本机（localStorage / IndexedDB）                   | 不跨设备                                            |
| 意图 | 已冻结导出作业                                        | `/export/jobs/<jobId>.json`                    | 导出器、发布器只读                                       |
| 意图 | 书签                                             | `/annotations.json`（v2，只留 entries + bookmarks） | `struct` 书签分片、`file-tags` 保留标签（投影）              |
| 意图 | 磁盘 / zip 用户标签                                   | **建议**`/file-tags`**（分片）**               | `file-list` / `struct` 展示、UI                      |
| 意图 | UFS 节点标签                                       | `/ufs-tags`                                    | 发布器读 `public`                                   |
| 意图 | 网盘 `public_target`                             | `/net-drive-tags`                              | 发布器、UI                                          |
| 结果 | 副本                                             | `/copies/...`                                  | `file-list.copies` 投影、UI                        |
| 结果 | 副本目录树                                         | `/copies/tree/...`（投影）                          | 目录浏览、UI                                         |
| 结果 | 发布运行                                           | `/ufs-public-state/...`                        | 历史、审计                                           |
| 结果 | 流量账                                            | 本机 `upload-ledger.json`                        | 配额判断                                            |
| 投影 | `struct` / `file-list` / `host-disks` / 外部标签视图 | 各自生成器                                          | 只读；可重建                                          |

### 6.2 统一规则

#### 文件身份 `fileKey`



```
vol:<volumeId>/<rel>                 # 卷内文件或目录
zip:<volumeId>/<zipRel>#<entry>      # zip 包内条目
local:<hostId>:<abs>                 # 未归属任何已登记卷的本机路径
```



* `volumeId` 必须是稳定身份：优先 `.dir-struct-id` 的 UUID，其次卷序列号派生；**绝不能用盘符单独当 ID**。未解析时用 `tmp:<hostId>:<letter>` 并标 `identityPending:true`，后续可重映射。

* `rel`：UTF-8 NFC、` / ` 分隔、无前导 ` / `、无 `.` / `..`、大小写保留；Windows 卷查找时大小写不敏感。

* 旧 `C:/...`、`fs:C:\...` 只作为迁移别名，不再作为主键。

* 旧 `fs:` / `zip:` 键没有 `hostId`，迁移时补当前主机；两台机器同路径的旧键无法自动区分，必须按主机分批迁移。

#### 时间



* **内部事实与日志**：整数毫秒 UTC，字段名 `createdAt` / `updatedAt` / `at` / `mtime` / `publishedAt`。

* **外部合同**（`device-registry`、`struct`、`file-list`）：保留 ISO8601 字符串（`updatedAt` / `generatedAt`），在适配层转换。

* 禁止同一文件里混用两种；`updatedAt` 只表示该实体最后一次变化，不用整份 state 的时间戳去抬所有分片。

#### 哈希



* 内容哈希统一字符串 `sha256:<64 位小写 hex>`；旧数据可能只有 64 hex，读侧兼容。

* `crc32` 单独字段，8 位 hex，仅 zip。

* `hashError` 保留字符串，够排查即可；不引入 `hashErrorCode` 枚举。

* `dirHash` 可选，定义见 §6.4。

#### ID 与版本



* `deviceId`、`volumeId`、`targetId`、`jobId`、`runId`、`copyId` 都是稳定 ID；路径只做别名。

* `v` 是 schema 版本；内容版本用 `contentHash`；投影版本用 `revision`。

* 删除用 `status:'deleted'` + `deletedAt` 墓碑，不物理删事实记录。

#### 写模式



| 模式      | 适用                                               | 规则                                       |
| ------- | ------------------------------------------------ | ---------------------------------------- |
| 追加日志    | 副本、发布运行、标签事件、UFS                                 | 只新建片 / 行，不覆盖；读取按确定性顺序重放                  |
| 不可变快照   | `ExportJob`                                      | 创建后不修改；重选生成新 job                         |
| LWW 小文档 | `device-registry`、`drive-registry`、`annotations` | 单写者、带 `updatedAt`、原子替换；冲突按实体合并，不整表覆盖     |
| 可重建投影   | `struct`、`file-list`、`host-disks`                | 允许覆盖；必须带 `revision` / `generatedFrom`；禁止反写 |

> 如果坚持 “数据组所有可变数据都必须追加分片”，
>
> `device-registry`
>
> c
>
> `drive-registry`
>
> c
>
> `annotations`
>
>  也应改为按年快照片。但它们是低频小配置，本设计先标为 “LWW 小文档例外”，避免为了原则把简单问题复杂化。这个例外需要你确认。

### 6.3 建议存储布局



```
/device-registry.json                  # 身份，外部 v1 兼容
/drive-registry.json                   # 目标配置，纯配置，无运行时容量
/annotations.json                      # v2：entries[label] + bookmarks
/export/
  jobs/<jobId>.json                    # 不可变导出作业（只存选择意图）
/copies/
  <targetKey>/copies-<年>.jsonl        # 副本事实，按目标分片、按年追加
  tree/<targetKey>.json                # 目录树投影，可重建、禁止反写
/ufs/<年>/ufs-*.jsonl                  # 内容事实，v3
/ufs-tags/...                          # 外部，onenav
/net-drive-tags/...                    # 外部，public_target
/file-tags/<volumeKey>/<年>/tags-*.json # 外部，分片（待 onenav 配合）
/struct/...                            # 投影
/file-list/...                         # 投影
/host-disks/host-disks.v3.json         # 投影
/ufs-public-state/<runId>/<年>/publish-*.json # 审计；结构 v2
```

`/index/` 不存在：hash 反查与目录反查都在读时从 UFS 片 + 副本片构建内存索引，缓存到本机，不落数据组（§5.3 #1 / #10）。

以上路径全部**相对于数据组根**（即后端 `basePath`，当前 `app_data/folders`）。CPP daemon 的原始遥测 `ufs-nodes/` 不在这个根下，读法不同，见 §7.1。

命名规则：**顶层目录表示事实类别，不表示流程阶段。** 作业是 “意图”，副本是 “结果”，两者生命周期完全不同（作业不可变、副本追加），因此不能共用一个父目录。`selection` 只保留为旧 `/selection.json` 的迁移来源，新结构不再使用这个词。



* 只有 `/export/` 和 `/copies/` 是本次新增的顶层目录。

* 草稿不在这里：草稿只在本机 localStoragecIndexedDB（见 §10 D1）。

* 跨设备草稿若最终要做，放 `/export/drafts/<hostId>.json`，不和作业混。

* `host-disks.v3` 是版本化路径，不改变任何外部合同。

### 6.4 实体定义

#### A. `device-registry/<hostKey>.json`（身份，实体结构保持外部 v1 兼容）

> 2026-12-06 起改为按主机分片：`/device-registry/<hostKey>.json`，每台机只写自己那片，读时合并。旧单文件 `/device-registry.json` 只作迁移来源、原地保留。实体结构不变，见本节。



```
{
  "v": 1,
  "updatedAt": "2026-12-02T10:00:00.000Z",
  "devices": [
    {
      "id": "vol-550e8400-e29b-41d4-a716-446655440000",
      "type": "volume",
      "primaryName": "Data",
      "aliases": [
        { "value": "SN-XXXX", "kind": "serial", "source": "user", "observedAt": "..." },
        { "value": "D:", "kind": "driveLetter", "source": "scan", "observedAt": "..." }
      ],
      "links": { "hostnames": ["DESKTOP-A"], "diskIds": ["SN-XXXX"] },
      "status": "active",
      "deletedAt": null,
      "updatedAt": "..."
    },
    {
      "id": "SN-XXXX",
      "type": "disk",
      "primaryName": "WDC WD20EARX-00PASB0",
      "aliases": [
        { "value": "SN-XXXX", "kind": "serial", "source": "smartctl" },
        { "value": "5 0014ee 207fb2865", "kind": "wwn", "source": "smartctl" },
        { "value": "SCSI\\DISK&VEN_WDC_WD20&PROD_EARX-00PASB0\\6&312728AD&1&000000", "kind": "other", "source": "wmi" }
      ],
      "links": { "volumeIds": ["vol-550e8400-...", "vol-550e8400-..."] },
      "updatedAt": "..."
    }
  ]
}
```

**盘与卷的分层**：SN 是物理盘的属性，不是卷的属性。一块盘常被切成多个卷（一块 WD20EARX 上同时挂 D/E/I 三个卷），所以：

* `disk` 实体承载物理盘身份，`aliases` 可同时有 `serial`（真 SN）、`wwn`（LU WWN）、`other`（WMI 原始值 / PNPDeviceID）等多条；`links.volumeIds` 记录这块盘上有哪些卷。
* `volume` 实体只承载卷身份（`volumeId` / `driveLetter` / `hostname`），`links.diskIds` 指向所属盘。卷上的 `serial` 只是冗余展示，用于按卷反查，不作为唯一性约束——同盘的多个卷里通常只有一个带 `serial`。
* 采集入口：面板「采集本机 SN」读 `/api/hostinfo` 的 `physicalDisks`（按盘号归并），先落 `disk` 实体再把每个盘符落成 `volume`。WMI 读不到 SN 的老盘靠 `server/data/disk-serial-override.json`（管理员 `smartctl` 采集结果）补齐，该文件属本机、不入库。

**别名唯一性分级**：`volumeId`、`volumeKey`、`serial`、`wwn`、`cacheDir` 是身份型，整表唯一（同一 value 只能指向一个实体）；`hostname`、`driveLetter`、`volumeLabel`、`deviceUuid` 等是属性型，允许多个实体同值（一台主机的每个卷都写同一个 `hostname`）。`host` / `disk` 的别名另按 type 分域，因此 `disk.serial` 与 `volume.serial` 可同值。



* `manualSerial`、`volumeAliases`、`partitionAliases` 不再写进 `host-disks`；卷别名写这里，分区别名移到本机 UI 偏好。

* 加 `statuscdeletedAt` 可选字段；不改外部必填结构。

* 旧 `/device-registrycidentities` 只读迁移。

#### B. `drive-registry.json`（目标配置，纯配置）



```
{
  "v": 2,
  "updatedAt": 1764669600000,
  "targets": [
    {
      "id": "tgt_webdav_1",
      "dir": "WebDav-1",
      "label": "家庭 NAS",
      "backend": "WebDav",
      "endpoint": {
        "url": "https:ccnas.examplecdav",
        "remotePath": "cbackup",
        "username": "u",
        "keepassId": "nas-webdav"
      },
      "quotaPolicy": {
        "period": "month",
        "upQuota": "10737418240",
        "downQuota": "",
        "resetDay": 1
      },
      "importedFrom": { "volumeId": "vol-...", "at": 1764669600000 },
      "status": "active",
      "deletedAt": null,
      "createdAt": 1764669600000,
      "updatedAt": 1764669600000
    }
  ]
}
```



* `dir` 是**不可变 ID**（兼容旧合并键），`label` 才是可改展示名；改名只改 `label`。

* 移除所有易失字段（`totalcfreecupRemainingcfileCount / totalSizechasChildrencvisible`）：运行时值去本机 `info.json`，统计值现算。`importedFrom` 只留 `volumeId` + `at`，不留导入时的文件数与体积。

* 不写 `publicTarget`；`public_target` 仍由 `net-drive-tags` 唯一拥有。

* 加 `statuscdeletedAt` 墓碑。

* 迁移：旧 `dir` 直接作为 `id` 的种子（`tgt_` + `fnv1a(dir)`），保证旧引用可计算。

#### C. UFS bundle v3（内容事实）

meta 首行：



```
{
  "v": 3,
  "kind": "ufs-bundle",
  "id": "ufs_1764669600000_abcdef",
  "name": "Photos",
  "type": "folder",
  "source": {
    "kind": "volume",
    "hostId": "dev_desktop",
    "volumeId": "vol-...",
    "rel": "Photos",
    "path": "D:\\Photos"
  },
  "scanId": "scan_...",
  "hashAlgo": "sha256",
  "createdAt": 1764669600000,
  "mtime": 1764669000000,
  "rootKey": "vol:...cPhotos",
  "summary": { "dirs": 12, "files": 300, "size": 123, "partial": false, "hashFailed": 0 }
}
```

节点行：



```
{"type":"dir","id":"d:Photosc2024","key":"vol:...cPhotosc2024","rel":"Photosc2024","name":"2024","parentKey":"vol:...cPhotos","dirHash":"sha256:...","mtime":1764669000000,"childCount":10}
{"type":"file","id":"f:Photosca.jpg","key":"vol:...cPhotosca.jpg","rel":"Photosca.jpg","name":"a.jpg","parentKey":"vol:...cPhotos","size":123,"mtime":1764669000000,"hash":"sha256:...","hashAlgo":"sha256","hashError":null,"partial":false}
```



* `id` 保留旧 `d:rel` / `f:rel`，新读侧用 `key`。

* 同一文件出现在多个 bundle：按 `key` 去重，取最新 `observedAt`cscan；bundle 只是快照，不是唯一文件表。

* `dirHash` 定义：对直接子项按 `name` 排序，拼接 `name + "\0" + (file.hash ?? dir.dirHash)`，再 sha256；空目录为 sha256 (空串)。`partial` 目录标 `dirHashPartial:true`。

* `source.path` 仅显示 / 迁移；不参与身份。

#### D. `ExportJob`（不可变导出作业）



```
{
  "v": 1,
  "kind": "export-job",
  "id": "job_1764669600000_a1b2c3",
  "name": "备份照片",
  "hostId": "dev_desktop",
  "createdAt": 1764669600000,
  "frozenAt": 1764669600000,
  "status": "ready",
  "dirs": [
    { "fileKey": "vol:...cPhotos", "recursive": true }
  ],
  "files": [
    { "fileKey": "vol:...cPhotosca.jpg" }
  ],
  "options": { "includeFiles": true, "includeSize": true, "includeMtime": true }
}
```

* 只在点击 “导出 / 上传 / 生成清单” 时创建；创建后不再改。重选 = 新 job；旧 job 保留供副本 / 发布追溯。

* `dirs` 表示“这些目录下的内容”，`files` 只放用户**手选的散文件**；两者都是选择意图，不展开。

* 递归展开、文件计数、是否产生空目录等，全部在导出时现场计算；job 里不存结果，因此不存在 `stats`、`sourceRefs`、文件数上限。

* 导出的产物类型（`struct` / `file-list` / `publish`）是调用参数，不是 job 的属性，所以没有 `jobKind`。

* 草稿（勾选中的状态）不进数据组；见 §10 D1。

#### E. `CopyRecord`（副本结果，追加日志）

路径：`/copies/<targetKey>/copies-<年>.jsonl`（按目标分片、按年追加）

每行：



```
{
  "v": 1,
  "kind": "copy",
  "id": "cp_9f2c1d7a3b5e6f80",
  "fileKey": "vol:...cPhotosca.jpg",
  "contentHash": "sha256:...",
  "size": 123,
  "targetId": "tgt_webdav_1",
  "targetKind": "webdav",
  "remoteDir": "publicc2026/ufs...cPhotos",
  "remoteName": "a.jpg",
  "remotePath": "publicc2026/ufs...cPhotosca.jpg",
  "runId": "20261202-100000-abcdef",
  "publishedAt": 1764669600000,
  "status": "active",
  "verifiedAt": null
}
```



* `id = "cp_" + sha1(fileKey + "\0" + contentHash + "\0" + targetId).slice(0,20)`。不含 `remotePath`。

* `remotePath = <年>/<bundleKey>/<rel>`，由 `(年, bundleKey, rel)` 唯一决定；**写入后不再改变**。

* 发布前先探测（WebDAV 用 `PROPFIND`，本地用 `stat`），按三态处理：

| 远端现状 | 处理 | `status` |
|---|---|---|
| 不存在 | 写入 | `active` |
| 存在，内容 hash 相同 | 跳过，不改任何记录 | `skipped` |
| 存在，内容 hash 不同、同 `fileKey` | 原地覆盖（同一份文件的新内容） | `active` |
| 存在，内容 hash 不同、不同 `fileKey` | **拒绝写入**，记冲突与远端现有 hash | `conflict` |

* `remotePath` 由 `(年, bundleId, rel)` 决定，内容变化就在原路径更新；版本由 `contentHash` 表达，不靠换目录（2026-12-10 起）。

* 读：按 `fileKey` 查询时，顺序读该目标当年的片并在内存建 `fileKey → 记录[]` 索引；索引缓存到本机，不落数据组。同 `id` 取最后一条，`status` 以最后事件为准。

* 按目录查：同一次顺序读顺带聚合出目录树，落成 `/copies/tree/<targetKey>.json`；不要扫全表字符串前缀。

* `url` 不落库：由 `target.endpoint.url + remotePath` 现算，避免改域名后记录指向错地址。

* 写：只追加；不发 `unlink`；取消用 `status:'deleted'`。

* `status`：`active` / `skipped` / `conflict` / `missing` / `deleted` / `failed`。`missing` 由 `verify` 探测得出，不由发布写。

* **一条 `active` 记录就是一份副本**，不管它是发布写进来的还是层位复制写进来的，两份来源同权，没有 `channel` 字段。分层判定按 `fileKey` 汇总时先折算存储再计数：同一 `targetId` 只算一份，同一物理盘上的多个卷也只算一份；`skipped` / `conflict` / `missing` / `deleted` / `failed` 一律不算。

* 副本必须有 `contentHash`；没有就先补算，补不了标 `hashPending:true` 且不允许作为 “可验证副本”。

**为什么这里没有 `archivePath`、`.versions`、`moved`：** 它们都是为“允许覆盖同一路径”打的补丁。一旦确立“一个 `remotePath` 只写一次”（§5.2 问题 1），覆盖不再发生，旧内容不需要抢救，路径也不需要迁移，这三个概念同时失去存在理由。要保留历史就发新 bundle；不想保留就不要发。

#### E2. 目录：不单独存

原稿的 `CopyDirRecord` 已删除。理由：发布器只创建“文件所需的目录”，空目录从不会被创建，所以“空目录丢失”不是问题；目录也不可改名，不需要记录移动。目录结构完全由 `CopyRecord.remoteDir` 派生。

#### E3. 目录树视图：投影，不是新事实

“能浏览副本目录”需要一个可读的树，但这个树**不新增事实源**，只由 `CopyRecord` 聚合而成：

路径：`/copies/tree/<targetKey>.json`（可重建投影，**禁止反写**）

```json
{
  "v": 1,
  "kind": "copy-tree",
  "targetId": "tgt_webdav_1",
  "targetKind": "webdav",
  "revision": 37,
  "generatedFrom": { "copies": 1280, "maxPublishedAt": 1764669600000 },
  "generatedAt": 1764669600000,
  "root": {
    "name": "public", "type": "dir",
    "children": [
      { "name": "2026", "type": "dir", "children": [
        { "name": "ufs...-1abc2", "type": "dir", "children": [
          { "name": "Photos", "type": "dir", "children": [
            { "name": "a.jpg", "type": "file", "fileKey": "vol:...cPhotosca.jpg",
              "contentHash": "sha256:...", "size": 123, "status": "active" }
          ] }
        ] }
      ] }
    ]
  },
  "truncated": false
}
```

- 只从副本片重建；`revision` 变化表示副本有新增或删除。
- 目录节点可带聚合值 `fileCount` / `totalSize`，但必须标 `aggregated:true`，且不落回任何事实表。
- **这是“我们记录的逻辑结构”，不是“远端存储的实时快照”。** 远端被人手工删改、或目标本身有 zip-browser 之外的目录，树里看不到；要判断真实存在必须走 `verify`（PROPFINDc列目录）并写 `verifiedAt`。

#### F. `annotations.json` v2（只留书签）



```
{
  "v": 2,
  "updatedAt": 1764669600000,
  "entries": {
    "vol:...cPhotos": { "label": "照片" },
    "zip:...ca.zip#docsca.txt": { "label": "a.txt" }
  },
  "bookmarks": [
    { "id": "bm_1", "key": "vol:...cPhotos", "createdAt": 1764669600000 }
  ]
}
```



* 删除 `tags`：用户标签统一到 `file-tags`。

* `entries` 只存 `label`，其余（类型、盘符路径、zip 路径、条目）都由 `fileKey` 还原；`bookmarks` 只引用 `key`。

* 旧 `paths` → `entries`；旧 `bookmarks` 的路径字段丢弃；`label` 冲突时以用户最后编辑的 entry 为准。

* `key` 优先 `fileKey`；未归属卷时 `local:<hostId>:<abs>`。

#### G. 标签：保留命名空间，统一 key 与事件格式

**用户磁盘 / zip 标签** `/file-tags`（建议分片，外部合同）：



```
/file-tags/<volumeKey>/<年>/tags-<YYYYMMDD-HHMMSS>-<6hex>.json
```



```
{
  "v": 2,
  "kind": "file-tags",
  "at": 1764669600000,
  "hostId": "dev_desktop",
  "volumeId": "vol-...",
  "events": [
    { "op": "set", "rel": "Photosc2024", "tags": ["旅行"] },
    { "op": "remove", "rel": "Photoscold" }
  ]
}
```



* 旧整表 `/file-tags/<key>.json` 作为基线读入；其中 `tags` 映射的旧键是 host-relative 路径，读时转成 `rel`。

* zip 条目用 `rel = "zip:<zipRel>#<entry>"`，与 `fileKey` 的 zip 形式对齐。

* 读取：枚举所有年目录 → 按片名升序 → 重放；与 `ufs-tags` 同一套规则。

* **这一步会破坏 onenav 的整表读写，必须两边同时改**；见 §10 D3。

**卷标签** `/volume-tags`（2026-12-04 新增，只描述卷本身，不含路径）：

```
/volume-tags/<volumeKey>/<年>/tags-<YYYYMMDD-HHMMSS>-<6hex>.json
```

```
{
  "v": 2,
  "kind": "volume-tags",
  "at": 1764669600000,
  "hostId": "dev_desktop",
  "volumeId": "vol-...",
  "events": [
    { "op": "set", "rel": "", "tags": ["系统盘", "常用"] },
    { "op": "remove", "rel": "" }
  ]
}
```

* `rel` 恒为空串，表示卷根本身——与 `ufs-tags` 的根节点同一约定，因此重放直接复用 `replayUfsTags`，不新增重放实现。
* `<volumeKey>` = `netDriveKey(volumeId)`（净化 + 条件哈希）。新命名空间没有历史数据，直接采用安全键；`file-tags` 仍用 `safeKey`，两者只在 `volumeId` 含 `:` 等被净化字符时（如 `Richard::C`）得到不同目录名，待 `file-tags` 迁移时收敛，见 §10 D6。
* 与 `file-tags` 的分工：`file-tags/<volumeKey>/` 存**卷内路径**的标签，`volume-tags/<volumeKey>/` 存**卷本身**的标签；同一个卷两个目录同时存在，互不覆盖，也不合并重放。
* **不影响副本**：`copies/<targetKey>/` 的 `targetId` 依旧是网盘 `dir`（`ufs-public-publisher.js` 的 `const targetId = target.dir`），卷标签不参与副本去重、不改 `copyIdFor` 的输入。
* 没有 `volumeId` 的卷不打卷标签，界面不显示入口——盘符和主机名都不是稳定身份，不能拿来当键。

**UFS 标签**：保持 `/ufs-tags/<bundleKey>/<年>/tags-*.json`，不并入 `file-tags`；读侧把 `rel` 映射到 `fileKey` 做 join。

**网盘标签**：保持 `/net-drive-tags/<safeDir>/<年>/tags-*.json`；`safeDir` 使用不可变 `dir`。

* 标签是任意字符串；`public_target` 只是其中一个普通标签，由发布逻辑消费。取消它就等于该网盘不再是发布目标（2026-12-04 定，B 方案：标签行上可以直接点 × 删掉，不再单独保护）。
* 写入用 `setNetDriveTags`（整组替换），与 `setVolumeTags` 对称；单标签开关 `setNetDriveTag` 保留给「设为 / 取消发布目标」按钮，两者写同一份数据。
* `public_target` 与普通标签共用同一命名空间，不另开目录；发布读取仍只认这一个值，其他标签不影响发布扇出。
* 与 `copies/` 的关系：`targetId` 仍取 `dir`，网盘标签不参与副本键计算。

**自动标签**：只在 `struct` 导出时计算，不落事实源。

#### H. `PublishRun`（审计）

保留 `/ufs-public-state/<runId>/<年>/publish-*.json`，结构 v2：



```
{
  "v": 2,
  "kind": "publish-run",
  "runId": "20261202-100000-abcdef",
  "at": 1764669600000,
  "hostId": "dev_desktop",
  "jobId": "job_...",
  "targets": ["tgt_webdav_1"],
  "items": [
    {
      "fileKey": "vol:...cPhotosca.jpg",
      "contentHash": "sha256:...",
      "size": 123,
      "targetId": "tgt_webdav_1",
      "stage": "upload",
      "action": "uploaded",
      "remotePath": "publicc2026/ufs...cPhotosca.jpg",
      "bytes": 123,
      "reason": null
    }
  ]
}
```



* `items` 用数组，不再用 `<file>|<target>|stage` 拼 key；避免分隔符、转义、重复键。

* 失败项也写，`reason` 用 `{code,message}`；旧自由文本保留兼容。

* 不写 `url`（由目标配置 + `remotePath` 现算），不写 `quota`（配额以 `upload-ledger` 为准）。

* 一个 run 一个文件；只追加。

#### I. 投影：`struct` / `file-list` / `host-disks`



* 保留现有外部格式；只加可选字段，不破坏读取方。

* 每个投影头加 `generatedFrom`（如 `["annotations","file-tags","ufs"]`）和 `revision`（输入签名或递增整数）。

* `file-list.files[].copies` 只能由副本存储生成；不得由发布器直接 patch 成第二事实源。当前 `docs/file-info-storage.md` 说的 “C 通道 patch” 应改为 “重新生成该片”。

* `host-disks` 是纯投影：`volumeId`、`deviceId`、`observedAt`；不含可编辑 `manualSerial` / `volumeAliases` / `partitionAliases`。不再有 `.mirror.json`。

* `struct` 书签分片、`file-tags` 的 `书签czip-bookmark` 保留标签都是从 `annotations` 单向导出。

#### J. 索引：读时构建，不落盘

不设 `/index/`。hash 反查和目录反查都在读取时现建：

* **hash → 文件**：遍历 UFS 片（每片首行 meta 可先跳过非目标年份），建 `contentHash → fileKey[]` 的内存表，缓存在本机 `scan-cache` 这类 L4 目录，进程重启后重建。
* **目录 → 文件**：直接读 `/copies/tree/<targetKey>.json`；UFS 侧就是目录树本身。
* **成本**：万级文件全量建表是毫秒到百毫秒级；只有实测明显卡顿时，才考虑落盘索引（届时再引入，不作为本设计的初始结构）。

理由：索引本身是“可重建投影”，先落盘等于为一个尚未出现的性能问题增加一份需要维护、需要校验、可能与事实漂移的数据。

#### K. 本机运行时

`info.json`：



```
{
  "v": 2,
  "targetId": "tgt_webdav_1",
  "dir": "WebDav-1",
  "configHash": "sha256:...",
  "configSyncedAt": 1764669600000,
  "runtime": {
    "total": "1099511627776",
    "free": "549755813888",
    "upRemaining": "10737418240",
    "downRemaining": "",
    "checkedAt": 1764669600000
  },
  "cache": { "fileCount": 1200, "totalSize": 123456789, "hasChildren": true }
}
```



* `configHash` 用于发现 registry 与 server 缓存漂移；浏览器在写 registry 后调用 server 同步端点（需补），server 不得反向覆盖 registry。

* `upload-ledger` 键改 `targetId + period`，不再用 `dir`。

* 中转路径：`data/public/<年>/<bundleKey>/<rel>`，与 `CopyRecord.remotePath` 一致；中转文件与远端同样受“只写一次”约束。

* `scan-cache` 键用 `volumeId`，不用盘符。



***

## 7. 关键操作：写哪里、读哪里



| 操作                   | 写                                                                       | 读                                          | 冲突 / 失败策略                            |
| -------------------- | ----------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------ |
| 勾选目录 / 文件（草稿）        | 本机 localStorage `zip-browser:selection-draft:v1`                        | 本机                                         | 不跨设备；不写数据组                           |
| 点击 “生成清单 / 上传”       | 创建 `/export/jobs/<jobId>.json`                                          | job + UFS + file-tags                      | job 不可变；重试复用同 job                    |
| 生成 `struct`          | `/struct/...`（投影）                                                       | annotations + file-tags + UFS              | 覆盖写；带 revision；失败保留旧片                |
| 生成 `file-list`       | `/file-list/...`（投影）                                                    | job + UFS + copy store                     | 覆盖写；`copies` 只来自 copy store          |
| 发布到 WebDAV           | 先探测 `remotePath` 三态：不存在则上传后写 `PublishRun` 与 `CopyRecord`；相同则记 `skipped`；不同则记 `conflict` 并中止该文件 | target config + runtime + UFS hash         | 冲突不覆盖；run 记 failed / conflict；不写 copy |
| 查 “这个文件有哪些副本”        | 无                                                                       | 读该目标的 `copies-<年>.jsonl`，内存索引取 `fileKey` | 同 `id` 取最后状态                         |
| 查 “这个网盘目录下有哪些副本”     | 无                                                                       | 读该目标的副本记录，按 `remotePath` 前缀读时建树 | 不落盘；空目录不存在，故没有目录记录 |
| 查 “这个 hash 在哪些文件”    | 无                                                                       | 读时遍历 UFS 片建内存索引                     | 索引不落盘，重启重建                         |
| 给目录打用户标签             | `/file-tags/<volumeKey>/<年>/tags-*.json` 追加                             | 重放所有片                                      | 片名排序决定先后；不删旧片                        |
| 收藏目录                 | `/annotations.json` v2                                                  | entries + bookmarks                        | LWW `updatedAt`；按 key 合并             |
| 给 UFS 节点打标签          | onenav 写 `/ufs-tags`                                                    | zip-browser 重放                             | 跨项目合同；zip-browser 不写                 |
| 标记网盘 `public_target` | `/net-drive-tags/<dir>/<年>/` 追加                                         | 重放                                         | 与 registry 解耦                        |
| 网盘登记 / 改配置           | `/drive-registry.json`                                                  | registry；server 读 `info.json`              | 写后同步 server；configHash 校验            |
| 查网盘剩余配额              | 无                                                                       | 本机 `info.json.runtime` + `upload-ledger`   | 运行时值不跨设备                             |
| 删除网盘                 | registry 写 `status:deleted` + `deletedAt`                               | 列表过滤                                       | 不物理删；server 缓存单独清理                   |
| 换盘符 / 换机器            | 无                                                                       | `fileKey`（volumeId+rel）                    | 显示路径从当前挂载解析；旧路径仅别名                   |
| 多端同时改选择              | 各写各的草稿（本机）                                                              | 各自                                         | 不再有全局 LWW；job 不冲突                    |

**落地状态（2026-12-02）**：副本事实源、发布三态、bundleKey 内容指纹、`copyId` 派生、oneNAV 读 `/copies` 显示徽标与远端目录均已实现；`/export/jobs`、`/index/*`、`copies/tree` 未实现（后者已判定不需要）。逐结构现状见 `docs/data-model.md`。

### 7.1 读取路径：数据组 fs 还是账户根直连（2026-12-04 核实）

不是二选一，而是**按文件在远端的位置分流**。「主机磁盘」面板一次打开会两条路都跑。

判断一份文件能不能用数据组 fs 读，只有一条判据：**它是否在后端的 `basePath` 之下**。数据组 fs 的根就是 `basePath`（当前 `app_data/folders`），挂载点之上的内容一律不可见。

账户根的实际布局（以 RemoteStorage 为例）：

```
/                                     账户根，需账户级 scope 才能枚举
├── app_data/folders/                 ← 数据组 fs 的根（basePath）
│   ├── struct/<host>.json            清单卷
│   ├── device-registry.json          设备 / 磁盘身份权威
│   └── host-disks/host-disks.v2.json 归并快照
└── ufs-nodes/<uuid>.json             CPP daemon 原始遥测，在挂载点之外
```

| 数据 | 远端路径 | 读取入口 | 为什么这样走 |
| --- | --- | --- | --- |
| 清单卷 | `struct/*.json` | `getConnectedFs()` → `appFs`（数据组 fs） | 在 `basePath` 下 |
| 设备注册表 | `device-registry.json` | `createDeviceRegistryStore({ readFs: getDataGroupFs })` | 同上 |
| 归并快照 | `host-disks/host-disks.v2.json`（§6.3 写作 `v3` 是计划名，代码与远端仍是 `v2`） | `readHostDisksAny()` → `getConnectedFs()` | 同上 |
| 原始遥测 | `ufs-nodes/*.json` | `fetchUfsNodesRaw()` 新建 `RemoteStorageFileSystem` 直连 | 在 `basePath` 之上 |

`ufs-nodes/` 走不了数据组 fs，三条原因都可复现：

1. **位置**：`ufs-nodes` 与 `app_data` 在账户根同级，`pathFor()` 只会拼出 `app_data/folders/...`，够不到。
2. **接口**：`zen-fs-config` 只暴露 `getAppDataGroup(id).fs`，没有“账户根 fs”入口；`ConfigRepo.rootFS` 是本地进程的 `node:fs`，与远端无关。
3. **授权**：RemoteStorage 令牌 scope 单独列了 `ufs-nodes:r`（与 `app_data:rw` 并列）；用同一令牌枚举账户根 `/` 返回 `401 Unauthorized`，只能直接访问 `/ufs-nodes/`。

**读取成本与兜底**：`RemoteStorageFileSystem.readFile()` 没有内容缓存，每次都是真实 HTTP RTT（实测 22 个文件，单文件 297–1123 ms，中位 325 ms）。目录列表有 5 分钟 TTL 缓存（`getCachedDirListing`），但缓存挂在实例上，换实例即失效。因此读取端必须自己兜底：

- 复用同一 RS 客户端实例，否则每次都重拉目录列表；
- 应用层对整批结果做 TTL 缓存（`ufs-nodes-reader.js` 的 `CACHE_TTL_MS`，当前 120 s）；
- 多文件并发读取（`READ_CONCURRENCY = 6`，实测 10.1 s → 3.0 s）；
- 只有用户显式点「重新读取」才 `force`，此时清 `dirListingCache` / `existenceCache`。

> 注：`fs.invalidateDirListing()` 在 `RemoteStorageFileSystem.prototype` 上并不存在（已核对完整方法列表），此前该调用一直被 `try/catch` 静默吞掉，属于死代码，已删除。

**什么条件下能统一成一条路**：把 `ufs-nodes/` 移到 `app_data/folders/` 之下即可。代价是 CPP daemon 的上报路径与 RemoteStorage 授权 scope 都要同步改，并且会打断既有 16 台主机的遥测连续性，暂不做。

### 7.2 磁盘列表的元数据缓存（2026-12-04）

`GET /api/drives` 返回本机磁盘 + 网盘登记。慢的不是文件系统，是 WMI：`server/fs-service.js` 原本每次请求都起一个 `powershell.exe` 跑 `Get-CimInstance Win32_LogicalDisk`，本机实测 **2.8–3.0 s / 次**；与 `/api/hostinfo`（同样起 PowerShell 查四条 CIM）并发时实测 3.0 s → 6.0 s → 7.0 s。这就是「进此电脑要等很久」的全部成本。

按变化频率拆开，只有两样是真正实时的：

| 字段 | 来源 | 变化频率 | 处理 |
| --- | --- | --- | --- |
| 盘符是否存在 | `fs.access` + `fs.stat` | 插拔盘、映射网络驱动器 | **每次实时** |
| 剩余空间 `free` | `fs.statfs` | 秒级 | **每次实时** |
| 总容量 `total` | `fs.statfs` 优先 / WMI `Size` 兜底 | 重新分区、格式化 | 缓存兜底 |
| 卷标 `VolumeName` | WMI | 用户改名，极低频 | 缓存 |
| 类型 `DriveType` | WMI | 盘符换了才变 | 缓存 |

例外一条：`statfs` 完全失败（该挂载不支持）时，`total` 与 `free` **成对**取缓存值。不能只补 `total` 不补 `free` —— 那会渲染成「总容量 512G / 可用 0B / 占用 100%」并把卡片标红。此时数字可能滞后至多一个 TTL。

所以只缓存 WMI 三件套，规则（`server/fs-service.js` 的 `refreshDriveMeta` / `applyDriveMeta`）：

1. **TTL 5 分钟**（`DRIVE_META_TTL_MS`），命中期间不查 WMI。
2. **过期不阻塞**：后台发起重查，本次请求先用旧值，下次请求自然拿到新值。
3. **冷缓存阻塞一次**：进程刚起（`driveMeta.at === 0`）时等待这一次查询，否则首屏没有卷标。
4. **新盘符当场补**：枚举出的盘符不在缓存里（刚插的 U 盘），同步查一次。这是唯一会给单个请求附加约 3 s 的路径，且只发生在新盘第一次出现时。
5. **失败退避 60 秒**（`DRIVE_META_RETRY_MS`）：WMI 失败不抛错，旧值继续用，1 分钟内不重试，避免每次进「此电脑」都重打一次 4 s 超时。
6. **缓存只在进程内存**：不落盘、不进数据组、不进 `drive-registry.json`，重启即失效。

明确不在缓存里的东西：

- 盘符增删实时反映，拔掉盘不会留幽灵卡片；
- 网盘登记列表 `networkDrives` 仍每次读 `codes/` 下的 `info.json`，与本缓存无关；
- 前端对 `/api/drives` **没有**额外缓存；`/api/hostinfo`（卷 ID / 磁盘 SN）另有 30 s 前端缓存（`app.js` 的 `localHostInfoFor`），两者互不影响。

接受的取舍：在资源管理器里改了卷标，页面最多 5 分钟内仍显示旧名。

***

## 8. 旧 → 新映射与迁移



| 旧                                           | 新                                             | 迁移动作                                                 | 下线条件              |
| ------------------------------------------- | --------------------------------------------- | ---------------------------------------------------- | ----------------- |
| `/selection.json.dirs`                      | `ExportJob.dirs`                              | 首次导出时冻结；旧文件保留 `migratedTo` 标记                        | 新 job 路径稳定 2 个版本后 |
| `/selection.json.files`                     | `ExportJob.files`（仅手选散文件）                    | 迁移时只保留非递归的手选文件；目录下的展开结果丢弃                        | 同上                |
| `/selection.json.copies.refs`               | `/copies/<targetKey>/copies-<年>.jsonl`       | 按 `fileKey` 反查 UFS 补 hash；补不到标 `hashPending`；路径从 `note` 解析 | 所有副本可查后           |
| `file-list.files[].copies`                  | 投影                                            | 改为生成时从副本片读；不再独立 patch                              | 新生成器上线            |
| `annotations.tags`                          | `file-tags`                                   | 逐 key 转 `fileKeycrel`；写 `set` 事件；清空 annotations.tags | onenav 同步改造完成     |
| `annotations.paths` + `bookmarks`           | `entries[label]` + `bookmarks`                | 旧描述符里只保留 label；路径丢弃                                | 一次迁移              |
| `host-disks.manualSerial`                   | `device-registry` aliases                     | 生成 `serial` alias；host-disks 只读展示                    | registry 可写后      |
| `host-disks.volumeAliases`                  | `device-registry` aliases（kind `volumeLabel`） | 迁入；doc 字段删除                                          | 同上                |
| `host-disks.partitionAliases`               | 本机 UI 偏好                                      | 不跨设备；localStorage                                    | 同上                |
| `drive-registry.totalcfreecupRemaining/...` | `info.json.runtime`                           | 迁到本机；registry 删字段                                    | server 读新 runtime |
| `drive-registry.fileCount / totalSize/...`    | 不保留；从扫描c`file-list` 现算                     | registry 删字段；没有 `importedFrom` 计数                             | 投影可重建             |
| `/file-tags/<key>.json` 整表                  | `/file-tags/<volumeKey>/<年>/tags-*.json`      | 读旧表作基线；新写事件片；不删旧表                                    | onenav 能读分片       |
| 发布结果 `results` map                          | `items[]`                                     | 读旧 map 兼容；新写数组                                       | 旧 run 过保留期        |
| 旧 appId 数据组键 / localStorage                  | 删除或只读                                         | 一次性迁移；加 `migrated` 标记                                | 2 个版本后            |

### 8.1 迁移顺序（每步可独立回退）

**P0：先把事实说清楚**



1. 修 `docs/file-info-storage.md`：标注 `/copy-refs`、`file-tags` 分片、`confirmDialog` 为 “计划 / 未实现”；把 `selection` 注释改对。

2. 加一个只读审计脚本 / 测试：扫描数据组，输出每个结构的 `v`、时间类型、key 形态、缺失字段。先有基线再改。

**P1：加法，不改路径**

3\. UFS 节点加 `key`、meta 加 `hostIdcscanIdchashAlgo`；旧 `id` 保留。

4\. Copy 写入新记录时补 `contentHashcsizectargetIdcrunId`；旧记录读时按 `fileKey` 回填；先双读。

5\. `file-list` 生成时优先从 copy store 取 `copies`；旧片继续可读。

**P2：拆 selection**



1. 新增 `/export/jobs` 与 `/copies`；`selection.json` 只读，首次写入时生成 `migratedTo`。

2. 发布器改为读 job + 按目标追加 `copies-<年>.jsonl`；`recordCopyRefs` 改为 `appendCopyRecord`，并在写入前做三态探测。

3. 删除旧内联 `copies` 的写路径；保留读兼容一个版本。

**P3：收敛身份与目标**

9\. `drive-registry` 拆出 `targets` 配置；`info.json` 加 `configHash`；补 registry→server 同步端点。

10\. `host-disks` 去掉可写别名；手工 SN 写 `device-registry`；`host-disks` 重建。

11\. 加 targetcdevice 墓碑；删除改状态。

**P4：标签**

12\. `file-tags` 分片 + `rel` key；与 onenav 同步发版；旧整表作基线。

13\. `annotations` 去 `tags`，只留 entriescbookmarks；UI 改读 `file-tags`。

14\. `struct` / `file-list` 的标签只做投影；`file-tags` 的 `书签` 保留标签继续单向导出。

**P5：清理**

15\. 删除旧 localStorage 键、旧 appId 数据组键、旧 `selection.json`、旧 `drive-cache.json`、旧 `host-disks.json`（确认墓碑策略）。

16\. 加内存索引重建测试与一致性检查；删除兼容读代码。

### 8.2 迁移注意



* **不要**`unlink`**后同路径重建**：数据组会写 tombstone，可能把新文件删掉；用新路径或保留空壳 `{v, migratedTo}`。

* **副本回填 hash**：优先从 UFS 同 `fileKey` 取；其次本地文件现算；都失败则 `hashPending`，不要伪造成 `sha256:`。

* **旧**`fs:`**键补 host**：只能按 “当前导入主机” 批量补；如果两台机器曾写同路径，先人工确认，不能自动合并。

* `targetId`**迁移**：用 `tgt_ + fnv1a(dir)` 确定性生成，保证旧 `net-drive-tags`c 缓存目录能对上；新目标再用随机 ID。

* `file-tags`**分片**：旧整表只读不改；新事件片写入后，读侧 “旧表基线 + 新片重放”。在 onenav 未升级前，不要删旧表。



***

## 9. 不变量与验收

### 9.1 必须成立的不变量



1. 每个 `CopyRecord` 都有非空 `contentHash`、`fileKey`、`targetId`、`remotePath`；否则不得标 `active`。

2. 每个 `fileKey` 的 `volumeId` 能解析到 `device-registry` 的卷实体，或显式标 `identityPending`。

3. 任何投影（`struct`、`file-list`、`host-disks`、`file-list.copies`）都能从事实源重建；不得有 “只存在于投影” 的事实。

4. 同一 `(fileKey, contentHash, targetId)` 只有一个 `copyId`；同内容重复发布幂等；`remotePath` 是常量，不写 `moved`。

5. `remotePath` 与源目录结构一一对应，由 `(年, bundleKey, rel)` 唯一决定；同一路径只允许写入一次，冲突即拒绝。

6. 目录级查询走 `/copies/tree/`；不存在“空目录”概念，发布器只建文件所需目录。

7. 同一 `fileKey` 在不同 bundle 下的副本是并列记录，互不覆盖；按 `publishedAt` 排序。

8. 采用 D3-A 时，`annotations.tags` 不再存在，用户标签只从 `file-tags` 读；采用 D3-B 时，`annotations.tags` 只能标为 `cacheOf:'file-tags'`，不得反向成为事实源。

9. `drive-registry` 不含 `freecremainingcfileCount / totalSize` 等易失值；`info.json` 带 `configHash`。

10. `host-disks` 不含可编辑手工映射；所有别名以 `device-registry` 为准。

11. 所有内部事实的 `*At` 是毫秒整数；外部合同是 ISO 字符串，适配层负责转换。

12. 标签事件重放只依赖片名排序，不依赖 mtime / 时钟。

13. 不存在持久索引；内存索引丢了就重建，不影响事实读取。

14. 删除是墓碑，不是物理消失；历史副本 / 发布记录仍可查。

15. 读侧索引分三个维度，各答各的问题：`byId`（一份副本一行，同 id 取 `publishedAt` 新者）、`byFileKey`（该文件的各份副本，长度即**副本数**）、`byRemote`（`targetId + remotePath` → 这条路径上是什么，吃**全量**记录）。去重结果只用于身份与副本数，不得用来建位置索引。

**为什么 15 要单列（2026-12-12 修）：** `bundleKey` 曾在末尾拼 8 位清单摘要，2026-12-06 那次发布把 303 个文件写进 `…-AllBackup-fxcvr3-00f9cf52/` 一整片，同一份副本于是有两条同 `id`、路径不同的记录。旧索引第一趟按 `id` 留最新、第二趟只拿幸存者填 `byRemote`，规范路径（`…-fxcvr3/…`，蓝奏上真实存在且带分享链接的那条）就此在位置索引里消失：当前路径 `recordAtRemote` 查不到 → 判 `write` → 整包重传，同时账上副本数被两条路径算成两份。现在的规则是位置维度吃全量、同路径多条按 `publishedAt` 取新且 `deleted` / `missing` 压住更早的 `active`；身份维度新记录缺 `share` 时沿用旧记录的链接；副本数只认身份维度。分片清理同步收紧：换过目录代际的两片不算「被整片取代」，只有同目标、同 `id`、同路径的重复陈述才可清。那批幽灵记录（`runId 20261206-111818-b50a58`）已按此删除——蓝奏上传进度账本 `.lanzou-progress.json` 里从未出现 `-00f9cf52`，没有分享链接或云端事实随之丢失。

### 9.2 建议加的测试



* `copy-record.test`：同内容重复发布幂等；同路径不同内容必须 `conflict` 且远端不变；新 bundle 产生新路径与新记录。
* `copy-store.test`：同一份副本换过目录代际时，两条路径都要判 `same`、副本数仍为 1；同路径的 `deleted` 不被更早的 `active` 盖回来。
* `copy-shard-prune.test`：只差目录代际的两片不得判成「被整片取代」。

* `selection-job.test`：草稿不写数据组；冻结 job 不可变；job 只存选择意图，不随磁盘变化而改。

* `file-key.test`：`C:`、`C:/`、`c:/` 归一；两台主机同路径不撞；zip entry 归一。

* `timestamp.test`：ISOcms 转换；排序。

* `projection.test`：删掉 `file-list.copies`、`copiesctree` 后能从副本片重建。

* `tag-scope.test`：`file-tags` 与 `ufs-tags` 不互相污染；取消书签不删用户标签。

* `migration.test`：旧 `selection.json`、旧 `file-tags`、旧 `host-disks` 迁移幂等；重复执行不产生重复记录。

* `index.test`：内存索引重建后，hash 查询结果一致。



***

## 10. 决议与待拍板

* 已定：D2（同一远端路径只写一次，拒绝覆盖）。
* 待拍板：D1、D3、D4、D5。

### D1. 选择草稿要不要跨设备？（已定：A）

* **A（已采用，2026-12-13）**：草稿只在本机（localStorage），只有冻结的 `ExportJob` 进数据组。优点：无冲突、写入少、语义清楚；缺点：换机器不能接着勾。落地见 `web/manifest-selection.js` 的 `localOnly` + `adoptLegacyFile()`：首次加载把数据组 `/selection.json` 的 `dirs`/`files` 搬过来后删掉该文件。

* **B**：每主机一份草稿 `/selectioncdrafts/<hostId>.json`，同主机 LWW，跨主机不合并。折中；仍会写数据组。

* **C**：保留全局草稿 LWW。就是现在的 `selection.json`，冲突最多，不建议。

### D2. 同一远端路径重复发布时怎么办？（已定：拒绝覆盖）

* **A（已采用）**：`remotePath` 只写一次。不存在→写；hash 相同→`skipped`；hash 不同→`conflict` 并拒绝。历史靠换 bundle，不靠覆盖。
* **B（已否定）**：允许覆盖 + 版本段c归档区补旧版。属于为一个不该发生的动作做补偿。
* **C（已否定）**：允许覆盖、不留旧版。直接违反“副本可追溯”。

### D3. `file-tags` 是否与 onenav 同步改分片？



* **A（推荐）**：两边同时改 “按年分片 + 事件重放 + `rel` key”。这是唯一能让 `annotations` 去标签、又不违反追加原则的方案；需要 onenav 发版。

* **B**：`file-tags` 继续整表覆盖，`annotations.tags` 保留为本地缓存；承认它不是严格事实源，只做兼容。迁移成本低，但重复和覆盖风险仍在。

* **C**：新建一个 zip-browser 私有标签库，`file-tags` 只做导出。会变成第三套标签，不建议。

### D4. 副本保留策略？



* **A**：记录全保留，UI 只显示最近 N 条。便于审计，存储增长可控；远端不存在“旧版本”，历史版本就是历史 bundle。

* **B**：每文件每目标只留最近 K 个版本，旧记录标 `deleted`。省空间，但 “旧副本仍可查” 有期限。

* **C**：永久全留。最安全，长期成本最高。

### D5. 路径改名范围？



* **A（推荐）**：只动内部坏语义路径（`selection.json` 拆成 `/export/jobs/` + `/copies/`），以及版本化 `host-disks.v3`；`struct`、`file-list`、`device-registry`、`drive-registry`、`file-tags`、`ufs-public-state` 等外部 / 稳定路径不动。

* **B**：全部改成新命名（`publish-runs`、`user-index` 等）。更干净，但迁移面大、外部读取方要跟。

* **C**：全部不动，只在 schema 内加字段。最保守，但 `selection.json` 的坏语义会继续。

### D6. `file-tags` 的 `safeKey` 何时收敛到 `netDriveKey`？



* **现状**：新命名空间 `volume-tags` 用 `netDriveKey`（净化 + 条件哈希），`file-tags` 用 `safeKey`（纯净化）。`volumeId` 含 `:` 时两者目录名不同（`Richard::C` → `Richard__C` vs `Richard__C-<hash>`）。
* **A（本次采用）**：`volume-tags` 先独立用安全键，`file-tags` 不动。两者靠 `volumeId` 语义对应，不靠目录名对应；`file-tags` 将来迁移时一起切。
* **B**：`volume-tags` 也用 `safeKey`，与 `file-tags` 目录名逐字一致。代价是继承 `safeKey` 的塌陷风险，新空间没必要背这个包袱。
* **C**：立刻把 `file-tags` 切到 `netDriveKey` 并迁移旧目录。会同时动 onenav 读侧，本期不做。

***

## 11. 与需求的对应



* **FR-03（副本可追溯）**：靠 `CopyRecord` 的 `contentHash + targetId + remotePath + status`；`remotePath` 只写一次，冲突拒绝；当前四处半份记录无法满足。

* **FR-04（按 hash 反查）**：靠 UFS 节点 `hash`，读时建内存索引；目录链的正向查询用 UFS 树，反向用同一张内存表。当前只有 “先看到文件再查 hash”。

* **FR-02（上传）**：`PublishRun.items[]` 补 `hashcsize`，`info.json` 拆运行时，`upload-ledger` 按 `targetId`；否则配额与审计继续混。

* **FR-01（浏览 / 选择）**：草稿本机 + frozen job，解决 “只是选择也写数据组” 的疑问；只有真正要跨端 / 服务端执行的作业才进数据组。



***

## 12. 一句话总结

**先把 “谁能写” 收敛成一个所有者，再把 “文件是谁” 统一成**`fileKey`**，最后才谈 JSON 长什么样。** 否则只是把重复从 A 文件搬到 B 文件；`selection.json` 拆得再漂亮，副本没有 hash 仍然查不回旧版本。



***

## 附录 A：路径里的 `<xx>`、`...` 到底是什么

文档里的尖括号和省略号**都不是实际目录名**，是占位符。之前这些规则散在 §6.2c§6.4，没有集中说明；这里统一列出来。



| 写法                     | 含义                        | 生成方式                                                                                       | 示例                                           |
| ---------------------- | ------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------- |
| `...`                  | 省略号，表示 “这里还有内容，示例没写全”     | 不生成；实际路径必须替换成真实值                                                                           | `vol:...cPhotosca.jpg` 里的 `...` 是 `volumeId` |
| `<volumeId>`           | 卷的稳定身份                    | 优先 `.dir-struct-id` 的 UUID；其次卷序列号派生；未解析时 `tmp:<hostId>:<letter>`                           | `vol-550e8400-...`                           |
| `<rel>`                | 卷内相对路径                    | UTF-8 NFC、` / ` 分隔、无前导 ` / `、无 `.` / `..`                                                        | `Photosc2024ca.jpg`                          |
| `<zipRel>` / `<entry>` | zip 文件相对路径 / 包内条目         | 同 `rel` 规则；条目保留 zip 内路径                                                                    | `Photosca.zip` / `docsca.txt`                |
| `<hostId>`             | 设备 / 主机稳定 ID              | `device-registry` 的 `devices[].id`；不要用主机名当新键                                               | `dev_desktop`                                |
| `<abs>`                | 本机绝对路径                    | 仅用于 `local:` 兜底，不参与跨设备身份                                                                   | `C:\Temp\a.txt`                              |
| `<xx>`                 | **两位十六进制分片前缀**，不是 “叉叉” 字面 | 取输入摘要的前 2 位；不同用途取不同输入，见下两行                                                                 | `9f`                                         |
| `<targetKey>`          | 网盘目标在副本路径里的安全键            | `safeKey(targetId)`                                                          | `tgt_webdav_1`                               |
| `<xx>`（hash 索引）        | 若将来落盘索引时的分片前缀            | **直接取** `contentHashHex.slice(0, 2)`；不再做 SHA-1。当前不落盘，仅备查 | `hashc9f.jsonl`（未启用）                    |
| `<hash12>`             | 内容 hash 的短版本（仅显示用）              | 去掉 `sha256:` 后取前 12 位小写十六进制；不再用于路径                                                                | `9f2c1d7a3b5e`                               |
| `<volumeKey>`          | 卷在路径 / 文件名里的安全形式          | `safeKey(volumeId)`；旧回退 `<host>::<盘符>` 仅迁移用                                                | `vol-550e8400...`                            |
| `<bundleKey>`          | 发布目录名                      | `ufsTagKey(bundleId)` = `sanitize(bundleId)` 截 64 位 + `-` + FNV-1a base36；**不再拼内容指纹**（旧数据可能带 `-<8hex>`，仍可读） | `vol_...-1abc2`                              |
| `<safeDir>`            | 网盘目标 `dir` 的安全形式          | `safeKey(dir)`；`dir` 是不可变 ID，改展示名只改 `label`                                                | `WebDav-1`                                   |
| `<jobId>`              | 导出作业 ID                   | `job_<毫秒时间戳>_<6hex>`；创建后不变                                                                 | `job_1764669600000_a1b2c3`                   |
| `<runId>`              | 发布运行 ID                   | `YYYYMMDD-HHMMSS-<6hex>`，与现有 `stamp()` 一致                                                  | `20261202-100000-abcdef`                     |
| `<copyId>`             | 副本记录 ID                   | `cp_` + `sha1(fileKey + "\0" + contentHash + "\0" + targetId)` 前 20 位；不含路径  | `cp_9f2c1d7a3b5e6f80`                        |
| `<targetId>`           | 网盘目标稳定 ID                 | 迁移用 `tgt_` + `fnv1a(dir)`；新目标可用 `tgt_<毫秒>_<6hex>`                                          | `tgt_webdav_1`                               |
| `<6hex>`               | 6 位随机十六进制                 | 6 位十六进制随机串，用于避免同名片                                                                         | `abcdef`                                     |
| `<ts>` / `<年>`         | 时间戳 / 4 位年份               | `YYYYMMDD-HHMMSS` / `YYYY`                                                                 | `20261202-100000` / `2026`                   |
| `<seq>`                | 本机缓存序号                    | 由 server 分配，不是业务身份                                                                         | `1`                                          |

补充两点：



1. **当前代码里并没有副本目录这套路径**。`/copy-refs/<xx>.json` 只存在于旧文档的计划态；本文的 `/copies/<targetKey>/` 是新设计，尚未实现。

2. 现有代码里真正用 “随机 6hex” 的是 UFS 片名和标签事件片名。本设计已不使用按 `fileKey` 哈希的分片，`<xx>` 只剩“将来可能落盘的 hash 索引”这一处预留。

3. **hash 索引不要二次哈希**：`contentHashHex` 本身就是 SHA-256 的 64 位输出，直接 `slice(0,2)` 已经均匀；再套一层 `sha1(contentHashHex)` 只会多算一次。

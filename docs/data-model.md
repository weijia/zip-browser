# zip-browser 数据结构（当前实现 / 正式稿）

> 本文件是**当前代码真实落盘结构**的权威说明，写给需要读这些数据的程序与人：zip-browser 自身、oneNAV 的文件浏览器、以及后续接入方。
> 设计动机与取舍过程见 `data-model-v2.md`（提案/决策记录），需求见 `system-requirements.md`。
> 口径：以 `main` 分支代码为准。文档与代码冲突时以代码为准，并回来改这份文档。

***

## 1. 四个存储层

| 层 | 位置 | 谁写 | 特点 |
|---|---|---|---|
| L1 本机浏览器存储 | `localStorage` / IndexedDB | 各 store | 单机、可丢；只放偏好、缓存、未冻结的草稿 |
| L3 数据同步组 | zen-fs `fs`（`getConnectedFs().fp`），根为 `pathFor(rel)` | zip-browser | 业务事实与投影的主场 |
| L3' 配置同步组 | `/<appId>/...` | zip-browser / other tools | 只存后端描述符与工具配置，不存业务事实 |
| L4 server 本机磁盘 | `/codes/cached/<backend>-<seq>/` | server | 网盘落地目录、上传中转、流量账本 |

数据组里的路径**不带** `/public`、`/data` 这类前缀；中转与账本才有（L4）。

***

## 2. 路径总览

```
<数据组根>
  device-registry/<hostKey>.json        # 设备与卷身份（按主机分片，实体结构外部 v1 兼容）
  drive-registry.json                   # 网盘目标配置（纯配置）
  annotations.json                      # 标签 + 路径描述符 + 书签（v1，待收口）
  selection.json                        # 已退役：仅作一次性迁移来源，迁完即删（草稿改存本机）
  copies/
    <targetKey>/<年>/copies-<stamp>.json    # 副本事实（追加）
  ufs/
    <年>/ufs-<stamp>-<6hex>.jsonl            # 快照 bundle：首行 meta，后续每行一个节点
    <年>/ufs-<stamp>-<6hex>.json             # 旧格式分片（只读兼容，不再新写）
  ufs-tags/<ufsTagKey(bundleId)>/<年>/tags-<stamp>.json
  net-drive-tags/<safeKey(dir)>/<年>/tags-<stamp>.json
  file-tags/<safeKey(volumeKey)>/<年>/tags-<stamp>.json
  ufs-public-state/<safeKey(runId)>/<年>/publish-<stamp>.json
  struct/<prefix>.<host>.json           # 主机索引（外部投影）
  struct/<分片基名>.json                 # 卷分片
  file-list/<volumeKey>/<dirKey>.json    # 文件清单（外部投影）
  file-list/<volumeKey>/_picked.json     # 手选散文件
  host-disks/host-disks.v2.json          # 主机磁盘投影（v3 尚未落地）
  host-disks/host-disks.mirror.json      # 主文件缺失时的兜底副本
  vault                                  # 数据组内的小对象（KDBX base64）
  defaultPassword                        # 同上，缺省密码

# ---- 以下在 server 本机磁盘，不在数据组 ----
  /codes/cached/<backend>-<seq>/info.json         # 网盘配置缓存 + 运行时容量
  /codes/cached/<backend>-<seq>/.meta             # 缓存元信息
  /codes/cached/<dir>/data/upload-ledger.json     # 账期已上传字节
  /codes/cached/<dir>/data/public/<年>/<bundleKey>/<rel>   # 上传中转文件
```

命名规则：片名 `<类别>-<YYYYMMDD-HHMMSS>-<6hex>.json`，排序不依赖 mtime、只依赖片名。读取一律「跨年枚举 → 片名升序 → 重放」，新片只追加。

***

## 3. 统一规则

### 3.1 文件身份 `fileKey`

```
vol:<volumeId>/<rel>              # 已登记卷内的文件/目录
zip:<volumeId>/<zipRel>#<entry>   # zip 包内条目
local:<hostId>:<abs>              # 不属于任何已登记卷的本机路径
```

- `rel`：UTF-8 NFC、`/` 分隔、无前导 `/`、无 `.`/`..`，大小写保留。
- `volumeId` 必须稳定（`.dir-struct-id` 优先，其次卷序列号）；**盘符不能当 ID**。
- 所有结构引用 `fileKey`，不反向定义它。标签仍按 `bundleId` 寻址，是历史约定。

### 3.2 时间

- 内部事实与日志：整数毫秒（`at` / `publishedAt` / `verifiedAt` / `mtime`）。
- 外部合同（`device-registry`、`struct`、`file-list`）：ISO8601 字符串，不改。

### 3.3 写模式

| 模式 | 用在哪 | 规则 |
|---|---|---|
| 追加分片 | 副本、发布运行、三类标签、UFS | 只新建片，不改旧片；读取按片名升序重放 |
| 不可变快照 | 导出作业 | 创建后不改 |
| LWW 小文档 | `device-registry`、`drive-registry`、`annotations` | 整份覆盖，靠 `updatedAt` 决胜 |
| 可重建投影 | `struct`、`file-list`、`host-disks` | 允许覆盖；禁止被当作事实源反写 |

这四种模式对应存储接口的四类方法（见 `module-design.md` §4）：追加型走 `copies.append` / `ufs.appendBundle` / `ufs.appendTags`，覆盖型走 `fileList.put` / `docs.put`；接口不暴露目录与分片，后端各自落地。

### 3.4 schema 版本

统一用 `v`。`contentHash` 表示内容版本，投影用 `revision`。

***

## 4. 副本：唯一事实源 `copies/`

### 4.1 落点

`copies/<targetKey>/<年>/copies-<stamp>.json`，`targetKey = safeKey(targetId)`，`targetId` 就是网盘登记里的 `dir`。

一片一批：

```
{ "v":1, "kind":"copy-batch", "at":1764669600000, "runId":"20261202-100000-abcdef",
  "host":"pc", "targetId":"D:\\Dav\\public", "records":[ CopyRecord, ... ] }
```

### 4.2 `CopyRecord`

```
{
  "v": 1,
  "kind": "copy",
  "id": "cp_9f2c1d7a3b5e6f80",
  "fileKey": "vol:vol-1/Photos/a.jpg",
  "contentHash": "9f2c...",          // 裸小写十六进制，不带 sha256: 前缀
  "size": 12345,
  "targetId": "D:\\Dav\\public",
  "targetKind": "WebDav",
  "remoteDir": "2026/ufs-...-1abc2-9f3c1d7a/Photos",
  "remoteName": "a.jpg",
  "remotePath": "2026/ufs-...-1abc2-9f3c1d7a/Photos/a.jpg",
  "runId": "20261202-100000-abcdef",
  "publishedAt": 1764669600000,
  "status": "active",
  "verifiedAt": 1764669600000
}
```

- `id = cp_ + sha1(fileKey + "\0" + contentHash + "\0" + targetId)[0..20]`，**不含路径**。
- `remoteDir` / `remoteName` 由 `remotePath` 派生，冗余存一份便于按目录聚合。
- **没有 `url`**：URL 由「网盘登记的 endpoint + remotePath」在显示时现拼（`remoteUrlFor()`），换域名不会让历史记录指向错地址。
- `status`：`active` / `skipped` / `conflict` / `missing` / `deleted` / `failed`。
- 没有内容 hash 的记录不允许写成 `active`；绑定的远端文件算不出 hash 时，只能写 `skipped` + `declared`，并带 `hashSource: 'unknown'`（见下表）。
- **一条 `active` 记录就是一份副本**，发布写入的和层位复制写入的同权，记录里不区分来源，也没有 `channel` 字段。分层判定汇总时先折算存储再计数：同一 `targetId` 只算一份，同一物理盘上的多个卷也只算一份；`skipped`/`conflict`/`missing`/`deleted`/`failed` 不算。

绑定副本额外带三个字段（2026-12-13）：

| 字段 | 含义 |
|---|---|
| `declared: true` | 这条副本是「认领」出来的，不是本次搬字节写出来的 |
| `source` | 认领来源：`ufs`（UFS 快照里已有同名文件）/ `manual`（表单里填链接或卷路径） |
| `boundAt` | 认领时间（毫秒） |

hash 来源额外带一个字段（2026-12-13，向后兼容，老记录缺省按 `measured`）：

| 字段 | 取值 | 含义 |
|---|---|---|
| `hashSource` | `measured` | 本机文件实测 SHA-256 |
| | `declared` | 取自 UFS 快照节点上已声明的 hash |
| | `unknown` | 拿不到 hash（远端文件、未生成哈希上传）；此时 `contentHash` 为空，`id` 用 `sha1(fileKey\|targetId\|remotePath)` 兜底，状态只能是 `skipped` |

绑定的 `status` 只能是 `skipped`：远端文件本来就在，我们既没写也没覆盖。`contentHash` 仍是本机这份文件的 hash——两边是同一份内容，所以远端那份的 hash 与它相同，只是没去远端核一遍。撤销绑定 = 追加同 `id`、`status: 'deleted'` 的记录。

谁写什么状态：

| 写入方 | 状态 | 场景 |
|---|---|---|
| 发布器 `ufs-public-publisher` | `active` / `skipped` / `conflict` / `failed` | 真正往网盘搬字节；远端已有同 hash 时记 `skipped` |
| 层位复制（同卷内复制） | `active` | 卷内多一份 |
| 「+ 副本」/「从 UFS 挂副本」 | `skipped` + `declared` | 绑一个已经存在的远端文件，不搬字节、不碰远端 |
| 核对（`verify`） | `missing` / `active` 修正 | 远端文件没了/回来了 |
| 撤销 | `deleted` | 用户撤掉这条副本；同路径终态，不被更早的 `active` 盖回 |

### 4.3 远端路径与「只写一次」

```
remotePath = <年>/<bundleKey>/<rel>
bundleKey  = ufsTagKey(bundleId)
```

- `bundleId` 是源路径身份，重扫不变；`bundleKey` 只跟它走，**同一个目录永远同一个目录**。
- 2026-12-10 起去掉了曾在 `bundleKey` 尾部拼的 8 位清单摘要（`rel\0size\0mtime`）：清单一变（改一个文件、甚至只是 mtime 动一下）整包就换目录、全量重传，旧目录无人清理，`2026/<key>-fxcvr3/` 与 `2026/<key>-fxcvr3-00f9cf52/` 两代并存就是这么来的。版本交给记录的 `contentHash`，不再进路径。
- 同一 `remotePath` 的写入判定：

| 远端现状 | 处理 | 记录状态 |
|---|---|---|
| 不存在 | 写入 | `active` |
| 存在，hash 相同 | 跳过，不搬字节 | `skipped`（无记录时补记） |
| 存在，hash 不同、同 `fileKey` | **原地覆盖**（同一份文件的新内容） | `active` |
| 存在，hash 不同、不同 `fileKey` | **拒绝**，不覆盖 | `conflict` |

- 服务端只放行 `bundleKey` 等于 `ufsTagKey(bundleId)` 或它加 `-<8 位小写十六进制>`（旧数据兼容），防止借这一段跳到别人的目录。

### 4.4 读取

没有落盘索引。读某目标：枚举 `copies/<targetKey>/*/` 下全部片 → 片名升序 → 用 `buildCopyIndex()` 建内存表：

- `byId`：同 `id` 取 `publishedAt` 最新的一行；
- `byFileKey`：一个文件在该目标下的全部副本（可能来自不同 bundle，并列）；
- `byRemote`：`targetId + remotePath` → 记录，用于三态判定。

会把内存索引缓存到本机，进程重启后重建。**不要**把索引写回数据组。

读取必须容忍未知 `kind` 与未知字段：新版本只会追加新片/新字段，老代码忽略即可；已封口（`merged`）的片只读，不改写。

***

## 5. 发布运行 `ufs-public-state/`

`ufs-public-state/<safeKey(runId)>/<年>/publish-<stamp>.json`，每行一条结论：

```
{ "v":2, "kind":"publish-run", "runId":"20261202-100000-abcdef", "at":1764669600000,
  "host":"pc", "targets":["D:\\Dav\\public"],
  "items":[
    { "fileKey":"vol:vol-1/Photos/a.jpg", "contentHash":"9f2c...", "size":12345,
      "targetId":"D:\\Dav\\public", "remotePath":"2026/<bundleKey>/Photos/a.jpg",
      "stage":"probe|stage|upload", "action":"uploaded|skipped|conflict|failed|linked|copied",
      "bytes":12345, "reason":null }
  ],
  "recordError":"" }
```

- 只记本次发生了什么，不记配额汇总（用量以 `upload-ledger.json` 为准）。
- 预检失败也写一片（`preflight.reason`），保证失败可查。
- 历史读取兼容 v1 的 `results` 对象。

***

## 6. 内容事实 `ufs/`

- 新格式：`ufs/<年>/ufs-<stamp>-<6hex>.jsonl`，**一次「加入 ufs」写一份自包含 bundle**：首行 meta（`{ v, kind:'ufs-bundle', bundleId, hostId, scanId, addedAt, root }`），后续每行一个节点。
- 旧格式：`ufs/<年>/ufs-*.json` 只读兼容（只有 `entries[]`，没有节点树），不再新写。
- 节点字段：`rel`、`type`、`size`、`mtime`、`hash`（可选）、`crc32`（zip）、`tags`（自动标签）。
- 节点身份 `id = nodeId(type, rel)`；文件另有 `key`（`fileKey`），用于跨 bundle 去重。
- bundle 身份 `bundleId = vol:<volumeId>/<rootRel>`（源路径身份，重扫不变）；`ufsTagKey(bundleId)` 是它在路径里的安全形式。
- 读取：`parseBundleText()` 逐行解析；跨 bundle 对比按 `rel` 对齐，同 `rel` 以新 bundle 为准。

***

## 7. 三类标签

都按「年 + 事件片」追加，读侧重放。**命名空间不同，不可合并**。

| 结构 | 路径 | 事实 |
|---|---|---|
| UFS 节点标签 | `ufs-tags/<ufsTagKey(bundleId)>/<年>/tags-*.json` | 某 bundle 里某 `rel` 打了什么标签（`public` 就在这里） |
| 网盘策略标签 | `net-drive-tags/<safeKey(dir)>/<年>/tags-*.json` | 某网盘登记是否有 `public_target` |
| 文件标签 | `file-tags/<safeKey(volumeKey)>/<年>/tags-*.json` | 用户给磁盘目录/zip 条目打的自定义标签 |

片内是事件：`{ op:'set'|'remove', rel, tags:[...] }`，重放得到 `rel → tags[]`。

***

## 8. 身份与配置

### 8.1 `device-registry/<hostKey>.json`

LWW 小文档，`{ v, updatedAt, devices[] }`。每个实体：`id`、`type`（`host` / `disk` / `volume` / `network`）、`primaryName`、`aliases[]`（kind 见 `device-schema.js`）、`links`（`volumeIds` / `diskIds` / `hostnames` / `deviceUuid`）。这是主机、磁盘、卷身份的**唯一所有者**；`host-disks`、`struct`、`file-list` 只引用。

存储按主机分片：`/device-registry/<hostKey>.json`，`hostKey = 主机名规范化 + MachineGuid 前 8 位`。每台机只写自己那片，读时把全部片按 `id + type` 合并（新的 `updatedAt` 为准，别名与 links 取并集）。旧版单文件 `/device-registry.json` 只在分片目录不存在时读一次做迁移来源，之后原地保留、不再读写。

### 8.2 `drive-registry.json`

LWW 小文档，`{ v, updatedAt, targets[] }`。每个目标：`targetId`（不可变 `dir`）、`name`、`backend`、`url`、`remotePath`、`keepassId` 等**纯配置**。

不含 `free` / `upRemaining` / `fileCount` / `totalSize` 这类运行时或统计值——它们随时会变，写进 registry 就是第二事实源。

### 8.3 server 侧缓存 `/codes/cached/<backend>-<seq>/`

- `info.json`：server 需要的落地配置 + 运行时容量；与 registry 通过 `configHash` 比对发现漂移。
- `.meta`：缓存元信息。
- `data/upload-ledger.json`：按账期累加已上传字节，唯一用于限额判断的计数。

***

## 9. 选择草稿（本机）与已退役的 `selection.json`

**2026-12-13 起草稿不进同步组**：`dirs` / `files` 只存本机 localStorage，键为 `zip-browser:manifest-selection:v1`、`zip-browser:file-list-selection:v1`；换机器要重新勾（data-model-v2 §10 D1-A）。

- 一次性迁移：首次加载时若本机这两键还没草稿，就从数据组 `/selection.json` 搬 `dirs`/`files` 过来，写标记 `zip-browser:selection-localized:v1`，然后删掉 `/selection.json`（`adoptLegacySelection()`）。本机已有草稿时以本机为准，旧文件照删。
- fs 还没就绪时不写标记、不删文件，等数据组连上后重试一次。
- `copies` 段随这次迁移一起退场：既不迁移也不显示，本机旧镜像键 `zip-browser:file-copy-refs:v1` 同时清掉。副本只认 `copies/`。
- 旧版整份文件 `{ v, updatedAt, dirs, files, copies }` 仅作为迁移来源存在；迁移后不再读写，`init()` 也不会再重建它。
- 页面上的「副本」徽标来自 `copies/`；`file-list` 里的 `files[].copies` 仍是投影，数据源是 `copyViewState()`。

配置仓里早年那份 `/<appId>/file-copy-refs` 同样作废：确认读得到后直接 `unlink`，不再合并进副本视图（「已有」提示的来源就此消失）。

***

## 10. 标签页与注释 `annotations.json`

`{ v, updatedAt, tags:{...}, paths:{...}, bookmarks:[...] }`。

- `tags`：给某个 key 打的自定义标签（key 为旧式路径键）。
- `paths`：`{ kind:'dir'|'zip', path, zipPath, entry, label }`，为历史标签保留的路径描述符。
- `bookmarks`：书签列表。

当前实现仍用「路径键」而不是纯 `fileKey`，这是**已知待收口项**（见 §13）。

***

## 11. 投影

| 结构 | 路径 | 生成者 | 说明 |
|---|---|---|---|
| `struct` 主机索引 | `struct/<prefix>.<host>.json` | `manifest-export.js` | `mounts[]`，指向卷分片 |
| `struct` 卷分片 | `struct/<分片基名>.json` | 同上 | 目录树 + 自动标签 |
| `file-list` | `file-list/<volumeKey>/<dirKey>.json` | `file-list-export.js` | 文件清单；`files[].copies` 是副本投影 |
| `file-list` 手选 | `file-list/<volumeKey>/_picked.json` | 同上 | 用户手选的散文件 |
| `host-disks` | `host-disks/host-disks.v2.json`（+ `.mirror.json`） | `host-disks-browser.js` | 卷/分区快照与别名，纯投影 |

投影的共同规则：

- 允许整份覆盖；必须带 `revision` / `generatedAt`。
- **禁止反写**：任何「从投影里读到的东西」都不能当事实再写回别处。
- 删掉投影后必须能从 `ufs` + `copies` + `tags` 重建。

***

## 12. 读接口：zip-browser 与 oneNAV 共用

两边读同一批路径、同一套字段，不做各自的私有格式：

| 要显示什么 | 读哪里 | 怎么聚合 |
|---|---|---|
| 文件清单 | `ufs/<年>/*` + `file-list/*` | 片名升序重放，`rel` 合并 |
| 用户标签 | `file-tags/*`、`annotations.json` | 重放事件片；无片时退回 `annotations.tags` |
| UFS 标签（含 public） | `ufs-tags/*` | 重放 |
| 有没有副本、副本在哪 | `copies/<targetKey>/*` | 按 `fileKey` 归集；按 `remotePath` 前缀建目录树 |
| 副本 URL | 不存 | `remoteUrlFor(登记, remotePath)` 现拼 |
| 发布历史 | `ufs-public-state/*` | 按 `runId` 分组，看 `items[]` |

**副本的远端目录结构**不单独落盘：把该目标全部 `remotePath` 按 `/` 切开，读时在内存里聚合即可。空目录不存在（发布器只建文件所需目录），所以不需要目录记录，也不需要 `copies/tree`。

实现位置：

- zip-browser：`web/copy-store.js`（读事实 + 现拼 URL）、`web/copy-view.js`（文件行徽标的唯一来源）。
- oneNAV：`src/components/apps/filebrowser/copies.ts`（同一套 `volumeFileKey` / `manifestDigest` / `bundleKeyFor` / 建索引 / 远端树 / URL）、`CopyModal.tsx`（远端目录面板）、`UfsView.tsx`（UFS 文件行徽标 + 快照级「副本」按钮）。
- 一致性由两侧测试锁住：`onenav/src/components/apps/filebrowser/copies.test.ts` 的期望值由 zip-browser `web/copy-store.js` 算出，算法一改就红。
- oneNAV 的 struct 视图（`/struct` 目录树）暂不显示副本：那份投影没有 `contentHash`，只能靠 `fileKey` 猜，等 struct 携带 hash 再接。

### 12.1 例子：从哈希找到副本，依据的是哪些文件

需求 FR-04 的"给一个 hash，反查它在哪些目标、哪些路径"。下面用一个具体文件走完全程，说明每一步读哪个文件、字段从哪来。

**已知**：内容 hash `9f2c…`（`sha256:` 前缀已在写入副本时由 `normalizeHash()` 去掉，库里存的是裸小写十六进制）。

**第 1 步：直接扫 `/copies/`，就能回答"在哪些网盘、哪些路径"**

枚举所有 `copies/<targetKey>/<年>/copies-*.json`，片名升序，读每片的 `records[]`，挑出 `contentHash === 9f2c…` 的记录。不需要任何额外索引——每条副本记录自带 `contentHash`。

```
copies/WebDav-2/2026/copies-20261202-212038-a1b2c3.json
  records[] 里命中一条：
  {
    "id": "cp_9f2c1d7a3b5e6f80",
    "fileKey": "vol:vol-1/Photos/a.jpg",
    "contentHash": "9f2c…",              ← 匹配就靠这个字段
    "targetId": "WebDav-2",
    "targetKind": "WebDav",
    "remotePath": "2026/bundle-a1b2/Photos/a.jpg",
    "status": "active",
    "publishedAt": 1796214500000
  }

copies/Lanzou-1/2026/copies-20261202-212500-d4e5f6.json
  records[] 里命中另一条：
  { "fileKey": "vol:vol-1/Photos/a.jpg", "contentHash": "9f2c…",
    "targetId": "Lanzou-1", "targetKind": "Lanzou",
    "remotePath": "2026/bundle-a1b2/Photos/a.jpg", "status": "active" }
```

得到的答案：`WebDav-2` 和 `Lanzou-1` 各有一份，远端路径都是 `2026/bundle-a1b2/Photos/a.jpg`。**这一步只读 `/copies/`，不碰 UFS，也不去网盘上检查。**

**第 2 步：要回答"这是本机哪个文件"，才需要 `/ufs/`**

`/copies/` 记录里只有 `fileKey`（`vol:vol-1/Photos/a.jpg`），要还原成可读的本机路径，读 UFS bundle：

```
ufs/2026/ufs-20261202-100000-1a2b3c.jsonl
  首行 meta：{ "kind":"ufs-bundle", "id":"vol:vol-1/Photos",
               "source":{ "kind":"volume", "volumeId":"vol-1", "rel":"Photos" } }
  其中一行节点：{ "type":"file", "rel":"a.jpg", "size":12345,
                  "hash":"sha256:9f2c…" }
```

匹配规则：节点的 `hash`（去掉 `sha256:` 前缀）等于目标 hash。然后：

- `fileKey` **不是**存在节点里的，是现场算的：`volumeFileKey(meta.source, node.rel)` → `vol:vol-1/…/a.jpg`。
- 本机路径再用 `hostPathForFileKey(fileKey, 卷盘符表)` 还原 → `D:\Photos\a.jpg`。
- 目录链就是 bundle 内由 `rel` 的层级拼出的树（`Photos` → `a.jpg`），读取时按 `rel` 现建，不落盘。

**反向查询（给路径找 hash）**走同一条 UFS 数据：按 `meta.source + rel` 算出 fileKey，定位到节点，读它的 `hash`。

**依据的文件汇总**

| 问题 | 依据文件 | 关键字段 |
|---|---|---|
| 这个 hash 在哪些网盘、哪些路径 | `copies/<targetKey>/<年>/copies-*.json` | `records[].contentHash` → `targetId` + `remotePath` |
| 这个 hash 是本机哪个文件、哪条目录链 | `ufs/<年>/ufs-*.jsonl` | 节点 `hash` + `rel`，meta `source`（fileKey 现场算） |
| 把副本显示成可点开的链接 | 网盘登记（`/api/drives`） | `url` + `remotePath`，`remoteUrlFor()` 现拼；不写进记录 |

**两个注意点**：

1. hash 有两处，格式不同：UFS 节点存 `sha256:9f2c…`（带前缀），副本记录存 `9f2c…`（裸 hex）。比较前必须统一走 `normalizeHash()`，直接字符串比会漏。
2. FR-04 的"hash 反查"目前是**读时现算**，没有落盘索引（见 §13.7）。数据量小时扫全部副本片即可；将来慢了，加内存索引而不是往数据组写 `/index/`。

***

## 13. 不变量

1. 同一 `remotePath` 只写一次；内容不同即冲突，绝不覆盖。
2. 同 `(fileKey, contentHash, targetId)` 只有一个 `copyId`；重复发布幂等。
3. 每个 `active` 副本都有非空 `fileKey`、`contentHash`、`targetId`、`remotePath`。
4. 副本片、发布片、标签片只追加；读取只依赖片名排序。
5. 投影可重建、可覆盖、禁止反写。
6. 删除用墓碑（`deleted` / `missing`），不做物理删。
7. 不落盘索引；需要索引时读时现建，缓存在本机。
8. 时间：内部毫秒整数，外部合同 ISO8601。
9. 换域名不改历史记录——URL 一律现拼。

***

## 14. 与设计稿的已知差距

诚实记录尚未落地的部分，避免下一个人把设计当现状：

| 项 | 现状 | 目标 |
|---|---|---|
| `host-disks` | 仍是 `host-disks.v2.json` + `.mirror.json` 兜底 | 单文件 `host-disks.v3.json`，去掉 mirror |
| `annotations.entries` | 仍是 `tags` + `paths`（路径键，含 `kind/path/zipPath/entry`） | `entries[fileKey] = { label }`，路径描述符丢弃 |
| `copies/tree` | 未落盘（设计里是投影） | 读时聚合即可，倾向不做 |
| `ExportJob` | 未实现；草稿仍在本机 | `/export/jobs/<jobId>.json`，只存选择意图 |
| `file-tags` 分片 | 代码已有分片路径 | 与 oneNAV 同步发版后成为唯一写入口 |
| `selection.json` | 已停写，仅作一次性迁移来源，迁完即删 | 无（已完成） |
| oneNAV struct 视图副本 | 未显示（投影无 hash） | struct 带上 `contentHash` 后再接徽标 |

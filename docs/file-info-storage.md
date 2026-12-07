# zip-browser 文件信息存储体系

> **已被取代**：当前落盘结构的权威说明见 `docs/data-model.md`（as-built）。本文件保留为历史设计说明，与代码冲突时以 `data-model.md` 为准。

> 目的：把「文件相关信息」到底存在哪里、由谁读写、怎么同步，一次讲清楚。
> 范围：`web/`（前端数据层）、`server/`（本机服务）、数据同步组 / 配置同步组（远端）。
> 状态：基于 2026-12-02 工作区（提交 `4b0a516`）。早期“副本分片”计划已改为 `/copies` 事实源，见 `data-model.md` §4。

---

## 1. 总览：四层存储

```
┌─ 第 1 层：localStorage ────────────────────────────────────────────┐
│ 浏览器本地。UI 偏好、离线脏标记、各 store 的遗留镜像 / 加速缓存。   │
│ 不参与跨设备判断（唯一例外：密码库离线脏本地优先）。                │
└────────────────────────────────────────────────────────────────────┘
                              ↕ 配置组只存后端描述；appId 属于数据组
┌─ 第 2 层：配置同步组（无 appId）──────────────────────────────────┐
│ 只保存各数据同步组的同步后端/身份描述（.config/app-data-groups）。 │
│ 不承载 /vault、/annotations、/selection 等业务文件。               │
└────────────────────────────────────────────────────────────────────┘
                              ↕ 同一 appId=dir-struct-gen（数据同步组）
┌─ 第 3 层：数据同步组 fs（有 appId，app-data 组 prefix=''）─────────┐
│ 当前权威应用数据。文件级读写，自带 IndexedDB 本地副本 + 远端同步。 │
│ /vault、/selection.json、/ufs/*、/struct/*、/file-list/*、          │
│ /host-disks/*、/drive-registry.json、发布历史分片……               │
└────────────────────────────────────────────────────────────────────┘
                              ↕
┌─ 第 4 层：服务端本机磁盘 ──────────────────────────────────────────┐
│ codes/cached/<后端>-<序号>/{info.json,data/}  网盘登记与内容中转。  │
│ scan-cache/jobs.db                           扫描作业快照（SQLite）。  │
│ scan-cache/dir-index/<卷>/{dir,hash}.db      目录索引与文件 hash 库。   │
│ 与同步组无关，只在本机可见。                                        │
└────────────────────────────────────────────────────────────────────┘
```

关键入口文件：
- `web/manifest-sync.js` — 连接同步组、选择数据组、按三条通道导出清单
- `web/config-repo.js` — 配置 repo 的发布/订阅板
- `web/data-group-fs.js` — 统一解码数据组 `readFile` 返回值
- `server/drive-cache.js` — 网盘登记的本机落盘规则

---

## 2. 按数据类别梳理

### 2.1 目录清单与文件列表（struct / file-list）

| 项 | 内容 |
|---|---|
| 位置 | 数据组 `/struct/<host>.json`、`/struct/<卷分片基名>.json`、`/file-list/<volumeKey>/<层级>/files.json`、`_picked.json` |
| 结构 | 主机索引 `{version:2, source, generatedAt, generator, mounts:[{volumeId,files}]}`；卷分片 `{volumeId,name,type:'folder',part,children,sources}`；文件列表带 `files[].copies` |
| 写入方 | `manifest-sync.js` 三条通道（A 收藏增量 / B 重新扫描 / C 副本引用 patch） |
| 特点 | **单向导出**，远端是结果不是事实源；分片固定名覆盖写，用签名幂等；孤儿片用 `unlink` 清理 |
| 格式依据 | `my-data/docs/formats/dir-struct-manifest-format.md` v2 卷级拆分 |

### 2.2 选择集：selection.json

| 项 | 内容 |
|---|---|
| 位置 | 数据组 `/selection.json`（曾经是 appId 数据组键 `/manifest-selection`、`/file-list-selection`、`/file-copy-refs`） |
| 结构 | `{v,updatedAt, dirs:{dirs[],options}, files:{dirs[],files[]}, copies:{v,updatedAt,sharded:true}}` |
| 写入方 | `web/manifest-selection.js` 的 `createSelectionStore()` |
| 限额 | `MAX_DIRS=300`、`MAX_FILES=2000`、`MAX_COPY_FILES=5000`、`MAX_REFS_PER_FILE=20` |
| 冲突消解 | `dirs/files` 按 `updatedAt` 新者胜 |
| 注意 | 文件头注释还写着"三套 appId 数据组键"，但生产路径已改为数据组单文件；localStorage 三个 key 仅遗留 / 单测用 |

### 2.3 副本引用：当前实际状态与目标位置

**当前代码里没有独立的副本存储。** 副本仍在 `/selection.json` 的 `copies.refs` 里，按本地源路径分桶：

```json
{ "v": 1, "updatedAt": 0,
  "refs": { "D:/photos/2024/a.jpg": [ { "id":"webdav-...", "kind":"url",
    "value":"https://...", "label":"WebDAV · <dir>",
    "note":"发布上传到 2024/<bundleKey>/trip/a.jpg", "addedAt": 1760000000000 } ] } }
```

| 项 | 当前实际 | 目标（未实现，见 `data-model-v2.md` §6.4 E） |
|---|---|---|
| 位置 | 数据组 `/selection.json` 的 `copies` 段 | 数据组 `/copies/<targetKey>/copies-<年>.jsonl` |
| 结构 | `{v,updatedAt,refs:{<host-relative 路径>:[ref]}}` | 每行一条 `CopyRecord`，含 `fileKey/contentHash/size/targetId/remotePath/url/runId/status` |
| 分片 | 无；整份覆盖写 | 按 `fileKey` 分片，只追加 |
| 写入方 | `manifest-selection.js` 的 `set('copies')` | `appendCopyRecord()`，串行队列 |
| 读取方 | `copyRefsFor(state, path)`、`copyRefsByRel(state)` | 按 `fileKey` 读单个 `.jsonl`，取最后状态 |
| id | `webdav-${fnv(dir\|destRel)}`，不含内容 hash | `cp_` + `sha1(fileKey\0contentHash\0targetId\0remotePath)` 前 20 位 |
| 触发 | WebDAV 上传成功 → `window.ZB.recordCopyRefs()` → `addCopyRef` | 同一触发点，改写 `appendCopyRecord` |

`ref` 字段含义（仅旧结构）：

- `id` — 去重键；同一 `dir|destRel` 重复发布会被去重，**新 URL 丢失**
- `kind` — `url` / `path` / `other`
- `value` — 实际 URL 或路径（最长 2048）
- `label` / `note` — 展示文案；`destRel` 只塞在 `note` 文本里
- `addedAt` — 记录时间

> **文档历史偏差**：本节曾描述 `/copy-refs/<xx>.json`、`copyShardKey()`、`writeCopyShards()`、`enqueueWrite()` 为“本次新增”。这些函数和路径在当前代码中**不存在**（`grep` 无结果），属于未落地的计划态，不要当作基线。新设计改为顶层 `/copies/`，不再使用 `copy-refs` 这个名字。

### 2.4 UFS 虚拟网盘 bundle

| 项 | 内容 |
|---|---|
| 位置 | 数据组 `/ufs/<加入年份>/ufs-<时间戳>-<6hex>.jsonl` |
| 格式 | 首行 meta `{v:2,kind:'ufs-bundle',id,name,type,source,addedAt,rootNodeId,summary}`；后续每行一个扁平节点 `{type,id,rel,name,parentId,mtime,size,hash,hashError,partial}` |
| 写入 | 一次"加入 ufs"写一个自包含 bundle；**只新增不改写**，删除时删整个 bundle |
| 旧格式 | `/ufs/<年>/ufs-*.json` 分片只读兼容，不再产生 |
| 内容 hash | `node.hash` 来自扫描时的文件 hash（`hashError` 记录失败），发布器已读取但**尚未写入副本引用** |
| `bundleKey` | `ufsTagKey(bundleId)` = 安全化 bundleId + FNV-1a shortHash（`tags-sharded.js:25-34`） |

### 2.5 标签、书签、注释

| 数据 | 位置 | 说明 |
|---|---|---|
| 目录标签 / 书签 | 数据组 `/annotations.json` | `{tags:{'fs:<path>'\|'zip:<path>#<entry>':[]}, paths, bookmarks}`；曾写 appId 数据组 `/annotations` + localStorage 镜像 |
| UFS 标签 | `/ufs-tags/<bundleKey>/<年>/tags-*.json` | 按年分片、只追加、按片名升序重放；旧单片 `/ufs-tags/<key>.json` 作基线 |
| 网盘标签 | `/net-drive-tags/<dir>/<年>/` | 同一套事件片机制 |
| 文件标签（用户） | `/file-tags/<volumeKey>/<年>/` | 导出侧另有整表 `/file-tags/<volumeKey>.json` |
| 自动标签 | 写进 `struct` 节点 `tags` | 按目录直接子项名识别；用户标签绝不回写 struct |

### 2.6 设备身份与主机磁盘

| 数据 | 位置 | 结构 / 说明 |
|---|---|---|
| 设备注册表 | 数据组 `/device-registry.json` | `{v:1,updatedAt:ISO8601,devices:[{id,type,primaryName,aliases,links,updatedAt}]}`；SN → volumeId 映射以 alias 形式挂载 |
| 主机磁盘 | 数据组 `/host-disks/host-disks.v2.json` | 主文件；旧 `host-disks.json` 因同步组删除墓碑已弃用；`host-disks.mirror.json` 是无墓碑兜底镜像 |
| UI 偏好 | localStorage `zip-browser:hd-hide-no-disk`、`hd-volume-aliases`、`hd-partition-aliases`、`hd-serial-pending` | 隐藏无磁盘主机、卷/分区别名、待确认 SN |

### 2.7 网盘登记与本地缓存

| 层 | 位置 | 权威? |
|---|---|---|
| 数据组 | `/drive-registry.json` | ✅ 跨设备权威；按 `dir` 逐条合并，不整表覆盖 |
| 本机磁盘 | `codes/cached/<后端名>-<序号>/info.json` + `data/` | 服务端 API 读写的落地副本；`data/public/` 是 UFS public 中转目录 |
| localStorage | `zip-browser:drive-registry:v1` | UI 加速镜像 |
| 旧数据组 | `/drive-cache.json` | 只读一次迁移 |
| 旧 appId 数据组 | `/dir-struct-gen/drive-cache.json` | 不再读写 |

注意：`info.json` 只存元信息（类型/大小/剩余空间/月度配额），**不缓存网盘文件内容**。

### 2.8 发布历史与流量台账

| 数据 | 位置 | 说明 |
|---|---|---|
| 发布状态片 | 数据组 `/ufs-public-state/<runId>/<年>/publish-*.json` | 只追加，失败也记片（含原因），用于发布历史 |
| WebDAV 流量台账 | 本机 `codes/cached/<dir>/data/upload-ledger.json` | `{v:1,periods:{<账期>:{uploadedBytes,updatedAt}}}`；账期按 `quotaResetDay` 计算 |
| 中转副本 | 本机 `codes/cached/<dir>/data/public/<年>/<bundleKey>/<rel>` | 上传前的本地落地文件 |
| 远端目标 | `<登记 url + remotePath>/public/<年>/<bundleKey>/<rel>` | WebDAV 最终路径 |

### 2.9 密码库

| 数据 | 位置 | 说明 |
|---|---|---|
| KDBX 库 | 数据同步组（appId=`dir-struct-gen`）`/vault` | base64；随数据组同步上云 |
| 旧库 | 独立组 `/vault`（appId=`zip-browser`） | 启动时一次性迁移；两边内容不同时保留旧副本 |
| 离线脏标记 | localStorage `zip-browser:vault:dirty:v1` | 离线期间的改动先落 localStorage |
| 缺省解压密码 | 旧独立组 `/defaultPassword` + localStorage `defaultpw:v1` | 明文，**不上云** |
| 会话 | server 内存，24h 滑动续期 | 主密码不落盘 |

同步优先级（`vault-sync.js`）：**离线脏本地 > 共享组 > localStorage > 旧独立组**。

---

## 3. 同步链路

```
扫描本机磁盘 / UFS bundle / 网盘登记
        │
        ▼
选择集 store（/selection.json：dirs / files / copies 三段）
        │  dirs/files 决定导出范围；copies 由发布结果回填
        ▼
manifest-sync.syncNow()
   ├─ A 收藏增量：书签固定分片 + file-tags + struct 主机索引（300ms 防抖）
   ├─ B 重新扫描：scan 时间戳分片 + 全量 file-list + 主机索引
   └─ C 副本变更：patch 已生成 file-list 片的 files[].copies（零扫盘）
        │
        ▼
数据同步组远端（IndexedDB 本地副本 ↔ gitee / RemoteStorage）
```

- 连接建立：`manifest-sync.js:666-668` 创建 `<sync-group-configurator app-id="dir-struct-gen">`
- 数据组选择：上次组 > default > id，远端优先（`manifest-sync.js:119-137`）
- 各 store 通过 `config-repo.js` 共享同一个 repo；未连接时退回 localStorage 兜底
- 冲突消解各层不同：选择集按 `updatedAt`；网盘登记按 `dir` 合并；密码库脏本地优先；标签事件片按片名重放

---

## 4. 计划态与代码现状的差异

早期有一份“副本分片”改动计划，涉及 `manifest-selection.js`、`app.js`、`ufs-public-publisher.js` 及 `tests/copy-shards.test.mjs`。**这份改动没有进入当前工作区**：`/copy-refs/*.json`、`copyShardKey`、`writeCopyShards`、`confirmDialog` 在代码中都不存在，`git status` 也没有对应的已修改文件。

因此本节的“计划”不能当基线读：

1. `selection.json` 并没有瘦身为标记，副本仍在 `copies.refs` 内联；——**未实现**
2. WebDAV 部分上传与按账期顺延——**已实现**（`server/webdav-upload.js` 的 `planWebdavUpload` / 配额分段）
3. 页面内 `confirmDialog()`——**未实现**，仍走原生 `confirm`
4. 认证优先判定、`PROPFIND Depth:1` 幂等——**已实现**（`webdav-upload.js` 的 `probe` / `remoteSize`）

新的目标设计见 `docs/data-model-v2.md`：副本独立到 `/copies/`，`selection.json` 拆成 `/export/jobs/` 与本机草稿。

---

## 5. 已知不一致与风险

1. **注释过时**：`manifest-selection.js` 文件头仍写"三套 appId 数据组键 + localStorage 镜像"，实际已改数据组单文件。
2. **重复存储**：副本引用同时可能存在于 appId 数据组旧键 `/file-copy-refs`、localStorage、当前 `selection.json.copies.refs`、导出片 `files.json.copies`；`/copy-refs/*.json` 只存在于旧计划文档，没有代码。标签也有 annotations / file-tags / struct 自动标签 / ufs-tags 四套。
3. **副本去重键不含内容 hash**：`id = webdav-${fnv(dir|destRel)}`，`destRel = 年/bundleKey/相对路径`。同一文件改了内容重新发布，id 不变 → 旧记录留下、新 URL 被丢（`sanitizeCopyRefs` 按 id 去重时先到先得）。发布器已有 `file.hash` 但没透传。
4. **`unlink` 与同步组墓碑冲突**：若将来真的按片删除（`writeCopyShards` 这类方案），数据组会给该路径写 tombstone；同名片重建后可能被下一轮 tombstone pass 删掉，造成 gitee 反复 Delete/Create（`host-disks-browser.js:16-27` 已有同类教训）。**当前代码没有按片删除，所以这是设计约束，不是现网 bug。**
5. **分片键与规范化键不一致**：若按路径分片，`copyShardKey` 用原始小写路径，`relKey/sanitizeCopyRefs` 走 `hostRelativePath`；`C:\`、`C:/`、`/C/` 视角下同一文件可能落不同片。新设计改用 `sha1(fileKey)`，不再按显示路径分片。
6. **`updatedAt` 语义污染**：`copies` 段写整份 state 的 `updatedAt`，任一路径变化抬高整段时间戳，跨设备合并易误报。
7. **读路径绕过写队列**：`init/reloadFromFile` 直接读 `/selection.json`；除 `recordCopyRefs` 外调用方不等待写入完成，发布后立即读可能拿到旧状态。
8. **字段双关**：`selection.json.copies` 曾计划既当"已分片"标记又当内联容器；当前代码只当内联容器用，没有 `sharded` 分支。

---

## 6. 最小数据模型速查

```text
文件身份        rel / volumeId / bundleId / node.hash
文件元信息      size, mtime, hash, hashError, partial
用户选择        selection.json → dirs[], files[]（当前；目标：本机草稿 + /export/jobs/）
网络副本        selection.json → copies.refs[path][] → {id,kind,value,label,note,addedAt}
                （目标：/copies/<targetKey>/copies-<年>.jsonl，含 hash/targetId/remotePath）
标签            annotations.json（整表） + */<年>/tags-*.json（事件片）
设备身份        device-registry.json → devices[].aliases[]
主机磁盘        host-disks.v2.json（+ mirror）
网盘登记        drive-registry.json（权威） → cached/*/info.json（本机）
发布历史        ufs-public-state/<runId>/<年>/publish-*.json
流量台账        cached/<dir>/data/upload-ledger.json
凭据            appId 数据组 /vault（base64 KDBX） + server 内存 session
```

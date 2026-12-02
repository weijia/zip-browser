# zip-browser 文件信息存储体系

> 目的：把「文件相关信息」到底存在哪里、由谁读写、怎么同步，一次讲清楚。
> 范围：`web/`（前端数据层）、`server/`（本机服务）、数据同步组 / 配置同步组（远端）。
> 状态：基于 2026-12-02 工作区（含尚未提交的副本分片改动）。

---

## 1. 总览：四层存储

```
┌─ 第 1 层：localStorage ────────────────────────────────────────────┐
│ 浏览器本地。UI 偏好、离线脏标记、各 store 的遗留镜像 / 加速缓存。   │
│ 不参与跨设备判断（唯一例外：密码库离线脏本地优先）。                │
└────────────────────────────────────────────────────────────────────┘
                              ↕ 同一 appId=dir-struct-gen
┌─ 第 2 层：配置同步组（config repo）───────────────────────────────┐
│ 小配置，走 getConfig/setConfig。现主要用于 /vault 和 /defaultPassword；│
│ /annotations、/manifest-selection 等键是遗留镜像，已不再写。        │
└────────────────────────────────────────────────────────────────────┘
                              ↕
┌─ 第 3 层：数据同步组 fs（app-data 组，prefix=''）─────────────────┐
│ 当前权威应用数据。文件级读写，自带 IndexedDB 本地副本 + 远端同步。   │
│ /selection.json、/copy-refs/*、/ufs/*、/struct/*、/file-list/*、   │
│ /host-disks/*、/drive-registry.json、发布历史分片……               │
└────────────────────────────────────────────────────────────────────┘
                              ↕
┌─ 第 4 层：服务端本机磁盘 ──────────────────────────────────────────┐
│ codes/cached/<后端>-<序号>/{info.json,data/}  网盘登记与内容中转。  │
│ scan-cache/*.jsonl                           扫描作业缓存。          │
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
| 位置 | 数据组 `/selection.json`（曾经是配置组 `/manifest-selection`、`/file-list-selection`、`/file-copy-refs`） |
| 结构 | `{v,updatedAt, dirs:{dirs[],options}, files:{dirs[],files[]}, copies:{v,updatedAt,sharded:true}}` |
| 写入方 | `web/manifest-selection.js` 的 `createSelectionStore()` |
| 限额 | `MAX_DIRS=300`、`MAX_FILES=2000`、`MAX_COPY_FILES=5000`、`MAX_REFS_PER_FILE=20` |
| 冲突消解 | `dirs/files` 按 `updatedAt` 新者胜 |
| 注意 | 文件头注释还写着"三套配置组键"，但生产路径已改为数据组单文件；localStorage 三个 key 仅遗留 / 单测用 |

### 2.3 副本引用：copy-refs 分片（本次新增）

| 项 | 内容 |
|---|---|
| 位置 | 数据组 `/copy-refs/<两位十六进制>.json`；`/selection.json` 只留 `copies:{sharded:true}` 标记 |
| 结构 | `{v,updatedAt,refs:{<路径>:[{id,kind,value,label,note,addedAt}]}}` |
| 分片键 | 路径小写 → FNV-1a 32 位 → 低 8 位 → `00`～`ff`，最多 256 片（`copyShardKey()`） |
| 写入方 | `manifest-selection.js` 的 `writeCopyShards()`，按 `JSON.stringify(refs)` 签名只写变化片，空片删除 |
| 读取方 | `readCopyShards()` → `mergeCopyShardDocs()` 合并，兼容旧版内联 `doc.copies`，按 `id` 去重 |
| 写入队列 | `enqueueWrite()` 串行化；`awaitWrites()` / `takeWriteError()` 暴露结果 |
| 迁移 | `init()` 自动把旧内联 `copies.refs` 写成分片，并重写主文件瘦下来 |
| 触发 | WebDAV 发布成功 → `app.js:4273 recordCopyRefs()` → `addCopyRef` → `set('copies')` |

`ref` 字段含义：

- `id` — 去重键。当前 WebDAV 副本为 `webdav-${fnv(dir|destRel)}`
- `kind` — `url` / `path` / `other`
- `value` — 实际 URL 或路径（最长 2048）
- `label` / `note` — 展示文案
- `addedAt` — 记录时间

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
| 目录标签 / 书签 | 数据组 `/annotations.json` | `{tags:{'fs:<path>'\|'zip:<path>#<entry>':[]}, paths, bookmarks}`；曾写配置组 `/annotations` + localStorage 镜像 |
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
| 旧配置组 | `/dir-struct-gen/drive-cache.json` | 不再读写 |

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
| KDBX 库 | 配置同步组 `/vault`（appId=`dir-struct-gen`） | base64；随配置组同步上云 |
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
选择集 store（/selection.json + /copy-refs/*.json）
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

## 4. 当前未提交改动（副本分片）

涉及文件：`manifest-selection.js`、`app.js`、`ufs-public-publisher.js`、`drive-quota.js`、`server/index.js`、`server/webdav-upload.js`、`web/style.css` 及相关测试；新增 `tests/copy-shards.test.mjs`、`scripts/webdav-upload-test.mjs`。

要点：
1. `selection.json` 瘦身为标记，副本记录搬进 `/copy-refs/*.json`
2. 发布器支持 WebDAV 部分上传与按账期顺延，额度不足不再整体拒绝
3. 确认框改为页面内 `confirmDialog()`，避免嵌入面板里原生 confirm 卡死
4. 认证优先判定，修复 401 被误判成 409；`PROPFIND Depth:1` 替代 `HEAD` 做幂等判断

---

## 5. 已知不一致与风险

1. **注释过时**：`manifest-selection.js` 文件头仍写"三套配置组键 + localStorage 镜像"，实际已改数据组单文件。
2. **重复存储**：副本引用同时可能存在于配置组 `/file-copy-refs`、localStorage、旧 `selection.json.copies.refs`、新 `/copy-refs/*.json`、导出片 `files.json.copies`；标签也有 annotations / file-tags / struct 自动标签 / ufs-tags 四套。
3. **副本去重键不含内容 hash**：`id = webdav-${fnv(dir|destRel)}`，`destRel = 年/bundleKey/相对路径`。同一文件改了内容重新发布，id 不变 → 旧记录留下、新 URL 被丢（`sanitizeCopyRefs` 按 id 去重时先到先得）。发布器已有 `file.hash` 但没透传。
4. **`unlink` 与同步组墓碑冲突**：`writeCopyShards` 删空片用 `fp.unlink`，数据组会给该路径写 tombstone；同名片重建后可能被下一轮 tombstone pass 删掉，造成 gitee 反复 Delete/Create（`host-disks-browser.js:16-27` 已有同类教训）。
5. **分片键与规范化键不一致**：`copyShardKey` 用原始小写路径，`relKey/sanitizeCopyRefs` 走 `hostRelativePath`；`C:\`、`C:/`、`/C/` 视角下同一文件可能落不同片。
6. **`updatedAt` 语义污染**：每个分片都写整份 state 的 `updatedAt`，任一路径变化抬高所有片时间戳，合并取 max 后易触发跨设备 `onChange` 误报。
7. **读路径绕过写队列**：`init/reloadFromFile` 直接读分片并清空 `shardCache`；除 `recordCopyRefs` 外调用方不 `awaitWrites()`，发布后立即读可能拿到旧状态。
8. **字段双关**：`selection.json.copies` 既是"已分片"标记又是旧内联容器，依赖 `init` 重写清理残留。

---

## 6. 最小数据模型速查

```
文件身份        rel / volumeId / bundleId / node.hash
文件元信息      size, mtime, hash, hashError, partial
用户选择        selection.json → dirs[], files[]
网络副本        copy-refs/*.json → refs[path][] → {id,kind,value,label,note,addedAt}
标签            annotations.json（整表） + */<年>/tags-*.json（事件片）
设备身份        device-registry.json → devices[].aliases[]
主机磁盘        host-disks.v2.json（+ mirror）
网盘登记        drive-registry.json（权威） → cached/*/info.json（本机）
发布历史        ufs-public-state/<runId>/<年>/publish-*.json
流量台账        cached/<dir>/data/upload-ledger.json
凭据            config repo /vault（base64 KDBX） + server 内存 session
```

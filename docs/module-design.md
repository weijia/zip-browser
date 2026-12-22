# 领域模块与存储（设计稿 v3）

状态：**设计稿，尚未实现**（2026-12-13 第三版）。

配套：`design.md`（as-built 模块清单）、`data-model.md`（字段权威）、`copy-refs-from-ufs.md`（副本语义）。

**零数据迁移**：只调整代码归属与接口；`copies/`、`ufs/`、`file-list/`、`host-disks/` 的落点、字段、已封口片一律不动。

## 0. v2 → v3 改了什么

| 项 | v2 | v3 |
|---|---|---|
| 存储接口 | 文件原语（`readFile/readdir/stat`） | **按类型保存对象**：`copies.append/read`、`ufs.appendBundle/readBundles`、`fileList.get/put`、`docs.get/put` |
| 分片 | 共享 `journal` + `layout` | 分片是 **zenfs 实现内部**的事，接口层完全不可见 |
| 对象字段 | 分散引用 | 新增 §3，逐类型列字段、主键、写入方式、读取范围 |
| 文件列表 | 未区分写入模式 | 明确它是**可变文档**（overwrite），不是追加账本 |

一句话：接口描述“保存一份副本 / 一批 UFS 标签 / 一份文件列表”，不描述“往哪个目录写一个文件”。

## 1. 目标与非目标

目标：

- 副本、UFS、卷身份三类动作各有唯一实现，UI 只做装配与提示；
- 同一份代码浏览器与 Node 都能跑，`node --test` 覆盖判定分支；
- 换存储后端只换 `store` 实现：zenfs 用分片目录，PouchDB 用文档类型，接口不变。

非目标：不接 PouchDB（只留位）、不做内存适配器、不做跨标签锁、索引不写回数据组、不改现有封口规则。

## 2. 目录与依赖

```
shared/
  result.js                ok/issues 构造、code 枚举
  schema/copy.js           CopyRecord / CopyBatch 字段与校验
  schema/ufs.js            BundleDoc / TagBatch 字段与校验
  schema/filelist.js       FileListDoc 字段与校验
  store/index.js           按类型的存储接口（契约，无后端代码）
  store/zenfs.js           zenfs 实现（内部：分片、年/月目录、封口）
  store/pouchdb.js         PouchDB 实现（留位：doc 类型、前缀查询）
  volumes/snapshot.js      卷快照（唯一状态持有者）
  volumes/lookup.js        纯函数：letter / path / fileKey / describe / disk
  volumes/alias.js         别名写入
  copies/model.js          记录构造（makeCopyRecord / makeBoundCopyRecord）
  copies/actions.js        加 / 绑 / 删 / 查
  copies/derived.js        文件列表回写、全量重建
  ufs/facts.js             读：facts / recordsForNode / resolveOpenPath
  ufs/actions.js           写：plan / commit 编排

web/                       只有 UI
  app.js  *-ui.js  *-page.js  *-view.js  tier-dashboard.js
  manifest-sync.js         连接、flush、createStores()
```

依赖方向：`shared/**` 不 import `web/**`、`server/**`；`web/**` 不 import `server/**`；领域层不出现 DOM 全局，不收 `status()/navigate()`。`server` 加一条 `/shared/*` 静态路由，`build-dist` 收录 `shared/`。

### 2.1 模块类图

```mermaid
classDiagram
    direction LR

    class UI {
      app.js / *-ui.js / *-page.js
      +status()
      +navigate()
    }
    class CopiesActions {
      +addRecords()
      +bindUfsCopy()
      +addCopiesForDir()
      +removeCopy()
      +copiesOf()
      +copiesAt()
    }
    class CopiesModel {
      +makeCopyRecord()
      +makeBoundCopyRecord()
      +copyIdFor()
    }
    class CopiesDerived {
      +patchFileList()
      +rebuild()
      +rebuildAll()
    }
    class UfsFacts {
      +readNodeFacts()
      +recordsForNode()
      +resolveOpenPath()
    }
    class UfsActions {
      +planAddFiles()
      +commitAddFiles()
    }
    class VolumeSnapshot {
      +letters
      +registry
      +manualMap
      +refresh()
    }
    class VolumeLookup {
      +letterOf()
      +volumeOf()
      +pathIn()
      +fileKeyOf()
      +describe()
      +diskOf()
    }
    class Store {
      <<interface>>
      +copies
      +ufs
      +fileList
      +docs
    }

    UI --> CopiesActions : 调动作取 ok/issues
    UI --> UfsActions
    UI --> UfsFacts
    UI --> VolumeSnapshot : 刷新
    CopiesActions --> CopiesModel
    CopiesActions --> Store : append/read
    CopiesActions --> VolumeLookup : fileKey/path
    CopiesDerived --> CopiesActions : 读账
    CopiesDerived --> Store : put 文档
    UfsActions --> CopiesActions : bindUfsCopy
    UfsActions --> Store : appendBundle
    UfsFacts --> CopiesActions : read
    UfsFacts --> VolumeLookup
    VolumeLookup --> VolumeSnapshot : 只读快照
```

## 3. 数据对象

通用约定：

- 字段名以 `data-model.md` 为准；本文只列职责相关的关键字段；
- 未知字段、未知 `kind` 一律容忍，不抛错；
- 时间统一毫秒；`runId` 形如 `20261213-210405-1a2b3c`；
- `id` 由内容派生、稳定不变，是重放的唯一依据。

### 3.1 类型总表

| 类型 | 落点（zenfs） | 主键 | 写入方式 | 读取范围 | 可从别的类型重建 |
|---|---|---|---|---|---|
| `CopyRecord` | `copies/<targetKey>/<年>/copies-*.json` | `record.id` | 追加批次 | 按 `targetId` / 全量 | 否（权威） |
| `UfsBundleDoc` | `ufs/<年>/ufs-*.json` | `bundle.id` | 追加 | 按年 / 全量 | 否 |
| `UfsTagBatch` | `ufs/<bundleId>/tags/<年>/<月>/tags-*.json` | `(bundleId, rel)` 的事件序 | 追加事件 | 按 `bundleId` | 否 |
| `FileListDoc` | `file-list/<vol>/<年>/…json` | `doc.path` | **覆盖** | 单文档 | 是（从副本账重建） |
| `HostDisksDoc` | `host-disks.v2.json` | 固定名 | 覆盖 | 单文档 | 部分 |
| `DeviceRegistryDoc` | `device-registry/<hostKey>.json` | `hostKey` | 覆盖 | 单文档 | 否 |
| `VolumeDiskMap` | `host-disks/volume-disk-map.json` | 固定名 | 覆盖 | 单文档 | 否 |
| `TierConfig` | `tier/config/tier-config.json` | 固定名 | 覆盖 | 单文档 | 否 |

### 3.1.1 对象类图

```mermaid
classDiagram
    direction LR

    class CopyRecord {
      +string id
      +string fileKey
      +string contentHash
      +string hashSource
      +number size
      +string targetId
      +string targetKind
      +string remoteDir
      +string remoteName
      +string remotePath
      +string status
      +number publishedAt
      +number verifiedAt
      +boolean declared
      +string source
      +number boundAt
    }
    class CopyBatch {
      +number v
      +string kind
      +number at
      +string runId
      +string host
      +string targetId
    }
    class UfsBundleDoc {
      +string id
      +string type
      +object source
      +string rel
      +string name
      +number size
      +string hash
      +number birthtime
      +string[] tags
    }
    class UfsTagBatch {
      +number version
      +number at
      +string host
      +string bundleId
    }
    class TagEvent {
      +string op
      +string rel
      +string[] tags
    }
    class FileListDoc {
      +string path
      +object copyRefs
      +boolean removed
    }
    class FileEntry {
      +string path
      +string name
      +number size
      +number mtime
    }
    class DocCopyRef {
      +string id
      +string kind
      +string value
      +string label
      +string note
      +number addedAt
      +string hash
    }

    CopyBatch "1" o-- "0..*" CopyRecord : records
    UfsTagBatch "1" o-- "0..*" TagEvent : events
    FileListDoc "1" o-- "0..*" FileEntry : files
    FileEntry "1" o-- "0..*" DocCopyRef : copies
    DocCopyRef ..> CopyRecord : 引用（仅 ufs 型带 hash）
    UfsBundleDoc ..> CopyRecord : bundle 节点被绑成副本
```

### 3.2 `CopyRecord`（权威：`data-model.md` §4.2）

```
{ v:1, kind:'copy', id:'cp_…',
  fileKey:'vol:<volumeId>/<rel>' | 'local:<hostId>:<abs>',
  contentHash:'<64 位小写十六进制>' | '',
  hashSource:'measured'|'declared'|'unknown',
  size, targetId, targetKind,
  remoteDir, remoteName, remotePath,
  runId, publishedAt, status, verifiedAt,
  declared?:true, source?:'ufs'|'manual', boundAt?,
  locator?:'share', share?:{url, code} }
```

- `status ∈ active|skipped|conflict|missing|deleted|failed`；
- `unknown` 只允许配 `skipped`+`declared`；
- `contentHash` 为空时 `id = cp_ + sha1(fileKey|targetId|remotePath)[0..20]`；
- 撤销 = 追加同 `id`、`status:'deleted'`、`publishedAt: now`。

状态流转：

```mermaid
stateDiagram-v2
    [*] --> active : 上传/复制成功
    [*] --> skipped : 远端已有同 hash / 绑定
    [*] --> failed : 写入失败
    failed --> active : 重试成功
    active --> missing : 核对时远端缺失
    missing --> active : 核对时找回
    active --> deleted : 撤销
    skipped --> deleted : 撤销绑定
    deleted --> [*]
```

批次：

```
{ v:1, kind:'copy-batch', at, runId, host, targetId, records:[CopyRecord, …] }
```

### 3.3 `UfsBundleDoc` / `UfsTagBatch`（权威：`data-model.md` §6）

`UfsBundleDoc`：`{ id, type:'dir'|'file', source:{kind:'volume'|'local', volumeId?, path?, rel?}, name, rel, size, hash?, birthtime, year, tags?, nodes?[ ] }`，按 `id` 合并，后写覆盖同名字段。

标签批次：

```
{ version:1, at, host, bundleId,
  events:[ { op:'set', rel, tags:[…] } | { op:'remove', rel } ] }
```

读 = 按 `at` + 片名序重放事件，得到 `Map<rel, {tags, updatedAt}>`；`remove` 是清空该节点标签，不是删文件。

### 3.4 `FileListDoc`（可变）

```
{ v, path:'<卷>/<rel>', volumeKey?, files:[
    { path, name, size, mtime, …, copies?:[
        { id, kind:'url'|'path'|'other'|'ufs', value, label, note, addedAt, hash? } ] } ],
  copyRefs:{ files:number, refs:number },
  removed?: true }
```

- 由清单构建器生成，副本回写只改 `files[].copies` 与 `copyRefs`；
- 整体覆盖写，同一 `path` 后写赢；
- 可随时从 `copies/` 账本重建。

### 3.5 单文档

`HostDisksDoc`（v2）、`DeviceRegistryDoc`（按 `hostKey` 分文件）、`VolumeDiskMap`、`TierConfig`：字段分别见 `data-model.md` §8 与 `design.md` §2.7，接口只按名字读写，不解释内部结构。

## 4. 存储接口（按类型）

### 4.1 形状

```js
/** @typedef {Object} Store */
const store = {
  id: 'dir-struct-gen',            // 数据组标识，多组时区分来源
  ready: () => true,

  copies: {
    append({ targetId, records, at, runId, host })   // → { ids: string[], ref? }
    read({ targetId })                               // → { records: CopyRecord[], anomalies: [] }
    readAll()                                        // → { records, anomalies }
  },

  ufs: {
    appendBundle(doc, { at })                        // → { id, ref? }
    readBundles({ year? })                           // → { bundles, anomalies }
    appendTags({ bundleId, events, at, host })       // → { ref? }
    readTags({ bundleId })                           // → { nodes: Map<rel, {tags, updatedAt}>, anomalies }
  },

  fileList: {
    get(relPath)                                     // → FileListDoc | null
    put(relPath, doc)                                // → { ok, ref? }
    markRemoved(relPath, at)                         // → { ok }
  },

  docs: {
    get(name)                                        // → value | null，name 如 'host-disks.v2'、'tier/config'
    put(name, value)                                 // → { ok }
  },
};
```

- `ref` 只是诊断信息（文件路径 / 文档 `_id`），调用方不得依赖；
- 出错抛 `StorageError { code, path?, detail? }`，`code ∈ ENOENT|EACCES|ECONFLICT|EIO|ENOTSUP`；领域层用 `toIssue(err)` 翻译成 `issues[]`；
- 没有 `readdir`、没有 `stat`、没有 `unlink`：目录、分片、删文件都是实现细节。

### 4.1.1 接口类图

```mermaid
classDiagram
    direction TB

    class Store {
      <<interface>>
      +string id
      +ready() boolean
    }
    class CopiesApi {
      <<interface>>
      +append(batch) ids
      +read(scope) records
      +readAll() records
    }
    class UfsApi {
      <<interface>>
      +appendBundle(doc) id
      +readBundles(scope) bundles
      +appendTags(batch) ref
      +readTags(scope) nodes
    }
    class FileListApi {
      <<interface>>
      +get(relPath) doc
      +put(relPath, doc) ok
      +markRemoved(relPath, at) ok
    }
    class DocsApi {
      <<interface>>
      +get(name) value
      +put(name, value) ok
    }
    class ZenfsStore {
      +分片目录
      +stamp 命名
      +封口只读
    }
    class PouchStore {
      +doc 类型
      +_id 前缀查询
      +_rev upsert
    }

    Store *-- CopiesApi
    Store *-- UfsApi
    Store *-- FileListApi
    Store *-- DocsApi
    ZenfsStore ..|> Store : 实现
    PouchStore ..|> Store : 实现（留位）
```

### 4.2 语义

1. `copies.append`：一次批量；同 `id` 后写覆盖前写（按时间序重放）；写前不检查重复，重复由领域层判 `duplicate`。
2. `copies.read`：合并该目标全部批次；同 `id` 取 `publishedAt` 最新；`status:'deleted'` 是终态。
3. `ufs.appendBundle`：同 `id` 合并；`readBundles` 跨年份。
4. `fileList.put`：整体覆盖；`markRemoved` 写 `removed:true` 的墓碑文档（现状如此），不物理删。
5. `docs.put`：整体覆盖；`get` 读不到返回 `null`。
6. 所有方法幂等可重试；重复调用不得产生两份有效记录。

### 4.3 为什么不暴露文件操作

文件原语会把“怎么存”写进契约：zenfs 适合按年/月分片，PouchDB 根本不需要目录和分片，却被迫实现 `readdir` 前缀模拟。按类型描述后，两种后端各按自己的方式落：

- zenfs：目录 + 追加分片 + 封口；
- PouchDB：一个库、`_id` 前缀区分类型、一条记录一个文档。

## 5. zenfs 实现（`store/zenfs.js`）

### 5.1 映射

| 接口 | 实际动作 |
|---|---|
| `copies.append` | 写 `copies/<targetKey>/<年>/copies-<stamp>.json`，一片一批，绝不覆盖 |
| `copies.read` | 枚举年份目录 → 片名升序 → 读片 → 按 `id` 重放 |
| `ufs.appendBundle` | 写 `ufs/<年>/ufs-<stamp>.json` |
| `ufs.readBundles` | 跨年枚举 → 合并 `merged:true` 片优先 |
| `ufs.appendTags` | 写 `ufs/<bundleId>/tags/<年>/<月>/tags-<stamp>.json` |
| `fileList.get/put` | 直接 `readFile/writeFile` 该文档路径 |
| `docs.get/put` | 直接 `readFile/writeFile` 固定路径 |

### 5.2 内部规则

- 命名：`stamp()` = `YYYYMMDD-HHMMSS-<6 位随机>`，现有规则不变；
- 分片写一次就不改；封口（`merged/sealed`）沿用 `tags-sharded` 的规则，已封口片只读；
- 读取按“年 → 月 → 片名”排序，`anomalies` 报迟到片；
- 撤销副本 = 追加 `status:'deleted'` 记录，不删片、不改片；
- 墓碑由 zen-fs-config 自己生成，实现不做额外处理。

### 5.3 一次 append 的落盘时序

```mermaid
sequenceDiagram
    autonumber
    participant C as copies.actions
    participant Z as store/zenfs
    participant F as 数据组文件系统
    participant M as manifest-sync（UI 触发）

    C->>Z: append({targetId, records, at, runId})
    Z->>Z: stamp() 生成片名
    Z->>F: mkdir copies/<targetKey>/<年>/
    Z->>F: writeFile copies-<stamp>.json（新建，不覆盖）
    Z-->>C: ids, ref
    Note over Z,F: 分片、目录、命名只在这一层，接口调用方看不到
    M->>F: flush（由 UI 在动作成功后调一次）
```

## 6. PouchDB 实现（`store/pouchdb.js`，留位）

### 6.1 一个数据组 = 一个库

| 类型 | `_id` | 文档 `type` |
|---|---|---|
| `CopyRecord` | `copies/<targetId>/<record.id>` | `copy` |
| `UfsBundleDoc` | `ufs/<bundle.id>` | `ufs-bundle` |
| `UfsTagBatch` | `ufs/<bundleId>/tags/<at>-<rand>` | `ufs-tag-batch` |
| `FileListDoc` | `file-list/<relPath>` | `file-list` |
| `HostDisksDoc` / `TierConfig` / … | `<name>` | `doc` |

### 6.2 方法映射

- `copies.append`：逐条 `put`（同 `_id` 更新，`get` 拿 `_rev`）；一条记录一个文档；
- `copies.read`：`allDocs({startkey:'copies/<targetId>/', endkey:…+'\ufff0'})`；
- `ufs.appendTags`：一个批次一个文档，`readTags` 前缀扫描后按 `at` 重放；
- `fileList.put` / `docs.put`：单文档覆盖；
- `markRemoved`：`put` 墓碑文档（保留“曾存在”），或 `db.remove`（不保留），默认墓碑。

### 6.3 删除与顺序

- 业务撤销仍是 `status:'deleted'` 的记录写入（可同步、可重放），`_deleted` 只用于物理清理；
- 顺序只看 `at` 与 `_id`，不看 `_rev`；
- 多端并发写同 `_id` 会产生冲突版本，读时按 `publishedAt` 取新，冲突记 `anomalies`。

## 7. 结果模型

```js
{ ok: true, value?, results?: [{ ok:true, target, … }], issues?: [] }
{ ok: false, issues: [{ code, path?, detail? }] }
```

`code`：`no-store | no-local-path | hash-missing | duplicate | conflict | not-found | io | unsupported`。

- 单条动作：`ok` = 主目标达成，附带问题进 `issues`；
- 批量动作：`ok` = 至少一条成功，`results` 逐项，失败项同时进 `issues`（带 `path`）；
- UI 只读 `code`，`detail` 作兜底原文；测试断言 `code`。

## 8. 卷身份

- `volumes/snapshot.js`：`createVolumeSnapshot({hostId, fetchedAt, letters, registry, manualMap, aliases})` 与 `refreshVolumeSnapshot(ctx)`；UI 在 `zb:host-disks-change` / `zb:volume-letters-change` / 连接切换时去抖刷新，`fetchedAt` 超 60s 动作前强制刷一次。
- `volumes/lookup.js`：`letterOf / volumeOf / pathIn / fileKeyOf / describe / diskOf`，全同步纯函数。
- `volumes/alias.js`：`setVolumeAlias(ctx, volumeId, alias)` 走 `device-store`。

## 9. 副本

| 函数 | 说明 |
|---|---|
| `addRecords(ctx, { store, targetId, records, runId })` | 唯一写入口；补 `runId/host/时间` |
| `bindUfsCopy(ctx, { store, localPath, bundle, node, hostId })` | hash 顺序：`node.hash` → 本地实测 → `unknown`；写 `declared:true`、`source:'ufs'` |
| `addCopiesForDir(ctx, { store, rows, bundle, hashMode })` | 批量，`compute`/`skip`；返回 `results + issues` |
| `removeCopy(ctx, { store, record })` | 追加同 `id`、`status:'deleted'` |
| `copiesOf(ctx, store, fileKey)` / `copiesAt(ctx, store, targetId, remotePath)` | 查询 |
| `liveCount(records)` | `active + skipped` |

派生（`copies/derived.js`）：`patchFileList(ctx, {store, fileKeys})` 增量回写、`rebuild(ctx, {store, fileKeys})` / `rebuildAll(ctx, store)` 全量重建；失败返回 `io`，不阻塞主流程。

### 9.1 绑定副本时序

```mermaid
sequenceDiagram
    autonumber
    participant UI as UI（app.js）
    participant C as copies.actions
    participant V as volumes.lookup
    participant S as store.copies
    participant D as copies.derived

    UI->>C: bindUfsCopy({store, localPath, bundle, node, hostId})
    C->>V: fileKeyOf(snapshot, localPath, hostId)
    V-->>C: vol:... / local:... / ''
    alt 认不出所属卷
        C-->>UI: ok:false, issues:[no-local-path]
    else 认出
        C->>C: hash = node.hash → 本地实测 → unknown
        C->>S: read({targetId}) 查重
        alt 已有活记录
            C-->>UI: ok:false, issues:[duplicate]
        else 无重复
            C->>S: append({targetId, records:[skipped + declared]})
            S-->>C: ids
            C->>D: patchFileList({fileKeys})
            D->>S: put(文件列表文档)
            D-->>C: ok / io
            C-->>UI: ok:true, value:{id}, issues?
        end
    end
```

## 10. UFS

读（`ufs/facts.js`）：`readNodeFacts` / `recordsForNode` / `resolveOpenPath`，不导航不提示；盘符取快照，副本账取 `copies.read`。

写（`ufs/actions.js`）：

```js
planAddFiles(ctx, { paths, dest })
  → { ok, value:{ items:[{ path, name, action:'upload'|'skip'|'conflict', needsHash }] } }
commitAddFiles(ctx, { plan, hashMode })    // 'compute' | 'skip'
  → { ok, value:{ uploaded, skipped, failed }, issues? }
```

上传经 `ctx.upload`（`ufs-public-publisher` 实现）；中途失败只留本机 `pending` 草稿，不写远端半成品；`addCopyForNode` 不提供，UI 直接调 `copies.bindUfsCopy`。

### 10.1 加文件时序

```mermaid
sequenceDiagram
    autonumber
    participant UI as UI（app.js）
    participant A as ufs.actions
    participant S as store.ufs
    participant P as ufs-public-publisher
    participant C as copies.actions

    UI->>A: planAddFiles({paths, dest})
    A->>S: readBundles({year})
    S-->>A: 已有节点（判重名/冲突）
    A-->>UI: items:[upload | skip | conflict]

    UI->>A: commitAddFiles({plan, hashMode})
    loop 每个 upload 项
        A->>P: upload(path, dest)
        P-->>A: remotePath / hash?
        A->>S: appendBundle(bundleDoc)
        opt 同时建副本
            A->>C: bindUfsCopy({store, localPath, node})
        end
    end
    A-->>UI: uploaded / skipped / failed
    Note over A,UI: 中断只留本机 pending，不写远端半成品
```

## 11. 多组

- `ctx.stores[]`（当前选中组排最前）；领域动作**显式收 `store`**：读对象时把它所属的 `store` 一起带回（如 `readNodeFacts` 返回 `store`），写就写到那个组，不靠猜；
- 新建、与已有对象无关的写入用 `ctx.store`（选中组）；
- 读合并：同 `id` 取选中组优先；同 `fileKey` 不同 `contentHash` 不合并，报 `conflict`，UI 提示“跨组冲突 N 条”；
- 新片带 `group` 字段（老片没有按空串），仅用于审计。

## 12. 双运行时

- `shared/` 标准 ESM、无 DOM；Node ≥18；
- 浏览器：`ctx = createContext({ api, stores, store, volumes, copies, upload, now, sync })`；
- Node：`api` 直调 server 函数，`store` 用 zenfs 实现或临时目录实现，`sync.flush` 为空；
- 纯函数（`lookup`、`liveCount`、`schema` 校验）不收 `ctx`；
- 测试：`tests/store-contract.mjs` 导出 `runStoreContract(makeStore)`，同一套用例跑 zenfs 与临时目录实现；`tests/store-equivalence.mjs` 验证两实现对同一批对象读出相同结果；依赖扫描进 `npm test`。

## 13. 零数据迁移

| 项 | 变不变 |
|---|---|
| 落点、分片命名、年份分层 | 不变 |
| 记录字段 | 不变（新增 `hashSource` 可选） |
| 已封口片 | 只读 |
| 撤销（同 `id` + `status:'deleted'`） | 沿用现状 |
| 索引 | 仍只存内存 |

兼容约束：写入只追加（`fileList`/`docs` 除外，它们本来就是覆盖写）；读取容忍未知 `kind`/字段。

## 14. 迁移顺序（代码）

1. `result.js` + `schema/*` + `store/index.js` 契约 + `tests/store-contract.mjs` 骨架；
2. `store/zenfs.js`：用现有 `tags-sharded`/`ufs-store` 的命名与遍历实现 `copies`、`ufs`、`fileList`、`docs`，行为不变；
3. `volumes/snapshot.js` + `lookup.js`，`app.js` 改用它；
4. `copies/model.js`（纯搬）+ `copies/actions.js`（写入收口）；
5. `copies/derived.js`：清单回写与重建；
6. `ufs/facts.js`：目录树、详情页、点行打开三处共用；
7. `ufs/actions.js`：两个“加 UFS”入口合一；
8. 剪枝：删 `app.js`、`host-disks-browser.js` 里重复的卷身份拼装与副本写入；
9. 收尾：依赖扫描进测试；`app.js` 中 `vol:`/`local:` 拼装清零。

## 15. 验收

- `node --input-type=module -e "await import('./shared/store/index.js')"` 通过；
- `runStoreContract` 两个实现都通过；等价性用例通过；
- `copies.append|ufs.appendTags` 只出现在 `shared/copies`、`shared/ufs`；
- `app.js` 不出现 `vol:`/`local:` 拼装、不直接写分片；
- 批量用例覆盖部分成功（`results` 与 `issues` 同时非空）；
- 每个切片全量 `npm test` 通过（基线 1014）。

## 16. 取舍

- 跨标签写锁：不做；同 `id` 后写覆盖前写天然收敛；
- PouchDB 物理删：默认不物理删，保留墓碑文档；需要清理时显式 `db.remove`；
- 封口调度：留在 UI/脚本，不进领域层；
- share 型副本：`addRecords` 透传 `locator/share`，领域层不解释；
- 单文档覆盖写（`fileList`、`docs`）不做历史版本，重建能力来自副本账。

## 17. 实施进度

| 步骤 | 状态 | 落地内容 |
|---|---|---|
| 基线 | 完成 | tag `pre-refactor-20261213`（v0.1.3 + UFS 详情页/副本回退）；全量 1014 项通过 |
| 1. result + schema + store 契约 | 完成 | `shared/result.js`、`shared/schema/{copy,ufs,filelist}.js`、`shared/store/index.js`、`tests/{result,schema,store-contract}.test.mjs`、`tests/helpers/temp-store.mjs`；`web/copy-store.js` 改为从 `shared/schema/copy.js` 转出，行为不变；全量 1042 项通过 |
| 2. `store/zenfs.js` | 待做 | 用现有 `tags-sharded` / `ufs-store` 规则实现四类集合 |
| 3. `volumes/*` | 待做 | 快照 + 纯查询，接进 `app.js` |
| 4. `copies/actions` | 待做 | 写入收口 |
| 5. `copies/derived` | 待做 | 清单回写与重建 |
| 6. `ufs/facts` | 待做 | 三处共用 |
| 7. `ufs/actions` | 待做 | 两个“加 UFS”入口合一 |
| 8. 剪枝 | 待做 | 删除重复拼装 |
| 9. 收尾 | 待做 | 依赖扫描进测试 |
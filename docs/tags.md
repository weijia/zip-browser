# 标签模块设计（tags）

版本：0.2 草案 ｜ 日期：2026-12-08 ｜ 状态：设计定稿，待实现
配套：`docs/data-model.md` §7、`docs/design.md` §2.4、`web/tags/README.md`

## 1. 范围

本模块负责所有“标签”事实：卷、网盘、磁盘、分区、UFS 节点、文件 / zip 条目、历史 annotations。

不在本模块内：书签本身、`struct` 自动标签、副本、发布运行、选择集。

目标：

- 所有调用方只描述“给哪个对象打标签”，不拼路径。
- 所有标签写入都是追加新片，不修改旧片。
- 读取可以合并出唯一视图，但合并结果不回写数据组。
- 物理命名空间仍分开；统一的是 key、事件格式、绑定和读写 API。

非目标：

- 不把所有标签合成一张按标签名索引的表。
- 不把不同作用域的标签合并成一个无 scope 的数组。

## 2. 术语

| 术语 | 含义 |
|---|---|
| scope | 标签作用域：`volume` / `net` / `disk` / `partition` / `ufs-node` / `file` / `annotation` |
| namespace | 物理命名空间：`volume-tags` / `net-drive-tags` / `ufs-tags` / `file-tags` / `storage-meta` / `annotations` |
| owner | 标签所属对象：卷 ID、网盘 `dir`、磁盘 SN、bundleId、volumeKey |
| rel | owner 内的相对路径；卷 / 网盘根为 `''`，文件为卷内路径或 `zip:<zipRel>#<entry>` |
| binding | 一个目标对应的 `{scope, namespace, store, key, metaKey, path}` |
| shard | 一次追加写入生成的事件片 |
| view | 读取层算出的对象视图：`{key, scope, tags, note, sources, found, updatedAt, authority}` |
| authority | 当前视图的权威来源；用于解释“为什么是这个值” |
| projection | 从事实源生成的只读投影，例如 onenav 读取的 `file-tags/<volumeKey>.json` |

## 3. 模块边界

| 文件 | 职责 | 禁止 |
|---|---|---|
| `web/tags/paths.js` | 所有命名空间根、key、文件路径 | 不读文件，不依赖 DOM |
| `web/tags/bindings.js` | 对象 → binding；`bindStorageRow()` 是页面入口 | 不拼业务路径，不读写 |
| `web/tags/values.js` | 标签解析、清洗、合并、增删、`and/or` 匹配 | 不关心存储 |
| `web/tags/store.js` | `readTagView` / `writeBindingTags` / `writeBindingNote` | 读取路径不得写 |
| `web/tags/constants.js` | 系统标签名与 `isSystemTag()` | 不把系统标签另开命名空间 |
| `web/tags/index.js` | 统一出口 | 不在这里写业务逻辑 |
| `web/tags-sharded.js` | 兼容旧调用：分片读写引擎与路径重导出 | 不再新增独立路径规则 |
| `web/storage-meta-store.js` | 兼容旧调用：`storage-meta` 读写 | 不成为新的标签 API |

调用方必须通过 `binding` 或 `readStorageRowView()`，不能自己拼 `volume-tags/...`。

## 4. 作用域矩阵

| scope | binding key | owner | 主账（当前） | 当前写者 | 外部读者 | 笔记 |
|---|---|---|---|---|---|---|
| `volume` | `vol:<volumeId>` | 卷 | `volume-tags/<volumeKey>/<年>/tags-*.json` | zip-browser | zip-browser | `storage-meta` `vol:<volumeId>` |
| `net` | `net:<dir>` | 网盘登记 | `net-drive-tags/<safeDir>/<年>/tags-*.json` | zip-browser | zip-browser、onenav | `storage-meta` `net:<dir>` |
| `disk` | `disk:<SN 或盘 ID>` | 物理磁盘 | `host-disks/storage-meta.json` | zip-browser | zip-browser | 同左 |
| `partition` | `part:<主机>/<SN>/<盘符>` | 分区 | `host-disks/storage-meta.json` | zip-browser | zip-browser | 同左 |
| `ufs-node` | `ufs:<bundleId>#<rel>` | UFS bundle 节点 | `ufs-tags/<ufsTagKey>/<年>/tags-*.json` | onenav | zip-browser | 无 |
| `file` | 当前 `file:<volumeKey>`；目标 `file:<volumeKey>#<rel>` | 文件 / zip 条目 | 当前 `file-tags/<volumeKey>.json`；目标按年分片 | zip-browser | onenav | 无 |
| `annotation` | 调用方给的 key | 目录 / zip 标签 | `/annotations.json` | zip-browser（历史） | zip-browser | 无 |

说明：

- `volume` / `net` 的笔记仍由 `storage-meta` 保存；标签本身不写 `storage-meta`。
- `disk` / `partition` 没有 sharded 目录，标签和笔记都在 `storage-meta`。
- `ufs-tags` 是 onenav 的事实源，zip-browser 只读，不迁路径。
- `file-tags` 当前是整表，目标改成按卷按年追加；整表保留为 onenav 投影。

## 5. 文件结构与路径

### 5.1 当前实际路径

```text
volume-tags/<volumeTagsDir key>/<年>/tags-<YYYYMMDD-HHMMSS>-<6hex>.json
net-drive-tags/<netDriveKey(dir)>/<年>/tags-<YYYYMMDD-HHMMSS>-<6hex>.json
net-drive-tags/<safeKey(dir)>/...                         # 旧目录，只读兼容
ufs-tags/<ufsTagKey(bundleId)>/<年>/tags-<YYYYMMDD-HHMMSS>-<6hex>.json
ufs-tags/<ufsTagKey(bundleId)>.json                       # 旧单片，只读基线
file-tags/<fileTagKey(volumeKey)>.json                    # 当前整表
host-disks/storage-meta.json
annotations.json
```

### 5.2 目标路径

```text
volume-tags/<volumeKey>/<年>/tags-<stamp>.json
net-drive-tags/<safeDir>/<年>/tags-<stamp>.json
ufs-tags/<ufsTagKey>/<年>/tags-<stamp>.json
file-tags/<fileTagKey(volumeKey)>/<年>/tags-<stamp>.json
file-tags/<fileTagKey(volumeKey)>.json                    # onenav 投影，只读事实源不是它
host-disks/storage-meta.json                              # 迁移期；最终只留笔记/磁盘/分区
annotations.json                                          # 迁移期只读
```

规则：

- 每次保存追加一片；不原地改、不覆盖、不压缩。
- 时间只放在片文件名里，不再增加月 / 日目录。
- 片名排序就是读取顺序；不依赖文件 mtime、片内 `at` 或本机时钟。
- `remove` 是墓碑事件；不物理删除历史片。
- 旧整表 / 旧单片先作为基线读入，再叠加新片。

### 5.3 key 规则

| 函数 | 规则 | 用途 |
|---|---|---|
| `safeKey()` | 替换非法字符、压缩下划线、截断 120 | 旧目录 / 通用安全名 |
| `netDriveKey()` | `safeKey` 后若丢信息，追加短哈希 | 网盘 / 卷目录 |
| `ufsTagKey()` | 安全名 + `shortHash`，与 onenav 一致 | UFS 目录 |
| `fileTagKey()` | 只替换非法字符，不压缩、不加哈希 | `file-tags` 外部合同 |
| `shortHash()` | FNV-1a 32 位 → base36 | 稳定短哈希 |

`volumeTagsDir()` 与 `netDriveTagsDir()` 用 `netDriveKey()`；`file-tags` 的旧整表名不能换成 `netDriveKey`，否则 onenav 找不到。

## 6. 文件格式

### 6.1 统一事件信封（目标）

```json
{
  "v": 2,
  "kind": "volume-tags",
  "scope": "volume",
  "key": "vol:BBB-2222",
  "at": 1764669600000,
  "host": "dev_desktop",
  "events": [
    { "op": "set", "key": "", "tags": ["冷备", "仓库盘"] },
    { "op": "remove", "key": "" }
  ]
}
```

`kind` 与 `scope` 对应：

| kind | scope | key 含义 |
|---|---|---|
| `volume-tags` | `volume` | `''` 表示卷根 |
| `net-drive-tags` | `net` | `''` 表示网盘目标 |
| `ufs-tags` | `ufs-node` | bundle 内相对路径 |
| `file-tags` | `file` | 卷内相对路径 / zip 条目 |

### 6.2 兼容读取

当前历史片格式不完全一致，读取侧必须兼容：

- 卷 / UFS 使用 `{version, at, host, bundleId|volumeId, events:[{op, rel, tags}]}`。
- 网盘使用 `{version, at, host, events:[{op, tag}]}`。
- 旧整表使用 `{tags:{rel:[...]}}` 或 `{tags:[...]}`。
- `file-tags` 当前是 `{rel: tags[]}` 整表，目标分片使用 `{op, key, tags}`。

兼容适配器：

```text
event.rel      → event.key
event.tag      → event.key = ''，tags = [tag]
旧 {tags:{}}   → 初始状态，不是事件
旧 {tags:[]}   → 网盘根标签集合
```

新写入统一写 `{op, key, tags}`；旧调用继续可读，不再新增旧格式。

### 6.3 标签取值

- 标签是任意字符串；`public`、`public_target`、`hide`、`archive`、`书签`、`zip-bookmark` 只是系统使用的普通标签。
- 清洗：去首尾空白、去空、去重；当前区分大小写。
- 上限由 binding 或适配器负责；`storage-meta` 当前为 8 个标签、单标签 16 字符、笔记 200 字符。
- `remove` 删除整个 key 的标签；空数组不落盘，写 `remove`。

## 7. 读取与合并

### 7.1 命名空间内重放

```text
1. 读旧整表 / 旧单片，作为基线
2. 枚举 <namespace>/<owner>/ 下的年目录
3. 所有片按文件名升序
4. 逐片执行 set / remove；同一个 key 后出现的片覆盖前面的片
```

返回：

```text
{ tags, found, updatedAt }
```

`found` 表示这个作用域至少有过一片，包括最后一片是 `remove`。没有 `found` 就不能区分“删空了”和“从没写过”。

### 7.2 单对象视图

当前实现是兼容并集：

```text
tags = primary ∪ storage-meta.tags
note = storage-meta.note
```

这是过渡逻辑，不是最终事实源；主账删掉的标签可能被旧账复活。

目标逻辑：

```text
primary = 读主账
if primary.found:
    tags = primary.tags
    authority = primary.namespace
else if legacy.found:
    tags = legacy.tags
    authority = legacy.namespace
else if meta.found:
    tags = meta.tags
    authority = 'storage-meta'
note = meta.note
```

规则：

- 主账有片就以主账为准，旧账只解释来源，不再参与标签取值。
- 旧账只在主账从没写过时回退。
- 笔记独立取，不并进 `tags`。
- `sources` 保留每本账的原始 `{namespace, store, tags, note}`，用于 UI 解释。
- 不同 scope 永不合并；`public` 与 `public_target` 是两个不同的键。

### 7.3 `tag-index.json`

派生投影，放在数据组根：

```json
{
  "v": 2,
  "rev": 128,
  "updatedAt": "2026-12-08T10:00:00.000Z",
  "items": {
    "vol:BBB-2222": {
      "scope": "volume",
      "tags": ["冷备"],
      "note": "",
      "updatedAt": "2026-12-08T09:59:00.000Z",
      "authority": "volume-tags"
    },
    "disk:SN001": {
      "scope": "disk",
      "tags": ["仓库盘"],
      "note": "冷备盘",
      "updatedAt": "2026-12-08T09:58:00.000Z",
      "authority": "storage-meta"
    }
  }
}
```

规则：

- 第一版只收实体作用域：`volume` / `net` / `disk` / `partition`；文件 / UFS 节点不进索引。
- 以 `binding.key` 为条目键，不按标签名合并。
- 只在保存动作后更新；读取缺失 / 过期时回退逐条读 binding，返回 `indexState: 'stale'`。
- 读取永远不修索引；重建走显式 `rebuildTagIndex()`。
- 索引写入失败不回滚主账，返回 `indexError`，等下次重建。
- 同名标签出现在不同 scope，仍是不同条目；全局过滤按标签名匹配多个条目。

## 8. 接口需求

### 8.1 绑定

必须提供：

```text
bindVolume(volumeId)
bindNetDrive(dir)
bindPartition(row)
bindDisk(row)
bindUfsNode(bundleId, rel)
bindFileTags(volumeKey)          # 当前整表绑定
bindFileTag(volumeKey, rel)      # 目标：单条目绑定
bindAnnotation(key)
bindStorageRow(row)
storageMetaKey(row)
```

返回字段：

```text
scope, namespace, store, key, metaKey, path, legacyPaths, supportsNote
```

### 8.2 读取

```text
readTagView(connected, binding, options?) -> TagView
readStorageRowView(connected, row, options?) -> TagView
readTagIndex(options?) -> { items, rev, indexState }
```

约束：

- `readTagView` 不调用 `writeFile`。
- `readTagIndex` 不修索引、不写回。
- 读不到远端时允许用 `options.storageMeta` 或 `options.loadStorageMeta()` 注入，便于测试和降级。

### 8.3 写入

```text
writeBindingTags(connected, binding, tags, options?)
writeBindingNote(connected, binding, note, options?)
rebuildTagIndex(connected, options?)
```

返回：

```text
{ key, store, path, tags, indexError? }
```

约束：

- 只写 binding 指定的那一本账，不双写。
- 每次写入追加一片，不覆盖旧片。
- 标签 / 笔记没变化时不追加空片。
- 外部投影（`file-tags/<volumeKey>.json`）由导出 / 发布流程生成，不由 `writeBindingTags` 双写。

### 8.4 失败与并发

- 主账写入失败：直接报错，不更新索引。
- 主账成功、索引失败：返回 `indexError`，主账不回滚。
- 两个客户端同时写同一 owner：各自追加不同片，读取按片名重放；不依赖覆盖。
- 片名冲突：`<stamp>-<6hex>` 已包含时间与随机，冲突时追加序号或重新生成。

## 9. 外部合同

| 路径 | 所有者 | 处理 |
|---|---|---|
| `ufs-tags/` | onenav 写、zip-browser 读 | 不改路径、不新增写入口；读取兼容旧单片 |
| `file-tags/<volumeKey>.json` | onenav 读、zip-browser 写 | 保留为只读投影；事实源迁移到按年分片后再切换 |
| `net-drive-tags/` | zip-browser 写、onenav 读 | 保持路径；如果后续并入实体账，必须生成同路径投影 |
| `annotations.json` | zip-browser 历史 | 迁移完成后只读，不再新增标签写入 |

投影必须带来源标记：

```json
{
  "v": 2,
  "generatedFrom": "file-tags-shards",
  "rev": 128,
  "updatedAt": "...",
  "tags": { "Photos/2024": ["旅行"] }
}
```

## 10. 迁移计划

### 阶段 0：文档与测试

- 本文档定稿。
- 先补纯函数测试：路径、key、事件重放、`found`、remove 墓碑、读取不写。

### 阶段 1：`file-tags` 追加分片

- 新增 `file-tags/<volumeKey>/<年>/tags-*.json` 写入。
- 旧整表 `<volumeKey>.json` 作为读取基线。
- 读侧先双读，写侧只写分片。
- 生成整表投影给 onenav，不把它当事实源。
- 验证标签数量、条目 key、删除墓碑与旧表一致。

### 阶段 2：单主账视图

- `readTagView` 从并集改为“主账有片则主账优先，否则回退旧账”。
- `readTagView` 返回 `found` / `updatedAt` / `authority`。
- 旧 `storage-meta` 卷 / 网盘标签只读，不再复活。
- 主机页写路径切到 `writeBindingTags()`，不再直接写 `storage-meta` 标签。

### 阶段 3：`tag-index.json`

- 保存后更新实体条目。
- “所有存储”过滤优先读索引；索引缺失 / 过期回退逐条读。
- 读取不写索引；重建走维护动作。
- 观察索引体积与更新耗时。

### 阶段 4：清理

- onenav 支持新 `file-tags` 分片后，删除整表投影。
- `ufs-tags` 是否迁移由 onenav 决定，不单方面改。
- `annotations` 标签迁移到 `file-tags`；书签保留在 `annotations`。
- `storage-meta` 只留磁盘 / 分区标签和笔记。

迁移规则：

- 不批量搬历史文件；先双读，再切写，最后下线旧入口。
- 每次只切一个 scope；切完跑对比，数量 / 内容 / 删除状态一致才进入下一个。
- 旧路径在迁移期只读，不允许两个写入口。

### 当前实现状态（2026-12-08）

- 阶段 1 已完成写入与读取基线：`setFileTag` / `setFileTags` 每次追加 `file-tags/<volumeKey>/<年>/tags-*.json`；旧整表 `<volumeKey>.json` 作为基线读入，不覆盖、不删除。
- 阶段 2 已完成读视图：`readTagView` 返回 `found` / `updatedAt` / `authority`，主账有片时按 `updatedAt` 决胜，`remove` 后不会回退旧账复活；`bindFileTag(volumeKey, rel)` 与 `writeBindingTags()` 的文件分支已接通。
- 阶段 3 只完成 `tag-index.json` 的显式读写 / 重建函数；保存后自动更新索引、“所有存储”优先读索引尚未接线。
- 阶段 4 未开始：`storage-meta` 旧标签未迁移，主机页仍直接写 `storage-meta`，`file-tags` 整表投影尚未由导出流程生成。

## 11. 验收标准

- 路径矩阵每个 scope 都有测试，key 不合法字符不会碰撞。
- 每次保存只新增一片，旧片字节不变。
- 读取顺序只由片名决定；改 mtime 不影响结果。
- `remove` 后 `found` 仍为 true，不会回退到旧账复活。
- `readTagView` / `readTagIndex` 的纯读路径 `fp.writeFile` 调用次数为 0。
- 索引缺失 / 过期时能回退，且不自动写回。
- `file-tags` 分片与整表投影内容一致；onenav 读取投影不丢标签。
- 两个客户端并发追加同一 owner，重放结果包含两边写入。

## 12. 待定

- `file-tags` 投影的生成时机：导出时生成，还是每次保存后生成。
- `tag-index.json` 是否按实体分多个小索引，避免单文件过大。
- `ufs-tags` 的旧单片何时停止读取。
- 系统标签是否加 `sys:` 前缀；当前仍是普通字符串。
- `file-tags` 单条目 key 的 `zip:` 形式是否与 `fileKey` 完全一致。

## 13. 标签视图的行操作（2026-12-13）

标签视图（`navigate({kind:'tags'})`）里每一行都能直接定位到本机对象，不必先记住路径：

- **展开后的子行（目录 / 文件）**：右侧两个按钮
  - 所在目录：在浏览器里跳到父目录；本机行 → `{kind:'dir'}`，卷树行（`vol:<卷 ID>/<rel>`）→ `{kind:'hd', path:treePath(...)}` 的父层。
  - 资源管理器：目录行打开该目录，文件行用 `/select,` 定位；卷树行先经 `localPathForVolume()` 换盘符，未挂载则提示「这块卷不在本机」。
- **顶层条目**：
  - 目录 / 卷：点行展开，不加按钮（和展开行为会打架）。
  - 压缩包内的标签条目（`kind:'zip'`）：点行打开压缩包；同样有「所在目录 / 资源管理器」，指向**压缩包文件本身**的父目录。
  - 散文件（`kind:'file'`，含旧数据里被记成 `dir` 的 `.zip`/`.7z`）：点行进压缩包浏览或文件预览；两个按钮同上。
- 定位换算集中在 `web/tag-row-target.js`（纯函数）：`tagRowTarget()` 解释 `vol:` 键与本机路径，`parentRel()` / `parentDir()` 算父目录。
- **副本数徽标**：文件行（含压缩包 / 散文件顶层条目）显示「副本 N」，数据来自 `/copies` 派生的 `copyViewState()`；卷树行先用 `rowLocalPath(dataset, letters)` 把卷内相对路径换成 `盘符:\…` 再查，没有盘符映射时不显示（不会拿相对路径瞎匹配）。槽位复用 `.copy-badge-slot`，副本变更时由 `refreshCopyBadges()` 就地回填。
- 边界：`zip:` 包内伪路径不给资源管理器；`FEATURES.explorer === false`（POSIX 宿主）只渲染「所在目录」。


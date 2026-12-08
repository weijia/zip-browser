# 标签库（`web/tags/`）

完整定义、存储路径、接口契约与迁移计划见 `docs/tags.md`。

把标签的路径、稳定键、作用域绑定和读写适配器收在一处。**命名空间仍然分开**：标签不是一张表，合并会丢作用域，也会让「取消收藏」和「删除用户标签」互相误删。

## 三层

| 文件 | 职责 |
| --- | --- |
| `constants.js` | 系统标签名（`public_target`、`public`、`hide`、`archive`、`书签`…）与 `isSystemTag()` |
| `paths.js` | 所有路径 / 键规则：`file-tags`、`ufs-tags`、`volume-tags`、`net-drive-tags`、`storage-meta`、`annotations` |
| `bindings.js` | 目标 → `{scope, namespace, store, key, metaKey, path}`；卷 / 网盘 / UFS 节点 / 分区 / 磁盘 / 文件 / annotations |
| `values.js` | 标签取值：解析输入、清洗、合并、增删、and/or 匹配 |
| `store.js` | 读写门面：`readTagView()` 读单对象视图，`writeBindingTags()` 只写绑定指定的那一本账 |
| `tag-index.js` | 实体标签派生索引：`readTagIndex()` / `updateTagIndexEntry()` / `rebuildTagIndex()`；只显式写，读取不写 |

## 用法

```js
import { bindVolume, readTagView, writeBindingTags } from './tags/index.js';

const volume = bindVolume('vol:BBBB-2222');
const view = await readTagView(connected, volume, { storageMeta });
// view.tags = 单对象最终视图：主账有片时按 updatedAt 决胜，否则回退旧账
// view.found / view.updatedAt / view.authority = 是否写过、最后时间、当前由谁解释
// view.note = storage-meta 笔记（不会混进 tags）
// view.sources 保留每本账各自的标签，用来解释来源

await writeBindingTags(connected, volume, ['冷备', '仓库盘']);
// 只追加 volume-tags 事件片，不双写 storage-meta
```

取值工具同样不依赖存储：

```js
import { parseTagText, addTags, removeTags, matchTags } from './tags/index.js';

const picked = parseTagText('冷备, 仓库盘、冷备'); // ['冷备','仓库盘']
const next = addTags(current, ['归档'], { maxCount: 8 });
const matched = matchTags(tags, ['冷备', '仓库盘'], 'and');
```

存储行不需要自己判断 kind：

```js
import { bindStorageRow } from './tags/index.js';

const binding = bindStorageRow(row);
const key = binding.metaKey; // vol: / net: / part: / disk:
```

## 作用域与主账

| 作用域 | 主标签账 | 笔记 |
| --- | --- | --- |
| 卷 | `volume-tags/<volumeKey>/<年>/tags-*.json` | `storage-meta` `vol:<volumeId>` |
| 网盘 | `net-drive-tags/<safeDir>/<年>/tags-*.json` | `storage-meta` `net:<dir>` |
| UFS 节点 | `ufs-tags/<bundleKey>/<年>/tags-*.json` | 无 |
| 分区 | `storage-meta` `part:<主机>/<SN>/<盘符>` | 同左 |
| 磁盘 | `storage-meta` `disk:<SN 或盘 ID>` | 同左 |
| 文件 / zip | `file-tags/<volumeKey>/<年>/tags-*.json` | 无 |
| 此电脑目录标签 | `/annotations.json`（历史事实源） | 无 |

## 兼容约定

- `tags-sharded.js` 继续导出旧的路径函数，内部改为从 `tags/paths.js` 取，旧调用不用改。
- `storage-meta-store.js` 继续导出 `STORAGE_META_PATH` / `storageMetaKey`，实现委托给本库。
- `file-tags` 文件名仍用「只替换非法字符」的旧规则，不换成会加哈希的 `netDriveKey`；那是 onenav 的外部合同。
- `ufs-tags` 旧单片 `ufs-tags/<key>.json` 仍作为读取基线，只读不写。

## 还没统一的

- `file-tags` 整表 `<volumeKey>.json` 仍是 onenav 的只读投影 / 基线；新写入只进按年分片。
- `storage-meta` 里卷 / 网盘已有的标签还没有搬走；`readTagView()` 在主账有片时只按主账，主账缺失才回退旧账。
- `tag-index.json` 的显式读写已落地，但保存后自动更新和“所有存储”优先读索引尚未接线。

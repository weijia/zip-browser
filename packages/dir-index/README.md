# dir-index

跨平台的本机目录索引缓存。只回答一个问题：**上一次扫描的目录信息，现在还能不能复用？**

不遍历磁盘、不产生进度事件、不读写业务数据。磁盘遍历和任务调度仍由调用方负责。

## 安装

```sh
npm install dir-index
```

Node.js >= 18，零运行时依赖。

## 用法

```js
import { openDirIndex } from 'dir-index';

const index = await openDirIndex({
  root: '/data/photos',
  cacheDir: '/home/me/.cache/myapp',  // 调用方指定；不写业务数据目录
  volumeId: 'volume-uuid',            // 隔离不同磁盘 / 不同机器
  options: { maxDepth: 24, rulesVersion: 3 }, // 参与缓存键
});

const plan = await index.check();
// plan.reusable → [{ rel, path, summary }]，可直接用缓存里的体积
// plan.stale    → [{ rel, path, reason }]，需要重新扫描
// plan.removed  → [{ rel, path, reason }]，磁盘上已不存在

// 扫描完把结果写回（dir/file 记录可以混着给）
await index.write([
  { path: '/data/photos', type: 'dir', mtime: 123456, childCount: 12,
    summary: { fileCount: 300, totalSize: 1024, totalSizeOnDisk: 2048, partial: false } },
  { path: '/data/photos/a.jpg', type: 'file', size: 1024, mtime: 123456, hash: 'sha256:...' },
]);

const hash = await index.hashFor('/data/photos/a.jpg', { size: 1024, mtimeMs: 123456 });
// → 'sha256:...'（size/mtime 一致才命中，否则 null）
```

其他方法：`index.rememberHash(path, stat, hash)` 在写入阶段回填单条哈希；`index.invalidate(path)` 让一个目录及其子孙失效；`index.clear()` 删除整份索引。批量回填请用 `index.write([...])` 一次提交多条文件记录——逐条调用 `rememberHash()` 会反复重写索引，大目录上很慢。

## 0.2：Source / Store / Service

0.2 起三层分开，行为由 Source 声明的能力决定，而不是由平台分支决定：

```js
import { createNodeSource, createJsonStore, createIndexService } from 'dir-index';
import { createSqliteStore } from 'dir-index/sqlite';   // 需要 Node >= 22.5

const service = createIndexService({
  source: createNodeSource(),                            // 读字节、给 descriptor
  store: await createSqliteStore({ file: '/cache/dir-index.db' }),
  concurrency: 4,
});

await service.hash('/data/a.jpg', { priority: 'publish' });   // → { hash, source: 'cache' | 'computed' | 'coalesced' }
const summary = await service.scan('/data', { exactSize: false });
// summary → { dirs, files, size, failed, asOf, exact, partial }
await service.close();
```

几条必须知道的口径：

- **`unknown` 一律重算**。descriptor 里 `mtimeMs` 为 `null`（平台拿不到）时不会拿旧 hash 顶替，宁可多读一次盘。
- **`asOf` 不是装饰**。目录 mtime 只能证明子项集合没变，证明不了文件大小没变，所以复用出来的 `summary` 一律 `exact: false` 并带 `asOf`；要精确体积就传 `exactSize: true`。
- **错误码只有六个**：`missing | permission | io | aborted | unsupported | closed`。失败不会被伪装成"未命中"。
- **同键并发只读一次盘**；`signal` 中止只影响本订阅者。
- 浏览器等平台没有目录 mtime，`capabilities.dirMtime: false` 时目录缓存自动降级为每次 `readdir`，其余行为不变。

旧接口 `openDirIndex()` 仍然导出，但在 0.2 周期内会被移除。目录索引的 SQLite 版是同名能力的另一个实现（`openDirIndexSqlite()`，见下文「缓存放在哪」），不改变它的语义。

## 缓存放在哪

完全由调用方指定：JSON 后端要 `dir`，SQLite 后端要 `file`。包内不会写数据同步组、项目目录或任何业务路径。

JSON 后端的磁盘布局：

```
<dir>/shards/<sha1(key) 前两位>.jsonl    一行一条记录，写入走 .tmp + rename
```

SQLite 后端就是一个数据库文件（另外有 WAL 产生的 `-wal` / `-shm`）。读的时候以目录里实际存在的分片为准，没有中心清单，所以并发实例之间不会互相抹掉对方写的分片。

分片按相对路径第一段，避免单个 JSON 过大。写操作先落 `.tmp` 再 rename；缓存损坏或过期一律当作未命中，调用方回退全量扫描，不会抛异常。

### 目录索引的 SQLite 后端

`dir-index/sqlite` 里还导出 `openDirIndexSqlite()`：参数与 `openDirIndex()` 相同，判断逻辑一字不改，只把「一个 indexKey 一个目录 + meta.json + shards/*.json」换成「一个卷一个 `dir.db`」。

```js
import { openDirIndexSqlite } from 'dir-index/sqlite';   // 需要 Node >= 22.5

const index = await openDirIndexSqlite({ root: 'D:/photos', cacheDir: '/cache', volumeId: 'd' });
await index.write([{ path: 'D:/photos', type: 'dir', mtime: 1_700_000_000_000, childCount: 12 }]);
const plan = await index.check();          // 同一套 reusable / stale / removed
await index.close();                       // 必须显式关，否则 Windows 删不掉 dir.db
```

磁盘布局：

```
<cacheDir>/dir-index/<volumeId>/dir.db    # 一个卷一个库，所有扫描根共用
  indexes(index_key PK, root, root_key, volume_id, options_key, created_at, updated_at)
  dirs(index_key, shard, rel, mtime, child_count, summary, PK(index_key, rel))
  files(index_key, shard, rel, size, mtime, hash, PK(index_key, rel))
```

`index_key` 仍是 `sha256(rootKey + optionsKey + volumeId)` 前 20 位，与 JSON 后端同一算法，所以两边的键含义一致；`shard` 保留相对路径第一段，写入时整片替换，写放大与旧实现相同。

## 增量规则

- 目录 `mtime` 变了才标脏那一层，子孙仍可复用。Windows/NTFS 与 POSIX 的目录 mtime 都只反映直接子项变化，因此这个判断跨平台一致。
- 文件哈希按 `size + mtime` 复用；两者任一变化就返回 `null`，由调用方重算并回填。
- `options`、`volumeId`、`root` 任一不同就是另一份索引，互不污染。
- 缓存默认 7 天有效，可用 `staleAfterMs` 调整；`check({ force: true })` 强制全部标脏。

已知边界：若文件内容改写但刻意保留 `size` 和 `mtime`，本包无法察觉；调用方应提供强制刷新入口。`verifyChildCount: true` 会额外比对直接子项数，代价是每目录多一次 `readdir`。

## 跨平台

路径键统一用 posix 风格相对路径；Windows 下折叠大小写，其他平台保留原样。绝对路径只用 Node 内置 `path` 归一化，不手写盘符逻辑。原子写在 Windows 上对占用目标做一次 unlink 重试。不依赖任何平台特定 API（不用 USN journal、不用文件监听）。

## 发布

zip-browser 已按 registry 版本接入（`"dir-index": "^0.2.0"`），不再依赖 `file:` 链接。改包源码后需要发版才会进入主项目；调试阶段可临时改回 `file:packages/dir-index`。

注意发布顺序：`0.2.0` 必须先发到 registry，主项目的 `^0.2.0` 才能装上；发之前在本机调试请用 `node_modules/dir-index` 指向 `packages/dir-index` 的 Junction，发完再还原成 registry 版本。

**首次发布是新包的特殊路径**：npm 的 trusted publisher 只能配置在已经存在的包上，所以 `0.1.0` 不能直接走 OIDC。

1. 在 `packages/dir-index` 下执行 `npm login`，然后 `npm publish`，按提示完成 2FA。这一步会在 npm 上创建包记录。
2. 发布成功后到 npmjs.com → Packages → `dir-index` → Settings → Trusted publishing，添加 GitHub Actions publisher：owner `weijia`、repo `zip-browser`、workflow 文件名 `dir-index.yml`，并允许 `npm publish`。
3. 之后的版本更新 `CHANGELOG.md`、bump `package.json` 的 `version`，推送 tag `dir-index-v<version>`；workflow 会用 OIDC 发布。新配置的 trusted publisher 需要在 2 天内完成首次成功发布。

`0.1.1` 已由 CI 通过 OIDC 发布成功（带 provenance 证明）。`0.2.0` 的代码已就绪，推 tag `dir-index-v0.2.0` 即由同一条 workflow 发布；发布前主项目的 `^0.2.0` 只有靠本地链接才能装上。注意 npm registry 会提示「being processed」，通常 1–3 分钟后版本才可查询。

若信任配置写错（owner/repo/workflow 三者任一不符），publish 步骤会直接失败；`provider` 与 `repository` 字段创建后不可编辑，只能删除重建该 publisher。

workflow 使用 GitHub OIDC trusted publishing（Node 24 / npm 11.5.1，`id-token: write`），不需要也不能再依赖 `NPM_TOKEN`。provenance 由 npm 自动生成。

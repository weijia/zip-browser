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

## 缓存放在哪

完全由调用方的 `cacheDir` 决定。包内不会写数据同步组、项目目录或任何业务路径。不传 `cacheDir` 时退化到 `defaultCacheDir()`：Windows 用 `LOCALAPPDATA`，其他平台用 `XDG_CACHE_HOME` 或 `~/.cache`。

磁盘布局：

```
<cacheDir>/dir-index/<volumeId>/<root+options 的哈希>/
  meta.json                 版本 / 根路径 / 选项 / 更新时间 / 分片清单
  shards/<sha1>.json        { dirs: {...}, files: {...} }
```

分片按相对路径第一段，避免单个 JSON 过大。写操作先落 `.tmp` 再 rename；缓存损坏或过期一律当作未命中，调用方回退全量扫描，不会抛异常。

## 增量规则

- 目录 `mtime` 变了才标脏那一层，子孙仍可复用。Windows/NTFS 与 POSIX 的目录 mtime 都只反映直接子项变化，因此这个判断跨平台一致。
- 文件哈希按 `size + mtime` 复用；两者任一变化就返回 `null`，由调用方重算并回填。
- `options`、`volumeId`、`root` 任一不同就是另一份索引，互不污染。
- 缓存默认 7 天有效，可用 `staleAfterMs` 调整；`check({ force: true })` 强制全部标脏。

已知边界：若文件内容改写但刻意保留 `size` 和 `mtime`，本包无法察觉；调用方应提供强制刷新入口。`verifyChildCount: true` 会额外比对直接子项数，代价是每目录多一次 `readdir`。

## 跨平台

路径键统一用 posix 风格相对路径；Windows 下折叠大小写，其他平台保留原样。绝对路径只用 Node 内置 `path` 归一化，不手写盘符逻辑。原子写在 Windows 上对占用目标做一次 unlink 重试。不依赖任何平台特定 API（不用 USN journal、不用文件监听）。

## 发布

zip-browser 已按 registry 版本接入（`"dir-index": "^0.1.1"`），不再依赖 `file:` 链接。改包源码后需要发版才会进入主项目；调试阶段可临时改回 `file:packages/dir-index`。

**首次发布是新包的特殊路径**：npm 的 trusted publisher 只能配置在已经存在的包上，所以 `0.1.0` 不能直接走 OIDC。

1. 在 `packages/dir-index` 下执行 `npm login`，然后 `npm publish`，按提示完成 2FA。这一步会在 npm 上创建包记录。
2. 发布成功后到 npmjs.com → Packages → `dir-index` → Settings → Trusted publishing，添加 GitHub Actions publisher：owner `weijia`、repo `zip-browser`、workflow 文件名 `dir-index.yml`，并允许 `npm publish`。
3. 之后的版本更新 `CHANGELOG.md`、bump `package.json` 的 `version`，推送 tag `dir-index-v<version>`；workflow 会用 OIDC 发布。新配置的 trusted publisher 需要在 2 天内完成首次成功发布。

`0.1.1` 已由 CI 通过 OIDC 发布成功（带 provenance 证明），后续版本照第 3 步走即可。注意 npm registry 会提示「being processed」，通常 1–3 分钟后版本才可查询。

若信任配置写错（owner/repo/workflow 三者任一不符），publish 步骤会直接失败；`provider` 与 `repository` 字段创建后不可编辑，只能删除重建该 publisher。

workflow 使用 GitHub OIDC trusted publishing（Node 24 / npm 11.5.1，`id-token: write`），不需要也不能再依赖 `NPM_TOKEN`。provenance 由 npm 自动生成。

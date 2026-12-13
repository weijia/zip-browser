# 从 UFS 挂副本引用（UFS 快照副本）

## 需求（2026-12-13）

文件浏览页的「+ 副本」原来只能手填 Web 链接或远端路径。新增两条从 `/ufs/` 里挑的路子：

1. **单个文件**：给这个文件挑一份 **同名** 的 UFS 快照（某个 bundle 里的文件节点），存成副本引用。
2. **整个目录**：选一个 UFS 目录，把「本目录直接子文件」与「该 UFS 目录直接子文件」里 **同名** 的配对，批量挂成副本引用。

语义仍然只是「登记事实」：**不上传内容、不复制文件、不校验快照是否还有效**，与原有副本引用一致。

## 引用形状

新类型 `kind: 'ufs'`，value 统一成：

```
/ufs/<年>/<bundle 文件名>.jsonl/<节点 rel>
例：/ufs/2026/ufs-20261207-101500-abc123.jsonl/Photos/a.jpg
```

- 用 bundle **文件名**而不是 bundleId：bundle 写完就不再变，文件名唯一；同一个目录 archive 两次会生成两份 bundleId 相同的 bundle，只有文件名能定位到具体那一份。
- `bundlePath` 本身形如 `ufs/2026/ufs-….jsonl`，value 就是 `'/' + bundlePath + '/' + rel`，可直接反解，不用另存两个字段。
- 可选 `hash`（`sha256:<64 hex>`）：UFS 节点当时算过才带，用来判断「同名但是不是同一份内容」。只有 `kind === 'ufs'` 才保留，url/path 引用不混内容指纹。
- `label` 缺省 `UFS 2026 · 20261207-101500-abc123`；`note` 记录大小是否一致、节点有没有 hash。

## 匹配口径

- **只比本层**：本地目录的直接子文件 × UFS 目录的直接子文件。不做递归——多层里同名会一对多，容易把 A 子目录的 `a.jpg` 挂到 B 子目录的 `a.jpg` 上。要递归应改成按相对路径匹配。
- 文件名 **大小写不敏感**。
- 同一个 UFS 目录下同名节点多于一个时取第一条，并在预览里标「同名 N 个，取第一个」。
- 大小不一致：列出但标黄、**默认不勾**，用户可以手动勾（需求是「名字一样」，大小不一致只提示不阻止）。
- 已经存在同一 `value` 引用的文件：标「已有」、默认不勾，避免重复点堆出一堆相同引用。

## 实现

- `web/ufs-copy-model.js`（新，纯函数）：`ufsRefValue()` / `parseUfsRef()` / `ufsRefId()` / `ufsRefLabel()` / `matchUfsDirFiles()`。
- `web/ufs-copy-picker.js`（新）：选择器弹窗。年份 → bundle → 节点，只对**用户选中的那一个** bundle 调 `readBundle()`；不遍历全部 bundle（几百份会拖死页面）。
  - 文件模式：过滤 `type === 'file'` 且文件名与目标相同。
  - 目录模式：bundle 内的 dir 节点填「UFS 目录」下拉，`matchUfsDirFiles()` 出预览表。
- `web/manifest-selection.js`：`REF_KINDS` 加 `ufs`；`cleanCopyRef()` 校验 value 必须是 `/ufs/…jsonl[/rel]`，并按 kind 决定是否保留 `hash`。
- `web/file-copy-ui.js`：详情页副本列表里 ufs 引用可点，跳到 `navigate({ kind: 'ufs-tree', path: bundlePath })`；顺带显示 hash 前 20 位。
- `web/file-list-export.js`：`normalizeDocCopyRefs()` 放行 `ufs` 类型并在该类型下保留 `hash`（其它类型仍丢弃），幂等签名也带上 hash，否则引用内容变化不会触发重写。
- `web/app.js`：
  - 弹窗里「从 UFS 选同名文件」→ `openUfsCopyPickerForForm()`，回填 `#copyRefKind/#copyRefValue/#copyRefHash/#copyRefLabel/#copyRefNote`；
  - 目录页工具栏「UFS 同名副本…」→ `openUfsDirCopies()`，`saveUfsCopyRefs()` 一次写完 selection 的 copies，再 `patchCopyRefs()` 只回写一次 file-list 分片；
  - 副本列表里的 `open-ufs-ref` 分发到 UFS 节点树；
  - `selectionStore.onChange` 里补 `setLegacyCopyRefs()`：不然「+ 副本」保存后徽标要刷新页面才变。
- `web/trash-ui.js`：目录工具栏加 `UFS 同名副本…`（不依赖勾选，回收站页禁用）。
- `web/index.html` / `web/style.css`：`#ufsCopyPickerModal`、`#copyRefUfsPick`、`UFS 快照` 选项、`#copyRefHash` 隐藏域与列样式。

## 验证

- `node --check` 全部通过；`npm test` 958 项全过（新增 `tests/ufs-copy-refs.test.mjs` 6 项：value 构造/反解、稳定 id、`cleanCopyRef` 接受与拒绝、选择集存取、本层同名匹配与大小差异/同名计数）。
- HTTP 校验运行中的 `:4174` 已提供 `ufs-copy-model.js`、`ufs-copy-picker.js`，页面含 `#ufsCopyPickerModal`、`#copyRefUfsPick`、`UFS 快照` 选项，工具栏含 `#ufsDirCopiesBtn`。
- 未做浏览器点击级自测（内置浏览器对本地页 evaluate/goto 会被隔离）。

## 已知边界

- `readBundle()` 会把整份 bundle 读进内存：几千节点的 bundle 没问题，几万节点会有明显等待；以后可以只读前 N 行做名字过滤。
- UFS 快照是历史事实，bundle 里记录的原文件可能早已不在原处；引用只说明「当时快照里有这份同名内容」。
- 引用存在 selection（数据组 `/selection.json`），跨设备共享；写入后回写 file-list 分片，导出文档里带 `kind: ufs` 的副本项。

## 副本账里的绑定记录（后加）

引用只回答「这个本机文件在哪份 bundle 里有同名快照」；副本账（`/copies/`）要回答「哪份内容落在哪个目标卷的哪个路径」。
UFS 同名副本的真实用途往往是「文件早就单独传到网盘了」，远端那份不用再算 hash——它跟本地这份是同一份内容，
所以 `makeBoundCopyRecord()` 直接用本机文件的 hash 写一条正常记录（`status: 'skipped'`，内容寻址 id），
只额外留 `declared: true` + `source: 'ufs'` 两个标记，页面上写「绑定」。

- hash 先取快照节点（+UFS 时算过就有），没有就现算本地这份文件（`/api/ufs/hash`，只读本地），拿不到就不写记录。
- 目录批量：`saveUfsCopyRefs()` 写完引用后调 `writeBoundUfsCopies()`，目标卷取 bundle 首行 `source`；
  `zip` 源或盘符反查不到卷时只留引用、不写账。
- 单文件：`+ 副本` 弹窗挑完快照先进 `ufsPickCache`，`manifest-builder` 保存引用后发 `zb:copyref-saved`，
  `app.js` 再补写记录——取消弹窗不会留下孤儿记录。
- 统计口径见 `docs/copies-volume-stats.md`：绑定副本和普通 `skipped` 一样计入，不分第二套账。

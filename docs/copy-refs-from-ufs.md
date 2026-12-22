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
- 引用早期存在 selection（数据组 `/selection.json`，跨设备共享）；2026-12-13 起该文件退役，副本只走 `/copies/`，旧引用只在本机迁移期间读一次。

## 副本账里的绑定记录（后加）

引用只回答「这个本机文件在哪份 bundle 里有同名快照」；副本账（`/copies/`）要回答「哪份内容落在哪个目标卷的哪个路径」。
UFS 同名副本的真实用途往往是「文件早就单独传到网盘了」，远端那份不用再算 hash——它跟本地这份是同一份内容，
所以 `makeBoundCopyRecord()` 直接用本机文件的 hash 写一条正常记录（`status: 'skipped'`，内容寻址 id），
只额外留 `declared: true` + `source: 'ufs'` 两个标记，页面上写「绑定」。

- hash 先取快照节点（+UFS 时算过就有），没有就现算本地这份文件（`/api/ufs/hash`，只读本地），拿不到就不写记录。
- 目录批量：`saveUfsCopyRefs()` 批量写记录，目标卷取 bundle 首行 `source`；`zip` 源或盘符反查不到卷时直接拒绝并提示，不再「只留引用」。
- 单文件：`+ 副本` 弹窗挑完快照后由 `manifest-builder` 调 `saveCopyRefRecord()` 直接写记录（同样在取消弹窗时不留孤儿）。

**UFS 里怎么看到这条绑定**：记录的 `fileKey` 是**本地文件**的卷内身份，跟快照节点自己的 fileKey 通常不一样，所以 UFS 树行不能只按 fileKey 找。行上的「副本 N」同时用
`(targetId, remotePath)`（bundle source 推出的远端坐标）走 `index.byRemote` 反查——命中就说明「这份快照被某份本机文件认成了副本」，鼠标悬停能看到源 fileKey。本地文件恰好就是快照本身时两条索引指向同一条记录，按 id 去重，不会算成两份。

**来源盘不在本机时点文件行**：快照来源是盘卷、但那块盘没插时，`resolveSource()` 拿不到盘符。
副本是本地事实，不能因此断言「打不开」——`localCopyPaths()`（`web/file-copy-ui.js`）按
`(targetId, bundle 基准目录 + 节点 rel)` 扫账里所有绑到这个远端路径的记录，把每条记录自己的
`fileKey` 用 `hostPathForFileKey()` 还原成本机路径（只认 `active` / `skipped`）。点击顺序：
快照来源路径优先，取不到就用第一份可用的本机副本，底部提示「来源盘不在本机，改用本机副本打开：…（账上有 N 份）」。

## 快照文件详情页（2026-12-13）

原来的「文件详情」按**本机绝对路径**做（`renderFileDetail`），UFS 节点没有这个路径，套不上。
新增 `kind: 'ufs-node'`（`target = { path: bundle 路径, rel: 节点相对路径 }`），渲染函数 `renderUfsNodeDetail()`：

- **身份**：bundle 路径 + 节点 `rel`，URL hash 里记 `k/ufs-node`、`p`、`r`、`n`，刷新和前进后退都能回到这一页；
- **快照信息**：bundle 名 + 年份、来源（卷 ID 与盘符，或本机目录）、快照内路径、大小、修改时间、hash（可复制）、标签（含上级目录的继承标签，发布时同样命中）；
- **本机原文件**：`ufsNodeFacts()` 现取盘符映射与副本账，算出快照路径；来源盘不在就给出能还原的本机副本及份数；
- **副本明细**：`ufsCopyRecordsForNode()` 合两种身份（① 文件自己是源 `fileKey` 命中；② 别的本机文件把这份快照当副本，按目标坐标反查），逐条显示 `targetId（盘符）`、`remotePath`、状态（在盘上 / 远端已有 / 路径冲突 / 盘上找不到 / 已删除 / 失败）、是否绑定、`fileKey` 还原出的本机路径（能还原时给「定位」）。徽标只数 `active`/`skipped`，历史记录单独计；
- **动作**：打开文件（`ufs-node-open-rel`，与点行同一条 `openUfsFileNode` 链路）、打开位置、返回目录树。

点击口径：**目录树的「副本 N」是按钮**（`data-action="ufs-node-detail"`，`stopPropagation`），点它进详情页；点行仍是打开文件。过滤结果行同理，点徽标不再只是勾选。

## 2026-12-13：唯一入口改成 `/copies/`

原来一次「挂副本」要写两处：`selection.json` 的 `copies` 段 + `/copies/` 的绑定记录。两处口径不同、只写一处就会「页面上有、统计里没有」，所以收敛成一处：

- **写入**：只写 `/copies/`。
  - 目录批量 `app.js: saveUfsCopyRefs()` → `appendCopyRecords()`。
  - 单文件 `app.js: saveCopyRefRecord()`（由 `manifest-builder` 的表单保存调用）→ `appendCopyRecords()`。
  - 撤销 `app.js: removeCopyRefRecord()` → 追加 `status: 'deleted'`。
  - 同目标同路径已经有一条活的（`active`/`skipped`）副本时不重复写，计入「跳过」。
- **读取**：`copyViewState()` 从 `/copies/` 派生 refs（`kind: 'url' | 'path'`，`note` 标「绑定（远端已有）」），旧 `selection.copies` 只作为 `setLegacyCopyRefs()` 的只读展示源。
- **file-list 投影**：`files[].copies` 字段保留，来源换成 `patchCopyRefs(copyViewState())`。
- **新引用怎么落到目标**：`web/copy-ref-convert.js: remoteTargetForRef(ref)`
  - `path` + `vol:<卷 ID>/<rel>` → `{targetId:'vol:<卷 ID>', targetKind:'volume', remotePath:<rel>}`
  - `url`（http/https）→ `{targetId:'net:<host>', targetKind:'url', remotePath:<解码后的 pathname 或 'link'>, locator:'share', share:{url, code?}}`，提取码从 note 的「提取码 xxxx」里取
  - 其它（`ufs` 以外的 `other`、`ftp:`、坏 URL）→ `null`，表单直接报错「对不上已登记的卷 / 网盘，记不成副本」
- **算不出 hash**：现算本机文件；还是拿不到就报「算不出这份文件的内容 hash，没法登记副本」，不静默降级。
- **旧客户端**：`selection.json` 整份文件 2026-12-13 起直接删除（草稿迁到本机后 `unlink`），没升级的机器再打开会把它当「空文档」重建，但不会影响 `/copies/`。旧 `copies` 段、配置仓 `/dir-struct-gen/file-copy-refs` 都随之作废，「已有」提示不再出现。

## 已知边界（更新）

- 引用形状（`kind: 'ufs'`、`/ufs/…jsonl/<rel>`）只保留在 `manifest-selection.js` 的校验与旧数据展示里；新写入不再产生这个形状，UFS 快照直接变成副本账里的一条绑定记录。
- `readBundle()` 会把整份 bundle 读进内存：几千节点没问题，几万节点会有明显等待。

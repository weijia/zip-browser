# Archive：单个文件/目录直接收进 UFS

## 需求（2026-12-07）

- 文件列表里每个文件、每个目录都能 archive，与现有「+ufs」并列（2026-12-07 曾一起收进该行的「⋯」菜单，
  2026-12-14 起这两个 UFS 入口挪回行内「+标签」旁边，archive 仍留在菜单里）。
- 勾选若干项后，工具栏里的「archive（N）」批量收进 UFS：每一项各自一个 bundle，串行执行、单项失败不连累后面的。
- archive 的含义：把这一个文件或目录**单独**写进 `/ufs/`，一个对象一个 bundle。
- 年份目录按**文件创建时间**决定；目录不拆，整棵子树留在同一个 bundle 里。
- 被 archive 的对象要打上 `archive` 标签（与 `public` 等缺省标签一致，全小写）。
- 压缩包内部的条目暂不 archive；压缩包文件本身按普通文件处理。

## 设计

- 与「+ufs」的差别只有两处：
  1. 年份口径。文件用 `stat.birthtimeMs` 的年份，取不到时依次退回 mtime、加入年；
     目录直接用加入年（`addedAt`），不按子文件创建年拆成多个 bundle。
  2. 写完后给 bundle 根节点（`rel = ''`）补一个 `archive` 标签，已有标签原样保留。
- 采集链路完全复用：目录走 `/api/ufs/scan` 流式扫树 + SHA-256，文件走 `/api/ufs/hash`。
- 标签走既有的 UFS 节点标签事件片（`ufs-tags/<key>/<年>/tags-*.json`），只追加不改旧片。
- 重复 archive 同一路径仍然生成新 bundle，与「+ufs」一致；历史 bundle 不会被改写。

## 实现

- `server/fs-service.js`：`/api/list` 每项新增 `birthtime`（`stat.birthtimeMs`）。
- `server/ufs-scan.js`：`hashLocalFile` 返回值新增 `birthtime`。
- `web/ufs-store.js`：新增 `archiveYearOf(entry, birthtime)`；`writeBundle` 支持显式 `year` 覆盖。
- `web/app.js`：`rowMenuItems()` 增加 `archive` 选项（带 `btime`）；`archiveOne()` 是单项核心（行内菜单与批量共用），
  另有 `archiveFromElement()`、`archiveSelectedItems()`、`tagArchivedBundle()`；
  采集逻辑抽成 `collectUfsPayload()`，`addUfsFromElement()` 与 archive 共用；行模板补 `data-btime`。
- `web/trash-ui.js`：勾选工具栏加「archive（N）」，禁用状态与「已选 N 项」一起刷新。
- `web/style.css`：无新增按钮样式（archive 走菜单项，沿用 `.row-menu-option`）。

## 验证

- `node --check` 通过；`npm test` 594 项全过（新增 3 项：`archiveYearOf` 年份口径、`writeBundle` 的 year 覆盖、`mergeNodeTags` 标签合并）。
- 手动：文件行「⋯」→ archive → `/ufs/<创建年>/` 下出现一个 bundle，UFS 树里根节点带 `archive` 标签；
  目录行「⋯」→ archive → `/ufs/<加入年>/` 下一个 bundle，子文件不散到其它年份。

## 「不算 hash」的 +ufs（2026-12-13）

大文件算 SHA-256 要整份读一遍，只想先登记进 `/ufs/` 时会白等：

- 文件行多一项 `+ufs(免hash)`（`action = ufs-add-nohash`，目录行不出现——目录本来就不算 hash）。
- 勾选工具栏也有一份批量版：`+UFS 免hash（N）`（`action = selection-ufs-nohash`，紧跟在 `+UFS（N）` 后面），
  计数/禁用与 `+UFS（N）` 同一口径（只算能写进 `/ufs/` 的项，`zip:` 条目不计数）；`addSelectedToUfs(el, { hash: false })`
  逐项把 `hash: false` 传给 `addUfsOne()`，状态栏报 `（不算 hash（发布时补算））`。
- 链路完全复用 `addUfsOne()`，只是 `collectUfsPayload(input, { hash: false })`：`/api/ufs/hash` 收到 `{ hash: false }` 只 stat、不读内容，
  返回里 `hash` 为 `null`；前端即使拿到 hash 也会丢弃。
- 节点因此没有 `hash`，`normalizeBundleNode()` 自动标成 `hashPending`，bundle 摘要里计入 `hashPending`（与目录 bundle 的子文件同一口径），
  发布预检/执行的 `hashIfNeeded()` 会在真正发布前补算，不是「算不出来」。
- 状态栏提示 `未算 hash（发布时补算）`，避免误以为 bundle 里已经有指纹。
- 服务端 `/api/ufs/hash` 的 `hash` 参数是新增的：**老进程不认这个参数，仍会算**（前端会丢弃结果），改动要重启 `node server\\index.js` 才省掉那次读盘。

## 两个 +ufs 入口挪到行内「+标签」旁边（2026-12-14）

- `web/row-ufs-buttons.js`：`rowUfsButtonsHtml(item)` 生成这两个按钮，追加在 `.row-tags` 里「+标签」之后
  （列表行、缩略图卡片、目录 chip 共用同一份标签 HTML，位置一致）；压缩包内条目 `zip:` 和空路径不渲染。
- `rowMenuItems()` 里原先的 `+ufs` / `+ufs（不算 hash）` 两个菜单项删掉，`archive` 仍在菜单里。
- 按钮沿用 `.tz-add` 药丸尺寸，额外加 `.tz-ufs-add`（蓝色实心）与 `.tz-ufs-nohash`（蓝色虚线）区分；
  文字用短标签 `+ufs` / `+ufs(免hash)`（完整说明在 title 里），否则窄列里会被挤成三行。
- 移动端 CSS 只藏 `.file-name` 的直接子按钮，标签区里的这两个入口照常可见。
- 为了不把药丸挤成竖排：`.row-tags` 加 `flex: 0 0 auto`（不参与压缩），`.file-name` 允许 `flex-wrap`（间距 8px→6px，
  `+ 文件列表 / + 目录下文件` 的 `margin-left` 8px→2px），`.tz-add` 加 `white-space: nowrap`；
  列窄时整颗药丸换行，而不是一个字一行。
- 事件委托那一层（`document.click` 开头的 `.row-tags` 守卫）把 `ufs-add` / `ufs-add-nohash` 加进白名单，
  否则点击会被当成「标签区点击」直接 return、落到行上触发目录导航。
- 标签增删后 `refreshRowTags()` 整体换掉 `.row-tags`，两个按钮随标签 HTML 一起重绘，不会丢。
- `tests/row-ufs-buttons.test.mjs` 锁住：文件两个按钮、目录一个、`zip:` 不渲染、属性转义、缺 name 用路径末段兜底；
  `tests/trash-ui-ufs-nohash.test.mjs` 锁住批量版：按钮排在 `+UFS` 之后、计数与禁用跟 `+UFS` 同口径、`zip:` 不计入、清空后回到禁用。



归档和打标签是两件事，但都会把对象放进 UFS：archive 建 bundle 并打 `archive` 标签，打标签则先保证对象在 UFS 里有个 bundle，再把标签写到 bundle 根节点。

- `ensureUfsForPath()`：按 `vol:<卷>/<相对路径>` 算 bundle id，先查会话内的 bundle 索引（首次用 `listBundleYears` + `listBundles` 建一次），已有就只补标签、不重新扫树；没有才按归档口径采集并写 bundle。
- 标签写在 `ufs-tags/<key>/...` 的根节点（`rel = ''`），与 UFS 页面里手动打的标签是同一片，用 `mergeNodeTags()` 做大小写不敏感的去重并集。
- `hide` 只是本机显示用的标签，不写进 UFS。移除标签会同步从 bundle 根节点摘掉；bundle 本身不动。
- 归档时把该对象已有的本地标签一起带进 bundle，同样跳过 `hide`。
- 批量打标签逐项串行放进 UFS，状态栏报进度，单项失败不影响其它项；数据同步组没连上时标签只留在本地并明确提示。

## 本地列表上显示已有的 UFS 标签（只读）

标签的权威副本只在 `/ufs/` 的 bundle 根节点上，本地行**不再另存一份**，只做展示：

- 行模板在手工标签后面留一个 `<span class="ufs-tags-slot" data-ufs-tag-path="…">` 占位；
- `ufsTagsForLocalItems()` 用 `localBundleId()`（`web/ufs-local-id.js`，`vol:<卷ID>/<相对路径>`，与 `ufs-store` 的 `entryId` 同一口径）把本地路径换算成 bundle id，
  在 bundle 索引里对上号后并发读根节点标签（单 id 结果缓存 60 秒）；
- 结果按路径写进 `ufsLocalTagsByPath`，`applyUfsTagSlots()` 按当前 DOM 重填，所以列表重渲染（过滤、排序、刷新）后标签不会丢；
- `setUfsRootTags()` 成功后清掉这两层缓存，行上的 chip 会跟着最新标签变化；
- 数据同步组没连上时行上不显示 UFS 标签，控制台留 `[ufs-tags]` 告警，不会伪造。

## 静态资源放行规则（踩坑记录）

前端模块以前靠 `server/index.js` 里的手写白名单放行，新增 `web/ufs-local-id.js` 忘了登记 → 模块 404 →
整张 ESM 图崩 → 页面停在「正在连接…」、`/api` 一个请求都没发、控制台只有一行 404，排查成本极高。
现在改成 `isWebAsset()`：只接受 `web/` 根下的单段文件名，扩展名在 `.js/.css/.svg/.webmanifest/.png/.ico` 内且文件真实存在即放行；
`tests/static-whitelist.test.mjs` 锁住「不能再回到手写白名单」这条不变式。
# Archive：单个文件/目录直接收进 UFS

## 需求（2026-12-07）

- 文件列表里每个文件、每个目录都能 archive，与现有「+ufs」并列放在该行的「⋯」菜单里
  （2026-12-07 上游把隐藏、目录清单、副本、+ufs、打开位置、详情统一收进菜单，行内不再堆按钮）。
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
- `web/app.js`：`rowMenuItems()` 增加 `archive` 选项（带 `btime`）、`archiveFromElement()`、`tagArchivedBundle()`；
  采集逻辑抽成 `collectUfsPayload()`，`addUfsFromElement()` 与 archive 共用；行模板补 `data-btime`。
- `web/style.css`：无新增按钮样式（archive 走菜单项，沿用 `.row-menu-option`）。

## 验证

- `node --check` 通过；`npm test` 526 项全过（新增 2 项：`archiveYearOf` 年份口径、`writeBundle` 的 year 覆盖）。
- 手动：文件行「⋯」→ archive → `/ufs/<创建年>/` 下出现一个 bundle，UFS 树里根节点带 `archive` 标签；
  目录行「⋯」→ archive → `/ufs/<加入年>/` 下一个 bundle，子文件不散到其它年份。
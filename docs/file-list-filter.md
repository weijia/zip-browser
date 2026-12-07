# 文件列表过滤（本机目录）

## 需求（2026-12-07）

- 本机目录的文件列表支持按字符串过滤，便于在大目录里定位文件。
- 过滤出来的文件仍然可以操作，尤其是新加的 `archive`，不需要先清掉过滤。

## 设计

- 过滤只作用于**当前目录已经渲染出的项**，不发新请求、不重新 `stat` 目录。
- 匹配口径：文件名子串，大小写不敏感；目录、文件、缩略图卡片、目录 chip 都在范围内。
- 用 DOM 显隐而不是重建列表：`.filtered-out { display: none }`。
  这样勾选状态、缩略图、行内按钮（`+ufs`、`archive`、标签、副本等）全部原样保留，
  过滤后可以直接点某个文件的 `archive`。
- 过滤词只在同一目录内保留：换目录清空，切视图（列表/缩略图）和刷新不丢。
- `Esc` 或「清除」按钮还原；计数显示「匹配 N / M 项」。

## 实现

- `web/app.js`：新增 `dirFilterQuery` / `dirFilterPath` 状态、`applyDirFilter()`（按 `data-name` 显隐）；
  `renderDir()` 插入过滤条（复用 `.ufs-filter-bar` 样式）、绑定 input / keydown；
  目录 chip 补 `data-name` 便于匹配；事件新增 `dir-filter-clear`。
- `web/style.css`：`.dir-filter-bar` 间距、`.filtered-out` 隐藏规则。

## 验证

- `node --check web/app.js` 通过；`npm test` 526 项全过。
- 手动：进入一个大目录 → 输入 `.apk` → 只剩匹配行，行内 `archive` 仍可点；
  点 archive 后写入 `/ufs/<创建年>/` 并带 `archive` 标签；`Esc` 还原全部项。
# zip-browser 文件纳入与备份需求

更新时间：2026-12-02
适用代码：`C:\codes\nodejs\zip-browser`

## 1. 目标

这个系统要解决三件事：把本地文档变成网盘体系里可检索的元数据；让文档能低成本地备份到多个网盘或目录；随时能查到一个文件的副本散落在哪里。

三条目标对应三条主需求：元数据纳入（FR-01）、备份链路（FR-02）、副本定位（FR-03/04）。

## 2. 使用者

只有一类使用者：在本机浏览文件、勾选目录、执行发布的人。系统没有多角色权限模型；网盘目标是否可被发布，由数据组里该目标的 `public_target` 标签决定。

## 3. 功能需求

### FR-01 文件元数据纳入在线数据存储（P0）

文件的元信息不留在本地，写入 zen-fs-config（下称 ZFS Config）的对应数据后端，跨设备可见。

- 元信息至少包含：相对路径、大小、mtime、内容 hash、hash 计算失败标记、来源。
- UFS bundle 以 `.jsonl` 存于 `/ufs/<加入年份>/`，首行是根摘要，后续每行一个扁平节点。
- 目录清单与文件列表以 `/struct/*`、`/file-list/*` 分片导出。
- 选择集与副本引用由 `/selection.json` 和 `/copy-refs/*.json` 承载。

**验收**：新加入一个目录后，另一台设备连接同一个数据组，能看到该目录的文件列表与内容 hash；原始文件不必先在本地保留。

### FR-02 备份到多个网盘或目录（P0）

勾选文件后一次发布到所有标记为 `public_target` 的目标。链路固定为三步：先落地目标缓存 → 上传 → 删除本地副本。

- 中转目录：`codes/cached/<目标>/data/public/<年>/<bundleKey>/<相对路径>`。
- 远端路径：`<登记 url + remotePath>/public/<年>/<bundleKey>/<相对路径>`。
- 每个目标独立记账，互不影响；上传成功才记副本引用，失败只在发布历史里留原因。
- WebDAV 按账期限额：超出部分顺延到下一账期，不整体拒绝。
- 上传成功后清理本地中转副本，避免同一份文件长期占两份空间。

**验收**：一次发布到 N 个目标，每个目标的结果可单独查看；上传完成后本地 `public/` 下对应文件被删除；重新发布相同内容不重复上传。

### FR-03 查询文件的副本位置（P0）

给定文件路径，能立刻列出它在哪些网盘或目录有副本，以及每个副本的目标、URL 和内容 hash。

- 同一个文件允许多个副本、多个版本；版本以内容 hash 区分，hash 不同视为不同副本。
- 查询入口同时覆盖数据组分片和已导出的 file-list 片。
- 副本引用写入失败要在界面可见，但不能影响上传结果。
- 同一远端路径只写一次：内容变化不覆盖原文件，而是发到新的 bundle 路径。
- 显示层（zip-browser 与 oneNAV）读同一套 `/copies` 记录、同一套字段：文件行显示副本徽标（目标数 / 状态），点开看「远端目录树 + 每条记录的 remotePath / 状态 / 发布时刻 / 现拼 URL」。

**验收**：`copyRefsFor(path)` 返回该路径全部副本；同一文件改了内容重新发布后，旧 bundle 的副本记录保留且 URL 不变，新内容作为新 bundle 单独成条，两者 URL 不同；oneNAV 的 UFS 文件行能看到同样的副本徽标与远端目录。

### FR-04 哈希与目录链的定位关系（P1）

内容 hash 要能反过来支撑放置决策和检索：

- 按 hash 判断该内容已放在哪些目标、哪些路径，避免重复上传。
- 目录链（路径）与内容 hash 之间要能互相查询：给出一个目录链，能列出链上每个节点对应的 hash；给出一个 hash，能反查它属于哪个目录链。

**验收**：输入一个已知 hash，返回所有匹配的目标路径；输入一个目录链，返回该链各节点的 hash 列表。

**数据依据**：两个方向读的文件不同，完整例子见 `data-model.md` §12.1。

- hash → 副本位置：扫 `/copies/<targetKey>/<年>/copies-*.json`，按 `records[].contentHash` 匹配，直接得到 `targetId` + `remotePath`。只读副本文件，不去网盘检查。
- hash → 本机文件/目录链：扫 `/ufs/<年>/ufs-*.jsonl`，按节点 `hash` 匹配，`rel` 给出目录链；`fileKey` 由 meta.source + rel 现场计算，不落盘。
- 两处 hash 格式不同（UFS 带 `sha256:` 前缀、副本是裸 hex），比较前统一走 `normalizeHash()`。

**现状**：数据齐备、读时现算，但没有落盘 hash 索引，也没有专门的查询界面。

> 待确认："目录链链接对应的某一个哈希"是否指目录本身也要算一个 hash（而非目录下文件的 hash）。若指目录，需要定义目录 hash 的算法（子项集合 hash / 路径 hash），当前代码没有这个字段。

### FR-05 两个前端显示同一套数据（P0）

zip-browser 与 oneNAV 的文件视图用同一套读取接口，不各自造格式：

- 字段口径：`fileKey` 拼接公式、`remotePath` 结构、状态枚举、URL 现拼规则，两边完全一致。
- oneNAV 只读 `/copies`：文件行按 `fileKey` join 副本，显示徽标；快照级按钮打开远端目录树。
- 远端目录不落盘：读时按 `remotePath` 聚合，空目录不出现。
- oneNAV 不写副本，也不因为显示失败阻断浏览。

**验收**：同一条发布记录，两边看到的目标、`remotePath`、状态、URL 一致；oneNAV 在 `/copies` 缺失或损坏时只少徽标，不报错、不白屏。

## 4. 非功能需求

- **幂等**：相同内容 hash + 相同目标 + 相同远端路径，不重复上传、不重复记账。
- **流量**：WebDAV 上行按月配额，账期重置日可配；额度不足时部分上传、其余顺延，不丢任务。
- **可靠**：副本引用写入走串行队列，失败可见；发布历史只追加，失败也留片。
- **安全**：网盘凭据只从密码库按当前会话现取，不落盘、不进日志；主密码不写配置组。
- **易用**：发布过程显示中转、上传、顺延进度；确认操作用页面内弹窗，不用浏览器原生 confirm。

## 5. 约束与依赖

- 数据后端：ZFS Config 的 `dir-struct-gen` 数据同步组；配置同步组只保存数据组的同步后端/身份描述，不承载业务文件。
- 本机依赖：`codes/cached/` 目录，服务端 `server/drive-cache.js`、`server/webdav-upload.js`。
- 凭据来源：密码库 KDBX（appId 数据组 `/vault`），server 内存会话 24h 滑动续期。
- 不改动 iot 或其他项目的存储结构。

## 6. 现状差距

| 需求 | 当前状态 |
|---|---|
| FR-01 | 已实现：UFS bundle、struct、file-list、selection 均在数据组 |
| FR-02 | 缓存与上传已完成；**上传后删除本地中转副本尚未实现** |
| FR-03 | 已实现：副本事实源 `/copies`（`copyId` 由 fileKey + contentHash + targetId 派生），旧 bundle 记录保留、新内容成新条 |
| FR-04 | 内容 hash 已在 UFS 节点与副本记录中；hash 反查与目录链 hash 未实现 |
| FR-05 | 已实现：zip-browser `web/copy-view.js`、oneNAV `filebrowser/copies.ts` + `CopyModal.tsx` 读同一套字段 |

## 7. 数据来源

- 代码事实：`web/manifest-selection.js`、`web/manifest-sync.js`、`web/ufs-store.js`、`web/ufs-public-publisher.js`、`web/copy-store.js`、`server/ufs-publish.js`、`server/webdav-upload.js`、`server/drive-cache.js`；oneNAV 侧 `src/components/apps/filebrowser/{copies,ufs,ufsTree}.ts`、`UfsView.tsx`、`CopyModal.tsx`。
- 结构权威：`docs/data-model.md`（as-built）；设计与取舍：`docs/data-model-v2.md`。
- 历史设计说明：`docs/file-info-storage.md`（已被 `data-model.md` 取代）。
- 无外部政策、行情或市场数据引用。

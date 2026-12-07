# zip-browser 测试文档（as-built）

版本：0.1.3 ｜ 核对日期：2026-12-06 ｜ 最近一次实跑：**36 个测试文件 / 445 个用例 / 0 失败 / 1 跳过**

## 1. 怎么跑

```powershell
npm test                              # node --test tests/*.test.mjs（全量）
node --test tests/tier-model.test.mjs # 单文件
node --test --test-name-pattern="volume" tests/*.test.mjs
npm run dist                          # 构建 web 包，产物在 build/
```

- 跑测试不启动服务、不读真实数据组：全部用注入的临时目录与内存假后端。
- 部分用例依赖本机能力（7z 二进制、`sharp`）。缺依赖应当退化为跳过或占位，不是失败。

## 2. 用例分布

| 测试文件 | 用例 | 被测对象 |
|---|---|---|
| `smoke.test.mjs` | 80 | 服务端与 HTTP 层端到端冒烟（路由、鉴权、路径边界、归档、静态白名单） |
| `host-disks-browser.test.mjs` | 36 | 主机磁盘浏览视图（主机树、卷归并、显示口径） |
| `drive-cache.test.mjs` | 28 | 网盘登记缓存（编号分配、路径规则、增删改、从清单导入） |
| `tier-model.test.mjs` | 22 | 分层规则内核（规格解析、规则链合并、校验、差集、容量预检） |
| `ufs-public-publish.test.mjs` | 20 | 发布编排（多目标、同卷硬链接/跨卷复制、失败隔离） |
| `device-registry.test.mjs` | 18 | 身份注册表（别名 kind、分域去重、canonical、volume↔disk 归属） |
| `device-schema.test.mjs` | 5 | 身份域分层边界：兼容层与三层同源、未知 kind 被丢弃、卷↔盘归属查询 |
| `device-autoregister.test.mjs` | 6 | 启动自动登记：幂等零写、只增不删、读不到标识就跳过、插新盘、同盘只挂一条 SN |
| `device-shard.test.mjs` | 6 | 注册表分片：分片命名、跨片合并、本片归属、双机互不覆盖、旧单文件迁移、坏片隔离 |
| `copies-backfill.test.mjs` | 15 | 历史发布回填 `/copies` 的计划生成 |
| `copy-store.test.mjs` | 11 | 副本事实读写、`copyId` 派生、幂等 |
| `host-disk-merge.test.mjs` | 11 | 遥测与卷清单归并、别名套用、主机树构建 |
| `drive-meta-cache.test.mjs` | 10 | 网盘元信息缓存口径 |
| `ufs-store.test.mjs` | 9 | `/ufs` bundle 读写与扁平节点解析 |
| `manifest-volume-import.test.mjs` | 8 | 从清单导入卷、创建本地 Cache |
| `posix-paths.test.mjs` | 8 | POSIX 路径归一与 URL 拼接 |
| `tag-filter.test.mjs` | 8 | 标签筛选与计数 |
| `file-copy-ui.test.mjs` | 7 | 复制/发布交互的状态机 |
| `volume-tags.test.mjs` | 7 | 卷级标签分片 |
| `net-drive-tags.test.mjs` | 6 | 网络盘标签分片 |
| `tier-view.test.mjs` | 8 | 分层看板渲染（纯函数输入输出）；`paint` 必须进 `list-mode`，否则 `.stage-scroll` 的 `overscroll-behavior: contain` 会吞掉滚轮 |
| `tier-fleet.test.mjs` | 10 | 存储总览：主机→盘→卷归属、本机物理盘补全、远端空间留空、1 PiB 虚拟盘不计入总容量、缺配置也显示 |
| `tier-copy.test.mjs` | 51 | 动作执行：路径越界/盘符/`..` 拒绝、复制后 hash 校验、幂等重跑、冲突不覆盖、源未放行 403、dryRun、可执行判定与原因、按钮渲染；配置：盘位推荐（含总线未知时只认 C）、草稿生成、写盘降级、层位点选（只动 `tiers[].disks`、选盘以「存储」为单位、占位容量盘列出但不可选、空间见底置灰、没盘符的卷不拼成 `<卷 ID>:`）；目录级：分组键与拆组、组内混不可执行、`copyMany` 批量与遇错停点、整组一次放行一次记账、缺目标盘拒绝、摘要文案 |
| `tier-rules.test.mjs` | 24 | 规则矩阵编辑：九格摊平与缺格标记、改一格不动其他格、`copies` 与 `index-only` 互斥、新增标签值自动按 `normal` 补格、删值连带删行列且最后一个值不许删、`unknownCell` 对象形式才生效（旧字符串只标 legacy）、缺格按指定行兜底、矩阵面板可展开编辑；标签别名：普通标签展开成维度标签（不分大小写）、显式标签覆盖别名、非法映射报 `alias.invalid`、增删别名不动矩阵、`resolveSpec` 规则路径留 `alias:` 痕迹、别名区可增删改 |
| `static-whitelist.test.mjs` | 4 | 静态资源守卫：`web/` 每个 `.js` 必进白名单、白名单无幽灵条目、`app.js` import 文件存在、命名导出存在（防「整页卡连接」） |
| `vault-sync.test.mjs` | 6 | 密码库与同步组对账、旧组迁移计划 |
| `drive-quota.test.mjs` | 5 | 月度配额计算与顺延 |
| `text-selection-guard.test.mjs` | 5 | 文本选择守卫 |
| `webdav-upload.test.mjs` | 4 | WebDAV 上传（假后端、凭据现取、失败处理） |
| `volume-tree.test.mjs` | 4 | 非本机卷树：多分片合并、属性取新 |
| `dir-tags.test.mjs` | 3 | 目录标签分片 |
| `scan-jobs.test.mjs` | 3 | 扫描任务的进度与结果缓存 |
| `ufs-scan.test.mjs` | 2 | UFS 采集的节点流（含 hash） |
| `vault-add.test.mjs` | 2 | 新增凭据不覆盖同名条目 |
| `vault-lock.test.mjs` | 2 | 上锁后会话立即失效 |
| `vault-migration.test.mjs` | 1 | 旧组 `/vault` → 共享组的一次性迁移 |

## 3. 能力覆盖矩阵

| 能力 | 自动化 | 覆盖程度 |
|---|---|---|
| FR-01 本机浏览 | `smoke`（路由/路径边界）、`posix-paths` | 中：接口与路径规则有测，真实盘符枚举无测 |
| FR-02 归档浏览与解密 | `smoke` | 中：zip 主链路有；7z 依赖本机二进制，环境缺失时不覆盖 |
| FR-03 标签与书签 | `dir-tags`、`volume-tags`、`net-drive-tags`、`tag-filter` | 高：三类分片与筛选均有 |
| FR-04 扫描任务 | `scan-jobs` | 低：只覆盖进度与缓存，未覆盖中断与超大目录 |
| FR-05 网盘登记与配额 | `drive-cache`、`drive-meta-cache`、`drive-quota` | 高 |
| FR-06 主机磁盘身份 | `device-registry`、`host-disk-merge`、`host-disks-browser`、`manifest-volume-import` | 高（但物理盘独立性仍无测，因实现本身缺失） |
| FR-07 清单 v2 | `manifest-volume-import`、`smoke` | 低：扫描器与 payload 组装缺少独立用例；幂等修复的 4 个用例仍在 stash |
| FR-08 UFS | `ufs-store`、`ufs-scan` | 中 |
| FR-09 副本发布与定位 | `ufs-public-publish`、`copy-store`、`copies-backfill`、`webdav-upload`、`file-copy-ui` | 高：发布/记账/回填链路齐 |
| FR-10 密码库 | `vault-add`、`vault-lock`、`vault-sync`、`vault-migration` | 中低：KDBX 加解密只覆盖正常路径 |
| FR-11 对外访问 | `smoke` | 中：token / 访问码 / 白名单有测 |
| FR-12 分层存储 | `tier-model`、`tier-view` | 高（纯函数），但真实数据回归靠离线脚本人工看 |
| FR-13 非本机卷浏览 | `volume-tree` | 中 |
| FR-14 杂项 | `smoke` 部分 | 低 |

## 4. 测试写法约定

- 只用内置 `node:test` + `node:assert/strict`，不引第三方测试框架。
- **依赖注入代替打桩**：凡涉及目录的函数都接受显式 `root`，测试传临时目录；涉及数据组的传内存假后端，不连网。
- **纯函数优先**：渲染（`tier-view`）、规则（`tier-model`）、路径（`posix-paths`）都抽成无副作用函数，测试直接比较输入输出。
- **不测实现细节**：断言落在对外形状（返回字段、落盘路径、记录条数），不断言内部函数调用顺序。
- 一个用例只证一件事，名字用中文写清「在什么条件下得到什么」。

## 5. 已知缺口

1. **物理盘独立性无测**：因为功能就缺（`sameVolume()` 只比盘符、tier 未读物理盘表）。补测试之前要先补实现。
2. **分层只有单测**：`scripts/tier-plan.mjs` 在真实数据（801 文件 / 4.42 GiB）上的输出没有回归基线，改规则不会报警。
3. **清单扫描器无独立用例**：`server/manifest-scan.js` 的环检测、深度上限、`incomplete` 标记只通过 `smoke` 间接覆盖。
4. **幂等修复未进主干**：`payloadSignature` + revision 只在落盘后推进的 4 个用例仍在 `stash@{0}`，主干没有这条保障。
5. **环境相关分支**：7z 缺失、`sharp` 缺失、POSIX 与 Windows 差异，部分只能靠人工验证。
6. **无 UI 端到端**：所有交互层只测状态机与纯函数，真实点击流靠手工清单（§6）。
7. **密码库加解密**：只覆盖增删与锁，没有错误主密码、损坏 KDBX、Argon2 参数边界。
8. **回收站探测超时偏紧**：`server/trash-service.js` 用 8s 超时跑 `Get-CimInstance Win32_LogicalDisk`，WMI 冷启动（首次加载 CimCmdlets，约等于 "Preparing modules for first use"）时偶发超时，表现为 `trash validation` 一条失败；单独跑或模块热了之后通过。属环境时序问题，不是功能缺陷，调大超时或缓存失败态可解。

## 6. 手工验收清单

发布类（每次改动 `ufs-*` / `copy-*` 必跑）：

1. 勾 3 个文件 → 选 2 个目标发布 → 每个目标的结果分别可见，失败目标不影响成功目标。
2. 同一批再发一次 → 远端不新增文件、`/copies` 不新增记录。
3. 改一个文件内容再发 → 新 bundle 成新条，旧条 URL 不变。
4. 断开数据组 → 发布应明确报错，不静默成功。

浏览与归档类：

5. 冷启动进「此电脑」无卡顿；插 U 盘后当场出现。
6. 打开加密 zip：先缺省密码、再密码库、最后弹框；密码错误有提示。
7. 打开 rar / 7z / tar.gz：能进、能取单文件；关闭后再开不残留句柄。

身份与清单类：

8. 「主机磁盘」归并后，同一物理盘的两块分区显示为同一块盘；识别不出的列在「待人工分组」。
9. 「清单生成」预览后上传 → 另一台机器卷树能看到同一棵树。
10. 重复生成同一目录 → 不产生无意义新分片。

分层类：

11. 顶部「分层」→ 看板只读，无复制/删除按钮。
12. 同一输入跑两次 `node scripts/tier-plan.mjs` → 报告一致。

## 7. 改代码时的规矩

- 新增缺陷先补一个会红的用例，再改实现；用例名写清触发条件。
- 定位根因，不靠改功能代码绕开断言。
- 改公共形状（落盘路径、字段名、canonical 优先级）时，同步改 `data-model.md` 与本文件 §3。
- 提交前 `npm test` 必须全绿；跳过用例要在本文件 §5 记一条，不许悄悄 skip。
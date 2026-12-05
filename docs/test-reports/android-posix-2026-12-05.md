# 测试报告：Android / POSIX 运行支持

- 时间：2026-12-05
- 任务：task-006（uuid 31cada83-f1af-401c-a9f0-fa3f32c1b9df）
- 被测代码：`C:\codes\nodejs\zip-browser`，基线提交 `a98c5aa`（工作区改动未提交）
- 执行环境：Windows 11（本机）、Node `>=18`

## 1. 本机（Windows）回归

命令：`npm test`

结果：**291 / 291 通过**，0 失败，0 跳过（含新增 8 个 POSIX 用例），耗时 34.2s。

覆盖到的关键面：smoke、副本/副本 UI、主机磁盘归并、UFS 扫描与发布、WebDAV 上传与配额、密码库、目录标签、驱动缓存等。
说明 Windows 分支行为未被本次改动破坏。

## 2. 新增单测：`tests/posix-paths.test.mjs`

8 个用例，全部通过：

| 用例 | 断言要点 |
| --- | --- |
| POSIX 归一化 | 去尾斜杠、`.`/`..` 解析、根 `/` 保持 |
| POSIX 拒绝 | 相对路径、空串、含 NUL 一律 `PathError` |
| URL 往返 | `/storage/emulated/0/DCIM` ↔ `/fs/storage/emulated/0/DCIM`，中文与空格编码正确 |
| URL 段校验 | `.`、`..`、`%2e%2e`、反斜杠、非法转义全部拒绝 |
| key 规则 | 折叠重复斜杠、保留大小写（ext4 区分大小写） |
| Windows 回归 | 盘符归一化、`/fs/C/a%20b/c`、大小写不敏感，与改动前一致 |
| ROOTS 解析 | `ZIP_BROWSER_ROOTS` 冒号分隔、尾斜杠清洗、根内判定、`/storage/emulated/0x` 不误判 |
| 默认 ROOTS | 含 `/storage/emulated/0` 与家目录 |

## 3. 运行时冒烟（Windows，端口 4199）

| 检查项 | 结果 |
| --- | --- |
| `GET /` | 200；页面内注入 `"pathStyle":"windows"`，manifest 链接存在 |
| `GET /manifest.webmanifest` | 200，`application/manifest+json` |
| `GET /icon.svg` | 200，`image/svg+xml; charset=utf-8` |

## 4. 未验证项（需真机）

- Termux 内 `npm install` 的实际成功率与 sharp 跳过行为。
- `/storage/emulated/0` 在 Android 10+ 分区存储下的可读范围。
- 手机浏览器「添加到主屏幕」后 standalone 显示效果。
- 7z/rar 依赖 `p7zip` 时的实际解压链路。

真机步骤见 `docs/android.md` 第 3–5 节。
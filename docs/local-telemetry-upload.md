# 本机遥测上报（ufs-nodes/{uuid}_disks.json）

## 要解决的问题

「主机磁盘」页的容量只认两只来源：RS 遥测（`ufs-nodes/` 下 `{uuid}_disks.json` 的
`logical_disks[].SizeGB / FreeSpaceGB`）和归并结果。而 RS 遥测原先只由 cpp-daemon 的
reporter 写（`tray-app/cpp-daemon/src/plugins/reporter/reporter.cpp`）：它在启动时采一次、
之后 24 小时才重采一次。于是外接盘（本机 D/E/I 在 WD20EARX、F/G/H 在 Hitachi，均为
`External hard disk media`）只要采集那一刻没枚举到，就会连续一天在页面上没有容量，
其他设备更是完全看不到这些盘。

## 谁在写、写在哪

- 入口：「主机磁盘」面板 →「本机遥测」→「上报遥测」（`web/host-disks-panel.js`
  `uploadTelemetry()`）。**只有点按钮才写**，没有定时任务、也没有归并后自动写。
- 目标：RS 账户根 `ufs-nodes/{uuid}_disks.json`，整份覆盖（与 reporter 同语义）。
  `ufs-nodes/` 在账户根、和数据组 `basePath` 同级，**不属于同步组数据组**，
  写它不会产生任何 `struct/`、`file-tags/`、`host-disks/` 的同步 diff。
- 内容：`GET /api/hostinfo/telemetry` 现采 WMI 生成，字段与 reporter 逐字一致：
  `host_info` / `physical_disks` / `logical_disks` / `disk_partition_mappings`
  （`server/hostinfo.js` `buildTelemetryPayload()`）。

## 本机身份（不进同步组）

`server/data/local-identity.json`：

```json
{ "uuid": "8694cae7-…", "name": "vivi-new-laptop", "at": "2026-12-14T…" }
```

和 `disk-serial-override.json` 同一个约定：本机专属，换机器即失效，**不写进数据组**——
uuid 是「这台机器是谁」，写进同步组会被别的机器覆盖，也会让同一台机在别人那里变成两台。

### uuid 必须与已有遥测一致

页面上「是不是同一条主机」只看 `host_info.device_uuid`。不一致的后果不是报错，而是
**多出一台同名主机、卷被拆到两条下面**。所以：

1. 面板里先点「按主机名对齐遥测」：读 `ufs-nodes/`，按 `host_info.hostname` 找到本机那条
   （本机为 `LAPTOP-91PR81Q2`），把它的 `device_uuid` / `device_name` 填进来并落盘；
2. 再点「上报遥测」。上报前会再校验一次：若已读到的遥测里本机 uuid 与输入框不一致，
   直接拒绝并提示，不会写进去。

本机三个 ID 不是一回事，别混：

| ID | 值 | 用途 |
|---|---|---|
| daemon uuid（遥测用） | `8694cae7-490c-4668-9fb8-929e7d82f80c` | `ufs-nodes/{uuid}_disks.json` 文件名 + `host_info.device_uuid`；来源 `tray-app/cpp-daemon/build/Release/config.json`（首次运行随机生成） |
| home_cloud device_uuid | `21981675-…` | 心跳 `ufs-nodes/{uuid}.json`；来源 `home-cloud/data/private/ufs_configs.json` |
| MachineGuid | `f7c5b9f3-…` | 设备身份注册表分片名 `laptop-91pr81q2-f7c5b9f3.json` |

## 采集口径

- 物理盘：`SELECT * FROM Win32_DiskDrive`，不过滤——外接盘也上报（正是要解决的部分）。
- 逻辑卷：取 `DriveType` 为 **2（可移动盘）或 3（本地固定盘）** 的卷，网络盘（O:，DriveType 4）与光驱（5）天然不含。
  为什么必须带 2：分层归档盘常常是 USB 盒里的 2.5/3.5 吋盘，Windows 把整块 USB 盘的卷报成可移动盘；
  只认 3 会让这些盘一条卷都采不到（没有 `SizeGB`、映射也被 `reportedLetters` 丢掉），
  而它们恰恰是要被算进 Archive 的那些盘。`logical_disks[].DriveType` 照实写采到的值。
- 虚拟盘占位值：单卷报出 **≥1 PiB**（FUSE/rclone 常见，如本机 U:）视为占位值，
  **不写进遥测**，对应映射也一并丢掉——否则它会污染其他设备的总容量统计
  （口径见 `docs/design.md:199`）。
- 剩余空间读不到时 `FreeSpaceGB / UsedSpaceGB / UsagePercent` 一律 `null`，
  不用 0 冒充（0 会被看成「满了」）。
- 卷标中文：`DISK_QUERY` 开头把 `[Console]::OutputEncoding` 钉成 UTF-8，
  否则重定向 stdout 走 OEM 代码页，`资料` 会变成 `????`。

> 格式口径以 `my-data/docs/formats/host-disk-info-format.md` 为准（§3.3 离线保留、§3.4 容量粒度、§3.5 身份与 SN 的多套写法）；本节只记 zip-browser 这一侧的实现细节。

## 离线保留（三端同一套标记）

遥测文件是整份写入的。某块盘当时不在线（外置盘没插、盘转不起来），采集结果里就没有它，
整份覆盖之后这块盘的历史连同容量一起消失——页面上像「这块盘从来没存在过」。所以三端统一：

| 字段 | 语义 |
| --- | --- |
| `Online` | `true` 本次采集看见了；`false` 历史记录，这次没出现 |
| `LastSeenAt` | 最后一次真实采到它的时间（ISO） |
| `OfflineSince` | 从什么时候开始看不见（重新出现时清掉） |

写入规则（`web/telemetry-offline.js` `mergeTelemetryKeepingOffline()` 与 cpp-daemon
`mergeKeepingOffline()` 各一份实现，语义逐条对齐）：

- 本次采到的条目一律 `Online: true` + `LastSeenAt = 本次采样时间`；
- 上一份有、本次没有的条目**原样保留**并标 `Online: false`，`LastSeenAt` 沿用上一份的采集时间；
- 映射跟卷同生共死：卷留着，`disk_partition_mappings` 也留着，否则读端拼不出它挂在哪块盘；
- `device_uuid` 不一致的两份文档**绝不合并**（会把别人的盘搬过来），此时只写本次的；
- 容量数字保留「最后一次读到」的值，但读端不能当当前可用空间用；
- **我们不产出、但上一份里存在的顶层字段与 `host_info` 字段一律原样保留**：这份文件还有别的写端
  （daemon、home_cloud），「只写我认识的四个数组」等于把别人加的字段静默删掉。实现上以
  `{...上一份, ...本次}` 铺底覆盖，`host_info` 按字段合并；`device_uuid` 不一致时不继承任何键。

读端口径（`web/ufs-nodes-reader.js` → `host-disk-merge.js` → 页面）：

- 老文档没有 `Online` 字段 → 按在线处理，向后兼容；
- 卷/分区的「离线」容量**不计入合计**（`host-disks-page.js` 的磁盘行只累加在线分区与卷，
  并显示「离线卷 N」）；单行标注「离线」与「最后读到」时间，不删行；
- v2 文档（`host-disks/host-disks.v2.json`）里盘与卷都带同一份标记，换个页面读也一样。

## 已知边界

- reporter 侧**仍是整份 PUT、不读不合并**：RemoteStorage 里 `8694cae7…_disks.json` 被覆盖成
  「1 盘 1 卷」（对照同机早期快照的 3 盘 7 卷），覆盖者正是 12-03 构建的 `reporter.dll`
  （证据：整表没有 `Online` 字段、时间戳带微秒、`host_info.platform_version`）。离线保留与字段
  保留目前只有 zip-browser 实现了，daemon 需按同一套规则补；`reporter.cpp` 源码不在这台机，
  根治要重编 `reporter.dll` 并重启 tray 应用。
- 手动上报是「快照」：数字停在上报那一刻。跨设备看实时容量仍需遥测有新鲜数据。
- 本页面自己的「容量 / 剩余」列当前只读遥测；本机实时值（`/api/hostinfo.volumeUsage`）
  只参与「占用 %」回退，把本机实时容量注入视图是另一条改动。

## 序列号（SN）的权威关系

同一块盘有两个写端，SN 必须只有一个权威，否则按 SN 认盘的读端会来回跳：

- **zip-browser 是权威**：走 WMI，管理员用 smartctl 采到的真 SN 存在本机
  `server/data/`（不入同步组）并优先覆盖全零值。
- **cpp-daemon 只补空、不改值**：它走 `DeviceIoControl` + NVMe Identify，桥接盘常拿到
  `00000000000000000000`，NVMe 上还会给出与 WMI 不同的写法（本机盘0：`001B_448B_48B6_F5C2.`
  vs `210744807870`）。所以 daemon 上报前会 GET 上一份，同一 `DeviceID` 下**只要云端已有真 SN 就沿用**。
- `disk_partition_mappings.PhysicalDiskSerial` 一律从合并后的盘表回填，避免映射带着全 0 断链。

盘的身份键始终是 `DeviceID`（`\\.\PHYSICALDRIVE n`），SN 只作展示与兼容，不参与判重。

## 读端怎么把两套写端认成一台机、一块盘

判断「是不是同一台机 / 同一块盘 / 同一个卷」不在读端做字符串比较，统一走数据组的身份注册表
（`folders/device-registry/<hostname>-<machineId8>.json`，格式见 my-data
`docs/formats/device-identity-registry.md`）：

- **主机**：`{uuid}_disks.json` 的 `device_uuid` 与 SMART 的 `host_uuid` 是同一台机的两个别名；
  未登记时不会用 `host_uuid` 造主机（那正是「幽灵主机」的来源）。
- **磁盘**：WMI 的 EUI64 写法与厂商 SN 是同一块盘的别名，`attachSmartDisks()` 用
  `diskAliasIndex` 认领，认不上才独立成盘。
- **本机挂载**：写入磁盘视图 / 上报遥测成功后，`upsertMounts()` 会把「盘符 → volumeId」
  登记进注册表，`localMountsFromRegistry()` 读回来判断本机有哪些盘符、每个盘符挂哪个卷。
  这也取代了原计划的 `{uuid}_mounts.json`。

验收：归并结果的 `stats.smartLeftovers` 应为 0；非 0 说明有 SMART 没登记别名，会在磁盘页
以 `smartOnly` 主机暴露出来，需要补注册表。

## 验证

```powershell
# 生成（不写盘）
Invoke-WebRequest 'http://127.0.0.1:4173/api/hostinfo/telemetry?uuid=<uuid>&name=<name>' -Headers @{'x-local-token'='<token>'}
# 读回
Invoke-WebRequest 'https://storage.5apps.com/weijia/ufs-nodes/<uuid>_disks.json' -Headers @{Authorization='Bearer <token>'}
```

2026-12-14 实测：写入后读回 `phys=3 log=7 maps=7`，F/G/H 分别为
39.06 / 39.06 / 33.67 GiB，剩余 19.69 / 3.94 / 17.23 GiB，卷标 `资料` 正常；
三块盘 SN 为 `210744807870` / `WD-WCAZAK926835` / `080305BB2200WBCVZR5C`，
daemon 反复上报后保持不变，U:（1 PiB 占位）不再出现在文档里。


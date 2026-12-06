# 设备身份域模块化（host / disk / volume）

状态：第 1 步（领域层拆分）已落地；后续按主机分片也已落地（见文末「进展」）。
范围：只抽领域层，`host-disks-browser.js` / `host-disks-panel.js` 两个 UI 文件本轮不改。
命名：模块用 `device-*` 而不是 `disk-*`——主机本来就在同一个注册表里，只抽磁盘会把同一套规则切两半。

## 1. 目标与非目标

目标：把「主机身份 / 卷身份 / 盘身份 / 别名 / 归属关系」这套规则从 UI 与遥测归并里剥出来，形成可单独测试、可被 tier 复用的一个模块。

非目标：

- 不改实体结构（v1 结构不变）；文件位置后来改为按主机分片，见文末「进展」。
- 不改 UI 行为与文案。
- 不改 tier 的规则与报告（故障域约束留到本模块稳定之后单独做）。
- 不动 `server/hostinfo.js` 的采集逻辑。

## 2. 为什么把主机放进来

三者在同一份注册表里，本来就是一个域：

```
hosts[] / volumes[] / disks[]  ←→  devices[] { id, type: 'host' | 'disk' | 'volume' | 'network' }
```

现在的问题是同一个域被切在四个地方：

| 位置 | 承担的职责 |
| --- | --- |
| `device-registry-store.js` 606 行 | 三类实体的 upsert / 别名 / links / 持久化 |
| `host-disk-merge.js` 629 行 | 主机归并 + 磁盘别名归并 + 视图构建 |
| `host-disks-browser.js` 1085 行 | 渲染 + openlist 派生 SN（`:501-510`） |
| `host-disks-panel.js` 1069 行 | 交互 + 三处手工 SN↔volumeId 写入（`:605`/`:1000`/`:1126`） |
| `server/hostinfo.js` 285 行 | WMI 采集：disks / physicalDisks / volumes |

**顺手发现一处真不一致**：主机的规范标识在两处取的优先级不同——

- `host-disk-merge.js:581`：`deviceUuid || hostname || deviceName || 'unknown'`
- `host-disks-browser.js:383`：`hostId || deviceUuid || hostname || deviceName`

同一台机在一处按 UUID 归一、在另一处可能按 hostname 归一，视图里会分裂成两个节点。这正是把主机纳入统一裁决要解决的问题。

## 3. 实体关系与故障域

```
site（地点/机器组）            ← 由 host 推导，暂不落库
  └── host（一台机，身份 = deviceUuid）
        └── disk（物理盘，身份 = SN/WWN）        ← 跨机流动：移动盘换机器插，身份不变
              └── volume（卷，身份 = volumeId）  ← 跨机流动：volumeId 随卷走
```

- **disk 与 host 是多对多、跨时间的**：一块移动盘会在多台 host 上被观测到。所以归属不能写成 disk 的唯一父节点，只能记「在哪些 host 上出现过」。
- **volume 属于至多一块 disk**，归属未知是合法值（`diskId: null`），不能猜。
- 故障域从紧到松正好是这条链：同卷 < 同盘 < 同机 < 同点。tier 要的是「不同盘」，`site` 先不引入。

## 4. 分层

```
采集（只读、可重放）
  server/hostinfo.js ─┐
  openlist 卷名/主机名 ─┼─→ observations[]  { kind, value, source, host, letter?, observedAt, confidence }
  手工填写/UUID 归并 ──┘
                              │
                              ▼
裁决（纯函数）
  resolve.js：canonical 选择 / 冲突记录 / links 双向维护 / fail-closed
                              │
                              ▼
注册表（持久化）
  devices[] { id, type, aliases[], links{} }
                              │
                              ▼
只读查询（给 UI 与 tier）
  query.js：hostOf / disksOfHost / diskOfVolume / volumesOfDisk / failureDomainOf
```

**采集只产出观测，不判断真假；裁决只读观测，不碰 IO；查询只读注册表，不改。**

## 5. 观测形状

```js
{ kind: 'serial' | 'diskUuid' | 'wwn' | 'other'
       | 'deviceUuid' | 'hostname' | 'volumeId' | 'volumeKey' | 'driveLetter',
  value: '210744807870',
  source: 'smartctl' | 'wmi' | 'dir-struct-gen' | 'openlist' | 'hostinfo' | 'user',
  host: 'LAPTOP-91PR81Q2',
  letter: 'C',                    // 仅卷相关观测有
  observedAt: '2026-12-06T...',
  confidence: 'confirmed' | 'derived' | 'unknown' }
```

## 6. canonical 优先级

按实体分三套，位置性标识一律只做 alias：

| 实体 | 优先级（高 → 低） | 永不入选 |
| --- | --- | --- |
| disk | smartctl SN > WMI SN（非全零）> WWN/diskUuid > PNPDeviceID > openlist 派生 SN | diskNumber、盘符 |
| host | deviceUuid（MachineGuid，稳定）> 用户归并进来的 UUID | hostname、deviceName（属性型，会变） |
| volume | `volumeId`（`.dir-struct-id` 优先，回退卷序列号）> `volumeKey` | 盘符 |

位置标签（`diskNumber` / `\\.\PHYSICALDRIVE0` / 盘符 / hostname）只做 alias，且**不加入** `IDENTITY_ALIAS_KINDS`。

## 7. 冲突与 fail-closed

- 一个标识已属于 A、又被 B 观测到：不覆盖，写 conflict 记录，两边保留。现在三处都是直接 `throw`（`upsertDiskIdentity:416`、`upsertHostAlias:238/243`、`upsertVolumeMapping:140`）。
- 同一 value 来自不同 source 时全部保留 alias，各带 `source`。现在只留第一条（`:434`）。
- **主机别名的唯一性口径要收紧**：`sanitizeRegistry:82` 对 `host`/`disk` 走 per-id scoped，两台 host 可以同时声称同一个 `deviceUuid` 而不报错。磁盘域既然要改成显式冲突记录，host 一起改。
- 归属未知是合法值，不猜。

## 8. 模块清单

沿用仓库扁平命名；`server/index.js:445` 的静态白名单按根级文件名匹配，六个新文件各加一条。

| 新文件 | 从哪来 | 预计行数 |
| --- | --- | --- |
| `web/device-schema.js` | kind 集合、`diskIdKind`、`sanitizeRegistry`、`emptyRegistry` | ~180 |
| `web/device-store.js` | `createDeviceRegistryStore`（读写 `/device-registry.json`） | ~120 |
| `web/device-indexes.js` | `mappingBySerial` / `diskAliasIndex` / `hostAliasIndex` / 三个 list | ~110 |
| `web/device-sources.js` | WMI 结果、openlist 卷名与主机名、手工映射 → 观测 | ~180 |
| `web/device-resolve.js` | 五个 upsert 的规则部分 → `applyObservations` | ~240 |
| `web/device-query.js` | 新增只读视图（含 host 维度） | ~110 |

`web/device-registry-store.js` 保留为 re-export 兼容层，调用方迁完再删。

## 9. 迁移步骤

每步单独提交，`npm test` 全绿。

1. **搬家不改行为**：建 `device-schema.js` / `device-store.js` / `device-indexes.js`，原文件改 re-export。验收：现有 `tests/device-registry.test.mjs`、`tests/host-disk-merge.test.mjs` 一行不改仍通过。
2. **抽采集**：`device-sources.js`，把 openlist 派生 SN（`host-disks-browser.js:501-510`）、三处手工写入（`host-disks-panel.js:605/1000/1126`）、WMI 结果统一成观测。UI 只换调用不换 DOM。验收：补 openlist 派生与「不猜」两类单测。
3. **抽裁决（含 host）**：`device-resolve.js`，`applyObservations` 取代五个 upsert；三套 canonical 优先级显式化；冲突从 throw 改记录；host 别名唯一性收紧。验收：同批观测重放幂等；host 冲突有单测（两个 UUID 争同一台机）。
4. **抽查询**：`device-query.js`；`host-disk-merge.js` 的 `applyDiskAliases` / `applyHostAliases` 改为调 query，文件降到 ~300 行；顺手统一 `:581` 与 `host-disks-browser.js:383` 的主机规范标识优先级。验收：用当前 `host-disks.v2.json` 做快照对比，除修掉的分裂节点外逐字段一致。
5. **位置标签**：`ALIAS_KINDS` 加 `diskNumber`（属性型）；`telemetry.diskId` 改为引用盘实体规范标识。**会改变面板显示的主键**，单独提交，附前后对比。

## 10. 明确不做

- 不引入 `site` 概念（地点/机器组），等故障域真正要用时再说。
- 不改 tier 规则与报告。
- 不改 `volumes` / `copies` / `host-disks.v2.json` 的落盘格式。
- 不动网络后端（`type: 'network'`）的实体语义。

## 11. 进展（2026-12-06）

| 项 | 状态 |
|---|---|
| 第 1 步：领域层拆分（schema / indexes / store，原文件转 re-export） | 已完成 |
| 启动自动登记（`device-autoregister.js`，启动即登记本机盘与卷，幂等 / 只增不删 / 不猜） | 已完成 |
| 连上同步组后再补跑一次（连上之前不落盘，避免空快照覆盖） | 已完成 |
| 注册表按主机分片 `/device-registry/<hostKey>.json`，`hostKey = 主机名 + MachineGuid 前 8 位` | 已完成 |
| `server/hostinfo.js` 提供 MachineGuid（Windows 注册表 / Linux machine-id），读不到只留主机名 | 已完成 |
| 旧单文件 `/device-registry.json` 只读一次做迁移来源，之后原地保留不再读写 | 已完成 |
| 第 2~5 步（device-sources / resolve / query / diskNumber） | 未开始 |
# 主机磁盘管理：「定在最顶上」（pin）

## 要解决的问题

「主机磁盘管理」页里，盘、卷、网盘是按文档顺序 / 名字顺序摊开的。常用的一两块盘、
一两个卷会被其它机器的记录挤到中间，每次进来都得往下找。

这个设置让某一行「定在最顶上」：它排到所属列表最前面；与它相关的主机 / 卷 / 分区
也跟着上浮，但**不把它们的钉住标志写成 true**——相关性是推导出来的，取消源头那条，
跟着上浮的那些自然回到原位。

## 存哪儿（只在本机）

`localStorage['zb:host-disks-pin']`，与折叠状态 `zb:host-disks-fold` 同一个路子：

```json
{
  "v": 1,
  "hosts": ["host:h1"],
  "disks": ["disk:sn001"],
  "volumes": ["vol:a401-6b8f"],
  "partitions": ["part:laptop/sn001/c:"],
  "nets": ["net:/net/ali"]
}
```

- 不进数据组、不进 `host-disks.v2.json`、不写 storage-meta：这纯粹是看的人自己的习惯，
  换机器不该被同步过去（和折叠状态一致）。
- 只存用户亲手点的那一条。派生上浮不落盘，否则取消磁盘后那些卷会一个个留在顶上。
- 读写都是纯函数：`readPinState` / `serializePinState` / `togglePin`。
  坏 JSON、非字符串、未知键一律当没存过；键统一小写后比对。

## 身份口径

与标签 / 笔记共用同一套稳定身份（`web/tags/bindings.js`），不另造一套：

| 对象 | 键 | 来源 |
| --- | --- | --- |
| 主机 | `host:<hostId>` | `host.hostId`，没有就主机名 |
| 磁盘 | `disk:<SN>` | `bindDisk`：SN 优先，退回盘 ID / 设备 ID |
| 卷 | `vol:<volumeId>` | `bindVolume`（去掉 `vol:` 前缀） |
| 分区 | `part:<host>/<SN>/<deviceId>` | `bindPartition` |
| 网盘 | `net:<dir>` | `bindNetDrive`（`dir` 是登记里的不可变身份） |

没有稳定身份的行（例如没有 `volumeId` 的卷、没有 SN 也没有盘 ID 的盘）不渲染钉子——
钉了下次也认不出来。

## 派生规则：向下全给、向上只一层、派生不再扩散

| 显式钉住 | 随之上浮（派生，不写标志） |
| --- | --- |
| 主机 | 它下面所有磁盘、卷、分区（含「未归属」卷） |
| 磁盘 | 这块盘上的卷 / 分区，以及所属主机 |
| 卷 / 分区 | 所属磁盘 + 所属主机，**不**牵连同盘其它卷 |
| 网盘 | `volumeId` 相同的卷（以及那条卷的磁盘、主机）；反之亦然 |

「派生不再扩散」是关键：若卷 → 磁盘 → 主机之后再按「主机 → 它的所有盘」扩散，
钉一个卷就会把整台机器全钉住，与用户想要的相反。所以派生得到的主机 / 磁盘只显示钉标，
不再向外传播。

界面区分：

- 显式：实心蓝钉（`aria-pressed="true"`），点击取消；
- 派生：虚线钉，`title` 写明「跟着『磁盘 SN001』一起钉住」，点击只提示先取消来源那条。

## 排序

每个列表内部稳定分段：钉住的在前，其余保持原有顺序（`sortPinnedRows`）。
落点：

- 「磁盘」块：盘与盘之间；
- 「主机」块：主机卡之间、卡内磁盘之间、盘内分区 / 卷之间、未归属卷之间；
- 「所有存储」：卷 / 分区 / 网盘同一张清单内；
- 「网盘」块：网盘卡之间。

每个块顶上多一句「钉住 N 项，其中 M 项随所属主机 / 磁盘一起上浮；钉住只记在这台机器上，
不进数据组」，只在有钉住项时出现。

## 代码落点

- `web/host-disks-page.js`
  - `HOST_DISKS_PIN_KEY`、`readPinState`、`serializePinState`、`togglePin`、`sortPinnedRows`；
  - `resolveHostDisksPins(view, pins)`：算显式 / 派生集合与每项的 `because`；
  - `attachPinMeta`：把 `pinKey` / `pin` 贴到每一行（主机、盘、卷、分区、网盘）；
  - `hostDisksPageModel({ pins })`：新增入参，两个返回分支都会挂上钉子；
  - `pinButtonHtml` / `pinNoteHtml`：行首按钮与块顶说明；渲染函数只读 `row.pin`，不再自己推关系。
- `web/tier-dashboard.js`
  - `hostDisksPinState()` / `rememberHostDisksPin()` 读写 localStorage；
  - `data-action="hd-pin-toggle"` 分发：派生钉只提示，显式钉 toggle 后 `rebuildHostDisksPage()`
    （只重算视图并重画，不重读遥测）。
- `web/style.css`：`.hd-pin` / `.hd-pin.on` / `.hd-pin.derived` / `.hd-pin-note`；
  `.hd-row-name` 改成 flex，钉子不参与名字省略。

## 测试

`tests/host-disks-pin.test.mjs`（10 项）：存储容错与归一、toggle、四条派生规则、
「派生不扩散」、稳定排序、渲染结果里的钉子与顺序。

## 明确不做

- 不写数据组、不改 `host-disks.v2.json` / storage-meta / 卷归盘映射；
- 不影响分层配置的存储顺序与发布顺序；
- 「完整面板」（`host-disks-panel`）里的列表顺序不变；
- 不跨设备同步；换浏览器 / 换机器是另一份钉住列表。
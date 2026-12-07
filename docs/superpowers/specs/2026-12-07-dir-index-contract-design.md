# dir-index 契约设计：Source / Store / Service

- 日期：2026-12-07
- 状态：待批准
- 影响范围：`packages/dir-index`（0.2.0）、`server/dir-index-store.js`、`server/{manifest-scan,ufs-scan,tier-copy,ufs-publish,scan-jobs}.js`

## 1. 为什么要重做契约

现状不是"缺功能"，是同一件事在不同入口有不同说法：

1. **同一个"不知道"，两种处理。** `indexer.js` 的 `mtimeOf()` 把非法值一律归 0。`check()` 里 `now !== mtimeOf(record.mtime)` 因此必判 stale（保守），而 `hashFor()` 里 `if (mtime && mtime !== record.mtime)` 在 mtime 为 0 时**跳过校验、直接返回缓存 hash**（乐观）。文件内容被替换而时间戳读不到时，会把旧 hash 用于发布或校验。
2. **缓存键掺了不该掺的东西。** 上一版把 `kind / 扫描根 / maxDepth / recursive / sizeFull` 全放进键，同一个文件换个入口或改个勾选就要重算；已改为按卷共用（`openHashIndex`），但契约层面还没定死"哪些条件可以参与键"。
3. **`meta.json` 是中心表，并发写会互相抹。** 它列出所有分片，`load()` 只认表里的分片；另一个实例带着旧视图重写 meta，新分片就从清单里消失。
4. **目录 mtime 被当成"子树没变"。** 本机实测（NTFS）：目录内文件追写、truncate 都不改变目录 mtime，只有增/删/改名才改。而 `scan-jobs` 用目录 mtime 未变就回放缓存的 `fileCount/totalSize`，于是体积会长期偏离实际。

结论：需要一份契约，明确"哪些事实可用、拿不到时怎么办、所有实现的行为必须一致"。

## 2. 目标 / 非目标 / 反目标

**目标**

- 一套方法签名，Node / 浏览器 / 其他平台共用；平台差异只体现在**声明的能力**与**返回的 unknown**，不体现在分支 API。
- 判定规则唯一：相等即复用，不等或未知即重算。
- 缓存键只由内容事实决定；跨入口、跨进程共享同一份记录。
- 同一元素的并发请求只计算一次（single-flight），可取消、可观测。

**非目标**

- 不做文件内容传输、不做同步、不做权限模型。
- 不保证 `totalSize` 实时准确（见 §10）。
- 不在核心包里实现浏览器后端（只定义契约与 `experimental` 实现）。

**反目标（技术上能跑也算失败）**

- 把"未知"当成"新鲜"，从而返回过期 hash。
- 为了跨平台一致而让 NTFS 放弃本可用的能力（例如统一不用 `ino`）。
- 核心包引入必须编译的原生依赖，或把 `engines` 整体抬到 22.5。

## 3. 约束

- `dir-index` 核心零第三方依赖，Node 18 可跑，默认 JSON 存储。
- SQLite 作为可选子路径 `dir-index/sqlite`，用 `node:sqlite`，要求 Node ≥ 22.5，不影响核心。
- 核心不读文件内容：hash 对它是不可透明字符串。
- 不持有模块级全局状态：一切实例化，显式 `close()`。

## 4. 方案与选择

| 方案 | 做法 | 取舍 |
|---|---|---|
| A 能力声明 + 唯一降级出口 | 一套方法 + `capabilities`，缺能力必须返回 `unknown` | 接口单一，差异收敛为枚举值；调用方须处理 unknown |
| B Strong/Weak 两套类型 | 构造时选类型，各走各的算法 | 不会运行时才发现降级；但两套算法、两套测试，"一个接口"名不副实 |
| C 新鲜度统一成 descriptor 比较 | 输入统一为 descriptor，核心只判相等/不等/未知 | 一套判定逻辑跑遍平台；Weak 源需多读几 KB 采样 |

**选择 A + C**：能力决定 descriptor 有哪些字段，判定逻辑只有一条。`unknown` 一律重算（已与使用方确认）。

## 5. 术语与不变量

- **卷（volume）**：词法盘根。Windows `C:\`，POSIX `/`。键里用 `volumeId`，不用盘符。
- **路径键**：`volumeId + relPath`，`relPath` 相对卷根，分隔符统一 `/`，按 Source 声明的大小写规则折叠。
- **descriptor**：判定新鲜度所需的最小事实集合。

```ts
type FileDescriptor = { kind: 'file'; size: number; mtimeMs: number | null; ino: string | null };
type DirDescriptor  = { kind: 'dir';  mtimeMs: number | null; childCount: number | null };
```

- **不变量 1**：descriptor 中任一判定字段为 `null`，结果为 `unknown`，**不得**用 0、`Date.now()` 或上一次的值填充。
- **不变量 2**：`unknown` 与 `stale` 对结果等价（都重算），但必须可区分（统计与日志要能看出是"变了"还是"判不了"）。
- **不变量 3**：hash 字符串格式固定为 `sha256:` + 64 位小写十六进制；除此之外的字符串视为非法记录，拒写。
- **不变量 4**：缓存永不影响正确性——删除整份缓存后，所有结果必须与首次运行一致。

## 6. Source 契约

```ts
interface Source {
  capabilities: {
    dirMtime: boolean;      // 目录 mtime 可用
    fileMtime: boolean;     // 文件 mtime 可用
    mtimePrecision: 'ns' | 'ms' | 's' | 'coarse';
    ino: boolean;           // 稳定的文件标识
    caseFold: boolean;      // 路径大小写不敏感（Windows 归一用）
  };
  stat(absPath): Promise<FileDescriptor | DirDescriptor>;   // 失败抛 IndexError
  readdir(absPath): Promise<{ name: string; kind: 'file' | 'dir' }[]>;
  openStream(absPath, opts: { signal?: AbortSignal }): AsyncIterable<Uint8Array>;
  realpath(absPath): Promise<string>;   // 归一化；不支持时抛 unsupported
}
```

**行为约定**

- `stat` 必须一次返回完整 descriptor；不允许"分两次拿 size 和 mtime 再拼"。
- `readdir` 只返回名字与类型，不返回大小；调用方需要大小时自行 `stat`（避免实现方偷偷做全量 stat）。
- `openStream` 必须在 `signal` 中止时尽快抛 `aborted`，且不得把已读数据当完整结果返回。
- 同一实例内并发调用安全；跨调用顺序不保证。

**能力矩阵（每种平台必须实现的行为）**

| 事实 | Node/NTFS 本地 | SMB/WebDAV 挂载 | 浏览器 FSA | Android SAF |
|---|---|---|---|---|
| 文件 size | 有 | 有 | 有（`File.size`） | 有 |
| 文件 mtime | 有（亚毫秒） | 有但可能为 0/延迟 | 有（`lastModified`，毫秒） | 有（常为毫秒，目录常为 0） |
| 目录 mtime | 有（仅直接子项增删改名） | 常不更新 | **无** | 常为 0（等同无） |
| ino | 有（NTFS 文件索引） | 不稳定 | 无 | 无 |
| 大小写折叠 | 是 | 视服务端 | 视平台 | 视平台 |

`capabilities` 必须由实现方按**实际探测结果**填写，不得照抄上表。

## 7. Store 契约

```ts
interface Store {
  get(key: CacheKey): Promise<Record | null>;
  put(record: Record): Promise<void>;
  putMany(records: Record[]): Promise<void>;      // 原子
  byHash(hash: string): Promise<CacheKey[]>;
  evict(opts: { maxAgeMs?: number; maxEntries?: number }): Promise<number>;
  stats(): { entries: number; hits: number; misses: number; rejected: number };
  close(): Promise<void>;
}

type Record = {
  key: CacheKey;                 // volumeId + relPath
  kind: 'file' | 'dir';
  size?: number;                 // file
  mtimeMs: number;               // 必须为有限正数
  ino?: string | null;
  hash?: string;                 // file，格式见不变量 3
  summary?: { fileCount: number; totalSize: number; asOf: number; exact: boolean };
  computedAt: number;
};
```

**语义要求（所有实现必须一致，conformance 逐条覆盖）**

1. 同实例写后读可见；不同实例之间**不承诺**立即可见（由 §9 的重算兜底）。
2. `putMany` 原子：要么全生效，要么全不生效；不允许写一半。
3. 非法记录（`mtimeMs` 非有限、`hash` 格式不符）必须拒写并计入 `rejected`，**不得**降级成 0 写入。
4. `byHash` 返回全部命中键，不保证顺序。
5. `evict` 只删 `computedAt` 超期的记录；返回删除条数。
6. `close()` 之后所有方法抛 `closed`。

**实现**

- `json`（默认）：目录分片 + 原子 rename；`meta.json` 降级为"提示"，`load()` 以 `readdir` 结果为准，缺 meta 也能读。
- `sqlite`（可选）：`hash_records` 表按 §5 键建主键，`WAL` + `busy_timeout`，`putMany` 单事务。
- `idb`（实验）：浏览器用，结构同上；不承诺跨标签页一致。

## 8. Service 契约

```ts
createIndexService({ source, store, concurrency = 4, now = Date.now })
  .hash(absPath, { signal?, priority? }) → { hash, source: 'cache' | 'computed' | 'coalesced' }
  .scan(root, { recursive?, depth?, exactSize?, refresh?, signal?, onEvent? }) → Summary
  .stats()   // hits / misses / coalesced / computed / rejected
  .close()
```

- **single-flight 键**：`volumeId|relPath|size|mtimeMs`。同键并发请求合并到同一 Promise，返回 `source: 'coalesced'`；键不同则并行。
- **取消**：`signal` 中止只影响该订阅者；同键其他订阅者继续，引用计数归零才真正停止读盘。
- **优先级**：`publish > scan > background`；只影响出队顺序，不影响结果。
- **进度事件**：`{ type: 'dir' | 'files' | 'progress' | 'done' }`，顺序与扫描一致，`done` 必为最后一条。
- **降级**：Store 打不开 → 全部 `computed`，不报错；Source 缺能力 → 对应判定为 `unknown`，重算。

## 9. 新鲜度判定（唯一算法）

```ts
function judgeFile(cached: Record | null, now: FileDescriptor): 'fresh' | 'stale' | 'unknown' {
  if (!cached) return 'stale';
  if (now.size !== cached.size) return 'stale';
  if (now.mtimeMs === null || !Number.isFinite(cached.mtimeMs) || cached.mtimeMs <= 0) return 'unknown';
  return now.mtimeMs === cached.mtimeMs ? 'fresh' : 'stale';
}

function judgeDirEntries(cached: Record | null, now: DirDescriptor):
  'fresh' | 'stale' | 'unknown' {
  if (!cached) return 'stale';
  if (now.mtimeMs === null) return 'unknown';
  return now.mtimeMs === cached.mtimeMs ? 'fresh' : 'stale';
}
```

- `judgeFile` 为 `fresh` 才允许返回缓存 hash；`stale` 与 `unknown` 一律重算。
- `judgeDirEntries` 只用于"是否需要 `readdir`"，**不得**用于判定 `summary` 里的体积（见 §10）。
- 已删除的文件由 `stat` 抛 `missing`，不进入新鲜度状态。

## 10. 目录汇总与体积

目录 mtime 只能证明"子项集合没变"，证明不了"文件大小没变"（NTFS 实测：原地追写、truncate 均不更新目录 mtime）。因此：

- `summary` 默认是**缓存值**，必须带 `asOf` 与 `exact: false`；UI 显示为"截至某时"。
- `scan({ exactSize: true })`：跳过 summary 复用，逐层 `stat` 直接子项，产出 `exact: true`。
- `scan({ refresh: true })`：忽略全部缓存，完全重扫。
- 任何以 `summary` 为依据的决策（容量测算、迁移配额）必须先跑 `exactSize: true`。

## 11. 错误面

统一为 `IndexError { code, path, detail }`，`code` 固定五种：

| code | 触发 | 映射 |
|---|---|---|
| `missing` | 路径不存在 | `ENOENT` |
| `permission` | 无权限 | `EACCES` / `EPERM` / `NotAllowedError` |
| `io` | 读失败、被占用、超时 | `EIO` / `EBUSY` / `ETIMEDOUT` |
| `aborted` | 调用方取消 | `AbortError` |
| `unsupported` | 调用了本平台不支持的方法 | 无（由 `capabilities` 预判） |

失败**不得**被转换成 `unknown` 或空结果；扫描中的单项失败以 `failed` 计数上报，整体仍返回 `done`。

## 12. 版本与兼容

- `dir-index@0.2.0`：核心加 `capabilities` / `descriptor` / 三种状态；`engines` 保持 `>=18`。
- `dir-index/sqlite`：单独要求 Node ≥ 22.5，只在被 import 时才报错。
- 旧 JSON 缓存（`scan-cache/dir-index`）不迁移，直接弃用；删除不影响功能。
- `server/*` 侧：`openHashIndex` 改为 `service` 持有；`scan-jobs` 的 `summary` 读取改为走 §10 规则。

## 13. Conformance 测试清单

同一组用例必须对每个 Store 实现（json / sqlite）与每个 Source 能力组合（全能力 / 无 dirMtime / 无 ino）跑一遍：

1. 写入后读取命中，`hash` 原样返回。
2. `size` 变化 → `stale`；`mtime` 变化 → `stale`；两者都不变 → `fresh`。
3. `mtime` 为 `null` → `unknown`，且 `hash()` 返回 `computed`，不返回旧值。
4. 记录 `mtimeMs` 为 0 或非法 → 拒写，`rejected` 加一。
5. `putMany` 中途抛错 → 全部不生效。
6. 两个并发 `hash()` 同键 → 只读一次盘，第二个返回 `coalesced`。
7. 同键两订阅者，一个 abort → 另一个仍拿到结果。
8. 目录 `mtime` 变化 → 重新 `readdir`；不变 → 不 `readdir`。
9. 无 `dirMtime` 能力 → 每次都 `readdir`，结果与全量一致。
10. `exactSize: true` → 逐层 `stat`，`summary.exact === true`，数值与全量重扫一致。
11. 缓存全部删除后重跑 → 结果与首次一致（不变量 4）。
12. `close()` 后调用 → 抛 `closed`。
13. 两个 Store 实例同时写同一键 → 不产生损坏记录，读取方要么命中要么 `unknown`。
14. `byHash` 能按 hash 找回全部路径（FR-04 反查）。

## 14. 留给实现者的决定

- 分片粒度：按 `relPath` 前两段或 `sha1(relPath)` 前 2 位，目标单文件 ≤ 5k 条。
- single-flight 表与写队列的实现细节（Map + 微批 500ms / 256 条）。
- 浏览器 Source 的采样算法（首尾各 64KB）与其版本号，须随记录一起存，版本升级即作废。
- JSON 后端的 GC 触发时机（读时顺带或定时任务）。

## 15. 已定（2026-12-07）

- **UFS 采集默认 `hash: false`**：采集只产目录树与体积，hash 由发布阶段 `/api/ufs/hash` 补算。bundle 缺 hash 期间，FR-04 反查与分层页 hash 列为空，UI 需显示"待补算"。
- **容量看板接受 `asOf` 语义**：默认显示缓存值并标注时间；需要精确值时由用户触发 `exactSize: true` 重算，不做后台自动轮询。
- **Node 版本不变**：`engines` 保持 `>=18`；`node:sqlite` 只在 `dir-index/sqlite` 子路径使用，要求 Node ≥ 22.5。CI 现为 22/24，本地 22.23.2 已实测可用（带 `ExperimentalWarning`，测试脚本需 `--disable-warning=ExperimentalWarning`）。
- **核心必须避开 Node 20+ API**（如 `AbortSignal.any`、`fs.glob`），否则"支持 18"只是声明。若要真承诺 18，需在 CI 增加 18 的矩阵。
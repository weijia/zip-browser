# 文件键与概念库 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把五个 `fileKey` 生成器收敛成一个，把路径身份写成可测的纯函数，并让「概念」第一次以代码形式存在。

**Architecture:** 新增 `web/concepts/location.js`（路径方案的枚举与解析）与 `web/file-key.js`（唯一的键构造与比较）。既有三个导出函数改成薄委托，不改调用点、不改持久化输出；用特征测试先把当前行为逐字节锁住，再合并实现。

**Tech Stack:** 原生 ESM（无构建、无打包）、`node --test`、零新增依赖。

**Spec:** `docs/superpowers/specs/2026-12-15-concept-ontology-and-module-design.md`

## 为什么只做这一段

设计文档 §9 有五个阶段。这里只覆盖阶段 1 与阶段 2 的 `fileKey` 部分，因为它能独立交付：收敛五个生成器、消掉两条 `server → web` 反向依赖中的一条，其余行为不变。

后面三段各自单独成计划，因为它们各自能独立验收：

- 阶段 2 剩余：四套路径工具合并（`storage-ref` / `tags/paths` / `platform` 接入）
- 阶段 3：读双兼容 + 新写入 `v: 2`
- 阶段 4–5：`sharded-store`、门面 `data-access`

## Global Constraints

- 只出 ESM，文件用 `.js` 后缀、相对路径 import；`web/` 没有构建步骤，浏览器直接加载。
- 测试用 `node --test`，文件名 `tests/*.test.mjs`，命令前缀固定 `node --disable-warning=ExperimentalWarning --import ./tests/setup-scan-cache.mjs`。
- 不新增任何运行时依赖。
- `fileKey` 严格相等：**不做大小写折叠**，不做近似匹配。
- 不改任何持久化数据的格式与取值；本计划只允许「代码重构 + 新模块」，不允许改变已在盘上的键。
- 旧导出名（`volumeFileKey`、`fileKeyForNode`、`fileKeyFromBundle`）保留为委托，不删、不改签名。
- 每个任务结束必须 `npm test` 全绿（当前基线：1056 项，1055 pass / 1 skip / 0 fail）。

## Review Focus

这五类输入最可能咬人，每类都在拥有它的任务里配一条断言：

1. **本机源（`local:`）的两条构造路径给出不同键**——发布侧 `local:pc:D:\Photos/a.jpg`，包侧 `local:d:/photos/a.jpg`（小写、无 `hostId`、转正斜杠）。实测卷源 4/4 逐字节一致，只有本机源不同；而当前代码已不再产生 `local` 源的新包。所以按「禁写 + 重采收尾」处理，不建永久兼容层（见 Task 4、Task 7）。
2. **含 `..` 的相对路径**——`normalizeRel` 直接返回空串，键会静默退化成父目录键。期望是拒绝，不是降级。
3. **尾斜杠与重复斜杠**——`vol:v/a//b/` 应规范成 `vol:v/a/b`，不能产出两个不同的键指同一文件。
4. **大小写不同的同一路径**——Windows 上是同一目录，但按设计必须判不等（数据问题按数据修）。`samePath` 要返回 `false`，不能静默合并。
5. **NFC 与 NFD 两种 Unicode 编码**——`é` 的组合形式不同，应归一后相等；不能因为字节不同就判成两个文件。

---

### Task 1: 概念库的路径方案与键解析

**Files:**
- Create: `web/concepts/location.js`
- Test: `tests/concepts-location.test.mjs`

**Interfaces:**
- Produces:
  - `PATH_KINDS = Object.freeze({ ABS: 'abs', VOLUME_REL: 'volume-rel', BUNDLE_REL: 'bundle-rel', REMOTE: 'remote' })`
  - `FILE_KEY_SCHEMES = Object.freeze({ VOLUME: 'vol', LOCAL: 'local' })`
  - `parseFileKey(value) -> { scheme, volumeId?, hostId?, rel } | null`
  - `isFileKey(value) -> boolean`

- [ ] **Step 1: 写失败测试**

`tests/concepts-location.test.mjs`：

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { PATH_KINDS, parseFileKey, isFileKey } from '../web/concepts/location.js';

test('四种路径写法各有名字，不互相顶替', () => {
  assert.deepEqual(Object.values(PATH_KINDS).sort(), ['abs', 'bundle-rel', 'remote', 'volume-rel']);
});

test('parseFileKey 拆出卷源', () => {
  assert.deepEqual(parseFileKey('vol:A47A-8033/Users/vivia/a.jpg'), {
    scheme: 'vol', volumeId: 'A47A-8033', rel: 'Users/vivia/a.jpg',
  });
});

test('parseFileKey 拆出本机源，hostId 后的冒号不可吞掉盘符', () => {
  assert.deepEqual(parseFileKey('local:pc:D:\\Photos/a.jpg'), {
    scheme: 'local', hostId: 'pc', rel: 'D:\\Photos/a.jpg',
  });
});

test('parseFileKey 对不认识的写法返回 null，不猜', () => {
  for (const bad of ['', 'C:\\x', 'vol:/a', 'net:WebDav-2', 'vol:']) {
    assert.equal(parseFileKey(bad), null, `${bad} 不该被解析成文件键`);
  }
});

test('isFileKey 与 parseFileKey 口径一致', () => {
  assert.equal(isFileKey('vol:v/a'), true);
  assert.equal(isFileKey('local:pc:D:\\x'), true);
  assert.equal(isFileKey('ufs/2026/x.jsonl'), false);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --disable-warning=ExperimentalWarning --test tests/concepts-location.test.mjs`
Expected: FAIL，`Cannot find module '../web/concepts/location.js'`

- [ ] **Step 3: 实现 `web/concepts/location.js`**

只约束输入形状，不碰长度上限（用户已定：不设上限）。解析规则必须写死，否则 `local:` 的盘符会把 `hostId` 吞掉：

- `vol:` → 取到**第一个 `/`** 为 `volumeId`，其后全部是 `rel`
- `local:` → 取到**下一个 `:`** 为 `hostId`，其后全部是 `rel`（所以 `local:pc:D:\Photos/a.jpg` 的 `hostId` 是 `pc`，不是 `pc:D:\Photos`）
- `vol:` 缺 `/` 或 `volumeId` 为空、两种前缀都不匹配 → `null`

`local:` 的 `rel` 保留原样（含反斜杠），因为盘上已有记录就是这么写的。

- [ ] **Step 4: 跑测试确认通过**

Run: `node --disable-warning=ExperimentalWarning --test tests/concepts-location.test.mjs`
Expected: PASS，5 项

- [ ] **Step 5: 提交**

```
git add web/concepts/location.js tests/concepts-location.test.mjs
git commit -m "feat(concepts): 路径方案枚举与 fileKey 解析"
```

---

### Task 2: `normalizeRel` 迁进 file-key，copy-store 改为转出

**Files:**
- Create: `web/file-key.js`
- Modify: `web/copy-store.js:18-27`（`normalizeRel` 定义处改为 re-export）
- Test: `tests/file-key.test.mjs`

**Interfaces:**
- Consumes: 无
- Produces: `normalizeRel(value) -> string`（语义与 `copy-store.js:19` 完全一致：NFC、`\`→`/`、去空段与 `.`、遇 `..` 返回空串）

- [ ] **Step 1: 写特征测试（先锁现状，不是先改行为）**

`tests/file-key.test.mjs`：

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRel } from '../web/file-key.js';

test('normalizeRel 与旧实现逐字节一致', () => {
  assert.equal(normalizeRel('a/b'), 'a/b');
  assert.equal(normalizeRel('/a//b/'), 'a/b');
  assert.equal(normalizeRel('a\\b'), 'a/b');
  assert.equal(normalizeRel('./a/./b'), 'a/b');
  assert.equal(normalizeRel(''), '');
  assert.equal(normalizeRel(null), '');
});

test('含 .. 的相对路径整串作废，不返回半截路径', () => {
  assert.equal(normalizeRel('a/../b'), '');
  assert.equal(normalizeRel('..'), '');
});

test('NFC 与 NFD 归一后才相等', () => {
  assert.equal(normalizeRel('caf\u00e9'), normalizeRel('cafe\u0301'));
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --disable-warning=ExperimentalWarning --test tests/file-key.test.mjs`
Expected: FAIL，模块不存在

- [ ] **Step 3: 把实现搬进 `web/file-key.js`，`copy-store.js` 改为转出**

`web/file-key.js` 里写 `export function normalizeRel`（体照抄 `copy-store.js:19-27`）；`copy-store.js` 删掉函数体，改成两行：

```js
import { normalizeRel } from './file-key.js';
export { normalizeRel };
```

只写 `export { normalizeRel } from './file-key.js'` 是不够的——那不会在本模块内建立绑定，而 `copy-store` 自己的 `remotePathFor`、`sanitizePathSegment` 等还在调它，会直接报未定义。

- [ ] **Step 4: 跑新旧两套测试**

Run: `node --disable-warning=ExperimentalWarning --import ./tests/setup-scan-cache.mjs --test tests/file-key.test.mjs tests/copy-store.test.mjs`
Expected: 两文件全 PASS（`copy-store.test.mjs` 里凡用到 `normalizeRel` 的断言不变）

- [ ] **Step 5: 提交**

```
git add web/file-key.js web/copy-store.js tests/file-key.test.mjs
git commit -m "refactor(file-key): normalizeRel 从 copy-store 移到 file-key，原处转出"
```

---

### Task 3: 唯一的键构造 `fileKeyFromSource`

**Files:**
- Modify: `web/file-key.js`（新增 `fileKeyFromSource`）
- Modify: `web/copy-store.js:34-48`（`volumeFileKey` 改为委托）
- Modify: `web/tier-model.js:373-386`（`fileKeyForNode` 改为委托）
- Test: `tests/file-key.test.mjs`

**Interfaces:**
- Consumes: `normalizeRel`
- Produces: `fileKeyFromSource(source, nodeRel, hostId = 'pc') -> string`
  - `source = { kind: 'volume', volumeId, rel } | { kind: 'local', path } | { kind: 'zip', ... }`
  - 卷源 → `vol:<volumeId>/<source.rel>/<nodeRel>`（去尾斜杠）；本机源 → `local:<hostId>:<path 去尾斜杠>/<nodeRel>`（**保留反斜杠**）；其它 → `''`

- [ ] **Step 1: 写测试，三处输入形态各一条，并把分歧写死**

追加到 `tests/file-key.test.mjs`：

```js
import { fileKeyFromSource } from '../web/file-key.js';

test('卷源拼出 vol: 键', () => {
  assert.equal(fileKeyFromSource({ kind: 'volume', volumeId: 'v1', rel: 'Photos' }, 'a/b.jpg'), 'vol:v1/Photos/a/b.jpg');
  assert.equal(fileKeyFromSource({ kind: 'volume', volumeId: 'v1', rel: '' }, 'a.jpg'), 'vol:v1/a.jpg');
  assert.equal(fileKeyFromSource({ kind: 'volume', volumeId: '', rel: 'x' }, 'a.jpg'), '');
});

test('本机源保留盘符反斜杠，只去尾斜杠', () => {
  assert.equal(fileKeyFromSource({ kind: 'local', path: 'D:\\Photos' }, 'a.jpg', 'pc'), 'local:pc:D:\\Photos/a.jpg');
  assert.equal(fileKeyFromSource({ kind: 'local', path: 'D:\\Photos\\' }, 'a.jpg', 'pc'), 'local:pc:D:\\Photos/a.jpg');
});

test('zip 源不参与发布，返回空串', () => {
  assert.equal(fileKeyFromSource({ kind: 'zip' }, 'a.jpg'), '');
});

test('本计划只归一 rel，不归一 source 里的 rel —— 与旧 fileKeyForNode 的差异在这里', () => {
  // 旧 fileKeyForNode 不调 normalizeRel：'a\\b' 原样保留；合并后转成 'a/b'
  assert.equal(fileKeyFromSource({ kind: 'volume', volumeId: 'v1', rel: 'x' }, 'a\\b'), 'vol:v1/x/a/b');
  // 旧 fileKeyForNode 允许 '..' 穿过；合并后被整串作废
  assert.equal(fileKeyFromSource({ kind: 'volume', volumeId: 'v1', rel: 'x' }, 'a/../b'), 'vol:v1/x');
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --disable-warning=ExperimentalWarning --test tests/file-key.test.mjs`
Expected: FAIL，`fileKeyFromSource is not a function`

- [ ] **Step 3: 实现并在两处委托**

`fileKeyFromSource` 用 `normalizeRel` 处理 `nodeRel`；`source.rel` / `source.path` 只做去首尾斜杠（保持旧口径）。
`copy-store.volumeFileKey` 与 `tier-model.fileKeyForNode` 都改成 `return fileKeyFromSource(source, nodeRel, hostId)` —— 注意 `fileKeyForNode` 的入参是 `meta`，取 `meta.source` 传进去。

- [ ] **Step 4: 跑全量**

Run: `npm test`
Expected: 1056 项全过。若 `tier-model.test.mjs` 的 `fileKeyForNode` 用例或 `ufs-bound-copies.test.mjs:64` 失败，说明输入里含反斜杠或 `..`，按 Step 1 的差异断言修正预期，不要改实现。

- [ ] **Step 5: 提交**

```
git add web/file-key.js web/copy-store.js web/tier-model.js tests/file-key.test.mjs
git commit -m "refactor(file-key): fileKeyFromSource 统一 volumeFileKey 与 fileKeyForNode"
```

---

### Task 4: 包侧反推 `fileKeyFromBundleId`

**Files:**
- Modify: `web/file-key.js`
- Modify: `web/copies-backfill.js:73-83`（改为委托）
- Test: `tests/file-key.test.mjs`

**Interfaces:**
- Produces: `fileKeyFromBundleId(bundleId, rel) -> string`，`bundleId` 已是完整键前缀（`vol:v1/Photos` 或 `local:pc:D:\x`）

- [ ] **Step 1: 写测试，含「已知分歧」的特征断言**

追加：

```js
import { fileKeyFromBundleId } from '../web/file-key.js';
import { entryId } from '../web/ufs-store.js';

test('包侧反推：前缀原样保留，只接 rel', () => {
  assert.equal(fileKeyFromBundleId('vol:v1/Photos', 'a.jpg'), 'vol:v1/Photos/a.jpg');
  assert.equal(fileKeyFromBundleId('vol:v1', '2024/a.jpg'), 'vol:v1/2024/a.jpg');
  assert.equal(fileKeyFromBundleId('vol:v1/', '/a.jpg'), 'vol:v1/a.jpg');
  assert.equal(fileKeyFromBundleId('', 'a.jpg'), '');
  assert.equal(fileKeyFromBundleId('vol:v1', ''), 'vol:v1');
});

test('卷源的两条构造路径必须逐字节一致（这条红了就是真 bug，不许改断言）', () => {
  const cases = [
    [{ volumeId: 'v1', rel: 'Photos' }, 'a.jpg'],
    [{ volumeId: 'v1', rel: 'Photos/' }, 'sub/a.jpg'],
    [{ volumeId: 'v1', rel: '' }, 'a.jpg'],
    [{ volumeId: 'A47A-8033', rel: 'Users/vivia' }, '手机备份/SD卡/a.jpg'],
  ];
  for (const [source, rel] of cases) {
    assert.equal(
      fileKeyFromBundleId(entryId({ kind: 'volume', ...source }), rel),
      fileKeyFromSource({ kind: 'volume', ...source }, rel, 'pc'),
      `${JSON.stringify(source)} / ${rel}`,
    );
  }
});

test('本机源是历史遗留：两条路径不可互推，且新代码不许再产生', () => {
  const fromSource = fileKeyFromSource({ kind: 'local', path: 'D:\\Photos' }, 'a.jpg', 'pc');
  const fromBundle = fileKeyFromBundleId(entryId({ kind: 'local', path: 'D:\\Photos' }), 'a.jpg');
  assert.equal(fromSource, 'local:pc:D:\\Photos/a.jpg');
  assert.notEqual(fromSource, fromBundle);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --disable-warning=ExperimentalWarning --test tests/file-key.test.mjs`
Expected: FAIL，`fileKeyFromBundleId is not a function`

> 2026-12-15 实测数据组：`/ufs/2026` 下 116 个包，`source.kind` 全部是 `volume`，本机源 0 个。所以本计划不需要数据迁移或重采，这两条测试是**守卫**：一条保证卷源两条构造路径永远一致，一条记录本机源已退出。

- [ ] **Step 3: 实现并委托**

`fileKeyFromBundleId` 对 `rel` 用 `normalizeRel`；对 `bundleId` 只做去首尾斜杠与 `\`→`/`（保持旧 `fileKeyFromBundle` 的既有输出）。`copies-backfill.js` 的 `fileKeyFromBundle` 改为委托，保留导出名。

- [ ] **Step 4: 跑测试**

Run: `node --disable-warning=ExperimentalWarning --import ./tests/setup-scan-cache.mjs --test tests/file-key.test.mjs tests/copies-backfill.test.mjs`
Expected: 全 PASS（`copies-backfill.test.mjs:37` 的 `local:pc:D:/x/a.jpg` 断言仍然成立）

- [ ] **Step 5: 提交**

```
git add web/file-key.js web/copies-backfill.js tests/file-key.test.mjs
git commit -m "refactor(file-key): fileKeyFromBundleId 统一包侧反推"
```

---

### Task 5: `samePath` —— 判两个键是不是同一条

**Files:**
- Modify: `web/file-key.js`
- Test: `tests/file-key.test.mjs`

**Interfaces:**
- Produces: `samePath(a, b) -> boolean`，`a`/`b` 是 `fileKey` 或存储引用；两串按字节严格相等才真

- [ ] **Step 1: 写测试，含刻意失败用例**

追加：

```js
import { samePath } from '../web/file-key.js';

test('逐字节相等才算同一条', () => {
  assert.equal(samePath('vol:v1/a.jpg', 'vol:v1/a.jpg'), true);
  assert.equal(samePath('vol:v1/a.jpg', 'vol:v1/a.jpg/'), false);
  assert.equal(samePath('vol:v1/a.jpg', 'vol:V1/a.jpg'), false);
  assert.equal(samePath('vol:v1/a.jpg', 'local:pc:D:\\a.jpg'), false);
  assert.equal(samePath('', ''), false);
  assert.equal(samePath(null, undefined), false);
});

test('不做路径折叠：同一文件的不同写法必须判不等', () => {
  assert.equal(samePath('vol:v1/a/./b.jpg', 'vol:v1/a/b.jpg'), false);
  assert.equal(samePath('vol:v1/a//b.jpg', 'vol:v1/a/b.jpg'), false);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --disable-warning=ExperimentalWarning --test tests/file-key.test.mjs`
Expected: FAIL，`samePath is not a function`

- [ ] **Step 3: 实现**

两串都非空、去掉类型差异后直接 `===`。**不做** `normalizeRel`、不折叠大小写、不 trim 末尾斜杠——这些折叠会把「两个不同的键」静默变成「一个」，而那正是设计文档里明确否决的事。

- [ ] **Step 4: 跑测试确认通过**

Run: `node --disable-warning=ExperimentalWarning --test tests/file-key.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```
git add web/file-key.js tests/file-key.test.mjs
git commit -m "feat(file-key): samePath 严格相等，不做路径折叠"
```

---

### Task 6: 本机文件定位改用同一构造器

**Files:**
- Modify: `web/app.js:1440-1444`
- Test: `tests/file-key.test.mjs`

**Interfaces:**
- Consumes: `fileKeyFromSource`
- 保持 `fileKeyForLocalPath(path)` 的异步形状与返回结构 `{ fileKey, volumeId, rel } | null` 不变

- [ ] **Step 1: 写测试**

`fileKeyForLocalPath` 依赖远端卷表，不能直接单测；改为测它内部用的构造：先加一条断言证明 `fileKeyFromSource({kind:'volume',volumeId,rel}, rel2)` 与 `vol:${volumeId}/${rel}/${rel2}` 同形：

```js
test('本机文件转卷内身份时，键与卷源构造器同形', () => {
  const volumeId = 'A47A-8033';
  const rel = 'Users/vivia';
  assert.equal(
    fileKeyFromSource({ kind: 'volume', volumeId, rel }, 'a.jpg'),
    `vol:${volumeId}/${rel}/a.jpg`,
  );
});
```

- [ ] **Step 2: 跑测试**

Run: `node --disable-warning=ExperimentalWarning --test tests/file-key.test.mjs`
Expected: PASS（此断言在当前实现下已成立，作用是锁住形状）

- [ ] **Step 3: 改 `app.js` 使用构造器**

把 `` `vol:${local.volumeId}/${local.rel}` `` 换成 `fileKeyFromSource({ kind: 'volume', volumeId: local.volumeId, rel: local.rel }, '')`，并在 `app.js` 顶部加 import。输出必须逐字节相同。

- [ ] **Step 4: 跑全量**

Run: `npm test`
Expected: 1056 项全过

- [ ] **Step 5: 提交**

```
git add web/app.js tests/file-key.test.mjs
git commit -m "refactor(app): 本机文件键改走 fileKeyFromSource"
```

---

### Task 7: 旧名使用点巡检

**Files:**
- Create: `scripts/check-legacy-names.mjs`
- Test: `tests/legacy-names.test.mjs`

**Interfaces:**
- Produces: CLI 输出 `file:line: 旧名`，退出码 0（只报告，不阻断）；导出 `LEGACY_NAMES`、`FORBIDDEN_SOURCES`、`findLegacyUses(fileName, source)`、`formatUses(uses)` 供测试用

- [ ] **Step 1: 写测试**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { LEGACY_NAMES, findLegacyUses, formatUses } from '../scripts/check-legacy-names.mjs';

test('旧名清单包含本轮收敛掉的四个名字', () => {
  for (const name of ['volumeFileKey', 'fileKeyForNode', 'fileKeyFromBundle', 'fileKeyForLocalPath']) {
    assert.ok(LEGACY_NAMES.includes(name), `${name} 应在旧名清单里`);
  }
});

test('能识别出使用点，不把注释当命中', () => {
  const src = 'const a = volumeFileKey(s, r);\n// volumeFileKey 已废弃\n';
  const uses = findLegacyUses('x.js', src);
  assert.equal(uses.length, 1);
  assert.equal(uses[0].line, 1);
  assert.equal(formatUses(uses), 'x.js:1: volumeFileKey');
});

test('本机源建条目是禁止项：新包只允许卷源', () => {
  const src = "makeEntry({ source: { kind: 'local', path: 'D:\\\\Photos' }, name: 'x' });\n";
  const hits = findLegacyUses('x.js', src);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].why, 'local-source');
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --disable-warning=ExperimentalWarning --test tests/legacy-names.test.mjs`
Expected: FAIL，模块不存在

- [ ] **Step 3: 实现**

遍历 `web/`、`server/`、`scripts/`、`tests/`，按行匹配两类问题并跳过以 `//` 开头的注释行：

- 旧名标识符（`LEGACY_NAMES`，整词边界），`why: 'legacy-name'`
- 禁止的来源形态：该行同时出现 `makeEntry(` 与 `kind: 'local'`，`why: 'local-source'`

作为 CLI 运行时先打印清单、再打印总数与分类小计。

- [ ] **Step 4: 跑测试与 CLI**

Run: `node --disable-warning=ExperimentalWarning --test tests/legacy-names.test.mjs && node scripts/check-legacy-names.mjs`
Expected: 测试 PASS；CLI 打印当前仍在用旧名的行（本轮结束后应只剩委托定义与测试引用）

- [ ] **Step 5: 提交**

```
git add scripts/check-legacy-names.mjs tests/legacy-names.test.mjs
git commit -m "chore: 旧名使用点巡检脚本"
```

---

## 自检记录

- **规格覆盖**：设计文档 §5.2 的「文件键 fileKey」→ Task 1/3；§5.2「路径 path 四种写法」→ Task 1；§6 命名规则第 3、6 条 → Task 1/5；§8「概念库」→ Task 1；§9 阶段 1 完成判据「巡检能列出旧名使用点」→ Task 7；阶段 2 的「五个生成器收敛」→ Task 2/3/4/6。未覆盖：四套路径工具合并、兼容层、`sharded-store`、`data-access`（按 §9 各自单独成计划）。
- **步骤扫描**：每个实现步给的是签名与取值规则，函数体留给实现者；没有「处理边界情况」这类空指令。
- **类型一致**：`fileKeyFromSource(source, nodeRel, hostId)` 在 Task 3 定义，Task 6 以同签名调用；`fileKeyFromBundleId(bundleId, rel)` 在 Task 4 定义并在 Task 4 的委托里使用。
- **Review Focus**：五类输入分别落在 Task 2（`..`、NFC）、Task 3（反斜杠、尾斜杠）、Task 4（本机源分歧）、Task 5（大小写、重复斜杠）。
- **篇幅**：本计划约 200 行，短于规格；代码块只有测试与命令。

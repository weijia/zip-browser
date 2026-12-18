// 网盘「远端索引」：把副本账里属于某个网盘的记录，还原成一棵目录树。
//
// 这棵树回答的是「**我们写下去的时候**，这个网盘的远端应该长什么样」。
// 它不是远端快照：远端被手工删改、或者远端本来就有 zip-browser 之外的文件，
// 树里都看不到（与 docs/data-model-v2.md 的账本口径一致）。要判真实存在只能列远端目录。
//
// 纯函数：输入记录数组，输出模型 / HTML 字符串，Node 里能直接单测。

import { COPY_LIVE_STATUS } from './copy-store.js';
import { esc, formatBytes, when } from './tier-view.js';

/** `net:WebDav-2` / ` WebDav-2 ` → `WebDav-2`：登记名与账本里的 targetId 是同一个目标。 */
export function bareTargetId(value) {
  return String(value ?? '').trim().replace(/^net:/i, '').trim();
}

/** 远端路径按 `/` 切段；空段丢掉，`.` 忽略，`..` 原样保留（远端路径不该出现，出现了也要看得见）。 */
function segmentsOf(remotePath) {
  return String(remotePath ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part && part !== '.');
}

function dirNode(name, path) {
  return { kind: 'dir', name, path, files: 0, bytes: 0, unverified: 0, children: [], childDirs: new Map() };
}

/** 目录在前、文件在后，各自按名字（同一套比较，不依赖 locale，测试和线上排序一致）。 */
function compareNodes(a, b) {
  if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
  if (a.name < b.name) return -1;
  if (a.name > b.name) return 1;
  return 0;
}

/** 目录的份数 / 体积是含子目录的合计，自底向上加一遍。 */
function rollUp(node) {
  node.children.sort(compareNodes);
  for (const child of node.children) {
    if (child.kind !== 'dir') continue;
    rollUp(child);
    node.files += child.files;
    node.bytes += child.bytes;
    node.unverified += child.unverified;
  }
  return node;
}

/**
 * 记录 → 树。
 *
 * `records`：可以传 `copyIndex.byRemote` 的 values（每条路径一行），也可以传摊平的记录数组；
 * 同一路径多条时按 `publishedAt` 取新、同刻按「已删优先」——与 copy-store 的 `pickPathState` 同口径，
 * 否则「删掉的记录比活着的早写入」会让一条已经不在远端的路径留在树上。
 */
export function buildRemoteTree(records, { targetId } = {}) {
  const wanted = bareTargetId(targetId);
  const list = records instanceof Map ? [...records.values()] : (Array.isArray(records) ? records : []);
  const byPath = new Map();
  let entries = 0;

  for (const record of list) {
    if (!record || typeof record !== 'object') continue;
    const path = String(record.remotePath ?? '').trim();
    if (!path) continue;
    if (bareTargetId(record.targetId) !== wanted) continue;
    entries += 1;
    const key = path.replace(/\\/g, '/');
    const previous = byPath.get(key);
    if (!previous) { byPath.set(key, record); continue; }
    const before = Number(previous.publishedAt) || 0;
    const now = Number(record.publishedAt) || 0;
    if (before !== now) byPath.set(key, now > before ? record : previous);
    else if (!COPY_LIVE_STATUS.has(String(record.status || ''))) byPath.set(key, record);
  }

  const root = dirNode('', '');
  const model = {
    targetId: wanted,
    entries,
    files: 0,
    bytes: 0,
    unverified: 0,
    gone: 0,
    other: 0,
    roots: root.children,
    otherStatuses: new Map(),
  };

  const touchDir = (segments) => {
    let node = root;
    const walked = [];
    for (const segment of segments) {
      walked.push(segment);
      const path = walked.join('/');
      let next = node.childDirs.get(segment);
      if (!next) {
        next = dirNode(segment, path);
        node.childDirs.set(segment, next);
        node.children.push(next);
      }
      node = next;
    }
    return node;
  };

  for (const [path, record] of byPath) {
    const segments = segmentsOf(path);
    if (!segments.length) continue;
    const status = String(record.status || 'active');
    if (!COPY_LIVE_STATUS.has(status)) {
      // deleted / missing 是这条路径的终点；conflict 之类是「这条路径上有别的东西」。
      if (status === 'deleted' || status === 'missing') model.gone += 1;
      else {
        model.other += 1;
        model.otherStatuses.set(status, (model.otherStatuses.get(status) || 0) + 1);
      }
      continue;
    }
    const name = segments[segments.length - 1];
    const parent = touchDir(segments.slice(0, -1));
    const size = Number(record.size) || 0;
    const verifiedAt = Number(record.verifiedAt) || 0;
    const hash = String(record.contentHash || '').replace(/^sha256:/i, '').toLowerCase();
    parent.children.push({
      kind: 'file',
      name,
      path,
      size,
      hash,
      verifiedAt,
      status,
      fileKey: String(record.fileKey || ''),
    });
    parent.files += 1;
    parent.bytes += size;
    if (!verifiedAt) parent.unverified += 1;
    model.files += 1;
    model.bytes += size;
    if (!verifiedAt) model.unverified += 1;
  }

  rollUp(root);
  model.dirs = countDirs(root.children);
  return model;
}

function countDirs(nodes) {
  let total = 0;
  for (const node of nodes) {
    if (node.kind !== 'dir') continue;
    total += 1 + countDirs(node.children);
  }
  return total;
}

/**
 * 统计那一段：顶部工具栏与标题共用，别两处各算一遍。
 *
 * `emptyReason`：'no-copies' = 副本账根本还没读到；'no-entries' = 读到了，但这个网盘账上一条都没有。
 * 两种「空」在页面上必须分开说，否则「数据组没连上」会被读成「从来没往这儿传过」。
 */
export function netIndexStatsText(model, emptyReason = '') {
  if (!model?.entries) {
    if (emptyReason === 'no-copies') return '还没读到副本账';
    if (emptyReason === 'no-entries') return '账上 0 条记录';
    return '账上还没有记录';
  }
  const bits = [`${model.files} 个文件`, formatBytes(model.bytes), `${model.dirs} 个目录`];
  if (model.unverified) bits.push(`${model.unverified} 个未实核`);
  const skipped = (model.gone || 0) + (model.other || 0);
  if (skipped) bits.push(`另有 ${skipped} 条不进树`);
  return bits.join(' · ');
}

function fileHtml(node, depth) {
  const verify = node.verifiedAt
    ? `<span class="ni-verify ok" title="上次在远端核到这份的时间">实核 ${esc(when(node.verifiedAt))}</span>`
    : '<span class="ni-verify warn" title="账上记录声称传过，但还没有一次在远端核到它">未实核</span>';
  const hash = node.hash
    ? `<code class="ni-hash" title="账上记录的内容 hash">${esc(node.hash.slice(0, 8))}</code>`
    : '<span class="ni-hash miss" title="账上没有这份的 hash，无法和源比对">缺 hash</span>';
  const bound = node.status === 'skipped'
    ? '<span class="ni-bound" title="远端本来就有同内容的文件，没有重传">绑定</span>'
    : '';
  return `<div class="ni-row ni-file" data-depth="${depth}" title="${esc(node.path)}">
    <span class="icon icon-file"></span>
    <span class="ni-name">${esc(node.name)}</span>
    ${bound}
    <span class="ni-size">${esc(formatBytes(node.size))}</span>
    ${hash}
    ${verify}
  </div>`;
}

function dirHtml(node, depth) {
  // 顶层两层默认展开：先看到「年 / bundle」的形状，深处的目录点开再看。
  const open = depth <= 2 ? ' open' : '';
  const meta = `${node.files} 个文件 · ${formatBytes(node.bytes)}${node.unverified ? ` · ${node.unverified} 个未实核` : ''}`;
  return `<details class="ni-dir" data-depth="${depth}"${open}>
    <summary title="${esc(node.path)}"><span class="ni-dir-name">${esc(node.name)}</span> <span class="ni-dir-meta">${esc(meta)}</span></summary>
    <div class="ni-children">${node.children.map((child) => nodeHtml(child, depth + 1)).join('')}</div>
  </details>`;
}

function nodeHtml(node, depth) {
  return node.kind === 'dir' ? dirHtml(node, depth) : fileHtml(node, depth);
}

/**
 * 网的远端索引页：工具栏 + 说明 + 树。
 *
 * `opts.label` 登记名，`opts.backend` 后端类型，`opts.cachePath` 本地缓存目录（给了才出「本地缓存」按钮），
 * `opts.url` 登记里的根 URL（只显示，用来核对「这是哪个网盘」）。
 */
export function netIndexHtml(model, opts = {}) {
  const label = String(opts.label || model?.targetId || '网盘');
  const emptyReason = String(opts.emptyReason || '');
  const stats = netIndexStatsText(model, emptyReason);
  const typeBits = [opts.backend ? String(opts.backend) : '', opts.url ? String(opts.url) : ''].filter(Boolean);
  const cacheBtn = opts.cachePath
    ? `<button type="button" class="tv-mini" data-action="net-index-cache" data-path="${esc(opts.cachePath)}" title="这台机器上缓存下来的内容目录">本地缓存</button>`
    : '';
  const emptyNote = emptyReason === 'no-copies'
    ? '副本账还没读到：数据组还没连上。连上之后这一页会自己重画（也可以点「重新读取」）。'
    : '账上确实没有这个网盘的记录：要么还没往它上面发布过，要么那批副本记在了别的目标名下。';
  const body = !model?.entries
    ? `<div class="tier-block"><p class="tier-note">${emptyNote}</p></div>`
    : `<div class="tier-block" data-tier-block="net-index">
        <div class="ni-tree">${model.roots.map((node) => nodeHtml(node, 1)).join('')}</div>
      </div>`;
  return `<div class="stage-tools tier-tools">
      <span class="tier-tools-title">${esc(label)} · 远端索引</span>
      <span class="tier-tools-sub">${esc(stats)}</span>
      ${cacheBtn}
      <button type="button" class="tv-mini" data-action="net-index-refresh" title="重新读一遍副本账并重画这棵树">重新读取</button>
    </div>
    <div class="stage-scroll tier-scroll" id="netIndexStage">
      <div class="tier-block">
        <p class="tier-note">${typeBits.length ? `${esc(typeBits.join(' · '))} · ` : ''}按<b>副本账</b>摆出来的远端目录：2026/vol_xxx 是当年那个 bundle 在远端的位置，往下就是它的相对路径。
        只有这一层——账上写下去时的记录，不是远端实时快照：远端被人手工删了、改了，或者远端本来就有 zip-browser 之外的文件，这棵树里都看不出来。
        「实核」的那一行才是在远端真的列到过；「未实核」只是账上说传过。</p>
      </div>
      ${body}
    </div>`;
}

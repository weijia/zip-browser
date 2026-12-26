// 分层存储看板的纯渲染层：输入视图模型，输出 HTML 字符串。
// 除了 copy-store 里的路径常量与落点规则，不 import 任何浏览器状态模块，
// 这样 Node 里能直接单测，「能测的渲染」和「上线的渲染」是同一份代码。

export function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 ** 5) return `${(value / 1024 ** 5).toFixed(2)} PiB`;
  if (value >= 1024 ** 4) return `${(value / 1024 ** 4).toFixed(2)} TiB`;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GiB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(0)} KiB`;
  return `${value} B`;
}

export function when(ms) {
  if (!ms) return '—';
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

// 路径常量与写入侧共用一份，避免「页面说要写这儿、执行器写到那儿」。
// 注意必须 import 进来再用：直接 `export {} from` 不会在本模块留下局部绑定。
import { TIER_CONFIG_PATH, TIER_CONFIG_LEGACY_PATH, TIER_ROOT_DIRNAME, bundleDestSegments } from './copy-store.js';
import { freeBand, optionTagCounts, FREE_FILTERS, OPTION_SORTS } from './tier-storage.js';

export { TIER_CONFIG_PATH, TIER_CONFIG_LEGACY_PATH };

/**
 * 页面上给人看的落点：必须和 server/tier-copy.js 的 destRelFor 逐字一致。
 * bundle 段按原层级铺开（`vol_BEDE-7CA6/codes/AllBackup`），不压成一个 key——
 * 盘上看到的是一棵树，中文目录也还是中文。
 */
export function destPreview(tier, year, bundleId, rel = '') {
  const parts = [`${TIER_ROOT_DIRNAME}`, tier || '?', year || '?', ...bundleDestSegments(bundleId)];
  const rest = String(rel || '').replace(/\\/g, '/').split('/').filter(Boolean);
  return [...parts, ...rest].join('\\');
}

/** 「盘#1 · WDC...」这种物理盘标识在表格里只留短号，完整型号放 title。 */
function physicalLabel(physical) {
  return physical?.label || '';
}

/**
 * 一块存储的名字：有盘符就写盘符，没有就写「存储 <短 id>」。
 * 盘符只是这块存储在本机的一种挂法——网盘、FUSE 挂载、别的主机上都没有盘符，
 * 这时候拿卷 id 拼一个「xxxx:」出来，看起来像个坏掉的盘符，没人认得是哪块存储。
 */
function diskLabel(letter, diskId) {
  const key = String(letter || '').replace(/:$/, '').toUpperCase();
  if (key) return `${key}:`;
  const id = String(diskId || '').replace(/^vol:/, '');
  return id ? `存储 ${id.slice(0, 8)}` : '未知存储';
}

/**
 * 目标盘剩余空间的短写法：`剩 1.6 GB / 39.1 GB`。
 * 越水位加 warn 记号——页面上要能直接看出「这块盘已经不让写了」。
 */
function capacityHint({ freeBytes, sizeBytes, usedPercent, maxPercent } = {}) {
  if (freeBytes == null || sizeBytes == null) return '';
  const over = usedPercent != null && maxPercent != null && usedPercent >= maxPercent * 100;
  const text = `剩 ${formatBytes(freeBytes)} / ${formatBytes(sizeBytes)}`;
  return `<span class="tier-cap${over ? ' over' : ''}" title="${over ? `已用 ${usedPercent.toFixed(1)}%，到/超上限 ${(maxPercent * 100).toFixed(0)}%` : `已用 ${usedPercent == null ? '未知' : `${usedPercent.toFixed(1)}%`}`}">${esc(text)}</span>`;
}

function cardHtml(label, value, hint, tone = '') {
  return `<div class="tier-card${tone ? ` ${tone}` : ''}">
    <div class="tier-card-label">${esc(label)}</div>
    <div class="tier-card-value">${value}</div>
    <div class="tier-card-hint">${esc(hint)}</div>
  </div>`;
}

function missingConfigHtml(view) {
  // 没连上同步组：一个 ufs 快照、一条副本都没读到，这时候说「只缺配置」是误导。
  if (view.noGroup) {
    return `<div class="tier-block">
      <div class="tier-block-title">同步组还没连上</div>
      <p class="tier-note">这一页全部读自数据同步组（ufs 快照、ufs-tags、copies、tier 配置）。
      现在读不到任何一份，所以「缺配置」不代表真的没有配置——先点顶部<b>同步收藏</b>连上组，再回来刷新。</p>
      <p class="tier-note"><span class="tier-hint-inline">注意：新开的标签页可能还在等组就绪；原标签页连着的组不会自动共享。</span></p>
    </div>`;
  }
  return `<div class="tier-block">
    <div class="tier-block-title">还没有分层配置</div>
    <p class="tier-note">这份配置里只有两样东西：<b>每个层放在哪个卷</b>（<code>tiers[].disks</code>）和
    <b>什么文件该有几份、放哪个层</b>（<code>ruleEngine</code>）。规则部分模板里已经写好了，
    所以真正要填的只是盘位。</p>
    <p class="tier-note">配置已经搬到独立页（层位、规则、标签都在那一页改，改完写回数据同步组）。
    那一页可以一键生成草稿：取仓库模板 + 按本机盘的类型猜层位（内置盘 → Hot/Stage，外接 USB 盘 → Cold），
    写到 <code>${esc(TIER_CONFIG_PATH)}</code>，之后随便改。</p>
    <p class="tier-note"><button type="button" class="tv-mini" data-action="tier-open-config">打开分层配置</button>
    <span class="tier-hint-inline">Archive 要求异地，不会自动填——那一层留空，等你指定外置/远程盘。</span></p>
    <p class="tier-note">已经读到 ${view.bundles?.length || 0} 个 ufs 快照、${view.files?.length || 0} 个文件节点，说明数据链路是通的，只缺配置。</p>
  </div>`;
}

function cardsHtml(view) {
  const stage = view.cards.stage;
  const worst = stage.worstPercent;
  const stageValue = worst < 0 ? '—' : `${worst.toFixed(1)}%`;
  const stageHint = !stage.disks.length
    ? 'Stage 层还没登记盘'
    : stage.disks.map((disk) => `${disk.diskId.replace(/^vol:/, '')}${disk.letter ? `（${disk.letter}:）` : ''}${disk.usedPercent == null ? ' 水位未知' : ''}`).join(' · ');
  const fleet = view.cards.fleet;
  const fleetCards = fleet
    ? `${cardHtml('主机 / 盘 / 卷', `${fleet.hosts} / ${fleet.disks} / ${fleet.volumes}`, `在线卷 ${fleet.onlineVolumes}${fleet.offlineVolumes ? ` · 离线 ${fleet.offlineVolumes}` : ''}${fleet.unknownVolumes ? ` · 未知 ${fleet.unknownVolumes}` : ''}`, fleet.offlineVolumes ? 'warn' : '')}
    ${cardHtml('总容量', fleet.sizeBytes == null ? '—' : esc(formatBytes(fleet.sizeBytes)), fleet.sizeBytes == null ? '没有任何卷的容量数据' : `剩余 ${formatBytes(fleet.freeBytes)}（${((fleet.freeBytes / fleet.sizeBytes) * 100).toFixed(1)}%）${fleet.suspectVolumes ? ` · ${fleet.suspectVolumes} 卷未计入` : ''}`)}`
    : '';
  return `<div class="tier-cards" data-tier-block="cards">
    ${fleetCards}
    ${cardHtml('Stage 用水位', esc(stageValue), stageHint, worst >= stage.warnPercent ? 'warn' : '')}
    ${cardHtml('待写动作', String(view.cards.queue.total), view.cards.queue.pendingLanded ? '来自 pending 队列' : 'pending 未落地，为规则算出的差量')}
    ${cardHtml('在线盘', `${view.cards.online.online}/${view.cards.online.total}`, '已登记 tier 的盘当前挂载情况')}
    ${cardHtml('校验异常', String(view.cards.verify.anomalies), 'copies 里 conflict / missing 的记录数', view.cards.verify.anomalies ? 'warn' : '')}
    ${cardHtml('检查文件', String(view.summary.files), `${formatBytes(view.summary.bytes)} · 仅限进过 ufs 快照的文件`)}
  </div>`;
}

function hostMetaHtml(host) {
  const bits = [];
  if (host.isLocal) bits.push('本机');
  bits.push(`${host.diskCount} 盘 · ${host.volumeCount} 卷`);
  bits.push(host.sizeBytes == null
    ? '空间未知'
    : `总 ${formatBytes(host.sizeBytes)} · 剩 ${formatBytes(host.freeBytes)}`);
  if (host.spaceKnownVolumes < host.volumeCount) bits.push(`${host.volumeCount - host.spaceKnownVolumes} 个卷没有容量数据`);
  return bits.join(' · ');
}

/**
 * 一块主机上的物理盘：型号、序列号、挂载了哪些盘符、整盘容量与已用。
 * 盘这一层必须有，因为「文件要落到不同物理盘」是按盘算的，不是按卷。
 */
function diskTableHtml(host) {
  const disks = host.disks || [];
  if (!disks.length) return '';
  const rows = disks.map((disk) => {
    const over = disk.usedPercent != null && disk.usedPercent >= 90;
    const sizeText = disk.sizeBytes == null
      ? '—'
      : (disk.suspectSize
        ? `<span class="tier-suspect" title="容量 ≥1 PiB，疑似虚拟盘/占位值">${esc(formatBytes(disk.sizeBytes))} ⚠</span>`
        : esc(formatBytes(disk.sizeBytes)));
    return `<tr>
      <td class="tier-file" title="${esc(disk.diskId)}">${esc(disk.model || '未知型号')}</td>
      <td class="mono tier-col-opt">${esc(disk.serial || disk.diskId)}</td>
      <td>${(disk.letters || []).length ? esc((disk.letters || []).map((letter) => `${letter}:`).join(' ')) : '—'}</td>
      <td>${disk.online === null ? '未知' : (disk.online ? '在线' : '离线')}</td>
      <td class="num">${sizeText}</td>
      <td class="num${over ? ' tier-over' : ''}">${disk.usedPercent == null ? '—' : esc(`${disk.usedPercent.toFixed(1)}%`)}</td>
    </tr>`;
  }).join('');
  return `<div class="tier-sub-title">磁盘</div>
    <div class="tier-table-wrap"><table class="tier-table">
      <thead><tr><th>盘</th><th class="tier-col-opt">序列号</th><th>盘符</th><th>状态</th><th class="num">容量</th><th class="num">已用</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>`;
}

/**
 * 存储总览：主机 → 盘 → 卷。这一块不依赖 tier 配置，任何时候都能显示，
 * 因为「我有哪些盘、还剩多少」是事实，不是评估结果。
 */
function fleetHtml(view) {
  const fleet = view.fleet;
  if (!fleet || !(fleet.hosts || []).length) {
    return `<div class="tier-block" data-tier-block="fleet"><div class="tier-block-title">主机与磁盘</div><p class="tier-note">还没读到任何主机或磁盘：连上数据同步组后会按本机自动登记。</p></div>`;
  }
  const totals = fleet.totals || {};
  const totalLine = [
    `主机 ${totals.hosts || 0}`,
    `盘 ${totals.disks || 0}`,
    `卷 ${totals.volumes || 0}`,
    totals.sizeBytes == null ? '总容量未知' : `总 ${formatBytes(totals.sizeBytes)}`,
    totals.freeBytes == null ? '' : `剩 ${formatBytes(totals.freeBytes)}`,
    totals.offlineVolumes ? `离线 ${totals.offlineVolumes} 卷` : '',
    totals.unknownVolumes ? `状态未知 ${totals.unknownVolumes} 卷` : '',
  ].filter(Boolean).join(' · ');

  const blocks = fleet.hosts.map((host) => {
    const rows = (host.volumes || []).map((volume) => {
      const over = volume.usedPercent != null && volume.usedPercent >= 90;
      const sizeText = volume.sizeBytes == null
        ? '—'
        : (volume.suspectSize
          ? `<span class="tier-suspect" title="报出的容量 ≥1 PiB，是虚拟盘/占位值，未计入总容量">${esc(formatBytes(volume.sizeBytes))} ⚠</span>`
          : esc(formatBytes(volume.sizeBytes)));
      return `<tr>
        <td>${volume.letter ? esc(`${volume.letter}:`) : '—'}</td>
        <td class="num">${sizeText}</td>
        <td class="num">${volume.freeBytes == null ? '—' : esc(formatBytes(volume.freeBytes))}</td>
        <td class="num${over ? ' tier-over' : ''}">${volume.usedPercent == null ? '—' : esc(`${volume.usedPercent.toFixed(1)}%`)}</td>
        <td class="mono">${esc(volume.volumeId || '—')}</td>
        <td>${volume.online === null ? '未知' : (volume.online ? '在线' : '离线')}</td>
        <td class="mono tier-col-opt">${esc(volume.diskId || '—')}</td>
      </tr>`;
    }).join('');
    const table = rows
      ? `<div class="tier-sub-title">卷</div><div class="tier-table-wrap"><table class="tier-table">
          <thead><tr><th>盘符</th><th class="num">容量</th><th class="num">剩余</th><th class="num">已用</th><th>卷</th><th>状态</th><th class="tier-col-opt">所在盘</th></tr></thead>
          <tbody>${rows}</tbody>
        </table></div>`
      : '<p class="tier-note">这台主机还没有登记任何卷。</p>';
    const suspectCount = (host.volumes || []).filter((volume) => volume.suspectSize).length;
    const suspectLine = suspectCount
      ? `<div class="tier-card-hint">${suspectCount} 个卷报出的容量 ≥1 PiB（虚拟盘/占位值），已排除出总容量。</div>`
      : '';
    return `<div class="tier-block">
      <div class="tier-block-title">${esc(host.name)}${host.isLocal ? ' <span class="tier-badge">本机</span>' : ''}</div>
      <div class="tier-card-hint">${esc(hostMetaHtml(host))}</div>
      ${diskTableHtml(host)}${table}${suspectLine}
    </div>`;
  }).join('');

  return `<div class="tier-block" data-tier-block="fleet">
    <div class="tier-block-title">存储总览 <span class="tier-count">${esc(totalLine)}</span></div>
    ${blocks}
  </div>`;
}

function alertsHtml(view) {
  const rows = [];
  for (const alert of view.alerts || []) {
    rows.push(`<li class="tier-alert ${esc(alert.level)}"><b>${alert.level === 'error' ? '阻塞' : '注意'}</b> ${esc(alert.message)}</li>`);
  }
  for (const item of view.degraded || []) {
    rows.push(`<li class="tier-alert degraded"><b>降级</b> ${esc(item)}</li>`);
  }
  if (!rows.length) return '';
  return `<div class="tier-block" data-tier-block="alerts"><div class="tier-block-title">告警与降级</div><ul class="tier-alerts">${rows.join('')}</ul></div>`;
}

/**
 * 按目录搬：人按目录想事，标签也是打在目录上的，所以默认给这一层。
 *
 * 组本身是「一个目录 + 一个目标层」，但目录之间是有父子关系的：bundle 下三层目录
 * 各有一组待写，平铺成三行看不出它们是一棵树，也看不出上面那层还压着多少东西。
 * 所以这里跟明细用同一套路径键铺成树：父目录行上是整棵子树的文件数与组数，
 * 组作为叶子挂在它所属的目录下面；一个目录混了两个目标层，就是这个目录下有两个叶子。
 */
function groupsHtml(view) {
  const groups = view.groups || [];
  if (!groups.length) return '';
  const roots = groupTree(groups);
  const body = [];
  const emitGroup = (group, depth, hidden, parentKey) => {
    if (group.kind === 'spread') {
      const move = group.spreadMove || {};
      const fromLetter = String(move.fromLetter || '?').replace(/:$/, '');
      const toLetter = String(move.toLetter || '?').replace(/:$/, '');
      const title = `把 ${fromLetter}:\\${move.dirRel || ''} 复制到 ${toLetter}:，校验后删掉 ${fromLetter}: 上的旧文件（进回收站，可还原）`;
      body.push(`<tr data-parent-key="${esc(parentKey)}"${hidden ? ' hidden' : ''}>
        <td class="tier-file" title="${esc(group.sourceDir || group.path)}" style="padding-left:${8 + depth * 18}px">挪 <b>${esc(group.tier)}</b> · 同盘</td>
        <td class="num">${group.fileCount}</td>
        <td class="num">${esc(formatBytes(group.sizeBytes))}</td>
        <td class="mono">${esc(`${toLetter}:\\${String(move.dirRel || '').replace(/\//g, '\\')}`)}</td>
        <td class="mono">${esc(toLetter)}: <span class="tier-hint-inline" title="这一份现在在这块盘上，挪完就只剩一份">← ${esc(fromLetter)}:</span></td>
        <td class="tier-action"><button type="button" class="tv-mini tier-run" data-action="tier-spread-move" data-group-key="${esc(group.key)}" title="${esc(title)}">挪到 ${esc(toLetter)}:</button></td>
      </tr>`);
      return;
    }
    const title = group.executable
      ? `${group.sourceDir} → ${group.targetLetter || '?'}:\\${destPreview(group.tier, group.year, group.bundleId)}`
      : '没有可执行的文件';
    const blockedNote = group.blockedCount
      ? `<span class="tier-hint-inline">${group.blockedCount} 个不可执行，留在明细里</span>`
      : '';
    const action = group.executable
      ? `<button type="button" class="tv-mini tier-run" data-action="tier-copy-group" data-group-key="${esc(group.key)}"
        data-disk-id="${esc(group.diskId)}" data-tier="${esc(group.tier)}" title="${esc(title)}">搬这个目录</button>`
      : `<span class="tier-blocked" title="这一组没有可执行的文件">不可执行</span>`;
    const year = group.year ? ` · ${esc(group.year)}` : '';
    const targetPath = `\\${TIER_ROOT_DIRNAME}\\${group.tier}\\${group.year || '?'}`;
    body.push(`<tr data-parent-key="${esc(parentKey)}"${hidden ? ' hidden' : ''}>
      <td class="tier-file" title="${esc(group.sourceDir || group.path)}" style="padding-left:${8 + depth * 18}px">搬去 <b>${esc(group.tier)}</b>${year}${blockedNote}</td>
      <td class="num">${group.fileCount}</td>
      <td class="num">${esc(formatBytes(group.sizeBytes))}</td>
      <td class="mono">${esc(targetPath)}</td>
      <td class="mono">${group.targetLetter ? `${esc(group.targetLetter)}:` : '—'}${group.physicalDisk ? `<span class="tier-hint-inline" title="${esc(group.physicalDisk.model || '')}">${esc(physicalLabel(group.physicalDisk))}</span>` : ''}${group.samePhysicalDisk ? '<span class="tier-hint-inline" title="和已有副本在同一块物理盘上，坏了会一起丢">同盘</span>' : ''}${capacityHint({
        freeBytes: group.targetFreeBytes,
        sizeBytes: group.targetSizeBytes,
        usedPercent: group.targetUsedPercent,
        maxPercent: group.targetMaxPercent,
      })}</td>
      <td class="tier-action">${action}</td>
    </tr>`);
  };
  const emitNode = (node, depth, hidden, parentKey, bundleId, relDir) => {
    const key = parentKey ? `${parentKey}/${node.name}` : `g:${node.name}`;
    // 缺省一律收起来：这一页是「看一眼哪里不对」的，进来先看到骨架（bundle / 顶层目录），
    // 要点开才铺开细节；想一次看全就点块标题上的「全展开」。
    const hasChildren = node.children.size > 0 || node.groups.length > 0;
    const collapsed = !hidden && hasChildren;
    const full = node.name;
    const parts = String(full).split('/').filter(Boolean);
    const label = parts.length > 3 ? `…/${parts.slice(-2).join('/')}` : full;
    // 目录行是整棵子树的合计，不是「这一层自己的待写」——不然上面写着 0 个文件、
    // 下面却挂着一串组，看着就像页面算错了。
    const meta = `${node.groupCount} 组 · 可执行 ${node.execGroups} 组${node.execGroups ? `（${node.execFiles} 个文件）` : ''}${node.spreadGroups ? ` · 同盘 ${node.spreadGroups}` : ''}`;
    // 这一行自己的落点只有「层 / 年」两种可能：子树里的组全都收敛到本目录这一个路径上，
    // 不是每组各算一个落点（那会把 16 个子目录数成 16 个不同落点，纯属误导）。
    const dests = uniqueSorted(node.allGroups.map((group) => `\\${destPreview(group.tier, group.year, bundleId, relDir)}`));
    const runnable = node.allGroups.filter((group) => group.executable);
    const letters = uniqueSorted(runnable.map((group) => group.targetLetter).filter(Boolean));
    const disks = new Map();
    for (const group of runnable) {
      if (group.physicalDisk) disks.set(physicalLabel(group.physicalDisk), group.physicalDisk);
    }
    const sameDisk = runnable.filter((group) => group.samePhysicalDisk).length;
    const destCell = !dests.length
      ? '—'
      : dests.length === 1
        ? esc(dests[0])
        : `<span title="${esc(dests.join('\n'))}">${dests.length} 个不同落点（层 / 年不同）</span>`;
    const destTitle = dests.length === 1 ? dests[0] : dests.join('\n');
    const diskBits = [];
    if (letters.length) diskBits.push(letters.map((letter) => `${esc(letter)}:`).join(' / '));
    for (const disk of disks.values()) {
      diskBits.push(`<span class="tier-hint-inline" title="${esc(disk.model || '')}">${esc(physicalLabel(disk))}</span>`);
    }
    if (sameDisk) {
      diskBits.push(`<span class="tier-hint-inline" title="其中 ${sameDisk} 组和已有副本在同一块物理盘上，坏了会一起丢">同盘 ${sameDisk} 组</span>`);
    }
    // 整棵子树都落到同一块盘时，把这块盘的剩余空间也写出来；混了盘就不写，免得误读。
    const diskIds = uniqueSorted(runnable.map((group) => group.diskId));
    if (diskIds.length === 1) {
      const sample = runnable.find((group) => group.diskId === diskIds[0]);
      if (sample) {
        const hint = capacityHint({
          freeBytes: sample.targetFreeBytes,
          sizeBytes: sample.targetSizeBytes,
          usedPercent: sample.targetUsedPercent,
          maxPercent: sample.targetMaxPercent,
        });
        if (hint) diskBits.push(hint);
      }
    }
    const diskCell = diskBits.length ? diskBits.join(' ') : '—';
    // 子树里可执行的组 ≥2 才给「搬这棵子树」：只有自己一组时，叶子行上的按钮已经够了。
    // 同盘挪是另一种动作，单独一个按钮——它不改份数，只把几份分到不同物理盘上，
    // 所以按「目录这一层」给一次点就够，不必让人逐个子目录点三遍。
    const subtreePath = key.slice(2);
    const subtreeBits = [];
    if (node.execGroups >= 2) {
      subtreeBits.push(`<button type="button" class="tv-mini tier-run" data-action="tier-copy-subtree" data-subtree-path="${esc(subtreePath)}"
          title="按组串行搬这棵子树：共 ${node.execGroups} 组 / ${node.execFiles} 个文件，遇到第一组失败就停">搬这棵子树 ${node.execGroups} 组</button>`);
    }
    if (node.spreadGroups >= 2) {
      const spreadTargets = uniqueSorted(node.allGroups
        .filter((group) => group.kind === 'spread' && group.targetLetter)
        .map((group) => `${group.targetLetter}:`));
      const where = spreadTargets.length === 1 ? `到 ${spreadTargets[0]}` : '';
      subtreeBits.push(`<button type="button" class="tv-mini tier-run" data-action="tier-spread-subtree" data-subtree-path="${esc(subtreePath)}"
          title="把这棵子树里同盘的 ${node.spreadGroups} 组一起挪到同层另一块盘：逐组复制校验、写好新记录再删旧（进回收站），遇到第一组失败就停">挪这棵子树 ${node.spreadGroups} 组${esc(where)}</button>`);
    }
    const subtreeAction = subtreeBits.length
      ? subtreeBits.join(' ')
      : (node.execGroups === 1 && !node.groups.length
        ? `<span class="tier-hint-inline" title="整棵子树只有 1 个可执行组，在下面的组行上点「搬这个目录」就行">1 组 · 见下方组行</span>`
        : '');;
    body.push(`<tr class="tier-dir-row${node.isBundle ? ' tier-dir-root' : ''}" data-dir-key="${esc(key)}" data-parent-key="${esc(parentKey || '')}"${hidden ? ' hidden' : ''}>
      <td class="tier-file" title="${esc(node.name)}" style="padding-left:${8 + depth * 18}px">
        <button type="button" class="tier-dir-toggle${collapsed ? ' collapsed' : ''}" data-action="tier-dir-toggle" data-dir-key="${esc(key)}"
          data-collapsed="${collapsed ? '1' : '0'}" aria-expanded="${collapsed ? 'false' : 'true'}" title="展开 / 折叠">▾</button>
        <b>${esc(label)}</b>
        <span class="tier-dir-meta">${meta}</span>
      </td>
      <td class="num">${node.files}</td>
      <td class="num">${esc(formatBytes(node.sizeBytes))}</td>
      <td class="mono tier-dest" title="${esc(destTitle)}">${destCell}</td>
      <td class="mono">${diskCell}</td>
      <td class="tier-action">${subtreeAction}</td>
    </tr>`);
    const childHidden = hidden || collapsed;
    // 这一层目录自己的组排在最前（也就是最接近目录行），子目录再往下。
    for (const group of [...node.groups].sort((a, b) => String(a.tier).localeCompare(String(b.tier)))) {
      emitGroup(group, depth + 1, childHidden, key);
    }
    const childRel = relDir;
    for (const child of [...node.children.values()].sort(bySizeThenName)) {
      emitNode(child, depth + 1, childHidden, key, bundleId, childRel ? `${childRel}/${child.name}` : child.name);
    }
  };
  for (const root of [...roots.values()].sort(bySizeThenName)) emitNode(root, 0, false, '', String(root.name), '');
  const runnable = groups.filter((group) => group.executable).length;
  return `<div class="tier-block" data-tier-block="groups">
    <div class="tier-block-title">按目录搬 <span class="tier-count">${groups.length} 组 · 可点执行 ${runnable} · 共 ${view.queue.length} 个文件</span>
      <button type="button" class="tv-mini tier-dir-all" style="float:right" data-action="tier-dir-all" data-mode="expand" title="把这一块的目录树一次全部展开（只动 DOM，不发请求）">全展开</button></div>
    <p class="tier-note">按目录层级铺开：bundle → 子目录 → 这一层要搬的组，<b>缺省全部折叠</b>，点三角才展开。
    目录行上的「文件 / 体积」是整棵子树的合计（含不可执行文件），小字写「几组、其中几组可执行」；
    「目标路径 / 目标盘」只有子树里全部一致时才写具体值，混了层或盘就写「N 个不同落点」，具体清单在鼠标悬停。
    父目录自己就算没有待写文件，只要子目录里有，也能点这一行上的「搬这棵子树」——一次串行跑完它下面的所有组，
    遇到第一组失败就停并说清停在哪。单条「搬这个目录」只搬这一组：逐文件校验 hash、逐文件记副本账。
    一个目录里混了两个目标层，这个目录下面就会有两个叶子。</p>
    <div class="tier-table-wrap"><table class="tier-table">
      <thead><tr><th>目录与组</th><th class="num">文件</th><th class="num">体积</th><th>目标路径</th><th>目标盘</th><th class="tier-action-head">操作</th></tr></thead>
      <tbody>${body.join('')}</tbody>
    </table></div>
  </div>`;
}

/**
 * 把「目录 + 目标层」的组按<b>源目录</b>挂成一棵树：组是叶子，目录是中间节点。
 *
 * 早先的根是 bundleId，结果是「bundle 就是单个文件」的那些（apps/xxx.apk）每个
 * 各占一个根，页面上铺出十几行 apps/….apk，看不出它们本来就在同一个 apps 下面。
 * 现在根是源卷，往下按 group.sourceDir 分段，同一个 apps 自然收进一个目录节点。
 */
function groupTree(groups) {
  const roots = new Map();
  for (const group of groups) {
    const volumeId = String(group.volumeId || '（未知卷）');
    const volume = volumeId.startsWith('vol:') ? volumeId : `vol:${volumeId}`;
    if (!roots.has(volume)) roots.set(volume, { ...newGroupNode(volume), isBundle: true });
    let node = roots.get(volume);
    for (const segment of String(group.relDir || '').split('/').filter(Boolean)) {
      if (!node.children.has(segment)) node.children.set(segment, newGroupNode(segment));
      node = node.children.get(segment);
    }
    node.groups.push(group);
  }
  for (const root of roots.values()) rollupGroupNode(root);
  return roots;
}

function newGroupNode(name) {
  return { name, isBundle: false, children: new Map(), groups: [], allGroups: [], files: 0, sizeBytes: 0, groupCount: 0, execGroups: 0, execFiles: 0, spreadGroups: 0 };
}

/** 子树合计：组里的 fileCount 已经按文件算过，这里直接相加，不重复去重。 */
function rollupGroupNode(node) {
  node.allGroups = [...node.groups];
  for (const group of node.groups) {
    node.files += group.fileCount || 0;
    node.sizeBytes += Number(group.sizeBytes) || 0;
    node.groupCount += 1;
    // 同盘副本的组是「挪」，不是「再写一份」：它的按钮只在自己那一行，
    // 不能算进目录行上的「搬这棵子树 N 组」——子树执行走的是复制，两回事。
    if (group.executable && group.kind !== 'spread') {
      node.execGroups += 1;
      node.execFiles += group.executableCount || 0;
    }
    if (group.kind === 'spread') node.spreadGroups += 1;
  }
  for (const child of node.children.values()) {
    rollupGroupNode(child);
    node.files += child.files;
    node.sizeBytes += child.sizeBytes;
    node.groupCount += child.groupCount;
    node.execGroups += child.execGroups;
    node.execFiles += child.execFiles;
    node.spreadGroups += child.spreadGroups;
    node.allGroups.push(...child.allGroups);
  }
}

/** 去重后按字面排序：页面上一行写多个落点 / 多个盘符时，顺序每次都一样。 */
function uniqueSorted(values) {
  return [...new Set(values)].sort();
}

/**
 * 逐文件明细：按真实目录层级展开，不是一个目录一段平铺列表。
 *
 * 判定必须逐文件（同一目录可以混层、副本记录按 fileKey 记），但人想事和实际搬运都是
 * 按目录的，所以这里铺成 bundle → 一层目录 → 二层目录 → 文件的树；目录行上的文件数
 * 与体积是整棵子树的合计，点目录行可以折叠，只动 DOM 不发请求。
 */
function queueBodyHtml(rows) {
  const roots = new Map();
  for (const row of rows) {
    const bundleId = row.bundleId || '';
    if (!roots.has(bundleId)) roots.set(bundleId, newQueueNode(bundleId, true));
    let node = roots.get(bundleId);
    for (const segment of String(row.dir || '').split('/').filter(Boolean)) {
      if (!node.children.has(segment)) node.children.set(segment, newQueueNode(segment, false));
      node = node.children.get(segment);
    }
    node.rows.push(row);
  }

  const out = [];
  const emitFiles = (node, depth, hidden, parentKey) => {
    const sorted = [...node.rows].sort((a, b) => String(a.name).localeCompare(String(b.name))
      || String(a.to).localeCompare(String(b.to)));
    for (const row of sorted) out.push(queueRowHtml(row, { depth, hidden, parentKey }));
  };
  const emitNode = (node, depth, hidden, parentKey) => {
    // 「这一层目录是谁」用路径当身份，不用 d1/d2 这种序号：规则一改，行序和序号都会变，
    // 而路径不会。折叠状态靠它才留得住。
    const key = parentKey ? `${parentKey}/${node.name}` : String(node.name);
    // 与「按目录搬」一个口径：缺省全收起，先看骨架。1500 行一次铺满屏幕，人反而找不到自己那几行。
    const hasChildren = node.children.size > 0 || node.rows.length > 0;
    const collapsed = !hidden && hasChildren;
    out.push(dirRowHtml(node, depth, hidden, collapsed, key, parentKey));
    const childHidden = hidden || collapsed;
    emitFiles(node, depth + 1, childHidden, key);
    for (const child of [...node.children.values()].sort(bySizeThenName)) {
      emitNode(child, depth + 1, childHidden, key);
    }
  };

  for (const root of [...roots.values()].sort(bySizeThenName)) {
    rollupQueueNode(root);
    emitNode(root, 0, false, '');
  }
  return out.join('');
}

/** 别名编辑的维度顺序：固定成 ret→use→size→sec，页面上每次都一样。 */
const ALIAS_PREVIEW_ORDER = ['ret', 'use', 'size', 'sec'];

function newQueueNode(name, isBundle) {
  return { name, isBundle, children: new Map(), rows: [], fileKeys: new Set(), files: 0, sizeBytes: 0, id: '' };
}

/** 子树合计：文件数按 fileKey 去重，同一文件两份副本不会算成 2 个文件。 */
function rollupQueueNode(node) {
  for (const row of node.rows) {
    if (node.fileKeys.has(row.fileKey)) continue;
    node.fileKeys.add(row.fileKey);
    node.files += 1;
    node.sizeBytes += Number(row.size) || 0;
  }
  for (const child of node.children.values()) {
    rollupQueueNode(child);
    node.files += child.files;
    node.sizeBytes += child.sizeBytes;
  }
}

function bySizeThenName(a, b) {
  return (b.sizeBytes || 0) - (a.sizeBytes || 0) || String(a.name).localeCompare(String(b.name));
}

function dirRowHtml(node, depth, hidden, collapsed, key, parentKey) {
  // bundle 这一级就是「一个目录」，路径很长时只留尾巴，完整 id 放 title。
  const full = node.isBundle ? (String(node.name).replace(/^vol:[^/]+\//, '') || '（bundle 根目录）') : node.name;
  const parts = String(full).split('/').filter(Boolean);
  const label = parts.length > 3 ? `…/${parts.slice(-2).join('/')}` : full;
  return `<tr class="tier-dir-row${node.isBundle ? ' tier-dir-root' : ''}" data-dir-key="${esc(key)}" data-parent-key="${esc(parentKey || '')}"${hidden ? ' hidden' : ''}>
      <td colspan="8" style="padding-left:${8 + depth * 18}px">
        <button type="button" class="tier-dir-toggle${collapsed ? ' collapsed' : ''}" data-action="tier-dir-toggle" data-dir-key="${esc(key)}"
          data-collapsed="${collapsed ? '1' : '0'}" aria-expanded="${collapsed ? 'false' : 'true'}" title="展开 / 折叠">▾</button>
        <b title="${esc(node.name)}">${esc(label)}</b>
        <span class="tier-dir-meta">${node.files} 个文件 · ${esc(formatBytes(node.sizeBytes))}</span>
      </td>
    </tr>`;
}

function queueRowHtml(row, { depth = 0, hidden = false, parentKey = '' } = {}) {
  const title = row.executable
    ? `${row.sourcePath || '源路径未知'} → ${row.targetLetter || '?'}:\\${destPreview(row.to, row.year, row.bundleId, row.rel)}`
    : (row.blockers || []).join('；');
  const action = row.executable
    ? `<button type="button" class="tv-mini tier-run" data-action="tier-copy" data-file-key="${esc(row.fileKey)}" data-disk-id="${esc(row.diskId)}" data-tier="${esc(row.to)}" title="${esc(title)}">复制</button>`
    : `<span class="tier-blocked" title="${esc(title)}">不可执行</span>`;
  // 同一份规则的多个副本会各占一行，行上标「第 k/n 份」，否则「同一依据出现两次」会被当成重复。
  const slot = row.copySlots > 1 && row.copySeq ? ` · 第 ${row.copySeq}/${row.copySlots} 份` : '';
  // 文件名后面挂两个入口，省掉「这行说源不在本机，可它到底在哪」的来回找：
  //   UFS ↗  只递坐标（bundleId + bundle 内相对路径），账、标签、副本都在 UFS 树页里看；
  //   本地 ↗ 直接让资源管理器选中源文件——源路径拼得出来才有，拼不出来（卷没挂/没 rel）就不画。
  // 两个都是「看一眼」，不改任何账、不动任何文件。
  const linkBundleId = String(row.bundleId || '');
  const linkSourcePath = String(row.sourcePath || '');
  const ufsLink = linkBundleId
    ? `<button type="button" class="tier-ufs-link" data-action="tier-open-ufs" data-bundle="${esc(linkBundleId)}" data-rel="${esc(String(row.rel || ''))}" title="在 UFS 里看这份：hash、标签、active 副本份数与所在盘">UFS ↗</button>`
    : '';
  const localLink = linkSourcePath
    ? `<button type="button" class="tier-ufs-link" data-action="tier-open-dir" data-path="${esc(linkSourcePath)}" title="在本机资源管理器里选中 ${esc(linkSourcePath)}">本地 ↗</button>`
    : '';
  // 迁往那一列先正面说清源：这一份现在在本机哪个盘符上（源卷没挂就没有，不猜）。
  const sourceChip = row.sourceLetter
    ? `<span class="tier-hint-inline" title="源文件就在本机 ${esc(row.sourceLetter)}:，拦下这条的不是它">在本机 ${esc(row.sourceLetter)}:</span>`
    : '';
  // 目标盘没盘符 = 这块盘现在不在本机（没插 / 在别的机器上），行上直接写出来，
  // 否则只剩一串卷号，看着像「文件不存在本地」。
  const targetBareId = esc(String(row.diskId || '').replace(/^vol:/, ''));
  const targetCell = row.targetLetter
    ? `${esc(row.targetLetter)}:<span class="tier-hint-inline">${targetBareId}</span>`
    : `${targetBareId}${row.offlineTarget || row.targetOnline === false
      ? `<span class="tier-hint-inline" title="这块盘现在不在本机（没插或挂在别的机器上）：这一行会留在待写动作里排队，等它连上再点复制">不在本机${row.targetHostname ? `（在 ${esc(row.targetHostname)} 上）` : ''}</span>`
      : ''}`;
  // 不可执行的原因也从 hover 里拿出来一行：只靠 title 的话，人只看到「不可执行」三个字。
  const blockedWhy = row.executable
    ? ''
    : `<span class="tier-dir-sub">${esc((row.blockers || [])[0] || '')}${(row.blockers || []).length > 1 ? esc(` 等 ${row.blockers.length} 条`) : ''}</span>`;
  return `<tr data-parent-key="${esc(parentKey)}"${hidden ? ' hidden' : ''}>
      <td class="tier-file" title="${esc(row.fileKey)}" style="padding-left:${8 + depth * 18}px">${esc(row.name)}${ufsLink}${localLink}</td>
      <td class="num">${esc(formatBytes(row.size))}</td>
      <td>${esc(row.from)} → <b>${esc(row.to)}</b>${sourceChip}</td>
      <td class="mono">${targetCell}${row.samePhysicalDisk ? '<span class="tier-hint-inline" title="和已有副本在同一块物理盘上，坏了会一起丢">同盘</span>' : ''}${capacityHint({
        freeBytes: row.targetFreeBytes,
        sizeBytes: row.targetSizeBytes,
        usedPercent: row.targetUsedPercent,
        maxPercent: row.targetMaxPercent,
      })}</td>
      <td>${row.encrypted ? '加密' : '—'}</td>
      <td class="num">${row.copies == null ? '—' : row.copies}</td>
      <td class="tier-reason" title="${esc(row.reason)}">${esc(row.reason)}${esc(slot)}</td>
      <td class="tier-action">${action}${blockedWhy}</td>
    </tr>`;
}

function queueHtml(view) {
  const QUEUE_RENDER_LIMIT = 2000;
  const rows = (view.queue || []).slice(0, QUEUE_RENDER_LIMIT);
  if (!rows.length) {
    return `<div class="tier-block" data-tier-block="queue"><div class="tier-block-title">待写动作</div><p class="tier-note">${view.summary.files ? '当前布局已满足配置，没有待写动作。' : '没有可评估的文件（ufs 快照为空）。'}</p></div>`;
  }
  const body = queueBodyHtml(rows);
  const runnable = (view.queue || []).filter((row) => row.executable).length;
  return `<div class="tier-block" data-tier-block="queue">
    <div class="tier-block-title">待写动作 <span class="tier-count">${view.queue.length} 条${view.queue.length > rows.length ? `，显示前 ${rows.length}` : ''} · 可点执行 ${runnable}</span>
      <button type="button" class="tv-mini tier-dir-all" style="float:right" data-action="tier-dir-all" data-mode="expand" title="把这一块的目录树一次全部展开（只动 DOM，不发请求）">全展开</button></div>
    <p class="tier-note">逐文件明细按真实目录层级展开：bundle → 子目录 → 文件，目录行上是整棵子树的文件数与体积，
    <b>缺省全部折叠</b>，点三角展开（或点标题右上角的「全展开」）。判定仍然逐文件（同一目录可能混层），但摆法和实际搬运一致。</p>
    <div class="tier-table-wrap"><table class="tier-table">
      <thead><tr><th>文件</th><th class="num">体积</th><th>迁往</th><th>目标盘</th><th>加密</th><th class="num">已有副本</th><th>依据</th><th class="tier-action-head">操作</th></tr></thead>
      <tbody>${body}</tbody>
    </table></div>
  </div>`;
}

/**
 * 磁盘均衡：哪块盘到/超水位、还差多少、打算把哪几份搬到哪。
 *
 * 这里只出计划；执行侧走「先在新盘复制并校验、写好新记录 → 再删旧盘文件 → 写 deleted」，
 * 中途断掉最多是多一份副本，不会出现「账本说没了、其实也没有别处」。
 */
function rebalanceHtml(view) {
  const plan = view.rebalance;
  if (!plan?.over?.length) return '';
  const moves = plan.moves || [];
  const rowHtml = (disk) => {
    const own = moves.filter((move) => move.fromDiskId === disk.diskId);
    const droppable = own.filter((move) => !move.dropOnly);
    const bytes = own.reduce((sum, move) => sum + Number(move.totalBytes ?? move.size ?? 0), 0);
    const files = own.reduce((sum, move) => sum + Number(move.count ?? (move.files || []).length), 0);
    const toLetters = uniqueSorted(droppable.map((move) => move.toLetter).filter(Boolean));
    const runText = disk.letter ? `${esc(disk.letter)}:` : esc(disk.diskId);
    const tierText = disk.unassigned ? '未登记' : (disk.tier || '');
    // 没登记在任何层里的盘：它不进选盘、不进告警，也不会被再平衡碰到——必须明说，
    // 否则用户只会看到一块 95% 的盘在「卷」表里静静地躺着，不知道为什么没人管。
    if (disk.unassigned) {
      const held = Number(disk.heldFiles || 0);
      const planText = held
        ? `不属于任何层：这块盘上还压着 ${held} 份副本（${formatBytes(disk.heldBytes || 0)}），但没有任何层认领它——不会再往这里写，也不会自动搬走。先把它登记进一个层，或者直接撤掉这些副本。`
        : '不属于任何层：它不进选盘也不进再平衡，所以不会被写入；要让它参与均衡，先把它登记进一个层。';
      return `<tr>
      <td class="mono">${runText}<span class="tier-hint-inline">${esc(tierText)}</span></td>
      <td class="num">${disk.usedPercent == null ? '—' : `${disk.usedPercent.toFixed(1)}%`}</td>
      <td class="num">${disk.limitPercent == null ? '—' : `${disk.limitPercent.toFixed(0)}%`}</td>
      <td class="num">${disk.needBytes ? esc(formatBytes(disk.needBytes)) : '—'}</td>
      <td>${esc(planText)}</td>
      <td class="tier-action">${held
        ? `<button type="button" class="tv-mini" data-action="tier-drop-disk" data-disk-id="${esc(disk.diskId)}"
            title="不找新落点，直接把这 ${own.length} 个目录（${held} 份）撤掉（进回收站，并把记录标 deleted）">只撤这 ${own.length} 个目录</button>`
        : '<span class="tier-hint-inline">没有副本</span>'}</td>
    </tr>`;
    }
    const moveDirNames = droppable.map((move) => String(move.dirRel || '')).filter(Boolean);
    const planText = own.length
      ? `搬 ${own.length} 个目录（${files} 份，${formatBytes(bytes)}）→ ${toLetters.map((letter) => `${esc(letter)}:`).join(' / ')}`
        + `：${esc(moveDirNames.slice(0, 3).join('、'))}${moveDirNames.length > 3 ? ` 等 ${moveDirNames.length} 个` : ''}`
      : '这块盘上没有可搬的副本（同层没有别的盘，或别的盘也放不下）';
    return `<tr>
      <td class="mono">${runText}<span class="tier-hint-inline">${esc(disk.tier || '')}</span></td>
      <td class="num">${disk.usedPercent == null ? '—' : `${disk.usedPercent.toFixed(1)}%`}</td>
      <td class="num">${disk.limitPercent == null ? '—' : `${disk.limitPercent.toFixed(0)}%`}</td>
      <td class="num">${disk.needBytes ? esc(formatBytes(disk.needBytes)) : '—'}</td>
      <td>${esc(planText)}</td>
      <td class="tier-action">${own.length
        ? `<button type="button" class="tv-mini tier-run" data-action="tier-rebalance" data-disk-id="${esc(disk.diskId)}"
            title="按计划把 ${own.length} 个目录（${files} 份）搬到别的盘：先复制校验并记账，再删这块盘上的旧文件">搬这 ${own.length} 个目录</button>
          <button type="button" class="tv-mini" data-action="tier-drop-disk" data-disk-id="${esc(disk.diskId)}"
            title="不找新落点，直接把这 ${own.length} 个目录（${files} 份）撤掉（进回收站，并把记录标 deleted）">只撤这 ${own.length} 个目录</button>`
        : '<span class="tier-hint-inline">无可搬项</span>'}</td>
    </tr>`;
  };
  const moveRows = moves.map((move, index) => {
    const files = Array.isArray(move.files) ? move.files : [];
    const sample = files.slice(0, 3).map((file) => file.name || String(file.remotePath).split('/').pop()).join('、');
    // 只写盘符太抽象：到底动的是哪两个目录，得能照着去资源管理器里核对。
    const absOf = (letter, rel) => (letter && rel
      ? `${String(letter).replace(/:$/, '').toUpperCase()}:\\${TIER_ROOT_DIRNAME}\\${String(rel).replace(/\//g, '\\')}`
      : '');
    const fromAbs = absOf(move.fromLetter, move.dirRel);
    const toAbs = move.dropOnly ? '' : absOf(move.toLetter, move.dirRel);
    return `<tr>
      <td class="tier-file tier-dest mono" title="${esc(move.dirRel)}">${esc(move.dirRel)}</td>
      <td class="num">${files.length}</td>
      <td class="num">${esc(formatBytes(move.totalBytes ?? move.size))}</td>
      <td class="mono">${esc(diskLabel(move.fromLetter, move.fromDiskId))} → ${move.dropOnly ? '（不搬，只撤）' : esc(diskLabel(move.toLetter, move.toDiskId))}
        <span class="tier-path-mini" title="${esc(fromAbs)}">${esc(fromAbs)}</span>
        ${toAbs
          ? `<span class="tier-path-mini" title="${esc(toAbs)}">→ ${esc(toAbs)}</span>`
          : '<span class="tier-path-mini">→ 没有目标盘（这块盘没有层归属，只能撤）</span>'}</td>
      <td class="tier-reason" title="${esc(files.map((file) => file.remotePath).join('\n'))}">${esc(files.length > 3 ? `${sample} 等 ${files.length} 份` : sample)}</td>
      <td class="tier-action"><span class="tier-btn-row">
        ${move.dropOnly ? '' : `<button type="button" class="tv-mini tier-run" data-action="tier-migrate-dir"
          data-move-index="${index}" data-dir-rel="${esc(move.dirRel)}"
          title="只搬这个目录：整目录复制到 ${esc(move.toLetter)}: 并校验、记新账，再删 ${esc(move.fromLetter)}: 上的旧文件">搬这个目录</button>`}
        <button type="button" class="tv-mini" data-action="tier-drop-dir"
        data-move-index="${index}" data-dir-rel="${esc(move.dirRel)}" data-from-disk-id="${esc(move.fromDiskId)}"
        title="只撤这个目录：整个目录进回收站并把记录标 deleted，不找新落点">撤这个目录</button></span></td>
    </tr>`;
  });
  const totalBytes = plan.totalBytes || 0;
  const totalFiles = plan.totalFiles || moves.reduce((sum, move) => sum + Number(move.count ?? (move.files || []).length), 0);
  const unassignedCount = plan.over.filter((disk) => disk.unassigned).length;
  return `<div class="tier-block" data-tier-block="rebalance">
    <div class="tier-block-title">磁盘均衡 <span class="tier-count">${plan.over.length} 块盘到/超水位${unassignedCount ? `（其中 ${unassignedCount} 块没登记在任何层）` : ''}${totalBytes ? ` · 可腾 ${esc(formatBytes(totalBytes))} / ${totalFiles} 份` : ''}</span></div>
    <p class="tier-note">只统计<b>登记在层里的盘</b>加上「有水位但没登记进任何层」的盘；没登记进任何层的盘不会被写入，也不会被自动搬走，行上会写明。
    到/超水位的盘不再往新副本里写（除非同层没有更合适的盘，那时行上会标「勉强」）。
    搬的单位是<b>目录</b>：能整棵搬就整棵搬，整棵放不下才拆到子目录，同一个目录里不会只挑几个文件搬走。
    执行是「先在新盘复制并校验、写好新记录 → 再删旧文件、写 deleted」——中途断掉最多多一份，不会少；
    落点相对路径与源一致（同一个 remotePath 换块盘），所以盘上的目录形状不变。</p>
    <div class="tier-table-wrap"><table class="tier-table">
      <thead><tr><th>盘</th><th class="num">已用</th><th class="num">上限</th><th class="num">要腾</th><th>计划</th><th class="tier-action-head">操作</th></tr></thead>
      <tbody>${plan.over.map(rowHtml).join('')}</tbody>
    </table></div>
    ${moveRows.length ? `<div class="tier-table-wrap" style="margin-top:8px"><table class="tier-table">
      <thead><tr><th>要搬的目录</th><th class="num">文件数</th><th class="num">体积</th><th>从 → 到</th><th>其中几份</th><th class="tier-action-head">操作</th></tr></thead>
      <tbody>${moveRows.join('')}</tbody>
    </table></div>` : ''}
  </div>`;
}

/**
 * 副本对账：账上有、盘上未必有。
 *
 * 只干一件事：把「卷还是那块卷、父目录还在、文件确实不在」的记录标成 deleted。
 * 盘没挂载、根目录不在、父目录读不到，一律算「无法核对」——不写账。
 * 记错一条 deleted，比留着一条幽灵记录危险得多：副本数会凭空少一份。
 */
function reconcileHtml(view) {
  const rows = Array.isArray(view.reconcile?.disks) ? view.reconcile.disks : [];
  const shardRows = Array.isArray(view.shards?.superseded) ? view.shards.superseded : [];
  const shardTotal = Array.isArray(view.shards?.shards) ? view.shards.shards.length : 0;
  if (!rows.length && !shardRows.length) return '';
  const total = Number(view.reconcile.records || 0);
  const totalBytes = Number(view.reconcile.bytes || 0);
  const body = rows.map((row) => {
    const runText = row.letter ? `${esc(row.letter)}:` : esc(row.diskId);
    const tierText = row.tier || '未登记';
    const trigger = row.mounted
      ? `<button type="button" class="tv-mini tier-run" data-action="tier-reconcile-disk"
          data-disk-id="${esc(row.diskId)}" data-letter="${esc(row.letter)}"
          title="拿账上这 ${row.records} 条去 ${esc(row.letter)}: 上逐个核；只有「父目录在、文件不在」才标 deleted，盘没挂载或目录读不到一律不动账">对账这块盘</button>`
      : '<span class="tier-hint-inline">没有盘符，跳过</span>';
    return `<tr>
      <td class="mono">${runText}<span class="tier-hint-inline">${esc(tierText)}</span></td>
      <td class="num">${row.records}</td>
      <td class="num">${row.files}</td>
      <td class="num">${esc(formatBytes(row.bytes))}</td>
      <td>${row.mounted
        ? `拿账上的绝对路径去 ${esc(row.letter)}:\\${esc(TIER_ROOT_DIRNAME)}\\… 逐个核对`
        : '这块盘现在没挂载：账上的记录一条都不动，插上盘再对'}</td>
      <td class="tier-action">${trigger}</td>
    </tr>`;
  }).join('');
  const tableSection = rows.length
    ? `<div class="tier-table-wrap"><table class="tier-table">
      <thead><tr><th>盘</th><th class="num">账上记录</th><th class="num">文件数</th><th class="num">体积</th><th>怎么核</th><th class="tier-action-head">操作</th></tr></thead>
      <tbody>${body}</tbody>
    </table></div>`
    : `<p class="tier-note">账上没有落在本机盘上的副本记录（网盘副本不在这一块核对）。</p>`;
  const supersededLines = shardRows
    .map((row) => `<li class="mono">${esc(row.target)}/${esc(row.name)} · ${row.records} 条 <span class="tier-hint-inline">被 ${esc(row.supersededBy.split('/').pop())} 取代</span></li>`)
    .join('');
  const supersededSection = shardRows.length
    ? `<p class="tier-note">另有 <b>${shardRows.length}</b> 片账整片被后来的分片取代（共 ${shardTotal} 片）：同一 id 在更新的片里都有，
      保留它们不会让份数变多，只会让「账上多少条」虚高、把陈年目录一直挂着。</p>
    <ul class="tier-note mono">${supersededLines}</ul>
    <p class="tier-note"><button type="button" class="tv-mini tier-run" data-action="tier-prune-shards"
      data-count="${shardRows.length}" data-total="${shardTotal}"
      title="普通文件删除：数据同步组自己会写墓碑并同步出去；这几片里每条记录都能在更新的分片里找到同 id 的那条，删掉不改变任何结论">清理这 ${shardRows.length} 片旧账</button></p>`
    : '';
  return `<div class="tier-block" data-tier-block="reconcile">
    <div class="tier-block-title">副本对账 <span class="tier-count">账上 ${total} 条 active · ${esc(formatBytes(totalBytes))} · ${rows.length} 块盘 · ${shardTotal} 片账</span></div>
    <p class="tier-note">账本只认<b>盘上的事实</b>：文件被你在资源管理器里删掉、目录被整体移走之后，记录还会一直是 active，副本数就会虚高。
    对账只做一件事——<b>卷还是那块卷、父目录还在、文件确实不在</b>，才把这条记录标 deleted（只改账，不删文件、不复制）。
    盘没挂载、<span class="mono">\\${esc(TIER_ROOT_DIRNAME)}</span> 根不在，整盘跳过；父目录列不出来时还要从根往下逐级确认——
    <b>路径确实不存在</b>（某一级父目录里没这个名字）才算文件不在，只是读不进去（权限）的一条都不动：宁可漏判，也不能把「盘没插」当成「文件没了」。</p>
    ${tableSection}
    ${supersededSection}
  </div>`;
}

/**
 * 冗余副本：某一层上的份数超过了规则要求的份数，多出来的那些可以撤。
 *
 * 只列<b>核对过确实在盘上</b>的那些；账上有、盘上没有的标「幽灵」，归副本对账去处理，
 * 这里不给按钮——对着一条假记录点「撤」，撤的是空气。
 * 原版（源盘上那一份）永远不在这一块里：它算份额，但不进可撤集合。
 */
/**
 * 「还有哪一层欠着」的短句。capped 行最需要的就是这一句：告诉人这份该挪去哪，
 * 而不是只说「不能撤」。拿不到具体层名时退成一句笼统的话，不能空着。
 */
function cappedToText(map) {
  const parts = [...(map instanceof Map ? map.entries() : [])]
    .filter(([, missing]) => Number(missing) > 0)
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    .map(([tier, missing]) => `${esc(tier)} 还欠 ${Number(missing)} 份`);
  return parts.length ? parts.join('、') : '别的层还欠着';
}

export function redundancyHtml(view) {
  const plan = view.redundancy;
  if (!plan) return '';
  const rows = Array.isArray(plan.rows) ? plan.rows : [];
  const held = Array.isArray(plan.held) ? plan.held : [];
  const spread = Array.isArray(plan.spread) ? plan.spread : [];
  const offTierCopies = Number(plan.offTier?.copies) || 0;
  if (!rows.length && !held.length && !offTierCopies && !spread.length) return '';

  // 按「目录 + 层」收行：判定单位是文件，动手的单位是目录里那几份。
  const buckets = new Map();
  for (const row of rows) {
    const key = `${row.sourceVolumeId}\u0000${row.bundleId}\u0000${row.year}\u0000${row.dir}\u0000${row.tier}`;
    if (!buckets.has(key)) {
      buckets.set(key, {
        key,
        dir: row.dir,
        label: row.dirLabel || row.dir || '(bundle 根)',
        fullPath: [row.bundleRel, row.dir].filter(Boolean).join('/'),
        tier: row.tier,
        want: row.want,
        have: row.have,
        surplus: 0,
        droppable: 0,
        capped: 0,
        cappedTo: new Map(),
        bytes: 0,
        stale: 0,
        thin: false,
        drops: [],
      });
    }
    const bucket = buckets.get(key);
    bucket.surplus += row.surplus;
    bucket.droppable += row.droppable;
    bucket.capped += Number(row.capped) || 0;
    bucket.stale += row.stale;
    bucket.thin = bucket.thin || row.thin === true;
    for (const want of row.cappedTo || []) {
      const tier = String(want?.tier || '');
      if (!tier) continue;
      bucket.cappedTo.set(tier, (bucket.cappedTo.get(tier) || 0) + Number(want.missing || 0));
    }
    for (const item of row.drop || []) {
      bucket.bytes += Number(item.size || 0);
      bucket.drops.push(item);
    }
  }

  const body = [...buckets.values()].map((bucket) => {
    const label = bucket.label || '(bundle 根)';
    const hover = bucket.fullPath ? `${bucket.fullPath}（bundle 内相对路径）` : label;
    const places = uniqueSorted(bucket.drops.map((item) => item.letter).filter(Boolean));
    const pathHint = bucket.drops.slice(0, 2).map((item) => `${item.letter ? `${item.letter}:` : item.diskId}\\${String(item.remotePath).replace(/\//g, '\\')}`).join('\n');
    const note = bucket.thin
      ? `<span class="tier-blocked" title="份数够了，但几份挤在同一块物理盘上，坏了会一起丢——这时撤只会更薄">同盘，先别撤</span>`
      : bucket.capped
        ? `<span class="tier-blocked" title="这一层的超额里有一部分得留着挪去还欠着的那层：撤完的总份数不能低于规则要求的份数">${bucket.droppable
          ? `另有 ${bucket.capped} 份得留着挪过去`
          : `${cappedToText(bucket.cappedTo)}，多出来的 ${bucket.capped} 份该挪过去——撤了就低于规则要的总份数`}</span>`
        : bucket.droppable
          ? (bucket.stale ? `<span class="tier-hint-inline" title="账上还有 ${bucket.stale} 份，盘上没有——撤之前先对账，别把账面的份数当成手里的备份">另有 ${bucket.stale} 份只在账上</span>` : '')
          : bucket.stale
            ? `<span class="tier-hint-inline" title="账上还有 ${bucket.stale} 份，盘上没有——先对账，别按账面撤">账上多 ${bucket.stale} 份（盘上没有）</span>`
            : '';
    // 「撤这份」：每份可撤的副本给一个按钮，四个字段够拼出一条 copy record。
    // 缺 fileKey / 盘 / 路径的老数据不出按钮——宁可不给，也不让点下去才报「缺字段」。
    const dropButtons = (bucket.droppable > 0 ? bucket.drops : [])
      .filter((item) => item.fileKey && item.remotePath && item.diskId && item.letter)
      .map((item) => {
        const abs = `${item.letter}:\\${String(item.remotePath).replace(/\//g, '\\')}`;
        return `<button type="button" class="tier-act" data-action="tier-drop-copy" data-file-key="${esc(item.fileKey)}" data-target-id="${esc(item.diskId)}" data-remote-path="${esc(item.remotePath)}" data-letter="${esc(item.letter)}" data-size="${Number(item.size) || 0}" data-content-hash="${esc(item.contentHash || '')}" title="把 ${esc(abs)} 送进回收站（可还原），账上这一条标 deleted">撤 ${esc(item.letter)}: 这份</button>`;
      })
      .join('');
    return `<tr>
      <td class="tier-file" title="${esc(hover)}">${esc(label)}<span class="tier-dir-sub">${bucket.tier} · 要求 ${bucket.want} 份，实际 ${bucket.have} 份</span></td>
      <td class="num">${bucket.surplus}</td>
      <td class="num">${bucket.droppable || '—'}</td>
      <td class="num">${bucket.bytes ? esc(formatBytes(bucket.bytes)) : '—'}</td>
      <td class="mono">${places.length ? places.map((letter) => `${esc(letter)}:`).join(' / ') : '—'}${pathHint
        ? `
        <span class="tier-path-mini" title="${esc(pathHint)}">${esc(pathHint.split('\n')[0] || '')}</span>`
        : ''}${dropButtons}</td>
      <td class="tier-reason">${note || '—'}</td>
    </tr>`;
  }).join('');

  const heldBy = { sourceOnly: [], stale: [], capped: [], ledger: [], other: [] };
  for (const row of held) {
    const key = row.heldReason === 'source-only' ? 'sourceOnly'
      : row.heldReason === 'stale' ? 'stale'
        : row.heldReason === 'capped' ? 'capped'
          : row.heldReason === 'ledger' ? 'ledger' : 'other';
    heldBy[key].push(row);
  }
  const tiersOf = (list) => uniqueSorted(list.map((row) => row.tier)).map((tier) => esc(tier)).join('、');
  const heldParts = [];
  if (heldBy.sourceOnly.length) {
    heldParts.push(`${heldBy.sourceOnly.length} 条只有原版落在 ${tiersOf(heldBy.sourceOnly)}（规则不要求这一层，原版撤不得）`);
  }
  if (heldBy.capped.length) {
    heldParts.push(`${heldBy.capped.length} 条超额得留着挪去别的层（撤了就不够规则要的总份数）`);
  }
  if (heldBy.stale.length) {
    heldParts.push(`${heldBy.stale.length} 条账上有、盘上没核到（先去对账）`);
  }
  if (heldBy.ledger.length) {
    heldParts.push(`${heldBy.ledger.length} 条多出来的那份在网盘上（账上有、核不到实物，只算份数，不提供删除）`);
  }
  if (heldBy.other.length) {
    heldParts.push(`${heldBy.other.length} 条别的原因撤不了`);
  }
  const heldText = heldParts.length ? `另有 ${heldParts.join('；')}。` : '';
  // 层外副本：账上有、但它们的盘没登记层——份数判定根本看不见它们。
  // 分两句说：「有盘符没登记层」是配置缺口（勾一下盘就回来），「没有盘符」是网盘目标
  // （本来就没有盘符，永远不进份数判定）。合成一个数字，等于把该修的和修不了的说成一件事。
  const offTierDisks = Array.isArray(plan.offTier?.disks) ? plan.offTier.disks : [];
  const mappedCopies = Number(plan.offTier?.mappedCopies) || 0;
  const unmappedCopies = Number(plan.offTier?.unmappedCopies) || 0;
  // 旧数据没有拆分字段时退回总量，别把整句吞掉。
  const legacyCopies = mappedCopies || unmappedCopies ? 0 : offTierCopies;
  const mappedText = mappedCopies && offTierDisks.length
    ? `另有 <b>${mappedCopies} 份副本</b>（${esc(formatBytes(Number(plan.offTier?.mappedBytes) || 0))}）落在 ${offTierDisks.map((letter) => `${esc(letter)}:`).join('、')}——这几块盘<b>有盘符、但没登记进任何层</b>，所以算不进份数；把它们勾进对应层，这些副本立刻参与判定。`
    : '';
  const unmappedText = unmappedCopies
    ? `另有 <b>${unmappedCopies} 份副本</b>（${esc(formatBytes(Number(plan.offTier?.unmappedBytes) || 0))}）写的是网盘目标，而那块网盘<b>没登记进任何层</b>——把它们勾进对应层，这些副本就能算份数（网盘核不到实物，只算数、不给删除）。`
    : '';
  const offTierText = legacyCopies
    ? `另有 <b>${legacyCopies} 份副本</b>（${esc(formatBytes(Number(plan.offTier?.bytes) || 0))}）落在没有登记层的盘上，不参与份数判定。`
    : '';
  const surplusCopies = Number(plan.surplusCopies) || 0;
  const cappedCopies = Number(plan.cappedCopies) || 0;

  // 同盘副本：份数够了，但几份落在同一块物理盘上。它不是冗余（撤了份数就不够），
  // 也不是待写差量（份数不用补）——单独一小节，只说「挪到同层的另一块盘」。
  const spreadBuckets = new Map();
  for (const row of spread) {
    const key = `${row.sourceVolumeId}\u0000${row.bundleId}\u0000${row.dir}\u0000${row.tier}`;
    if (!spreadBuckets.has(key)) {
      spreadBuckets.set(key, {
        label: row.dirLabel || row.dir || '(bundle 根)',
        fullPath: [row.bundleRel, row.dir].filter(Boolean).join('/'),
        tier: row.tier,
        want: row.want,
        have: row.have,
        disks: new Set(),
        targets: new Set(),
        move: 0,
      });
    }
    const bucket = spreadBuckets.get(key);
    for (const letter of row.disks || []) if (letter) bucket.disks.add(letter);
    for (const target of row.targets || []) if (target?.letter) bucket.targets.add(target.letter);
    bucket.move += (row.move || []).length;
  }
  const spreadBody = [...spreadBuckets.values()].map((bucket) => {
    const places = uniqueSorted([...bucket.disks]).map((letter) => `${esc(letter)}:`).join(' / ') || '—';
    const targets = uniqueSorted([...bucket.targets]).map((letter) => `${esc(letter)}:`).join(' / ') || '—';
    const targetList = uniqueSorted([...bucket.targets]).map((letter) => `${esc(letter)}:`).join('、');
    return `<tr>
      <td class="tier-file" title="${esc(bucket.fullPath || bucket.label)}">${esc(bucket.label)}<span class="tier-dir-sub">${esc(bucket.tier)} · 要求 ${bucket.want} 份，实际 ${bucket.have} 份</span></td>
      <td class="num">${bucket.have}</td>
      <td class="mono">${places}</td>
      <td class="mono">${targets}</td>
      <td class="tier-reason tier-reason-wrap"><span class="tier-blocked" title="份数够了，但这几份在同一块物理盘上：不同盘符不等于不同硬盘，盘坏一次两份一起丢">这 ${bucket.have} 份都在<b>同一块物理盘</b>上，盘坏一次一起丢；可挪到 ${targetList || '同层另一块盘'}——动作在上面<b>「按目录搬」</b>里那个目录行，点「挪到 X:」先挪一份</span></td>
    </tr>`;
  }).join('');

  // 标题只说这一块真有的东西：没有冗余行就别写「0 个目录 · 超额 0 份」，
  // 那会和后面「3 个目录同盘」读起来像两件事互相打脸。
  // 同盘副本是另一件事（份数够、只是没散开），单独成块——挂在「冗余副本」名下时，
  // 那行「3 个目录同盘」会被读成「冗余里有 3 个目录」，而板上一行冗余都没有。
  const titleCount = buckets.size
    ? `${buckets.size} 个目录 · 超额 ${surplusCopies} 份 · 可撤 ${plan.droppableCopies || 0} 份${cappedCopies ? ` · 其中 ${cappedCopies} 份该挪不该撤` : ''}`
    : '没有超额';
  const hasRedundancyBody = buckets.size > 0;
  const hasNotes = Boolean(heldText || mappedText || unmappedText || offTierText);

  const redundancyBlock = hasRedundancyBody || hasNotes
    ? `<div class="tier-block" data-tier-block="redundancy">
    <div class="tier-block-title">冗余副本 <span class="tier-count">${titleCount}</span></div>
    ${hasRedundancyBody ? `<p class="tier-note">份数<b>按层算</b>：某一层比规则要求多出来的才算冗余，别的层缺的那份不会被这里多的抵掉；
    但撤多少还要<b>看总账</b>——撤完的副本份数不能低于规则要求的总份数，别的层还欠着时，超出来的那几份得留着挪过去，先不删。
    只列<b>核对过确实在盘上</b>的那几份；源盘上的原版算份额，但永远不进可撤集合。
    点「撤 X: 这份」把那份送进回收站（可还原），再把账上这条标 deleted——份数正好落到规则要求。</p>` : ''}
    ${body ? `<div class="tier-table-wrap"><table class="tier-table">
      <thead><tr><th>目录</th><th class="num">超额</th><th class="num">可撤</th><th class="num">可释放</th><th>撤哪块盘</th><th>注</th></tr></thead>
      <tbody>${body}</tbody>
    </table></div>` : ''}
    ${heldText ? `<p class="tier-note">${heldText}</p>` : ''}
    ${Array.isArray(plan.retire) && plan.retire.length ? `<p class="tier-note">另有 <b>${plan.retire.filter((row) => row.hashOk).length} 个文件</b>的原版落在规则不要的层（要求层已达标），去下面<b>「原版该退役」</b>把源盘那份退役掉。</p>` : ''}
    ${mappedText ? `<p class="tier-note tier-warn">${mappedText}</p>` : ''}
    ${unmappedText ? `<p class="tier-note">${unmappedText}</p>` : ''}
    ${offTierText ? `<p class="tier-note tier-warn">${offTierText}</p>` : ''}
  </div>`
    : '';

  // 原版该退役是独立一块（`retireHtml`）：这里只留一句指路，别让「没有超额」读成
  // 「源盘上那些错层的原版也一起没问题」。

  const spreadBlock = spreadBody
    ? `<div class="tier-block" data-tier-block="spread">
    <div class="tier-block-title">同盘副本 <span class="tier-count">${spreadBuckets.size} 个目录同盘 · ${Number(plan.spreadCopies) || 0} 份该挪</span></div>
    <p class="tier-note">份数够了不等于隔离够了：<b>不同盘符不等于不同硬盘</b>。这一块列的目录份数已经达标，但几份落在<b>同一块物理盘</b>上——那块盘坏一次就一起丢。
    这里的动作是<b>挪</b>：把其中一份挪到同层另一块盘，不是撤；撤了份数就不够规则要求。只做判断，搬不搬由你定。</p>
    <div class="tier-table-wrap"><table class="tier-table">
      <thead><tr><th>目录</th><th class="num">份数</th><th>都在</th><th>可挪到</th><th>注</th></tr></thead>
      <tbody>${spreadBody}</tbody>
    </table></div>
  </div>`
    : '';

  return redundancyBlock + spreadBlock;
}

/**
 * 退役区的账：候选有多少、各自卡在哪一头、能点的有几个。
 *
 * 摘要页和独立页都从这里取数，避免两处各算一遍、算出两个数字。
 */
function retireStats(view) {
  const plan = view?.redundancy || {};
  const rows = Array.isArray(plan.retire) ? plan.retire : [];
  const blockedRows = Array.isArray(plan.retireBlocked) ? plan.retireBlocked : [];
  const ready = rows.filter((row) => row.retirable === true || (row.retirable == null && row.hashOk));
  // 只统计「退不了的那些」：能退的行本来就该走按钮，混进「卡在哪一头」会把数字说糊。
  const readySet = new Set(ready);
  const blocked = { noHash: 0, ghost: 0, unchecked: 0 };
  for (const row of rows) {
    if (readySet.has(row)) continue;
    const state = String(row.sourceState || '');
    if (row.hashOk === false) blocked.noHash += 1;
    else if (state === 'ghost') blocked.ghost += 1;
    else blocked.unchecked += 1;
  }
  // 能退、但副本只在账上（这一轮没一份实核到）：这不是阻塞，只是要让人知道证据层级。
  const ledgerOnly = ready.filter((row) => row.copyLedgerOnly === true
    || (row.copyLedgerOnly == null && (row.copies || []).length > 0 && (row.copies || []).every((copy) => copy.verified !== true))).length;
  return { plan, rows, blockedRows, ready, blocked, ledgerOnly, bytes: Number(plan.retireBytes) || 0 };
}

/** 一层层数拼成一句话：「3 源盘上已没有 · 12 还没核过 · 1 缺 hash」。 */
function retireBlockedText(blocked) {
  const parts = [];
  if (blocked.ghost) parts.push(`${blocked.ghost} 个源盘上已没有`);
  if (blocked.unchecked) parts.push(`${blocked.unchecked} 个还没核过`);
  if (blocked.noHash) parts.push(`${blocked.noHash} 个缺 hash`);
  return parts.join(' · ');
}

/**
 * 分层页上只放摘要：明细（常是七八千行）搬到独立页，首屏不再为它排版。
 *
 * 挪走的直接收益是首屏少渲染整张退役表；摘要留着，是为了还能一眼看到
 * 「有多少个、卡在哪一头」，而不是把这块彻底藏起来。
 */
export function retireSummaryHtml(view) {
  const { rows, blockedRows, ready, blocked, ledgerOnly, bytes } = retireStats(view);
  if (!rows.length && !blockedRows.length) return '';
  const detail = retireBlockedText(blocked);
  return `<div class="tier-block" data-tier-block="retire">
    <div class="tier-block-title">原版该退役 <span class="tier-count">${ready.length} 个可退役${detail ? ` · ${esc(detail)}` : ''}${blockedRows.length ? ` · 另有 ${blockedRows.length} 个没进列表` : ''}${ready.length ? ` · ${esc(formatBytes(bytes))}` : ''}${ledgerOnly ? ` · ${ledgerOnly === ready.length ? '副本都只在账上' : `其中 ${ledgerOnly} 个副本只在账上`}` : ''}</span></div>
    <p class="tier-note">明细在单独页面：<button type="button" class="tv-mini" data-action="tier-open-retire" title="打开「原版退役」：每行的账上副本、落在哪块盘、哪些副本还没实核、以及退役按钮">打开「原版退役」</button>
    <span class="tier-dir-sub">这一步只把源文件送进回收站（可还原），不搬、不复制、不改副本记录。</span></p>
  </div>`;
}

/**
 * 退役页的块内容（不含工具栏与外层滚动容器）：补画时只换这一段。
 */
export function retirePageBodyHtml(view) {
  return view?.missingConfig
    ? missingConfigHtml(view)
    : `${retireHtml(view) || `<div class="tier-block"><p class="tier-note">现在没有该退役的原版：规则要的层上份数都还没凑够，或者原版所在层本身就是规则要的。</p></div>`}
      ${retireNotesHtml(view)}`;
}

/**
 * 退役页工具栏的副标题：候选 / 可退 / 副本只在账上 / 没进列表。
 *
 * 整页渲染和补画共用这一处，否则补画完正文已经是「7,887 可退」、工具栏还停在
 * 首屏那版「0 个可退」，两个数字并排挂着反而更难判断。
 */
export function retireToolsSubHtml(view) {
  const { rows, blockedRows, ready, ledgerOnly } = retireStats(view);
  return `${view?.missingConfig ? '缺配置' : `评估于 ${esc(when(view?.generatedAt))}`}${rows.length ? ` · ${rows.length} 个候选` : ''}${ready.length ? ` · ${ready.length} 个可退役` : ''}${ledgerOnly ? ` · ${ledgerOnly === ready.length ? '副本都只在账上' : `其中 ${ledgerOnly} 个副本只在账上`}` : ''}${blockedRows.length ? ` · ${blockedRows.length} 个没进列表` : ''}`;
}

/**
 * 「原版退役」独立页：工具栏 + 退役块 + 与核对有关的降级提示。
 *
 * 只读：这里不发任何写请求，按钮的写操作仍走 tier-actions 的退役流程。
 */
export function retirePageHtml(view) {
  return `<div class="stage-tools tier-tools">
      <span class="tier-tools-title">原版退役</span>
      <span class="tier-tools-sub">${retireToolsSubHtml(view)}</span>
      <button type="button" class="tv-mini" data-action="tier-open-tier" title="回到分层存储看板">分层存储</button>
      <button type="button" class="tv-mini" data-action="tier-refresh">重新评估</button>
    </div>
    <div class="stage-scroll tier-scroll" id="retireStage">${retirePageBodyHtml(view)}</div>`;
}

/** 只挑与「核源盘 / 核副本」有关的降级语：别的告警在分层页看就够。 */
export function retireNotesHtml(view) {
  const lines = (Array.isArray(view?.degraded) ? view.degraded : [])
    .filter((line) => /核对|盘符|退役/.test(String(line)));
  if (!lines.length) return '';
  const ctx = volumeRefContext(view?.hostInfo, view?.volumeHints);
  return `<div class="tier-block" data-tier-block="retire-notes">
    <div class="tier-block-title">核对状态 <span class="tier-count">${lines.length} 条</span></div>
    <ul>${lines.map((line) => `<li>${degradeLineHtml(line, ctx)}</li>`).join('')}</ul>
  </div>`;
}

/**
 * 「卷号 → 盘符 / 盘号 / SN / 主机」的对照表。
 *
 * 两个来源，优先级从高到低：
 * 1. `hints`：主机磁盘归并文档里的卷级记录（盘符、遥测主机、SN）——没挂在这台机器上的盘，
 *    只有这里还留着上一次遥测看到的样子；
 * 2. `hostInfo`：`volumes` 是「盘符 → 卷」（只含此刻挂着的盘），`physicalDisks` 给出盘号与 SN。
 */
function volumeRefContext(hostInfo, hints) {
  const volumes = hostInfo?.volumes && typeof hostInfo.volumes === 'object' ? hostInfo.volumes : {};
  const byVolume = new Map();
  const byLetter = new Map();
  for (const [letter, volumeId] of Object.entries(volumes)) {
    if (!volumeId) continue;
    byVolume.set(String(volumeId).toLowerCase(), String(letter).toUpperCase());
    byLetter.set(String(letter).toUpperCase(), String(volumeId));
  }
  const disks = hostInfo?.physicalDisks && typeof hostInfo.physicalDisks === 'object' ? hostInfo.physicalDisks : {};
  const physOf = new Map();
  for (const [index, disk] of Object.entries(disks)) {
    if (!disk || typeof disk !== 'object') continue;
    const label = `盘#${String(disk.diskNumber ?? index)}`;
    const serial = String(disk.serial || '').trim();
    for (const volumeId of Array.isArray(disk.volumeIds) ? disk.volumeIds : []) {
      if (volumeId) physOf.set(String(volumeId).toLowerCase(), { label, serial });
    }
  }
  const hintOf = hints && typeof hints === 'object' ? hints : {};
  return { byVolume, byLetter, physOf, hintOf };
}

/** 一个卷引用：能点进卷页，后面补上「盘符 · 盘#N · SN · 主机」——能查到多少补多少。 */
function volumeRefHtml(volumeId, raw, ctx) {
  const key = String(volumeId).toLowerCase();
  const hint = ctx.hintOf[key] || ctx.hintOf[`vol:${key}`] || null;
  const mountedLetter = ctx.byVolume.get(key) ? `${ctx.byVolume.get(key)}:` : '';
  // 归并文档里的盘符是「上次遥测看到的样子」，此刻可能没挂上来——写「文档记 G:」，
  // 免得和同一句里的「当前没有盘符」看起来自相矛盾。
  const letterText = hint?.letter ? `文档记 ${hint.letter}` : mountedLetter;
  const phys = ctx.physOf.get(key) || null;
  const serial = String(hint?.serial || phys?.serial || '').trim();
  const host = String(hint?.host || '').trim();
  // 原文已经是盘符（`G:`）时就不用再补一遍盘符，只补盘号与 SN。
  const showLetter = !/^[A-Z]:$/.test(raw);
  const extra = [showLetter ? letterText : '', phys?.label || '', serial ? `SN ${serial}` : '', host ? `主机 ${host}` : '']
    .filter(Boolean).join(' · ');
  const title = `在磁盘管理里打开卷 ${volumeId}${extra ? `（${extra}）` : ''}`;
  return `<button type="button" class="tier-vol-ref" data-action="open-volume" data-volume="${esc(volumeId)}" title="${esc(title)}">${esc(raw)}</button>${extra ? `<span class="tier-vol-ref-sub">（${esc(extra)}）</span>` : ''}`;
}

/**
 * 把一行降级语里的卷引用变成按钮。
 *
 * 「核对状态」里最常见的一句是「vol:A47A-8033 当前没有盘符，账上 8301 份副本无法核对」：
 * 只给卷号，看不出是哪块盘，也没法直接跳过去看。这里让 `vol:XXXX` 和盘符 `G:` 都能点，
 * 并在后面补上能查到的盘符 / 盘号 / SN。
 */
function degradeLineHtml(line, ctx) {
  const text = String(line == null ? '' : line);
  const out = [];
  let last = 0;
  // 卷号（vol:…）或盘符（单个大写字母 + 冒号，后面不跟路径分隔符，免得把 C:\ 也算进来）。
  const re = /vol:[0-9A-Za-z-]{2,}|(?<![0-9A-Za-z])[A-Z]:(?![\\/])/g;
  let match = re.exec(text);
  while (match) {
    if (match.index > last) out.push(esc(text.slice(last, match.index)));
    const raw = match[0];
    if (raw.startsWith('vol:')) {
      out.push(volumeRefHtml(raw.slice(4), raw, ctx));
    } else {
      const volumeId = ctx.byLetter.get(raw.slice(0, 1)) || '';
      out.push(volumeId ? volumeRefHtml(volumeId, raw, ctx) : esc(raw));
    }
    last = re.lastIndex;
    match = re.exec(text);
  }
  out.push(esc(text.slice(last)));
  return out.join('');
}

/**
 * 原版该退役：标签要的是别的层，原版所在层规则一份都不要，而要求层已经全部达标。
 *
 * 它不是副本，所以份数判定里既不算超额也不给撤——但它确实占着源盘的空间，
 * 而且已经有一份（hash 对得上的）副本替它躺在归档层里。这一块就是把这件事摆出来。
 */
export function retireHtml(view) {
  const plan = view?.redundancy || {};
  const rows = Array.isArray(plan.retire) ? plan.retire : [];
  const blockedRows = Array.isArray(plan.retireBlocked) ? plan.retireBlocked : [];
  if (!rows.length && !blockedRows.length) return '';
  const ready = rows.filter((row) => row.retirable === true || (row.retirable == null && row.hashOk));
  const dirs = Array.isArray(plan.retireDirs) ? plan.retireDirs : [];
  const blockedNote = (row) => {
    const letter = String(row.letter || '');
    const where = letter ? `${letter}:` : '源盘';
    if (row.hashOk === false) {
      return `<span class="tier-blocked" title="bundle 或副本记录里没有可比的 hash，无法确认归档里那份和源是同一内容——不给按钮，先去重新扫描">缺 hash，先扫一遍</span>`;
    }
    const state = String(row.sourceState || '');
    if (state === 'ghost') {
      return `<span class="tier-blocked" title="按源相对路径去 ${esc(where)} 上找，父目录在、文件不在——源可能已经被你删了或挪走了，不用再退役">${esc(where)} 上已没有这份</span>`;
    }
    // 源核到了、但账上那份副本没有可比的 hash：这已经不是「等盘插上」，是账缺证据。
    if (state === 'present') {
      return `<span class="tier-blocked" title="源文件在 ${esc(where)} 上核到了，但账上找不到一份 hash 对得上的副本——先去重新扫描，别凭份数删">源在，账上没有对得上的副本</span>`;
    }
    // 「源盘」= 这份文件自己所在的那块盘（不是副本落的目标盘）。说清楚是哪一块，
    // 不然 7,890 个「还没核源盘」看不出到底在等哪块盘。
    return `<span class="tier-blocked" title="还没核过 ${esc(where)} 上这份在不在（源盘 = 这份文件自己所在的盘，不是副本落的目标盘）；核对一次才给按钮，核不到不给">还没核 ${esc(where)} 上这份</span>`;
  };

  // 目录 → 直属文件；目录 → 子目录。目录认绝对路径（小写），父级由路径前缀决定：
  // 往上找到法在本次目录集合里的那一层，找不到就当树根（bundle 根，不再往上爬）。
  const filesOf = new Map();
  for (const row of rows) {
    const k = String(row.absDir || '').toLowerCase();
    if (!k) continue;
    if (!filesOf.has(k)) filesOf.set(k, []);
    filesOf.get(k).push(row);
  }
  const known = new Set(dirs.map((dir) => dir.key));
  const children = new Map();
  const roots = [];
  for (const dir of dirs) {
    const cut = String(dir.key).lastIndexOf('\\');
    const parentKey = cut > 0 ? String(dir.key).slice(0, cut) : '';
    if (parentKey && known.has(parentKey)) {
      if (!children.has(parentKey)) children.set(parentKey, []);
      children.get(parentKey).push(dir);
    } else {
      roots.push(dir);
    }
  }

  const fileRow = (row, depth) => {
    const letter = String(row.letter || '');
    const abs = String(row.path || '');
    const can = row.retirable === true || (row.retirable == null && row.hashOk);
    const button = can
      ? `<button type="button" class="tier-act" data-action="tier-retire-source" data-file-key="${esc(row.fileKey)}" data-path="${esc(abs)}" data-letter="${esc(letter)}" data-size="${Number(row.size) || 0}" data-hash="${esc(row.hash || '')}" data-name="${esc(row.name)}" title="把 ${esc(abs)} 送进回收站（可还原）；归档层那份不动，份数不会变">退役 ${esc(letter)}: 这份</button>`
      : blockedNote(row);
    // 删之前先看一眼：这份在 UFS 里登记成几个 bundle 节点、几份 active 副本、都在哪块盘。
    // 链接只带坐标（bundleId + bundle 内相对路径），UFS 树页自己去查路径和副本账；
    // 缺 bundleId 就定位不到，宁可不画。
    const ufsLink = String(row.bundleId || '')
      ? `<button type="button" class="tier-ufs-link" data-action="tier-open-ufs" data-bundle="${esc(String(row.bundleId))}" data-rel="${esc(String(row.rel || ''))}" title="在 UFS 里看这份：hash、标签、active 副本份数与所在盘">UFS ↗</button>`
      : '';
    // 账上副本与层达标都摊在行上：说明「为什么能退役」，也说明「那些副本在哪块盘」。
    const copies = Array.isArray(row.copies) ? row.copies : [];
    const unverifiedCopies = copies.filter((copy) => copy.verified !== true).length;
    // 盘离线时没有盘符，只能拿卷号：`vol:78DD-162C` 太长，去掉前缀给短名。
    const diskWord = (copy) => {
      const letter = String(copy.letter || '');
      if (letter) return `${letter}:`;
      const id = String(copy.diskId || '').replace(/^vol:/i, '');
      return id ? (id.length > 12 ? `${id.slice(0, 8)}…` : id) : '?';
    };
    const copyNote = copies.length
      ? ` · 副本 ${copies.length}（${copies.map(diskWord).join(' ')}）${unverifiedCopies === copies.length
        ? ' · 只在账上（未实核）'
        : unverifiedCopies ? ` · 未实核 ${unverifiedCopies}` : ''}`
      : ' · 副本 0';
    const state = Array.isArray(row.tierState) ? row.tierState.filter((one) => Number(one.want) > 0 || Number(one.have) > 0) : [];
    const stateNote = state.length
      ? ` · ${state.map((one) => `${String(one.tier)} ${Number(one.have) || 0}/${Number(one.want) || 0}`).join(' · ')}`
      : '';
    return `<tr data-parent-key="${esc(String(row.absDir || '').toLowerCase())}">
      <td class="tier-file" title="${esc(abs)}" style="padding-left:${8 + depth * 18}px">${esc(row.name)}${ufsLink}<span class="tier-dir-sub">${esc(row.tier)} · ${esc(formatBytes(Number(row.size) || 0))}${esc(copyNote)}${esc(stateNote)}</span></td>
      <td class="num">${esc(formatBytes(Number(row.size) || 0))}</td>
      <td class="mono">${letter ? `${esc(letter)}:` : '—'}<span class="tier-path-mini" title="${esc(abs)}">${esc(abs)}</span></td>
      <td class="mono">${button}</td>
    </tr>`;
  };

  const dirRow = (dir, depth) => {
    const key = String(dir.key);
    // 目录行也要记父目录：折叠状态是按「祖先这一路有没有折着」算的（tier-dom.js 的
    // syncDirRows）。少了这个属性，折起父目录只藏住它直属的文件行，子目录还挂在页面上——
    // 看起来就是「这棵树缩不起来」。
    const cut = key.lastIndexOf('\\');
    const parentKey = cut > 0 && known.has(key.slice(0, cut)) ? key.slice(0, cut) : '';
    const label = String(dir.dir || '').split('\\').pop() || String(dir.dir || '');
    const total = Number(dir.total) || 0;
    const retirable = Number(dir.retirable) || 0;
    const bytes = Number(dir.bytes) || 0;
    const letter = String(dir.letter || '');
    const whole = dir.allRetirable === true;
    const meta = whole
      ? `整棵可退役 · ${total} 个文件 · ${esc(formatBytes(bytes))}`
      : `${retirable}/${total} 可退役 · ${esc(formatBytes(bytes))}`;
    const action = whole
      ? `<button type="button" class="tier-act" data-action="tier-retire-dir" data-dir="${esc(String(dir.dir || ''))}" data-dir-key="${esc(key)}" data-letter="${esc(letter)}" data-files="${total}" data-size="${bytes}" title="把这棵树里 ${total} 个文件全部退役（分别送进回收站，任一失败就停），再把腾空的目录自底向上摘掉；归档层那几份不动">退役整棵 · ${total} 个文件</button>`
      : retirable > 0
        // 只退子树里能退的那几个：剩下的（缺 hash / 源盘已没有 / 还没核过）原地留着，
        // 所以不摘目录——摘了就把它们变成父目录没了的碎片。
        ? `<button type="button" class="tier-act" data-action="tier-retire-scope" data-scope-dir="${esc(key)}" data-dir="${esc(String(dir.dir || ''))}" data-letter="${esc(letter)}" data-files="${retirable}" data-total="${total}" data-size="${bytes}" title="把这棵树里现在 ${retirable} 个能退的原版逐个送进回收站（可还原）；另有 ${total - retirable} 个缺 hash / 源盘已没有 / 还没核过的不会被碰，所以腾出来的目录不摘；归档层那几份不动">退役这层可退的 ${retirable} 个</button>`
        : `<span class="tier-blocked" title="这棵树里 ${total} 个文件现在都退不了（缺 hash / 源盘已没有 / 还没核过），展开逐行看看是哪种">${retirable}/${total} 可退役</span>`;
    return `<tr class="tier-dir-row${depth === 0 ? ' tier-dir-root' : ''}" data-dir-key="${esc(key)}" data-parent-key="${esc(parentKey)}">
      <td class="tier-file" title="${esc(String(dir.dir || ''))}" style="padding-left:${8 + depth * 18}px">
        <button type="button" class="tier-dir-toggle collapsed" data-action="tier-dir-toggle" data-dir-key="${esc(key)}"
          data-collapsed="1" aria-expanded="false" title="展开 / 折叠">▾</button>
        <b>${esc(label)}</b>
        <span class="tier-dir-meta">${meta}</span>
      </td>
      <td class="num">${esc(formatBytes(bytes))}</td>
      <td class="mono">${letter ? `${esc(letter)}:` : '—'}</td>
      <td class="mono">${action}</td>
    </tr>`;
  };

  const body = [];
  const walk = (dir) => {
    const depth = Number(dir.depth) || 0;
    body.push(dirRow(dir, depth));
    for (const row of filesOf.get(String(dir.key)) || []) body.push(fileRow(row, depth + 1));
    for (const child of children.get(String(dir.key)) || []) walk(child);
  };
  for (const dir of roots) walk(dir);
  // 目录信息缺行时（旧快照 / 手工拼的 view）兜底：直接铺文件，不要整块消失。
  const covered = new Set();
  for (const dir of dirs) {
    covered.add(String(dir.key));
    for (const child of children.get(String(dir.key)) || []) covered.add(String(child.key));
  }
  for (const row of rows) {
    if (!covered.has(String(row.absDir || '').toLowerCase())) body.push(fileRow(row, 0));
  }

  // 批量退役：按目录分批，不给「一键全量」。
  // 这一区的候选动辄七八千个文件，一次全送进回收站既没法核对也没法撤回得干净；
  // 所以入口只到「一棵子树 / 一个目录」这个粒度，由人自己决定先退哪一块。
  const readyBytes = ready.reduce((sum, row) => sum + (Number(row.size) || 0), 0);
  const blockedCount = rows.length - ready.length;
  // 一次算出「退不了的卡在哪一头」，标题与批量条共用，别各算一遍算出两个数字。
  const blockedText = blockedCount ? retireBlockedText(retireStats(view).blocked) : '';
  const rootReady = roots
    .map((dir) => ({
      key: String(dir.key),
      dir: String(dir.dir || ''),
      letter: String(dir.letter || ''),
      retirable: Number(dir.retirable) || 0,
      total: Number(dir.total) || 0,
      bytes: Number(dir.bytes) || 0,
    }))
    .filter((dir) => dir.retirable > 0)
    .sort((a, b) => b.retirable - a.retirable);
  const scopeButton = (dir) => `<button type="button" class="tier-act" data-action="tier-retire-scope"
        data-scope-dir="${esc(dir.key)}" data-dir="${esc(dir.dir)}" data-letter="${esc(dir.letter)}"
        data-files="${dir.retirable}" data-total="${dir.total}" data-size="${dir.bytes}"
        title="把这棵树里现在 ${dir.retirable} 个能退的原版逐个送进回收站（可还原）；另有 ${dir.total - dir.retirable} 个退不了的不会被碰，腾空的目录不摘">退役「${esc(dir.dir.split('\\').pop() || dir.dir)}」· ${dir.retirable} 个 · ${esc(formatBytes(dir.bytes))}</button>`;
  const restDirs = rootReady.slice(6);
  const restFiles = restDirs.reduce((sum, dir) => sum + dir.retirable, 0);
  const scopeIntro = rootReady.length === 1
    ? '按目录分批：只有这一棵树里有可退的'
    : `按目录分批：这里只列可退最多的 ${Math.min(rootReady.length, 6)} 棵${restDirs.length ? `，另外 ${restDirs.length} 个目录共 ${restFiles} 个可退的在下面的树里` : ''}`;
  const bulkBar = ready.length >= 2 && rootReady.length
    ? `<p class="tier-note tier-bulk">
      ${rootReady.slice(0, 6).map(scopeButton).join('\n      ')}
      <span class="tier-dir-sub">${scopeIntro}；${blockedCount ? `退不了的 ${blockedCount} 个不会被碰（${esc(blockedText)}）` : '没有退不了的'}。不提供一键全量：${ready.length} 个文件一次送回收站没法核对。</span>
    </p>`
    : ready.length >= 2
      ? `<p class="tier-note tier-bulk"><span class="tier-dir-sub">可退 ${ready.length} 个 · ${esc(formatBytes(readyBytes))}，但没有目录信息可以分批，只能在下面逐行点。</span></p>`
      : '';

  return `<div class="tier-block" data-tier-block="retire">
    <div class="tier-block-title">原版该退役 <span class="tier-count">${ready.length} 个可退役${rows.length > ready.length ? ` · ${esc(blockedText)}` : ''}${blockedRows.length ? ` · 另有 ${blockedRows.length} 个没进列表` : ''} · ${esc(formatBytes(Number(plan.retireBytes) || 0))}</span></div>
    ${bulkBar}
    ${rows.length ? `<p class="tier-note">这些文件<b>标签要的是别的层</b>（例如 <code>Archive×2</code>），要求层已经<b>全部达标、且异地满足</b>——所以源盘上的原版是一份<b>错层</b>的实体：<b>删掉它，归档层的份数一份都不会少</b>。
    行上写的是账：<b>副本 N（落在哪块盘）</b>、<b>每层现几份 / 要几份</b>。给按钮要两个条件：<b>源盘上这份刚才列目录时确实还在</b>（本轮实核）、<b>账上有一份 hash 和它一致的副本</b>。
    副本<b>本轮有没有在盘上核到</b>不再是门槛——副本盘离线时核不到，行上写「只在账上（未实核）」；那种行仍给按钮，依据是账、不是盘面，想等盘面复核就插上盘重新评估。
    退役 = 把源文件送进<b>回收站</b>（可还原），不复制、不搬、不改副本记录；bundle 里没记 hash 的仍然不给按钮。
    批量入口<b>只到目录粒度</b>（见上），不提供一键全量；<b>整棵</b>按钮只在这棵树里每个文件都能退时才出现，点完会把腾空的目录一并摘掉。</p>
    <div class="tier-table-wrap"><table class="tier-table">
      <thead><tr><th>目录 / 文件</th><th class="num">体积</th><th>原版在哪</th><th>操作</th></tr></thead>
      <tbody>${body.join('')}</tbody>
    </table></div>` : ''}
    ${blockedSection(blockedRows, plan)}
  </div>`;
}

/** 原版该退役的六道闸门：把「没进列表」的原因摊开，不然页面上只剩「看不到」。 */
const RETIRE_BLOCKED_TEXT = {
  'bundle-incomplete-or-no-hash': ['缺 hash，没法判达标', 'bundle 不完整或这个文件没 hash，整条进不了达标判定——先去 UFS 里把 hash 补齐'],
  'layers-not-met': ['要求层还没凑够', '规则要的那几层还有缺口，原版现在删不得'],
  'no-requirement': ['规则没对它提层要求', '命中的是索引类规则（例如 keep:index-only），不谈副本数'],
  'no-letter': ['算不出原版在哪块盘', '卷没登记到任何一层，盘符也就无从取'],
  'no-source-path': ['拼不出原版路径', '规则里没有 sourcePath，核不了源文件'],
  'no-source-item': ['没认出原版在哪', '有副本记录，但原版不在任何登记了层的盘上'],
};

/** 目录行上的短原因名：一行要放三四种原因，长名字塞不下。 */
const RETIRE_BLOCKED_SHORT = {
  'bundle-incomplete-or-no-hash': '缺 hash',
  'layers-not-met': '要求层没凑够',
  'no-requirement': '规则没提要求',
  'no-letter': '算不出盘符',
  'no-source-path': '拼不出路径',
  'no-source-item': '认不出原版',
};

function blockedReasonSummary(byReason) {
  return Object.entries(byReason || {})
    .sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => `${RETIRE_BLOCKED_SHORT[reason] || reason} ${count}`)
    .join(' · ');
}

/** 单个文件「卡在哪」的明细：层级缺口写清要几份、现几份，再有规则路径可对照。 */
function blockedRowDetail(row) {
  const parts = [];
  if (String(row.reason) === 'layers-not-met') {
    // 有 tierState 就按层全摊（含「别的层现几份」），否则退回只报缺口。
    const states = Array.isArray(row.tierState) && row.tierState.length
      ? row.tierState
      : (Array.isArray(row.unmet) ? row.unmet : []);
    for (const state of states) {
      const want = Number(state.want) || 0;
      const have = Number(state.have) || 0;
      const offsite = state.offsite === true ? '（含异地）' : '';
      // 算进份数、但这次没能实核的那几份要说出来：不然「现 2 份」会让人以为盘上的实物都点过了，
      // 而「现 0 份」又正是这几份被漏算时的样子。
      const unverified = Number(state.unverified) || 0;
      const unverifiedNote = unverified > 0 ? `（其中 ${unverified} 份盘上没核到）` : '';
      // 该层不要求份数、却有实物：写成「不要求、现几份」，别让人以为「要 0 份」是个缺口。
      parts.push(want > 0
        ? `${esc(String(state.tier || '?'))} 要 ${want} 份、现 ${have} 份${offsite}${unverifiedNote}`
        : `${esc(String(state.tier || '?'))} 不要求、现 ${have} 份${unverifiedNote}`);
    }
  }
  // 账上有副本、却没算进份数：不说这一句，用户只会觉得「我明明有两份」。
  if (Number(row.offTierCopies) > 0) {
    const disks = (Array.isArray(row.offTierDisks) ? row.offTierDisks : [])
      .map((letter) => `${esc(String(letter))}:`)
      .join('、');
    parts.push(`另有 ${Number(row.offTierCopies)} 份副本记在 ${disks || '没有盘符的目标'} 上，${disks ? '这几块盘' : '那个目标'}没登记进任何层，所以不算份数`);
  }
  if (row.tier) parts.push(`原版在 ${esc(String(row.tier))}`);
  if (row.letter) parts.push(`${esc(String(row.letter))}:`);
  const rules = Array.isArray(row.rulePath) ? row.rulePath.filter(Boolean) : [];
  if (rules.length) parts.push(esc(rules.join(' · ')));
  return parts.join(' · ');
}

/**
 * 一个目录下的「没进列表」文件行。
 *
 * 单独导出：目录行先只算这几十行，文件行等用户点开那一个目录才生成——
 * 上千条 blocked 一次铺进 DOM，既慢又没人看得下去。
 */
export function retireBlockedFilesHtml(rows, parentKey) {
  const key = esc(String(parentKey || ''));
  return (Array.isArray(rows) ? rows : []).map((row) => {
    const abs = String(row.path || '');
    const letter = String(row.letter || '');
    const size = Number(row.size) || 0;
    const [title] = RETIRE_BLOCKED_TEXT[String(row.reason)] || [String(row.reason || '')];
    return `<tr data-parent-key="${key}">
      <td class="tier-file" title="${esc(abs)}" style="padding-left:32px">${esc(String(row.name || row.rel || row.fileKey || '?'))}<span class="tier-dir-sub">${esc(String(row.tier || '未登记层'))} · ${esc(formatBytes(size))}</span></td>
      <td class="num">${esc(formatBytes(size))}</td>
      <td class="mono">${letter ? `${esc(letter)}:` : '—'}<span class="tier-path-mini" title="${esc(abs)}">${esc(abs)}</span></td>
      <td class="tier-reason"><span class="tier-blocked">${esc(title)}</span> ${blockedRowDetail(row)}</td>
    </tr>`;
  }).join('');
}

function blockedSection(rows, plan) {
  if (!Array.isArray(rows) || !rows.length) return '';
  const stays = Number(plan?.retireSourceStays) || 0;
  const head = `<p class="tier-note">下面这些<b>本该按「原版该退役」处理、却没进上表</b>：判定链上有一条没过。${stays ? `另有 ${stays} 个原版本来就在需要它的那一层，不属退役范围。` : ''}</p>`;
  const dirs = Array.isArray(plan?.retireBlockedDirs) ? plan.retireBlockedDirs : [];

  // 没有目录聚合（旧快照 / 手工拼的 view）时退回平铺，块不能因为缺一个字段就整块消失。
  if (!dirs.length) {
    const groups = new Map();
    for (const row of rows) {
      const key = String(row.reason || 'unknown');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    const blocks = [...groups.entries()]
      .sort((a, b) => b[1].length - a[1].length)
      .map(([reason, list]) => {
        const [title, hint] = RETIRE_BLOCKED_TEXT[reason] || [reason, ''];
        const shown = list.slice(0, 200);
        const more = list.length - shown.length;
        return `<details class="tier-note"${rows.length <= 8 ? ' open' : ''}>
        <summary><b>${esc(title)}</b> · ${list.length} 个${hint ? ` <span class="tier-dir-sub">${esc(hint)}</span>` : ''}</summary>
        <ul>${shown.map((row) => `<li>${esc(String(row.name || row.rel || row.fileKey || '?'))} <span class="tier-dir-sub">${blockedRowDetail(row)}</span></li>`).join('')}
        ${more > 0 ? `<li class="tier-dir-sub">…还有 ${more} 个没列出来</li>` : ''}</ul>
      </details>`;
      })
      .join('');
    return `<div class="tier-retire-blocked">${head}${blocks}</div>`;
  }

  // 目录树：和「原版该退役」那张表一个样子（目录行 + 缩进的文件行），
  // 但文件行这里先不生成，点开目录才取。
  const known = new Set(dirs.map((dir) => String(dir.key)));
  const children = new Map();
  const roots = [];
  for (const dir of dirs) {
    const key = String(dir.key);
    const cut = String(dir.dir).lastIndexOf('\\');
    const parentKey = cut > 0 ? `b:${String(dir.dir).slice(0, cut).toLowerCase()}` : '';
    if (parentKey && known.has(parentKey)) {
      if (!children.has(parentKey)) children.set(parentKey, []);
      children.get(parentKey).push(dir);
    } else {
      roots.push(dir);
    }
  }

  const dirRow = (dir, depth) => {
    const key = String(dir.key);
    const abs = String(dir.dir || '');
    const label = abs ? abs.split('\\').pop() : '(认不出目录)';
    const total = Number(dir.total) || 0;
    const bytes = Number(dir.bytes) || 0;
    const letter = String(dir.letter || '');
    const reasons = blockedReasonSummary(dir.byReason);
    const cut = abs.lastIndexOf('\\');
    const candidate = cut > 0 ? `b:${abs.slice(0, cut).toLowerCase()}` : '';
    const parentKey = known.has(candidate) ? candidate : '';
    return `<tr class="tier-dir-row" data-dir-key="${esc(key)}" data-parent-key="${esc(parentKey)}">
      <td class="tier-file" title="${esc(abs)}" style="padding-left:${8 + depth * 18}px">
        <button type="button" class="tier-dir-toggle collapsed" data-action="tier-retire-blocked-toggle"
          data-dir-key="${esc(key)}" data-blocked-dir="${esc(abs)}" data-collapsed="1" aria-expanded="false"
          title="点开才把这些文件逐个算出来（不一次铺满整页）">▾</button>
        <b>${esc(label)}</b>
        <span class="tier-dir-meta">${total} 个 · ${esc(formatBytes(bytes))}</span>
      </td>
      <td class="num">${esc(formatBytes(bytes))}</td>
      <td class="mono">${letter ? `${esc(letter)}:` : '—'}</td>
      <td class="tier-reason">${esc(reasons || '—')}<span class="tier-dir-sub">点开看每个文件</span></td>
    </tr>`;
  };

  const body = [];
  const walk = (dir, depth) => {
    body.push(dirRow(dir, depth));
    for (const child of children.get(String(dir.key)) || []) walk(child, depth + 1);
  };
  for (const dir of roots) walk(dir, 0);

  return `<div class="tier-retire-blocked">
    ${head}
    <div class="tier-table-wrap"><table class="tier-table">
      <thead><tr><th>目录 / 文件</th><th class="num">体积</th><th>原版在哪</th><th>为什么没进列表</th></tr></thead>
      <tbody>${body.join('')}</tbody>
    </table></div>
  </div>`;
}



/**
 * 落点结构：`<盘符>:\ufs\<层>\<年>\vol_<源卷>\<rel>` 在盘上到底长成了什么样。
 *
 * 这是唯一一块直接对着盘列目录的视图——其他块都在讲「计划」和「账」。
 * 每块盘一行根，下面按真实层级展开；目录行上的份数/体积是整棵子树的合计，
 * 小字写「账上几条 / 几份没记账」，对不上就直接标出来（那是账与盘脱节的地方）。
 *
 * 独立成页（数据组没连上也能看），所以 tier 可能为空——那时标「未登记」，
 * 不能留一个「 · D:」这样缺半边的标题。
 */
export function layoutHtml(view) {
  const rows = Array.isArray(view.layout?.disks) ? view.layout.disks : [];
  if (!rows.length) return '';
  const totals = view.layout.totals || {};
  const body = [];
  const numCell = (value) => (value == null ? '—' : String(value));
  const ledgerOff = rows.length > 0 && rows.every((disk) => disk.ledger === false);
  for (const disk of rows) {
    const rootKey = `l:${disk.letter || disk.diskId}`;
    const rootAbs = disk.letter ? `${disk.letter}:\\${TIER_ROOT_DIRNAME}` : '';
    if (!disk.exists) {
      body.push(`<tr class="tier-dir-row tier-dir-root" data-dir-key="${esc(rootKey)}">
        <td class="tier-file" style="padding-left:8px"><b>${esc(disk.tier || '未登记')} · ${esc(disk.letter || disk.diskId || '?')}</b>
          <span class="tier-dir-meta">还没有 ${esc(rootAbs || '落点根目录')}——这块盘还没被写过</span></td>
        <td class="num">0</td><td class="num">—</td><td class="num">${numCell(disk.records)}</td>
        <td class="tier-reason">${disk.records ? `账上 ${disk.records} 条 active` : '—'}</td>
      </tr>`);
      continue;
    }
    // 三种「没有结论」要分开说：账没读到 / 清单不全 / 真的差了几条。
    const ghostText = disk.ghost == null
      ? (disk.ledger === false ? '没有账本，不算' : '清单不全，不算')
      : `${disk.ghost} 条账上有盘上无`;
    body.push(`<tr class="tier-dir-row tier-dir-root" data-dir-key="${esc(rootKey)}" data-parent-key="">
      <td class="tier-file" style="padding-left:8px">
        <button type="button" class="tier-dir-toggle" data-action="tier-dir-toggle" data-dir-key="${esc(rootKey)}"
          data-collapsed="0" aria-expanded="true" title="展开 / 折叠">▾</button>
        <b>${esc(disk.tier || '未登记')} · ${esc(disk.letter)}:</b>
        <span class="tier-dir-meta mono">${esc(rootAbs)}</span>
        <button type="button" class="tv-mini" data-action="tier-open-dir" data-path="${esc(rootAbs)}"
          title="在资源管理器打开 ${esc(rootAbs)}">打开</button>
      </td>
      <td class="num">${disk.files}</td>
      <td class="num">${esc(formatBytes(disk.bytes))}</td>
      <td class="num">${numCell(disk.records)}</td>
      <td class="tier-reason">${disk.unrecorded ? `<b>${disk.unrecorded} 份没记账</b>（${esc(formatBytes(disk.unrecordedBytes))}）· ` : ''}${esc(ghostText)}${disk.truncated ? ' · 清单被截断' : ''}</td>
    </tr>`);
    for (const dir of disk.dirs) {
      const key = `${rootKey}/${dir.rel}`;
      const parentRel = dir.rel.includes('/') ? dir.rel.slice(0, dir.rel.lastIndexOf('/')) : '';
      const parentKey = parentRel ? `${rootKey}/${parentRel}` : rootKey;
      const bits = [];
      if (dir.records == null) bits.push('账上 —');
      else if (dir.records || dir.files) bits.push(`账上 ${dir.records} 条`);
      if (dir.unrecorded) bits.push(`${dir.unrecorded} 份没记账`);
      if (dir.ghost) bits.push(`${dir.ghost} 条账上有盘上无`);
      if (dir.partial) bits.push('没读全');
      body.push(`<tr class="tier-dir-row" data-dir-key="${esc(key)}" data-parent-key="${esc(parentKey)}">
        <td class="tier-file" title="${esc(dir.rel)}" style="padding-left:${8 + Math.min(6, dir.depth) * 18}px">
          <button type="button" class="tier-dir-toggle" data-action="tier-dir-toggle" data-dir-key="${esc(key)}"
            data-collapsed="0" aria-expanded="true" title="展开 / 折叠">▾</button>
          ${esc(dir.name)}
        </td>
        <td class="num">${dir.files}</td>
        <td class="num">${esc(formatBytes(dir.bytes))}</td>
        <td class="num">${numCell(dir.records)}</td>
        <td class="tier-reason">${esc(bits.join(' · ') || '—')}</td>
      </tr>`);
    }
  }
  const note = `规则只有一个：落点是 <span class="mono">&lt;盘符&gt;:\\${esc(TIER_ROOT_DIRNAME)}\\&lt;层&gt;\\&lt;年&gt;\\vol_&lt;源卷&gt;\\&lt;原相对路径&gt;</span>，
    盘上的目录形状就是这条约定的结果，数据组里并不存在一份「落点清单」。
    目录行上的份数/体积是整棵子树的合计；小字里的「没记账」= 盘上有、账上没有（任何规则都看不见它），
    「账上有盘上无」= 该对账了。这块只读：不复制、不删除、不改账。${ledgerOff ? ' 这次没读到副本账，账上那两列一律显示 —，不是 0。' : ''}`;
  return `<div class="tier-block" data-tier-block="layout">
    <div class="tier-block-title">落点结构 <span class="tier-count">${rows.length} 块盘 · ${totals.withRoot || 0} 块有 ufs 根 · ${totals.files || 0} 份 · ${esc(formatBytes(totals.bytes || 0))}${totals.unrecorded ? ` · ${totals.unrecorded} 份没记账` : ''}</span></div>
    <p class="tier-note">${note}</p>
    <div class="tier-table-wrap"><table class="tier-table">
      <thead><tr><th>目录</th><th class="num">文件</th><th class="num">体积</th><th class="num">账上</th><th>与账的差</th></tr></thead>
      <tbody>${body.join('')}</tbody>
    </table></div>
  </div>`;
}

/**
 * 分层页里只留一行摘要 + 入口。
 *
 * 完整那棵树已经搬到「此电脑 → 分层落点」独立页（那里只读盘、不依赖数据组）。
 * 同一份结构在两处各画一遍，迟早有一处漏改；这里只给结论，要看细节点进去。
 */
function layoutSummaryHtml(view) {
  const layout = view.layout || {};
  const rows = Array.isArray(layout.disks) ? layout.disks : [];
  const totals = layout.totals || {};
  const bits = [`${totals.withRoot || 0}/${rows.length} 块盘有 ufs 根`, `${totals.files || 0} 份`, formatBytes(totals.bytes || 0)];
  if (totals.unrecorded) bits.push(`${totals.unrecorded} 份没记账`);
  if (totals.ghost) bits.push(`${totals.ghost} 条账上有盘上无`);
  return `<div class="tier-block" data-tier-block="layout">
    <div class="tier-block-title">落点结构 <span class="tier-count">${esc(bits.join(' · '))}</span></div>
    <p class="tier-note">盘上的目录形状就是 <span class="mono">&lt;盘符&gt;:\\${esc(TIER_ROOT_DIRNAME)}\\&lt;层&gt;\\&lt;年&gt;\\vol_&lt;源卷&gt;\\&lt;原相对路径&gt;</span> 的结果，数据组里并没有一份「落点清单」。
    完整结构已独立成页（此电脑 → 分层落点）：那一页只读盘，<b>数据组没连上也能看</b>，所以挪出去了，不再挤在这一页里。</p>
    <div class="tier-label-row">
      <button type="button" class="tv-mini" data-action="tier-open-layout">打开落点结构</button>
      <span class="tier-hint-inline">只读：不复制、不删除、不改账</span>
    </div>
  </div>`;
}

function devicesHtml(view) {
  if (!view.devices?.length) {
    return `<div class="tier-block" data-tier-block="devices"><div class="tier-block-title">盘与层</div><p class="tier-note">配置里还没有登记任何盘。</p></div>`;
  }
  const body = view.devices.map((device) => `<tr>
      <td>${esc(device.tier)}</td>
      <td>${esc(device.storageLabel || device.diskId.replace(/^vol:/, ''))}</td>
      <td>${device.hostname ? esc(device.hostname) : '—'}</td>
      <td>${device.letter ? esc(`${device.letter}:`) : (device.online === false ? '—' : '<span class="tier-hint-inline">无盘符</span>')}</td>
      <td class="tier-col-opt">${device.physicalDisk ? `<span title="${esc(device.physicalDisk.model || '')}">${esc(physicalLabel(device.physicalDisk))}</span>` : '—'}</td>
      <td>${device.online === null ? '未知' : (device.online ? '在线' : '离线')}</td>
      <td class="num">${device.usedPercent == null ? '—' : `${device.usedPercent.toFixed(1)}%`}</td>
      <td class="num tier-col-opt">${device.sizeBytes == null ? '—' : esc(formatBytes(device.sizeBytes))}</td>
      <td class="tier-col-opt">${device.isSyncDisk ? '同步盘' : ''}${device.offsite ? (device.isSyncDisk ? ' · 异地' : '异地') : ''}${!device.isSyncDisk && !device.offsite ? '—' : ''}</td>
      <td>${esc(device.trust)}</td>
    </tr>`).join('');
  return `<div class="tier-block" data-tier-block="devices">
    <div class="tier-block-title">盘与层</div>
    <div class="tier-table-wrap"><table class="tier-table">
      <thead><tr><th>层</th><th>盘</th><th>主机</th><th>盘符</th><th class="tier-col-opt">物理盘</th><th>状态</th><th class="num">已用</th><th class="num tier-col-opt">容量</th><th class="tier-col-opt">属性</th><th>信任</th></tr></thead>
      <tbody>${body}</tbody>
    </table></div>
  </div>`;
}

/** 层位设置：每层一块，块内把可选存储摆开；点一下就存，不另设保存按钮。 */
function tierEditorHtml(view) {
  const editor = view.editor;
  if (!editor?.tiers?.length) return '';
  // 被筛过的那份是 editor，完整清单另存一份 editorAll：标签条与计数要看得到「全部」，
  // 不然筛完一次，标签条自己就只剩当前这一档了。
  const all = view.editorAll || editor;
  const filter = view.filter || editor.filter || { tag: '', free: 'all', sort: 'letter' };
  const filtered = Boolean(filter.tag) || (filter.free && filter.free !== 'all');
  // 选项是一个「存储」，不是一截盘符：盘符只是它的一个标签，
  // 类型/剩余空间都写在 chip 里，悬停给全量信息——只看字母没人知道是哪块盘、还剩多少。
  const volumeFacts = (option) => {
    const bits = [option.kind];
    // 「剩 0」和「容量未知」是两件事：前者是这块盘真的写不进去，后者是这台机器读不到它的容量。
    if (option.placeholder) bits.push('不参与选盘');
    else if (option.freeBytes > 0) bits.push(`剩 ${formatBytes(option.freeBytes)}`);
    else if (option.sizeBytes > 0) bits.push('没有剩余空间');
    else if (option.known) bits.push('容量未知');
    else if (option.recorded) bits.push('记录里没容量');
    else bits.push('本机没枚举到');
    // 记录里的卷补上「哪台机器、哪个盘符」：同名存储有好几块时，这是唯一能区分的线索。
    if (option.recorded) {
      const where = [option.recordDrive ? `记录时 ${option.recordDrive}` : '', option.hostname].filter(Boolean).join(' · ');
      if (where) bits.push(where);
    }
    return bits.join(' · ');
  };
  // 每层一小组：存储一行一块，宽度够就并排铺（电脑上一行读三四块），
  // 窄屏自动回到一列。横着流成一长条读不出边界，全竖着又白占半屏，交给列宽去决定。
  const optionRows = (tier) => editor.options.map((option) => {
    const ref = option.storageRef || `vol:${option.volumeId}`;
    const on = tier.disks.some((disk) => (disk.storageRef || disk.diskId) === ref);
    const reason = option.blocked ? option.blocked : (on ? '取消挂载' : '挂到这一层');
    // 剩余百分比既上色也进悬停：颜色一眼扫出「哪块快满了」，具体数字还得能读准。
    const band = freeBand(option.freePercent);
    const pct = option.freePercent === null || option.freePercent === undefined
      ? ''
      : `<span class="tier-chip-pct fp-${band}">${option.freePercent}%</span>`;
    const tags = Array.isArray(option.tags) ? option.tags : [];
    const title = [`${option.label} · ${volumeFacts(option)}`, tags.length ? `标签：${tags.join('、')}` : '', pct ? `剩余可用 ${option.freePercent}%` : '', `— ${reason}`]
      .filter(Boolean).join(' ');
    return `<button type="button" class="tier-chip tier-chip-row${on ? ' on' : ''}" data-action="tier-disk-toggle"
      data-tier="${esc(tier.id)}" data-volume="${esc(option.volumeId)}" data-storage="${esc(ref)}" data-on="${on ? '1' : '0'}" data-free="${band}"
      title="${esc(title)}"${option.blocked && !on ? ' disabled' : ''}
      ><span class="tier-chip-name">${esc(option.label)}</span><span class="tier-chip-meta">${esc(volumeFacts(option))}</span>${pct}<span class="tier-chip-state">${on ? '已挂' : (option.blocked ? '不可选' : '挂上')}</span></button>`;
  }).join('');
  const layers = editor.tiers.map((tier) => {
    // 没挂任何卷时写「未设置」：留一个盘符或留空，都会被读成「已经选好了某块盘」。
    // 多个卷用「、」隔开，并把「不在本机」贴在它自己那块后面——空格相连的话，
    // 读起来像「J: 这块盘叫仓库盘、且不在本机」。
    const current = tier.disks.length
      ? tier.disks.map((disk) => `${disk.label || disk.letter || disk.diskId}${disk.online ? '' : '（不在本机）'}`).join('、')
      : '<span class="tier-hint-inline">未设置</span>';
    const flags = [tier.alwaysOnline ? '常在线' : '', tier.offsite ? '要求异地' : ''].filter(Boolean).join(' · ');
    return `<div class="tier-layer">
      <div class="tier-layer-head">
        <span class="tier-layer-name">${esc(tier.id)}</span>
        ${flags ? `<span class="tier-layer-flags">${esc(flags)}</span>` : ''}
        <span class="tier-layer-current">当前：${current}</span>
      </div>
      <div class="tier-layer-options">${optionRows(tier)}</div>
    </div>`;
  }).join('');
  const empty = editor.options.length
    ? ''
    : `<p class="tier-note">${filtered ? '这一档筛完没有存储：换个标签或把剩余条件放宽。' : '没有可选卷：本机只认到虚拟盘或拿不到容量，插上真盘再刷新。'}</p>`;
  // 筛选条：标签直接签在存储身上（别名/卷标/类型/主机），点一下就收窄；
  // 剩余百分比和排序走下拉——条数会随盘变多，摆成一排按钮会把整条撑爆。
  const tagCounts = optionTagCounts(all.options || []);
  const tagBar = tagCounts.length
    ? `<div class="tier-filter-row">
        <span class="tier-filter-label">标签</span>
        <button type="button" class="tier-filter-chip${filter.tag ? '' : ' on'}" data-action="tier-opt-tag" data-tag="">全部 <span class="tier-filter-n">${(all.options || []).length}</span></button>
        ${tagCounts.map(({ tag, count }) => `<button type="button" class="tier-filter-chip${String(filter.tag).toLowerCase() === tag.toLowerCase() ? ' on' : ''}"
          data-action="tier-opt-tag" data-tag="${esc(tag)}">${esc(tag)} <span class="tier-filter-n">${count}</span></button>`).join('')}
      </div>`
    : '';
  const selectOf = (list, value) => list.map((item) => `<option value="${item.id}"${value === item.id ? ' selected' : ''}>${esc(item.label)}</option>`).join('');
  const filterBar = (all.options || []).length
    ? `<div class="tier-filter">
        ${tagBar}
        <div class="tier-filter-row">
          <span class="tier-filter-label">剩余</span>
          <select class="tier-select" data-action="tier-opt-free" title="按剩余可用百分比筛选">${selectOf(FREE_FILTERS, filter.free || 'all')}</select>
          <span class="tier-filter-label">排序</span>
          <select class="tier-select" data-action="tier-opt-sort" title="按剩余空间或标签排序">${selectOf(OPTION_SORTS, filter.sort || 'letter')}</select>
          <span class="tier-filter-count">显示 ${editor.options.length} / ${(all.options || []).length}${filter.tag ? ` · 标签「${esc(filter.tag)}」` : ''}</span>
        </div>
      </div>`
    : '';
  return `<div class="tier-block" data-tier-block="editor">
    <div class="tier-block-title">层位设置 <span class="tier-count">点一下就保存</span></div>
    <p class="tier-note">这里改的就是配置里的 <code>tiers[].disks</code>（<code>${esc(editor.path)}</code>）。
    规则矩阵、加密策略那些不动——改层位不会顺手改规则。</p>
    <p class="tier-note">层只是一个名字：决定落点目录 <code>&lt;盘&gt;:\\${esc(TIER_ROOT_DIRNAME)}\\&lt;层&gt;\\…</code>，以及它的属性
    （<b>常在线</b>、<b>要求异地</b>）。同一个卷可以同时挂在多层上，一个层也可以挂多个卷；层与层之间没有先后，
    系统不会因为放久了就把文件从一层挪到另一层。</p>
    <p class="tier-note">可选项除了本机此刻插着的盘，还包括数据组记录过的卷（别的主机、这次没挂的盘）和登记过的网盘
    （<code>net:&lt;dir&gt;</code>，例如 WebDAV 的 <code>net:WebDav-2</code>）。每块右边写「已挂 / 挂上 / 不可选」，
    剩余可用按 <b>≥50%</b> 绿、<b>20–50%</b> 黄、<b>&lt;20%</b> 红标出来，点一下即存。</p>
    <p class="tier-note">名字、盘符、还剩多少都来自数据组里那份主机磁盘记录：
    <button type="button" class="tv-mini" data-action="tier-open-host-disks" title="主机磁盘：概览 / 盘与卷 / 识别与映射 / 遥测与写回 四档一页">主机磁盘</button>
    <span class="tier-hint-inline">那一页四档：概览 / 盘与卷只看，识别 SN、改别名、写回在同页的「识别与映射 / 遥测与写回」。</span></p>
    ${filterBar}
    <div class="tier-layers">${layers}</div>
    ${empty}
  </div>`;
}

/**
 * 规则矩阵：`baseMatrix[ret][use]` 一格一块，默认收起，点开就地改。
 * 改的是「这一格要几份、放哪层」，不是文件本身——保存后整页按新规则重算。
 */
function rulesHtml(view) {
  const matrix = view.matrix;
  if (!matrix) return '';
  const tierOptions = matrix.tiers;

  const summaryOf = (cell) => {
    if (cell.missing) return '缺格：按兜底行处理';
    if (cell.keep === 'index-only') return '仅索引，不留实体';
    if (!cell.copies.length) return '不要求副本';
    return cell.copies
      .map((copy) => `${copy.tier}×${copy.count}${copy.offsite ? '（异地）' : ''}`)
      .join(' + ');
  };

  const badgesOf = (cell) => [
    cell.missing ? '<span class="tier-badge warn">缺格</span>' : '',
    cell.hash ? `<span class="tier-badge">${esc(cell.hash)}</span>` : '',
    cell.avoid.length ? `<span class="tier-badge">避 ${esc(cell.avoid.join('/'))}</span>` : '',
    cell.extraBackups === false ? '<span class="tier-badge">不额外备份</span>' : '',
    cell.sizeExceptions.length ? `<span class="tier-badge">体积例外 ${esc(cell.sizeExceptions.join('/'))}</span>` : '',
    cell.sameAsNormal ? '<span class="tier-badge muted">同 normal</span>' : '',
  ].filter(Boolean).join('');

  const slotHtml = (cell, copy, index) => {
    const options = ['<option value="">—</option>'].concat(tierOptions.map((tier) => (
      `<option value="${esc(tier)}"${tier === copy.tier ? ' selected' : ''}>${esc(tier)}</option>`
    ))).join('');
    return `<div class="tier-rule-slot">
      <select data-action="tier-rule-tier" data-idx="${index}" title="放到哪一层">${options}</select>
      <input type="number" min="1" max="9" step="1" value="${copy.count}" data-action="tier-rule-count" data-idx="${index}" title="要几份">
      <label class="tier-rule-flag"><input type="checkbox" data-action="tier-rule-offsite" data-idx="${index}"${copy.offsite ? ' checked' : ''}> 异地</label>
      <button type="button" class="tv-mini" data-action="tier-rule-del" data-idx="${index}" title="删掉这一份">×</button>
    </div>`;
  };

  const cellHtml = (cell) => {
    const key = `${cell.ret}.${cell.use}`;
    const slots = cell.copies.map((copy, index) => slotHtml(cell, copy, index)).join('');
    return `<div class="tier-rule-cell${cell.missing ? ' missing' : ''}" data-ret="${esc(cell.ret)}" data-use="${esc(cell.use)}">
      <button type="button" class="tier-rule-sum" data-action="tier-rule-open"
        title="${esc(`${cell.use}：${matrix.meanings?.use?.[cell.use] || ''}`)}">
        <span class="tier-rule-use">${esc(cell.use)}</span>
        <span class="tier-rule-copies">${esc(summaryOf(cell))}</span>
        ${badgesOf(cell)}
      </button>
      <div class="tier-rule-edit" hidden>
        ${slots || '<p class="tier-note">这一格现在不要求任何副本。</p>'}
        <div class="tier-rule-line">
          <button type="button" class="tv-mini" data-action="tier-rule-add">＋ 加一份</button>
          <label class="tier-rule-flag"><input type="checkbox" data-action="tier-rule-keep"${cell.keep === 'index-only' ? ' checked' : ''}> 仅索引（不留实体）</label>
        </div>
        <p class="tier-note">规则路径里会记成 <code>base:${esc(key)}</code>；改完就地重算，不刷新页面。</p>
      </div>
    </div>`;
  };

  const rows = matrix.rows.map((ret) => `<div class="tier-rule-row">
    <div class="tier-rule-ret">${esc(ret)}<span class="tier-rule-ret-meaning">${esc(matrix.meanings?.ret?.[ret] || '')}</span></div>
    ${matrix.cells.filter((cell) => cell.ret === ret).map(cellHtml).join('')}
  </div>`).join('');

  return `<div class="tier-block" data-tier-block="rules">
    <div class="tier-block-title">规则矩阵 <span class="tier-count">点一格展开改</span></div>
    <p class="tier-note">行是保留等级 <code>ret</code>，列是使用方式 <code>use</code>；每格写「要几份、放哪层」，
    就是配置里的 <code>ruleEngine.baseMatrix</code>。
    ${matrix.missingCount ? `<b>${matrix.missingCount} 格缺失</b>，缺格会静默按兜底行处理——建议补齐。` : '九格齐全。'}</p>
    <div class="tier-rules">${rows}</div>
  </div>`;
}

/**
 * 矩阵标签：四个维度各认哪些值、每个值是什么意思。
 *
 * 单独成块挂到配置页：`ret:hard` 这种值没人看得懂，改规则之前必须先能查到释义；
 * 但它本身不是规则，跟「一格要几份」分开放，改矩阵时不会把释义挤在同一块里。
 */
function matrixLegendHtml(view) {
  const matrix = view.matrix;
  if (!matrix) return '';
  const legend = (dim, title) => {
    const items = Object.entries(matrix.meanings?.[dim] || {})
      .map(([value, text]) => `<span class="tier-legend-item"><b>${esc(value)}</b>${text ? ` ${esc(text)}` : ''}</span>`)
      .join('');
    return items
      ? `<div class="tier-legend-row"><span class="tier-legend-dim">${esc(dim)}</span><span class="tier-legend-title">${esc(title)}</span>${items}</div>`
      : '';
  };
  const thresholds = matrix.sizeThresholds || { small: 100, medium: 1024 };
  return `<div class="tier-block" data-tier-block="legend">
    <div class="tier-block-title">矩阵标签 <span class="tier-count">四个维度各认哪些值</span></div>
    <p class="tier-note">矩阵的行是 <code>ret</code>、列是 <code>use</code>；<code>size</code> 与 <code>sec</code> 不参与矩阵，
    只用来判体积档和触发护栏。值本身来自配置里的 <code>labels.&lt;dim&gt;.values</code>，后面的中文是 <code>meanings</code> 给的说明。</p>
    <div class="tier-legend">
      ${legend('ret', '保留等级（这个文件值不值得留）')}
      ${legend('use', '使用方式（平时怎么用它）')}
      ${legend('size', `体积档（按字节自动判：< ${esc(thresholds.small)} MB / ${esc(thresholds.small)}–${esc(thresholds.medium)} MB / > ${esc(thresholds.medium)} MB，打 size: 标签可覆盖）`)}
      ${legend('sec', '敏感度（不参与矩阵，只触发护栏）')}
      <div class="tier-legend-row"><span class="tier-legend-dim">默认值</span>
        <span class="tier-legend-item">没打标就是 <b>${esc(matrix.defaults?.ret || 'normal')}</b> · <b>${esc(matrix.defaults?.use || 'migration')}</b> · <b>${esc(matrix.defaults?.sec || 'normal')}</b></span></div>
    </div>
  </div>`;
}

/** 标签取值与未知格兜底：`labels` 认哪些值，以及认不出来时按哪一行走。 */
function labelsHtml(view) {
  const matrix = view.matrix;
  if (!matrix) return '';
  const labelRow = (dim, hint) => {
    const values = matrix.labels[dim].values;
    const chips = values.map((value) => `<span class="tier-chip on">${esc(value)}
      <button type="button" class="tier-chip-x" data-action="tier-label-del" data-dim="${dim}" data-value="${esc(value)}" title="删掉这个取值">×</button></span>`).join('');
    return `<div class="tier-label-row">
      <span class="tier-label-dim">${esc(dim)}</span>
      ${chips}
      <input type="text" class="tier-label-input" data-label-dim="${dim}" placeholder="${esc(hint)}" size="8">
      <button type="button" class="tv-mini" data-action="tier-label-add" data-dim="${dim}">加</button>
    </div>`;
  };

  const unknown = matrix.unknownCell;
  const unknownOptions = matrix.rows.map((ret) => (
    `<option value="${esc(ret)}"${ret === unknown.to ? ' selected' : ''}>${esc(ret)}</option>`
  )).join('');

  return `<div class="tier-block" data-tier-block="labels">
    <div class="tier-block-title">标签取值 <span class="tier-count">加值自动补矩阵</span></div>
    <p class="tier-note">这里是 <code>labels</code> 认哪些值：<code>ret:xxx</code> / <code>use:xxx</code> 打在目录上会被整棵子树继承。
    加一个新取值会自动按 <code>normal</code> 补齐矩阵缺格；删取值会连带删掉对应行列。</p>
    ${labelRow('ret', '如 archive')}
    ${labelRow('use', '如 archive')}
    <p class="tier-note">标签里写了上面没有的值（例如 <code>ret:archive</code> 但 ret 没登记 <code>archive</code>），
    这个值会被丢掉，再按下面选的那一行兜底——所以加完值记得核对这里。</p>
    <div class="tier-label-row">
      <span class="tier-label-dim">未知格</span>
      <select data-action="tier-unknown-cell" title="标签值不在 labels 里时按哪一行兜底">${unknownOptions}</select>
      <label class="tier-rule-flag"><input type="checkbox" data-action="tier-unknown-audit"${unknown.audit ? ' checked' : ''}> 审计告警</label>
      ${unknown.legacy ? '<span class="tier-hint-inline">配置里还是旧的说明文字，代码不读它；改一下这里才会真正生效</span>' : ''}
    </div>
  </div>`;
}

/** 标签别名：普通标签 → 维度标签。 */
function aliasHtml(view) {
  const matrix = view.matrix;
  if (!matrix) return '';
  const aliasDimSelect = (alias, dim) => {
    const values = matrix.dimValues?.[dim] || [];
    const current = alias.dims?.[dim] || '';
    const options = ['<option value="">—</option>'].concat(values.map((value) => (
      `<option value="${esc(value)}"${value === current ? ' selected' : ''}>${esc(value)}</option>`
    ))).join('');
    return `<select data-action="tier-alias-dim" data-alias="${esc(alias.alias)}" data-dim="${dim}"
      title="${esc(dim)}：${esc(matrix.meanings?.[dim]?.[current] || '不映射这一维')}">${options}</select>`;
  };
  const aliasRows = (matrix.aliases || []).map((alias) => {
    const mapped = ALIAS_PREVIEW_ORDER.filter((dim) => alias.dims?.[dim])
      .map((dim) => `${dim}:${alias.dims[dim]}`).join(' ');
    return `<div class="tier-alias-row" data-alias="${esc(alias.alias)}">
      <span class="tier-alias-name" title="匹配时不分大小写">${esc(alias.alias)}</span>
      ${ALIAS_PREVIEW_ORDER.map((dim) => aliasDimSelect(alias, dim)).join('')}
      <span class="tier-alias-map">${mapped ? esc(mapped) : '未映射'}</span>
      <button type="button" class="tier-chip-x" data-action="tier-alias-del" data-alias="${esc(alias.alias)}" title="删掉这条别名">×</button>
    </div>`;
  }).join('');
  return `<div class="tier-block" data-tier-block="alias">
    <div class="tier-block-title">标签别名 <span class="tier-count">普通标签 → 维度标签</span></div>
    <p class="tier-note">ufs 里的普通标签（如 <code>ARCHIVE</code>、<code>备份</code>）在这里映射成维度标签。
    配成 <code>ARCHIVE → ret:normal + use:rare</code> 后，只打了 <code>ARCHIVE</code> 的文件就按 <code>normal.rare</code> 那格去落副本，
    不用回头给每个文件补 <code>ret:</code>/<code>use:</code>。同一个文件若自己也写了维度标签，以文件上写的为准；别名匹配不分大小写。</p>
    ${aliasRows || '<p class="tier-note">还没有别名。下面加一个，例如 <code>ARCHIVE</code>。</p>'}
    <div class="tier-label-row">
      <span class="tier-label-dim">新别名</span>
      <input type="text" class="tier-label-input" data-alias-input placeholder="如 ARCHIVE" size="12">
      <button type="button" class="tv-mini" data-action="tier-alias-add">加</button>
      <span class="tier-hint-inline">加完先点它右边四个下拉选映射；只加名字不选映射等于没生效</span>
    </div>
  </div>`;
}

/**
 * 分层页上的「配置」只是一行摘要 + 入口。
 *
 * 层位、规则、矩阵标签、取值、别名这五块都能改配置，改一次就写一次数据同步组；
 * 它们已经独立成页（`此电脑 → 分层配置`），这一页只负责「按配置评估」。
 * 同一份表单在两处各画一遍，迟早有一处漏改；这里只给结论，要改就点进去。
 */
function configSummaryHtml(view) {
  const path = view.editor?.path || TIER_CONFIG_PATH;
  if (view.missingConfig) {
    return `<div class="tier-block" data-tier-block="config">
      <div class="tier-block-title">分层配置</div>
      <p class="tier-note">还没有配置：层位、规则、标签已独立成一页，那一页可以按本机盘生成草稿，改完写回数据同步组。</p>
      <div class="tier-label-row">
        <button type="button" class="tv-mini" data-action="tier-open-config">打开分层配置</button>
        <span class="tier-hint-inline">写在 <span class="mono">${esc(path)}</span></span>
      </div>
    </div>`;
  }
  const matrix = view.matrix;
  const tiers = Array.isArray(view.editor?.tiers) ? view.editor.tiers.length : 0;
  const cells = matrix ? matrix.cells.length : 0;
  const missing = matrix ? matrix.missingCount : 0;
  const values = matrix ? matrix.labels.ret.values.length + matrix.labels.use.values.length : 0;
  const aliases = matrix ? matrix.aliases.length : 0;
  const bits = [`${tiers} 层`, `${cells} 格${missing ? `（缺 ${missing}）` : ''}`, `取值 ${values}`, `别名 ${aliases}`];
  return `<div class="tier-block" data-tier-block="config">
    <div class="tier-block-title">分层配置 <span class="tier-count">${esc(bits.join(' · '))}</span></div>
    <p class="tier-note">层位设置、规则矩阵、矩阵标签、标签取值、标签别名都在<b>独立页</b>里改，
    每一改都直接写回数据同步组的 <span class="mono">${esc(path)}</span>。
    这一页只按配置评估：不在这里改规则，也不在改完配置后自动搬文件。</p>
    <div class="tier-label-row">
      <button type="button" class="tv-mini" data-action="tier-open-config">打开分层配置</button>
      <span class="tier-hint-inline">改完回到这一页刷新，即按新规则重算</span>
    </div>
  </div>`;
}

/** 配置页缺配置时的引导：在这一页就地生成草稿，不用回看板。 */
function configMissingHtml(view) {
  if (!view.connected) {
    return `<div class="tier-block" data-tier-block="editor">
      <div class="tier-block-title">同步组还没连上</div>
      <p class="tier-note">配置读写都离不开数据同步组：这份文件在组里的 <span class="mono">${esc(view.path)}</span>。
      先点顶部<b>同步收藏</b>连上组，再回来点「重读配置」。</p>
    </div>`;
  }
  return `<div class="tier-block" data-tier-block="editor">
    <div class="tier-block-title">还没有分层配置</div>
    <p class="tier-note">这份配置里只有两样东西：<b>每个层放在哪个卷</b>（<code>tiers[].disks</code>）和
    <b>什么文件该有几份、放哪个层</b>（<code>ruleEngine</code>）。规则部分模板里已经写好了，
    所以真正要填的只是盘位。</p>
    <p class="tier-note">懒得填就生成一份：取仓库模板 + 按本机盘的类型猜层位（内置盘 → Hot/Stage，外接 USB 盘 → Cold），
    写到 <code>${esc(view.path)}</code>，之后在这一页随便改。</p>
    <p class="tier-note"><button type="button" class="tv-mini" data-action="tier-gen-config">生成草稿配置</button>
    <span class="tier-hint-inline">Archive 要求异地，不会自动填——那一层留空，等你指定外置/远程盘。</span></p>
  </div>`;
}

/**
 * 配置页顶部的「写到哪、推没推上去」。
 *
 * 改一行就写一次组，所以「写进本机副本」和「已经推到远端」必须是两句话说：
 * 后端离线时 writeFile 会成功、flush 会失败，这时候页面写「已保存」会让人以为别的设备马上能看见。
 */
function configSyncHtml(view) {
  const rows = [];
  rows.push(`写到 <code>${esc(view.path)}</code>（数据同步组）。`);
  if (!view.connected) rows.push('<b>同步组未连接：这一页只读，改不了配置。</b>');
  const sync = view.sync;
  if (sync) {
    const at = esc(when(sync.at));
    rows.push(sync.synced
      ? `上次保存 ${at}：已写入并推送到远端。`
      : `上次保存 ${at}：<b>只写进本机副本，还没推送</b>（${esc(sync.reason || '原因未知')}）——后端恢复前别的设备看不到这次改动。`);
  } else {
    rows.push('这一次还没保存过：下面显示的是组里现有配置。');
  }
  if (Array.isArray(view.degraded) && view.degraded.length) {
    rows.push(view.degraded.map((line) => esc(line)).join('；'));
  }
  return `<div class="tier-block" data-tier-block="sync">
    <div class="tier-block-title">保存与同步 <span class="tier-count">${view.connected ? '组已连接' : '组未连接'}</span></div>
    <p class="tier-note">${rows.join('<br>')}</p>
  </div>`;
}

/** 分层配置独立页：五块配置编辑，按顺序排。 */
export function renderConfigHtml(view) {
  return `<div class="stage-tools tier-tools">
      <span class="tier-tools-title">分层配置</span>
      <span class="tier-tools-sub">${esc(view.missingConfig ? (view.connected ? '缺配置' : '未连接') : `读到 ${when(view.generatedAt)}`)}</span>
      <button type="button" class="tv-mini" data-action="tier-config-refresh">重读配置</button>
      <!-- 缺配置 / 组没连上时整块层位设置是空态，入口不能跟着消失，所以工具条上再挂一个。 -->
      <button type="button" class="tv-mini" data-action="tier-open-host-disks" title="盘 / 卷 / 别名 / 网盘一页看完，不依赖数据组">主机磁盘</button>
    </div>
    <div class="stage-scroll tier-scroll">
      ${configSyncHtml(view)}
      ${view.missingConfig ? configMissingHtml(view) : `${tierEditorHtml(view)}${rulesHtml(view)}${matrixLegendHtml(view)}${labelsHtml(view)}${aliasHtml(view)}`}
    </div>`;
}

/**
 * 配置页按块给 HTML：和看板共用 patchTierStage，改一行只换对应块。
 *
 * 缺配置时 `editor` 位置放引导块（同名的块），生成之后直接被层位设置替换掉。
 */
export function configBlocks(view) {
  return {
    sync: configSyncHtml(view),
    editor: view.missingConfig ? configMissingHtml(view) : tierEditorHtml(view),
    rules: view.missingConfig ? '' : rulesHtml(view),
    legend: view.missingConfig ? '' : matrixLegendHtml(view),
    labels: view.missingConfig ? '' : labelsHtml(view),
    alias: view.missingConfig ? '' : aliasHtml(view),
  };
}

export function configSidebarHtml(view) {
  const matrix = view.matrix;
  const tiers = Array.isArray(view.editor?.tiers) ? view.editor.tiers.length : 0;
  const cells = matrix ? `${matrix.cells.length} 格${matrix.missingCount ? `（缺 ${matrix.missingCount}）` : '（齐全）'}` : '规则未读到';
  const values = matrix ? `取值 ${matrix.labels.ret.values.length + matrix.labels.use.values.length} 个 · 别名 ${matrix.aliases.length} 条` : '';
  const syncLine = view.sync
    ? (view.sync.synced ? `上次保存已推送 · ${when(view.sync.at)}` : `上次保存未推送 · ${when(view.sync.at)}`)
    : '这次还没保存过';
  return `<div class="side-title">分层配置</div>
    <div class="side-empty">${esc(view.missingConfig ? '还没有配置' : `${tiers} 层 · ${cells}`)}</div>
    <div class="side-empty">${esc(values)}</div>
    <div class="side-empty">${esc(syncLine)}</div>
    <div class="side-empty">${esc(view.connected ? '写回数据同步组' : '数据组未连接，只读')}</div>`;
}

export function renderTierHtml(view) {
  return `<div class="stage-tools tier-tools">
      <span class="tier-tools-title">分层存储</span>
      <span class="tier-tools-sub">${view.missingConfig ? '缺配置' : `评估于 ${esc(when(view.generatedAt))}`}</span>
      <button type="button" class="tv-mini" data-action="tier-open-config">分层配置</button>
      <button type="button" class="tv-mini" data-action="tier-refresh">重新评估</button>
    </div>
    <div class="stage-scroll tier-scroll">
      ${view.missingConfig ? '' : cardsHtml(view)}
      ${fleetHtml(view)}
      ${view.missingConfig ? missingConfigHtml(view) : `${alertsHtml(view)}${groupsHtml(view)}${rebalanceHtml(view)}${redundancyHtml(view)}${retireSummaryHtml(view)}${reconcileHtml(view)}${layoutSummaryHtml(view)}${queueHtml(view)}${devicesHtml(view)}`}
      ${configSummaryHtml(view)}
    </div>`;
}

/**
 * 按块给 HTML：改配置后只换该换的块，不整页重画。
 *
 * 每个块都是自包含的（不发请求、不依赖别块的 DOM），所以可以逐块 replace；
 * 空串表示这块现在不该存在（例如没有告警），调用方据此把它摘掉。
 */
export function tierBlocks(view) {
  return {
    cards: view.missingConfig ? '' : cardsHtml(view),
    fleet: fleetHtml(view),
    alerts: view.missingConfig ? '' : alertsHtml(view),
    groups: view.missingConfig ? '' : groupsHtml(view),
    rebalance: view.missingConfig ? '' : rebalanceHtml(view),
    redundancy: view.missingConfig ? '' : redundancyHtml(view),
    retire: view.missingConfig ? '' : retireSummaryHtml(view),
    reconcile: view.missingConfig ? '' : reconcileHtml(view),
    layout: view.missingConfig ? '' : layoutSummaryHtml(view),
    queue: view.missingConfig ? '' : queueHtml(view),
    devices: view.missingConfig ? '' : devicesHtml(view),
    config: configSummaryHtml(view),
  };
}

export function tierSidebarHtml(view) {
  const summary = view.missingConfig ? '待配置' : `${view.summary.files} 个文件 · ${view.queue.length} 条待写`;
  const totals = view.fleet?.totals;
  const fleetLine = totals
    ? `${totals.hosts} 台主机 · ${totals.disks} 盘 · ${totals.volumes} 卷${totals.freeBytes == null ? '' : ` · 剩 ${formatBytes(totals.freeBytes)}`}`
    : '还没读到主机与磁盘';
  return `<div class="side-title">分层存储</div>
    <div class="side-item" data-action="tier-open-config"><span class="icon icon-dir"></span>分层配置（层位/规则/标签）</div>
    <div class="side-empty">${esc(summary)}</div>
    <div class="side-empty">${esc(fleetLine)}</div>
    <div class="side-empty">只读评估，不复制、不删除、不改标签。</div>`;
}

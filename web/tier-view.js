// 分层存储看板的纯渲染层：输入视图模型，输出 HTML 字符串。
// 刻意不 import 任何浏览器模块（只有 DOM 字符串拼接），这样 Node 里能直接单测，
// 也让「能测的渲染」和「上线的渲染」是同一份代码。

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

export const TIER_CONFIG_PATH = 'app_data/tier/config/tier-config.json';

function cardHtml(label, value, hint, tone = '') {
  return `<div class="tier-card${tone ? ` ${tone}` : ''}">
    <div class="tier-card-label">${esc(label)}</div>
    <div class="tier-card-value">${value}</div>
    <div class="tier-card-hint">${esc(hint)}</div>
  </div>`;
}

function missingConfigHtml(view) {
  return `<div class="tier-block">
    <div class="tier-block-title">还没有分层配置</div>
    <p class="tier-note">看板不会自己造配置。在数据同步组里放一份 <code>${esc(TIER_CONFIG_PATH)}</code>，刷新本页即可评估。
    仓库里的模板是 <code>configs/tier-config.template.json</code>，把 <code>tiers[].disks</code> 填成真实卷之后就能算出目标布局。</p>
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
  return `<div class="tier-cards">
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
    return `<div class="tier-block"><div class="tier-block-title">主机与磁盘</div><p class="tier-note">还没读到任何主机或磁盘：连上数据同步组后会按本机自动登记。</p></div>`;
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

  return `<div class="tier-block">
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
  return `<div class="tier-block"><div class="tier-block-title">告警与降级</div><ul class="tier-alerts">${rows.join('')}</ul></div>`;
}

function queueHtml(view) {
  // 这一页的用处就是「把要做的事全摆出来」，所以默认不截断；上限只是防极端数据把 DOM 撑爆。
  const QUEUE_RENDER_LIMIT = 2000;
  const rows = (view.queue || []).slice(0, QUEUE_RENDER_LIMIT);
  if (!rows.length) {
    return `<div class="tier-block"><div class="tier-block-title">待写动作</div><p class="tier-note">${view.summary.files ? '当前布局已满足配置，没有待写动作。' : '没有可评估的文件（ufs 快照为空）。'}</p></div>`;
  }
  const body = rows.map((row) => {
    const title = row.executable
      ? `${row.sourcePath || '源路径未知'} → ${row.targetLetter || '?'}:\\zip-tiers\\${row.to}\\${row.year || '?'}\\${row.rel || ''}`
      : (row.blockers || []).join('；');
    const action = row.executable
      ? `<button type="button" class="tv-mini tier-run" data-action="tier-copy" data-file-key="${esc(row.fileKey)}" data-disk-id="${esc(row.diskId)}" data-tier="${esc(row.to)}" title="${esc(title)}">复制</button>`
      : `<span class="tier-blocked" title="${esc(title)}">不可执行</span>`;
    return `<tr>
      <td class="tier-file" title="${esc(row.fileKey)}">${esc(row.name)}</td>
      <td class="num">${esc(formatBytes(row.size))}</td>
      <td>${esc(row.from)} → <b>${esc(row.to)}</b></td>
      <td class="mono">${esc(row.diskId.replace(/^vol:/, ''))}</td>
      <td>${row.encrypted ? '加密' : '—'}</td>
      <td class="num">${row.copies == null ? '—' : row.copies}</td>
      <td class="tier-reason" title="${esc(row.reason)}">${esc(row.reason)}</td>
      <td class="tier-action">${action}</td>
    </tr>`;
  }).join('');
  const runnable = (view.queue || []).filter((row) => row.executable).length;
  return `<div class="tier-block">
    <div class="tier-block-title">待写动作 <span class="tier-count">${view.queue.length} 条${view.queue.length > rows.length ? `，显示前 ${rows.length}` : ''} · 可点执行 ${runnable}</span></div>
    <p class="tier-note">点「复制」只做一件事：把这个文件复制到目标盘 <code>zip-tiers</code> 下、校验 hash、写一条副本记录。不删源文件，不批量。</p>
    <div class="tier-table-wrap"><table class="tier-table">
      <thead><tr><th>文件</th><th class="num">体积</th><th>迁往</th><th>目标盘</th><th>加密</th><th class="num">已有副本</th><th>依据</th><th class="tier-action-head">操作</th></tr></thead>
      <tbody>${body}</tbody>
    </table></div>
  </div>`;
}

function devicesHtml(view) {
  if (!view.devices?.length) {
    return `<div class="tier-block"><div class="tier-block-title">盘与层</div><p class="tier-note">配置里还没有登记任何盘。</p></div>`;
  }
  const body = view.devices.map((device) => `<tr>
      <td>${esc(device.tier)}</td>
      <td class="mono">${esc(device.diskId.replace(/^vol:/, ''))}</td>
      <td>${device.hostname ? esc(device.hostname) : '—'}</td>
      <td>${device.letter ? esc(`${device.letter}:`) : '—'}</td>
      <td>${device.online === null ? '未知' : (device.online ? '在线' : '离线')}</td>
      <td class="num">${device.usedPercent == null ? '—' : `${device.usedPercent.toFixed(1)}%`}</td>
      <td class="num tier-col-opt">${device.sizeBytes == null ? '—' : esc(formatBytes(device.sizeBytes))}</td>
      <td class="tier-col-opt">${device.isSyncDisk ? '同步盘' : ''}${device.offsite ? (device.isSyncDisk ? ' · 异地' : '异地') : ''}${!device.isSyncDisk && !device.offsite ? '—' : ''}</td>
      <td>${esc(device.trust)}</td>
    </tr>`).join('');
  return `<div class="tier-block">
    <div class="tier-block-title">盘与层</div>
    <div class="tier-table-wrap"><table class="tier-table">
      <thead><tr><th>层</th><th>盘</th><th>主机</th><th>盘符</th><th>状态</th><th class="num">已用</th><th class="num tier-col-opt">容量</th><th class="tier-col-opt">属性</th><th>信任</th></tr></thead>
      <tbody>${body}</tbody>
    </table></div>
  </div>`;
}

export function renderTierHtml(view) {
  return `<div class="stage-tools tier-tools">
      <span class="tier-tools-title">分层存储</span>
      <span class="tier-tools-sub">${view.missingConfig ? '缺配置' : `评估于 ${esc(when(view.generatedAt))}`}</span>
      <button type="button" class="tv-mini" data-action="tier-refresh">重新评估</button>
    </div>
    <div class="stage-scroll tier-scroll">
      ${view.missingConfig ? '' : cardsHtml(view)}
      ${fleetHtml(view)}
      ${view.missingConfig ? missingConfigHtml(view) : `${alertsHtml(view)}${queueHtml(view)}${devicesHtml(view)}`}
    </div>`;
}

export function tierSidebarHtml(view) {
  const summary = view.missingConfig ? '待配置' : `${view.summary.files} 个文件 · ${view.queue.length} 条待写`;
  const totals = view.fleet?.totals;
  const fleetLine = totals
    ? `${totals.hosts} 台主机 · ${totals.disks} 盘 · ${totals.volumes} 卷${totals.freeBytes == null ? '' : ` · 剩 ${formatBytes(totals.freeBytes)}`}`
    : '还没读到主机与磁盘';
  return `<div class="side-title">分层存储</div>
    <div class="side-empty">${esc(summary)}</div>
    <div class="side-empty">${esc(fleetLine)}</div>
    <div class="side-empty">只读评估，不复制、不删除、不改标签。</div>`;
}
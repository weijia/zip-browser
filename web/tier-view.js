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
  return `<div class="tier-cards">
    ${cardHtml('Stage 用水位', esc(stageValue), stageHint, worst >= stage.warnPercent ? 'warn' : '')}
    ${cardHtml('待写动作', String(view.cards.queue.total), view.cards.queue.pendingLanded ? '来自 pending 队列' : 'pending 未落地，为规则算出的差量')}
    ${cardHtml('在线盘', `${view.cards.online.online}/${view.cards.online.total}`, '已登记 tier 的盘当前挂载情况')}
    ${cardHtml('校验异常', String(view.cards.verify.anomalies), 'copies 里 conflict / missing 的记录数', view.cards.verify.anomalies ? 'warn' : '')}
    ${cardHtml('检查文件', String(view.summary.files), `${formatBytes(view.summary.bytes)} · 仅限进过 ufs 快照的文件`)}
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
  const rows = (view.queue || []).slice(0, 200);
  if (!rows.length) {
    return `<div class="tier-block"><div class="tier-block-title">待写动作</div><p class="tier-note">${view.summary.files ? '当前布局已满足配置，没有待写动作。' : '没有可评估的文件（ufs 快照为空）。'}</p></div>`;
  }
  const body = rows.map((row) => `<tr>
      <td class="tier-file" title="${esc(row.fileKey)}">${esc(row.name)}</td>
      <td class="num">${esc(formatBytes(row.size))}</td>
      <td>${esc(row.from)} → <b>${esc(row.to)}</b></td>
      <td class="mono">${esc(row.diskId.replace(/^vol:/, ''))}</td>
      <td>${row.encrypted ? '加密' : '—'}</td>
      <td class="tier-reason" title="${esc(row.reason)}">${esc(row.reason)}</td>
    </tr>`).join('');
  return `<div class="tier-block">
    <div class="tier-block-title">待写动作 <span class="tier-count">${view.queue.length} 条${view.queue.length > rows.length ? `，显示前 ${rows.length}` : ''}</span></div>
    <div class="tier-table-wrap"><table class="tier-table">
      <thead><tr><th>文件</th><th class="num">体积</th><th>迁往</th><th>目标盘</th><th>加密</th><th>依据</th></tr></thead>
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
      <td>${device.letter ? esc(`${device.letter}:`) : '—'}</td>
      <td>${device.online === null ? '未知' : (device.online ? '在线' : '离线')}</td>
      <td class="num">${device.usedPercent == null ? '—' : `${device.usedPercent.toFixed(1)}%`}</td>
      <td>${device.isSyncDisk ? '同步盘' : ''}${device.offsite ? (device.isSyncDisk ? ' · 异地' : '异地') : ''}${!device.isSyncDisk && !device.offsite ? '—' : ''}</td>
      <td>${esc(device.trust)}</td>
    </tr>`).join('');
  return `<div class="tier-block">
    <div class="tier-block-title">盘与层</div>
    <div class="tier-table-wrap"><table class="tier-table">
      <thead><tr><th>层</th><th>盘</th><th>盘符</th><th>状态</th><th class="num">已用</th><th>属性</th><th>信任</th></tr></thead>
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
      ${view.missingConfig ? missingConfigHtml(view) : `${cardsHtml(view)}${alertsHtml(view)}${queueHtml(view)}${devicesHtml(view)}`}
    </div>`;
}

export function tierSidebarHtml(view) {
  const summary = view.missingConfig ? '待配置' : `${view.summary.files} 个文件 · ${view.queue.length} 条待写`;
  return `<div class="side-title">分层存储</div>
    <div class="side-empty">${esc(summary)}</div>
    <div class="side-empty">只读评估，不复制、不删除、不改标签。</div>`;
}
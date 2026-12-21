// 网盘「远端索引」页的取数与挂载。
//
// 数据只有两处来源，都不发网络请求到远端：
// - `/api/drives`：网盘登记（名字 / 后端 / 根 URL / 本地缓存目录）
// - 副本账 `copyViewIndex()`：每条形如「某份内容写在 <targetId> 的 <remotePath>」
// 树怎么建、HTML 怎么拼都在 net-index-model.js（纯函数，Node 里能测）。

import { copyViewIndex, refreshCopyView } from './copy-view.js';
import { getDataGroupFs, waitForDataGroupFs } from './manifest-sync.js';
import { bareTargetId, buildRemoteTree, netIndexHtml, netIndexStatsText } from './net-index-model.js';
import { leaveTierPages } from './tier-dashboard.js';

let hooks = {};
// 当前挂的是哪个网盘：数据组晚上线时，重画要能确认「用户还停在这一页」。
let currentDir = '';

/** app.js 注入：`api(url)` 带 token 取 JSON，`navigate(target)` 换页，`status(text)` 写底栏。 */
export function initNetIndex(options = {}) {
  hooks = options || {};
  return hooks;
}

/** 网盘登记 → 页面上要用的那份；找不到就只留 dir，页面照实说「登记读不到」。 */
async function entryFor(dir) {
  try {
    const data = await hooks.api?.('/api/drives');
    const list = Array.isArray(data?.networkDrives) ? data.networkDrives : [];
    return list.find((item) => bareTargetId(item?.dir) === dir) || null;
  } catch {
    return null;
  }
}

export async function renderNetIndexPage(target = {}) {
  // 接管 stage：分层看板的后台核对别再把退役块补画到这一页上。
  leaveTierPages();
  const dir = bareTargetId(target.dir || target.path || '');
  const stage = document.getElementById('stage');
  if (stage) {
    stage.innerHTML = `<div class="stage-tools tier-tools">
        <span class="tier-tools-title">${dir ? `${dir} · 远端索引` : '远端索引'}</span>
        <span class="tier-tools-sub">正在读副本账…</span>
      </div>
      <div class="stage-scroll tier-scroll"><div class="tier-block"><p class="tier-note">副本账在数据组里，第一次进这一页要读一遍（数据组没连上会读不到）。</p></div></div>`;
  }
  if (!dir) {
    throw new Error('这个入口没带上是哪个网盘（缺 dir），从「此电脑」的网盘卡片点进来看');
  }
  currentDir = dir;
  const entry = await entryFor(dir);
  let index = copyViewIndex();
  // 副本账还没读过（首屏连接刚完成时常见）：读一次再建树，否则会拿空索引画成「账上还没有记录」。
  if (!(index?.byRemote instanceof Map) || index.byRemote.size === 0) {
    await refreshCopyView();
    index = copyViewIndex();
  }
  const model = buildRemoteTree(index?.byRemote || new Map(), { targetId: dir });
  // 「空」有两种：整本账还没读到（数据组没连上），和读到了但这个网盘 0 条。页面上不能混着说。
  const ledgerMissing = !(index?.byRemote instanceof Map) || index.byRemote.size === 0;
  const emptyReason = model.entries ? '' : (ledgerMissing ? 'no-copies' : 'no-entries');
  if (stage) {
    stage.innerHTML = netIndexHtml(model, {
      label: entry?.label || entry?.name || dir,
      backend: entry?.backend || '',
      url: entry?.url || '',
      cachePath: entry?.path || '',
      emptyReason,
    });
  }
  // 数据组是晚于首屏建立的：还没连上就等它，连上后重读一次再画。
  // 只在「真的还没连上」时等，避免连上之后仍然 0 条时自己循环自己。
  if (emptyReason === 'no-copies' && !getDataGroupFs()) {
    waitForDataGroupFs(30000)
      .then(() => {
        if (currentDir === dir && document.getElementById('netIndexStage')) {
          return renderNetIndexPage({ ...target, dir, path: dir });
        }
        return null;
      })
      .catch(() => { /* 连不上就停在「还没读到副本账」，用户可手动重试 */ });
  }
  hooks.status?.(`就绪 · 远端索引 ${netIndexStatsText(model, emptyReason)}`);
  return model;
}

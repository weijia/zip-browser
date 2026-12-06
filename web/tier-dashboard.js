// 分层存储状态看板（只读）的 IO 与挂载层。
//
// 所有数字都从「已经在同步组里的结构」现算：ufs 节点快照 + ufs-tags + copies + /api/hostinfo。
// 不写任何新文件、不发写请求、不缓存结论 —— 刷新一次就是一次重新评估。
// 算不出来就明说「降级」，绝不用 0 冒充「一切正常」。
//
// 分工：tier-model 负责算（纯函数），tier-view 负责拼 HTML（纯字符串），本文件只负责取数与挂载。

import { getDataGroupFs, getConnectedFs } from './manifest-sync.js';
import { listBundleYears, listBundles, readBundle } from './ufs-store.js';
import { readUfsTags } from './tags-sharded.js';
import { readAllCopyRecords, buildCopyIndex } from './copy-store.js';
import { hostDisksCachedDoc } from './host-disks-panel.js';
import { createDeviceRegistryStore } from './device-registry-store.js';
import { composeTierView, resolveNodeTags, fileKeyForNode } from './tier-model.js';
import { runCopyAction, runCopyGroup, buildDraftConfig, writeTierConfig, tierEditorModel, toggleTierDisk } from './tier-actions.js';
import { renderTierHtml, tierSidebarHtml, when, TIER_CONFIG_PATH, TIER_CONFIG_LEGACY_PATH } from './tier-view.js';

const CONFIG_FALLBACKS = [TIER_CONFIG_PATH, TIER_CONFIG_LEGACY_PATH];

let hooks = {};
let cache = null;
let loading = null;
let lastHostInfo = null;
let lastRawConfig = null;

export function initTierDashboard(options = {}) {
  hooks = options;
  document.getElementById('tierBtn')?.addEventListener('click', () => {
    if (typeof hooks.navigate === 'function') hooks.navigate({ kind: 'tier', path: '/' });
  });
  // 一次性委托：stage 每次渲染都会换内容，但 stage 元素本身不变。
  document.addEventListener('click', (event) => {
    const refresh = event.target?.closest?.('[data-action="tier-refresh"]');
    if (refresh) {
      event.preventDefault();
      cache = null;
      renderTierDashboard({ kind: 'tier', path: '/refresh' }).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const dirToggle = event.target?.closest?.('[data-action="tier-dir-toggle"]');
    if (dirToggle) {
      event.preventDefault();
      toggleDirRow(dirToggle);
      return;
    }
    const genButton = event.target?.closest?.('[data-action="tier-gen-config"]');
    if (genButton) {
      event.preventDefault();
      generateConfig(genButton).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const toggleChip = event.target?.closest?.('[data-action="tier-disk-toggle"]');
    if (toggleChip) {
      event.preventDefault();
      toggleDisk(toggleChip).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const copyGroupButton = event.target?.closest?.('[data-action="tier-copy-group"]');
    if (copyGroupButton) {
      event.preventDefault();
      runGroupCopy(copyGroupButton).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
      return;
    }
    const copyButton = event.target?.closest?.('[data-action="tier-copy"]');
    if (copyButton) {
      event.preventDefault();
      runOneCopy(copyButton).catch((error) => {
        if (typeof hooks.status === 'function') hooks.status(error?.message || String(error), true);
      });
    }
  });
}

/**
 * 点目录行的三角：折叠 / 展开这棵子树。纯 DOM 操作，不重算、不发请求——
 * 一万行明细重绘一次要几秒，折叠这种事必须立刻有反馈。
 */
function toggleDirRow(button) {
  const id = button.dataset.dirId;
  const table = button.closest('table');
  if (!id || !table) return;
  const collapsed = button.dataset.collapsed === '1';
  const next = !collapsed;
  button.dataset.collapsed = next ? '1' : '0';
  button.classList.toggle('collapsed', next);
  button.setAttribute('aria-expanded', collapsed ? 'true' : 'false');
  // 一行该不该露，只看它所有祖先（含刚点的这一层）是不是都开着；
  // 这样展开子目录不会把折叠的父级内容顶出来。
  const isOpen = (ancestor) => table.querySelector(`tr[data-dir-id="${ancestor}"]`)
    ?.querySelector('[data-action="tier-dir-toggle"]')?.dataset.collapsed !== '1';
  for (const row of table.querySelectorAll('tr[data-ancestry]')) {
    const ancestors = String(row.dataset.ancestry || '').split(' ').filter(Boolean);
    if (!ancestors.includes(id)) continue;
    row.hidden = !ancestors.every(isOpen);
  }
}

/** 页面上的一条动作被点中：执行 → 重读快照，让这条从「待写」里消失。 */
async function runOneCopy(button) {
  if (button.dataset.running === '1') return;
  const row = findQueueRow(button.dataset.fileKey, button.dataset.diskId, button.dataset.tier);
  if (!row) {
    if (typeof hooks.status === 'function') hooks.status('这条动作已经从清单里消失了，刷新一下再看', true);
    return;
  }
  button.dataset.running = '1';
  button.disabled = true;
  const label = button.textContent;
  button.textContent = '复制中…';
  try {
    const result = await runCopyAction(row, { api: hooks.api, status: hooks.status });
    if (result.ok) {
      // 记账成功后重新评估：diffSpec 认到这份副本，本条自然从队列里消失。
      cache = null;
      await renderTierDashboard({ kind: 'tier', path: '/refresh' });
      return;
    }
    if (typeof hooks.status === 'function') hooks.status(result.message, true);
  } finally {
    button.dataset.running = '';
    button.disabled = false;
    button.textContent = label;
  }
}

/** 整组执行：一次请求搬完一个目录，成功多少就记多少账。 */
async function runGroupCopy(button) {
  if (button.dataset.running === '1') return;
  const group = findGroup(button.dataset.groupKey);
  if (!group) {
    if (typeof hooks.status === 'function') hooks.status('这一组已经从清单里消失了，刷新一下再看', true);
    return;
  }
  button.dataset.running = '1';
  button.disabled = true;
  const label = button.textContent;
  button.textContent = '搬移中…';
  try {
    const result = await runCopyGroup(group, { api: hooks.api, status: hooks.status });
    if (result.ok) {
      cache = null;
      await renderTierDashboard({ kind: 'tier', path: '/refresh' });
      return;
    }
    if (typeof hooks.status === 'function') hooks.status(result.message, true);
  } finally {
    button.dataset.running = '';
    button.disabled = false;
    button.textContent = label;
  }
}

/** 从当前视图里按 key 找回分组（页面不存第二份状态）。 */
function findGroup(key) {
  if (!key) return null;
  return (cache?.groups || []).find((group) => group.key === key) || null;
}

/** 生成草稿配置：模板（服务端只读提供）+ 按本机盘类型推荐的层位 → 写进数据组。 */
async function generateConfig(button) {
  if (button.dataset.running === '1') return;
  const label = button.textContent;
  button.dataset.running = '1';
  button.disabled = true;
  button.textContent = '生成中…';
  try {
    if (typeof hooks.status === 'function') hooks.status('正在取配置模板…');
    const template = await hooks.api('/api/tier/config-template');
    const { config, notes } = buildDraftConfig({ template, hostInfo: lastHostInfo });
    const written = await writeTierConfig(config);
    if (typeof hooks.status === 'function') hooks.status(`已写入 ${written}：${notes.join('；')}`);
    // 写完立刻重算：能算出动作就直接列出来，算不出来（层位留空）也会说明原因。
    lastRawConfig = config;
    cache = null;
    await renderTierDashboard({ rawConfig: config });
  } finally {
    button.dataset.running = '';
    button.disabled = false;
    button.textContent = label;
  }
}

/** 点一下层位按钮：改 tiers[].disks → 立刻写回数据组 → 重算。 */
async function toggleDisk(chip) {
  if (chip.dataset.running === '1') return;
  const tier = chip.dataset.tier;
  const volumeId = chip.dataset.volume;
  const wantOn = chip.dataset.on !== '1';
  if (!lastRawConfig) {
    if (typeof hooks.status === 'function') hooks.status('还没有配置，先点「生成草稿配置」', true);
    return;
  }
  chip.dataset.running = '1';
  chip.disabled = true;
  try {
    const { config, changed } = toggleTierDisk(lastRawConfig, tier, volumeId, wantOn);
    if (!changed) {
      if (typeof hooks.status === 'function') hooks.status('这一层已经就是这个状态了');
      return;
    }
    await writeTierConfig(config);
    if (typeof hooks.status === 'function') hooks.status(`${tier} ${wantOn ? '挂上' : '摘掉'} ${volumeId}：已写回配置`);
    lastRawConfig = config;
    cache = null;
    // 把刚写进去的配置一起带回去重绘：不再依赖「写后立刻读回」，
    // 数据组读回滞后时页面也不会看起来没生效。
    await renderTierDashboard({ rawConfig: config });
  } finally {
    chip.dataset.running = '';
    chip.disabled = false;
  }
}

function findQueueRow(fileKey, diskId, tier) {
  const queue = cache?.queue || [];
  return queue.find((row) => row.fileKey === fileKey && row.diskId === diskId && row.to === tier) || null;
}

/**
 * 拉一份现状快照：配置 + 文件事实 + 标签 + 副本 + 主机遥测。
 * `configOverride` 用于「刚写完配置、马上要重绘」的场景：数据组 fs 对同一路径的
 * 读可能落后于写（本地副本缓存），读回来是旧的就会看着像没生效、非刷新页面不可。
 * 这时手上那份刚写进去的配置才是唯一可靠的事实，直接用，不再读回。
 */
async function loadSnapshot({ configOverride = null } = {}) {
  const degraded = [];
  const connected = getConnectedFs();
  const fs = getDataGroupFs();

  let rawConfig = configOverride;
  if (!connected?.fp) {
    degraded.push('数据同步组未就绪，读不到配置与副本事实');
  } else if (!rawConfig) {
    for (const candidate of CONFIG_FALLBACKS) {
      try {
        rawConfig = JSON.parse(await connected.fp.readFile(candidate, 'utf8'));
        break;
      } catch (error) {
        if (error?.code && error.code !== 'ENOENT') degraded.push(`读配置失败：${candidate}（${error.code}）`);
      }
    }
  }

  const files = [];
  const bundles = [];
  if (!fs) {
    degraded.push('数据同步组文件系统未就绪，读不到 ufs 快照');
  } else {
    try {
      for (const row of await listBundleYears(fs)) {
        const listed = await listBundles(fs, row.year);
        for (const bundle of listed.bundles || []) {
          const read = await readBundle(fs, bundle.bundlePath).catch(() => null);
          if (!read?.meta) {
            degraded.push(`bundle 读不出来：${bundle.bundlePath || bundle.id}`);
            continue;
          }
          const tags = connected?.fp ? await readUfsTags(connected, read.meta.id).catch(() => new Map()) : new Map();
          let count = 0;
          for (const node of read.nodes || []) {
            if (node?.type !== 'file') continue;
            count += 1;
            const rel = String(node.rel || '');
            const fileKey = fileKeyForNode(read.meta, rel);
            if (!fileKey) continue;
            const hash = String(node.hash || '');
            files.push({
              fileKey,
              name: rel.split('/').pop() || rel,
              size: Number(node.size) || 0,
              mtime: Number(node.mtime) || 0,
              hash,
              incomplete: !hash,
              bundleId: read.meta.id,
              // 执行器要用：源卷 + 卷内根相对路径 + 年份，才能拼出源文件绝对路径。
              rel,
              year: String(row.year || ''),
              source: read.meta?.source || null,
              sourceVolumeId: read.meta?.source?.volumeId || '',
              tags: resolveNodeTags(rel, tags),
            });
          }
          bundles.push({ id: read.meta.id, files: count, partial: read.meta?.summary?.partial === true });
        }
      }
    } catch (error) {
      degraded.push(`扫描 ufs 快照失败：${error?.message || error}`);
    }
  }

  let copyIndex = null;
  if (connected?.fp) {
    try {
      copyIndex = buildCopyIndex(await readAllCopyRecords(connected));
    } catch (error) {
      degraded.push(`读副本记录失败：${error?.message || error}`);
    }
  }

  let hostInfo = null;
  if (typeof hooks.api === 'function') {
    try {
      hostInfo = await hooks.api('/api/hostinfo');
    } catch (error) {
      degraded.push(`取 /api/hostinfo 失败：${error?.message || error}`);
    }
  }
  if (!hostInfo) {
    const cached = hostDisksCachedDoc();
    const doc = cached?.doc;
    if (doc?.localHost?.volumes) {
      const volumes = { ...doc.localHost.volumes };
      const byId = new Map((doc.volumes || []).map((volume) => [volume.volumeId, volume]));
      const volumeUsage = {};
      for (const [letter, volumeId] of Object.entries(volumes)) {
        const telemetry = byId.get(volumeId)?.telemetry || {};
        // Number(null) === 0：先挡掉 null/空串，避免「没有遥测」被显示成「用了 0%」。
        const use = telemetry.usagePercent == null || telemetry.usagePercent === '' ? NaN : Number(telemetry.usagePercent);
        if (!Number.isFinite(use)) continue;
        const freeGB = telemetry.freeSpaceGB == null || telemetry.freeSpaceGB === '' ? NaN : Number(telemetry.freeSpaceGB);
        volumeUsage[letter] = {
          usedPercent: use / 100,
          freeBytes: Number.isFinite(freeGB) ? freeGB * 1024 ** 3 : 0,
        };
      }
      hostInfo = { volumes, volumeUsage, source: '主机磁盘面板缓存' };
      degraded.push(`/api/hostinfo 不可用，水位与在线状态取自 ${when(cached.at)} 的面板缓存`);
    }
  }

  // 身份注册表：谁是谁、哪块盘属于哪台机。读合并后的全部分片，只读不写。
  let identity = null;
  if (fs) {
    try {
      const store = createDeviceRegistryStore({ readFs: () => getDataGroupFs() });
      const loaded = await store.init();
      identity = loaded?.data || null;
      if (!(identity?.devices || []).length) {
        degraded.push('身份注册表还是空的：主机与盘的归属暂时只能靠本机遥测推断，跑一次主机磁盘面板即可自动登记');
      }
    } catch (error) {
      degraded.push(`读身份注册表失败：${error?.message || error}`);
    }
  }

  lastHostInfo = hostInfo;
  lastRawConfig = rawConfig;
  return { rawConfig, files, bundles, copyIndex, hostInfo, identity, degraded };
}

export async function renderTierDashboard(options = {}) {
  const stage = document.getElementById('stage');
  if (cache) {
    paint(cache);
    return;
  }
  if (stage) {
    stage.innerHTML = `<div class="stage-tools tier-tools"><span class="tier-tools-title">分层存储</span><span class="tier-tools-sub">正在读取同步组…</span></div>
      <div class="stage-scroll tier-scroll"><div class="tier-block"><p class="tier-note">正在读 ufs 快照、标签、副本记录与主机遥测。</p></div></div>`;
  }
  if (!loading) {
    loading = loadSnapshot({ configOverride: options.rawConfig })
      .then((snapshot) => {
        const view = composeTierView({ ...snapshot, generatedAt: Date.now() });
        // 层位编辑面板只依赖「已有配置 + 本机卷」，缺配置时不渲染。
        view.editor = tierEditorModel({ rawConfig: snapshot.rawConfig, hostInfo: snapshot.hostInfo });
        return view;
      })
      .then((view) => {
        cache = view;
        return view;
      })
      .finally(() => {
        loading = null;
      });
  }
  paint(await loading);
}

function paint(view) {
  const stage = document.getElementById('stage');
  if (!stage) return;
  const sidebar = document.getElementById('sidebar');
  if (sidebar) sidebar.innerHTML = tierSidebarHtml(view);
  stage.innerHTML = renderTierHtml(view);
  // 必须进 list-mode：这一页是「工具条 + 一个 .stage-scroll」。
  // 不进 list-mode 时 stage-scroll 没有受限高度、自身滚不动，而它的 overscroll-behavior: contain
  // 会把滚轮吞掉、也不交给父层 .stage —— 表现就是滚动条在、滚轮无效。
  stage.classList.add('list-mode');
}

export function resetTierCache() {
  cache = null;
}
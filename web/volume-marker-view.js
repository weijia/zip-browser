// 「身份标记」抽屉：把服务端 preflight 查到的事实（当前身份、候选标记、占用）摊开，
// 让人自己决定是新建、沿用还是按原值回写。
//
// 为什么不在页面加载时写、也不自动补写：写进去就把这块盘的 volumeId 从卷序列号换成 UUID，
// 挂在旧 key 上的标签、清单分片、副本账会一次性失配。所以这里只有按钮，没有自动动作，
// 每次写入都过 confirmDialog，写入结果由服务端记审计日志。
//
// 这一层只管 DOM 与文案，事实全部来自 /api/volume-marker/preflight，不在前端算。

import { esc } from './tier-view.js';
import { describeMarkerUsage } from './volume-marker-usage.js';

export const MARKER_MODAL_ID = 'volumeMarkerModal';

/** 服务端 via → 人话。 */
export function markerViaText(via) {
  const value = String(via || '').trim();
  if (value === 'marker:root') return '盘根标记';
  if (value === 'marker:codes') return 'codes 子目录标记';
  if (value === 'marker:archive') return 'archive 子目录标记';
  if (value === 'serial') return '卷序列号';
  return value || '读不出';
}

/** 候选归属：服务端只给「本机谁在用」，本盘自己的用 own 标出来。 */
export function markerClaimText(candidate, current) {
  const id = String(candidate?.id || '').toLowerCase();
  const cur = String(current?.id || '').toLowerCase();
  if (id && cur && id === cur) return '本盘当前身份';
  const occupied = Array.isArray(candidate?.occupied) ? candidate.occupied : [];
  if (occupied.length) return `已被 ${occupied.map((item) => item.path || item.letter).filter(Boolean).join('、')} 占用`;
  return '本机没有别的盘在用';
}

function actionsFor(candidate, current) {
  const id = String(candidate?.id || '');
  if (!id) return '';
  const isCurrent = String(current?.id || '').toLowerCase() === id.toLowerCase();
  const occupied = Array.isArray(candidate?.occupied) && candidate.occupied.length > 0;
  if (isCurrent) return '<span class="vm-note">已经在用，无需写入</span>';
  if (occupied) {
    return `<button type="button" class="danger" data-vm-restore="${esc(id)}" data-vm-conflict="1">强制使用（会造成身份冲突）</button>`;
  }
  return `<button type="button" data-vm-restore="${esc(id)}">用这个 ID</button>`;
}

export function markerDialogHtml({ letter = '', preflight = null, error = '', usage = null } = {}) {
  if (error) {
    return `<div class="modal-head"><h2>${esc(letter)} 卷身份标记</h2>
        <button type="button" class="modal-x" data-vm-close aria-label="关闭">×</button></div>
      <p class="vm-warn">读不到这块盘的身份信息：${esc(error)}</p>
      <div class="vm-actions"><button type="button" data-vm-close>关闭</button></div>`;
  }
  const current = preflight?.current || {};
  const candidates = Array.isArray(preflight?.candidates) ? preflight.candidates : [];
  const blockers = Array.isArray(preflight?.blockers) ? preflight.blockers : [];
  const positions = Array.isArray(preflight?.positions) ? preflight.positions : [];
  const hasMarker = Boolean(current.path);
  const rows = candidates.map((item) => `<tr>
      <td><code>${esc(item.path)}</code><div class="vm-note">深度 ${esc(item.depth)}${item.standard ? ' · 标准位置' : ''}</div></td>
      <td>${esc(markerClaimText(item, current))}${item.occupied?.length ? '<div class="vm-warn">写下去两块盘同身份</div>' : ''}</td>
      <td><code>${esc(item.id)}</code></td>
      <td data-vm-usage="${esc(item.id)}">${usage && usage[item.id]
    ? esc(describeMarkerUsage(usage[item.id]))
    : '<span class="vm-note">统计中…</span>'}</td>
      <td>${actionsFor(item, current)}</td>
    </tr>`).join('');
  return `<div class="modal-head"><h2>${esc(preflight?.letter || letter)} 卷身份标记</h2>
      <button type="button" class="modal-x" data-vm-close aria-label="关闭">×</button></div>
    <ul class="vm-facts">
      <li>当前身份：<code>${esc(current.id || '读不出')}</code>（来源：${esc(markerViaText(current.via))}）</li>
      <li>盘根：<code>${esc(preflight?.root || '')}</code></li>
      <li>可写位置：${positions.map((pos) => `<code>${esc(pos.where)}</code>`).join(' → ') || '无'}</li>
      ${blockers.map((item) => `<li class="vm-warn">${esc(item)}</li>`).join('')}
    </ul>
    ${rows
      ? `<table class="vm-table"><thead><tr><th>位置</th><th>归属</th><th>ID</th><th>名下记录</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table>`
      : '<p class="vm-note">盘上没有扫到任何身份标记（也未深扫到）。</p>'}
    <p class="vm-note">写入后这块盘的卷身份会变成该 UUID：原来按卷序列号命名的标签、清单分片、副本账会对不上。
      只在确认「这个 ID 属于这块盘」时写入；不确定就沿用当前身份。</p>
    <div class="vm-actions">
      <button type="button" data-vm-close>沿用当前身份</button>
      ${hasMarker ? '<button type="button" class="danger" data-vm-delete>删掉现有标记</button>' : ''}
      <button type="button" class="primary" data-vm-create>新建身份标记（写盘根）</button>
    </div>`;
}

function ensureModal() {
  let modal = document.getElementById(MARKER_MODAL_ID);
  if (modal) return modal;
  modal = document.createElement('div');
  modal.id = MARKER_MODAL_ID;
  modal.className = 'modal hidden';
  modal.innerHTML = '<div class="modal-card vm-dialog" data-vm-body></div>';
  document.body.appendChild(modal);
  return modal;
}

const confirmOf = (message, options) => (typeof window.ZB?.confirmDialog === 'function'
  ? window.ZB.confirmDialog(message, options)
  : Promise.resolve(window.confirm(message)));

/**
 * 打开抽屉。依赖注入：api(path, options) 走 app.js 的统一封装（带 X-Local-Token）。
 * 写入前重新拉一次 preflight：页面上看到的是几秒前的事实，写之前必须新鲜。
 */
export async function openVolumeMarkerDialog({ letter, api, status, preflightUrl, onChanged, loadUsage } = {}) {
  const clean = String(letter || '').replace(/:$/, '').toUpperCase();
  if (!/^[A-Z]$/.test(clean)) throw new Error(`${letter} 不是有效盘符`);
  if (typeof api !== 'function') throw new Error('缺少 api 通道');
  const modal = ensureModal();
  const body = modal.querySelector('[data-vm-body]');
  const url = preflightUrl || `/api/volume-marker/preflight?letter=${encodeURIComponent(clean)}&occupied=1`;
  let busy = false;
  const setBusy = (value) => { busy = value; body.classList.toggle('vm-busy', value); };

  const load = async () => {
    setBusy(true);
    body.innerHTML = '<p class="vm-note">正在读这块盘的身份…</p>';
    try {
      const data = await api(url);
      body.innerHTML = markerDialogHtml({ letter: clean, preflight: data });
      // 「名下记录」是第二段：服务端只查本机 fs，这几类数在数据同步组里，
      // 得等抽屉出来再异步补，补不到就把原因写进单元格，不显示 0 假装没有。
      if (typeof loadUsage === 'function') {
        const ids = [...new Set([
          ...(Array.isArray(data?.candidates) ? data.candidates.map((item) => item.id) : []),
          data?.current?.id,
        ].filter(Boolean))];
        if (ids.length) {
          loadUsage(ids).then((payload) => {
            const usage = payload?.usage || {};
            for (const id of ids) {
              const cell = body.querySelector(`[data-vm-usage="${id}"]`);
              if (!cell) continue;
              cell.textContent = usage[id]
                ? describeMarkerUsage(usage[id])
                : '读不到（缺这一类数据来源）';
            }
          }).catch((error) => {
            for (const id of ids) {
              const cell = body.querySelector(`[data-vm-usage="${id}"]`);
              if (cell) cell.textContent = `统计失败：${error?.message || error}`;
            }
          });
        }
      }
    } catch (error) {
      body.innerHTML = markerDialogHtml({ letter: clean, error: error?.message || String(error) });
    } finally {
      setBusy(false);
    }
  };

  const close = () => { modal.classList.add('hidden'); };

  const apply = async (payload, confirmText) => {
    const ok = await confirmOf(confirmText, { title: '写入卷身份标记', okText: '写入' });
    if (!ok) return;
    setBusy(true);
    try {
      // 写之前重跑 preflight：确认框里看到的候选可能已经变了。
      await api(url);
      const result = await api('/api/volume-marker', {
        method: 'POST',
        body: JSON.stringify({ letter: clean, confirm: true, ...payload }),
      });
      const where = result?.path ? ` → ${result.path}` : '';
      // 降级写成功也要说：用户在「盘根」上点的，实际落到 archive，不说明就成了新的「怎么没写进去」。
      const fellBack = Array.isArray(result?.attempts) && result.attempts.length
        ? `（${result.attempts.map((item) => item.path).join('、')} 写不进：${result.attempts[0].error}）`
        : '';
      if (typeof status === 'function') status(`已写入身份标记${where}（来源 ${markerViaText(result?.via)}）${fellBack}`);
      // 页面上的「身份：…」徽标要跟着变，否则写完了还显示旧来源。
      if (typeof onChanged === 'function') onChanged({ letter: clean, via: result?.via || '' });
    } catch (error) {
      if (typeof status === 'function') status(error?.message || String(error), true);
    } finally {
      setBusy(false);
      await load();
    }
  };

  modal.onclick = (event) => {
    if (event.target === modal) { close(); return; }
    if (event.target.closest('[data-vm-close]')) { close(); return; }
    if (busy) return;
    const restore = event.target.closest('[data-vm-restore]');
    if (restore) {
      const value = restore.getAttribute('data-vm-restore') || '';
      const conflict = restore.getAttribute('data-vm-conflict') === '1';
      apply(
        { action: 'restore', value },
        conflict
          ? `这个 ID 已经被本机别的盘占用。继续写入会让两块盘同身份，副本账与份数判断会一起算错。\n\n仍要写入 ${value} 吗？`
          : `把 ${clean}: 的身份标记写成：\n\n${value}\n\n原来按卷序列号记的标签与清单分片会对不上。继续吗？`,
      );
      return;
    }
    if (event.target.closest('[data-vm-create]')) {
      apply(
        { action: 'create' },
        `${clean}: 会生成一个新的 UUID 并写到盘根标记文件。\n\n这块盘如果原来有身份，写下去就会换成新的，旧记录对不上。继续吗？`,
      );
      return;
    }
    if (event.target.closest('[data-vm-delete]')) {
      apply({ action: 'delete' }, `删掉 ${clean}: 上的身份标记？\n\n删掉后这块盘会退回卷序列号，跨主机去重失效。`);
    }
  };

  modal.classList.remove('hidden');
  await load();
  return modal;
}
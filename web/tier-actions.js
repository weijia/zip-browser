// 分层看板上的「动作执行」：把待写队列里的一行真正复制到目标卷，并写一条副本记账。
//
// 一次只做一件事：复制一个文件、重新算 hash、把结果落进 /copies。
// 不删源、不批量、不自动重试 —— 删源和批量是另外两层，得单独确认。
//
// 为什么必须记账：`diffSpec` 判断「这份副本够不够」只认 /copies 里 status=active 的记录，
// 记不上账的话文件已经复制过去了，看板还会一直显示「待写」，下次又会重搬一遍。

import { appendCopyRecords, makeCopyRecord, TIER_ROOT_DIRNAME } from './copy-store.js';
import { getConnectedFs } from './manifest-sync.js';

/** 目标卷上的落脚根：`<盘符>:\zip-tiers`。 */
export function destRootFor(letter) {
  const drive = String(letter || '').replace(/:$/, '').toUpperCase();
  return drive ? `${drive}:\\${TIER_ROOT_DIRNAME}` : '';
}

/** 把执行结果拼成一句给人看的话。 */
export function describeCopyResult(result, row) {
  const name = row?.name || '文件';
  switch (result?.action) {
    case 'copied':
      return `${name} 已复制到 ${result.destPath}`;
    case 'exists':
      return `${name} 目标已有一份且内容一致，跳过复制（已补记账）`;
    case 'dry-run':
      return `${name} 预检通过，落点 ${result.destPath}`;
    case 'conflict':
      return `${name} 复制冲突：${result.reason}`;
    case 'missing-source':
      return `${name} 源文件不在了：${result.reason}`;
    default:
      return `${name} 复制失败：${result.reason || result.action || '未知原因'}`;
  }
}

/**
 * 执行一条待写动作。
 * @param {object} row   看板队列行（含 fileKey/rel/year/bundleId/sourcePath/diskId/to/hash/size）
 * @param {object} deps  { api, status }
 */
export async function runCopyAction(row, { api, status } = {}) {
  if (typeof api !== 'function') throw new Error('缺少 api 通道，无法执行');
  if (!row?.fileKey) throw new Error('动作缺少 fileKey');
  if (!row.sourcePath) throw new Error('缺少源文件绝对路径，无法执行');
  if (!row.executable) throw new Error(`这条动作当前不能执行：${(row.blockers || []).join('；') || '原因未知'}`);

  const destRoot = destRootFor(row.targetLetter);
  if (!destRoot) throw new Error('目标盘不在本机，不能作为落点');

  // 源文件来自快照、不是本次会话打开过的路径：先按 fs-service 的规矩放行一次。
  // 服务端仍会再校验一遍（isPathAllowed），这里只是把「要写这个源」显式说出来。
  await api('/api/fs/allow', { method: 'POST', body: JSON.stringify({ paths: [row.sourcePath] }) });

  const result = await api('/api/tier/copy', {
    method: 'POST',
    body: JSON.stringify({
      sourcePath: row.sourcePath,
      destRoot,
      tier: row.to,
      year: row.year,
      bundleId: row.bundleId,
      rel: row.rel,
    }),
  });

  const message = describeCopyResult(result, row);
  if (typeof status === 'function') status(message, result?.ok !== true);
  if (result?.ok !== true) return { ok: false, result, message };

  const connected = getConnectedFs();
  if (!connected?.fp) {
    return {
      ok: false,
      result,
      message: `${message}，但数据同步组未就绪，副本没有记账（看板仍会显示待写）`,
    };
  }

  const remotePath = String(result.destRel || '');
  const targetId = row.diskId.startsWith('vol:') ? row.diskId : `vol:${row.diskId}`;
  const record = makeCopyRecord({
    fileKey: row.fileKey,
    contentHash: result.hash || row.hash,
    size: result.size || row.size,
    targetId,
    targetKind: 'volume',
    remotePath,
    status: 'active',
  });
  if (!record) {
    return { ok: false, result, message: `${message}，但副本记录字段不全（缺 hash 或路径），没有记账` };
  }

  try {
    await appendCopyRecords(connected, { targetId: record.targetId, records: [record] });
  } catch (error) {
    return { ok: false, result, message: `${message}，但副本记账失败：${error?.message || error}` };
  }

  return { ok: true, result, record, message: `${message}，已记账` };
}
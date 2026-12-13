// 一条「网络副本引用」→ 副本账要的远端目标（targetId / remotePath / 定位方式）。
//
// 引用层（selection.json 的 copies 段）是旧模型：只记「这个文件在某个 URL / 卷路径上有一份」。
// 副本账要的是可统计、可核对的四元组（fileKey + hash + targetId + remotePath），
// 所以新建引用时必须能落到一个真实目标上；拿不准就返回 null，由调用方拒绝——
// 宁可让用户看到「对不上」，也不写一条永远核不上的记录。

import { normalizeRel } from './copy-store.js';

/** 蓝奏云一类的提取码写在 note 里：`提取码 abcd`。 */
const SHARE_CODE = /提取码\s*[:：]?\s*([A-Za-z0-9]{4,8})/;

/**
 * @param {{kind?: string, value?: string, note?: string}} ref
 * @returns {{targetId: string, targetKind: string, remotePath: string, locator?: string, share?: object}|null}
 */
export function remoteTargetForRef(ref) {
  const kind = String(ref?.kind || '');
  const value = String(ref?.value || '').trim();

  // 卷内路径：`vol:<卷 ID>/<相对路径>`，目标就是那块卷。
  if (kind === 'path') {
    const match = /^vol:([^/\\]+)[\\/]+(.+)$/i.exec(value);
    if (!match) return null;
    const remotePath = normalizeRel(match[2]);
    if (!remotePath) return null;
    return { targetId: `vol:${match[1]}`, targetKind: 'volume', remotePath };
  }

  // URL：按站点归到 `net:<host>`，链接本身就当入口（locator=share），不再拼登记前缀。
  if (kind === 'url') {
    let url;
    try { url = new URL(value); } catch { return null; }
    if (!/^https?:$/.test(url.protocol)) return null;
    const code = (SHARE_CODE.exec(String(ref?.note || '')) || [])[1] || '';
    let pathname = url.pathname;
    try { pathname = decodeURIComponent(pathname); } catch { /* 保留原样 */ }
    const remotePath = normalizeRel(pathname) || 'link';
    return {
      targetId: `net:${url.host}`,
      targetKind: 'url',
      remotePath,
      locator: 'share',
      share: code ? { url: value, code } : { url: value },
    };
  }

  return null;
}
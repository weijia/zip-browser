// 行内「+标签」旁边的两个 UFS 入口（原先在「⋯」菜单里）。
// 放在独立模块里是为了能单测：app.js 是浏览器模块，node 里 import 不起来。
//
// - `+ufs`：整份加入 /ufs/，文件算 SHA-256（目录只扫树、不算子文件 hash）；
// - `+ufs（不算 hash）`：只给文件用，只 stat 不读内容，节点落成「待补算」，发布时补。
// 两个按钮与 ⋯ 菜单共用 ufs-add / ufs-add-nohash 两个 action，所以 data-* 口径与菜单项一致。
import { winBasename } from './location.js';

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

/**
 * @param {{path?:string,name?:string,dir?:boolean,mtime?:number,size?:number|null}} item
 * @returns {string} 按钮 HTML；压缩包内条目（`zip:` 前缀）与空路径返回空串。
 */
export function rowUfsButtonsHtml(item) {
  const path = String(item?.path || '');
  if (!path || path.startsWith('zip:')) return '';
  const dir = Boolean(item?.dir);
  const name = item?.name || winBasename(path);
  const data = `data-path="${esc(path)}" data-name="${esc(name)}" data-dir="${dir ? '1' : ''}"
    data-mtime="${Number(item?.mtime) || 0}" data-size="${item?.size == null ? '' : (Number(item.size) || 0)}"`;
  const buttons = [`<button type="button" class="tz-add tz-ufs-add" data-action="ufs-add" ${data}
    title="${dir ? '把这个目录加入 /ufs/（子文件不算 hash，不打 archive 标签）' : '把这个文件加入 /ufs/（算 SHA-256，不打 archive 标签）'}">+ufs</button>`];
  if (!dir) {
    buttons.push(`<button type="button" class="tz-add tz-ufs-add tz-ufs-nohash" data-action="ufs-add-nohash" ${data}
    title="只登记不读内容：跳过 SHA-256，秒加；hash 留到发布时补算">+ufs(免hash)</button>`);
  }
  return buttons.join('');
}

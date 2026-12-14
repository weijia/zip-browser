// Windows 子进程输出解码：中文机器上「重定向的 stdout」默认走 OEM 代码页（cp936），
// 而 Node 一律按 UTF-8 读，于是卷标 `资料` 变成 `����`、7z 列出的中文路径变乱码。
//
// 两种修法各有适用面：
//  1) 能控制子进程时，先让它输出 UTF-8（PowerShell 用 `[Console]::OutputEncoding`，
//     7-Zip 用 `-sccUTF-8`），这样 Node 侧按 utf8 读就是对的；
//  2) 控制不了（cmd 的 vol / fsutil、老工具）时，用 decodeConsole 兜底：
//     先按严格 UTF-8 试，失败再按 GBK 解——不要用「能解就解」，UTF-8 解码不报错时
//     可能已经在吐替换字符了，必须 fatal:true 才能分辨。

/** PowerShell 脚本开头：把控制台输出编码钉成 UTF-8。 */
export const PS_UTF8_PREFIX = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; ';

/**
 * 解一段来自 Windows 控制台的字节：UTF-8 优先，其次 GBK，最后 latin1（不丢字节）。
 * 已经是字符串的输入原样返回，避免调用方分支。
 */
export function decodeConsole(input) {
  if (typeof input === 'string') return input;
  if (!input || typeof input.length !== 'number') return '';
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (!buf.length) return '';
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch { /* 不是合法 UTF-8，按 OEM 中文码页解 */ }
  try {
    return new TextDecoder('gbk').decode(buf);
  } catch {
    return buf.toString('latin1');
  }
}

/** 给 PowerShell 的 -Command 脚本加上 UTF-8 前缀（已经加过就不重复加）。 */
export function withPsUtf8(script) {
  const text = String(script || '');
  return text.startsWith('[Console]::OutputEncoding') ? text : `${PS_UTF8_PREFIX}${text}`;
}

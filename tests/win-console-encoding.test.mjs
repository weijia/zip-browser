import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { PS_UTF8_PREFIX, decodeConsole, withPsUtf8 } from '../server/win-text.js';
import { __hostInfoInternals } from '../server/hostinfo.js';
import { __trashInternals } from '../server/trash-service.js';

// 中文机器上「重定向的 stdout」默认是 OEM 码页（cp936/GBK）：
// 卷标「资料」出来的是 d7 ca c1 cf，而 Node 若按 UTF-8 解会变成 U+FFFD 方块。
const GBK_ZILIAO = Buffer.from([0xd7, 0xca, 0xc1, 0xcf]);
const UTF8_ZILIAO = Buffer.from('资料', 'utf8');

test('decodeConsole 按 GBK 解出中文卷标', () => {
  assert.equal(decodeConsole(GBK_ZILIAO), '资料');
});

test('decodeConsole 优先按 UTF-8 解', () => {
  assert.equal(decodeConsole(UTF8_ZILIAO), '资料');
});

test('decodeConsole 不破坏 ASCII 输入（vol 的输出全靠它）', () => {
  const vol = ' 驱动器 F 中的卷是 资料\r\n 卷的序列号是 A1B2-C3D4\r\n';
  assert.match(decodeConsole(Buffer.from(vol, 'utf8')), /A1B2-C3D4/);
  assert.equal(decodeConsole(Buffer.from('Volume in drive F is DATA')), 'Volume in drive F is DATA');
});

test('decodeConsole 容忍空值与字符串', () => {
  assert.equal(decodeConsole(''), '');
  assert.equal(decodeConsole(null), '');
  assert.equal(decodeConsole(undefined), '');
  assert.equal(decodeConsole(Buffer.alloc(0)), '');
  assert.equal(decodeConsole('已经是字符串'), '已经是字符串');
});

test('withPsUtf8 只加一次前缀', () => {
  const script = 'Get-CimInstance Win32_LogicalDisk';
  assert.equal(withPsUtf8(script), PS_UTF8_PREFIX + script);
  assert.equal(withPsUtf8(withPsUtf8(script)), PS_UTF8_PREFIX + script);
});

test('主机磁盘查询脚本在 Get-CimInstance 之前钉住 UTF-8 输出', () => {
  const { DISK_QUERY } = __hostInfoInternals;
  assert.ok(DISK_QUERY.startsWith(PS_UTF8_PREFIX), 'DISK_QUERY 应以 UTF-8 前缀开头');
  assert.ok(DISK_QUERY.indexOf(PS_UTF8_PREFIX) < DISK_QUERY.indexOf('Get-CimInstance'));
});

test('回收站磁盘查询脚本也带 UTF-8 前缀', () => {
  const { DISK_QUERY } = __trashInternals;
  assert.ok(DISK_QUERY.startsWith(PS_UTF8_PREFIX), 'DISK_QUERY 应以 UTF-8 前缀开头');
  assert.ok(DISK_QUERY.includes('Get-CimInstance Win32_LogicalDisk'));
});

test('7-Zip 列出归档时强制 UTF-8 控制台输出（"-sccUTF-8"），中文路径才不会乱码', () => {
  const src = readFileSync(new URL('../server/seven-service.js', import.meta.url), 'utf8');
  const listings = [...src.matchAll(/run7z\(\['l',[^\]]*\]/g)].map((m) => m[0]);
  assert.ok(listings.length >= 2, '应能找到列出归档的调用');
  for (const call of listings) {
    assert.match(call, /-sccUTF-8/, `${call} 缺少 -sccUTF-8`);
  }
});

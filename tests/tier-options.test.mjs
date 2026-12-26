// 层位设置里的「存储清单」：系统记录过的卷要列出来、标签要能筛、剩余百分比要能排序上色。
//
// 这一层全是纯函数 + 纯渲染，所以能在 Node 里直接断言：
// 记录怎么读、百分比怎么算、筛完还剩谁、chip 上写的是哪一档颜色。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  recordedVolumesFromDoc,
  freePercentOf,
  freeBand,
  storageTags,
  optionTagCounts,
  filterEditorOptions,
  FREE_FILTERS,
  OPTION_SORTS,
} from '../web/tier-storage.js';
import { tierEditorModel, toggleTierDisk } from '../web/tier-actions.js';
import { renderConfigHtml } from '../web/tier-view.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

/** 本机：内置盘 C（剩 41%）、USB J（剩 62%）、只剩 1 MiB 的 K。 */
function hostInfo() {
  return {
    volumes: { C: 'A401-6B8F', J: '4E21-0000', K: '8281-15CC' },
    volumeUsage: {
      C: { sizeBytes: 510275874816, freeBytes: 42338455552 },
      J: { sizeBytes: 59986018304, freeBytes: 37083938816 },
      K: { sizeBytes: 33277440, freeBytes: 1087488 },
    },
    physicalDisks: {
      0: { busType: 'SCSI', letters: ['C'] },
      1: { busType: 'USB', letters: ['J', 'K'] },
    },
  };
}

function cfg(tiers) {
  return { schemaVersion: 2, ruleEngine: {}, tiers };
}

/** 数据组 doc：C 是同一块盘（本机也枚举到了），另外两个是网盘 / 别的主机。 */
function hostDisksDoc() {
  return {
    volumes: [
      { volumeId: 'A401-6B8F', drive: 'C:', telemetry: { sizeGB: 475, freeSpaceGB: 39, usagePercent: 91.7, volumeName: '系统', hostname: 'LAPTOP' } },
      { volumeId: 'BBBB-2222', drive: 'X:', telemetry: { hostname: 'NAS', sizeGB: 2000, freeSpaceGB: 600, usagePercent: 70 } },
      { volumeId: 'CCCC-3333', telemetry: { hostname: '旧笔记本', sizeGB: 240, freeSpaceGB: 12, usagePercent: 95 } },
      { volumeId: 'DDDD-4444', telemetry: { hostname: 'NAS' } },
    ],
  };
}

test('recordedVolumesFromDoc：系统记录过的卷都能读出来，已用百分比换成「还剩多少」', () => {
  const aliases = { 'vol:BBBB-2222': '仓库盘' };
  const list = recordedVolumesFromDoc(hostDisksDoc(), aliases);
  assert.equal(list.length, 4);
  const nas = list.find((item) => item.volumeId === 'BBBB-2222');
  assert.equal(nas.alias, '仓库盘', '卷别名要优先展示');
  assert.equal(nas.hostname, 'NAS');
  assert.equal(nas.sizeBytes, 2000 * 1024 ** 3);
  assert.equal(nas.percent, 30, '遥测记的是已用 70%，可用是 30%');
  const old = list.find((item) => item.volumeId === 'CCCC-3333');
  assert.equal(old.drive, '', '没盘符的记录不能编一个出来');
  assert.equal(old.percent, 5);
  const bare = list.find((item) => item.volumeId === 'DDDD-4444');
  assert.equal(bare.sizeBytes, 0, '记录里没容量就是 0，不猜');
  assert.equal(bare.percent, null);
});

test('freePercentOf / freeBand：百分比按剩余算，档位边界不外推', () => {
  assert.equal(freePercentOf({ sizeBytes: 100, freeBytes: 40 }), 40);
  assert.equal(freePercentOf({ sizeBytes: 100, freeBytes: 0 }), 0, '真的没空间要算 0，不能当成未知');
  assert.equal(freePercentOf({ sizeBytes: 0, percent: 30 }), 30, '容量读不到时用记录里的百分比');
  assert.equal(freePercentOf({ sizeBytes: 0, percent: null }), null);
  assert.equal(freeBand(80), 'ok');
  assert.equal(freeBand(50), 'ok', '50% 还算够用');
  assert.equal(freeBand(30), 'ok', '占用 70% 不报警');
  assert.equal(freeBand(26), 'ok', '占用 74% 还是绿');
  assert.equal(freeBand(25), 'warn', '剩 25%（占用 75%）转橙');
  assert.equal(freeBand(12), 'warn', '剩 12%（占用 88%）还是橙，不到红');
  assert.equal(freeBand(10), 'warn', '占用 90% 仍是橙（按「90% 以下不红」）');
  assert.equal(freeBand(9), 'low', '剩 9%（占用 91%）才红');
  assert.equal(freeBand(null), 'unknown');
  assert.equal(freeBand(undefined), 'unknown');
});

test('tierEditorModel：记录里、本机没枚举到的卷也进选项，并带上标签与容量', () => {
  const editor = tierEditorModel({
    rawConfig: cfg([{ id: 'Archive', offsite: true, disks: [] }]),
    hostInfo: hostInfo(),
    recorded: recordedVolumesFromDoc(hostDisksDoc(), { 'vol:BBBB-2222': '仓库盘' }),
    aliases: { 'vol:CCCC-3333': '旧盘' },
  });
  const ids = editor.options.map((option) => option.volumeId);
  assert.deepEqual(ids.slice(0, 3), ['A401-6B8F', '4E21-0000', '8281-15CC'], '本机卷仍然排前面');
  assert.ok(ids.includes('BBBB-2222'), '网盘必须出现在可选项里');
  const nas = editor.options.find((option) => option.volumeId === 'BBBB-2222');
  assert.equal(nas.label, '仓库盘', '有别名就用别名，不用「存储 bbbb」');
  assert.equal(nas.kind, '记录卷');
  assert.equal(nas.recorded, true);
  assert.equal(nas.known, false, '本机没枚举到，不能冒充在线');
  assert.equal(nas.freePercent, 30);
  assert.deepEqual(nas.tags, ['仓库盘', '记录卷', 'NAS']);
  const old = editor.options.find((option) => option.volumeId === 'CCCC-3333');
  assert.equal(old.label, '旧盘', '没有卷标时用别名');
  assert.equal(old.freePercent, 5);
  assert.equal(old.blocked, '', '剩 12 GB 虽然少，但还没到「不够放东西」那条线');
  // C 既在本机也在记录里：以本机那份为准，不能重复列一条。
  assert.equal(editor.options.filter((option) => option.volumeId === 'A401-6B8F').length, 1);
  const c = editor.options.find((option) => option.volumeId === 'A401-6B8F');
  assert.equal(c.source, 'local');
  assert.equal(c.freePercent, 8, '本机水位以本机实测为准（42 GB / 475 GB）');
});

test('tierEditorModel：记录里也没有、只有配置引用的卷，仍然标成网盘而不是空壳', () => {
  const editor = tierEditorModel({
    rawConfig: cfg([{ id: 'Cold', disks: ['vol:ZZZZ-9999'] }]),
    hostInfo: hostInfo(),
  });
  const option = editor.options.find((item) => item.volumeId === 'ZZZZ-9999');
  assert.equal(option.source, 'config');
  assert.match(option.kind, /网盘|挂载/);
  assert.match(option.label, /^存储 /);
});

test('filterEditorOptions：标签 + 剩余档筛，排序不乱，tiers 不受影响', () => {
  const editor = tierEditorModel({
    rawConfig: cfg([{ id: 'Stage', disks: ['vol:A401-6B8F'] }]),
    hostInfo: hostInfo(),
    recorded: recordedVolumesFromDoc(hostDisksDoc(), { 'vol:BBBB-2222': '仓库盘', 'vol:CCCC-3333': '旧盘' }),
  });
  const all = editor.options.length;
  const byTag = filterEditorOptions(editor, { tag: 'NAS' });
  assert.equal(byTag.total, all);
  assert.deepEqual(byTag.options.map((option) => option.volumeId), ['BBBB-2222', 'DDDD-4444']);
  assert.equal(byTag.tiers[0].disks.length, 1, '筛选不许把层里已经挂的卷算丢');

  const big = filterEditorOptions(editor, { free: 'gte50' });
  assert.deepEqual(big.options.map((option) => option.volumeId), ['4E21-0000'], '只剩 62% 的 J 才是这一档');

  const low = filterEditorOptions(editor, { free: 'lt20' });
  assert.deepEqual(low.options.map((option) => option.volumeId), ['A401-6B8F', '8281-15CC', 'CCCC-3333'], '剩不到两成的三块都在这一档');

  const unknown = filterEditorOptions(editor, { free: 'unknown' });
  assert.deepEqual(unknown.options.map((option) => option.volumeId), ['DDDD-4444'], '读不到容量的不进任何数字档');

  const asc = filterEditorOptions(editor, { sort: 'percent-asc' });
  assert.equal(asc.options[0].freePercent, 3, '可用最少的排最前（K 只剩 3%）');
  assert.equal(asc.options[asc.options.length - 1].freePercent, null, '「不知道」永远垫底');
  const desc = filterEditorOptions(editor, { sort: 'percent-desc' });
  assert.equal(desc.options[0].freePercent, 62);
  assert.equal(desc.options[desc.options.length - 1].freePercent, null);
  const space = filterEditorOptions(editor, { sort: 'space-desc' });
  assert.equal(space.options[0].volumeId, 'BBBB-2222', '600 GB 剩最多的排最前');
  assert.equal(space.options[space.options.length - 1].volumeId, 'DDDD-4444', '没有剩余数字的排最后');
});

test('optionTagCounts / storageTags：标签带次数，重复的不重复算', () => {
  const options = [
    { label: 'C:', kind: '本地卷', alias: '系统盘' },
    { label: 'D:', kind: '本地卷' },
  ];
  assert.deepEqual(storageTags(options[0]), ['系统盘', '本地卷']);
  assert.deepEqual(optionTagCounts(options).map((item) => `${item.tag}:${item.count}`), ['本地卷:2', '系统盘:1']);
});

test('层位设置也列 WebDAV 网盘：用 net:<dir> 作为统一引用，能挂上并写回配置', () => {
  const netDrives = [{
    dir: 'WebDav-2',
    label: 'wangweijia2000@sina.com',
    backend: 'WebDAV',
    address: 'https://dav.jianguoyun.com/dav',
    total: '1 TB',
    free: '600 GB',
  }];
  const editor = tierEditorModel({
    rawConfig: cfg([{ id: 'Cold', disks: [] }]),
    hostInfo: hostInfo(),
    recorded: [],
    netDrives,
  });
  const net = editor.options.find((option) => option.storageRef === 'net:WebDav-2');
  assert.ok(net, '登记过的 WebDAV 要进层位可选清单');
  assert.equal(net.label, 'wangweijia2000@sina.com');
  assert.match(net.kind, /WebDAV/);
  assert.equal(net.freePercent, 59, '登记里的总容量 / 剩余量要参与百分比（1 TB 按 1024 进制算 600 GB）');
  assert.ok(!editor.options.some((option) => option.storageRef === 'net:WebDav-2' && option.letter), '网盘没有盘符');

  const html = renderConfigHtml({
    path: 'tier/config/tier-config.json',
    connected: true,
    sync: null,
    degraded: [],
    generatedAt: Date.now(),
    missingConfig: false,
    editor,
    editorAll: editor,
    filter: { tag: '', free: 'all', sort: 'letter' },
    matrix: null,
  });
  assert.match(html, /data-storage="net:WebDav-2"/, 'chip 必须带统一存储引用');

  const saved = toggleTierDisk({ schemaVersion: 2, ruleEngine: {}, tiers: [{ id: 'Cold', disks: [] }] }, 'Cold', 'net:WebDav-2', true);
  assert.equal(saved.changed, true);
  assert.deepEqual(saved.config.tiers[0].disks, ['net:WebDav-2'], '写回的是 net: 引用，不是裸目录名');
});

test('renderConfigHtml：筛选条在层位设置里，chip 带剩余百分比与颜色档', () => {
  const editorAll = tierEditorModel({
    rawConfig: cfg([{ id: 'Stage', disks: ['vol:A401-6B8F'] }]),
    hostInfo: hostInfo(),
    recorded: recordedVolumesFromDoc(hostDisksDoc(), { 'vol:BBBB-2222': '仓库盘' }),
  });
  const filter = { tag: 'NAS', free: 'all', sort: 'percent-asc' };
  const html = renderConfigHtml({
    path: 'tier/config/tier-config.json',
    connected: true,
    sync: null,
    degraded: [],
    generatedAt: Date.now(),
    missingConfig: false,
    editor: filterEditorOptions(editorAll, filter),
    editorAll,
    filter,
    matrix: null,
  });
  // 筛选条：标签按钮带次数，「全部」默认不高亮（当前正按 NAS 筛着）
  assert.match(html, /data-action="tier-opt-tag"/);
  assert.match(html, /仓库盘 <span class="tier-filter-n">1<\/span>/);
  assert.match(html, /data-action="tier-opt-free"/);
  assert.match(html, /data-action="tier-opt-sort"/);
  assert.match(html, /显示 2 \/ 6/, '筛掉几个要说清楚，不能让人以为存储变少了');
  // chip：剩余百分比可见、颜色档可读
  assert.match(html, /class="tier-chip-pct fp-ok">30%/, '网盘剩 30%（占用 70%）是绿档');
  assert.match(html, /data-free="ok"/);
  // 记录里的卷照样能点
  assert.match(html, /data-volume="BBBB-2222"/);
  assert.match(html, /记录卷/, '要写明这块是系统记录里的卷');
});

test('style.css：剩余百分比的三档颜色与横幅筛选条都在', async () => {
  const css = await fs.readFile(path.join(ROOT, 'web', 'style.css'), 'utf8');
  assert.match(css, /\.tier-chip-row\[data-free="ok"\]\s*\{[^}]*border-left:\s*3px solid #1a7f4b/, '够用是绿');
  assert.match(css, /\.tier-chip-row\[data-free="warn"\]\s*\{[^}]*border-left:\s*3px solid #b26a00/, '吃紧是黄');
  assert.match(css, /\.tier-chip-row\[data-free="low"\]\s*\{[^}]*border-left:\s*3px solid var\(--danger\)/, '快满是红');
  assert.match(css, /\.tier-filter-chip\.on\s*\{/, '选中的标签要能看出来');
  assert.match(css, /\.tier-select\s*\{/, '筛选/排序下拉要有样式');
});

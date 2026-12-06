// 看板渲染层单测：只测「视图模型 → HTML 字符串」，不碰 DOM、不碰同步组。
// 目的是保证三件事：结构齐全、内容经过转义、缺数据时不在页面上出现 undefined/NaN。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { composeTierView } from '../web/tier-model.js';
import { renderTierHtml, tierSidebarHtml, esc, formatBytes } from '../web/tier-view.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');

async function config() {
  const template = JSON.parse(await fs.readFile(path.join(here, '..', 'configs', 'tier-config.template.json'), 'utf8'));
  return {
    ...template,
    tiers: [
      { id: 'Stage', alwaysOnline: true, disks: ['vol-stage'] },
      { id: 'Hot', alwaysOnline: true, disks: ['vol-hot'] },
      { id: 'Cold', alwaysOnline: false, disks: ['vol-cold'] },
      { id: 'Archive', alwaysOnline: false, offsite: true, disks: ['net:gitee:/r'] },
    ],
  };
}

async function view(overrides = {}) {
  return composeTierView({
    rawConfig: await config(),
    files: [{ fileKey: 'vol:vol-stage/x/a.apk', name: 'a.apk', size: 3 * 1024 * 1024, tags: ['ret:hard', 'use:frequent', 'sec:private'], hash: 'sha256:a', sourceVolumeId: 'vol-stage' }],
    bundles: [{ id: 'vol:vol-stage/x', files: 1, partial: false }],
    hostInfo: { volumes: { D: 'vol-stage' }, volumeUsage: { D: { usedPercent: 0.93, freeBytes: 1024 ** 3 } } },
    copyIndex: { byFileKey: new Map(), byId: new Map() },
    generatedAt: 1700000000000,
    ...overrides,
  });
}

test('esc / formatBytes：转义与单位', () => {
  assert.equal(esc('<img src=x onerror=1>'), '&lt;img src=x onerror=1&gt;');
  assert.equal(formatBytes(1536), '2 KiB');
  assert.equal(formatBytes(3 * 1024 ** 3), '3.00 GiB');
});

test('renderTierHtml：五个区块齐全且没有 undefined/NaN', async () => {
  const html = renderTierHtml(await view());
  for (const text of ['Stage 用水位', '待写动作', '在线盘', '校验异常', '检查文件', '盘与层', '告警与降级']) {
    assert.ok(html.includes(text), `缺区块：${text}`);
  }
  assert.ok(!html.includes('undefined'), '页面上出现了 undefined');
  assert.ok(!html.includes('NaN'), '页面上出现了 NaN');
  assert.ok(html.includes('93.0%'), '供水位应显示实际值');
  assert.ok(html.includes('加密'), 'sec:private 写到 untrusted 目标时要显示加密');
});

test('renderTierHtml：告警分级与降级都渲染出来', async () => {
  const html = renderTierHtml(await view({ degraded: ['数据同步组未就绪'] }));
  assert.ok(html.includes('降级'));
  assert.ok(html.includes('数据同步组未就绪'));
  assert.ok(html.includes('tier-alert warn'));
});

test('renderTierHtml：缺配置时只提示路径，不输出假数字', async () => {
  const html = renderTierHtml(composeTierView({ rawConfig: null, files: [{ fileKey: 'vol:x/a' }], bundles: [], degraded: [] }));
  assert.ok(html.includes('还没有分层配置'));
  // 数据组 fs 的根就是内容根，配置在 `tier/config/` 下；带 app_data 前缀的是旧路径，不能再引导人去写。
  assert.ok(html.includes('tier/config/tier-config.json'));
  assert.ok(!html.includes('app_data/tier/config/tier-config.json'));
  assert.ok(!html.includes('Stage 用水位'));
  assert.ok(!html.includes('undefined'));
});

test('renderTierHtml：文件名里的尖括号被转义，不会破坏表格', async () => {
  const html = renderTierHtml(await view({
    files: [{ fileKey: 'vol:vol-stage/x/<b>.apk', name: '<b>.apk', size: 1024, tags: [], hash: 'sha256:b', sourceVolumeId: 'vol-stage' }],
  }));
  assert.ok(html.includes('&lt;b&gt;.apk'));
  assert.ok(!html.includes('<b>.apk'));
});

test('tierSidebarHtml：正常与缺配置两种文案', async () => {
  assert.match(tierSidebarHtml(await view()), /1 个文件/);
  assert.match(tierSidebarHtml(composeTierView({ rawConfig: null })), /待配置/);
});
// 这一页是「工具条 + 一个 .stage-scroll」，必须让 stage 进 list-mode：
// 不进的话 stage-scroll 没有受限高度、自身滚不动，而它的 overscroll-behavior: contain
// 会把滚轮吞掉也不交给父层 —— 现象就是滚动条在、鼠标滚轮没反应。
test('paint 必须让 stage 进 list-mode，否则滚轮被 overscroll-behavior 吞掉', async () => {
  const src = await fs.readFile(path.join(ROOT, 'web', 'tier-dashboard.js'), 'utf8');
  const start = src.indexOf('function paint(');
  assert.ok(start > 0, '找不到 paint 函数');
  const body = src.slice(start, start + 600);
  assert.match(body, /classList\.add\('list-mode'\)/, 'paint 要给 stage 加 list-mode');
  assert.doesNotMatch(body, /classList\.remove\('list-mode'\)/, '不能反过来移除');
});

test('CSS 侧前提：stage-scroll 靠 list-mode 拿到受限高度，且带 overscroll-behavior: contain', async () => {
  const css = await fs.readFile(path.join(ROOT, 'web', 'style.css'), 'utf8');
  assert.match(css, /\.stage\.list-mode\s*\{[^}]*display:\s*flex/, 'list-mode 要把 stage 变成纵向 flex');
  const scrollRule = css.match(/\.stage-scroll\s*\{[^}]*\}/);
  assert.ok(scrollRule, '找不到 .stage-scroll 规则');
  assert.match(scrollRule[0], /overflow:\s*auto/);
  assert.match(scrollRule[0], /overscroll-behavior:\s*contain/);
});

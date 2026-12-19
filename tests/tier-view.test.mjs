// 看板渲染层单测：只测「视图模型 → HTML 字符串」，不碰 DOM、不碰同步组。
// 目的是保证三件事：结构齐全、内容经过转义、缺数据时不在页面上出现 undefined/NaN。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { composeTierView, layoutModel, volumeHintsFromHostDisksDoc } from '../web/tier-model.js';
import { renderTierHtml, tierSidebarHtml, layoutHtml, retireHtml, retireSummaryHtml, retirePageHtml, retirePageBodyHtml, retireToolsSubHtml, retireNotesHtml, esc, formatBytes, destPreview } from '../web/tier-view.js';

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

test('destPreview：与执行器同口径，bundle 按层级铺开、不带 vol: 冒号', () => {
  const dest = destPreview('Cold', '2026', 'vol:BEDE-7CA6/codes/AllBackup', 'NewBackup/a.jpg');
  assert.equal(dest, 'ufs\\Cold\\2026\\vol_BEDE-7CA6\\codes\\AllBackup\\NewBackup\\a.jpg');
  assert.ok(!dest.includes(':'), '落点里不能出现冒号');
  // 中文目录原样保留，不被洗成一串下划线
  assert.equal(destPreview('Cold', '2026', 'vol:A401/铁北职高精装修图审版电子图', 'a.dwg'), 'ufs\\Cold\\2026\\vol_A401\\铁北职高精装修图审版电子图\\a.dwg');
});

test('按目录搬的行：目标路径是真落点、目标盘带物理盘号', async () => {
  const v = await view({
    files: [{
      fileKey: 'vol:vol-stage/x/a.apk',
      name: 'a.apk',
      size: 1024,
      tags: ['ret:hard', 'use:frequent'],
      hash: 'sha256:a',
      sourceVolumeId: 'vol-stage',
      bundleId: 'vol:vol-stage/x',
      rel: 'a.apk',
      year: '2026',
    }],
    hostInfo: {
      volumes: { C: 'vol-hot', J: 'vol-cold' },
      volumeUsage: { C: { usedPercent: 0.3 }, J: { usedPercent: 0.3 } },
      physicalDisks: {
        0: { diskNumber: 0, model: 'WDC SN730', letters: ['C'], volumeIds: ['vol-hot'] },
        1: { diskNumber: 1, model: 'Generic External USB', letters: ['J'], volumeIds: ['vol-cold'] },
      },
    },
  });
  const html = renderTierHtml(v);
  assert.ok(html.includes('ufs\\Cold\\2026'), '按目录搬的落点列要写真实目录');
  assert.ok(!/ufs\\[A-Za-z]+\\\d{4}\\vol:/.test(html), '目标路径里不能原样拼 bundleId（会出现 vol: 冒号）');
  assert.ok(html.includes('盘#1'), '目标盘旁边要标物理盘号');
});

test('磁盘均衡：没登记在任何层的满盘要成行，并写明「不归任何层管」', async () => {
  const v = composeTierView({
    rawConfig: {
      ...(await config()),
      tiers: [
        { id: 'Stage', alwaysOnline: true, disks: ['vol-stage'] },
        { id: 'Hot', alwaysOnline: true, disks: ['vol-hot'] },
        { id: 'Cold', alwaysOnline: false, disks: ['vol-cold'] },
        { id: 'Archive', alwaysOnline: false, offsite: true, disks: ['vol-warm'] },
      ],
    },
    files: [],
    bundles: [],
    hostInfo: {
      volumes: { C: 'vol-hot', G: 'g', W: 'vol-warm' },
      volumeUsage: {
        C: { usedPercent: 0.3, sizeBytes: 475 * 1024 ** 3, freeBytes: 300 * 1024 ** 3 },
        W: { usedPercent: 0.4, sizeBytes: 195 * 1024 ** 3, freeBytes: 120 * 1024 ** 3 },
        G: { usedPercent: 0.959, sizeBytes: 39 * 1024 ** 3, freeBytes: 1.6 * 1024 ** 3 },
      },
    },
    copyIndex: {
      byFileKey: new Map(),
      byId: new Map([['cp_g', { id: 'cp_g', fileKey: 'vol:x/a.bin', targetId: 'vol:g', status: 'active', remotePath: 'Archive/2026/vol_x/a.bin', size: 2048 }]]),
    },
    generatedAt: 1700000000000,
  });
  const html = renderTierHtml(v);
  assert.ok(html.includes('92.4%') || html.includes('95.9%'), 'G 的水位要出现在页面上');
  assert.ok(html.includes('G:'), 'G 这一行要有盘符');
  assert.ok(html.includes('其中 1 块没登记在任何层'), '标题要点出这一类盘');
  assert.ok(html.includes('不属于任何层'), '计划列要说明它不归任何层管');
  assert.ok(html.includes('只撤这 1 个目录'), '只给「撤」，不给「搬」');
  // 只写盘符太抽象：得能照着去资源管理器核对到底动的是哪个目录。
  assert.ok(html.includes('G:\\ufs\\Archive\\2026'), '要给出源目录的绝对路径');
  assert.ok(html.includes('没有目标盘'), '没有层归属就没有「到哪」，要写明');
  assert.ok(!html.includes('tier-rebalance" data-disk-id="vol:g'), '未登记盘不能出现「搬这 N 个目录」按钮');
});




test('磁盘均衡明细行：能单独「搬这个目录」，盘行要给出目录名摘要', async () => {
  // 之前明细行只有「撤这个目录」，而「搬这 N 个目录」只在盘级——单个目录想搬只能连累整块盘。
  const g = (n, path) => ({
    id: `cp_${n}`, fileKey: `vol:vol-x/Photos/${n}.jpg`, contentHash: 'sha256:zz',
    targetId: 'vol:vg', status: 'active', remotePath: path, size: 1024 * 1024,
  });
  const v = composeTierView({
    rawConfig: {
      ...(await config()),
      tiers: [
        { id: 'Stage', alwaysOnline: true, disks: ['vol-stage'] },
        { id: 'Hot', alwaysOnline: true, disks: ['vol-hot'] },
        { id: 'Cold', alwaysOnline: false, disks: ['vol-cold'] },
        { id: 'Archive', alwaysOnline: false, offsite: true, disks: ['vol:vg', 'vol:vi'] },
      ],
    },
    files: [],
    bundles: [],
    hostInfo: {
      volumes: { G: 'vg', I: 'vi' },
      volumeUsage: {
        G: { usedPercent: 0.959, sizeBytes: 39 * 1024 ** 3, freeBytes: 1.6 * 1024 ** 3 },
        I: { usedPercent: 0.622, sizeBytes: 488 * 1024 ** 3, freeBytes: 184 * 1024 ** 3 },
      },
    },
    copyIndex: {
      byFileKey: new Map(),
      byId: new Map([
        ['cp_a', g('a', 'Archive/2026/vol_a/Photos/a.jpg')],
        ['cp_b', g('b', 'Archive/2026/vol_a/Photos/b.jpg')],
      ]),
    },
    generatedAt: 1700000000000,
  });
  const html = renderTierHtml(v);
  assert.ok(html.includes('data-action="tier-migrate-dir"'), '明细行要有「搬这个目录」');
  assert.ok(html.includes('搬这个目录'));
  assert.ok(html.includes('data-action="tier-drop-dir"'), '撤还在，两种动作并列');
  assert.ok(html.includes('Archive/2026/vol_a/Photos'), '盘行要给目录名摘要，不能只说「搬 1 个目录」');
  assert.ok(html.includes('G: → I:'));
});

test('分层页：落点结构只剩一行摘要 + 入口，整棵树搬到独立页', async () => {
  const v = composeTierView({
    rawConfig: await config(),
    files: [],
    bundles: [],
    hostInfo: { volumes: { D: 'vol-stage' }, volumeUsage: { D: { usedPercent: 0.3 } } },
    copyIndex: { byFileKey: new Map(), byId: new Map() },
    layoutByLetter: {
      D: {
        exists: true,
        truncated: false,
        totals: { files: 2, bytes: 2048 },
        files: [
          { rel: 'Archive/2026/vol_x/a.doc', size: 1000 },
          { rel: 'Archive/2026/vol_x/b.mp4', size: 1048 },
        ],
        tree: { dirs: [{ rel: 'Archive', name: 'Archive', depth: 1, files: 2, bytes: 2048, dirs: [] }] },
      },
    },
    generatedAt: 1700000000000,
  });
  const html = renderTierHtml(v);
  assert.ok(html.includes('打开落点结构'), '摘要里要能跳过去');
  assert.ok(html.includes('1/4 块盘有 ufs 根'), '摘要只给结论，不给整棵树');
  assert.ok(!html.includes('与账的差'), '分层页不再画落点表头');
});

test('独立页 layoutHtml：有根 / 没根 / 没账本 三种状态各自说清', () => {
  const view = {
    layout: layoutModel({
      disks: [
        { tier: 'Archive', diskId: 'vol:1EFA-B734', letter: 'I' },
        { tier: '', diskId: '', letter: 'K' },
      ],
      layoutByLetter: {
        I: {
          exists: true,
          truncated: false,
          totals: { files: 1, bytes: 100 },
          files: [{ rel: 'Archive/2026/vol_x/a.doc', size: 100 }],
          tree: { dirs: [{ rel: 'Archive', name: 'Archive', depth: 1, files: 1, bytes: 100, dirs: [] }] },
        },
      },
      copyIndex: null,
    }),
  };
  const html = layoutHtml(view);
  assert.ok(html.includes('Archive · I:'), '登记过的盘标层名');
  assert.ok(html.includes('I:\\ufs'), '根路径直接写出来，能照着去资源管理器看');
  assert.ok(html.includes('data-action="tier-open-dir"'), '每块盘都能一键打开');
  assert.ok(html.includes('没有账本，不算'), '没读到账本时不给「几份没记账」的假结论');
  assert.ok(html.includes('还没有 K:\\ufs'), '没根的新盘也要有一行，不是整块消失');
  assert.ok(!html.includes('undefined'), '页面上不能出现 undefined');
  assert.ok(!html.includes('NaN'), '页面上不能出现 NaN');
});

// 退役行的出路不该只有「删」：删之前人往往想先在 UFS 里看一眼这份文件到底几份副本、都在哪块盘。
// 行上有 bundleId + rel 就直接给个入口；缺任何一个就不给（点了也定位不到，不如不画）。
test('retireHtml：退役文件行带一个跳到 UFS 的入口，参数是 bundleId + bundle 内相对路径', () => {
  const row = {
    fileKey: 'vol:vol-cold/x/a.apk',
    name: 'a.apk',
    rel: 'x/a.apk',
    dir: 'x',
    dirLabel: 'x',
    bundleId: 'vol:vol-cold/x',
    bundleRel: 'x',
    tier: 'Cold',
    letter: 'I',
    path: 'I:\\ufs\\Cold\\2026\\vol_x\\a.apk',
    absDir: 'I:\\ufs\\Cold\\2026\\vol_x',
    size: 4096,
    hash: 'sha256:abc',
    hashOk: true,
    sourceState: 'present',
    retirable: true,
  };
  const html = retireHtml({ redundancy: { retire: [row], retireDirs: [], retireBlocked: [] } });
  assert.ok(html.includes('data-action="tier-open-ufs"'), '每行要有 UFS 入口');
  assert.ok(html.includes('data-bundle="vol:vol-cold/x"'), '入口要带上 bundleId');
  assert.ok(html.includes('data-rel="x/a.apk"'), '入口要带上 bundle 内相对路径');
  assert.ok(html.includes('data-action="tier-retire-source"'), '退役按钮照旧保留');

  const noId = retireHtml({ redundancy: { retire: [{ ...row, bundleId: '' }], retireDirs: [], retireBlocked: [] } });
  assert.ok(!noId.includes('data-action="tier-open-ufs"'), '没有 bundleId 就定位不到，不画入口');
});

// 退役明细常有七八千行，摆在分层页首屏里要整张表排版一次。拆成独立页之后，
// 分层页只留一张摘要卡 + 入口，明细和按钮都在退役页上。
test('retireSummaryHtml：分层页只留摘要与入口，不再铺行', () => {
  const view = {
    redundancy: {
      retire: [
        { fileKey: 'vol:a/x/a.apk', tier: 'Cold', letter: 'I', sourceState: 'present', hashOk: true, copyLedgerOnly: true, retirable: true },
        { fileKey: 'vol:a/x/f.apk', tier: 'Cold', letter: 'I', sourceState: 'present', hashOk: true, copyLedgerOnly: false, retirable: true },
        { fileKey: 'vol:a/x/b.apk', tier: 'Cold', letter: 'I', sourceState: 'unknown', hashOk: true, retirable: false },
        { fileKey: 'vol:a/x/e.apk', tier: 'Cold', letter: 'I', sourceState: 'ghost', hashOk: true, retirable: false },
        { fileKey: 'vol:a/x/c.apk', tier: 'Cold', letter: 'I', hashOk: false, retirable: false },
      ],
      retireDirs: [],
      retireBlocked: [{ fileKey: 'vol:a/x/d.apk', reason: '缺 bundle' }],
      retireBytes: 4096,
    },
  };
  const html = retireSummaryHtml(view);
  assert.ok(html.includes('data-action="tier-open-retire"'), '摘要要给去独立页的入口');
  assert.ok(html.includes('1 个还没核过'), '没核过源盘的单独一类');
  assert.ok(html.includes('1 个源盘上已没有'), 'ghost 单独一类');
  assert.ok(html.includes('1 个缺 hash'), '缺 hash 单独一类');
  assert.ok(html.includes('其中 1 个副本只在账上'), '副本没实核不再是阻塞原因，但要标出来');
  assert.ok(!html.includes('源在、副本没实核'), '「副本没实核」已经不当阻塞理由了');
  assert.ok(!html.includes('2 个还没核过') && !html.includes('2 个源盘上已没有'), '能退的那行不能被算进任何一类');
  assert.ok(html.includes('2 个可退役'), '两行都能退');
  assert.ok(html.includes('另有 1 个没进列表'), '没进列表的计数不能丢');
  assert.ok(!html.includes('data-action="tier-retire-source"'), '摘要里不放单行退役按钮');
  assert.ok(!html.includes('data-action="tier-open-ufs"'), '摘要里不铺行，也就没有 UFS 入口');

  assert.equal(retireSummaryHtml({ redundancy: {} }), '', '没有候选就整块不出现');
});

test('retirePageHtml：独立页带工具栏、明细行与空态；正文可单独替换', () => {
  const row = {
    fileKey: 'vol:a/x/a.apk',
    name: 'a.apk',
    rel: 'x/a.apk',
    dir: 'x',
    dirLabel: 'x',
    bundleId: 'vol:a/x',
    bundleRel: 'x',
    tier: 'Cold',
    letter: 'I',
    path: 'I:\\ufs\\Cold\\a.apk',
    absDir: 'I:\\ufs\\Cold',
    size: 4096,
    hash: 'sha256:abc',
    hashOk: true,
    sourceState: 'present',
    retirable: true,
  };
  const html = retirePageHtml({ generatedAt: Date.now(), redundancy: { retire: [row], retireDirs: [], retireBlocked: [] } });
  assert.ok(html.includes('id="retireStage"'), '补画要能按 id 找到容器');
  assert.ok(html.includes('data-action="tier-open-tier"'), '要能回到分层看板');
  assert.ok(html.includes('data-action="tier-retire-source"'), '退役按钮在独立页上');
  assert.ok(html.includes('data-action="tier-open-ufs"'), 'UFS 入口也跟着走');
  assert.ok(html.includes('原版退役'), '标题要写清是哪一页');

  const body = retirePageBodyHtml({ generatedAt: Date.now(), redundancy: { retire: [row], retireDirs: [], retireBlocked: [] } });
  assert.ok(!body.includes('id="retireStage"'), '正文不重复外层容器');
  assert.ok(body.includes('data-action="tier-retire-source"'), '正文里仍是那一张退役表');

  const empty = retirePageHtml({ generatedAt: Date.now(), redundancy: {} });
  assert.ok(empty.includes('现在没有该退役的原版'), '没有候选要有空态，而不是一片空白');

  // 工具栏副标题与正文同源：补画时只换正文、不换这行，数字就会一版旧一版新。
  const sub = retireToolsSubHtml({ generatedAt: Date.now(), redundancy: { retire: [row], retireDirs: [], retireBlocked: [] } });
  assert.ok(sub.includes('1 个候选') && sub.includes('1 个可退役'), '副标题要报候选与可退');
  assert.ok(html.includes(`<span class="tier-tools-sub">${sub}</span>`), '整页渲染必须用同一份副标题');

  const notes = retirePageHtml({ generatedAt: Date.now(), redundancy: {}, degraded: ['Copies: 有 4 块盘没盘符', '标签视图读不到'] });
  assert.ok(notes.includes('核对状态'), '核对类降级要摆在退役页上');
  assert.ok(notes.includes('有 4 块盘没盘符'), '相关的那条要显示');
  assert.ok(!notes.includes('标签视图读不到'), '与核对无关的降级留在看板，不搬过来');
});

test('核对状态：卷号能点进卷页，后面补上盘符 / 盘号 / SN', () => {
  const hostInfo = {
    volumes: { C: 'HOSTC', G: 'A47A-8033' },
    physicalDisks: {
      3: { diskNumber: 3, serial: 'SN-A47A', model: 'SD Reader', volumeIds: ['A47A-8033'] },
    },
  };
  const volumeHints = { '78dd-162c': { host: 'RICHARD' } };
  const view = {
    generatedAt: Date.now(),
    redundancy: {},
    hostInfo,
    volumeHints,
    degraded: [
      'vol:78DD-162C 当前没有盘符，账上 8246 份副本无法核对',
      'vol:A47A-8033 当前没有盘符，账上 8301 份副本无法核对',
      '核对原版是否还在源盘失败：G: 读不进（EACCES）',
    ],
  };
  const html = retireNotesHtml(view);
  assert.match(html, /data-action="open-volume" data-volume="78DD-162C"/, '认不出盘符的卷也要能点');
  assert.match(html, /（主机 RICHARD）/, '归并文档里的主机要补上');
  assert.match(html, /data-action="open-volume" data-volume="A47A-8033"/, '认得出的卷给按钮');
  assert.match(html, /（G: · 盘#3 · SN SN-A47A）/, '能查到就补上盘符、盘号与 SN');
  // 盘符来自归并文档（这盘此刻没挂）时要写清是「文档记的」，别和「当前没有盘符」打架。
  const fromDoc = retireNotesHtml({
    generatedAt: Date.now(),
    redundancy: {},
    hostInfo,
    volumeHints: { '1efa-b734': { letter: 'I:', host: 'RICHARD' } },
    degraded: ['vol:1EFA-B734 当前没有盘符，账上 3 份副本无法核对'],
  });
  assert.match(fromDoc, /（文档记 I: · 主机 RICHARD）/, '文档来的盘符要标明来源');
  assert.match(html, /data-volume="A47A-8033" title="在磁盘管理里打开卷 A47A-8033/, 'title 说明点了会去哪');
  // 源路径 `C:\...` 里的盘符不是「卷引用」，不能被切成按钮。
  const pathLine = retireNotesHtml({
    generatedAt: Date.now(), redundancy: {}, hostInfo,
    degraded: ['核对源盘 C:\\Users\\vivia\\a.txt 失败：文件不存在'],
  });
  assert.ok(!pathLine.includes('data-action="open-volume"'), '路径里的 C:\\ 不算卷引用');
  assert.match(pathLine, /C:\\Users\\vivia\\a\.txt/, '路径原样保留');
  // 没有 hostInfo 时照样能点进卷页（卷页自己去认盘），但补不出盘符 / 盘号 / SN。
  const plain = retireNotesHtml({ generatedAt: Date.now(), redundancy: {}, degraded: ['vol:ABCD-1234 当前没有盘符'] });
  assert.match(plain, /data-action="open-volume" data-volume="ABCD-1234"/, '卷号本身就该能点');
  assert.ok(!plain.includes('tier-vol-ref-sub'), '查不到盘符 / SN 就不补，更不能编');
});

test('volumeHintsFromHostDisksDoc：卷级盘符 / 主机 / SN 从归并文档里取，缺的不编', () => {
  const doc = {
    volumes: [
      { volumeId: 'A47A-8033', drive: 'g', telemetry: { hostname: 'RICHARD' } },
      { volumeId: '78DD-162C', drive: '', telemetry: {} },
      { volumeId: 'vol:58D0-CCB4', drive: 'H:', manualSerial: 'SN-58D0' },
    ],
    hosts: [
      { hostId: 'richard', disks: [{ serial: 'SN-A47A', volumes: ['A47A-8033'] }] },
    ],
  };
  const hints = volumeHintsFromHostDisksDoc(doc);
  assert.deepEqual(hints['a47a-8033'], { letter: 'G:', host: 'RICHARD', serial: 'SN-A47A' }, '盘符补冒号、SN 来自归并树');
  assert.deepEqual(hints['78dd-162c'], undefined, '什么都没有就不留空壳条目');
  assert.deepEqual(hints['58d0-ccb4'], { letter: 'H:', serial: 'SN-58D0' }, 'vol: 前缀要剥掉再当键');
  assert.deepEqual(volumeHintsFromHostDisksDoc(null), {}, '文档读不到就是空表');
});

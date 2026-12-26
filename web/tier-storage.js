// 可选存储的「来历 / 标签 / 剩余百分比 / 筛选排序」——纯函数，不碰浏览器状态。
//
// 单独成模块的理由：层位配置的渲染（tier-view）和模型（tier-actions）都要用这几个函数，
// 但 tier-actions 牵着同步组，渲染层不能为了一个百分比函数把整条浏览器链路带进单测。

/** PowerShell 口径的 GB → 字节；缺失/非法一律 0。 */
export function gbToBytes(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n * 1024 ** 3 : 0;
}

const QUOTA_UNITS = { '': 1, b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4, p: 1024 ** 5 };

/**
 * 网盘容量是登记表单里手填的文本（`1.5 TB` / `1000GB` / `2,000 GiB`），不是遥测数字。
 * 认得出来就折算成字节算百分比；认不出来返回 null，绝不当 0——「不知道」和「满了」是两件事。
 */
export function parseQuotaSize(text) {
  if (typeof text !== 'string') return null;
  const clean = text.trim().replace(/[\s,]/g, '').toLowerCase();
  const match = /^([0-9]+(?:\.[0-9]+)?)([kmgtp]?)(?:i?b)?$/.exec(clean);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  return value * (QUOTA_UNITS[match[2]] || 1);
}

/**
 * 数据组里记录过的卷（host-disks 文档）→ 可选存储记录。
 *
 * 系统记得的不只是「这台机器此刻插着几个盘符」：网盘、别的主机的盘、这次没挂载的卷
 * 都在文档里。层位配置如果只列本机枚举到的那几个，那些存储就永远选不上，
 * 换台机器打开配置还会显示成「没有来历的存储」。
 */
export function recordedVolumesFromDoc(doc, aliases = {}) {
  const list = [];
  const seen = new Set();
  for (const vol of Array.isArray(doc?.volumes) ? doc.volumes : []) {
    const id = String(vol?.volumeId || '').replace(/^vol:/, '').trim();
    const key = id.toLowerCase();
    if (!id || seen.has(key)) continue;
    seen.add(key);
    const tel = vol?.telemetry || {};
    const sizeBytes = gbToBytes(tel.sizeGB);
    const freeBytes = gbToBytes(tel.freeSpaceGB);
    // 遥测记的是「已用百分比」，这里要的是「还剩多少可用」，两者别混。
    const used = Number(tel.usagePercent);
    list.push({
      volumeId: id,
      drive: String(vol?.drive || '').trim(),
      alias: String(aliases?.[`vol:${id}`] || aliases?.[id] || '').trim(),
      volumeName: String(tel.volumeName || '').trim(),
      fileSystem: String(tel.fileSystem || '').trim(),
      hostname: String(tel.hostname || tel.deviceName || vol?.sourceHost || '').trim(),
      // 遥测写端会把「这次没采到」的卷标成 offline 保留下来（见 telemetry-offline.js）；
      // 老记录没有这个字段，按在线处理。容量留着，但别当当前可用空间算。
      online: tel.online !== false,
      lastSeenAt: String(tel.lastSeenAt || ''),
      sizeBytes,
      freeBytes,
      percent: Number.isFinite(used) ? Math.max(0, Math.min(100, 100 - used)) : null,
    });
  }
  return list;
}

/** 剩余可用百分比（0–100 整数）；容量或剩余都拿不到时返回 null，绝不拿 0 冒充。 */
export function freePercentOf({ sizeBytes = 0, freeBytes = 0, percent = null } = {}) {
  const size = Number(sizeBytes) || 0;
  const free = Number(freeBytes) || 0;
  if (size > 0) {
    if (free <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((free / size) * 100)));
  }
  // 只有「容量读不到」时才退回记录里的百分比；null/undefined 不能当 0 用。
  if (percent === null || percent === undefined) return null;
  const pct = Number(percent);
  if (!Number.isFinite(pct)) return null;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

/** 剩余百分比 → 颜色档：够用（ok）/ 吃紧（warn）/ 快满（low）/ 不知道（unknown）。
 *  档位按「占用」说人话定：占用 <75% 绿、75–90% 橙、>90%（剩余不到 10%）才红。
 *  以前是剩余 <20% 就红，等于占用过 80% 就报警，和「盘快满了」的直觉不符。 */
export function freeBand(percent) {
  if (percent === null || percent === undefined) return 'unknown';
  const pct = Number(percent);
  if (!Number.isFinite(pct)) return 'unknown';
  if (pct < 10) return 'low';
  if (pct <= 25) return 'warn';
  return 'ok';
}

/** 一块存储身上的标签：名字（别名优先，没有才用卷标）、类型、所在主机。
 *  别名和卷标是同一样东西的两种叫法，两个都挂上去只会让标签条翻倍。 */
export function storageTags(option = {}) {
  const name = String(option.alias || option.volumeName || '').trim();
  const list = [name, option.kind, option.hostname]
    .map((value) => String(value || '').trim())
    .filter(Boolean);
  return [...new Set(list)];
}

/** 标签 + 出现次数，给筛选条用（次数多的排前面）。 */
export function optionTagCounts(options = []) {
  const counts = new Map();
  for (const option of options) {
    for (const tag of option.tags || storageTags(option)) counts.set(tag, (counts.get(tag) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'zh-CN'));
}

/** 剩余百分比的筛档。文案给人看，值给程序记——换文案不影响已记住的选择。 */
export const FREE_FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'gte50', label: '可用 ≥50%' },
  { id: 'mid', label: '可用 20–50%' },
  { id: 'lt20', label: '可用 <20%' },
  { id: 'unknown', label: '容量未知' },
];

/** 排序方式。默认按盘符，其余都围绕「还剩多少」。 */
export const OPTION_SORTS = [
  { id: 'letter', label: '盘符（默认）' },
  { id: 'percent-asc', label: '可用少的在前' },
  { id: 'percent-desc', label: '可用多的在前' },
  { id: 'space-asc', label: '剩余空间小的在前' },
  { id: 'space-desc', label: '剩余空间大的在前' },
  { id: 'tag', label: '按标签' },
];

const labelOf = (option) => String(option?.label || option?.volumeId || '');
const pctOf = (option) => (option?.freePercent === null || option?.freePercent === undefined ? null : Number(option.freePercent));
const spaceOf = (option) => Number(option?.freeBytes) || 0;

/** 「不知道」永远排在最后：拿不到容量不等于没空间，不能混在最小的那一头。 */
function comparePercent(direction) {
  return (a, b) => {
    const left = pctOf(a);
    const right = pctOf(b);
    if (left === null && right === null) return labelOf(a).localeCompare(labelOf(b));
    if (left === null) return 1;
    if (right === null) return -1;
    return direction * (left - right) || labelOf(a).localeCompare(labelOf(b));
  };
}

function compareSpace(direction) {
  return (a, b) => {
    const left = spaceOf(a);
    const right = spaceOf(b);
    if (left <= 0 && right <= 0) return labelOf(a).localeCompare(labelOf(b));
    if (left <= 0) return 1;
    if (right <= 0) return -1;
    return direction * (left - right) || labelOf(a).localeCompare(labelOf(b));
  };
}

function compareTag(a, b) {
  const left = (a.tags || storageTags(a))[0] || '';
  const right = (b.tags || storageTags(b))[0] || '';
  return left.localeCompare(right, 'zh-CN') || labelOf(a).localeCompare(labelOf(b));
}

/**
 * 按「标签 / 剩余百分比」筛、按选定的口径排。
 *
 * 纯函数：只换 options 的顺序与条目，tiers、path、其余配置一个字不动——
 * 筛选是「看」的方式，不是配置内容，不能因为它把某层当前挂的卷也一起筛掉。
 */
export function filterEditorOptions(editor, { tag = '', free = 'all', sort = 'letter' } = {}) {
  if (!editor) return null;
  const all = Array.isArray(editor.options) ? editor.options : [];
  const tagKey = String(tag || '').trim().toLowerCase();
  const bandMatch = (option) => {
    if (free === 'all') return true;
    const pct = pctOf(option);
    if (free === 'unknown') return pct === null;
    if (pct === null) return false;
    if (free === 'gte50') return pct >= 50;
    if (free === 'mid') return pct >= 20 && pct < 50;
    if (free === 'lt20') return pct < 20;
    return true;
  };
  let options = all.filter((option) => {
    if (tagKey) {
      const tags = (option.tags || storageTags(option)).map((value) => String(value).toLowerCase());
      if (!tags.includes(tagKey)) return false;
    }
    return bandMatch(option);
  });
  if (sort === 'percent-asc') options = options.slice().sort(comparePercent(1));
  else if (sort === 'percent-desc') options = options.slice().sort(comparePercent(-1));
  else if (sort === 'space-asc') options = options.slice().sort(compareSpace(1));
  else if (sort === 'space-desc') options = options.slice().sort(compareSpace(-1));
  else if (sort === 'tag') options = options.slice().sort(compareTag);
  return { ...editor, options, total: all.length, filter: { tag: String(tag || ''), free, sort } };
}

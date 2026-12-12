// 卷身份 → 盘符的纯函数：预检、提示语、副本视图共用，不碰 window / fetch，便于单测。
//
// 约定（与 /api/hostinfo 一致）：
// - volumes 形如 { C: 'BEDE-7CA6', D: null }；空值表示「这个盘符这次没读出卷身份」，不是「没有这个盘」。
// - 卷 ID 是卷的身份（盘根 .dir-struct-id 或卷序列号），与盘符、与哪台机器无关；
//   同一块盘换个盘符，ID 不变，所以映射只能按 ID 反查，不能按盘符猜。

/** hostinfo.volumes → Map(卷 ID → 盘符)。空值、非法盘符跳过。 */
export function letterMapFromVolumes(volumes) {
  const map = new Map();
  for (const [letter, volumeId] of Object.entries(volumes || {})) {
    const id = String(volumeId || '').trim();
    const clean = String(letter || '').replace(/:$/, '').trim().toUpperCase();
    if (!id || !/^[A-Z]$/.test(clean)) continue;
    if (!map.has(id)) map.set(id, clean);
  }
  return map;
}

/** 本机已认到的卷，形如 `C/BEDE-7CA6、D/4f7c29f5…`；一个都没有时返回空串。 */
export function describeLetterMap(letters) {
  const pairs = [...(letters || new Map()).entries()]
    .sort((a, b) => a[1].localeCompare(b[1]))
    .map(([id, letter]) => `${letter}/${id}`);
  return pairs.join('、');
}

/**
 * 源路径解析不出时，把「缺哪个卷、本机有哪些卷、为什么没读到」拼成一句人话。
 * 返回空串表示没有可解释的内容（调用方自己兜底文案）。
 */
export function describeMissingVolumes({ volumeIds = [], letters = new Map(), error = '', volumeErrors = [] } = {}) {
  const missing = [...new Set(volumeIds.map((id) => String(id || '').trim()).filter(Boolean))];
  const known = describeLetterMap(letters);
  const parts = [];

  if (missing.length) parts.push(`卷 ${missing.join('、')} 在本机没有对应盘符`);
  if (error) parts.push(`读本机盘信息失败：${error}`);
  const reasons = (volumeErrors || [])
    .filter((item) => item && item.letter)
    .map((item) => `${String(item.letter).toUpperCase()} 盘读不到卷身份：${item.reason || '原因未知'}`);
  if (reasons.length) parts.push(reasons.join('；'));
  if (known) parts.push(`本机已识别 ${known}`);
  else if (!error && missing.length) parts.push('本机没有识别到任何卷');

  return parts.join('；');
}
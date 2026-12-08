// 标签取值层的纯函数：清洗、合并、增删、匹配。
//
// 这里不关心标签存在哪里，只回答「这组标签现在是什么」。各存储的条数 / 长度上限
// 由调用方传入，不在底层写死。

const SPLIT_RE = /[,，、;；\s]+/;

/**
 * 清洗一组标签：去空白、去空、去重（区分大小写），可按条数和长度截断。
 * 顺序保留第一次出现的位置。
 */
export function cleanTags(value, { maxCount = Infinity, maxLength = Infinity } = {}) {
  const out = [];
  for (const raw of Array.isArray(value) ? value : []) {
    const tag = String(raw ?? '').trim().slice(0, maxLength);
    if (!tag || out.includes(tag)) continue;
    out.push(tag);
    if (out.length >= maxCount) break;
  }
  return out;
}

/** 输入框文本 → 标签数组；逗号、顿号、分号、空白都算分隔。 */
export function parseTagText(text, options = {}) {
  if (Array.isArray(text)) return cleanTags(text, options);
  return cleanTags(String(text ?? '').split(SPLIT_RE), options);
}

/** 多组标签取并集（保留先出现的顺序）。 */
export function mergeTags(...lists) {
  return cleanTags(lists.flat());
}

/** 追加标签；已有标签不重复，超过上限时截断。 */
export function addTags(current, additions, options = {}) {
  return cleanTags([...(Array.isArray(current) ? current : []), ...(Array.isArray(additions) ? additions : [])], options);
}

/** 移除标签，其余顺序不变。 */
export function removeTags(current, removals) {
  const drop = new Set((Array.isArray(removals) ? removals : [removals])
    .map((tag) => String(tag ?? '').trim())
    .filter(Boolean));
  return cleanTags(current).filter((tag) => !drop.has(tag));
}

export function hasTag(tags, tag) {
  const value = String(tag ?? '').trim();
  return Boolean(value) && (Array.isArray(tags) ? tags : []).includes(value);
}

/** and：同时命中全部；or：任一命中。空选择返回空结果，不当作「全选」。 */
export function matchTags(tags, selected, mode = 'and') {
  const wanted = cleanTags(selected);
  if (!wanted.length) return false;
  const list = cleanTags(tags);
  return mode === 'or'
    ? wanted.some((tag) => list.includes(tag))
    : wanted.every((tag) => list.includes(tag));
}

// 全局约定的标签名。这里只集中「名字」，不把系统开关和普通标签混成一个池：
// public_target 是发布开关，hide 是显示开关，public / archive 是 UFS 节点语义，
// 书签 / zip-bookmark 是导出保留标签。

export const PUBLIC_TARGET_TAG = 'public_target';
export const PUBLIC_TAG = 'public';
export const HIDE_TAG = 'hide';
export const ARCHIVE_TAG = 'archive';
export const BOOKMARK_TAG = '书签';
export const ZIP_BOOKMARK_TAG = 'zip-bookmark';

export const TAG_NAMES = Object.freeze({
  publicTarget: PUBLIC_TARGET_TAG,
  public: PUBLIC_TAG,
  hide: HIDE_TAG,
  archive: ARCHIVE_TAG,
  bookmark: BOOKMARK_TAG,
  zipBookmark: ZIP_BOOKMARK_TAG,
});

const SYSTEM = new Set(Object.values(TAG_NAMES));

/** 这个名字是否由系统 / 导出流程消费（不代表它不能当普通标签删掉）。 */
export function isSystemTag(tag) {
  return SYSTEM.has(String(tag ?? '').trim());
}

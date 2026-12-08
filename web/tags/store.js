// 标签读写门面：按绑定对象决定读哪个命名空间，调用方不拼路径。
//
// 读取是「视图合并」：卷 / 网盘的主标签账在 sharded，storage-meta 里的同 key 标签
// 和笔记只读合并，不把两边混写。写入严格按 binding.store 走：
//   sharded     → 卷 / 网盘 / UFS 节点的分片事件
//   meta        → 分区 / 磁盘的 storage-meta
//   document    → file-tags 整表（读侧归 onenav / manifest 导出，写入待迁移）
//   annotations → 此电脑页 annotations（历史事实源）

import {
  readFileTagState,
  readNetDriveTagState,
  readUfsTagState,
  readVolumeTagState,
  setFileTag,
  setNetDriveTags,
  setUfsNodeTags,
  setVolumeTags,
} from '../tags-sharded.js';
import {
  loadStorageMeta,
  normalizeStorageMeta,
  saveStorageMeta,
} from '../storage-meta-store.js';
import { bindStorageRow, TAG_STORES } from './bindings.js';
import { cleanTags } from './values.js';

const cleanList = (value) => cleanTags(value);

async function primaryStateOf(connected, binding) {
  if (binding.store !== TAG_STORES.sharded) return { tags: [], found: false, updatedAt: '' };
  if (!connected?.fp) return { tags: [], found: false, updatedAt: '' };
  if (binding.scope === 'volume') {
    const state = await readVolumeTagState(connected, binding.volumeId);
    return { tags: cleanList(state.tags), found: state.found, updatedAt: state.updatedAt };
  }
  if (binding.scope === 'net') {
    const state = await readNetDriveTagState(connected, binding.dir);
    return { tags: cleanList([...state.tags]), found: state.found, updatedAt: state.updatedAt };
  }
  if (binding.scope === 'ufs-node') {
    const state = await readUfsTagState(connected, binding.bundleId);
    return {
      tags: cleanList(state.tags.get(binding.rel || '') || []),
      found: state.found,
      updatedAt: state.updatedAt,
    };
  }
  if (binding.scope === 'file') {
    const state = await readFileTagState(connected, binding.volumeKey);
    return {
      tags: cleanList(state.tags.get(binding.rel || '') || []),
      found: state.found,
      updatedAt: state.updatedAt,
    };
  }
  return { tags: [], found: false, updatedAt: '' };
}

async function storageMetaMap(options = {}) {
  if (options.storageMeta && typeof options.storageMeta === 'object') {
    return normalizeStorageMeta(options.storageMeta);
  }
  if (typeof options.loadStorageMeta === 'function') {
    const result = await options.loadStorageMeta();
    return normalizeStorageMeta(result?.map || result || {});
  }
  const result = await loadStorageMeta();
  return normalizeStorageMeta(result?.map || {});
}

async function metaEntryOf(binding, options = {}) {
  if (!binding.metaKey) return { tags: [], note: '', found: false, updatedAt: '' };
  const map = await storageMetaMap(options);
  const entry = map[binding.metaKey];
  return {
    tags: cleanList(entry?.tags),
    note: String(entry?.note || ''),
    found: Boolean(entry),
    updatedAt: String(entry?.updatedAt || ''),
  };
}

/**
 * 读一个标签目标的完整视图。
 *
 * @returns {Promise<{key,scope,tags,note,sources}>}
 * `sources` 保留每本账各自的标签，调用方要解释「这条标签从哪来」时用。
 */
export async function readTagView(connected, binding, options = {}) {
  const primary = await primaryStateOf(connected, binding);
  const meta = await metaEntryOf(binding, options);

  const primaryAt = Date.parse(primary.updatedAt || '') || 0;
  const metaAt = Date.parse(meta.updatedAt || '') || 0;

  let tags = [];
  let authority = '';
  if (primary.found && meta.found) {
    // 迁移期：旧账更新时间更晚才回退；同等时间主账优先，切换完成后就是主账独大。
    if (metaAt > primaryAt) {
      tags = meta.tags;
      authority = 'storage-meta';
    } else {
      tags = primary.tags;
      authority = binding.namespace;
    }
  } else if (primary.found) {
    tags = primary.tags;
    authority = binding.namespace;
  } else if (meta.found) {
    tags = meta.tags;
    authority = 'storage-meta';
  }

  const sources = [];
  if (binding.store === TAG_STORES.sharded) {
    sources.push({
      namespace: binding.namespace,
      store: binding.store,
      tags: primary.tags,
      note: '',
      updatedAt: primary.updatedAt,
    });
  }
  if (binding.metaKey) {
    sources.push({
      namespace: 'storage-meta',
      store: TAG_STORES.meta,
      tags: meta.tags,
      note: meta.note,
      updatedAt: meta.updatedAt,
    });
  }

  const updatedAt = [primary.updatedAt, meta.updatedAt]
    .filter(Boolean)
    .sort((a, b) => (Date.parse(a) || 0) - (Date.parse(b) || 0))
    .pop() || '';

  return {
    key: binding.key,
    scope: binding.scope,
    tags,
    note: meta.note,
    sources,
    found: primary.found || meta.found,
    updatedAt,
    authority,
  };
}

/**
 * 写标签。只写 binding.store 指定的那一本账，不做双写。
 *
 * `options.note` 对 meta 绑定生效；对 sharded 的卷 / 网盘，标签写 sharded，
 * 笔记要单独调 `writeBindingNote`，避免一次操作把两本账混在一起。
 */
export async function writeBindingTags(connected, binding, tags, options = {}) {
  const list = cleanList(tags);
  if (binding.store === TAG_STORES.sharded) {
    if (!connected?.fp) throw new Error('数据同步组尚未就绪，无法写入标签');
    if (binding.scope === 'volume') {
      return { key: binding.key, store: binding.store, path: await setVolumeTags(connected, binding.volumeId, list, options), tags: list };
    }
    if (binding.scope === 'net') {
      return { key: binding.key, store: binding.store, path: await setNetDriveTags(connected, binding.dir, list, options), tags: list };
    }
    if (binding.scope === 'ufs-node') {
      return {
        key: binding.key,
        store: binding.store,
        path: await setUfsNodeTags(connected, binding.bundleId, binding.rel || '', list, options),
        tags: list,
      };
    }
    if (binding.scope === 'file') {
      if (!binding.rel) throw new Error('文件标签要指定 rel，不能写整卷');
      return {
        key: binding.key,
        store: binding.store,
        path: await setFileTag(connected, binding.volumeKey, binding.rel, list, options),
        tags: list,
      };
    }
    throw new Error(`不支持的 sharded 标签作用域：${binding.scope}`);
  }

  if (binding.store === TAG_STORES.meta) {
    if (!binding.metaKey) throw new Error('缺少 storage-meta key');
    const current = await metaEntryOf(binding, options);
    const note = options.note === undefined ? current.note : String(options.note || '');
    const saved = await saveStorageMeta(binding.metaKey, { tags: list, note });
    return { key: binding.key, store: binding.store, path: binding.path, tags: list, saved: saved.saved, error: saved.error };
  }

  throw new Error(`标签命名空间 ${binding.namespace} 还没有统一写入适配器`);
}

/** 写笔记；只动 storage-meta，保留那一行已有的标签。 */
export async function writeBindingNote(connected, binding, note, options = {}) {
  if (!binding.supportsNote || !binding.metaKey) throw new Error(`标签作用域 ${binding.scope} 不支持笔记`);
  const current = await metaEntryOf(binding, options);
  const saved = await saveStorageMeta(binding.metaKey, {
    tags: current.tags,
    note: String(note || ''),
  });
  return { key: binding.key, store: TAG_STORES.meta, path: binding.path, note: String(note || ''), saved: saved.saved, error: saved.error };
}

/** 存储行读写快捷入口：绑定 + 视图一次完成。 */
export async function readStorageRowView(connected, row, options = {}) {
  return readTagView(connected, bindStorageRow(row), options);
}

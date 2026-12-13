// 按类型的存储接口契约（没有后端代码）。
//
// 约定：接口描述「保存一份副本 / 一批标签 / 一份文件列表」，
// 不描述目录、分片、文件 —— 那些是 zenfs / PouchDB 实现内部的事。
//
// 方法出错时抛 StorageError；领域层用 result.fromError / toIssue 翻译成 issues。

import { CODES, fromError, issue } from '../result.js';

export const STORAGE_ERROR_CODES = new Set(['ENOENT', 'EACCES', 'ECONFLICT', 'EIO', 'ENOTSUP']);

export class StorageError extends Error {
  constructor(code, { path = '', detail = '', cause = null } = {}) {
    const value = STORAGE_ERROR_CODES.has(code) ? code : 'EIO';
    super(detail || value);
    this.name = 'StorageError';
    this.code = value;
    this.path = String(path || '');
    if (cause) this.cause = cause;
  }
}

export function storageError(code, extra = {}) {
  return new StorageError(code, extra);
}

export function isStorageError(err) {
  return err instanceof StorageError || err?.name === 'StorageError';
}

export function isNotFound(err) {
  return isStorageError(err) && err.code === 'ENOENT';
}

/** 存储错误 → issue（ENOENT 是 not-found，其余按 code 映射）。 */
export function toIssue(err, extra = {}) {
  if (isStorageError(err)) {
    const code = err.code === 'ENOENT'
      ? CODES.NOT_FOUND
      : err.code === 'ECONFLICT'
        ? CODES.CONFLICT
        : err.code === 'ENOTSUP'
          ? CODES.UNSUPPORTED
          : CODES.IO;
    return issue(code, { path: extra.path || err.path, detail: extra.detail || err.message });
  }
  return fromError(err, extra);
}

/** 每个集合必须提供的方法；只查函数存在，不查行为。 */
export const STORE_SHAPE = Object.freeze({
  copies: ['append', 'read', 'readAll'],
  ufs: ['appendBundle', 'readBundles', 'appendTags', 'readTags'],
  fileList: ['get', 'put', 'markRemoved'],
  docs: ['get', 'put'],
});

/** 校验一个 store 实例的形状；缺方法/缺 id 抛 TypeError。 */
export function assertStore(store) {
  if (!store || typeof store !== 'object') throw new TypeError('store 不是对象');
  if (!String(store.id || '')) throw new TypeError('store 缺 id');
  if (typeof store.ready !== 'function') throw new TypeError('store 缺 ready()');
  for (const [collection, methods] of Object.entries(STORE_SHAPE)) {
    const target = store[collection];
    if (!target || typeof target !== 'object') {
      throw new TypeError(`store 缺集合 ${collection}`);
    }
    for (const method of methods) {
      if (typeof target[method] !== 'function') {
        throw new TypeError(`store.${collection} 缺方法 ${method}()`);
      }
    }
  }
  return store;
}
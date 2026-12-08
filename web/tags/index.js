// 标签机制库的统一出口。
//
// 命名空间仍然分开（file / ufs / volume / net / storage-meta / annotations），
// 但路径、稳定键、绑定和读写适配器只在这里定义一次。

export * from './constants.js';
export * from './paths.js';
export * from './bindings.js';
export * from './values.js';
export * from './store.js';
export * from './tag-index.js';

// 兼容层：设备身份域已按职责拆成三个模块。
//
//   device-schema.js   —— 数据形状：实体类型、alias kind 表、结构校验（sanitizeRegistry）
//   device-indexes.js  —— 只读索引：SN→卷、别名→规范 ID、卷↔盘归属
//   device-store.js    —— 写入：五个 upsert / remove + 唯一 IO 壳（/device-registry.json）
//
// 这里只做 re-export，不写任何逻辑。现有调用方（host-disks-panel / 单测）继续
// 从本文件取，迁完再删。新代码请直接 import 对应分层。

export * from './device-schema.js';
export * from './device-indexes.js';
export * from './device-store.js';
# Changelog

## Unreleased

## 0.1.1

- 无功能变更。用于验证 npm OIDC trusted publishing 流水线（首个由 CI 发布的版本）。

## 0.1.0

- 首个可用版本。
- `write()` 只重写变更过的分片，批量提交不再反复落盘全部分片。
- 补充 npm 发布元数据与 `dir-index` GitHub Actions（测试 + tag 发布）。
- 发布改为 npm OIDC trusted publishing；修复 tag 推送未触发 workflow 的问题。
- 修正首次发布说明：新包必须先手动发布创建包记录，之后才能配置 trusted publisher。
- `openDirIndex()`：按目录 mtime 做逐层增量校验，返回 reusable / stale / removed。
- `write()`：提交目录与文件记录，按一级子目录分片、原子写。
- `hashFor()` / `rememberHash()`：按 size + mtime 复用内容哈希，供写入阶段回填。
- `invalidate()` / `clear()`：单目录失效与整份清除。
- 跨平台路径键与缓存目录默认值（LOCALAPPDATA / XDG_CACHE_HOME / ~/.cache）。

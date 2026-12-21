import test from 'node:test';
import assert from 'node:assert/strict';
import { LEGACY_NAMES, findLegacyUses, formatUses } from '../scripts/check-legacy-names.mjs';

test('旧名清单包含本轮收敛掉的四个名字', () => {
  for (const name of ['volumeFileKey', 'fileKeyForNode', 'fileKeyFromBundle', 'fileKeyForLocalPath']) {
    assert.ok(LEGACY_NAMES.includes(name), `${name} 应在旧名清单里`);
  }
});

test('能识别出使用点，不把注释当命中', () => {
  const src = 'const a = volumeFileKey(s, r);\n// volumeFileKey 已废弃\n';
  const uses = findLegacyUses('x.js', src);
  assert.equal(uses.length, 1);
  assert.equal(uses[0].line, 1);
  assert.equal(formatUses(uses), 'x.js:1: volumeFileKey');
});

test('本机源建条目是禁止项：新包只允许卷源', () => {
  const src = "makeEntry({ source: { kind: 'local', path: 'D:\\\\Photos' }, name: 'x' });\n";
  const hits = findLegacyUses('x.js', src);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].why, 'local-source');
});

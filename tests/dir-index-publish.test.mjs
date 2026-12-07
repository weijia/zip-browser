import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
  '..',
);

test('dir-index 包元数据已按可发布状态配置', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'packages/dir-index/package.json'), 'utf8'));
  assert.equal(pkg.name, 'dir-index');
  assert.equal(pkg.version, '0.1.0');
  assert.equal(pkg.publishConfig?.access, 'public');
  assert.match(pkg.repository?.url || '', /github\.com\/weijia\/zip-browser/);
  assert.equal(pkg.repository?.directory, 'packages/dir-index');
  assert.match(pkg.scripts?.prepublishOnly || '', /npm test/);
  for (const file of ['index.js', 'src', 'README.md', 'CHANGELOG.md', 'LICENSE']) {
    assert.ok(pkg.files.includes(file), `发布清单缺少 ${file}`);
  }
});

test('dir-index workflow 覆盖测试、tag 触发与 OIDC 发布', async () => {
  const text = await fs.readFile(path.join(root, '.github/workflows/dir-index.yml'), 'utf8');
  assert.match(text, /npm test --prefix packages\/dir-index/);
  assert.match(text, /npm pack --dry-run/);
  assert.match(text, /tags:\s*\['dir-index-v\*'\]/);
  assert.match(text, /refs\/tags\/dir-index-v/);
  assert.match(text, /id-token:\s*write/);
  assert.match(text, /node-version:\s*'24'/);
  assert.match(text, /npm@11\.5\.1/);
  assert.match(text, /working-directory: packages\/dir-index/);
  assert.doesNotMatch(text, /NPM_TOKEN/);
});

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
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(pkg.publishConfig?.access, 'public');
  assert.match(pkg.repository?.url || '', /github\.com\/weijia\/zip-browser/);
  assert.equal(pkg.repository?.directory, 'packages/dir-index');
  assert.match(pkg.scripts?.prepublishOnly || '', /npm test/);
  for (const file of ['index.js', 'src', 'README.md', 'CHANGELOG.md', 'LICENSE']) {
    assert.ok(pkg.files.includes(file), `发布清单缺少 ${file}`);
  }
});

test('主项目按 registry 版本依赖 dir-index，不再走本地 file: 链接', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'packages/dir-index/package.json'), 'utf8'));
  const rootPkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const spec = rootPkg.dependencies?.['dir-index'];
  assert.ok(spec, '主项目缺少 dir-index 依赖');
  assert.doesNotMatch(spec, /^(file|link):/, '发布后应改为 registry 版本区间');
  assert.match(spec, /^\^\d+\.\d+\.\d+$/);
  // 0.x 的 caret 只覆盖同一 minor，依赖区间必须与包版本同一 minor。
  const depMinor = spec.replace(/^\^/, '').split('.').slice(0, 2).join('.');
  const pkgMinor = pkg.version.split('.').slice(0, 2).join('.');
  assert.equal(depMinor, pkgMinor);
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

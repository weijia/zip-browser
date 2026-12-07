import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_HIDDEN_DIR_PATTERNS,
  HIDDEN_DIRS_DATA_PATH,
  hiddenDirPatterns,
  hiddenDirKind,
  isHiddenDirName,
  addHiddenDirName,
  removeHiddenDirName,
  resetHiddenDirs,
  patternMatches,
  hiddenDirDoc,
  applyHiddenDirDoc,
  setHiddenDirsOnChange,
  isHideTag,
  hasHideTag,
} from '../web/hidden-dirs.js';

function memoryStorage() {
  const data = new Map();
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
  };
}

beforeEach(() => {
  globalThis.localStorage = memoryStorage();
  setHiddenDirsOnChange(null);
  resetHiddenDirs();
});

afterEach(() => setHiddenDirsOnChange(null));

test('hide 标签大小写不敏感，磁盘/目录/文件共用同一判断', () => {
  assert.equal(isHideTag('hide'), true);
  assert.equal(isHideTag(' HIDE '), true);
  assert.equal(isHideTag('public_target'), false);
  assert.equal(hasHideTag(['git', 'Hide']), true);
  assert.equal(hasHideTag([]), false);
  assert.equal(hasHideTag(null), false);
});

test('缺省名单不区分大小写，`*` 覆盖带编号的系统目录', () => {
  assert.ok(DEFAULT_HIDDEN_DIR_PATTERNS.includes('System Volume Information'));
  assert.equal(isHiddenDirName('system volume information'), true);
  assert.equal(isHiddenDirName('$Recycle.Bin'), true);
  assert.equal(isHiddenDirName('RECYCLER'), true);
  assert.equal(isHiddenDirName('FOUND.000'), true);
  assert.equal(isHiddenDirName('.Trash-1000'), true);
  assert.equal(isHiddenDirName('projects'), false);
  assert.equal(patternMatches('FOUND.*', 'found'), false);
});

test('自定义隐藏按名字生效，重复添加不产生两条', () => {
  addHiddenDirName('  TempCache  ');
  addHiddenDirName('tempcache');
  assert.equal(isHiddenDirName('TempCache'), true);
  assert.equal(isHiddenDirName('tempcache'), true);
  assert.equal(isHiddenDirName('other'), false);
  assert.equal(hiddenDirPatterns().filter((name) => name.toLowerCase() === 'tempcache').length, 1);
  assert.equal(hiddenDirKind('TempCache'), 'custom');
});

test('恢复显示：缺省项可单独关掉，自定义项也可移除；恢复缺省名单清掉两处记忆', () => {
  removeHiddenDirName('System Volume Information');
  assert.equal(isHiddenDirName('System Volume Information'), false);
  assert.equal(isHiddenDirName('$RECYCLE.BIN'), true);
  assert.equal(hiddenDirKind('System Volume Information'), 'default');

  addHiddenDirName('TempCache');
  removeHiddenDirName('TempCache');
  assert.equal(isHiddenDirName('TempCache'), false);

  resetHiddenDirs();
  assert.equal(isHiddenDirName('System Volume Information'), true);
  assert.equal(hiddenDirPatterns().length, DEFAULT_HIDDEN_DIR_PATTERNS.length);
});

test('没有 localStorage 时仍能按缺省名单过滤', () => {
  delete globalThis.localStorage;
  assert.equal(isHiddenDirName('System Volume Information'), true);
  assert.equal(isHiddenDirName('keep-me'), false);
  assert.deepEqual(addHiddenDirName('TempCache'), hiddenDirPatterns());
});

test('数据组文档只保留用户改动，并在每次改动后通知同步', () => {
  const seen = [];
  setHiddenDirsOnChange((doc) => seen.push(doc));
  assert.equal(HIDDEN_DIRS_DATA_PATH, '/hidden-dirs.json');

  addHiddenDirName('TempCache');
  removeHiddenDirName('System Volume Information');
  const doc = hiddenDirDoc();
  assert.equal(doc.v, 1);
  assert.ok(doc.updatedAt > 0);
  assert.deepEqual(doc.custom, ['TempCache']);
  assert.deepEqual(doc.disabled, ['System Volume Information']);
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1].disabled, ['System Volume Information']);
});

test('远端文档更新时间更近时采用；采用过程不再触发写回', () => {
  let writes = 0;
  setHiddenDirsOnChange(() => { writes += 1; });
  const remote = {
    v: 1,
    updatedAt: Date.now() + 5000,
    custom: ['RemoteCache'],
    disabled: ['RECYCLER'],
  };
  applyHiddenDirDoc(remote);
  assert.equal(isHiddenDirName('RemoteCache'), true);
  assert.equal(isHiddenDirName('RECYCLER'), false);
  assert.equal(writes, 0);
  assert.equal(hiddenDirDoc().updatedAt, remote.updatedAt);
});

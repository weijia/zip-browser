import test from 'node:test';
import assert from 'node:assert/strict';

const makeEl = (dataset = {}) => ({
  dataset,
  checked: false,
  disabled: false,
  textContent: '',
  innerHTML: '',
  classList: {
    hidden: true,
    add(c) { if (c === 'hidden') this.hidden = true; },
    remove(c) { if (c === 'hidden') this.hidden = false; },
    contains(c) { return c === 'hidden' ? this.hidden : false; },
  },
});

test('批量工具栏有「+UFS 免hash」，计数与禁用跟 +UFS 同一口径', async () => {
  const file = makeEl({ path: 'C:\\tmp\\a.txt', name: 'a.txt', dir: 'false' });
  const dir = makeEl({ path: 'C:\\tmp\\sub', name: 'sub', dir: 'true' });
  const zipped = makeEl({ path: 'zip:abc1\\b.txt', name: 'b.txt', dir: 'false' });
  const boxes = [file, dir, zipped];
  const els = {
    trashAll: makeEl(), trashCount: makeEl(), trashCurrentCount: makeEl(),
    selectionDirCount: makeEl(), selectionArchiveCount: makeEl(),
    selectionAddFilesBtn: makeEl(), selectionAddDirsBtn: makeEl(), selectionArchiveBtn: makeEl(),
    selectionUfsBtn: makeEl(), selectionUfsCount: makeEl(),
    selectionUfsNohashBtn: makeEl(), selectionUfsNohashCount: makeEl(),
    selectionTagBtn: makeEl(), selectionClearBtn: makeEl(),
  };
  const savedDocument = globalThis.document;
  globalThis.document = {
    getElementById: (id) => els[id] || null,
    querySelectorAll: (selector) => (selector === '.trash-check' ? boxes : []),
    addEventListener: () => {},
  };
  try {
    const ui = await import('../web/trash-ui.js?harness=ufs-nohash');
    ui.initTrash({
      api: async () => ({ ok: true }),
      getDir: () => 'C:\\tmp',
      refresh: () => {},
      status: () => {},
    });

    // 按钮渲染在工具栏里，位置紧跟 +UFS
    const html = ui.trashToolbarHtml();
    assert.match(html, /data-action="selection-ufs-nohash"/);
    assert.match(html, /id="selectionUfsNohashCount"/);
    assert.ok(html.indexOf('selection-ufs"') < html.indexOf('selection-ufs-nohash"'), '+UFS 免hash 排在 +UFS 之后');

    // 没勾选时两个按钮都禁用
    ui.resetTrashSelection();
    assert.equal(els.selectionUfsBtn.disabled, true);
    assert.equal(els.selectionUfsNohashBtn.disabled, true);

    // 勾一个文件：计数与可用状态同步
    file.checked = true;
    await ui.handleTrashAction('trash-check', file);
    assert.equal(els.selectionUfsCount.textContent, '1');
    assert.equal(els.selectionUfsNohashCount.textContent, '1');
    assert.equal(els.selectionUfsNohashBtn.disabled, false);

    // 再加一个目录：目录本来就不算 hash，但同样能写 bundle，所以也计入
    dir.checked = true;
    await ui.handleTrashAction('trash-check', dir);
    assert.equal(els.selectionUfsNohashCount.textContent, '2');

    // zip 内条目加不进去：两边都不计数
    zipped.checked = true;
    await ui.handleTrashAction('trash-check', zipped);
    assert.equal(els.selectionUfsCount.textContent, '2');
    assert.equal(els.selectionUfsNohashCount.textContent, '2');

    // 全选后清空：回到禁用
    ui.clearSelection();
    assert.equal(els.selectionUfsNohashCount.textContent, '0');
    assert.equal(els.selectionUfsNohashBtn.disabled, true);
  } finally {
    globalThis.document = savedDocument;
  }
});

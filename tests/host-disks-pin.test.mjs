// 「定在最顶上」：localStorage 状态的读写、显式 / 派生钉住的规则、以及排序。
//
// 派生规则是这一页最容易出错的地方：钉一个卷不能顺着「卷 → 盘 → 主机」把整台机器都钉住，
// 所以这里逐条钉住规则都单独断言一遍，而不是只看「有没有出现钉标」。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  hostDisksPageModel,
  readPinState,
  serializePinState,
  togglePin,
  sortPinnedRows,
  resolveHostDisksPins,
  renderHostDisksPageHtml,
  HOST_DISKS_PIN_KEY,
} from '../web/host-disks-page.js';

/** 一台主机、一块盘、两个卷，另有一个没归到盘上的卷；一个网盘对上 D: 的卷。 */
function fixtureDoc() {
  return {
    volumes: [
      { volumeId: 'AAAA-1111', drive: 'C:', telemetry: { hostname: 'LAPTOP', sizeGB: 500, freeSpaceGB: 100 } },
      { volumeId: 'BBBB-2222', drive: 'D:', telemetry: { hostname: 'LAPTOP', sizeGB: 1000, freeSpaceGB: 500 } },
      { volumeId: 'CCCC-3333', drive: 'E:', telemetry: { hostname: 'LAPTOP', sizeGB: 200, freeSpaceGB: 50 } },
    ],
    hosts: [{
      hostId: 'h1',
      hostname: 'LAPTOP',
      deviceUuid: 'uuid-1',
      local: true,
      disks: [{
        serial: 'SN001',
        diskId: 'd1',
        model: 'SSD',
        volumes: ['AAAA-1111', 'BBBB-2222'],
        logicalDisks: [],
      }],
      unassigned: [{ volumeId: 'CCCC-3333' }],
    }],
    orphans: [],
  };
}

function fixtureNets() {
  return [{ dir: '/net/ali', label: 'Ali', volumeId: 'BBBB-2222', total: '1TB', free: '500GB' }];
}

function buildView(pins = null) {
  return hostDisksPageModel({ doc: fixtureDoc(), netDrives: fixtureNets(), pins });
}

// 网盘行也会带 volumeId（它挂在哪条卷上），所以找卷要排掉 kind==='net'。
const volumeOf = (view, id) => view.storages.find((row) => row.kind !== 'net' && row.volumeId === id);
const netOf = (view) => view.netdrives[0];

test('钉住状态只认字符串键，脏数据当没存过', () => {
  assert.deepEqual(readPinState('not json'), { hosts: [], disks: [], volumes: [], partitions: [], nets: [] });
  assert.deepEqual(readPinState(null), { hosts: [], disks: [], volumes: [], partitions: [], nets: [] });
  const state = readPinState({
    v: 1,
    disks: ['DISK:SN001', 'disk:sn001', '', 123],
    volumes: ['vol:AAAA-1111'],
    unknown: ['x'],
  });
  assert.deepEqual(state.disks, ['disk:sn001']);
  assert.deepEqual(state.volumes, ['vol:aaaa-1111']);
  assert.equal(state['unknown'], undefined);
});

test('序列化带版本号，读回来还是同一份', () => {
  const raw = serializePinState({ hosts: ['host:h1'], disks: ['disk:sn001'] });
  assert.equal(JSON.parse(raw).v, 1);
  assert.deepEqual(readPinState(raw), { hosts: ['host:h1'], disks: ['disk:sn001'], volumes: [], partitions: [], nets: [] });
  assert.equal(HOST_DISKS_PIN_KEY, 'zb:host-disks-pin');
});

test('togglePin 加上再取消；键前缀认不出来就不动状态', () => {
  const added = togglePin({}, 'disk:sn001');
  assert.equal(added.pinned, true);
  assert.deepEqual(added.state.disks, ['disk:sn001']);
  const removed = togglePin(added.state, 'DISK:SN001');
  assert.equal(removed.pinned, false);
  assert.deepEqual(removed.state.disks, []);
  const ignored = togglePin({}, 'whatever:1');
  assert.equal(ignored.pinned, false);
  assert.deepEqual(ignored.state.disks, []);
});

test('钉磁盘：本盘的卷和所属主机随之上浮', () => {
  const view = buildView({ disks: ['disk:sn001'] });
  assert.equal(view.disks[0].pin.explicit, true);
  assert.equal(view.hosts[0].pin.explicit, false);
  assert.equal(view.hosts[0].pin.derived, true);
  assert.match(view.hosts[0].pin.because, /磁盘/);
  assert.equal(volumeOf(view, 'AAAA-1111').pin.derived, true);
  assert.equal(volumeOf(view, 'BBBB-2222').pin.derived, true);
});

test('钉卷：只带出所属磁盘和主机，不牵连同盘其它卷', () => {
  const view = buildView({ volumes: ['vol:aaaa-1111'] });
  assert.equal(volumeOf(view, 'AAAA-1111').pin.explicit, true);
  assert.equal(volumeOf(view, 'BBBB-2222').pin, null);
  // 主机记录里的「未归属」卷也不能被带上来。
  assert.equal(volumeOf(view, 'CCCC-3333').pin, null);
  assert.equal(view.disks[0].pin.derived, true);
  assert.equal(view.hosts[0].pin.derived, true);
  // 派生出来的主机不再向外扩散：宿主机的其它盘 / 卷不该因为这一条被钉住。
  assert.equal(view.hosts[0].pin.explicit, false);
  assert.equal(netOf(view).pin, null);
});

test('钉主机：整棵子树（盘、卷、未归属卷）都随之上浮', () => {
  const view = buildView({ hosts: ['host:h1'] });
  assert.equal(view.hosts[0].pin.explicit, true);
  assert.equal(view.disks[0].pin.derived, true);
  assert.equal(volumeOf(view, 'AAAA-1111').pin.derived, true);
  assert.equal(volumeOf(view, 'BBBB-2222').pin.derived, true);
  assert.equal(volumeOf(view, 'CCCC-3333').pin.derived, true);
});

test('网盘按 volumeId 对上卷：钉网盘带出那条卷，钉卷也带出网盘', () => {
  const byNet = buildView({ nets: ['net:/net/ali'] });
  assert.equal(netOf(byNet).pin.explicit, true);
  assert.equal(volumeOf(byNet, 'BBBB-2222').pin.derived, true);
  assert.equal(volumeOf(byNet, 'AAAA-1111').pin, null);
  assert.equal(byNet.disks[0].pin.derived, true);

  const byVolume = buildView({ volumes: ['vol:bbbb-2222'] });
  assert.equal(netOf(byVolume).pin.derived, true);
  assert.match(netOf(byVolume).pin.because, /卷/);
});

test('派生出来的项不再继续传播（钉一个卷不会钉住整台机器）', () => {
  const view = buildView({ volumes: ['vol:aaaa-1111'] });
  const index = resolveHostDisksPins(view, { volumes: ['vol:aaaa-1111'] });
  // 主机是派生出来的，但主机下面的另一块盘 / 另一个卷不在结果里。
  assert.equal(index.pinFor('vol:bbbb-2222'), null);
  assert.equal(index.pinFor('volume-unknown'), null);
  assert.ok(index.derivedCount >= 2);
});

test('排序：钉住的在前，其余保持原顺序', () => {
  const rows = [{ id: 1 }, { id: 2, pin: { explicit: true } }, { id: 3 }, { id: 4, pin: { derived: true } }];
  assert.deepEqual(sortPinnedRows(rows).map((row) => row.id), [2, 4, 1, 3]);
  assert.deepEqual(sortPinnedRows(null), []);
});

test('页面 HTML 带钉标与说明；钉住的盘排在前面', () => {
  const view = buildView({ disks: ['disk:sn001'] });
  const html = renderHostDisksPageHtml(view);
  assert.match(html, /data-action="hd-pin-toggle"/);
  assert.match(html, /class="hd-pin on"/);
  assert.match(html, /钉住 \d+ 项/);
  assert.match(html, /只记在这台机器上/);

  // 两块盘时，钉住那块先出现。
  const twoDisks = fixtureDoc();
  twoDisks.hosts[0].disks.push({ serial: 'SN999', diskId: 'd2', model: 'HDD', volumes: [], logicalDisks: [] });
  const pinnedView = hostDisksPageModel({ doc: twoDisks, pins: { disks: ['disk:sn999'] } });
  const rendered = renderHostDisksPageHtml(pinnedView);
  // 「所有存储」的 data-hd-name 里也带盘 SN，所以只比磁盘块里的标题。
  const at999 = rendered.indexOf('class="hd-sn">SN999');
  const at001 = rendered.indexOf('class="hd-sn">SN001');
  assert.ok(at999 > 0 && at001 > 0, '两块盘都应渲染出来');
  assert.ok(at999 < at001, '钉住的盘应排在前面');
});
// 本机身份自动登记的规则测试：幂等、只增不删、不猜。
// 用到的是真规则（device-store 的 upsert），不是假实现——否则测的不是同一套约束。

import test from 'node:test';
import assert from 'node:assert/strict';

const auto = await import('../web/device-autoregister.js');
const write = await import('../web/device-store.js');

// 2026-12-06 在本机实测到的形状：一块 NVMe 带 C，一块 USB 带 J、K 两个分区。
const HOST = 'LAPTOP-91PR81Q2';
const VOLUMES = { C: 'A401-6B8F', J: '4E21-0000', K: '8281-15CC' };
const NVME = {
  diskNumber: 0,
  model: 'WDC PC SN730 SDBQNTY-512G-1001',
  serial: '210744807870',
  wmiSerial: '001B_448B_48B6_F5C2.',
  pnpDeviceId: 'SCSI\\DISK&VEN_NVME&PROD_WDC_PC_SN730_SDB\\5&6F9338C&0&000000',
  serialSource: 'smartctl',
  letters: ['C'],
};
const USB = {
  diskNumber: 1,
  model: 'Generic External USB Device',
  serial: 'WD-WCAZAK926835',
  wmiSerial: 'FF73073613EC00024169',
  pnpDeviceId: 'USBSTOR\\DISK&VEN_GENERIC&PROD_EXTERNAL&REV_1.14\\464637333037333631334543&0',
  serialSource: 'smartctl',
  letters: ['J', 'K'],
};

function fakeStore(initial = { v: 1, updatedAt: new Date(0).toISOString(), devices: [] }) {
  let data = initial;
  return {
    get data() { return data; },
    upsertDiskIdentity(input) { data = write.upsertDiskIdentity(data, input); },
    upsert(input) { data = write.upsertVolumeMapping(data, input); },
    async flush() {},
  };
}

const planFor = (store, disks = { 0: NVME, 1: USB }) => auto.planLocalIdentity({
  host: HOST,
  volumes: VOLUMES,
  physicalDisks: disks,
  registry: store.data,
});

test('首次登记：两块盘三个卷，同一块盘的多个分区只写一条 SN', () => {
  const store = fakeStore();
  const plan = planFor(store);
  assert.equal(plan.disks.length, 2, '内建盘与 USB 盘各一条');
  assert.equal(plan.volumes.length, 3, 'C / J / K 三个卷都要登记');
  assert.deepEqual(plan.disks.map((d) => d.id).sort(), ['210744807870', 'WD-WCAZAK926835']);

  const usbVolumes = plan.volumes.filter((v) => v.diskIds.includes('WD-WCAZAK926835'));
  assert.equal(usbVolumes.length, 2);
  assert.equal(usbVolumes.filter((v) => v.serial).length, 1, 'J/K 同盘同 SN，只允许第一条卷带 SN');
  assert.equal(plan.volumes.filter((v) => v.serial).length, 2, 'C 与 J 各带自己盘的 SN');
  assert.ok(plan.disks.find((d) => d.id === 'WD-WCAZAK926835').volumeIds.includes('8281-15CC'));
});

test('幂等：写完之后同样输入不再产生任何写入', () => {
  const store = fakeStore();
  const first = auto.applyLocalIdentityPlan(store, planFor(store));
  assert.equal(first.changed, true);
  assert.equal(first.disks, 2);
  assert.equal(first.volumes, 3);

  const second = planFor(store);
  assert.equal(second.disks.length, 0, '盘级没有新别名也没有新卷');
  assert.equal(second.volumes.length, 0, '卷级盘符/主机名/归属都没变');
});

test('只增不删：拔掉 USB 之后再算，计划为空且不产生删除动作', () => {
  const store = fakeStore();
  auto.applyLocalIdentityPlan(store, planFor(store));
  const before = JSON.stringify(store.data);

  const plan = planFor(store, { 0: NVME });
  assert.equal(plan.disks.length, 0, '不能因为盘不见了就写删除');
  assert.equal(plan.volumes.length, 0);
  assert.equal(JSON.stringify(store.data), before, '计划阶段本身也不许改注册表');
});

test('不猜：读不到 SN 也没有 PNP 的盘整块跳过并说明原因', () => {
  const store = fakeStore();
  const plan = planFor(store, {
    2: { diskNumber: 2, model: 'Unknown', serial: null, pnpDeviceId: null, letters: ['Z'] },
  });
  assert.equal(plan.disks.length, 0);
  assert.ok(plan.skipped.some((s) => s.includes('磁盘 2')), '原因要能看到是哪一块盘');
});

test('新插一块盘：只写这一块，已有的不重复写', () => {
  const store = fakeStore();
  auto.applyLocalIdentityPlan(store, planFor(store));

  const plan = planFor(store, {
    0: NVME,
    1: USB,
    2: { diskNumber: 2, model: 'Samsung T7', serial: 'S7X-0001', pnpDeviceId: 'USBSTOR\\X', letters: ['M'] },
  });
  assert.equal(plan.disks.length, 1);
  assert.equal(plan.disks[0].id, 'S7X-0001');
  // M 没有对应 volumeId，卷级不写，但要记原因
  assert.equal(plan.volumes.length, 0);
  assert.ok(plan.skipped.some((s) => s.startsWith('M:')));
});

test('autoRegisterLocalIdentity：一次调用完成读取与写入', async () => {
  const store = fakeStore();
  const result = await auto.autoRegisterLocalIdentity({
    store,
    fetchHostInfo: async () => ({ host: HOST, volumes: VOLUMES, physicalDisks: { 0: NVME, 1: USB } }),
  });
  assert.equal(result.changed, true);
  assert.equal(result.disks, 2);
  assert.equal(result.volumes, 3);

  const again = await auto.autoRegisterLocalIdentity({
    store,
    fetchHostInfo: async () => ({ host: HOST, volumes: VOLUMES, physicalDisks: { 0: NVME, 1: USB } }),
  });
  assert.equal(again.changed, false, '第二次启动不该再写');
});
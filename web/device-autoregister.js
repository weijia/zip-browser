// 本机身份自动登记：程序启动时把「本机有哪些盘、每块盘上有哪些卷」写进身份注册表。
//
// 为什么需要它：采集在 server（/api/hostinfo），注册表由浏览器写。两者之间原来只靠
// 面板上一个「采集本机 SN」按钮连着——不点就永远是空的，换台机器、插块新盘也得再点。
//
// 三条硬规矩：
//   1. 幂等：先把「应有的样子」算成计划，和注册表现状比对，没差异就一次写都不发；
//   2. 只增不删：拔掉的盘、消失的卷不删记录（历史归属仍要能查），只在计划里缺席；
//   3. 不猜：读不到任何标识的盘整块跳过并记原因，绝不拿盘符或盘号当身份。

import { diskIdKind, asString } from './device-schema.js';

/**
 * 纯函数：算出本机身份「应该是什么样」，与注册表现状比对，只返回需要写的部分。
 *
 * @param {object} input
 * @param {string} input.host       主机名
 * @param {object} input.volumes    /api/hostinfo 的 volumes：{ C: 'A401-6B8F' }
 * @param {object} input.physicalDisks  /api/hostinfo 的 physicalDisks：{ 0: {...} }
 * @param {object} [input.registry] 当前注册表快照
 * @returns {{ disks: object[], volumes: object[], skipped: string[] }}
 */
export function planLocalIdentity({ host, volumes, physicalDisks, registry } = {}) {
  const devices = Array.isArray(registry?.devices) ? registry.devices : [];
  const diskIndex = new Map(
    devices.filter((d) => d.type === 'disk').map((d) => [d.id.toLowerCase(), d]),
  );
  const volumeIndex = new Map(
    devices.filter((d) => d.type === 'volume').map((d) => [d.id.toLowerCase(), d]),
  );
  // 已被某个卷占用的 SN：一块盘多分区时，SN 只写在第一条卷上，后面的跳过，
  // 否则 upsertVolumeMapping 会以「SN 已映射到别的卷」整条拒绝。
  const usedSerials = new Set();
  for (const d of devices) {
    if (d.type !== 'volume') continue;
    for (const a of d.aliases || []) {
      if (a.kind === 'serial') usedSerials.add(String(a.value).toLowerCase());
    }
  }

  const disks = [];
  const volumeOps = [];
  const skipped = [];

  const entries = Object.entries(physicalDisks || {})
    .sort((a, b) => Number(a[0]) - Number(b[0]));

  for (const [num, d] of entries) {
    const serial = asString(d?.serial);
    const pnp = asString(d?.pnpDeviceId);
    const model = asString(d?.model);
    const canonical = serial || pnp;
    if (!canonical) {
      skipped.push(`磁盘 ${num}: 读不到序列号，也没有 PNPDeviceID`);
      continue;
    }

    // 别名：真 SN / WMI 原始值 / PNPDeviceID 各一条，重复的不重复加
    const aliases = [];
    const seen = new Set();
    const pushAlias = (value, kind, source) => {
      const v = asString(value);
      if (!v || seen.has(v.toLowerCase())) return;
      seen.add(v.toLowerCase());
      aliases.push({ value: v, kind: kind || diskIdKind(v), source });
    };
    pushAlias(serial, 'serial', d?.serialSource || 'hostinfo');
    if (asString(d?.wmiSerial) && !/^0+$/.test(asString(d.wmiSerial))) {
      pushAlias(d.wmiSerial, 'other', 'wmi');
    }
    pushAlias(pnp, 'other', 'wmi');

    const volumeIds = [];
    for (const letter of Array.isArray(d?.letters) ? d.letters : []) {
      const volumeId = asString(volumes?.[letter]);
      if (!volumeId) { skipped.push(`${letter}: 没有 volumeId`); continue; }
      if (!volumeIds.some((v) => v.toLowerCase() === volumeId.toLowerCase())) volumeIds.push(volumeId);
    }

    // 盘级：只有出现新别名或新卷才写
    const existing = diskIndex.get(canonical.toLowerCase());
    const existingValues = new Set((existing?.aliases || []).map((a) => String(a.value).toLowerCase()));
    const existingVolumes = new Set((existing?.links?.volumeIds || []).map((v) => String(v).toLowerCase()));
    const newAliases = aliases.filter((a) => !existingValues.has(a.value.toLowerCase()));
    const newVolumes = volumeIds.filter((v) => !existingVolumes.has(v.toLowerCase()));
    if (!existing || newAliases.length || newVolumes.length) {
      disks.push({ id: canonical, serial, model, aliases, volumeIds });
    }

    // 卷级：盘符 / 主机名 / 所属盘任一缺失才写
    for (const letter of Array.isArray(d?.letters) ? d.letters : []) {
      const volumeId = asString(volumes?.[letter]);
      if (!volumeId) continue;
      const vol = volumeIndex.get(volumeId.toLowerCase());
      const drive = (vol?.aliases || []).find((a) => a.kind === 'driveLetter')?.value;
      const hostname = (vol?.aliases || []).find((a) => a.kind === 'hostname')?.value;
      const linkedDisks = new Set((vol?.links?.diskIds || []).map((x) => String(x).toLowerCase()));
      const upToDate = vol
        && String(drive || '').toUpperCase() === letter.toUpperCase()
        && String(hostname || '') === String(host || '')
        && linkedDisks.has(canonical.toLowerCase());
      if (upToDate) continue;

      const withSerial = serial && !usedSerials.has(serial.toLowerCase());
      if (withSerial) usedSerials.add(serial.toLowerCase());
      volumeOps.push({
        volumeId,
        serial: withSerial ? serial : null,
        drive: letter,
        hostname: host || null,
        diskIds: [canonical],
      });
    }
  }

  return { disks, volumes: volumeOps, skipped };
}

/**
 * 把计划写进注册表。逐条 try，单条失败不影响其它（一块盘标识冲突不该拖垮整批）。
 * @returns {{ disks:number, volumes:number, skipped:string[], changed:boolean }}
 */
export function applyLocalIdentityPlan(store, plan) {
  let disks = 0;
  let volumes = 0;
  const skipped = [...(plan?.skipped || [])];
  for (const d of plan?.disks || []) {
    try {
      store.upsertDiskIdentity(d);
      disks += 1;
    } catch (err) {
      skipped.push(`磁盘 ${d.id}: ${err?.message || String(err)}`);
    }
  }
  for (const v of plan?.volumes || []) {
    try {
      store.upsert(v);
      volumes += 1;
    } catch (err) {
      skipped.push(`卷 ${v.volumeId}: ${err?.message || String(err)}`);
    }
  }
  return { disks, volumes, skipped, changed: disks > 0 || volumes > 0 };
}

/**
 * 启动时自动登记一次本机身份。
 *
 * @param {object} opts
 * @param {object} opts.store      createDeviceRegistryStore 的实例（已 init）
 * @param {Function} opts.fetchHostInfo  () => Promise<{host, machineId, volumes, physicalDisks}>
 * @returns {Promise<{changed:boolean, disks:number, volumes:number, skipped:string[], shard:string|null}>}
 */
export async function autoRegisterLocalIdentity({ store, fetchHostInfo } = {}) {
  const info = await fetchHostInfo();
  if (!info) return { changed: false, disks: 0, volumes: 0, skipped: ['读不到 /api/hostinfo'], shard: null };

  // 先告诉 store 自己是谁：分片文件名靠它，判断"哪些实体算本机的"也靠它。
  // 拿不到 machineId 就只留主机名，不编造。
  if (typeof store?.setHostContext === 'function') {
    store.setHostContext({
      hostname: info.host,
      machineId: info.machineId,
      volumeIds: Object.values(info.volumes || {}),
    });
  }

  const plan = planLocalIdentity({
    host: info.host,
    volumes: info.volumes,
    physicalDisks: info.physicalDisks,
    registry: store.data,
  });
  const result = applyLocalIdentityPlan(store, plan);
  if (result.changed) {
    try { await store.flush(); } catch { /* 同步组慢就让它后台继续，内存里已生效 */ }
  }
  return { ...result, shard: typeof store?.shardPath === 'function' ? store.shardPath() : null };
}
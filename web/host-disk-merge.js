// 把 RemoteStorage 上报的主机磁盘明细与 dir-struct-gen 清单卷归并，
// 并生成 device-identity-registry.md 规范的别名候选。
//
// 关联优先级：
//   1. 手工映射（SN → volumeId，用户在身份注册表确认）：matchBy='manual-sn'，confidence='high'；
//   2. 本机卷 ID 精确相等（/api/hostinfo 读到的 volumeId == 清单 volumeId）：matchBy='local-volume-id'；
//   3. 主机名 + 盘符软关联：matchBy='host+drive' / 'host-only'；
//   4. 都没有则 unmatched；本机有、清单还没扫到的卷记为 local-only。
// 手工映射来自 device-registry-store.mappingBySerial() 的 Map（serial 小写 → { serial, volumeId }）。
// SMART serial 与 volumeId 没有共同键，绝不在无人工确认时直接用它 join。

function asString(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s || null;
}
function lower(v) {
  return asString(v)?.toLowerCase() || null;
}
function hostKey(s) {
  return lower(s);
}
function driveKey(s) {
  const m = /^\s*([A-Za-z]):/.exec(asString(s) || '');
  return m ? `${m[1].toLowerCase()}:` : null;
}
/** 严格盘符归一：'C' / 'C:' / 'c:' → 'c:'。比 driveKey 更严，避免把长文本首字母当盘符。 */
function localDriveKey(v) {
  const m = /^\s*([A-Za-z])(?::)?\s*$/.exec(asString(v) || '');
  return m ? `${m[1].toLowerCase()}:` : null;
}
function hostNames(h) {
  return [h?.hostname, h?.name, ...(Array.isArray(h?.allHostnames) ? h.allHostnames : [])]
    .map(hostKey).filter(Boolean);
}

/**
 * 纯函数：本机卷身份归一。
 * localHost 形如 /api/hostinfo 的 { host, volumes: { C: '<.dir-struct-id 或卷序列号>' } }。
 * 返回 { host, volumes, byDrive, byId }：volumes 保留原样（写回文档用），
 * byDrive 按盘符查，byId 按卷 ID 小写查。
 */
export function normalizeLocalHost(localHost) {
  const host = asString(localHost?.host);
  const volumes = {};
  const byDrive = new Map();
  const byId = new Map();
  for (const [rawDrive, rawId] of Object.entries(localHost?.volumes || {})) {
    const drive = localDriveKey(rawDrive);
    const id = asString(rawId);
    if (!drive || !id) continue;
    const letter = `${drive[0].toUpperCase()}:`;
    volumes[drive[0].toUpperCase()] = id;
    if (!byDrive.has(drive)) byDrive.set(drive, { drive: letter, volumeId: id });
    if (!byId.has(id.toLowerCase())) byId.set(id.toLowerCase(), { drive: letter, volumeId: id });
  }
  if (!host && !byId.size) return null;
  return { host: host || null, volumes, byDrive, byId };
}

/** SN 索引（SN→volumeId）反查成 volumeId→SN，便于按卷查手工映射。 */
function byVolume(mappingIndex) {
  const out = new Map();
  if (mappingIndex instanceof Map) {
    for (const { serial, volumeId } of mappingIndex.values()) {
      if (volumeId && serial) out.set(volumeId, serial);
    }
  } else if (Array.isArray(mappingIndex)) {
    for (const m of mappingIndex) {
      if (m?.volumeId && m?.serial) out.set(m.volumeId, m.serial);
    }
  }
  return out;
}

/**
 * 纯函数：按「别名 UUID → 规范 UUID」索引把多台遥测主机归一成一台。
 * 规范 UUID 取注册表中声明的值（不是简单小写），磁盘按 SN 去重合并，
 * 主机名/在线状态取各来源中最有用的一个。没有别名映射时原样返回。
 */
export function applyHostAliases(hosts, hostAliases) {
  const list = Array.isArray(hosts) ? hosts : [];
  if (!(hostAliases instanceof Map) || !hostAliases.size) return list;

  const groups = new Map(); // 规范小写 → { uuid, items }
  for (const h of list) {
    const key = lower(h?.uuid);
    if (!key) continue;
    const canonical = hostAliases.get(key) || h.uuid;
    const ck = lower(canonical);
    if (!groups.has(ck)) groups.set(ck, { uuid: canonical, items: [] });
    groups.get(ck).items.push(h);
  }

  const merged = [];
  for (const { uuid, items } of groups.values()) {
    if (items.length === 1) {
      const h = items[0];
      merged.push({ ...h, allHostnames: [h.hostname, h.name].filter(Boolean) });
      continue;
    }
    const base = items.find((h) => lower(h.uuid) === lower(uuid)) || items[0];
    const pick = (field, prefer) => {
      const pool = prefer ? [...items].sort((a, b) => (b[prefer] || 0) - (a[prefer] || 0)) : items;
      for (const h of pool) if (asString(h[field])) return h[field];
      return null;
    };
    const disks = [];
    const seenSerial = new Set();
    for (const h of items) {
      for (const d of (Array.isArray(h.disks) ? h.disks : [])) {
        const sk = lower(d.serial);
        if (sk && seenSerial.has(sk)) continue;
        if (sk) seenSerial.add(sk);
        disks.push(d);
      }
    }
    merged.push({
      ...base,
      uuid,
      aliasUuids: items.map((h) => h.uuid).filter((u) => u && lower(u) !== lower(uuid)),
      allHostnames: items.flatMap((h) => [h.hostname, h.name]).filter(Boolean),
      name: pick('name', 'lastAccessMs'),
      hostname: pick('hostname', 'lastAccessMs'),
      platform: pick('platform'),
      platformVersion: pick('platformVersion'),
      machine: pick('machine'),
      serialNumber: pick('serialNumber'),
      localIp: pick('localIp', 'lastAccessMs'),
      lastAccessMs: items.reduce((mx, h) => Math.max(mx, h.lastAccessMs || 0), 0) || null,
      online: items.some((h) => h.online === true),
      hasDetail: items.some((h) => h.hasDetail === true),
      disks,
    });
  }
  // 无 uuid 的主机原样保留
  for (const h of list) if (!lower(h?.uuid)) merged.push(h);
  return merged;
}

/**
 * 纯函数：认领「没有宿主的 SMART」——SMART 文件自己不能决定挂在哪台机、哪块盘上。
 *
 * 三个来源的标识不是同一套（详见 my-data/docs/formats/host-disk-info-format.md §3.6）：
 * SMART 的 `host_uuid` 是 home_cloud 的 uuid、`serial` 常是厂商串；明细的 `device_uuid`
 * 是 daemon/zip-browser 的 uuid、`SerialNumber` 在 NVMe 上是 EUI64。相等比较一定错，
 * 所以这里只按注册表里的别名认：
 *
 *  1. 这块盘已经是某台机的盘（规范标识或任一 aliasIds 命中）→ 只补属性，不新建盘；
 *  2. `host_uuid` 是某台机的别名（hostAliases 指向一台已在列表里的主机）→ 作为新盘挂上去；
 *  3. 都不认识 → 用 SMART 自带的 `host_name` 建一台「只有 SMART」的主机（有名字，
 *     不是「(无名)」），并把 host_uuid 记作它的 uuid，下次注册表补了别名就会并过去。
 *
 * 返回 { hosts, attached, hostsAdded, leftovers }：leftovers 是连 host_name 都没有、
 * 无法落地的 SMART 数量，只用于诊断。
 */
export function attachSmartDisks(hosts, smartDisks = [], { diskAliases, hostAliases, hostLabel } = {}) {
  const list = Array.isArray(hosts) ? hosts : [];
  const pool = Array.isArray(smartDisks) ? smartDisks : [];
  if (!pool.length) return { hosts: list, attached: 0, hostsAdded: 0, leftovers: 0 };
  const dIdx = diskAliases instanceof Map ? diskAliases : new Map();
  const hIdx = hostAliases instanceof Map ? hostAliases : new Map();
  const canonDisk = (v) => {
    const s = asString(v);
    if (!s) return null;
    return dIdx.get(s.toLowerCase()) || s;
  };
  const canonHost = (v) => {
    const s = asString(v);
    if (!s) return null;
    return hIdx.get(s.toLowerCase()) || s;
  };

  // 已有盘索引：规范标识 + serial + uuid + 全部 aliasIds 都能命中同一块盘。
  const byDisk = new Map();
  const indexDisk = (host, disk) => {
    for (const k of [disk.diskId, disk.serial, disk.uuid, ...(Array.isArray(disk.aliasIds) ? disk.aliasIds : [])]) {
      const s = asString(k);
      if (s) byDisk.set(s.toLowerCase(), { host, disk });
    }
    const c = canonDisk(disk.diskId || disk.serial || disk.uuid);
    if (c) byDisk.set(c.toLowerCase(), { host, disk });
  };
  for (const h of list) for (const d of (Array.isArray(h.disks) ? h.disks : [])) indexDisk(h, d);

  const freshDisk = (smart) => ({
    serial: smart.serial,
    uuid: smart.diskUuid || null,
    model: smart.model || null,
    capacity: smart.capacity || null,
    interfaceType: smart.interfaceType || null,
    temperature: smart.temperature ?? null,
    health: smart.health || null,
    firmware: smart.firmware || null,
    deviceId: null,
    mediaType: null,
    partitions: null,
    status: null,
    online: true,
    lastSeenAt: null,
    offlineSince: null,
    logicalDisks: [],
    hasSmart: true,
    hasDetail: false,
  });

  let attached = 0;
  let hostsAdded = 0;
  let leftovers = 0;
  for (const smart of pool) {
    const serial = asString(smart?.serial);
    if (!serial) continue;
    const canonical = canonDisk(serial) || canonDisk(smart.diskUuid) || serial;
    const hit = byDisk.get(String(canonical).toLowerCase())
      || byDisk.get(serial.toLowerCase())
      || (smart.diskUuid ? byDisk.get(String(smart.diskUuid).toLowerCase()) : null);
    if (hit) {
      const d = hit.disk;
      // SMART 的取值优先（它就是健康/温度的唯一来源），没有的字段保持不动。
      d.model = d.model || smart.model || null;
      d.capacity = d.capacity || smart.capacity || null;
      d.interfaceType = d.interfaceType || smart.interfaceType || null;
      d.firmware = d.firmware || smart.firmware || null;
      d.health = smart.health || d.health || null;
      if (smart.temperature != null) d.temperature = smart.temperature;
      d.uuid = d.uuid || smart.diskUuid || null;
      d.hasSmart = true;
      const ids = new Set([...(Array.isArray(d.aliasIds) ? d.aliasIds : []), serial, smart.diskUuid, d.diskId].map(asString).filter(Boolean));
      d.aliasIds = [...ids];
      attached += 1;
      continue;
    }

    const hostKey = canonHost(smart.hostUuid);
    let host = hostKey
      ? list.find((h) => [h.uuid, ...(Array.isArray(h.aliasUuids) ? h.aliasUuids : [])]
        .map((v) => String(v || '').toLowerCase()).includes(String(hostKey).toLowerCase()))
      : null;
    if (!host) {
      const displayName = (hostKey && typeof hostLabel === 'function' ? hostLabel(hostKey) : null)
        || smart.hostName || hostKey || null;
      if (!hostKey && !displayName) { leftovers += 1; continue; }
      // 「只有 SMART」的主机：有名字就先叫这个名字，没有名字也至少不叫 (无名)。
      host = {
        uuid: hostKey || null,
        name: displayName,
        hostname: null,
        platform: null,
        platformVersion: null,
        machine: null,
        serialNumber: null,
        localIp: null,
        lastAccessMs: null,
        online: null,
        hasDetail: false,
        smartOnly: true,
        disks: [],
      };
      list.push(host);
      hostsAdded += 1;
    }
    if (!Array.isArray(host.disks)) host.disks = [];
    const disk = freshDisk(smart);
    disk.diskId = canonical;
    disk.aliasIds = [...new Set([serial, smart.diskUuid, canonical].map(asString).filter(Boolean))];
    host.disks.push(disk);
    indexDisk(host, disk);
    attached += 1;
  }

  return { hosts: list, attached, hostsAdded, leftovers };
}

/**
 * 纯函数：按「别名标识 → 规范磁盘标识」索引把同一主机内的磁盘视图归并。
 * 别名的 value 可能是 SN 也可能是磁盘 UUID（SMART 的 uuid），索引里两者都是键。
 * 归并后每块盘带 diskId（规范标识）与 aliasIds（被归并进来的全部标识），
 * serial 仍保留遥测看到的值，供 SN→volumeId 映射匹配。
 */
export function applyDiskAliases(hosts, diskAliases) {
  const list = Array.isArray(hosts) ? hosts : [];
  if (!(diskAliases instanceof Map) || !diskAliases.size) return list;

  const mergeDisks = (group) => {
    if (group.length === 1) {
      const d = group[0];
      return {
        ...d,
        diskId: d.diskId || d.serial,
        aliasIds: [...new Set([d.serial, d.uuid, ...(Array.isArray(d.aliasIds) ? d.aliasIds : [])].map(asString).filter(Boolean))],
      };
    }
    const pick = (field) => {
      for (const d of group) if (asString(d[field])) return d[field];
      return null;
    };
    const logical = [];
    const seenDrive = new Set();
    for (const d of group) {
      for (const l of (Array.isArray(d.logicalDisks) ? d.logicalDisks : [])) {
        const k = lower(l.deviceId);
        if (k && seenDrive.has(k)) continue;
        if (k) seenDrive.add(k);
        logical.push(l);
      }
    }
    const base = group.find((d) => d.hasSmart) || group[0];
    return {
      ...base,
      serial: pick('serial'),
      uuid: pick('uuid'),
      diskId: pick('diskId'),
      aliasIds: [...new Set(group.flatMap((d) => [d.serial, d.uuid, ...(Array.isArray(d.aliasIds) ? d.aliasIds : [])]).map(asString).filter(Boolean))],
      model: pick('model'), firmware: pick('firmware'),
      capacity: pick('capacity'), interfaceType: pick('interfaceType'),
      mediaType: pick('mediaType'), status: pick('status'),
      temperature: group.reduce((v, d) => (d.temperature != null ? d.temperature : v), null),
      health: pick('health'), deviceId: pick('deviceId'),
      partitions: group.reduce((mx, d) => Math.max(mx, d.partitions || 0), 0) || null,
      logicalDisks: logical,
      hasSmart: group.some((d) => d.hasSmart === true),
      hasDetail: group.some((d) => d.hasDetail === true),
    };
  };

  return list.map((h) => {
    const groups = new Map(); // 规范标识（小写）→ disks[]
    for (const d of (Array.isArray(h.disks) ? h.disks : [])) {
      const raw = asString(d?.diskId) || asString(d?.serial) || asString(d?.uuid);
      const canonical = (raw && diskAliases.get(raw.toLowerCase())) || raw || 'unknown';
      const key = canonical.toLowerCase();
      if (!groups.has(key)) groups.set(key, { canonical: asString(canonical), items: [] });
      groups.get(key).items.push(d);
    }
    const disks = [...groups.values()].map(({ canonical, items }) => {
      const merged = mergeDisks(items);
      return { ...merged, diskId: canonical };
    });
    return { ...h, disks };
  });
}

/**
 * 纯函数：遥测主机 × 清单卷 × 手工映射 × 本机卷身份 → 归并视图 + 候选。
 * @param {Array} hosts normalizeUfsNodes().hosts
 * @param {Array} volumes collectVolumes() 的产出
 * @param {Map|Array} [mappingIndex] mappingBySerial() 的 SN 索引
 * @param {Map} [hostAliases] hostAliasIndex() 的「别名 UUID→规范 UUID」索引
 * @param {Map} [diskAliases] diskAliasIndex() 的「别名标识→规范磁盘标识」索引
 * @param {Object} [localHost] /api/hostinfo 的 { host, volumes }（本机卷 ID 记录），
 *   也可以由 device-indexes.localMountsFromRegistry() 从身份注册表里算出来（多机共写文档时更可信）
 * @param {Object} [extra] { smartDisks, hostLabel } —— normalizeUfsNodes().smartDisks 与
 *   「规范主机 uuid → 显示名」查询函数，用来认领没有宿主的 SMART
 * @returns {{ rows: Array, candidates: Array, stats: Object, local: Object|null }}
 */
export function mergeHostsWithVolumes(hosts, volumes, mappingIndex, hostAliases, diskAliases, localHost, extra = {}) {
  const smart = attachSmartDisks(
    applyHostAliases(Array.isArray(hosts) ? hosts : [], hostAliases),
    extra?.smartDisks,
    { diskAliases, hostAliases, hostLabel: extra?.hostLabel },
  );
  const aliasedHosts = applyDiskAliases(smart.hosts, diskAliases);
  const local = normalizeLocalHost(localHost);
  const hostList = [...aliasedHosts];

  // 本机主机：遥测里有同名主机就复用（只打标记），没有就补一台「只有清单卷、没有磁盘遥测」的主机，
  // 否则本机卷会掉进「未关联遥测的卷」里。本机一个卷 ID 都没读到时就不补，避免多一台空主机。
  let localHostObj = null;
  if (local?.host) {
    const key = hostKey(local.host);
    localHostObj = hostList.find((h) => hostNames(h).includes(key)) || null;
    if (localHostObj) {
      localHostObj.local = true;
    } else if (local.byDrive.size) {
      localHostObj = {
        uuid: null, name: null, hostname: local.host,
        disks: [], online: null, hasDetail: false, local: true,
      };
      hostList.push(localHostObj);
    }
  }

  const volList = Array.isArray(volumes) ? volumes : [];
  const manualByVol = byVolume(mappingIndex);

  // 索引：主机名别名 → 主机；SN → 遥测磁盘视图；盘符集合 → 遥测逻辑盘
  const hostsByAlias = new Map();
  const disksBySerial = new Map();
  for (const h of hostList) {
    const aliases = [h.hostname, h.name, ...(Array.isArray(h.allHostnames) ? h.allHostnames : [])]
      .map(hostKey).filter(Boolean);
    const logical = new Map();
    for (const disk of Array.isArray(h.disks) ? h.disks : []) {
      // SN、磁盘 UUID 与所有归并进来的别名都能命中同一块盘（手工 SN 映射用别名也能匹配）。
      const diskKeys = [disk.serial, disk.uuid, disk.diskId,
        ...(Array.isArray(disk.aliasIds) ? disk.aliasIds : [])].map(lower).filter(Boolean);
      for (const key of diskKeys) {
        if (!disksBySerial.has(key)) disksBySerial.set(key, { host: h, disk });
      }
      for (const ld of Array.isArray(disk.logicalDisks) ? disk.logicalDisks : []) {
        const dk = driveKey(ld.deviceId);
        if (dk && !logical.has(dk)) logical.set(dk, { host: h, disk, logicalDisk: ld });
      }
    }
    for (const a of aliases) {
      if (!hostsByAlias.has(a)) hostsByAlias.set(a, []);
      hostsByAlias.get(a).push({ host: h, logical });
    }
  }

  const rows = [];
  const candidates = [];
  let matched = 0;
  let manualMatched = 0;
  let localMatched = 0;

  for (const vol of volList) {
    const dk = driveKey(vol.drive);
    const sourceHosts = Array.isArray(vol.sources) ? vol.sources : (vol.sourceHost ? [vol.sourceHost] : []);
    const isLocalSource = Boolean(local?.host) && sourceHosts.some((s) => hostKey(s) === hostKey(local.host));
    let hit = null;
    let manualSerial = null;

    // 优先级 1：手工 SN → volumeId
    const wantedSerial = manualByVol.get(vol.volumeId);
    if (wantedSerial) {
      manualSerial = wantedSerial;
      const found = disksBySerial.get(lower(wantedSerial));
      hit = found
        ? { ...found, logicalDisk: null, matchBy: 'manual-sn' }
        : { host: null, disk: null, logicalDisk: null, matchBy: 'manual-sn-unverified' };
    }

    // 优先级 2：本机卷 ID 精确相等。volumeId 就是卷根的 .dir-struct-id（或卷序列号），
    // 两边读到同一个值即是同一个卷，比「主机名 + 盘符」硬；主机改名后也能对上。
    if (!hit && local?.host) {
      const localById = local.byId.get(lower(vol.volumeId));
      if (localById) {
        const group = hostsByAlias.get(hostKey(local.host)) || [];
        const keys = [driveKey(localById.drive), dk].filter(Boolean);
        let logicalHit = null;
        for (const g of group) {
          for (const key of keys) {
            const found = g.logical.get(key);
            if (found) { logicalHit = found; break; }
          }
          if (logicalHit) break;
        }
        hit = logicalHit
          ? { ...logicalHit, matchBy: 'local-volume-id' }
          : { host: group[0]?.host || localHostObj, disk: null, logicalDisk: null, matchBy: 'local-volume-id' };
      }
    }

    // 优先级 3：主机名 + 盘符软关联
    if (!hit) {
      for (const sh of sourceHosts) {
        const key = hostKey(sh);
        const group = key && hostsByAlias.get(key);
        if (!group) continue;
        for (const g of group) {
          if (dk) {
            const l = g.logical.get(dk);
            if (l) { hit = { ...l, matchBy: 'host+drive' }; break; }
          }
          if (!hit) hit = { host: g.host, logical: null, matchBy: 'host-only' };
        }
        if (hit && hit.matchBy === 'host+drive') break;
      }
    }

    const isManual = hit && (hit.matchBy === 'manual-sn' || hit.matchBy === 'manual-sn-unverified');
    // 本机卷 ID 记录：精确命中时就是该卷自己的 ID；软关联但来源是本机时，
    // 记下本机读到、清单却没用的那个 ID（通常是标记文件缺失时的回退键），供写回归档。
    const localDrive = isLocalSource && dk ? local.byDrive.get(dk) : null;
    const localVolumeId = hit?.matchBy === 'local-volume-id'
      ? asString(vol.volumeId)
      : (localDrive?.volumeId || null);
    // 卷 ID 与本机读到的完全一致时，即使清单没写来源主机，也算本机来源。
    const fromLocal = isLocalSource || hit?.matchBy === 'local-volume-id';
    if (hit?.matchBy === 'local-volume-id' && hit.host) localMatched += 1;
    const row = {
      volumeId: vol.volumeId,
      backend: vol.backend,
      drive: vol.drive,
      sourceHost: vol.sourceHost,
      fileCount: vol.fileCount,
      totalSize: vol.totalSize,
      matchBy: hit ? hit.matchBy : 'unmatched',
      manualSerial,
      localVolumeId,
      localSource: fromLocal,
      telemetry: null,
    };
    if (hit && hit.host) {
      matched += 1;
      if (isManual && hit.matchBy === 'manual-sn') manualMatched += 1;
      const h = hit.host;
      const disk = hit.disk || null;
      const ld = hit.logicalDisk || null;
      row.telemetry = {
        hostname: h.hostname,
        deviceName: h.name,
        deviceUuid: h.uuid,
        serial: disk?.serial || null,
        diskId: disk?.diskId || disk?.serial || null,
        diskUuid: disk?.uuid || null,
        aliasIds: disk?.aliasIds || [],
        deviceId: disk?.deviceId || null,
        volumeName: ld?.volumeName || null,
        fileSystem: ld?.fileSystem || null,
        sizeGB: ld?.sizeGB ?? null,
        freeSpaceGB: ld?.freeSpaceGB ?? null,
        usagePercent: ld?.usagePercent ?? null,
        // 卷的在线状态来自遥测里的 Online 标记：离线卷保留容量（最后一次读到），
        // 但页面不能把它当作当前的可用空间来算合计。
        online: ld ? (ld.online !== false) : true,
        lastSeenAt: ld?.lastSeenAt || null,
        offlineSince: ld?.offlineSince || null,
        diskOnline: disk ? (disk.online !== false) : null,
        smart: disk ? {
          model: disk.model, temperature: disk.temperature,
          health: disk.health, hasSmart: disk.hasSmart,
        } : null,
      };
    }
    rows.push(row);

    // 注册表候选：用户已确认的映射 confidence 提升为 high。
    const aliases = [];
    const add = (kind, value) => {
      const v = asString(value);
      if (v && !aliases.some((a) => a.kind === kind && a.value === v)) aliases.push({ kind, value: v });
    };
    add('volumeId', vol.volumeId);
    if (vol.drive) add('driveLetter', vol.drive);
    for (const s of sourceHosts) add('hostname', s);
    if (manualSerial) add('serial', manualSerial);
    if (row.telemetry) {
      const t = row.telemetry;
      add('deviceUuid', t.deviceUuid);
      add('serial', t.serial);
      add('volumeLabel', t.volumeName);
      if (t.hostname) add('hostname', t.hostname);
    }
    if (aliases.length > 1) {
      candidates.push({
        canonicalId: vol.volumeId,
        type: 'volume',
        aliases,
        evidence: row.matchBy,
        confidence: (isManual || row.matchBy === 'local-volume-id')
          ? 'high'
          : (row.matchBy === 'host+drive' ? 'medium' : 'low'),
        confirmed: !!isManual,
      });
    }
  }

  // 本机有、清单里还没扫到的卷：也记一条，保证「本机卷 ID」在主机磁盘系统里是完整的。
  // 只在任何一行都没覆盖该盘符（本机来源）时补，避免同一块盘出现两条。
  let localOnly = 0;
  if (local?.host && local.byDrive.size) {
    const covered = new Set();
    for (const r of rows) {
      if (!r.localSource) continue;
      const key = driveKey(r.drive);
      if (key) covered.add(key);
    }
    for (const [key, entry] of local.byDrive) {
      if (covered.has(key)) continue;
      if (rows.some((r) => lower(r.volumeId) === lower(entry.volumeId))) continue;
      rows.push({
        volumeId: entry.volumeId,
        backend: null,
        drive: entry.drive,
        sourceHost: local.host,
        fileCount: null,
        totalSize: null,
        matchBy: 'local-only',
        manualSerial: null,
        localVolumeId: entry.volumeId,
        localSource: true,
        localOnly: true,
        telemetry: {
          hostname: local.host,
          deviceName: localHostObj?.name || null,
          deviceUuid: localHostObj?.uuid || null,
          serial: null, diskId: null, diskUuid: null, aliasIds: [], deviceId: null,
          volumeName: null, fileSystem: null,
          sizeGB: null, freeSpaceGB: null, usagePercent: null, smart: null,
        },
      });
      localOnly += 1;
    }
  }

  return {
    rows,
    candidates,
    // 保留归一化后的遥测主机：主机/磁盘信息不依赖卷是否匹配成功，
    // 否则「按主机·磁盘」视图会把没关联上卷的主机整台丢掉。
    hosts: hostList,
    // 本机卷身份原样回传，写回文档时一并归档（清单里没扫到的盘符也在里面）。
    local: local ? { host: local.host, volumes: local.volumes } : null,
    stats: {
      volumes: volList.length,
      hosts: hostList.length,
      matched,
      manualMatched,
      unmatched: volList.length - matched,
      candidates: candidates.length,
      localVolumes: local ? local.byDrive.size : 0,
      localMatched,
      localOnly,
      // SMART 认领结果：attached 是被补上健康/温度的盘（含新挂到主机的），
      // smartHosts 是「靠 SMART 才存在」的主机数（没有明细/心跳，只有盘），
      // smartLeftovers 是连主机名都没有、只能丢弃的 SMART 条数。
      smartAttached: smart.attached,
      smartHosts: smart.hostsAdded,
      smartLeftovers: smart.leftovers,
    },
  };
}

/**
 * 纯函数：把卷视图重组为「主机 → 物理磁盘 → 卷」层级。
 * 无遥测的卷列入 orphans；有主机但无 SN 的卷列入该主机的 unassigned。
 */
export function buildHostTree(mergeResult) {
  const hosts = new Map();
  const orphans = [];

  const ensureHost = (id, init = {}) => {
    if (!hosts.has(id)) {
      hosts.set(id, {
        hostId: id,
        hostname: null,
        deviceName: null,
        deviceUuid: null,
        aliasUuids: [],
        online: null,
        lastAccessMs: null,
        disks: [],
        unassigned: [],
      });
    }
    const host = hosts.get(id);
    for (const [key, value] of Object.entries(init)) {
      if (value == null) continue;
      if (Array.isArray(value)) {
        const cur = Array.isArray(host[key]) ? host[key] : [];
        host[key] = [...new Set([...cur, ...value])];
        continue;
      }
      if (host[key] == null || value === true) host[key] = value;
    }
    return host;
  };

  const ensureDisk = (host, serial, init = {}) => {
    // 优先按规范磁盘标识归并：同一块盘的 SN 与 UUID 视图在 applyDiskAliases 后已合为一块。
    const keys = [init.diskId, init.serial, serial, ...(Array.isArray(init.aliasIds) ? init.aliasIds : [])]
      .map(lower).filter(Boolean);
    let disk = keys.length
      ? host.disks.find((d) => [d.diskId, d.serial, ...(Array.isArray(d.aliasIds) ? d.aliasIds : [])]
        .map(lower).filter(Boolean).some((k) => keys.includes(k)))
      : null;
    if (!disk) {
      disk = {
        serial: asString(serial),
        diskId: asString(init.diskId) || asString(serial),
        diskUuid: asString(init.diskUuid) || null,
        aliasIds: [],
        deviceId: null,
        model: null,
        health: null,
        temperature: null,
        hasSmart: false,
        online: null,
        lastSeenAt: null,
        offlineSince: null,
        logicalDisks: [],
        volumes: [],
      };
      host.disks.push(disk);
    }
    for (const [key, value] of Object.entries(init)) {
      if (value == null) continue;
      if (Array.isArray(value)) {
        if (!value.length) continue;
        const cur = Array.isArray(disk[key]) ? disk[key] : [];
        disk[key] = key === 'aliasIds'
          ? [...new Set([...cur, ...value])]
          : (cur.length ? cur : value);
        continue;
      }
      if (disk[key] == null || value === true) disk[key] = value;
    }
    return disk;
  };

  // 1) 遥测主机先入树：磁盘明细（SN / 型号 / 分区 / 容量）本身就是信息，
  //    不需要先有清单卷才显示。卷匹配只决定能不能进一步串到文件列表。
  for (const h of (Array.isArray(mergeResult?.hosts) ? mergeResult.hosts : [])) {
    const hostId = lower(h.uuid) || lower(h.hostname) || lower(h.name) || 'unknown';
    const host = ensureHost(hostId, {
      hostname: h.hostname || h.name || null,
      deviceName: h.name || null,
      deviceUuid: h.uuid || null,
      aliasUuids: h.aliasUuids || [],
      online: h.online ?? null,
      lastAccessMs: h.lastAccessMs ?? null,
      local: h.local === true ? true : null,
    });
    for (const d of (Array.isArray(h.disks) ? h.disks : [])) {
      const disk = ensureDisk(host, d.serial, {
        serial: d.serial,
        diskId: d.diskId,
        diskUuid: d.uuid,
        aliasIds: d.aliasIds,
        deviceId: d.deviceId,
        model: d.model,
        health: d.health,
        temperature: d.temperature,
        hasSmart: d.hasSmart,
        // 盘级离线标记要跟着走：写回 v2 文档时这块盘仍然是「存在但离线」。
        online: d.online === false ? false : (d.online === true ? true : null),
        lastSeenAt: d.lastSeenAt || null,
        offlineSince: d.offlineSince || null,
        logicalDisks: d.logicalDisks,
      });
      if (Array.isArray(d.logicalDisks) && !disk.logicalDisks.length) disk.logicalDisks = d.logicalDisks;
    }
  }

  // 2) 卷视图挂到对应主机/磁盘；无遥测的卷单列 orphan。
  for (const r of (mergeResult?.rows || [])) {
    const t = r.telemetry;
    if (!t) { orphans.push(r); continue; }
    const hostId = lower(t.deviceUuid) || lower(t.hostname) || lower(t.deviceName) || 'unknown';
    const host = ensureHost(hostId, {
      hostname: t.hostname || t.deviceName || null,
      deviceName: t.deviceName || null,
      deviceUuid: t.deviceUuid || null,
      aliasUuids: t.aliasUuids || [],
    });
    const sk = lower(t.serial);
    if (!sk) { host.unassigned.push(r); continue; }
    const disk = ensureDisk(host, t.serial, {
      serial: t.serial,
      diskId: t.diskId,
      diskUuid: t.diskUuid,
      aliasIds: t.aliasIds,
      deviceId: t.deviceId,
      model: t.smart?.model || null,
      health: t.smart?.health || null,
      temperature: t.smart?.temperature ?? null,
      hasSmart: !!t.smart?.hasSmart,
    });
    disk.volumes.push(r);
  }

  const hostList = [...hosts.values()];
  hostList.sort((a, b) => (a.hostname || a.deviceName || a.hostId).localeCompare(b.hostname || b.deviceName || b.hostId));
  for (const h of hostList) h.disks.sort((a, b) => String(a.serial).localeCompare(String(b.serial)));
  return { hosts: hostList, orphans };
}

/** 组装写回数据组的综合文档：同时含卷视图与主机层级树。 */
export function buildHostDiskDocument(mergeResult, source) {
  const tree = buildHostTree(mergeResult);
  return {
    version: 2,
    source: asString(source) || 'zip-browser',
    generatedAt: new Date().toISOString(),
    // 本机读到的「盘符 → volumeId」原样归档：清单里没扫到的盘符也留档，
    // 下次归并、或换一台机器读同一份文档时都能复核卷身份。
    localHost: mergeResult.local || null,
    volumes: mergeResult.rows.map((r) => ({
      volumeId: r.volumeId,
      drive: r.drive,
      sourceHost: r.sourceHost,
      fileCount: r.fileCount,
      totalSize: r.totalSize,
      matchBy: r.matchBy,
      manualSerial: r.manualSerial,
      // 本机卷 ID 记录：精确命中或本机来源的卷才有值
      localVolumeId: r.localVolumeId || null,
      ...(r.localSource === true ? { localSource: true } : {}),
      ...(r.localOnly === true ? { localOnly: true } : {}),
      telemetry: r.telemetry,
    })),
    hosts: tree.hosts.map((h) => ({
      hostId: h.hostId,
      hostname: h.hostname,
      deviceName: h.deviceName,
      deviceUuid: h.deviceUuid,
      aliasUuids: h.aliasUuids || [],
      ...(h.local === true ? { local: true } : {}),
      disks: h.disks.map((d) => ({
        serial: d.serial,
        diskId: d.diskId || d.serial,
        diskUuid: d.diskUuid || null,
        aliasIds: d.aliasIds || [],
        deviceId: d.deviceId,
        model: d.model,
        health: d.health,
        temperature: d.temperature,
        // 盘级离线状态进 v2 文档：后面读这份文档的人也能知道「这块盘在，只是这次没出现」。
        ...(d.online === false ? { online: false } : {}),
        ...(d.lastSeenAt ? { lastSeenAt: d.lastSeenAt } : {}),
        ...(d.offlineSince ? { offlineSince: d.offlineSince } : {}),
        logicalDisks: d.logicalDisks || [],
        volumes: d.volumes.map((r) => r.volumeId),
      })),
      unassigned: h.unassigned.map((r) => r.volumeId),
    })),
    orphans: tree.orphans.map((r) => r.volumeId),
    stats: mergeResult.stats,
  };
}

// 遥测文档的「离线保留」语义：写端合并上一份，读端认标记。
//
// 起因：遥测文件 `ufs-nodes/{uuid}_disks.json` 每次都是整份覆盖。某块盘当时不在线
// （外置盘没插、盘转动失败、分区没挂上），采集结果里就没有它，覆盖之后这块盘的历史
// 连同容量一起消失——页面上看起来像「这块盘从来没存在过」。这比显示「离线」糟得多。
//
// 所以定一套标记（与 cpp-daemon 侧的字段名一致）：
//   Online: true|false   这份文档里这条记录当前是否可见
//   LastSeenAt: ISO      最后一次真实采到它的时间
//   OfflineSince: ISO    从什么时候开始看不见（重新出现时清掉）
// 写端规则：本次采到的条目一律 Online:true；上次有、这次没有的条目原样保留并标 Online:false；
// 容量数字保留「最后一次读到」的值，但读端不能把它当成当前可用空间（见 web/tier-storage.js）。

import { mappingListOf } from './ufs-nodes-reader.js';

const ISO = (v) => {
  const s = String(v || '').trim();
  return s || null;
};


const clone = (v) => JSON.parse(JSON.stringify(v ?? null));

// 全 0 的 SN 是「读不到序列号」的占位值，不能当身份用（否则读不到 SN 的盘会互相顶掉）。
const isZeroSerial = (s) => /^[0\-. ]+$/.test(String(s || ''));

// 磁盘身份优先 DeviceID（`\\.\PHYSICALDRIVE2`）：WMI 的 SN 与 DeviceIoControl 取到的
// 「真实 SN」在两套写端之间不一致（cpp-daemon 用后者），按 SN 合并会把同一块盘算成
// 一块在线 + 一块离线。
const keyOfDisk = (d) => {
  const id = String(d?.DeviceID ?? '').trim();
  if (id) return `dev:${id.toLowerCase()}`;
  const serial = String(d?.SerialNumber ?? '').trim();
  return serial && !isZeroSerial(serial) ? `sn:${serial.toLowerCase()}` : '';
};

const keyOfLogical = (l) => {
  const id = String(l?.DeviceID ?? '').trim().toUpperCase();
  return id ? `letter:${id}` : '';
};

const keyOfMap = (m) => {
  const phys = String(m?.PhysicalDisk ?? '').trim().toLowerCase();
  const part = String(m?.Partition ?? '').trim().toLowerCase();
  const logi = String(m?.LogicalDisk ?? '').trim().toUpperCase();
  return phys && part && logi ? `map:${phys}|${part}|${logi}` : '';
};

/** 这条遥测记录当前是否可见（老文档没有 Online 字段，按在线处理）。 */
export const isTelemetryOnline = (entry) => entry?.Online !== false;

/** 把一条记录标成在线/离线。重新出现时清掉 OfflineSince，避免「回来了还挂着离线起点」。 */
export function markOnline(entry, at) {
  if (!entry || typeof entry !== 'object') return entry;
  const stamp = ISO(at);
  entry.Online = true;
  if (stamp) entry.LastSeenAt = stamp;
  delete entry.OfflineSince;
  return entry;
}

export function markOffline(entry, at, previousSeenAt) {
  if (!entry || typeof entry !== 'object') return entry;
  const stamp = ISO(at);
  const seen = ISO(entry.LastSeenAt) || ISO(previousSeenAt) || stamp;
  entry.Online = false;
  if (seen) entry.LastSeenAt = seen;
  if (stamp && !ISO(entry.OfflineSince)) entry.OfflineSince = stamp;
  return entry;
}

/**
 * 纯函数：把「本次采集」合进「上次文档」，缺的条目保留并标离线。
 *
 * @param {object|null} previous 上次从 RS 读到的遥测文档（没有就传 null）
 * @param {object} current        本次生成的遥测文档（buildTelemetryPayload 的形状）
 * @param {{now?: string}} [opts]
 * @returns {{doc: object, kept: {disks: number, volumes: number, mappings: number}, revived: number, uuidMismatch: boolean}}
 */
export function mergeTelemetryKeepingOffline(previous, current, { now } = {}) {
  const currentDoc = clone(current) || {};
  const rawPrev = (previous && typeof previous === 'object') ? previous : null;
  // 上一份的映射先统一成数组：历史文档里有写成单个对象的，那样「上一份的映射」读成空集，
  // 离线卷的映射会被当成孤儿丢掉，页面就只剩一块「没挂卷、容量未知」的盘。
  const prev = rawPrev ? { ...rawPrev, disk_partition_mappings: mappingListOf(rawPrev) } : null;
  // 不同主机（device_uuid 不一致）的文档不能互相合并：那会把别人的盘搬到这台机下面。
  const uuidOf = (doc) => String(doc?.host_info?.device_uuid || '').trim().toLowerCase();
  const prevUuid = uuidOf(prev);
  const nextUuid = uuidOf(currentDoc);
  const uuidMismatch = Boolean(prevUuid && nextUuid && prevUuid !== nextUuid);

  // 整份写入不等于「只写我们认识的字段」：同一份 ufs-nodes/{uuid}_disks.json 还有别的写端
  // （cpp-daemon reporter、home_cloud）。它们加的顶层字段（比如 mounts、smart 汇总）
  // 我们没有语义去改，但也绝不能因为我们不认识就在下一次上报时抹掉——那正是「别人的数据
  // 被我们的遥测覆盖」的由来。所以：上一份的键先铺底，本次生成的键覆盖在上面。
  const next = uuidMismatch ? currentDoc : { ...clone(prev || {}), ...currentDoc };
  // host_info 里我们有 device_uuid/device_name/hostname/platform/platform_version/machine/serial_number；
  // 别的写端可能还写了我们没有的身份字段，同样按「字段级」保留，只让本次采到的值优先。
  if (!uuidMismatch && prev?.host_info && typeof prev.host_info === 'object') {
    next.host_info = { ...clone(prev.host_info), ...(currentDoc.host_info || {}) };
  }

  const stamp = ISO(now) || ISO(next.last_updated) || ISO(next.collection_time)
    || new Date().toISOString();

  // 映射统一成数组再合并（上面已对上一份做过；这一份是本次采集生成的）。
  next.disk_partition_mappings = mappingListOf(next);

  const prevCollection = ISO(prev?.last_updated) || ISO(prev?.collection_time) || stamp;
  const stats = { disks: 0, volumes: 0, mappings: 0 };
  let revived = 0;

  const mergeList = (field, keyFn, { countKey }) => {
    const currentList = Array.isArray(next[field]) ? next[field] : [];
    // 上一份里处于离线状态的键：本次又采到了，就是「重新出现」，要清掉离线起点。
    const wasOffline = new Set();
    for (const old of Array.isArray(prev?.[field]) ? prev[field] : []) {
      if (old?.Online !== false) continue;
      const key = keyFn(old);
      if (key) wasOffline.add(key);
    }
    const seen = new Set();
    for (const entry of currentList) {
      const key = keyFn(entry);
      if (key) {
        seen.add(key);
        if (wasOffline.has(key)) revived += 1;
      }
      markOnline(entry, stamp);
    }
    if (!prev || uuidMismatch) { next[field] = currentList; return; }
    const extra = [];
    for (const old of Array.isArray(prev[field]) ? prev[field] : []) {
      const key = keyFn(old);
      if (!key || seen.has(key)) continue;
      const kept = clone(old);
      markOffline(kept, stamp, prevCollection);
      extra.push(kept);
      stats[countKey] += 1;
    }
    // 保留项排在后面：页面按「在线在前」的顺序读，离线盘不会插在中间打断视线。
    next[field] = [...currentList, ...extra];
  };

  mergeList('physical_disks', keyOfDisk, { countKey: 'disks' });
  mergeList('logical_disks', keyOfLogical, { countKey: 'volumes' });
  // 映射跟卷同生共死：卷被保留下来，映射不保留的话读端拼不出「这块略离线的卷挂在哪块盘」。
  mergeList('disk_partition_mappings', keyOfMap, { countKey: 'mappings' });

  // SN 不能越采越差：WMI 取不到真 SN 时给全 0，直接写上去就把上一份的好 SN 抹了。
  if (!uuidMismatch) {
    const goodSn = new Map();
    for (const old of Array.isArray(prev?.physical_disks) ? prev.physical_disks : []) {
      const key = keyOfDisk(old);
      const sn = String(old?.SerialNumber ?? '').trim();
      if (key && sn && !isZeroSerial(sn)) goodSn.set(key, sn);
    }
    for (const d of Array.isArray(next.physical_disks) ? next.physical_disks : []) {
      const key = keyOfDisk(d);
      const sn = String(d?.SerialNumber ?? '').trim();
      if (!key || !goodSn.has(key)) continue;
      if (!sn || isZeroSerial(sn)) d.SerialNumber = goodSn.get(key);
    }
  }

  // 映射里的 PhysicalDiskSerial 按盘表回填：本次读不到 SN 时映射会带全 0，
  // 按 SN 关联的读端就断链（卷看不出挂在哪块盘）。
  if (Array.isArray(next.physical_disks) && Array.isArray(next.disk_partition_mappings)) {
    const snByDev = new Map();
    for (const d of next.physical_disks) {
      const dev = String(d?.DeviceID ?? '').trim().toLowerCase();
      const sn = String(d?.SerialNumber ?? '').trim();
      if (dev && sn) snByDev.set(dev, sn);
    }
    for (const m of next.disk_partition_mappings) {
      const sn = snByDev.get(String(m?.PhysicalDisk ?? '').trim().toLowerCase());
      if (sn) m.PhysicalDiskSerial = sn;
    }
  }

  // 虚拟盘占位卷（≥1 PiB，FUSE/rclone）从不进遥测：上一份残留的也清掉，连映射一起。
  // 口径见 docs/local-telemetry-upload.md 与 docs/design.md:199。
  const VIRTUAL_GB = 1024 * 1024;
  const virtualLetters = new Set();
  if (Array.isArray(next.logical_disks)) {
    next.logical_disks = next.logical_disks.filter((l) => {
      const gb = Number(l?.SizeGB);
      if (Number.isFinite(gb) && gb >= VIRTUAL_GB) {
        const id = String(l?.DeviceID ?? '').trim().toUpperCase();
        if (id) virtualLetters.add(id);
        return false;
      }
      return true;
    });
  }
  if (virtualLetters.size && Array.isArray(next.disk_partition_mappings)) {
    next.disk_partition_mappings = next.disk_partition_mappings
      .filter((m) => !virtualLetters.has(String(m?.LogicalDisk ?? '').trim().toUpperCase()));
  }

  // 计数以最终文档为准：上面两条规则可能把保留下来的条目又剔掉（虚拟卷），
  // 直接拿 markList 累加的数字会多报。
  const offlineLen = (list) => (Array.isArray(list) ? list.filter((e) => e?.Online === false).length : 0);
  stats.disks = offlineLen(next.physical_disks);
  stats.volumes = offlineLen(next.logical_disks);
  stats.mappings = offlineLen(next.disk_partition_mappings);

  return { doc: next, kept: stats, revived, uuidMismatch };
}

/** 统计一份文档里离线条目的数量，面板与日志共用。 */
export function countOffline(doc) {
  const count = (list) => (Array.isArray(list) ? list.filter((e) => e?.Online === false).length : 0);
  return {
    disks: count(doc?.physical_disks),
    volumes: count(doc?.logical_disks),
    mappings: count(doc?.disk_partition_mappings),
  };
}

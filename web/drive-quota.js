// 网盘月流量口径：把登记里的自由文本解析为字节，并按「每月重置日」切账期。
// 纯函数，前端展示预检和服务端上传记账共用。

const UNIT_BYTES = {
  B: 1,
  KB: 1024, K: 1024,
  MB: 1024 ** 2, M: 1024 ** 2,
  GB: 1024 ** 3, G: 1024 ** 3,
  TB: 1024 ** 4, T: 1024 ** 4,
};

/** 解析 "12.5 GB" / "500MB" / "104857600" 为字节；无法识别返回 null。 */
export function parseQuotaBytes(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
  }
  const text = String(value ?? '').trim().replace(/,/g, '');
  if (!text) return null;
  const match = /^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB|K|M|G|T)?$/i.exec(text);
  if (!match) return null;
  const factor = UNIT_BYTES[String(match[2] || 'B').toUpperCase()];
  if (!factor) return null;
  const bytes = Number(match[1]) * factor;
  return Number.isFinite(bytes) && bytes >= 0 ? Math.floor(bytes) : null;
}

export function formatBytes(value) {
  if (value === null || value === undefined || value === '') return '未知';
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return '未知';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = bytes / 1024;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) { size /= 1024; index += 1; }
  return `${size >= 100 ? Math.round(size) : size.toFixed(1)} ${units[index]}`;
}

function clampDay(day, year, month) {
  const last = new Date(year, month + 1, 0).getDate();
  return Math.min(Math.max(Number(day) || 1, 1), last);
}

function boundary(day, year, month) {
  return new Date(year, month, clampDay(day, year, month), 0, 0, 0, 0);
}

/** 账期 [start, end)；重置日 31 在短月自动落到月末，null 视为每月 1 日。 */
export function billingPeriod(resetDay, now = Date.now()) {
  const day = Number(resetDay) || 1;
  const current = new Date(now);
  let start = boundary(day, current.getFullYear(), current.getMonth());
  if (start.getTime() > current.getTime()) {
    start = boundary(day, current.getFullYear(), current.getMonth() - 1);
  }
  const nextMonth = new Date(start.getFullYear(), start.getMonth() + 1, 1);
  const end = boundary(day, nextMonth.getFullYear(), nextMonth.getMonth());
  const pad = (n) => String(n).padStart(2, '0');
  return { start, end, key: `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}` };
}

/**
 * 流量预检。upRemaining 按「账期初剩余上行」解释，本期已用由上传台账累计。
 * 解析不出额度时不拦截，只给出 unknown 让用户自己判断。
 */
export function planQuota({ upRemaining, resetDay = 1, usedBytes = 0, estimatedBytes = 0 } = {}) {
  const budgetBytes = parseQuotaBytes(upRemaining);
  const used = Math.max(0, Number(usedBytes) || 0);
  const estimated = Math.max(0, Number(estimatedBytes) || 0);
  if (budgetBytes === null) {
    return {
      known: false, budgetBytes: null, usedBytes: used, remainingBytes: null,
      estimatedBytes: estimated, allowed: true, level: 'unknown',
      reason: '剩余上行无法解析（请填如 12 GB），本次不拦截，请自行核对流量',
    };
  }
  const remainingBytes = Math.max(0, budgetBytes - used);
  const level = estimated > remainingBytes ? 'block'
    : (remainingBytes > 0 && estimated > remainingBytes * 0.8 ? 'warn' : 'ok');
  const reason = level === 'block'
    ? `预计上传 ${formatBytes(estimated)}，超过本期剩余 ${formatBytes(remainingBytes)}`
    : level === 'warn'
      ? `预计上传 ${formatBytes(estimated)}，接近本期剩余 ${formatBytes(remainingBytes)}`
      : `本期剩余 ${formatBytes(remainingBytes)}，预计上传 ${formatBytes(estimated)}`;
  return {
    known: true, budgetBytes, usedBytes: used, remainingBytes, estimatedBytes: estimated,
    allowed: level !== 'block', level, reason,
  };
}

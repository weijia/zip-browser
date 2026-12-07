// 统一错误面：所有来源失败都收敛成固定几类，调用方不需要认识各平台的原始错误码。
export const CODES = ['missing', 'permission', 'io', 'aborted', 'unsupported', 'closed'];

const CODE_BY_RAW = {
  ENOENT: 'missing',
  EACCES: 'permission',
  EPERM: 'permission',
  NotAllowedError: 'permission',
  SecurityError: 'permission',
  EIO: 'io',
  EBUSY: 'io',
  ETIMEDOUT: 'io',
  ENOSPC: 'io',
  EMFILE: 'io',
  AbortError: 'aborted',
};

export class IndexError extends Error {
  constructor(code, absPath = '', detail = '') {
    const suffix = detail ? ` (${detail})` : '';
    super(`${code}: ${absPath}${suffix}`);
    this.name = 'IndexError';
    this.code = code;
    this.path = absPath;
    this.detail = detail;
  }
}

/** 把任意底层错误收敛成 IndexError；已经是 IndexError 的原样返回。 */
export function toIndexError(err, absPath = '') {
  if (err instanceof IndexError) return err;
  const raw = err?.code || err?.name || '';
  const code = CODE_BY_RAW[raw] || 'io';
  return new IndexError(code, absPath, String(err?.message || err || ''));
}
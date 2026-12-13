// 领域动作的统一结果：{ ok, value, results, issues[] }。
//
// 约定：
// - 单条动作只看 ok；附带问题（例如账写成功、清单回写失败）放 issues。
// - 批量动作 ok 表示至少一条成功；逐项结果放 results，失败项同时进 issues。
// - UI 只按 code 翻译提示，detail 只作兜底原文；测试断言 code。
//
// 这个文件不碰 DOM、不碰存储，浏览器与 Node 共用。

export const CODES = Object.freeze({
  NO_STORE: 'no-store',
  NO_LOCAL_PATH: 'no-local-path',
  HASH_MISSING: 'hash-missing',
  DUPLICATE: 'duplicate',
  CONFLICT: 'conflict',
  NOT_FOUND: 'not-found',
  IO: 'io',
  UNSUPPORTED: 'unsupported',
});

export const CODE_SET = new Set(Object.values(CODES));

/**
 * 一条问题。path 是可定位的对象（文件路径、fileKey、记录 id），detail 给人看。
 * @param {string} code
 * @param {{path?: string, detail?: string}} [extra]
 */
export function issue(code, extra = {}) {
  const value = CODE_SET.has(code) ? code : CODES.IO;
  const out = { code: value };
  const path = String(extra.path || '');
  const detail = String(extra.detail || '');
  if (path) out.path = path;
  if (detail) out.detail = detail;
  return out;
}

export function isIssue(value) {
  return Boolean(value) && typeof value === 'object' && CODE_SET.has(value.code);
}

/** 成功。value 可以是任意业务字段；issues 缺省空数组。 */
export function ok(value = null, issues = []) {
  return { ok: true, value, issues: cleanIssues(issues) };
}

/** 失败。至少要有一条 issue；传 code 时自动包装。 */
export function fail(issues, extra = {}) {
  const list = cleanIssues(Array.isArray(issues) ? issues : [issues]);
  if (!list.length) list.push(issue(CODES.IO, extra));
  return { ok: false, issues: list };
}

export function failCode(code, extra = {}) {
  return fail([issue(code, extra)]);
}

function cleanIssues(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (!item) continue;
    if (typeof item === 'string') {
      out.push(issue(item));
      continue;
    }
    if (isIssue(item)) out.push(item);
  }
  return out;
}

export function hasIssue(result, code) {
  return Boolean(result?.issues?.some((item) => item.code === code));
}

/** 主因：第一条 issue 的 code；没有返回空串。 */
export function primaryCode(result) {
  return result?.issues?.[0]?.code || '';
}

const ERROR_CODE_MAP = new Map([
  ['ENOENT', CODES.NOT_FOUND],
  ['EACCES', CODES.IO],
  ['EPERM', CODES.IO],
  ['EIO', CODES.IO],
  ['ECONFLICT', CODES.CONFLICT],
  ['ENOTSUP', CODES.UNSUPPORTED],
]);

/**
 * 把任意错误翻译成 issue。存储层的 StorageError 带 code，其它错误一律 io。
 * 不 import 存储层，避免循环依赖：只看 err.code / err.name。
 */
export function fromError(err, extra = {}) {
  const raw = String(err?.code || '').toUpperCase();
  const code = ERROR_CODE_MAP.get(raw) || CODES.IO;
  const detail = String(extra.detail || err?.message || err || '');
  const path = String(extra.path || err?.path || '');
  return issue(code, { path, detail });
}

export function failFromError(err, extra = {}) {
  return fail([fromError(err, extra)]);
}

/**
 * 合并多个结果：全部成功才算成功；失败项汇总进 issues。
 * 用于“写账成功、清单回写失败”这类多步动作。
 */
export function combine(results) {
  const list = (Array.isArray(results) ? results : []).filter(Boolean);
  const issues = [];
  const values = [];
  let allOk = true;
  for (const item of list) {
    if (!item.ok) allOk = false;
    if (item.issues?.length) issues.push(...item.issues);
    if (item.value !== undefined) values.push(item.value);
  }
  return allOk
    ? ok(values.length === 1 ? values[0] : values, issues)
    : fail(issues);
}
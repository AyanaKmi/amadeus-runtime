// SQLite 基础设施错误模型。
//
// 两层语义：
// 1) 契约码（8 个，仓储层对外使用，见 repository-contracts.md §2）；
// 2) 基础设施码（STORAGE_*，仅存储层内部与测试使用，不得穿透到 HTTP/UI）。
//
// 约定：SQLite 的 errcode 只作为 `detail.sqlite` 记录，不作为 Error.code 暴露。

import { noteStorageFailure } from './counters.js';

/** 仓储契约错误码 → HTTP 语义状态。 */
export const CONTRACT_CODES = Object.freeze({
  NOT_FOUND: 404,
  CONFLICT: 409,
  INVALID: 400,
  SCHEMA_UNSUPPORTED: 500,
  CAPACITY: 409,
  UNAVAILABLE: 503,
  UNKNOWN_OUTCOME: 202,
  READONLY: 409,
});

/** 基础设施错误码。 */
export const StorageErrorCode = Object.freeze({
  ...CONTRACT_CODES,
  STORAGE_CLOSED: 500,
  STORAGE_ALREADY_OPEN: 500,
  STORAGE_INVALID_ARGUMENT: 400,
  STORAGE_UNSAFE_LOCATION: 500,
  STORAGE_CANNOT_OPEN: 500,
  STORAGE_NOT_A_DATABASE: 500,
  STORAGE_CORRUPT: 500,
  STORAGE_INTEGRITY_FAILED: 500,
  STORAGE_BUSY: 503,
  STORAGE_FULL: 409,
  STORAGE_CONSTRAINT: 409,
  STORAGE_QUEUE_FULL: 503,
  STORAGE_ASYNC_CALLBACK: 500,
  STORAGE_ACTIVE_TRANSACTION: 500,
  STORAGE_MIGRATION_FAILED: 500,
  STORAGE_MIGRATION_CHECKSUM: 500,
  STORAGE_MIGRATION_ORDER: 500,
  STORAGE_SCHEMA_TOO_NEW: 500,
  STORAGE_BACKUP_FAILED: 500,
  STORAGE_BACKUP_INVALID: 500,
  STORAGE_RESTORE_REFUSED: 409,
  STORAGE_RUNTIME_UNSUPPORTED: 500,
});

/**
 * 构造带 `code` / `status` / `detail` / `cause` 的错误。
 * 与 repository-contracts.md §2 的工厂签名一致。
 */
export function StorageError(code, { status, detail = null, cause = null } = {}) {
  const error = new Error(code);
  error.name = 'StorageError';
  error.code = code;
  error.status = status ?? CONTRACT_CODES[code] ?? StorageErrorCode[code] ?? 500;
  error.detail = detail;
  if (cause) error.cause = cause;
  // 观测点：所有基础设施错误都经由本工厂创建，计数只需在这里做一次
  //（wrapSqliteError 也走这里，不会重复计数）。
  noteStorageFailure(code, detail && typeof detail === 'object' ? { ...detail, sqlite: undefined } : null);
  return error;
}

export function isStorageError(error) {
  return Boolean(error) && error.name === 'StorageError' && typeof error.code === 'string';
}

/** SQLite 主结果码（低 8 位）；不是 SQLite 错误时返回 null。 */
export function sqlitePrimaryCode(error) {
  const errcode = Number(error?.errcode);
  return Number.isFinite(errcode) ? errcode & 0xff : null;
}

const PRIMARY_CODE_MAP = new Map([
  [5, 'STORAGE_BUSY'],
  [6, 'STORAGE_BUSY'],
  [8, 'STORAGE_READONLY'],
  [10, 'STORAGE_READONLY'],
  [11, 'STORAGE_CORRUPT'],
  [13, 'STORAGE_FULL'],
  [14, 'STORAGE_CANNOT_OPEN'],
  [19, 'STORAGE_CONSTRAINT'],
  [20, 'STORAGE_CORRUPT'],
  [21, 'STORAGE_INVALID_ARGUMENT'],
  [26, 'STORAGE_NOT_A_DATABASE'],
]);

/** 把 node:sqlite 的异常归类成基础设施码（不认识时返回 null）。 */
export function classifySqliteError(error) {
  const primary = sqlitePrimaryCode(error);
  if (primary !== null && PRIMARY_CODE_MAP.has(primary)) return PRIMARY_CODE_MAP.get(primary);
  const message = String(error?.message ?? '');
  if (/file is not a database|not a database/i.test(message)) return 'STORAGE_NOT_A_DATABASE';
  if (/file is encrypted|malformed/i.test(message)) return 'STORAGE_CORRUPT';
  if (/attempt to write a readonly database/i.test(message)) return 'STORAGE_READONLY';
  if (/database is not open/i.test(message)) return 'STORAGE_CLOSED';
  if (/disk i\/o error/i.test(message)) return 'STORAGE_CANNOT_OPEN';
  if (/database is locked/i.test(message)) return 'STORAGE_BUSY';
  return null;
}

function isSqliteFailure(error) {
  if (Number.isFinite(Number(error?.errcode))) return true;
  if (error?.code === 'ERR_SQLITE_ERROR') return true;
  return /database is (locked|not open)|file is not a database|attempt to write a readonly database|disk i\/o error|malformed|constraint failed/i
    .test(String(error?.message ?? ''));
}

/**
 * 包装底层异常：已知的 StorageError 与普通业务异常原样返回，
 * 只有 SQLite 失败才带上下文重新归类（避免把业务错误误判成 STORAGE_CANNOT_OPEN）。
 */
export function wrapSqliteError(error, { code, detail = {} } = {}) {
  if (isStorageError(error)) return error;
  if (!code && !isSqliteFailure(error)) return error;
  const classified = code ?? classifySqliteError(error) ?? 'STORAGE_CANNOT_OPEN';
  return StorageError(classified, {
    detail: {
      ...detail,
      sqlite: {
        code: error?.code ?? null,
        errcode: error?.errcode ?? null,
        errstr: error?.errstr ?? null,
        message: error?.message ?? String(error),
      },
    },
    cause: error,
  });
}

/** 基础设施码 → 契约码；无对应契约语义时返回 null（调用方按 500 处理）。 */
export function toContractCode(code) {
  switch (code) {
    case 'STORAGE_BUSY':
    case 'STORAGE_QUEUE_FULL':
    case 'STORAGE_CLOSED':
      return 'UNAVAILABLE';
    case 'STORAGE_FULL':
      return 'CAPACITY';
    case 'STORAGE_READONLY':
      return 'READONLY';
    case 'STORAGE_CONSTRAINT':
      return 'CONFLICT';
    case 'STORAGE_INVALID_ARGUMENT':
      return 'INVALID';
    case 'STORAGE_SCHEMA_TOO_NEW':
    case 'STORAGE_MIGRATION_FAILED':
    case 'STORAGE_MIGRATION_CHECKSUM':
    case 'STORAGE_MIGRATION_ORDER':
      return 'SCHEMA_UNSUPPORTED';
    case 'STORAGE_RESTORE_REFUSED':
      return 'CONFLICT';
    default:
      if (Object.hasOwn(CONTRACT_CODES, code)) return code;
      return null;
  }
}

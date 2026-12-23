// Config storage state contract shared by JSON/SQLite backends and write consumers.
// Pure definitions only: importing this module must not initialize config, storage or network.
export class ConfigWriteError extends Error {
  constructor(code, receipt, status = 503) { super(code); this.code = code; this.status = status; this.receipt = receipt; }
}
export function configWriteFailure(error) {
  return error instanceof ConfigWriteError ? { error: error.code, code: error.code, configWrite: structuredClone(error.receipt) } : null;
}

/**
 * 受信任的「生产配置状态」品牌（S6-A）。
 *
 * 为什么不用 instanceof：配置有两个真实后端 —— JSON 文件（ProductionConfigState）
 * 与 SQLite（SqliteConfigState）。managed-config 的发布/激活链路只需要
 * `read()` + `inspectPersisted(fn)` 两个同步能力，却只接受 JSON 那一类；
 * 切换到 SQLite 权威后构造函数直接抛 TRUSTED_PRODUCTION_STATE_REQUIRED，
 * 表现为每次聊天模型调用都 MANAGED_CHAT_UNAVAILABLE。
 *
 * 品牌保持「封闭集合」语义：只有本仓库的两个后端类在构造时打标，
 * 调用方无法用普通对象冒充。
 */
export const TRUSTED_PRODUCTION_STATE = Symbol.for('amadeus.trusted-production-state');

export function markTrustedProductionState(target) {
  try { Object.defineProperty(target, TRUSTED_PRODUCTION_STATE, { value: true, enumerable: false, configurable: false, writable: false }); }
  catch { /* 冻结对象：保持未打标，调用方会被拒绝 */ }
  return target;
}

export function isTrustedProductionState(value) {
  return Boolean(value && value[TRUSTED_PRODUCTION_STATE] === true
    && typeof value.read === 'function' && typeof value.inspectPersisted === 'function');
}

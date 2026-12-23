// Runtime Config Port — 公共契约。
// 来源类型：公开独立实现（只复用 src/storage/config 的 scalar 读取与敏感键名识别）。
//
// 设计边界：
//   · 运行配置只来自「显式 config 对象 > 环境变量（仅白名单 AMADEUS_*）> 默认值」。
//   · 不读取任何全局配置文件/单例、不读写磁盘、不修改 process.env。
//   · 凭据绝不进入普通配置：密钥类键名被显式拒绝（错误只带字段路径，不带值）。
//   · 快照不可变（deep-frozen）；运行时可变状态（信号、Trace、日志、Run 状态）不在配置里。
//   · 不知道的字段显式拒绝，避免“悄悄接受但从不生效”的隐式配置。
import { createHash } from 'node:crypto';
import { readConfigScalar } from '../storage/config/scalar.js';
import { isSecretKeyName } from '../storage/config/secrets.js';

/** 默认值来源：本模块常量（不来自环境或私有配置）。 */
export const RUNTIME_CONFIG_DEFAULTS = Object.freeze({
  dataDir: null,
  logDir: null,
  logLevel: 'info',
  logToConsole: false,
  provider: 'mock',
  model: 'mock-model',
  baseUrl: null,
  timeoutMs: 60000,
  maxRounds: 8,
  trace: Object.freeze({
    enabled: false,
    sampleRate: 1,
    maxSpans: 128,
    failOpen: true
  })
});

export const RUNTIME_CONFIG_ENV = Object.freeze({
  dataDir: 'AMADEUS_DATA_DIR',
  logDir: 'AMADEUS_LOG_DIR',
  logLevel: 'AMADEUS_LOG_LEVEL',
  logToConsole: 'AMADEUS_LOG_CONSOLE',
  provider: 'AMADEUS_PROVIDER',
  model: 'AMADEUS_MODEL',
  baseUrl: 'AMADEUS_BASE_URL',
  timeoutMs: 'AMADEUS_TIMEOUT_MS',
  maxRounds: 'AMADEUS_MAX_ROUNDS',
  'trace.enabled': 'AMADEUS_TRACE_ENABLED',
  'trace.sampleRate': 'AMADEUS_TRACE_SAMPLE_RATE',
  'trace.maxSpans': 'AMADEUS_TRACE_MAX_SPANS',
  'trace.failOpen': 'AMADEUS_TRACE_FAIL_OPEN'
});

export class ConfigPortError extends Error {
  constructor(code = 'RUNTIME_CONFIG_INVALID', field = null) {
    super(field ? `${code}:${field}` : code);
    this.name = 'ConfigPortError';
    this.code = code;
    this.field = field;
  }

  toJSON() {
    return { name: this.name, code: this.code, field: this.field };
  }
}

const TOP_KEYS = Object.freeze(['dataDir', 'logDir', 'logLevel', 'logToConsole', 'provider', 'model', 'baseUrl', 'timeoutMs', 'maxRounds', 'trace']);
const TRACE_KEYS = Object.freeze(['enabled', 'sampleRate', 'maxSpans', 'failOpen']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL = /[\u0000-\u001f\u007f]/;
const LOG_LEVELS = Object.freeze(['debug', 'info', 'warn', 'error']);
const PROVIDERS = Object.freeze(['mock', 'openai-compatible']);

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));

const bad = (field, code = 'RUNTIME_CONFIG_INVALID') => { throw new ConfigPortError(code, field); };

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

function textValue(value, field, { nullable = false, max = 4096 } = {}) {
  if (nullable && value === null) return null;
  if (typeof value !== 'string' || CONTROL.test(value) || value.length > max) bad(field);
  const trimmed = value.trim();
  if (!trimmed) bad(field);
  return trimmed;
}

function booleanValue(value, field) {
  if (typeof value !== 'boolean') bad(field);
  return value;
}

function envBoolean(raw, field) {
  const text = String(raw).trim().toLowerCase();
  if (text === '1' || text === 'true') return true;
  if (text === '0' || text === 'false') return false;
  return bad(field);
}

function envNumber(raw, field, { integer = false } = {}) {
  const numeric = Number(String(raw).trim());
  if (!Number.isFinite(numeric) || (integer && !Number.isSafeInteger(numeric))) bad(field);
  return numeric;
}

function validateTopValue(key, value, field) {
  switch (key) {
    case 'dataDir': return textValue(value, field, { nullable: true });
    case 'logDir': return textValue(value, field, { nullable: true });
    case 'logLevel':
      if (!LOG_LEVELS.includes(value)) bad(field);
      return value;
    case 'logToConsole': return booleanValue(value, field);
    case 'provider':
      if (!PROVIDERS.includes(value)) bad(field);
      return value;
    case 'model': return textValue(value, field, { max: 160 });
    case 'baseUrl': {
      if (value === null) return null;
      const text = textValue(value, field, { max: 1000 });
      let url;
      try { url = new URL(text); } catch { bad(field); }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) bad(field);
      return text;
    }
    case 'timeoutMs':
      if (!Number.isSafeInteger(value) || value < 5000 || value > 600000) bad(field);
      return value;
    case 'maxRounds':
      if (!Number.isSafeInteger(value) || value < 1 || value > 64) bad(field);
      return value;
    default: return bad(field);
  }
}

function validateTraceValue(key, value, field) {
  switch (key) {
    case 'enabled': return booleanValue(value, field);
    case 'sampleRate':
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) bad(field);
      return value;
    case 'maxSpans':
      if (!Number.isSafeInteger(value) || value < 8 || value > 512) bad(field);
      return value;
    case 'failOpen': return booleanValue(value, field);
    default: return bad(field);
  }
}

function checkSecretAndShape(node, prefix = '') {
  for (const key of Object.keys(node)) {
    const field = prefix ? `${prefix}.${key}` : key;
    if (FORBIDDEN_KEYS.has(key)) bad(field);
    if (isSecretKeyName(key)) throw new ConfigPortError('RUNTIME_CONFIG_SECRET_NOT_ALLOWED', field);
    const value = node[key];
    if (value && typeof value === 'object') {
      if (!isPlainObject(value)) bad(field);
      checkSecretAndShape(value, field);
    }
  }
}

function validateExplicitConfig(config) {
  if (config === undefined) return {};
  if (!isPlainObject(config)) bad('config');
  checkSecretAndShape(config);
  const out = {};
  for (const key of Object.keys(config)) {
    if (!TOP_KEYS.includes(key)) bad(key);
    if (config[key] === undefined) continue;
    if (key === 'trace') {
      if (!isPlainObject(config.trace)) bad('trace');
      const trace = {};
      for (const traceKey of Object.keys(config.trace)) {
        if (!TRACE_KEYS.includes(traceKey)) bad(`trace.${traceKey}`);
        if (config.trace[traceKey] === undefined) continue;
        trace[traceKey] = validateTraceValue(traceKey, config.trace[traceKey], `trace.${traceKey}`);
      }
      out.trace = trace;
      continue;
    }
    out[key] = validateTopValue(key, config[key], key);
  }
  return out;
}

function readEnv(env, key) {
  if (!env || typeof env !== 'object') return undefined;
  if (!Object.hasOwn(env, key)) return undefined;
  const raw = env[key];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

function envValue(field, raw) {
  switch (field) {
    case 'dataDir':
    case 'logDir':
      return textValue(raw, field, { nullable: false });
    case 'logLevel':
      if (!LOG_LEVELS.includes(raw)) bad(field);
      return raw;
    case 'logToConsole': return envBoolean(raw, field);
    case 'provider':
      if (!PROVIDERS.includes(raw)) bad(field);
      return raw;
    case 'model': return textValue(raw, field, { max: 160 });
    case 'baseUrl':
      return validateTopValue('baseUrl', raw, field);
    case 'timeoutMs': {
      const value = envNumber(raw, field, { integer: true });
      return validateTopValue('timeoutMs', value, field);
    }
    case 'maxRounds': {
      const value = envNumber(raw, field, { integer: true });
      return validateTopValue('maxRounds', value, field);
    }
    case 'trace.enabled': return envBoolean(raw, 'trace.enabled');
    case 'trace.sampleRate': {
      const value = envNumber(raw, 'trace.sampleRate');
      return validateTraceValue('sampleRate', value, 'trace.sampleRate');
    }
    case 'trace.maxSpans': {
      const value = envNumber(raw, 'trace.maxSpans', { integer: true });
      return validateTraceValue('maxSpans', value, 'trace.maxSpans');
    }
    case 'trace.failOpen': return envBoolean(raw, 'trace.failOpen');
    default: return bad(field);
  }
}

function readOwnPath(root, pathText) {
  let value = root;
  for (const key of String(pathText).split('.')) {
    if (FORBIDDEN_KEYS.has(key) || !value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}

/**
 * 创建一个实例级 Config Port。
 * 优先级：显式 `config`（逐字段）> `env` 中白名单 AMADEUS_* 变量 > 模块默认值。
 * @param {{ config?: object, env?: object }} [options]
 */
export function createConfigPort(options = {}) {
  if (!isPlainObject(options)) throw new ConfigPortError('RUNTIME_CONFIG_INVALID', 'options');
  const env = options.env === undefined ? process.env : options.env;
  if (env === null || typeof env !== 'object') bad('env');
  const explicit = validateExplicitConfig(options.config);

  const snapshot = {};
  for (const key of TOP_KEYS) {
    if (key === 'trace') continue;
    const explicitHas = Object.hasOwn(explicit, key);
    const envRaw = readEnv(env, RUNTIME_CONFIG_ENV[key]);
    if (explicitHas) snapshot[key] = explicit[key];
    else if (envRaw !== undefined) snapshot[key] = envValue(key, envRaw);
    else snapshot[key] = RUNTIME_CONFIG_DEFAULTS[key];
  }
  const traceExplicit = explicit.trace || {};
  const trace = {};
  for (const key of TRACE_KEYS) {
    const field = `trace.${key}`;
    const explicitHas = Object.hasOwn(traceExplicit, key);
    const envRaw = readEnv(env, RUNTIME_CONFIG_ENV[field]);
    if (explicitHas) trace[key] = traceExplicit[key];
    else if (envRaw !== undefined) trace[key] = envValue(field, envRaw);
    else trace[key] = RUNTIME_CONFIG_DEFAULTS.trace[key];
  }
  snapshot.trace = trace;

  const frozen = deepFreeze(snapshot);
  const revision = `cfg-${createHash('sha256').update(JSON.stringify(frozen), 'utf8').digest('hex').slice(0, 16)}`;

  const port = {
    /** 点路径读取；支持对象路径与标量路径，不存在时返回 fallback。 */
    get(pathText, fallback) {
      if (pathText === undefined || pathText === null || pathText === '') return frozen;
      if (typeof pathText !== 'string') throw new ConfigPortError('RUNTIME_CONFIG_INVALID', 'path');
      const scalar = readConfigScalar(frozen, pathText, undefined);
      if (scalar !== undefined) return scalar;
      const value = readOwnPath(frozen, pathText);
      return value === undefined ? fallback : value;
    },
    /** 当前不可变快照（调用方不得修改；严格模式下修改会抛错）。 */
    snapshot() { return frozen; },
    /** 内容寻址修订号：同内容同 revision，可观测且不含敏感值（配置中本就不允许凭据）。 */
    revision() { return revision; }
  };
  return Object.freeze(port);
}

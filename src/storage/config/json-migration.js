// Config 历史迁移 / 校验 / 导出（S3b-C）。
//
// 本模块不 import `src/runtime/config.js`：decode/encode 由调用方注入，避免
// config.js → storage/config/index.js → json-migration → config.js 的初始化环。
//
// 导出两种模式，语义必须分清：
//   full      —— 完整配置（含明文凭据），可被旧读取入口恢复运行；等同当前权威。
//   redacted  —— 去掉敏感叶子 + `_export` 标记 `restorable:false`，只用于人工审阅/Diff。
// 导入只接受 full（或纯 config.json），redacted 导出会被明确拒绝。

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { StorageError } from '../errors.js';
import { collectSecretPaths, newSecretSalt, redactConfigForRevision } from './secrets.js';
import { configFingerprint } from './version.js';

export const CONFIG_EXPORT_FULL = 'full';
export const CONFIG_EXPORT_REDACTED = 'redacted';
const MAX_CONFIG_BYTES = 16 * 1048576;

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** 报告里不出现 provider id 等可识别片段：只保留字段路径形状。 */
export function maskSecretPath(pathValue) {
  return String(pathValue)
    .replace(/(^|\.)dshProviderKeys\.[^.]+/g, '$1dshProviderKeys[*]')
    .replace(/(^|\.)providers\[\d+\]/g, '$1providers[*]')
    .replace(/\.providers\[\d+\]/g, '.providers[*]');
}

function readFileBytes(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw Object.assign(new Error('config-export-not-a-file'), { code: 'CONFIG_EXPORT_INVALID' });
  if (stat.size > MAX_CONFIG_BYTES) throw Object.assign(new Error('config-export-too-large'), { code: 'CONFIG_EXPORT_INVALID' });
  return fs.readFileSync(file);
}

/** 读取纯 config.json / full 导出：返回原文与解析结果（不注入默认值）。 */
function readRawConfig(file) {
  const bytes = readFileBytes(file);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw Object.assign(new Error('config-export-not-utf8'), { code: 'CONFIG_EXPORT_INVALID' }); }
  let parsed;
  try { parsed = JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch { throw Object.assign(new Error('config-export-invalid-json'), { code: 'CONFIG_EXPORT_INVALID' }); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('config-export-invalid-root'), { code: 'CONFIG_EXPORT_INVALID' });
  }
  return { bytes, text, parsed };
}

/** 识别导出类型；纯 config.json（无 `_export`）视为 full。 */
export function readConfigExport(file) {
  const { text, parsed } = readRawConfig(file);
  const marker = parsed?._export && typeof parsed._export === 'object' ? parsed._export : null;
  const mode = marker?.mode === CONFIG_EXPORT_REDACTED ? CONFIG_EXPORT_REDACTED : CONFIG_EXPORT_FULL;
  return { file, mode, marker, text, parsed };
}

function semanticConfig(raw, decode) {
  const decoded = decode(JSON.stringify(raw));
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw Error('invalid-config-root');
  return decoded;
}

function diffValues(left, right, prefix, out, limit, secretSet) {
  if (out.length >= limit) return;
  if (left === right) return;
  const bothObjects = left && right && typeof left === 'object' && typeof right === 'object';
  if (!bothObjects || Array.isArray(left) !== Array.isArray(right)) {
    const secret = secretSet.has(prefix);
    out.push({ path: secret ? `${prefix} (secret)` : prefix, left: secret ? '[secret]' : (left ?? null), right: secret ? '[secret]' : (right ?? null) });
    return;
  }
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of [...keys].sort()) {
    const child = prefix ? `${prefix}.${key}` : key;
    diffValues(left[key], right[key], child, out, limit, secretSet);
    if (out.length >= limit) return;
  }
}

/** 语义差异（敏感路径只报“变了”，不报值）。`left`=当前权威，`right`=比较对象。 */
export function diffConfigs(left, right, { limit = 100 } = {}) {
  const secretSet = new Set([...collectSecretPaths(left ?? {}), ...collectSecretPaths(right ?? {})]);
  const out = [];
  diffValues(left, right, '', out, limit, secretSet);
  return out;
}

/** 只读预检：存在性、大小、JSON 合法性、敏感字段分布、默认值合并后的关键差异。 */
export function preflightConfigFile({ file, decode, defaults = null } = {}) {
  const report = { ok: true, file, exists: false, bytes: 0, sha256: null, topLevelKeys: [], unknownTopLevelKeys: [],
    secrets: { count: 0, maskedPaths: [] }, normalized: { changed: false, addedDefaults: [], notes: [] } };
  if (!fs.existsSync(file)) return report;
  report.exists = true;
  const { bytes, parsed } = readRawConfig(file);
  report.bytes = bytes.length;
  report.sha256 = sha256(bytes);
  report.topLevelKeys = Object.keys(parsed).sort();
  let decoded;
  try { decoded = semanticConfig(parsed, decode); }
  catch (error) {
    report.ok = false;
    report.error = { code: error?.code ?? 'CONFIG_INVALID_FILE', message: String(error?.message ?? error) };
    return report;
  }
  const secretPaths = collectSecretPaths(decoded);
  report.secrets = { count: secretPaths.length, maskedPaths: secretPaths.map(maskSecretPath) };
  if (defaults && typeof defaults === 'object') {
    const defaultKeys = new Set(Object.keys(defaults));
    report.unknownTopLevelKeys = report.topLevelKeys.filter(key => !defaultKeys.has(key));
    report.normalized.addedDefaults = [...defaultKeys].filter(key => !Object.hasOwn(parsed, key));
    const canonical = JSON.stringify(decoded);
    report.normalized.changed = canonical !== JSON.stringify(parsed);
    if (report.normalized.changed) {
      report.normalized.notes.push('decode 会合并默认值并剔除已废弃字段；对账使用 decode 后的语义配置');
    }
  }
  return report;
}

/**
 * 导入：首次建立权威（bootstrap）或显式替换（replace）。
 * 幂等：已存在且内容语义相同 → 不产生新 Revision。
 */
export async function importConfigFromFile({ repo, file, decode, encode, now = Date.now, mode = 'create', revision = null } = {}) {
  const exported = readConfigExport(file);
  if (exported.mode === CONFIG_EXPORT_REDACTED) {
    throw Object.assign(new Error('redacted-export-not-importable'), {
      code: 'CONFIG_EXPORT_REDACTED',
      detail: { mode: exported.mode, restorable: exported.marker?.restorable === true },
      hint: '脱敏导出不含可用凭据，不能作为配置来源；请使用 full 导出或原 config.json',
    });
  }
  const { parsed, text } = exported;
  const config = semanticConfig(parsed, decode);
  const formatted = encode(config);
  const productionVersion = configFingerprint(formatted);
  const current = repo.readCurrentRow();
  if (current) {
    if (mode !== 'replace') return { created: false, skipped: 'existing', revision: current.revision, seq: current.seq };
    const dbConfig = decode(current.raw);
    if (JSON.stringify(dbConfig) === JSON.stringify(config)) {
      return { created: false, skipped: 'unchanged', revision: current.revision, seq: current.seq, productionVersion: current.productionVersion };
    }
  }
  const salt = current?.secretSalt ?? newSecretSalt();
  const { redacted, secrets } = redactConfigForRevision(config, salt);
  const revId = revision ?? randomUUID();
  const secretPaths = collectSecretPaths(config);
  if (!current) {
    const result = await repo.bootstrap({ config, productionVersion, revision: revId, salt, redacted, secrets, secretPaths,
      origin: 'IMPORT', source: 'bootstrap-import', now: now() });
    return { created: true, revision: result.revision, seq: result.seq, productionVersion, sourceConfigBytes: Buffer.byteLength(text, 'utf8') };
  }
  const result = await repo.commit({ config, productionVersion, revision: revId, salt, redacted, secrets, secretPaths,
    expectedRevision: current.revision, origin: 'IMPORT', source: 'import-replace', now: now() });
  return { created: true, replaced: true, revision: result.revision, seq: result.seq, productionVersion };
}


/** 对账：SQLite 当前配置 vs 纯 config.json（语义 + 内容版本 + 敏感存在性）。 */
export function verifyConfigImport({ repo, file, decode, encode } = {}) {
  const current = repo.readCurrentRow();
  if (!current) return { ok: false, reason: 'no-current', diffs: [] };
  const dbConfig = decode(current.raw);
  if (!fs.existsSync(file)) {
    return { ok: true, reason: 'source-missing', counts: { source: 0 }, diffs: [],
      current: { revision: current.revision, seq: current.seq, productionVersion: current.productionVersion } };
  }
  const { parsed } = readRawConfig(file);
  const source = semanticConfig(parsed, decode);
  const diffs = diffConfigs(dbConfig, source);
  const secretPaths = new Set([...collectSecretPaths(dbConfig), ...collectSecretPaths(source)]);
  const valueOf = (config, dotted) => dotted.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean)
    .reduce((node, token) => (node && typeof node === 'object' ? node[token] : undefined), config);
  const secretMismatches = [];
  for (const pathValue of secretPaths) {
    if (valueOf(dbConfig, pathValue) !== valueOf(source, pathValue)) {
      secretMismatches.push({ path: maskSecretPath(pathValue), same: false });
    }
  }
  const versionMatches = configFingerprint(encode(dbConfig)) === current.productionVersion;
  return {
    ok: diffs.length === 0 && secretMismatches.length === 0 && versionMatches,
    counts: { diffs: diffs.length, secretMismatches: secretMismatches.length },
    diffs,
    secretMismatches,
    versionMatches,
    current: { revision: current.revision, seq: current.seq, productionVersion: current.productionVersion },
  };
}

/**
 * 导出到旧格式。`full` 可被旧读取入口恢复运行；`redacted` 只用于审阅且被标为不可恢复。
 */
export function exportConfigToFile({ repo, decode, encode, out, mode = CONFIG_EXPORT_FULL, now = Date.now } = {}) {
  const current = repo.readCurrentRow();
  if (!current) throw StorageError('NOT_FOUND', { detail: { reason: 'config-current-missing' } });
  const config = decode(current.raw);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const tmp = `${out}.${process.pid}.tmp`;
  let payload;
  if (mode === CONFIG_EXPORT_REDACTED) {
    const { redacted, secrets } = redactConfigForRevision(config, current.secretSalt);
    payload = {
      ...redacted,
      _export: {
        mode: CONFIG_EXPORT_REDACTED,
        restorable: false,
        revision: current.revision,
        seq: current.seq,
        productionVersion: current.productionVersion,
        secretPolicy: secrets.policy,
        secretPaths: Object.keys(secrets.entries).map(maskSecretPath),
        setDigest: secrets.setDigest,
        exportedAt: new Date(now()).toISOString(),
        note: '脱敏审阅导出：不含可用凭据，不能作为配置恢复文件',
      },
    };
  } else {
    payload = config;
  }
  const text = mode === CONFIG_EXPORT_REDACTED ? `${JSON.stringify(payload, null, 2)}\n` : encode(config);
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, out);
  return {
    ok: true, mode, file: out, bytes: Buffer.byteLength(text, 'utf8'),
    revision: current.revision, seq: current.seq, productionVersion: current.productionVersion,
    restorable: mode === CONFIG_EXPORT_FULL,
    secretPaths: mode === CONFIG_EXPORT_REDACTED ? Object.keys(redactConfigForRevision(config, current.secretSalt).secrets.entries).map(maskSecretPath) : undefined,
    warning: mode === CONFIG_EXPORT_FULL ? '完整导出包含明文凭据；按受保护备份处理，不要提交到仓库或发到聊天' : null,
  };
}

/**
 * 用**真实旧读取入口**（ProductionConfigState + decode/encode）复核 full 导出。
 * redacted 导出在这里被拒绝：它不是可恢复配置。
 */
export async function verifyConfigExport({ file, repo = null, decode, encode } = {}) {
  const exported = readConfigExport(file);
  if (exported.mode !== CONFIG_EXPORT_FULL) {
    return { ok: false, mode: exported.mode, reason: 'redacted-export-not-restorable', diffs: [],
      note: '导出仅含脱敏视图，不可恢复；请使用 full 导出' };
  }
  let exportedConfig;
  try { exportedConfig = decode(JSON.stringify(exported.parsed)); }
  catch (error) { return { ok: false, mode: exported.mode, reason: 'export-decode-failed', error: String(error?.message ?? error), diffs: [] }; }
  const result = { ok: true, mode: exported.mode, file, diffs: [] };
  if (repo) {
    const current = repo.readCurrentRow();
    if (!current) return { ...result, ok: false, reason: 'no-current' };
    const dbConfig = decode(current.raw);
    const diffs = diffConfigs(dbConfig, exportedConfig);
    result.diffs = diffs;
    result.current = { revision: current.revision, seq: current.seq, productionVersion: current.productionVersion };
    result.ok = diffs.length === 0;
  }
  return result;
}

export function writeConfigMigrationReport({ dir, batchId, payload }) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `config-migration-${String(batchId).replace(/[^a-zA-Z0-9_.-]/g, '_')}.json`);
  fs.writeFileSync(file, JSON.stringify(payload, null, 2));
  return file;
}

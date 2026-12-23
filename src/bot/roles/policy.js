import { createHash } from 'node:crypto';
import { canonicalJson } from '../../kernel/canonical-json.js';
import {
  LEGACY_BINDING_CHAT_PATTERN,
  LEGACY_BINDING_QQ_PATTERN,
  strictStringPattern
} from '../../../shared/identity-lexical.js';
// 旧角色建议生成已冻结：历史提案仍可读取/决定/回滚，但不再产生新提案。
export const LEGACY_ROLE_PROPOSALS_ENABLED = false;
export const fail = (code, status = 400) => Object.assign(Error(code), { status });
// Persisted role/personality receipt, policyHash, candidateHash and key contract (old
// JSON.stringify order). Do not switch to canonical bytes without a versioned migration.
export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Legacy 1-20 binding patterns are single-sourced in shared/identity-lexical.js;
// strict matchers reject array/object string coercion.
export const CHAT = strictStringPattern(LEGACY_BINDING_CHAT_PATTERN);
export const SUBJECT_ID = strictStringPattern(LEGACY_BINDING_QQ_PATTERN);
export const FIELDS = { tone: ['neutral', 'warm', 'direct'], verbosity: ['brief', 'balanced', 'detailed'], advice: ['ask_first', 'when_requested', 'proactive'], initiative: ['reserved', 'balanced', 'active'] };
export const DEFAULT_STYLE = { tone: 'neutral', verbosity: 'balanced', advice: 'ask_first', initiative: 'balanced' };
export const text = (value, max) => { if (typeof value !== 'string' || !value.trim() || value.length > max) throw fail('invalid-text'); return value.trim(); };
export function config(value = {}) {
  value = value && typeof value === 'object' ? value : {};
  return { enabled: value.enabled === true, allowedChats: [...new Set(Array.isArray(value.allowedChats) ? value.allowedChats.filter(k => typeof k === 'string' && CHAT.test(k)).slice(0, 100) : [])],
    maxJobsPerDay: Number.isSafeInteger(value.maxJobsPerDay) ? Math.max(1, Math.min(10, value.maxJobsPerDay)) : 2 };
}
// Transient optimistic-concurrency token: recomputed from current config, never persisted.
export const token = value => createHash('sha256').update(canonicalJson(config(value))).digest('hex');
export function configPatch(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('invalid-settings');
  if (Object.keys(value).some(k => !['enabled', 'allowedChats', 'maxJobsPerDay'].includes(k))) throw fail('invalid-settings');
  if ('enabled' in value && typeof value.enabled !== 'boolean') throw fail('invalid-settings');
  if ('allowedChats' in value && (!Array.isArray(value.allowedChats) || value.allowedChats.length > 100 || value.allowedChats.some(k => typeof k !== 'string' || !CHAT.test(k)))) throw fail('invalid-settings');
  if ('maxJobsPerDay' in value && (!Number.isSafeInteger(value.maxJobsPerDay) || value.maxJobsPerDay < 1 || value.maxJobsPerDay > 10)) throw fail('invalid-settings');
  return value;
}
export function style(value, allowed = Object.keys(FIELDS), partial = false) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('invalid-style');
  for (const [k, v] of Object.entries(value)) if (!allowed.includes(k) || !FIELDS[k]?.includes(v)) throw fail('style-outside-policy');
  if (!partial && Object.keys(FIELDS).some(k => !(k in value))) throw fail('incomplete-style');
  return { ...value };
}
export function policy(value) {
  if (!value || !['suggest', 'auto_trial'].includes(value.mode) || typeof value.autoConsider !== 'boolean' || !Array.isArray(value.allowedFields)
    || value.allowedFields.some(k => !Object.hasOwn(FIELDS, k))) throw fail('invalid-policy');
  for (const [k, min, max] of [['trialHours', 1, 168], ['windowHours', 1, 2160], ['minMaterials', 2, 40], ['minIntervalMinutes', 1, 10080]]) if (!Number.isSafeInteger(value[k]) || value[k] < min || value[k] > max) throw fail('invalid-policy');
  return { mode: value.mode, autoConsider: value.autoConsider, allowedFields: [...new Set(value.allowedFields)], trialHours: value.trialHours, windowHours: value.windowHours, minMaterials: value.minMaterials, minIntervalMinutes: value.minIntervalMinutes };
}
export const DEFAULT_POLICY = { mode: 'suggest', autoConsider: false, allowedFields: [], trialHours: 24, windowHours: 168, minMaterials: 6, minIntervalMinutes: 60 };
export function renderStyle(value, { omitVerbosity = false } = {}) {
  const labels = { tone: { neutral: '语气自然平和。', warm: '表达温和，适当回应情绪。', direct: '表达直接清楚，保持尊重。' },
    verbosity: { brief: '默认简洁，必要时再展开。', balanced: '根据问题给出适量细节。', detailed: '需要解释时提供充分细节，避免重复。' },
    advice: { ask_first: '对个人表达先倾听，再确认是否需要建议。', when_requested: '通常在对方明确求助时提供建议。', proactive: '相关时可以提出建议，尊重对方拒绝。' },
    initiative: { reserved: '适度克制，避免打断交流。', balanced: '根据话题自然参与交流。', active: '有相关内容时积极参与，仍可选择不发言。' } };
  return Object.keys(FIELDS).filter(k => !omitVerbosity || k !== 'verbosity').map(k => labels[k][value[k]]).join('\n');
}
export const consoleActor = actor => actor?.kind === 'console';

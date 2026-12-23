import { createHash } from 'node:crypto';
import { canonicalJson } from '../../kernel/canonical-json.js';
import {
  LEGACY_BINDING_CHAT_PATTERN,
  LEGACY_BINDING_QQ_PATTERN,
  strictStringPattern
} from '../../../shared/identity-lexical.js';
import { redactSensitiveText } from '../../../shared/redaction.js';

// 冻结新增成长建议：历史建议仍可在 view 中读取，但新分析不再写入。
export const GROWTH_SUGGESTIONS_ENABLED = false;
// Legacy 1-20 binding patterns are single-sourced in shared/identity-lexical.js;
// strict matchers reject array/object string coercion.
export const CHAT = strictStringPattern(LEGACY_BINDING_CHAT_PATTERN);
export const SUBJECT = strictStringPattern(LEGACY_BINDING_QQ_PATTERN);
export const ID = /^[a-f0-9-]{36}$/;
export const CONTEXTS = ['any', 'casual_chat', 'personal_disclosure', 'explicit_help_request'];
export const ACCESS = ['active', 'dormant', 'archived'];
export const EPISTEMIC = ['candidate', 'supported', 'contested', 'rejected', 'revised', 'superseded'];
export const invalid = (message = 'invalid-growth-input', status = 400) => Object.assign(new Error(message), { status });
export const hash = value => createHash('sha256').update(String(value)).digest('hex');
export const emptyState = () => ({ schemaVersion: 1, personalitySchemaVersion: 1, revision: 0, materials: [], episodes: [], insights: [], suggestions: [], jobs: [], tombstones: [], usages: [], reports: [], reviewJobs: [], behaviorCases: [], observationPlans: [], observationJobs: [], observationThreads: [], observationDemands: [], roleProfiles: [], roleGrants: [], roleJobs: [], roleProposals: [], roleUsages: [], roleReceipts: [], roleSyncGroups: [], personalityChanges: [], personalityCalls: [], personalityNotes: [], personalityObservations: [], personalitySources: [], personalitySetPolicies: [], personalitySetWithdrawals: [], promptSyncOutbox: [], promptPersonalityOutbox: [] });
// [default, min, max] shared by settings() clamping and settingsPatch() validation.
const SETTINGS_BOUNDS = Object.freeze({
  minMaterials: [8, 2, 50], batchSize: [20, 2, 50], fallbackHours: [24, 1, 168],
  minIntervalMinutes: [60, 1, 1440], maxJobsPerDay: [4, 1, 20], retentionDays: [30, 1, 90],
  projectionMax: [5, 1, 20], projectionChars: [2000, 200, 20000]
});
const SETTINGS_KEYS = ['enabled', 'allowedChats', 'autoAnalyze', ...Object.keys(SETTINGS_BOUNDS)];
export function settings(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) value = {};
  const bounded = (key, [fallback, min, max]) => Number.isSafeInteger(value[key]) ? Math.max(min, Math.min(max, value[key])) : fallback;
  return {
    enabled: value.enabled === true,
    allowedChats: Array.isArray(value.allowedChats) ? [...new Set(value.allowedChats.filter(x => typeof x === 'string' && CHAT.test(x)))].slice(0, 100) : [],
    autoAnalyze: value.autoAnalyze === true,
    ...Object.fromEntries(Object.entries(SETTINGS_BOUNDS).map(([key, bounds]) => [key, bounded(key, bounds)]))
  };
}
export function settingsPatch(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
  if (Object.keys(input).some(k => !SETTINGS_KEYS.includes(k))) throw invalid();
  for (const key of ['enabled', 'autoAnalyze']) if (key in input && typeof input[key] !== 'boolean') throw invalid();
  if ('allowedChats' in input && (!Array.isArray(input.allowedChats) || input.allowedChats.length > 100 || input.allowedChats.some(k => typeof k !== 'string' || !CHAT.test(k)))) throw invalid();
  for (const [key, [, min, max]] of Object.entries(SETTINGS_BOUNDS)) {
    if (key in input && (!Number.isSafeInteger(input[key]) || input[key] < min || input[key] > max)) throw invalid();
  }
  return input;
}
export const settingsToken = value => hash(canonicalJson(settings(value)));
export function cleanText(value, max = 2000) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw invalid();
  // Bounded plain-text evidence only. Shared redaction covers credential shapes;
  // links are additionally omitted at this evidence boundary.
  return redactSensitiveText(value, { placeholder: '[已隐藏凭据]' })
    .replace(/https?:\/\/\S+/gi, '[链接已省略]').trim();
}
export function sceneOf(text) {
  if (/[?？]|怎么|如何|帮我|请帮|求助|求个/.test(text)) return 'explicit_help_request';
  if (/心情|难过|难受|烦|累|委屈|倾诉|表达|听我说/.test(text)) return 'personal_disclosure';
  return 'casual_chat';
}
export function purgeMaterials(state, ids, now) {
  const removed = state.materials.filter(m => ids.has(m.id));
  const episodeIds = new Set(state.episodes.filter(e => e.evidence.some(x => ids.has(x.materialId))).map(e => e.id));
  const insightIds = new Set(state.insights.filter(i => i.evidenceIds.some(id => episodeIds.has(id)) || i.counterEvidenceIds.some(id => episodeIds.has(id))).map(i => i.id));
  // Revision ancestry can retain the same private claim; erase the whole affected family.
  let size;
  do {
    size = insightIds.size;
    for (const i of state.insights) if (insightIds.has(i.supersedesId) || insightIds.has(i.replacementId)) insightIds.add(i.id);
  } while (size !== insightIds.size);
  state.materials = state.materials.filter(m => !ids.has(m.id));
  state.episodes = state.episodes.filter(e => !episodeIds.has(e.id));
  state.insights = state.insights.filter(i => !insightIds.has(i.id));
  state.usages = state.usages.filter(u => !insightIds.has(u.insightId));
  for (const job of state.jobs) if (job.materialIds.some(id => ids.has(id))) {
    const wasStarted = Number.isFinite(job.startedAt);
    const active = ['queued', 'running'].includes(job.status);
    if (active) { job.status = 'cancelled'; job.reason = 'evidence-deleted'; job.endedAt = now; }
    job.evidenceRevoked = true; job.materialIds = job.materialIds.filter(id => !ids.has(id));
    if (wasStarted && active) for (const m of state.materials) if (job.materialIds.includes(m.id)) m.analysisHold = true;
  }
  for (const m of removed) if (!state.tombstones.some(t => t.sourceKey === m.sourceKey)) state.tombstones.push({ sourceKey: m.sourceKey, timestamp: m.timestamp, expiresAt: now + 90 * 86400000 });
  if (state.tombstones.length > 4096) {
    const overflow = state.tombstones.splice(0, state.tombstones.length - 4096);
    state.captureAfter = Math.max(state.captureAfter || 0, ...overflow.map(t => t.timestamp || now));
  }
  return { materials: removed.length, episodes: episodeIds.size, insights: insightIds.size };
}

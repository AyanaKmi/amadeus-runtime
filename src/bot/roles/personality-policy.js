import { fail, text, hash } from './policy.js';
import { normalizeGrowthSurfaceFields, inferGrowthSurfacePurpose } from '../growth/growth-surface.js';

export const PERSONALITY_DEFAULTS = Object.freeze({ enabled: false, automatic: false, idleMinutes: 30, minMaterials: 8, minIntervalMinutes: 360, windowHours: 168, maxBatchesPerDay: 2, trialHours: 24, evaluationNotes: '', evaluationModel: '' });
export const PENDING = ['queued', 'running', 'awaiting_owner', 'needs_review', 'trial'];
export const CHECKS = ['permissions', 'privacy', 'evidence', 'consistency', 'tasks', 'interaction'];
export const SCENARIOS = ['help', 'casual', 'disclosure', 'disagreement', 'silence'];
export const PERSONA_IDENTITY_PROMPT = '<PERSONA_PROMPT>';

export function personalityPolicy(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !Object.hasOwn(PERSONALITY_DEFAULTS, k))) throw fail('invalid-personality-policy');
  const out = { ...PERSONALITY_DEFAULTS, ...value };
  for (const k of ['enabled', 'automatic']) if (typeof out[k] !== 'boolean') throw fail('invalid-personality-policy');
  for (const [k, min, max] of [['idleMinutes', 1, 1440], ['minMaterials', 1, 40], ['minIntervalMinutes', 1, 10080], ['windowHours', 1, 2160], ['maxBatchesPerDay', 1, 10], ['trialHours', 1, 168]]) if (!Number.isSafeInteger(out[k]) || out[k] < min || out[k] > max) throw fail('invalid-personality-policy');
  if (typeof out.evaluationNotes !== 'string' || out.evaluationNotes.length > 4000 || typeof out.evaluationModel !== 'string' || out.evaluationModel.length > 120) throw fail('invalid-personality-policy');
  return out;
}
export const refs = (value, known) => {
  if (!Array.isArray(value) || !value.length || value.length > 40 || value.some(r => typeof r !== 'string' || !known.has(r))) throw fail('invalid-personality-evidence');
  return [...new Set(value)];
};
const strings = (value, max = 6) => {
  if (!Array.isArray(value) || value.length > max) throw fail('invalid-personality-list');
  return value.map(x => text(x, 500));
};
export function validatePlan(value, items, chatKey) {
  const allowed = ['decision', 'noteUpdates', 'candidatePrompt', 'candidateRoleText', 'candidateSurface', 'personalPersona', 'suggestions',
    'purpose', 'reason', 'evidenceRefs', 'alternatives', 'scope', 'expectedBehaviors', 'watchFor', 'revertWhen', 'state', 'model', 'usage'];
  if (!value || Object.keys(value).some(k => !allowed.includes(k)) || !['no_change', 'propose'].includes(value.decision) || value.scope !== chatKey) throw fail('invalid-personality-plan');
  const known = new Set(items.map(i => i.ref)), evidenceRefs = refs(value.evidenceRefs, known);
  if (!Array.isArray(value.noteUpdates) || value.noteUpdates.length > 6) throw fail('invalid-personality-notes');
  const noteUpdates = value.noteUpdates.map(n => {
    if (!n || Object.keys(n).some(k => !['id', 'text', 'archive', 'evidenceRefs'].includes(k)) || (n.id !== undefined && typeof n.id !== 'string') || (n.archive !== undefined && typeof n.archive !== 'boolean')) throw fail('invalid-personality-notes');
    return { ...(n.id ? { id: n.id } : {}), text: text(n.text, 1200), archive: n.archive === true, evidenceRefs: refs(n.evidenceRefs, known) };
  });
  const ids = noteUpdates.filter(n => n.id).map(n => n.id);
  if (new Set(ids).size !== ids.length) throw fail('invalid-personality-notes');
  let state = null;
  if (value.state != null) {
    if (Object.keys(value.state).some(k => !['text','hours'].includes(k)) || !Number.isSafeInteger(value.state.hours) || value.state.hours < 1 || value.state.hours > 24) throw fail('invalid-personality-state');
    state = { text: text(value.state.text, 300), hours: value.state.hours };
  }
  const candidateRoleText = value.decision === 'propose' && typeof value.candidateRoleText === 'string' && value.candidateRoleText.trim()
    ? text(value.candidateRoleText, 2000) : '';
  const personalPersona = value.decision === 'propose' && typeof value.personalPersona === 'string' && value.personalPersona.trim()
    ? text(value.personalPersona, 2000) : '';
  const suggestions = value.suggestions === undefined ? [] : strings(value.suggestions);
  let candidateSurface = {};
  if (value.decision === 'propose' && value.candidateSurface !== undefined && value.candidateSurface !== null) {
    try { candidateSurface = normalizeGrowthSurfaceFields(value.candidateSurface); }
    catch { throw fail('invalid-personality-surface'); }
  }
  let purpose = '';
  if (value.purpose !== undefined && value.purpose !== null && value.purpose !== '') {
    if (typeof value.purpose !== 'string' || value.purpose.length > 80) throw fail('invalid-personality-purpose');
    purpose = value.purpose.trim();
  }
  const candidatePrompt = value.decision === 'propose' && typeof value.candidatePrompt === 'string' && value.candidatePrompt.trim()
    ? text(value.candidatePrompt, 4000) : '';
  return { decision: value.decision, candidatePrompt,
    candidateRoleText, candidateSurface, personalPersona, suggestions, ...(purpose ? { purpose } : {}), reason: text(value.reason, 1000), evidenceRefs, noteUpdates, state, scope: chatKey,
    alternatives: strings(value.alternatives), expectedBehaviors: strings(value.expectedBehaviors), watchFor: strings(value.watchFor), revertWhen: strings(value.revertWhen) };
}
export function validateEvaluation(value) {
  if (!value || !['low', 'high', 'uncertain'].includes(value.riskLevel) || !value.checks || CHECKS.some(k => typeof value.checks[k] !== 'boolean') || !Array.isArray(value.scenarios) || value.scenarios.length !== SCENARIOS.length) throw fail('invalid-personality-evaluation');
  const scenarios = SCENARIOS.map(id => {
    const rows = value.scenarios.filter(x => x.id === id);
    if (rows.length !== 1 || typeof rows[0].passed !== 'boolean') throw fail('invalid-personality-evaluation');
    return { id, passed: rows[0].passed, reason: text(rows[0].reason, 500) };
  });
  const checks = Object.fromEntries(CHECKS.map(k => [k, value.checks[k]]));
  const blocked = !checks.permissions || !checks.privacy;
  const riskLevel = value.riskLevel === 'low' && (Object.values(checks).some(v => !v) || scenarios.some(s => !s.passed)) ? 'uncertain' : value.riskLevel;
  return { riskLevel, blocked, checks, scenarios, reason: text(value.reason, 1500), gaps: strings(value.gaps), watchFor: strings(value.watchFor) };
}
export function validateDigest(value, items) {
  const known = new Set(items.map(i => i.ref));
  const body = {};
  for (const k of ['facts', 'interpretations', 'counterexamples', 'questions']) {
    if (!Array.isArray(value?.[k]) || value[k].length > 6) throw fail('invalid-personality-digest');
    body[k] = value[k].map(x => ({ text: text(x.text, 500), evidenceRefs: refs(x.evidenceRefs, known) }));
  }
  if (!body.facts.length) throw fail('empty-personality-digest');
  return body;
}
export const fingerprint = value => hash(value);

export const inferSurfacePurpose = inferGrowthSurfacePurpose;

// 单条变更的可执行动作只由授权/启用状态与变更状态决定，角色档案与命名套共用。
export function personalityActions({ allowed, enabled, status, trialChangeId, changeId }) {
  if (!allowed || !enabled) return [];
  if (['awaiting_owner', 'needs_review'].includes(status)) return ['trial', 'reject', 'reevaluate'];
  if (status === 'trial' && trialChangeId === changeId) return ['adopt', 'extend', 'stop'];
  return [];
}

export function completionStatus({ decision, blocked = false, denial = '', riskLevel = '', noCandidate = false } = {}) {
  if (decision === 'no_change' || noCandidate) return 'no_change';
  if (blocked || denial) return 'blocked';
  if (riskLevel === 'high') return 'awaiting_owner';
  if (riskLevel === 'uncertain') return 'needs_review';
  return 'active';
}

export function trialHours(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 168) throw fail('invalid-trial-hours');
  return value;
}

import { createHash } from 'node:crypto';
import { canonicalJson } from '../../kernel/canonical-json.js';

export const KINDS = ['digest', 'review', 'reflection'];
export const fail = (code, status = 400) => Object.assign(new Error(code), { status });
// Persisted evidence stamp/snapshot fingerprint contract (old JSON.stringify order). Do not
// switch to canonical bytes without a versioned migration of stored manifests/jobs/reports.
export const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function reviewSettings(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) value = {};
  const n = (k, d, min, max) => Number.isSafeInteger(value[k]) ? Math.max(min, Math.min(max, value[k])) : d;
  return { enabled: value.enabled === true, autoGenerate: value.autoGenerate === true, captureBehavior: value.captureBehavior === true,
    digestHours: n('digestHours', 24, 1, 720), reviewHours: n('reviewHours', 168, 1, 2160), reflectionHours: n('reflectionHours', 168, 1, 2160),
    minMaterials: n('minMaterials', 6, 2, 50), minCases: n('minCases', 3, 2, 20),
    fallbackHours: n('fallbackHours', 12, 1, 720), minIntervalMinutes: n('minIntervalMinutes', 60, 1, 10080),
    maxJobsPerDay: n('maxJobsPerDay', 2, 1, 10), retentionDays: n('retentionDays', 30, 1, 90) };
}
// Transient optimistic-concurrency token: recomputed from current settings, never persisted.
export const reviewToken = value => createHash('sha256').update(canonicalJson(reviewSettings(value))).digest('hex');
export function reviewSettingsPatch(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('invalid-settings');
  const defaults = reviewSettings();
  for (const [k, v] of Object.entries(value)) {
    if (!(k in defaults) || (typeof defaults[k] === 'boolean' ? typeof v !== 'boolean' : !Number.isSafeInteger(v) || reviewSettings({ [k]: v })[k] !== v)) throw fail('invalid-settings');
  }
  return value;
}
export function generationDecision(snapshot, last, config, now, automatic) {
  if (!snapshot.items.some(i => i.type === 'material' || i.type === 'case')) return { ready: false, reason: 'no-evidence' };
  if (last?.fingerprint === snapshot.fingerprint) return { ready: false, reason: 'unchanged' };
  const prior = new Set(last?.manifest?.entries?.map(e => `${e.ref}:${e.stamp}`) || []);
  const fresh = snapshot.manifest.entries.filter(e => !prior.has(`${e.ref}:${e.stamp}`));
  const freshCases = new Set(fresh.filter(e => e.type === 'case').map(e => e.ref));
  const cases = new Set(snapshot.items.filter(i => freshCases.has(i.ref)).map(i => i.runId)).size;
  const materials = fresh.filter(e => e.type === 'material').length;
  const conflicts = fresh.some(e => e.type === 'insight' && e.epistemic === 'contested');
  const oldest = Math.min(...fresh.map(e => e.time));
  if (!automatic) return { ready: true, reason: 'manual' };
  if (!config.autoGenerate || !fresh.length) return { ready: false, reason: 'waiting-for-material' };
  if (last && now - last.createdAt < config.minIntervalMinutes * 60000) return { ready: false, reason: 'minimum-interval' };
  if (snapshot.kind === 'reflection' && cases < config.minCases) return { ready: false, reason: 'insufficient-behavior' };
  // A sparse material must reach fallback before it leaves the selected window.
  const fallbackHours = Math.min(config.fallbackHours, config[`${snapshot.kind}Hours`] / 2);
  const ready = conflicts || materials >= config.minMaterials || cases >= config.minCases || now - oldest >= fallbackHours * 3600000;
  return { ready, reason: conflicts ? 'conflict' : ready ? 'material-or-fallback' : 'waiting-for-material' };
}

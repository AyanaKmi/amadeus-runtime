// Pure growth decisions: retry hold, scope batch readiness, known-insight selection,
// insight target validation and projection reason precedence.
// Storage, transactions, consent checks and scheduling remain owned by GrowthService.

import { retryDecisionFromTimes } from '../job-retry.js';
import { invalid } from './schema.js';
import { batchVisible, provenanceKey, visibleInScope } from './provenance.js';

const HIDDEN_KNOWN_EPISTEMIC = ['rejected', 'revised', 'superseded'];

/** Failed/cancelled-after-start jobs hold the same material by 1h/4h/12h/24h backoff, then permanently. */
export function retryHold(jobs, now) {
  const failures = new Map();
  for (const j of jobs) {
    if (!(j.status === 'failed' || (j.status === 'cancelled' && Number.isFinite(j.startedAt))) || !Number.isFinite(j.endedAt)) continue;
    for (const mid of j.materialIds || []) {
      if (!failures.has(mid)) failures.set(mid, []);
      failures.get(mid).push(j.endedAt);
    }
  }
  return mid => retryDecisionFromTimes(failures.get(mid), now).held;
}

/** Group materials by provenance scope (same key = same batch) and keep groups ready for this trigger. */
export function readyMaterialGroups(materials, { automatic, reason, minMaterials, fallbackHours, now }) {
  const groups = new Map();
  for (const material of materials) {
    const key = provenanceKey(material);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(material);
  }
  return [...groups.values()]
    .sort((a, b) => (a[0]?.createdAt || 0) - (b[0]?.createdAt || 0))
    .filter(group => !automatic || reason === 'conflict' || group.length >= minMaterials
      || now - group[0].createdAt >= fallbackHours * 3600000);
}

/** Known insights visible to this batch, in stored order, bounded to 30. */
export function selectKnownInsights({ insights, chatKey, subjects, batchProvenance, allowed }) {
  return insights.filter(i => i.chatKey === chatKey && subjects.has(i.subjectId) && allowed(i)
    && batchVisible(i, batchProvenance) && !HIDDEN_KNOWN_EPISTEMIC.includes(i.epistemic))
    .slice(0, 30).map(i => ({ id: i.id, version: i.version, claim: i.claim, subjectId: i.subjectId, contexts: i.contexts }));
}

/** Validate all non-create targets before commit; any drift is a 409 version conflict. */
export function assertInsightChanges(changes, { insights, knownInsights, chatKey }) {
  for (const change of changes.filter(i => i.action !== 'create')) {
    const target = insights.find(i => i.id === change.targetId);
    const supplied = knownInsights.find(i => i.id === change.targetId);
    if (!target || !supplied || supplied.version !== change.expectedVersion || target.version !== change.expectedVersion
      || target.chatKey !== chatKey || target.subjectId !== change.subjectId
      || [...target.contexts].sort().join(',') !== [...change.contexts].sort().join(',')) throw invalid('insight-version-conflict', 409);
  }
}

/** Projection reason precedence: consent/source > scope > subject > access > epistemic > context > budget. */
export function projectionReason(insight, { allowed, readSet, subjects, scene, segmentLength = 0, selectedCount = 0, chars = 0, max = Infinity, maxChars = Infinity }) {
  if (!allowed) return 'consent-or-evidence-revoked';
  if (!visibleInScope(insight, readSet)) return 'scope-hidden';
  if (!subjects.has(insight.subjectId)) return 'subject-mismatch';
  if (insight.access !== 'active') return 'not-active';
  if (insight.epistemic !== 'supported') return 'not-supported';
  if (!insight.contexts.includes('any') && !insight.contexts.includes(scene)) return 'context-mismatch';
  if (selectedCount >= max || chars + segmentLength > maxChars) return 'budget';
  return null;
}

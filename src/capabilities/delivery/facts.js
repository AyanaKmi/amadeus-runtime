// Platform-neutral delivery fact aggregation core.
// Owns only pure aggregation over already-classified delivery facts; no transport,
// persistence, bot or channel imports. Tool/channel layers extract the facts.
import { normalizeDeliveryState, classifyPendingDeliveryItem, isConfirmedDeliveryPartStatus } from './states.js';
import { deliveryStateFromVisualPayload } from './states.js';
import { artifactDeliveryState } from './artifact-result.js';

export { normalizeDeliveryState, deliveryStateFromVisualPayload, artifactDeliveryState };

function sameScopeConfirmed(priorScope, confirmedScopes) {
  for (const scope of confirmedScopes) {
    if (!priorScope || !scope || priorScope.signature !== scope.signature) continue;
    if (!priorScope.hasParts && !scope.hasParts && scope.allConfirmed) return true;
    if (!priorScope.hasParts || !scope.hasParts) {
      if (scope.allConfirmed && priorScope.signature === scope.signature) return true;
      continue;
    }
    const covered = [...priorScope.parts.entries()].every(([part, status]) => {
      if (isConfirmedDeliveryPartStatus(status)) return true;
      return isConfirmedDeliveryPartStatus(scope.parts.get(part) ?? '');
    });
    if (covered) return true;
  }
  return false;
}

/**
 * Aggregate confirmed delivery facts of one run.
 * `calls` are already-parsed fact records: { name, state, unproven, identity, scope, artifact }.
 * `pendingDeliveries` are the existing visual/artifact pending projections.
 */
export function summarizeDeliveryFacts({
  calls = [],
  pendingDeliveries = [],
  finalReplyDisposition = null,
  sentCount = 0,
} = {}) {
  const counts = { sent: 0, deduped: 0, partial: 0, failed: 0, unknown: 0 };
  const pendingList = Array.isArray(pendingDeliveries) ? pendingDeliveries : [];
  const pendingCount = pendingList.length;
  const pendingUncertain = pendingCount > 0
    && pendingList.every(item => classifyPendingDeliveryItem(item).uncertain === true);
  const sourceCalls = Array.isArray(calls) ? calls : [];
  const sentCountValue = typeof sentCount === 'number' && Number.isFinite(sentCount) && sentCount > 0 ? sentCount : 0;
  // Unproven success-shaped tool calls (missing/unparsable non-error return) may be
  // reconciled only when authoritative session.sent has confirmed deliveries left
  // after accounting for explicitly confirmed calls. Otherwise they stay unknown.
  let workCalls = sourceCalls;
  const unprovenCalls = workCalls.filter(call => call.unproven);
  if (unprovenCalls.length && sentCountValue > 0) {
    const explicitConfirmed = workCalls
      .filter(call => !call.unproven && (call.state === 'sent' || call.state === 'deduped')).length;
    if (sentCountValue - explicitConfirmed >= unprovenCalls.length) {
      workCalls = sourceCalls.map(call => (call.unproven ? { ...call, state: 'sent', unproven: false } : call));
    }
  }
  let attempted = workCalls.length > 0;
  const objects = new Map();
  for (const call of workCalls) {
    if (call.name === 'send_visual' || call.name === 'artifact_deliver') {
      if (!objects.has(call.identity)) objects.set(call.identity, { kind: call.name, calls: [] });
      objects.get(call.identity).calls.push(call);
    } else {
      counts[call.state] += 1;
    }
  }
  for (const object of objects.values()) {
    const lastConfirmedIndex = (() => {
      for (let index = object.calls.length - 1; index >= 0; index -= 1) {
        if (object.calls[index].state === 'sent') return index;
      }
      return -1;
    })();
    const confirmedSeen = lastConfirmedIndex >= 0;
    let dedupedSeen = false;
    if (object.kind === 'send_visual') {
      for (let index = 0; index < object.calls.length; index += 1) {
        const call = object.calls[index];
        if (call.state === 'sent') continue;
        if (call.state === 'deduped') { dedupedSeen = true; continue; }
        // Only a *later* confirmation for this visual object can settle an earlier
        // incomplete fact, and only within the same/covered delivery scope.
        const laterScopes = object.calls.slice(index + 1)
          .filter(item => item.state === 'sent').map(item => item.scope);
        if (laterScopes.some(scope => sameScopeConfirmed(call.scope, [scope]))) continue;
        counts[call.state] += 1;
      }
      if (confirmedSeen) counts.sent += 1;
      else if (dedupedSeen) counts.deduped += 1;
      continue;
    }
    // Artifact identity is one whole-object delivery scope. A later confirmed
    // receipt for the same key settles earlier incomplete facts; an unresolved
    // attempt after the last confirmed receipt stays incomplete.
    for (let index = 0; index < object.calls.length; index += 1) {
      const call = object.calls[index];
      if (call.state === 'sent') continue;
      if (call.state === 'deduped') { dedupedSeen = true; continue; }
      if (index < lastConfirmedIndex) continue;
      counts[call.state] += 1;
    }
    if (confirmedSeen) counts.sent += 1;
    else if (dedupedSeen) counts.deduped += 1;
  }
  const finalState = normalizeDeliveryState(finalReplyDisposition?.state === 'delivered' ? null : finalReplyDisposition?.state);
  if (finalState === 'failed' || finalState === 'unknown') {
    attempted = true;
    counts[finalState] += 1;
  } else if (finalReplyDisposition?.state === 'delivered') {
    attempted = true;
  }
  const confirmedCount = Math.max(sentCountValue, counts.sent + counts.deduped);
  const incomplete = pendingCount > 0 || counts.partial > 0 || counts.failed > 0 || counts.unknown > 0;
  const unknownOnly = counts.unknown > 0 && counts.failed === 0 && counts.partial === 0 && pendingCount === 0;
  const state = incomplete
    ? (unknownOnly ? 'unknown'
      : (counts.failed > 0 && counts.unknown === 0 && counts.partial === 0 && pendingCount === 0 && confirmedCount === 0 ? 'failed'
        : (confirmedCount > 0 || counts.partial > 0 ? 'partial' : 'unknown')))
    : (sentCountValue > 0 || counts.sent > 0 ? 'sent' : (counts.deduped > 0 ? 'deduped' : 'none'));
  const uncertain = (pendingUncertain && counts.failed === 0 && counts.partial === 0)
    || (counts.unknown > 0 && pendingCount === 0 && counts.failed === 0 && counts.partial === 0);
  return {
    attempted,
    sentCount: sentCountValue,
    confirmedCount,
    pendingCount,
    incomplete,
    state,
    reasonCode: incomplete ? (uncertain ? 'delivery-uncertain' : 'delivery-incomplete') : null,
    counts,
  };
}

export function deliveryFinishReason(facts) {
  if (!facts?.incomplete) return null;
  if (facts.reasonCode === 'delivery-uncertain' || facts.state === 'unknown') return '发送结果未知，未确认送达';
  if (facts.state === 'failed') return '发送失败，未确认送达';
  if (facts.pendingCount > 0) return '仍有待交付内容未确认送达';
  return '部分消息未确认送达';
}

/**
 * Terminal Session status derived from confirmed delivery facts.
 * Normal silence stays noreply; attempted incomplete delivery stays partial
 * (and never becomes error, preserving the explicit Owner retry boundary).
 */
export function terminalDeliveryStatus({ session, facts, error = false } = {}) {
  const hasConfirmed = facts?.confirmedCount > 0
    || (Array.isArray(session?.sent) && session.sent.length > 0);
  if (error) return hasConfirmed ? 'partial' : 'error';
  if (facts?.incomplete) return (facts.attempted || hasConfirmed) ? 'partial' : 'noreply';
  if (hasConfirmed) return 'done';
  if (facts?.counts?.deduped > 0) return 'done';
  return 'noreply';
}

/**
 * Project delivery facts into the Session outcome fields shared by runner/turn-outcome.
 * Callers with collected tool facts pass them precomputed via `facts`.
 */
export function deliveryOutcomeProjection({
  session,
  pendingDeliveries = [],
  includeEmptyState = false,
  facts = null,
} = {}) {
  const pending = Array.isArray(pendingDeliveries) ? [...pendingDeliveries] : [];
  const sessionSent = Array.isArray(session?.sent) ? session.sent : [];
  const resolvedFacts = facts ?? summarizeDeliveryFacts({
    calls: [],
    pendingDeliveries: pending,
    finalReplyDisposition: session?.finalReplyDisposition ?? null,
    sentCount: sessionSent.length,
  });
  const confirmedSent = resolvedFacts.confirmedCount > 0 || sessionSent.length > 0;
  const attempted = resolvedFacts.attempted || confirmedSent || pending.length > 0;
  const fields = {
    sent: sessionSent.length,
    ...((attempted || includeEmptyState) ? { deliveryState: attempted ? resolvedFacts.state : 'none' } : {}),
    ...(resolvedFacts.reasonCode ? { reasonCode: resolvedFacts.reasonCode } : {}),
    ...(resolvedFacts.incomplete ? { finishReason: session?.finishReason || deliveryFinishReason(resolvedFacts) } : {}),
    ...(pending.length ? { pendingDeliveries: pending } : {}),
  };
  return {
    fields,
    facts: resolvedFacts,
    pendingDeliveries: pending,
    confirmedSent,
    attempted,
  };
}

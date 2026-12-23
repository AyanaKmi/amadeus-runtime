import { randomUUID } from 'node:crypto';
import { noteObservation } from '../../../observability/operation-context.js';

export function contextContribution(snapshot, providerId, slot, startedAt, { status, reasonCode, items = [], metadata }, observe) {
  const contribution = { runId: snapshot.runId, providerId, contributionId: randomUUID(),
    providerVersion: 1, slot, status, reasonCode, items, durationMs: Math.round(performance.now() - startedAt) };
  if (observe) {
    noteObservation('projection.source', {
      sourceKind: 'context-provider', moduleId: providerId, providerId, contributionId: contribution.contributionId,
      providerVersion: contribution.providerVersion, configRevision: snapshot.configRevision,
      outcome: status, reasonCode, durationMs: contribution.durationMs,
      messageCount: snapshot.messages.length, count: items.length, ...metadata
    });
  }
  return contribution;
}

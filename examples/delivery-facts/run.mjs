#!/usr/bin/env node
// Offline public consumption example for the platform-neutral delivery facts.
//
// Uses only synthetic delivery facts and explicit input records: no network,
// no storage, no real sender and no channel platform code.
// Run from the repository root: node examples/delivery-facts/run.mjs

import assert from 'node:assert/strict';
import {
  DELIVERY_OUTCOME_STATES,
  normalizeDeliveryState,
  normalizePartDeliveryState,
  deliveryStateFromVisualPayload,
  collectVisualDeliveryParts,
  classifyPendingDeliveryItem
} from '../../src/capabilities/delivery/states.js';
import {
  deliveryAttemptDisposition,
  isActiveDeliveryItemStatus,
  isTerminalDeliveryItemStatus
} from '../../src/capabilities/delivery/attempt-contract.js';
import {
  classifyArtifactDeliveryResult,
  artifactDeliveryState,
  DELIVERY_UNCERTAIN_ERROR
} from '../../src/capabilities/delivery/artifact-result.js';
import {
  isLedgerStatusResolvedDelivered,
  ledgerStatusBucket,
  isLedgerItemNewlyDelivered,
  summarizeLedgerOperations
} from '../../src/capabilities/delivery/ledger-view.js';
import {
  normalizeSendBatchResult,
  trustedDeliveryOutcome,
  outcomeFromError,
  isConfirmed,
  isDedupeConfirmed,
  isRetryableFailure,
  describeOutcome
} from '../../src/capabilities/delivery/outcome.js';
import {
  summarizeDeliveryFacts,
  deliveryFinishReason,
  terminalDeliveryStatus,
  deliveryOutcomeProjection
} from '../../src/capabilities/delivery/facts.js';

// 1. State vocabulary and pending/item projections.
assert.deepEqual(DELIVERY_OUTCOME_STATES, ['sent', 'deduped', 'partial', 'failed', 'unknown']);
assert.equal(normalizeDeliveryState('sent'), 'sent');
assert.equal(normalizeDeliveryState('looks-sent'), null);
assert.equal(normalizePartDeliveryState('already_sent'), 'sent');
assert.equal(normalizePartDeliveryState('unknown_or_failed'), 'unknown');
assert.equal(deliveryStateFromVisualPayload({ allConfirmed: false, results: [{ part: 'png:0', status: 'sent' }, { part: 'png:1', status: 'pending' }] }), 'partial');
assert.deepEqual(collectVisualDeliveryParts({ results: [{ part: 'png:0', status: 'sent' }], pending: [{ part: 'png:1', status: 'pending' }] }), [
  { part: 'png:0', status: 'sent' },
  { part: 'png:1', status: 'pending' }
]);
assert.deepEqual(classifyPendingDeliveryItem({ kind: 'visual', parts: [{ status: 'unknown' }] }), {
  kind: 'visual', state: 'unknown', uncertain: true
});

// 2. Attempt disposition and active/terminal item statuses.
assert.deepEqual(deliveryAttemptDisposition({ outcome: 'sent' }), { state: 'sent', block: 'already-sent' });
assert.deepEqual(deliveryAttemptDisposition({ outcome: 'unknown' }), { state: 'unknown', block: 'unknown-hold' });
assert.deepEqual(deliveryAttemptDisposition({ hasIntent: true, outcome: null }), { state: 'unknown', block: 'unknown-hold' });
assert.equal(isActiveDeliveryItemStatus('sending'), true);
assert.equal(isTerminalDeliveryItemStatus('sent'), true);

// 3. Artifact result classification and structured unknown.
const artifactOk = classifyArtifactDeliveryResult(JSON.stringify({ ok: true, artifactId: 'art-1' }));
assert.equal(artifactOk.ok, true);
const artifactPending = classifyArtifactDeliveryResult(JSON.stringify({ ok: false, error: 'not-found' }));
assert.equal(artifactPending.pending.reasonCode, 'delivery-incomplete');
assert.equal(artifactDeliveryState({ ok: false, error: DELIVERY_UNCERTAIN_ERROR }), 'unknown');

// 4. Ledger read-only projection.
assert.equal(isLedgerStatusResolvedDelivered('deduped'), true);
assert.equal(ledgerStatusBucket('unknown'), 'unknown');
assert.equal(isLedgerItemNewlyDelivered({ status: 'sent', attempts: [{ outcome: 'deduped' }] }), false);
assert.deepEqual(summarizeLedgerOperations([{ items: [{ status: 'sent' }, { status: 'unknown' }, { status: 'rejected' }] }]), {
  operations: 1, items: 3, sent: 1, failed: 1, unknown: 1, pending: 0, other: 0
});

// 5. Sender batch result normalization and failure classification.
const sentOutcome = trustedDeliveryOutcome(normalizeSendBatchResult({
  sent: [{ messageId: 'synthetic-1' }],
  failed: []
}));
assert.equal(sentOutcome.state, 'sent');
assert.equal(isConfirmed(sentOutcome), true);
assert.equal(describeOutcome(sentOutcome), 'sent(1 ids)');
const dedupedOutcome = trustedDeliveryOutcome(normalizeSendBatchResult({
  sent: [{ deduped: true, dedupeSource: 'confirmed', reason: 'local-dedupe-window' }]
}));
assert.equal(dedupedOutcome.state, 'deduped');
assert.equal(isDedupeConfirmed(dedupedOutcome), true);
const unconfirmedDedupe = trustedDeliveryOutcome(normalizeSendBatchResult({ sent: [{ deduped: true }] }));
assert.equal(unconfirmedDedupe.state, 'unknown');
assert.equal(unconfirmedDedupe.errorCode, 'DEDUPE_SOURCE_UNCONFIRMED');
const partialOutcome = trustedDeliveryOutcome(normalizeSendBatchResult({
  sent: [{ messageId: 'synthetic-2' }],
  failed: [{ reason: 'rejected before transport', phase: 'pre-send', code: 'SEND_INVALID_INPUT' }]
}));
assert.equal(partialOutcome.state, 'partial');
assert.equal(partialOutcome.confirmedPartCount, 1);
assert.equal(partialOutcome.failedPartCount, 1);
const rejected = outcomeFromError(Object.assign(new Error('platform rejected'), {
  code: 'SEND_REJECTED', deliveryPhase: 'transport-rejected'
}));
assert.equal(rejected.state, 'failed');
assert.equal(isRetryableFailure(rejected), false);
const throttled = outcomeFromError(Object.assign(new Error('rate limited'), {
  code: 'SEND_RATE_LIMITED', deliveryPhase: 'pre-send', retryable: true
}));
assert.equal(throttled.state, 'failed');
assert.equal(isRetryableFailure(throttled), true);
const uncertain = outcomeFromError(Object.assign(new Error('connection reset'), { code: 'SEND_TRANSPORT_UNKNOWN' }));
assert.equal(uncertain.state, 'unknown');
assert.equal(uncertain.retryable, false);

// 6. Run-level delivery fact aggregation and terminal projection.
const facts = summarizeDeliveryFacts({
  sentCount: 1,
  calls: [
    { name: 'send_message', state: 'sent', unproven: false, identity: 'call:1' },
    { name: 'send_message', state: 'unknown', unproven: false, identity: 'call:2' },
    { name: 'send_visual', state: 'deduped', unproven: false, identity: 'visual:1', scope: { signature: 'sig-1', parts: new Map([['png:0', 'already_sent']]), hasParts: true, allConfirmed: false } }
  ]
});
assert.equal(facts.attempted, true);
assert.equal(facts.counts.sent, 1);
assert.equal(facts.counts.unknown, 1);
assert.equal(facts.incomplete, true);
assert.equal(facts.state, 'unknown');
assert.equal(facts.reasonCode, 'delivery-uncertain');
assert.equal(deliveryFinishReason(facts), '发送结果未知，未确认送达');
assert.equal(terminalDeliveryStatus({ session: { sent: [{ type: 'text' }] }, facts }), 'partial');
const projection = deliveryOutcomeProjection({
  session: { sent: [{ type: 'text' }], finishReason: null },
  pendingDeliveries: [],
  includeEmptyState: true,
  facts
});
assert.equal(projection.fields.deliveryState, 'unknown');
assert.equal(projection.fields.reasonCode, 'delivery-uncertain');
assert.equal(projection.attempted, true);

console.log('DELIVERY FACTS CONSUMPTION PASSED');

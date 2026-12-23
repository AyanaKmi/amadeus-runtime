// MA-12-04-D focused checks: formal delivery facts are independently consumable
// (states, attempt contract, artifact result, ledger view, outcome, facts) with
// only synthetic facts and no sender/network/storage side effects.
import assert from 'node:assert/strict';
import {
  normalizeDeliveryState,
  classifyPendingDeliveryItem,
  deliveryStateFromVisualPayload,
  collectVisualDeliveryParts
} from '../src/capabilities/delivery/states.js';
import {
  deliveryAttemptDisposition,
  isActiveDeliveryItemStatus,
  isTerminalDeliveryItemStatus
} from '../src/capabilities/delivery/attempt-contract.js';
import {
  classifyArtifactDeliveryResult,
  artifactDeliveryState,
  DELIVERY_UNCERTAIN_ERROR
} from '../src/capabilities/delivery/artifact-result.js';
import {
  ledgerStatusBucket,
  isLedgerStatusResolvedDelivered,
  isLedgerItemNewlyDelivered,
  summarizeLedgerOperations
} from '../src/capabilities/delivery/ledger-view.js';
import {
  normalizeSendBatchResult,
  trustedDeliveryOutcome,
  outcomeFromError,
  isConfirmed,
  isDedupeConfirmed,
  isRetryableFailure
} from '../src/capabilities/delivery/outcome.js';
import {
  summarizeDeliveryFacts,
  deliveryFinishReason,
  terminalDeliveryStatus,
  deliveryOutcomeProjection
} from '../src/capabilities/delivery/facts.js';

let passed = 0;
const check = (name, fn) => { fn(); passed += 1; console.log(`PASS ${name}`); };

check('states and pending projections are pure and conservative', () => {
  assert.equal(normalizeDeliveryState('partial'), 'partial');
  assert.equal(normalizeDeliveryState('ok'), null);
  const visual = { allConfirmed: false, results: [{ part: 'png:0', status: 'sent' }, { part: 'png:1', status: 'pending' }] };
  assert.equal(deliveryStateFromVisualPayload(visual), 'partial');
  assert.deepEqual(collectVisualDeliveryParts(visual), [
    { part: 'png:0', status: 'sent' },
    { part: 'png:1', status: 'pending' }
  ]);
  assert.deepEqual(classifyPendingDeliveryItem({ kind: 'artifact', state: 'unknown' }), {
    kind: 'artifact', state: 'unknown', uncertain: true
  });
  assert.equal(classifyPendingDeliveryItem({ kind: 'visual', parts: [{ status: 'failed' }] }).state, 'failed');
});

check('attempt status and disposition protect unknown delivery', () => {
  assert.equal(isActiveDeliveryItemStatus('unknown'), true);
  assert.equal(isTerminalDeliveryItemStatus('deduped'), true);
  assert.deepEqual(deliveryAttemptDisposition({ outcome: 'deduped' }), { state: 'sent', block: 'already-sent' });
  assert.deepEqual(deliveryAttemptDisposition({ outcome: 'unknown' }), { state: 'unknown', block: 'unknown-hold' });
  assert.deepEqual(deliveryAttemptDisposition({ inFlight: true, outcome: 'sent' }), { state: 'sent', block: 'already-sent' });
  assert.deepEqual(deliveryAttemptDisposition({ inFlight: true, outcome: 'pending' }), { state: 'pending', block: 'in-flight' });
});

check('artifact result classification keeps uncertain errors unknown', () => {
  const ok = classifyArtifactDeliveryResult(JSON.stringify({ ok: true, artifactId: 'art-1' }));
  assert.equal(ok.ok, true);
  assert.equal(ok.canonicalKey, 'art-1');
  const uncertain = classifyArtifactDeliveryResult(JSON.stringify({ ok: false, error: 'delivery-uncertain' }));
  assert.equal(uncertain.pending.state, 'unknown');
  assert.equal(uncertain.pending.reasonCode, 'delivery-uncertain');
  const failed = classifyArtifactDeliveryResult(JSON.stringify({ ok: false, error: 'not-found' }));
  assert.equal(failed.pending.state, 'failed');
  assert.equal(artifactDeliveryState({ ok: false, error: DELIVERY_UNCERTAIN_ERROR }), 'unknown');
  assert.equal(classifyArtifactDeliveryResult('not-json'), null);
});

check('ledger read projection is read-only and dedupe-aware', () => {
  assert.equal(ledgerStatusBucket('rejected'), 'failed');
  assert.equal(ledgerStatusBucket('sending'), 'pending');
  assert.equal(isLedgerStatusResolvedDelivered('skipped'), true);
  assert.equal(isLedgerItemNewlyDelivered({ status: 'sent', detail: { deduped: true } }), false);
  assert.equal(isLedgerItemNewlyDelivered({ status: 'sent', attempts: [{ outcome: 'sent' }] }), true);
  assert.deepEqual(summarizeLedgerOperations([{ items: [{ status: 'sent' }, { status: 'unknown' }, { status: 'pending' }] }]), {
    operations: 1, items: 3, sent: 1, failed: 0, unknown: 1, pending: 1, other: 0
  });
});

check('outcome normalization preserves unknown/failed/dedupe boundaries', () => {
  const empty = trustedDeliveryOutcome({});
  assert.equal(empty.state, 'unknown');
  assert.equal(empty.reason, 'empty-result');
  const deduped = trustedDeliveryOutcome(normalizeSendBatchResult({
    sent: [{ deduped: true, dedupeSource: 'confirmed', reason: 'synthetic-dedupe' }]
  }));
  assert.equal(deduped.state, 'deduped');
  assert.equal(isDedupeConfirmed(deduped), true);
  const unconfirmed = trustedDeliveryOutcome(normalizeSendBatchResult({ sent: [{ deduped: true }] }));
  assert.equal(unconfirmed.state, 'unknown');
  assert.equal(unconfirmed.errorCode, 'DEDUPE_SOURCE_UNCONFIRMED');
  const partial = trustedDeliveryOutcome(normalizeSendBatchResult({
    sent: [{ messageId: 'synthetic-1' }],
    failed: [{ reason: 'blocked before transport', phase: 'pre-send', code: 'SEND_BLOCKED' }]
  }));
  assert.equal(partial.state, 'partial');
  assert.equal(partial.confirmedPartCount, 1);
  assert.equal(partial.failedPartCount, 1);
  const rejected = outcomeFromError(Object.assign(new Error('rejected'), { code: 'SEND_REJECTED', deliveryPhase: 'transport-rejected' }));
  assert.equal(rejected.state, 'failed');
  assert.equal(isConfirmed(rejected), false);
  assert.equal(isRetryableFailure(rejected), false);
  const retryable = outcomeFromError(Object.assign(new Error('rate limited'), { code: 'SEND_RATE_LIMITED', deliveryPhase: 'pre-send', retryable: true }));
  assert.equal(isRetryableFailure(retryable), true);
  const transport = outcomeFromError(Object.assign(new Error('reset'), { code: 'SEND_TRANSPORT_UNKNOWN' }));
  assert.equal(transport.state, 'unknown');
});

check('delivery facts aggregate calls and project terminal status', () => {
  const facts = summarizeDeliveryFacts({
    sentCount: 1,
    calls: [
      { name: 'send_message', state: 'sent', unproven: false, identity: 'call:1' },
      { name: 'send_message', state: 'unknown', unproven: false, identity: 'call:2' }
    ]
  });
  assert.equal(facts.state, 'unknown');
  assert.equal(facts.reasonCode, 'delivery-uncertain');
  assert.equal(facts.incomplete, true);
  assert.equal(facts.counts.sent, 1);
  assert.equal(facts.counts.unknown, 1);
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
  assert.equal(projection.fields.finishReason, '发送结果未知，未确认送达');
});

console.log(`ma12-04-d delivery consumption: ${passed} checks passed`);

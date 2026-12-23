#!/usr/bin/env node
// Verify that the public rules demo fixtures match the exported pure rule
// modules. Synthetic inputs only; no storage, host, network or real sender.
//
// Usage (from the public repository root or showcase/console):
//   npm --prefix showcase/console run verify:rules
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  evaluateChange,
  evaluateRules,
  decideEligibility,
} from '../../../src/subscriptions/rules.js';
import {
  validateTaskEvent,
  decideTaskTransition,
  formatTaskNotification,
  notificationPermitted,
  createQueryPolicy,
} from '../../../src/tasks/rules.js';
import {
  normalizeSendBatchResult,
  trustedDeliveryOutcome,
  outcomeFromError,
  summarizeLedgerOperations,
} from '../../../src/capabilities/delivery/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  fs.readFileSync(path.resolve(here, '../src/data/rulesDemoFixtures.json'), 'utf8'),
);

function caseValues(tabId, caseId) {
  const tab = fixture.tabs.find((item) => item.id === tabId);
  assert.ok(tab, `missing tab ${tabId}`);
  const item = tab.cases.find((entry) => entry.id === caseId);
  assert.ok(item, `missing case ${tabId}/${caseId}`);
  return item.steps.map((step) => step.value);
}

function expectCase(tabId, caseId, actualValues) {
  assert.deepEqual(actualValues, caseValues(tabId, caseId), `${tabId}/${caseId} fixture mismatch`);
}

const block = (text) => ({
  identity: 'item-1',
  anchorPath: 'item-1',
  role: 'content',
  text,
  contentHash: `hash:${text}`,
});

// ── Subscription rules ───────────────────────────────────────────────────
const displayOnly = evaluateChange({
  previousBlocks: [block('3小时前 示例正文')],
  currentBlocks: [block('2小时前 示例正文')],
});
expectCase('subscription', 'display-time', [
  `type: ${displayOnly.verdict.type} · reason: ${displayOnly.verdict.reason}`,
  `${displayOnly.diff.modified.length} 项`,
]);

const blocked = evaluateRules({
  text: '广告 新版本发布',
  policy: {
    rules: [
      { type: 'block', pattern: '广告' },
      { type: 'boost', pattern: '发布', weight: 25 },
    ],
    minScore: 20,
  },
});
expectCase('subscription', 'blocked-rules', [
  String(blocked.blocked),
  `${blocked.score} · ${blocked.matched.map((rule) => `${rule.type}:${rule.pattern}`).join(' / ')}`,
]);

const eligibility = decideEligibility({
  subscription: {
    id: 'sub-neutral-1',
    enabled: true,
    scope: { kind: 'owner' },
    config: {
      schedule: { intervalSec: 1800, timezone: 'UTC' },
      notify: { mode: 'immediate' },
      policy: { minPriority: 0 },
      processing: { rules: false, aiReview: false, aiSummary: false },
    },
  },
  delivery: { enabled: true },
  event: { type: 'CONTENT_BLOCK_MODIFIED' },
  processing: { rules: true, aiReview: false, aiSummary: false },
  classification: { eventClass: 'content' },
  score: 25,
});
expectCase('subscription', 'eligibility', [
  `eligible: ${eligibility.eligible} · code: ${eligibility.code}`,
  eligibility.modelMode,
  eligibility.notify,
]);

// ── Task rules ──────────────────────────────────────────────────────────
const started = validateTaskEvent({
  version: 1,
  event: 'task.started',
  taskId: 'synthetic-task-1',
  source: 'codex',
  title: 'Codex: Synthetic task',
  status: 'started',
  timestamp: '2026-12-22T09:00:00.000Z',
});
const completed = validateTaskEvent({
  version: 1,
  event: 'task.completed',
  taskId: 'synthetic-task-1',
  source: 'codex',
  title: 'Codex: Synthetic task',
  status: 'completed',
  timestamp: '2026-12-22T09:01:05.000Z',
  startedAt: '2026-12-22T09:00:00.000Z',
  finishedAt: '2026-12-22T09:01:05.000Z',
  resultSummary: 'Synthetic task finished and recorded a bounded summary.',
});
const accepted = decideTaskTransition({ task: started }, completed, { controlled: true });
const duplicated = decideTaskTransition({ task: completed }, completed, { controlled: true });
const brief = formatTaskNotification(completed);
expectCase('task', 'duplicate-event', [
  accepted.action,
  `${duplicated.action} · status=${duplicated.status}`,
  brief.includes('Codex') && brief.includes('Synthetic task') && brief.includes('Synthetic task finished')
    ? '包含 Codex / Synthetic task / 结果摘要'
    : `unexpected notification: ${brief}`,
]);

expectCase('task', 'notification-setting', [
  String(notificationPermitted(completed)),
  String(notificationPermitted(completed, { enabled: false })),
]);

const memberActor = {
  platform: 'example',
  kind: 'private',
  chatKey: 'private:10001',
  chatId: '10001',
  senderId: '10001',
};
const memberPolicy = createQueryPolicy(
  { ownerId: '90001', allow: { private: ['10001'] }, deny: { private: [] } },
  memberActor,
);
expectCase('task', 'member-query-policy', [
  `${memberPolicy.canQuery} / ${memberPolicy.isOwner}`,
  String(memberPolicy.canReadTask({ requesterQQ: '10001' })),
  String(memberPolicy.canReadTask({ requesterQQ: '20002' })),
]);

const closedPolicy = createQueryPolicy(
  { ownerId: '90001', allow: { private: [] }, deny: { private: [] } },
  memberActor,
);
const localActorPolicy = createQueryPolicy(
  { ownerId: '90001', allow: { private: [] }, allowAllWhenEmpty: true },
  {
    platform: 'local',
    kind: 'private',
    chatKey: 'private:local_10001',
    chatId: '10001',
    senderId: '10001',
  },
);
expectCase('task', 'closed-policy', [
  String(closedPolicy.canQuery),
  localActorPolicy.senderQQ === '' ? "''（空）" : localActorPolicy.senderQQ,
  String(localActorPolicy.canQuery),
]);

// ── Delivery facts ──────────────────────────────────────────────────────
const partial = trustedDeliveryOutcome(
  normalizeSendBatchResult({
    sent: [{ messageId: 'synthetic-2' }],
    failed: [{ reason: 'rejected before transport', phase: 'pre-send', code: 'SEND_INVALID_INPUT' }],
  }),
);
expectCase('delivery', 'partial-batch', [
  partial.state,
  `${partial.confirmedPartCount} / ${partial.failedPartCount}`,
  String(partial.retryable),
  partial.errorCode,
]);

const dedupe = trustedDeliveryOutcome(
  normalizeSendBatchResult({ sent: [{ deduped: true }] }),
);
expectCase('delivery', 'unconfirmed-dedupe', [
  dedupe.state,
  dedupe.errorCode,
  String(dedupe.retryable),
]);

const transportUnknown = outcomeFromError(
  Object.assign(new Error('connection reset'), { code: 'SEND_TRANSPORT_UNKNOWN' }),
);
const rateLimited = outcomeFromError(
  Object.assign(new Error('rate limited'), {
    code: 'SEND_RATE_LIMITED',
    deliveryPhase: 'pre-send',
    retryable: true,
  }),
);
expectCase('delivery', 'unknown-vs-retryable', [
  `state: ${transportUnknown.state} · retryable: ${transportUnknown.retryable}`,
  `state: ${rateLimited.state} · retryable: ${rateLimited.retryable}`,
]);

const ledger = summarizeLedgerOperations([
  { items: [{ status: 'sent' }, { status: 'unknown' }, { status: 'rejected' }] },
]);
expectCase('delivery', 'ledger-summary', [
  `${ledger.operations} / ${ledger.items}`,
  `${ledger.sent} / ${ledger.failed} / ${ledger.unknown}`,
  String(ledger.pending),
]);

console.log(
  `RULES DEMO FIXTURE OK: tabs=${fixture.tabs.length} cases=${fixture.tabs.reduce((sum, tab) => sum + tab.cases.length, 0)}`,
);

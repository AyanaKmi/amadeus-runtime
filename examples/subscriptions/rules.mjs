#!/usr/bin/env node
// Offline public consumption example for the extracted subscription rules.
//
// Uses only synthetic blocks, explicit timestamps and neutral target keys.
// No network, no SQLite, no platform account, no real sender.
// Run from the repository root: node examples/subscriptions/rules.mjs

import assert from 'node:assert/strict';
import { semanticTextOf, splitDisplayTimePrefix } from '../../src/subscriptions/text-normalize.js';
import { evaluateChange, dedupeKey, isTimeOnlyChange } from '../../src/subscriptions/detect.js';
import { classifyEvent, isStructural, EVENT_CLASS } from '../../src/subscriptions/classify.js';
import { evaluateRules, normalizeProcessing, processingOf, modelModeOf } from '../../src/subscriptions/processing.js';
import { decideEligibility, resolveModelMode, decisionRecord } from '../../src/subscriptions/eligibility.js';
import { deriveHealth, sourceHealthOf, SOURCE_HEALTH } from '../../src/subscriptions/health.js';
import { baselineInterval, intervalFor, nextAt, MAX_INTERVAL } from '../../src/subscriptions/schedule-policy.js';
import { canStart, nextDelayMs, scanDue, startupSpread, sourceHosts } from '../../src/subscriptions/scheduler-plan.js';
import { parseClock, inWindow } from '../../src/subscriptions/time-plan.js';
import { decideAccess, subscriptionRole, normalizeGroupMemberRole, ACCESS_CODE } from '../../src/subscriptions/access.js';
import { decideVisibility, VISIBILITY_CODE } from '../../src/subscriptions/visibility.js';

const MINUTE_MS = 60_000;
const T0 = '2026-12-22T09:00:00.000Z';
const t0 = Date.parse(T0);

// 1. Display-time prefix changes never create a business event.
const block = text => ({ identity: 'item-1', anchorPath: 'item-1', role: 'content', text, contentHash: `hash:${text}` });
const display = splitDisplayTimePrefix('3小时前 示例正文');
assert.deepEqual(display, { displayText: '3小时前', contentText: '示例正文' });
assert.equal(semanticTextOf({ text: '3小时前 示例正文' }), '示例正文');
assert.equal(isTimeOnlyChange({ old: '3小时前 示例正文', new: '2小时前 示例正文' }), true);
const displayOnly = evaluateChange({
  previousBlocks: [block('3小时前 示例正文')],
  currentBlocks: [block('2小时前 示例正文')]
});
assert.equal(displayOnly.diff.modified.length, 0);
assert.equal(displayOnly.diff.suppressed.length, 1);
assert.equal(displayOnly.diff.suppressed[0].reason, 'display-time-only');
assert.equal(displayOnly.verdict.type, null);
assert.equal(displayOnly.verdict.reason, 'no-change');

// 2. Real content changes produce the formal event type; first run is baseline only.
const realChange = evaluateChange({
  previousBlocks: [block('3小时前 示例正文')],
  currentBlocks: [block('2小时前 更新后的正文')]
});
assert.equal(realChange.diff.modified.length, 1);
assert.equal(realChange.verdict.type, 'CONTENT_BLOCK_MODIFIED');
const baseline = evaluateChange({ previousBlocks: [], currentBlocks: [block('示例正文')], firstRun: true });
assert.equal(baseline.verdict.type, null);
assert.equal(baseline.verdict.reason, 'baseline');

// 3. Dedupe keys are deterministic for the same semantic change identity.
const keyArgs = { subscriptionId: 'sub-neutral-1', sourceId: 'src-1', type: 'CONTENT_BLOCK_MODIFIED', anchorHint: 'item-1', snapshotId: 'snap-1' };
assert.equal(dedupeKey(keyArgs), dedupeKey({ ...keyArgs }));
assert.notEqual(dedupeKey(keyArgs), dedupeKey({ ...keyArgs, type: 'CONTENT_BLOCK_ADDED' }));
assert.notEqual(dedupeKey(keyArgs), dedupeKey({ ...keyArgs, snapshotId: 'snap-2' }));

// 4. Event classification and rule-based scoring.
assert.equal(classifyEvent({ type: 'STATE_FLIPPED', producer: 'live-status-edge' }).eventClass, EVENT_CLASS.STRUCTURAL);
assert.equal(isStructural({ type: 'STATE_FLIPPED', producer: 'live-status-edge' }), true);
assert.equal(classifyEvent({ type: 'CONTENT_BLOCK_MODIFIED' }).eventClass, EVENT_CLASS.CONTENT);
const scored = evaluateRules({ text: '新版本发布', policy: { rules: [{ type: 'boost', pattern: '发布', weight: 25 }], minScore: 20 } });
assert.equal(scored.score, 25);
assert.equal(scored.blocked, false);
const blocked = evaluateRules({ text: '广告 新版本发布', policy: { rules: [{ type: 'block', pattern: '广告' }] } });
assert.equal(blocked.blocked, true);
assert.deepEqual(normalizeProcessing({ rules: true, aiReview: false, aiSummary: true }), { rules: true, aiReview: false, aiSummary: true });
assert.deepEqual(processingOf({}, { structural: true }), { rules: false, aiReview: false, aiSummary: false });
assert.equal(modelModeOf({ aiReview: false, aiSummary: false }), 'none');
assert.equal(modelModeOf({ aiReview: true }), 'gate');
assert.equal(modelModeOf({ aiReview: false, aiSummary: true }), 'enrich');

// 5. Notification eligibility (disabled subscription / delivery / type filters).
const subscription = {
  id: 'sub-neutral-1',
  enabled: true,
  scope: { kind: 'owner' },
  config: {
    schedule: { intervalSec: 1800, timezone: 'UTC' },
    notify: { mode: 'immediate' },
    policy: { minPriority: 0 },
    processing: { rules: false, aiReview: false, aiSummary: false }
  }
};
const deliveryConfig = { enabled: true, types: ['CONTENT_BLOCK_ADDED', 'CONTENT_BLOCK_MODIFIED'] };
const analysisConfig = { enabled: false };
assert.equal(decideEligibility({
  event: { type: 'CONTENT_BLOCK_MODIFIED', text: '更新后的正文' },
  subscription, deliveryConfig, analysisConfig
}).code, 'NOTIFY_OK');
assert.equal(decideEligibility({
  event: { type: 'CONTENT_BLOCK_MODIFIED' },
  subscription: { ...subscription, enabled: false }, deliveryConfig, analysisConfig
}).code, 'SUBSCRIPTION_DISABLED');
assert.equal(decideEligibility({
  event: { type: 'CONTENT_BLOCK_MODIFIED' },
  subscription, deliveryConfig: { ...deliveryConfig, enabled: false }, analysisConfig
}).code, 'DELIVERY_DISABLED');
assert.equal(decideEligibility({
  event: { type: 'CONTENT_BLOCK_MODIFIED' },
  subscription, deliveryConfig: { enabled: true, types: ['CONTENT_BLOCK_ADDED'] }, analysisConfig
}).code, 'TYPE_NOT_ENABLED');
assert.equal(resolveModelMode({ subscriptionConfig: subscription.config, analysisConfig }).mode, 'none');
const record = decisionRecord({
  stage: 'reserve',
  decision: decideEligibility({ event: { type: 'CONTENT_BLOCK_MODIFIED' }, subscription, deliveryConfig, analysisConfig }),
  now: new Date(T0)
});
assert.equal(record.code, 'NOTIFY_OK');
assert.equal(record.at, T0);

// 6. Source health: a quarantined source degrades health; age past the window is stale.
assert.equal(sourceHealthOf({ healthState: 'quarantined' }), SOURCE_HEALTH.DEGRADED);
assert.equal(sourceHealthOf({}), SOURCE_HEALTH.UNKNOWN);
const degraded = deriveHealth({
  subscription: { id: 'sub-neutral-1', enabled: true, lastCheckAt: T0, lastSuccessAt: '2026-12-22T08:59:00.000Z', config: subscription.config },
  sources: [
    { sourceId: 'src-1', adapter: 'synthetic', healthState: 'healthy', lastOkAt: '2026-12-22T08:59:00.000Z', fetchCount: 3, notModifiedCount: 1 },
    { sourceId: 'src-2', adapter: 'synthetic', healthState: 'quarantined', quarantineReason: 'http-404', lastOkAt: '2026-12-22T08:00:00.000Z', fetchCount: 2 }
  ],
  now: new Date(T0)
});
assert.equal(degraded.health, SOURCE_HEALTH.DEGRADED);
assert.equal(degraded.state, 'degraded');
assert.deepEqual(degraded.sources.filter(source => source.health === 'degraded').map(source => source.sourceId), ['src-2']);
const healthy = deriveHealth({
  subscription: { id: 'sub-neutral-1', enabled: true, lastCheckAt: T0, lastSuccessAt: '2026-12-22T08:59:00.000Z', config: subscription.config },
  sources: [{ sourceId: 'src-1', adapter: 'synthetic', healthState: 'healthy', lastOkAt: '2026-12-22T08:59:00.000Z', fetchCount: 1 }],
  now: new Date(T0)
});
assert.equal(healthy.health, SOURCE_HEALTH.HEALTHY);

// 7. Scheduling: explicit window, exponential backoff and deterministic delay.
const windowed = { config: { schedule: { intervalSec: 900, timezone: 'UTC', windows: [{ from: '09:00', to: '10:00', intervalSec: 120 }] } } };
assert.equal(baselineInterval(windowed, Date.parse('2026-12-22T09:30:00.000Z')), 120);
assert.equal(baselineInterval(windowed, Date.parse('2026-12-22T11:00:00.000Z')), 900);
assert.equal(intervalFor({ config: subscription.config, consecutiveFailures: 0 }, t0), 1800);
assert.equal(intervalFor({ config: subscription.config, consecutiveFailures: 2 }, t0), 7200);
assert.equal(intervalFor({ config: subscription.config, consecutiveFailures: 6 }, t0), MAX_INTERVAL);
assert.equal(nextAt({ config: subscription.config, consecutiveFailures: 0 }, t0, 0), '2026-12-22T09:30:00.000Z');
assert.equal(parseClock('09:30'), 570);
assert.equal(inWindow({ window: { from: '09:00', to: '10:00', timezone: 'UTC' }, now: new Date('2026-12-22T09:30:00.000Z') }).inside, true);
assert.equal(inWindow({ window: { from: '09:00', to: '10:00', timezone: 'UTC' }, now: new Date('2026-12-22T10:00:00.000Z') }).inside, false);

// 8. Scheduler eligibility, host serialization and scan paging.
assert.deepEqual([...sourceHosts({ adapter: 'rss', url: 'https://example.invalid/feed.xml' })], ['example.invalid']);
assert.equal(canStart({ id: 'sub-neutral-1', hosts: new Set(['example.invalid']) }, {
  inFlight: new Set(), busyHosts: new Set()
}), true);
assert.equal(canStart({ id: 'sub-neutral-1', hosts: new Set(['example.invalid']) }, {
  inFlight: new Set(), busyHosts: new Set(['example.invalid'])
}), false);
assert.equal(nextDelayMs({ nextDueAt: '2026-12-22T09:00:10.000Z', nowMs: t0 }), 10010);
const spread = startupSpread([{ id: 'a' }, { id: 'b' }], t0);
assert.equal(spread.length, 2);
assert.ok(Date.parse(spread[0].spreadAt) > t0 && Date.parse(spread[1].spreadAt) > t0);
const due = [
  { id: 'a', nextCheckAt: '2026-12-22T08:59:00.000Z' },
  { id: 'b', nextCheckAt: '2026-12-22T08:59:30.000Z' }
];
const scan = scanDue({
  fetchDue: (limit, cursor) => (cursor ? [] : due.slice(0, limit)),
  tryStart: subscriptionItem => subscriptionItem.id === 'a',
  concurrency: 1,
  active: 0,
  scanCursor: null,
  scanBudget: 10,
  pageSize: 10
});
assert.equal(scan.started, 1);
assert.equal(scan.slots, 1);
assert.equal(scan.scanCursor, null);

// 9. Access and visibility fail closed with neutral target keys.
const sub = { id: 'sub-neutral-1', scope: { kind: 'group', id: 'target-1' }, actorId: 'actor-1' };
assert.equal(subscriptionRole({ caller: { owner: true }, subscription: sub }).role, 'owner');
assert.equal(subscriptionRole({ caller: { scope: { kind: 'group', id: 'target-1' }, actor: 'actor-1' }, subscription: sub }).role, 'creator');
assert.equal(normalizeGroupMemberRole('ADMIN'), 'admin');
assert.equal(isStructural({ type: 'STATE_FLIPPED', producer: 'live-status-edge' }), true);
const acl = { id: 'acl-1', personId: 'person-1', resourceKind: 'subscription', resourceId: 'sub-neutral-1', actions: ['pause'], state: 'active' };
assert.deepEqual(decideAccess({ principal: { personId: 'person-1' }, subscription: sub, acls: [acl], action: 'pause' }), {
  allowed: true, code: ACCESS_CODE.OK, aclId: 'acl-1'
});
assert.deepEqual(decideAccess({ principal: { personId: 'person-2' }, subscription: sub, acls: [acl], action: 'pause' }), {
  allowed: false, code: ACCESS_CODE.NO_ACL, aclId: null
});
assert.equal(decideAccess({ principal: { personId: 'person-1' }, subscription: sub, acls: [acl], action: 'cancel' }).allowed, false);
const groupCaller = { scope: { kind: 'group', id: 'target-1' } };
const subjectPairs = [{ subscriptionId: sub.id, subjectId: 'subject-1' }];
const confirmedActor = {
  platform: 'example', personId: 'person-1',
  personSubjects: [{ subjectId: 'subject-1', state: 'confirmed', relation: 'owns' }]
};
const platformActor = { platform: 'example', personId: 'person-1' };
assert.equal(decideVisibility({ caller: { owner: true }, actor: platformActor, subscription: sub }).code, VISIBILITY_CODE.OWNER);
assert.equal(decideVisibility({ caller: { scope: { kind: 'group', id: 'other' } }, actor: platformActor, subscription: sub }).visible, false);
// 缺失/无效平台主体在开关、Owner、管理员与本人等放行分支之前拒绝；有效平台主体即使 Person 未解析仍可走结构性分支。
for (const caller of [groupCaller, { owner: true }, { scope: { kind: 'personal', id: 'target-1' } }]) {
  for (const enabled of [true, false]) {
    const missing = decideVisibility({ enabled, caller, memberRole: 'admin', subscription: sub });
    assert.equal(missing.visible, false);
    assert.equal(missing.code, VISIBILITY_CODE.UNSUPPORTED_ACTOR);
  }
}
assert.equal(decideVisibility({
  enabled: true, caller: groupCaller, actor: { platform: 'example', personId: '' }, memberRole: 'admin', subscription: sub
}).code, VISIBILITY_CODE.GROUP_ADMIN);
for (const actor of [
  { ...confirmedActor, platform: 'other' },
  { ...confirmedActor, namespace: 'connection' },
  { ...confirmedActor, connectionId: 'conn-1' },
  { personId: 'person-1', personSubjects: confirmedActor.personSubjects }
]) {
  for (const caller of [groupCaller, { owner: true, scope: { kind: 'owner', id: '' } }]) {
    for (const enabled of [true, false]) {
      const decision = decideVisibility({
        enabled, caller, actor, subjectPairs, acls: [acl], memberRole: 'admin', subscription: sub
      });
      assert.equal(decision.visible, false);
      assert.equal(decision.code, VISIBILITY_CODE.UNSUPPORTED_ACTOR);
    }
  }
}
assert.equal(decideVisibility({ caller: groupCaller, actor: { platform: 'example', personId: '' }, subscription: sub }).code, VISIBILITY_CODE.PERSON_UNRESOLVED);
assert.equal(decideVisibility({ caller: groupCaller, actor: { platform: 'example', personId: 'person-1' }, subscription: sub }).code, VISIBILITY_CODE.NOT_RELATED);
assert.equal(decideVisibility({ caller: groupCaller, actor: confirmedActor, subjectPairs, subscription: sub }).code, VISIBILITY_CODE.SUBJECT_LINK);
assert.equal(decideVisibility({ caller: groupCaller, actor: { platform: 'example', personId: 'person-1' }, acls: [acl], subscription: sub }).code, VISIBILITY_CODE.ACL);

console.log('SUBSCRIPTION RULES CONSUMPTION PASSED');

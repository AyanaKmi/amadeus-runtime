// MA-12-04-D focused checks: extracted subscription business rules are directly
// importable with synthetic blocks, explicit timestamps and neutral target keys.
// No network, no SQLite, no real platform account and no sender.
import assert from 'node:assert/strict';
import { semanticTextOf } from '../src/subscriptions/text-normalize.js';
import { evaluateChange, dedupeKey, isChurnChange, isTimeOnlyChange } from '../src/subscriptions/detect.js';
import { classifyEvent, isStructural } from '../src/subscriptions/classify.js';
import { evaluateRules, processingOf, modelModeOf } from '../src/subscriptions/processing.js';
import { decideEligibility, resolveNotifyTypes, notifyKindFor } from '../src/subscriptions/eligibility.js';
import { deriveHealth, sourceHealthOf, SOURCE_HEALTH, linkageOf, LINKAGE } from '../src/subscriptions/health.js';
import { baselineInterval, intervalFor, nextAt, MAX_INTERVAL } from '../src/subscriptions/schedule-policy.js';
import { canStart, nextDelayMs, scanDue, sourceHosts } from '../src/subscriptions/scheduler-plan.js';
import { inWindow, parseClock, ageSeconds } from '../src/subscriptions/time-plan.js';
import { decideAccess, subscriptionRole, structuralOwner, ACCESS_CODE } from '../src/subscriptions/access.js';
import { decideVisibility, VISIBILITY_CODE } from '../src/subscriptions/visibility.js';

let passed = 0;
const check = (name, fn) => { fn(); passed += 1; console.log(`PASS ${name}`); };
const T = '2026-12-22T09:00:00.000Z';
const T_MS = Date.parse(T);
const block = (text, extra = {}) => ({ identity: 'item-1', anchorPath: 'item-1', text, contentHash: `hash:${text}`, ...extra });

check('display-time-only changes are suppressed; real changes produce events', () => {
  assert.equal(semanticTextOf({ text: '3小时前 示例正文' }), '示例正文');
  assert.equal(isTimeOnlyChange({ old: '3小时前 示例正文', new: '2小时前 示例正文' }), true);
  const onlyTime = evaluateChange({
    previousBlocks: [block('3小时前 示例正文')],
    currentBlocks: [block('2小时前 示例正文')]
  });
  assert.equal(onlyTime.diff.modified.length, 0);
  assert.equal(onlyTime.diff.suppressed[0].reason, 'display-time-only');
  assert.equal(onlyTime.verdict.type, null);

  const changed = evaluateChange({
    previousBlocks: [block('3小时前 示例正文')],
    currentBlocks: [block('2小时前 更新后的正文')]
  });
  assert.equal(changed.diff.modified.length, 1);
  assert.equal(changed.verdict.type, 'CONTENT_BLOCK_MODIFIED');
  assert.equal(evaluateChange({ previousBlocks: [], currentBlocks: [block('示例正文')], firstRun: true }).verdict.type, null);
  assert.equal(isChurnChange({ old: '短标题', new: '这是一段明显更长的正文内容，用来模拟源站重排导致的差异。', title: '短标题' }), true);
});

check('dedupe key and index role boundaries stay stable', () => {
  const args = { subscriptionId: 'sub-1', sourceId: 'src-1', type: 'CONTENT_BLOCK_MODIFIED', anchorHint: 'item-1', snapshotId: 'snap-1' };
  assert.equal(dedupeKey(args), dedupeKey({ ...args }));
  assert.notEqual(dedupeKey(args), dedupeKey({ ...args, snapshotId: 'snap-2' }));
  const indexOnly = evaluateChange({
    previousBlocks: [block('旧索引', { role: 'index', contentHash: 'old-index' })],
    currentBlocks: [block('新索引', { role: 'index', contentHash: 'new-index' })]
  });
  assert.equal(indexOnly.diff.modified.length, 1);
  assert.equal(indexOnly.verdict.type, 'CONTENT_BLOCK_MODIFIED');
});

check('event classification, processing and eligibility gates hold', () => {
  assert.equal(classifyEvent({ type: 'STATE_FLIPPED', producer: 'live-status-edge' }).eventClass, 'structural');
  assert.equal(isStructural({ type: 'STATE_FLIPPED', producer: 'live-status-edge' }), true);
  assert.equal(isStructural({ type: 'STATE_FLIPPED', producer: 'content-diff' }), false);
  assert.equal(evaluateRules({ text: '广告', policy: { rules: [{ type: 'block', pattern: '广告' }] } }).blocked, true);
  assert.deepEqual(processingOf({}, { structural: true }), { rules: false, aiReview: false, aiSummary: false });
  assert.equal(modelModeOf({ aiReview: false, aiSummary: true }), 'enrich');
  const subscription = {
    id: 'sub-1', enabled: true, scope: { kind: 'owner' },
    config: { schedule: { intervalSec: 1800, timezone: 'UTC' }, notify: { mode: 'immediate' }, processing: { rules: false, aiReview: false, aiSummary: false } }
  };
  const deliveryConfig = { enabled: true, types: ['CONTENT_BLOCK_ADDED', 'CONTENT_BLOCK_MODIFIED'] };
  const analysisConfig = { enabled: false };
  assert.equal(decideEligibility({ event: { type: 'CONTENT_BLOCK_MODIFIED' }, subscription, deliveryConfig, analysisConfig }).code, 'NOTIFY_OK');
  assert.equal(decideEligibility({ event: { type: 'CONTENT_BLOCK_MODIFIED' }, subscription: { ...subscription, enabled: false }, deliveryConfig, analysisConfig }).code, 'SUBSCRIPTION_DISABLED');
  assert.equal(decideEligibility({ event: { type: 'CONTENT_BLOCK_MODIFIED' }, subscription, deliveryConfig: { enabled: false }, analysisConfig }).code, 'DELIVERY_DISABLED');
  assert.equal(decideEligibility({ event: { type: 'DEADLINE_ADDED' }, subscription, deliveryConfig, analysisConfig }).code, 'NOTIFY_OK');
  assert.equal(decideEligibility({ event: { type: 'CONTENT_BLOCK_REMOVED' }, subscription, deliveryConfig, analysisConfig }).code, 'TYPE_NOT_ENABLED');
  assert.equal(notifyKindFor({ scope: { kind: 'group' }, mode: 'daily', scopePolicy: { notify: 'qq-immediate' } }), 'none');
  assert.deepEqual(resolveNotifyTypes({ subscriptionConfig: { notify: { types: ['CONTENT_BLOCK_ADDED'] } }, deliveryConfig: { ...deliveryConfig, notifyTypesEnabled: true } }).types, ['CONTENT_BLOCK_ADDED']);
});

check('source health is projection only and stays conservative', () => {
  assert.equal(sourceHealthOf({ healthState: 'quarantined' }), SOURCE_HEALTH.DEGRADED);
  assert.equal(sourceHealthOf({ lastOkAt: T, fetchCount: 1 }), SOURCE_HEALTH.HEALTHY);
  assert.equal(sourceHealthOf({}), SOURCE_HEALTH.UNKNOWN);
  const health = deriveHealth({
    subscription: { id: 'sub-1', enabled: true, lastCheckAt: T, lastSuccessAt: '2026-12-22T08:59:00.000Z', config: { schedule: { intervalSec: 1800 } } },
    sources: [
      { sourceId: 'src-1', adapter: 'synthetic', healthState: 'healthy', lastOkAt: '2026-12-22T08:59:00.000Z', fetchCount: 1 },
      { sourceId: 'src-2', adapter: 'synthetic', healthState: 'quarantined', quarantineReason: 'http-404', lastOkAt: '2026-12-22T08:00:00.000Z', fetchCount: 1 }
    ],
    now: new Date(T)
  });
  assert.equal(health.health, SOURCE_HEALTH.DEGRADED);
  assert.equal(health.state, 'degraded');
  assert.equal(Object.hasOwn(health, 'events'), false);
  assert.equal(linkageOf({ id: 'run-1', sourceId: 'src-1', startedAt: T, endedAt: T }, { sourceId: 'src-1', runId: 'run-1', detectedAt: T }), LINKAGE.EXACT);
  assert.equal(linkageOf(null, null), LINKAGE.UNAVAILABLE);
});

check('schedule windows, backoff and host serialization are deterministic', () => {
  const windowed = { config: { schedule: { intervalSec: 900, timezone: 'UTC', windows: [{ from: '09:00', to: '10:00', intervalSec: 120 }] } } };
  assert.equal(baselineInterval(windowed, Date.parse('2026-12-22T09:30:00.000Z')), 120);
  assert.equal(baselineInterval(windowed, Date.parse('2026-12-22T11:00:00.000Z')), 900);
  assert.equal(intervalFor({ config: { schedule: { intervalSec: 900 } }, consecutiveFailures: 2 }, T_MS), 3600);
  assert.equal(intervalFor({ config: { schedule: { intervalSec: 900 } }, consecutiveFailures: 6 }, T_MS), MAX_INTERVAL);
  assert.equal(nextAt({ config: { schedule: { intervalSec: 900 } }, consecutiveFailures: 0 }, T_MS, 0), '2026-12-22T09:15:00.000Z');
  assert.equal(parseClock('09:30'), 570);
  assert.equal(inWindow({ window: { from: '09:00', to: '10:00', timezone: 'UTC' }, now: new Date('2026-12-22T09:30:00.000Z') }).inside, true);
  assert.equal(inWindow({ window: { from: '09:00', to: '10:00', timezone: 'UTC' }, now: new Date('2026-12-22T10:00:00.000Z') }).inside, false);
  assert.equal(ageSeconds({ detectedAt: '2026-12-22T08:59:00.000Z' }, new Date(T)), 60);
  assert.deepEqual([...sourceHosts({ adapter: 'rss', url: 'https://example.invalid/feed.xml' })], ['example.invalid']);
  assert.equal(canStart({ id: 'sub-1', hosts: new Set(['example.invalid']) }, { inFlight: new Set(), busyHosts: new Set(['example.invalid']) }), false);
  assert.equal(canStart({ id: 'sub-1', hosts: new Set(['example.invalid']) }, { inFlight: new Set(['sub-1']), busyHosts: new Set() }), false);
  assert.equal(nextDelayMs({ nextDueAt: new Date(T_MS + 20_000).toISOString(), nowMs: T_MS }), 20010);
  const scan = scanDue({
    fetchDue: (limit, cursor) => (cursor ? [] : [{ id: 'a', nextCheckAt: T }, { id: 'b', nextCheckAt: T }]).slice(0, limit),
    tryStart: item => item.id === 'a', concurrency: 1, active: 0, scanCursor: null, scanBudget: 10, pageSize: 10
  });
  assert.equal(scan.started, 1);
});

check('owner/role/ACL/visibility denials fail closed with neutral targets', () => {
  const sub = { id: 'sub-1', scope: { kind: 'group', id: 'target-1' }, actorId: 'actor-1' };
  assert.equal(structuralOwner({ caller: { owner: true }, subscription: sub }), true);
  assert.equal(structuralOwner({ caller: { scope: { kind: 'personal', id: 'target-1' } }, subscription: { id: 'sub-2', scope: { kind: 'personal', id: 'target-1' } } }), true);
  assert.equal(subscriptionRole({ caller: { scope: { kind: 'group', id: 'target-1' }, actor: 'actor-1' }, subscription: sub }).role, 'creator');
  assert.equal(subscriptionRole({ caller: { scope: { kind: 'group', id: 'target-1' } }, subscription: sub }).role, 'unknown');
  const acl = { id: 'acl-1', personId: 'person-1', resourceKind: 'subscription', resourceId: 'sub-1', actions: ['pause'], state: 'active' };
  assert.equal(decideAccess({ principal: { personId: 'person-1' }, subscription: sub, acls: [acl], action: 'pause' }).code, ACCESS_CODE.OK);
  assert.equal(decideAccess({ principal: { personId: 'person-1' }, subscription: sub, acls: [acl], action: 'cancel' }).code, ACCESS_CODE.ACTION_NOT_GRANTED);
  assert.equal(decideAccess({ principal: { personId: 'person-2' }, subscription: sub, acls: [acl], action: 'pause' }).code, ACCESS_CODE.NO_ACL);
  assert.equal(decideAccess({ principal: { personId: 'person-1', mergedInto: 'person-9' }, subscription: sub, acls: [acl], action: 'pause' }).code, ACCESS_CODE.PERSON_MERGED);
  assert.equal(decideAccess({ principal: { personId: 'person-1' }, subscription: sub, acls: [{ ...acl, state: 'revoked' }], action: 'pause' }).code, ACCESS_CODE.ACL_REVOKED);

  const groupCaller = { scope: { kind: 'group', id: 'target-1' } };
  const otherGroupCaller = { scope: { kind: 'group', id: 'other' } };
  const personalCaller = { scope: { kind: 'personal', id: 'target-1' } };
  const ownerCaller = { owner: true, scope: { kind: 'owner', id: '' } };
  const subjectPairs = [{ subscriptionId: sub.id, subjectId: 'subject-1' }];
  const acls = [{ ...acl, resourceId: sub.id }];
  const confirmedActor = {
    platform: 'example', personId: 'person-1',
    personSubjects: [{ subjectId: 'subject-1', state: 'confirmed', relation: 'owns' }]
  };
  const platformActor = { platform: 'example', personId: 'person-1' };
  // 结构性分支允许使用有效平台主体（不要求已解析 Person），但仍要求可信宿主传入 actor。
  assert.equal(decideVisibility({ caller: { owner: true }, actor: platformActor, subscription: sub }).visible, true);
  assert.equal(decideVisibility({ caller: otherGroupCaller, actor: platformActor, subscription: sub }).code, VISIBILITY_CODE.SCOPE_MISMATCH);
  assert.equal(decideVisibility({ caller: groupCaller, actor: platformActor, memberRole: 'member', subscription: sub }).visible, false);
  assert.equal(decideVisibility({ caller: groupCaller, actor: platformActor, memberRole: 'admin', subscription: sub }).code, VISIBILITY_CODE.GROUP_ADMIN);
  assert.equal(decideVisibility({
    caller: { scope: { kind: 'personal', id: 'target-1' } }, actor: platformActor, memberRole: 'member',
    subscription: { id: 'sub-p', scope: { kind: 'personal', id: 'target-1' } }
  }).code, VISIBILITY_CODE.PERSONAL_SELF);
  // 缺失 / null / undefined / 空对象 actor 在任何放行分支之前拒绝，包括开关关闭与 Owner/管理员/本人。
  for (const [present, actor] of [[false, undefined], [true, undefined], [true, null], [true, {}], [true, []]]) {
    for (const caller of [groupCaller, ownerCaller, personalCaller, { owner: true }]) {
      for (const enabled of [true, false]) {
        for (const memberRole of ['member', 'admin', '']) {
          const args = { enabled, caller, memberRole, subscription: sub, subjectPairs, acls };
          if (present) args.actor = actor;
          const decision = decideVisibility(args);
          assert.equal(decision.visible, false);
          assert.equal(decision.code, VISIBILITY_CODE.UNSUPPORTED_ACTOR);
        }
      }
    }
  }
  // 有效平台主体（即使 Person 未解析）仍可走结构性分支，不会被误判为平台无效。
  const unresolvedPlatformActor = { platform: 'example', personId: '' };
  assert.equal(decideVisibility({
    enabled: true, caller: groupCaller, actor: unresolvedPlatformActor, memberRole: 'admin', subscription: sub
  }).code, VISIBILITY_CODE.GROUP_ADMIN);
  assert.equal(decideVisibility({
    enabled: false, caller: groupCaller, actor: unresolvedPlatformActor, memberRole: 'member', subscription: sub
  }).code, VISIBILITY_CODE.DISABLED);
  for (const actor of [
    { ...confirmedActor, platform: 'other' },
    { ...confirmedActor, platform: 'wecom', namespace: 'connection' },
    { ...confirmedActor, namespace: 'connection' },
    { ...confirmedActor, connectionId: 'conn-1' },
    { ...confirmedActor, status: 'pending' },
    { personId: 'person-1', personSubjects: confirmedActor.personSubjects },
    {}
  ]) {
    for (const caller of [groupCaller, ownerCaller, personalCaller]) {
      for (const enabled of [true, false]) {
        const decision = decideVisibility({
          enabled, caller, actor, subjectPairs, acls, memberRole: 'admin', subscription: sub
        });
        assert.equal(decision.visible, false);
        assert.equal(decision.code, VISIBILITY_CODE.UNSUPPORTED_ACTOR);
      }
    }
  }
  assert.equal(decideVisibility({ caller: groupCaller, actor: { platform: 'example', personId: '' }, subscription: sub }).code, VISIBILITY_CODE.PERSON_UNRESOLVED);
  assert.equal(decideVisibility({ caller: groupCaller, actor: { platform: 'example', personId: 'person-1' }, subscription: sub }).code, VISIBILITY_CODE.NOT_RELATED);
  assert.equal(decideVisibility({ caller: groupCaller, actor: confirmedActor, subjectPairs, subscription: sub }).code, VISIBILITY_CODE.SUBJECT_LINK);
  assert.equal(decideVisibility({ caller: groupCaller, actor: { platform: 'example', personId: 'person-1' }, acls, subscription: sub }).code, VISIBILITY_CODE.ACL);
});

console.log(`ma12-04-d subscription rules: ${passed} checks passed`);

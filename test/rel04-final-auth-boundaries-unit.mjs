// REL-04-E-Final focused public contract test for authorization & privacy boundaries.
// Synthetic inputs only: no real platform identities, tasks, memory, SQLite or network.
import assert from 'node:assert/strict';
import { decideVisibility, VISIBILITY_CODE } from 'amadeus-runtime/subscriptions/rules';
import { createQueryPolicy } from 'amadeus-runtime/tasks/rules';
import { recallCrossChat, verifySharedMemoryReferences } from '../src/bot/memory/recall.js';
import { createMemoryProvider } from '../src/bot/chat/memory-context-provider.js';
import {
  DEFAULT_CONFIG, getConfig, resetConfig, setRuntimeConfig, updateConfig
} from '../src/runtime/public-config.js';

let passed = 0;
const check = (name, fn) => {
  fn();
  passed += 1;
  console.log(`PASS ${name}`);
};

const PLATFORM = 'example';
const GROUP_SCOPE = { kind: 'group', id: 'target-1' };
const SUBSCRIPTION = { id: 'sub-final-1', scope: GROUP_SCOPE };
const SUBJECT_PAIRS = [{ subscriptionId: SUBSCRIPTION.id, subjectId: 'subject-1' }];
const ACLS = [{ id: 'acl-1', personId: 'person-1', resourceId: SUBSCRIPTION.id, state: 'active', actions: ['pause'] }];
const TRUSTED_ACTOR = {
  platform: PLATFORM,
  personId: 'person-1',
  personSubjects: [{ subjectId: 'subject-1', state: 'confirmed', relation: 'owns' }]
};

check('subscriptions/rules: unsupported actor codes fail closed even when disabled or owner caller', () => {
  assert.equal(VISIBILITY_CODE.UNSUPPORTED_ACTOR, 'PLATFORM_ACTOR_UNSUPPORTED');
  assert.equal(Object.values(VISIBILITY_CODE).includes('PLATFORM_SCOPE_ONLY'), false);
  for (const actor of [
    { ...TRUSTED_ACTOR, platform: 'other' },
    { ...TRUSTED_ACTOR, namespace: 'connection' },
    { ...TRUSTED_ACTOR, connectionId: 'conn-1' },
    { ...TRUSTED_ACTOR, status: 'pending' },
    { personId: 'person-1', personSubjects: TRUSTED_ACTOR.personSubjects },
    {}
  ]) {
    for (const caller of [
      { scope: GROUP_SCOPE },
      { owner: true, scope: { kind: 'owner', id: '' } },
      { scope: { kind: 'personal', id: 'person-1' } }
    ]) {
      for (const enabled of [true, false]) {
        const decision = decideVisibility({
          enabled, caller, actor, subscription: SUBSCRIPTION, subjectPairs: SUBJECT_PAIRS,
          acls: ACLS, memberRole: 'admin'
        });
        assert.equal(decision.visible, false);
        assert.equal(decision.code, VISIBILITY_CODE.UNSUPPORTED_ACTOR);
      }
    }
  }
});

check('subscriptions/rules: trusted platform subject link and ACL remain visible', () => {
  const linked = decideVisibility({
    caller: { scope: GROUP_SCOPE }, actor: TRUSTED_ACTOR,
    subscription: SUBSCRIPTION, subjectPairs: SUBJECT_PAIRS
  });
  assert.equal(linked.visible, true);
  assert.equal(linked.code, VISIBILITY_CODE.SUBJECT_LINK);
  const granted = decideVisibility({
    caller: { scope: GROUP_SCOPE }, actor: { platform: PLATFORM, personId: 'person-1' },
    subscription: SUBSCRIPTION, acls: ACLS
  });
  assert.equal(granted.visible, true);
  assert.equal(granted.code, VISIBILITY_CODE.ACL);
  const unresolved = decideVisibility({
    caller: { scope: GROUP_SCOPE }, actor: { platform: PLATFORM, personId: '' },
    subscription: SUBSCRIPTION
  });
  assert.equal(unresolved.code, VISIBILITY_CODE.PERSON_UNRESOLVED);
});

check('public-config: allowAllWhenEmpty defaults to false and keeps explicit override', () => {
  assert.equal(DEFAULT_CONFIG.allowAllWhenEmpty, false);
  assert.equal(getConfig().allowAllWhenEmpty, false);
  setRuntimeConfig({});
  assert.equal(getConfig().allowAllWhenEmpty, false);
  updateConfig({ persona: { botName: 'Synthetic' } });
  assert.equal(getConfig().allowAllWhenEmpty, false);
  const explicit = setRuntimeConfig({ allowAllWhenEmpty: true });
  assert.equal(explicit.allowAllWhenEmpty, true);
  assert.equal(getConfig().allowAllWhenEmpty, true);
  const reset = resetConfig();
  assert.equal(reset.allowAllWhenEmpty, false);
  assert.equal(getConfig().allowAllWhenEmpty, false);
});

const canonicalActor = (id, overrides = {}) => ({
  platform: PLATFORM, kind: 'private', chatKey: `private:${id}`,
  chatId: id, senderId: id, ...overrides
});

check('tasks/rules: createQueryPolicy requires trusted platform and canonical private ChatKey', () => {
  const cfg = { ownerId: '12345', allow: { private: ['12345', '22222'] }, deny: { private: [] } };
  const owner = createQueryPolicy(cfg, canonicalActor('12345'));
  assert.equal(owner.isOwner, true);
  assert.equal(owner.canQuery, true);
  assert.equal(owner.canReadTask({ requesterQQ: '22222' }), true);
  const allowed = createQueryPolicy(cfg, canonicalActor('22222'));
  assert.equal(allowed.isOwner, false);
  assert.equal(allowed.canQuery, true);
  assert.equal(allowed.canReadTask({ requesterQQ: '22222' }), true);
  assert.equal(allowed.canReadTask({ requesterQQ: '12345' }), false);
  assert.equal(createQueryPolicy({ ...cfg, deny: { private: ['22222'] } }, canonicalActor('22222')).canQuery, false);

  for (const badActor of [
    { kind: 'private', chatId: '12345', senderId: '12345' },
    { platform: 'local', kind: 'private', chatKey: 'private:local_12345', chatId: '12345', senderId: '12345' },
    canonicalActor('12345', { chatKey: 'private:local_12345' }),
    canonicalActor('12345', { chatKey: 'private:12345', chatId: '22222' }),
    canonicalActor('12345', { senderId: '22222' }),
    canonicalActor('12345', { chatKey: 'group:12345', kind: 'group' }),
    canonicalActor('12345', { chatId: 12345 }),
    canonicalActor('12345', { chatKey: 'private:01234' })
  ]) {
    const policy = createQueryPolicy(cfg, badActor);
    assert.equal(policy.isOwner, false);
    assert.equal(policy.canQuery, false);
    assert.equal(policy.canReadTask({ requesterQQ: '22222' }), false);
  }
  for (const badCfg of [
    null, [], { allow: { private: ['12345'] } },
    { ownerId: '12345', allow: { private: [12345] } },
    { ownerId: '12345', allow: { private: '12345' } },
    { ownerId: '12345', deny: { private: [22222] } },
    { ownerId: 'bad', allow: { private: ['12345'] } }
  ]) {
    const policy = createQueryPolicy(badCfg, canonicalActor('12345'));
    assert.equal(policy.canQuery, false);
  }
});

check('tasks/rules: allowAllWhenEmpty only admits empty-list canonical private self-chat when explicit', () => {
  const closed = createQueryPolicy({ ownerId: '12345', allow: { private: [] } }, canonicalActor('22222'));
  assert.equal(closed.canQuery, false);
  const openCfg = { ownerId: '12345', allow: { private: [] }, allowAllWhenEmpty: true };
  const admitted = createQueryPolicy(openCfg, canonicalActor('22222'));
  assert.equal(admitted.isOwner, false);
  assert.equal(admitted.canQuery, true);
  assert.equal(admitted.canReadTask({ requesterQQ: '22222' }), true);
  assert.equal(admitted.canReadTask({ requesterQQ: '12345' }), false);
  assert.equal(createQueryPolicy({ ...openCfg, deny: { private: ['22222'] } }, canonicalActor('22222')).canQuery, false);
  assert.equal(createQueryPolicy({ ...openCfg, allow: { private: ['33333'] } }, canonicalActor('22222')).canQuery, false);
  assert.equal(createQueryPolicy({ allow: { private: [] }, allowAllWhenEmpty: true }, canonicalActor('22222')).canQuery, false);
  assert.equal(createQueryPolicy(openCfg, {
    platform: 'local', kind: 'private', chatKey: 'private:local_22222', chatId: '22222', senderId: '22222'
  }).canQuery, false);
});

function syntheticGateway() {
  const calls = { pending: 0, profile: 0, user: 0, share: 0, source: 0 };
  return {
    calls,
    memory: {
      identityRefsState() {
        calls.pending += 1;
        return { status: 'ok', refs: [], complete: true };
      },
      userImpressions() {
        calls.user += 1;
        return [{
          chatKey: 'group:10999', memberKey: '12345', content: 'SYNTHETIC_GROUP_MEMORY',
          createdAt: 1, impressionId: 'group:10999:12345:1'
        }];
      },
      readSharedImpressionSource() {
        calls.source += 1;
        return [{ content: 'SYNTHETIC_GROUP_MEMORY', createdAt: 1 }];
      }
    },
    profiles: {
      ready: true,
      get() {
        calls.profile += 1;
        return { globalImpressions: [{ content: 'SYNTHETIC_GLOBAL_MEMORY' }] };
      },
      readGroupMemoryShare() {
        calls.share += 1;
        return { allowed: true, version: 1, impressions: [] };
      }
    }
  };
}

check('memory recall: connection/inconsistent identities cannot read platform-private memory', () => {
  for (const probe of [
    { chatKey: 'private:local_12345', chatId: '12345' },
    { chatKey: 'private:12345', chatId: '54321' },
    { chatKey: 'private:12345', chatId: 12345 },
    { chatId: '12345' },
    { chatKey: 'group:12345', chatId: '12345' },
    { chatKey: 'private:12345:extra', chatId: '12345' }
  ]) {
    const { memory, profiles, calls } = syntheticGateway();
    const result = recallCrossChat({
      kind: 'private', ...probe, triggers: [], profilesEnabled: true, profilesReady: true,
      gateway: {
        readPendingRefs: userId => memory.identityRefsState(userId) && { status: 'ok', pending: new Set(), complete: true },
        readUserImpressions: (userId, options) => memory.userImpressions(userId, options),
        readImpressionSource: (chatKey, userId, memberKey) => memory.readSharedImpressionSource(chatKey, userId, memberKey),
        hasSourceCapability: () => false,
        getProfile: userId => profiles.get(userId),
        readGroupMemoryShare: userId => profiles.readGroupMemoryShare(userId)
      }
    });
    assert.deepEqual(result, { text: '', references: [], count: 0, reason: 'no-qq-private-subject' });
    assert.deepEqual(calls, { pending: 0, profile: 0, user: 0, share: 0, source: 0 });
  }
  const group = syntheticGateway();
  const groupResult = recallCrossChat({
    kind: 'group', chatKey: 'group:local_12345', chatId: '12345',
    triggers: [{ senderRef: '12345', role: 'user' }], profilesEnabled: true, profilesReady: true,
    gateway: {
      readPendingRefs: () => { group.calls.pending += 1; return { status: 'ok', pending: new Set(), complete: true }; },
      readUserImpressions: () => { group.calls.user += 1; return []; },
      readImpressionSource: () => { group.calls.source += 1; return []; },
      hasSourceCapability: () => false,
      getProfile: () => { group.calls.profile += 1; return { globalImpressions: [] }; },
      readGroupMemoryShare: () => { group.calls.share += 1; return { allowed: true, version: 1, impressions: [] }; }
    }
  });
  assert.deepEqual(groupResult, { text: '', references: [], count: 0, reason: 'no-qq-group-subject' });
  assert.deepEqual(group.calls, { pending: 0, profile: 0, user: 0, share: 0, source: 0 });
});

check('memory recall: canonical platform identity still reads its authorized projections', () => {
  const { memory, profiles, calls } = syntheticGateway();
  const gateway = {
    readPendingRefs: () => ({ status: 'ok', pending: new Set(), complete: true }),
    readUserImpressions: (userId, options) => memory.userImpressions(userId, options),
    readImpressionSource: (chatKey, userId, memberKey) => memory.readSharedImpressionSource(chatKey, userId, memberKey),
    hasSourceCapability: () => false,
    getProfile: userId => profiles.get(userId),
    readGroupMemoryShare: userId => profiles.readGroupMemoryShare(userId)
  };
  const result = recallCrossChat({
    kind: 'private', chatKey: 'private:12345', chatId: '12345', triggers: [],
    profilesEnabled: true, profilesReady: true, gateway
  });
  assert.equal(result.count, 2);
  assert.match(result.text, /SYNTHETIC_GLOBAL_MEMORY/);
  assert.match(result.text, /SYNTHETIC_GROUP_MEMORY/);
  assert.equal(result.references.length, 1);
  assert.equal(calls.profile, 1);
  assert.equal(calls.user, 1);
  const derived = recallCrossChat({
    kind: 'private', chatKey: 'private:12345', triggers: [],
    profilesEnabled: true, profilesReady: true, gateway
  });
  assert.equal(derived.count, 2, 'missing chatId is derived from the canonical private key');
  assert.equal(calls.profile, 2);
  assert.equal(calls.user, 2);
  const guardBlocked = verifySharedMemoryReferences({
    kind: 'private', chatKey: 'private:12345', targetChatKey: 'private:local_12345',
    references: result.references, gateway
  });
  assert.equal(guardBlocked.reason, 'shared-memory-target-out-of-scope');
});

check('model context entry: connection-level identity receives no private memory projection', () => {
  const local = syntheticGateway();
  const localProvider = createMemoryProvider(
    { kind: 'private', chatKey: 'private:local_12345', triggers: [], runId: 'run-local', configRevision: 1, messages: [] },
    { chatId: '12345', memory: local.memory, profiles: local.profiles, profilesEnabled: true },
    { observe: false, assemblyId: 'assembly-local' }
  );
  assert.equal(localProvider.crossChatMemory, '');
  assert.equal(localProvider.contribution().status, 'no_match');
  assert.deepEqual(local.calls, { pending: 0, profile: 0, user: 0, share: 0, source: 0 });

  const canonical = syntheticGateway();
  const canonicalProvider = createMemoryProvider(
    { kind: 'private', chatKey: 'private:12345', triggers: [], runId: 'run-canon', configRevision: 1, messages: [] },
    { chatId: '12345', memory: canonical.memory, profiles: canonical.profiles, profilesEnabled: true },
    { observe: false, assemblyId: 'assembly-canon' }
  );
  assert.match(canonicalProvider.crossChatMemory, /SYNTHETIC_GLOBAL_MEMORY/);
  assert.match(canonicalProvider.crossChatMemory, /SYNTHETIC_GROUP_MEMORY/);
  assert.equal(canonicalProvider.contribution().status, 'ok');
});

console.log(`[rel04-final-auth-boundaries-unit] ${passed}/${passed} passed`);

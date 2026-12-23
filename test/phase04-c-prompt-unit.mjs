// C02/C03 Prompt original assembly migration offline validation.
// Synthetic persona/store/memory only; no private persona text or real data.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setConfig, resetConfig } from '../src/runtime/public-config.js';
import { withObservation } from '../src/observability/operation-context.js';
import {
  PROMPT_LAYER_DEFS, PROMPT_LAYER_IDS, PROMPT_TAIL_LAYER, normalizePromptLayerConfig,
  validatePromptLayerInput, toolSwitchState
} from '../src/bot/prompt/contract/layers.js';
import {
  PROMPT_BUCKETS, SYSTEM_BUCKETS, RUN_BUCKETS, PROMPT_SEGMENTS,
  resolveSegment, bucketOf, contractOf, sortSegmentIds, validateContracts, validatePlan, planHash
} from '../src/bot/prompt/contract/plan.js';
import { PROMPT_PROFILE_SCOPES, emptyProfileVersion } from '../src/bot/prompt/contract/profiles.js';
import { validateRuntimeFacts } from '../src/bot/prompt/contract/facts.js';
import { composePromptLayer, composeOrderedLayer, promptLayersText, promptLayerSegmentRanges } from '../src/bot/prompt/assemble/layers.js';
import { orderPromptLayerSegments, PROMPT_SEGMENT_ORDER } from '../src/bot/prompt/assemble/order.js';
import { selectSystemPrompt, windowSystemLayers } from '../src/bot/prompt/assemble/window.js';
import { assembleSystemPromptLayers } from '../src/bot/prompt/assemble/system.js';
import { behaviorBlocks } from '../src/bot/prompt/assemble/scenes.js';
import { TEMPLATE_BLOCKS, splitBehaviorSegments, templateDefaults } from '../src/bot/prompt/assemble/template.js';
import { estimateTokens, selectRecentByBudget, resolveContextBudget, clampTextToBudget } from '../src/bot/prompt/assemble/budget.js';
import { renderHistoryRows, fitHistoryRows } from '../src/bot/prompt/assemble/history.js';
import { resolvePromptProfile, resolvePromptSetProfile } from '../src/bot/prompt/resolve/merge.js';
import { profileContentHash } from '../src/bot/prompt/resolve/hash.js';
import { runPostProcess, finalMessagesHash, POST_PROCESS_STAGE_IDS } from '../src/bot/prompt/postprocess/pipeline.js';
import { placeholderPromptLayers, renderPlaceholderPrompt, PLACEHOLDER_TOKENS } from '../src/bot/prompt/placeholders.js';
import { buildDynamicPromptLayers, collectRuntimeFacts } from '../src/bot/prompt/adapters/runtime-facts.js';
import {
  buildUserPromptLayers, buildUserPrompt, buildSystemPromptLayers, buildSystemPrompt,
  buildPastState, buildTriggerBlock, resolveContextTier, isAtMe, hitKeyword, stripMentions,
  withoutUnavailableQuote, buildDynamicPromptInput
} from '../src/bot/chat/prompt.js';
import {
  composePrompt, selectPromptHistory, clipPromptEntry, createPromptTrimmer,
  resolvePromptAnchor, windowUserLayer, finalizePrompt, contributionDecision, collectMemberIds
} from '../src/bot/chat/prompt-composer.js';
import { usesWindowPrompt, WINDOW_TOOL_IDS } from '../src/bot/chat/prompt-window.js';
import {
  assistantProtocolMessage, assembleRequest, requestAssemblyMetadata, completionInput
} from '../src/bot/chat/request-assembler.js';
import { buildToolProtocolMessages as toolProtocolMessages } from '../src/agent-runtime/message-protocol.js';
import { createPromptIdentity } from '../src/bot/prompt/assemble/identity.js';

let checks = 0;
const check = async (name, fn) => {
  await fn();
  checks += 1;
  console.log('PASS', name);
};

const T0 = Date.UTC(2026, 11, 18, 9, 0, 0);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function makeStore(messages) {
  const byKey = new Map(messages.map(m => [String(m.id), m]));
  return {
    recent(chatKey, { limit = messages.length } = {}) {
      return messages.slice(-limit).map(m => ({ ...m }));
    },
    findByMid(chatKey, mid) {
      return byKey.get(String(mid)) || null;
    },
    findByMids(chatKey, mids) {
      return new Map((mids || []).map(id => [String(id), byKey.get(String(id)) || null]));
    }
  };
}

function makeMessage(id, senderId, senderName, text, ts, extra = {}) {
  return {
    id, mid: id, senderId, senderName, text, ts,
    self: false, recalled: false, isPoke: false, contextEligible: true,
    media: [], replyId: null, ...extra
  };
}

await check('1 L1-L5 contract, buckets, segment order and validation', () => {
  assert.deepEqual(PROMPT_LAYER_IDS, ['identity', 'safety', 'tools', 'personal', 'dynamic']);
  assert.deepEqual(PROMPT_LAYER_DEFS.map(l => l.index), [1, 2, 3, 4, 5]);
  assert.deepEqual(PROMPT_LAYER_DEFS.map(l => l.role), ['system', 'system', 'system', 'system', 'user']);
  assert.deepEqual(PROMPT_BUCKETS.map(b => b.id), ['B0', 'B1', 'B2', 'B3', 'B4', 'B5']);
  assert.deepEqual([...SYSTEM_BUCKETS], ['B0', 'B1', 'B2', 'B3', 'B4']);
  assert.deepEqual([...RUN_BUCKETS], ['B4', 'B5']);
  assert.equal(resolveSegment('identity.base').layer, 'L1');
  assert.equal(bucketOf('dynamic.time'), 'B5');
  assert.equal(contractOf('tools.protocol').editPolicy, 'owner');
  assert.equal(contractOf('tools.protocol').source, 'profiles.protocol');
  assert.deepEqual(validateContracts(), []);
  assert.deepEqual(validatePlan(PROMPT_SEGMENTS), []);
  const sorted = sortSegmentIds(['tools.protocol', 'identity.base', 'safety.core']);
  assert.equal(sorted[0], 'identity.base');
  assert.match(planHash('synthetic-prompt'), /^[a-f0-9]{64}$/);
  const cfg = normalizePromptLayerConfig({ revision: 2, safety: { core: 'synthetic safety' }, blocks: { 'behavior.qq-format': 'short' } });
  assert.equal(cfg.revision, 2);
  assert.equal(cfg.safety.core, 'synthetic safety');
  assert.doesNotThrow(() => validatePromptLayerInput({ safety: { core: 'ok' } }));
  assert.equal(typeof toolSwitchState({ tools: {} }), 'object');
  assert.ok(PROMPT_TAIL_LAYER.id);
});

await check('2 neutral system assembly L1-L4, template split and provenance', () => {
  const result = assembleSystemPromptLayers({
    persona: { botName: 'TestBot', roleText: '<PERSONA_PROMPT>', userOverlay: { text: '<OVERLAY>' }, customRules: '<ADMIN_RULES>' },
    scene: 'group',
    layerConfig: { revision: 3, blocks: { 'behavior.qq-format': 'Owner short format' } },
    provenance: { identity: { tier: 'role', itemName: 'SyntheticRole' } },
    toolMetadata: { actual: [{ id: 'send_message', tier: 'optional' }], optionalIndex: '<OPTIONAL_INDEX>' }
  });
  assert.deepEqual(result.layers.map(l => l.id), ['identity', 'safety', 'tools', 'personal', 'tools-tail']);
  assert.match(result.text, /<PERSONA_PROMPT>/);
  assert.match(result.text, /TestBot/);
  assert.match(result.text, /安全规则/);
  assert.match(result.text, /Owner short format/);
  assert.match(result.text, /<OPTIONAL_INDEX>/);
  assert.equal(result.meta.layerConfig.revision, 3);
  assert.equal(result.meta.rulesVersion, '3');
  const identity = result.layers.find(l => l.id === 'identity');
  assert.ok(identity.segments.some(s => s.id === 'identity.role' && s.provenance?.tier === 'role'));
  assert.ok(result.layers.find(l => l.id === 'tools-tail'));
  // Neutral scenes/template split: every template block has defaults and no unmatched entries.
  const defaults = templateDefaults({ scene: 'group' });
  assert.equal(defaults.length, TEMPLATE_BLOCKS.length);
  for (const block of defaults) {
    if (block.key === 'private') assert.equal(block.defaultText, '');
    else assert.ok(block.defaultText.length > 0, `missing default for ${block.key}`);
  }
  const privateDefaults = templateDefaults({ scene: 'private' });
  assert.ok(privateDefaults.find(b => b.key === 'private').defaultText.length > 0);
  const split = splitBehaviorSegments(behaviorBlocks({ scene: 'group' }).included, { 'qq-text': 'Owner override only' });
  assert.deepEqual(split.unmatched, []);
  assert.ok(split.templateSegments.some(s => s.templateKey === 'qq-text' && s.content === 'Owner override only' && s.edited));
  const disabled = splitBehaviorSegments(behaviorBlocks({ scene: 'group' }).included, { memory: '' });
  assert.ok(!disabled.templateSegments.some(s => s.templateKey === 'memory'));
  assert.ok(disabled.edited.some(e => e.key === 'memory' && e.mode === 'disabled'));
  // Private scene uses private blocks only.
  const priv = assembleSystemPromptLayers({ persona: { botName: 'TestBot', roleText: '<PERSONA_PROMPT>' }, scene: 'private' });
  assert.match(priv.text, /私聊规则/);
  assert.ok(!priv.text.includes('群聊节奏'));
  // Custom safety profile baseline + override.
  const custom = assembleSystemPromptLayers({
    persona: { botName: 'TestBot' }, baseline: { safety: 'profile', expression: 'profile' },
    layerConfig: { safety: { core: 'PROFILE_SAFETY' }, tools: { expression: 'PROFILE_EXPRESSION' } }
  });
  assert.match(custom.text, /PROFILE_SAFETY/);
  assert.match(custom.text, /PROFILE_EXPRESSION/);
});

await check('3 layer composition, ordering, window selection and segment ranges', () => {
  const layerA = composeOrderedLayer({
    id: 'tools',
    segments: [
      { id: 'tools.protocol', content: 'P' },
      { id: 'tools.expression', content: 'E' },
      { id: 'behavior.memory', content: 'M' }
    ]
  });
  assert.deepEqual(layerA.segments.map(s => s.id), ['tools.expression', 'tools.protocol', 'behavior.memory']);
  assert.equal(PROMPT_SEGMENT_ORDER.tools['tools.expression'], 10);
  const text = promptLayersText([layerA]);
  assert.match(text, /E/);
  const ranges = promptLayerSegmentRanges([layerA], text);
  assert.ok(ranges.get('tools.protocol'));
  const system = assembleSystemPromptLayers({ persona: { botName: 'TestBot', roleText: '<ROLE>' }, scene: 'group' });
  const windowed = selectSystemPrompt(system, true);
  assert.deepEqual(windowed.layers.map(l => l.id), ['safety', 'tools', 'personal']);
  assert.ok(!windowed.text.includes('<ROLE>'));
  const rulesOnly = windowSystemLayers(system.layers);
  assert.ok(rulesOnly.some(l => l.id === 'tools' && l.segments.every(s => ['tools.protocol', 'behavior.conversation', 'behavior.private'].includes(s.id))));
  // history row rendering / fitting
  assert.equal(renderHistoryRows([{ minute: '09:00', line: 'a' }, { minute: '09:00', line: 'b' }]), '[09:00] a\n  b');
  const rows = Array.from({ length: 10 }, (_, i) => ({ minute: '09:00', line: `line-${i}`, i }));
  const fit = fitHistoryRows(rows, { minRecentMessages: 2, render: (retained, dropped) => ({ dropped, count: retained.length }), fits: (r) => r.count <= 3 });
  assert.equal(fit.retained.length, 3);
});

await check('4 source priority merge: shared -> user -> owner and gate', () => {
  const sharedProfile = {
    sharedAvailable: true,
    versions: [{
      id: 's1',
      layers: {
        L1: { roleText: { mode: 'override', text: 'SHARED_IDENTITY' } },
        L2: { core: { mode: 'override', text: 'SHARED_SAFETY' }, additional: { mode: 'inherit', text: '' } },
        L3: {
          expression: { mode: 'inherit', text: '' },
          protocol: { mode: 'inherit', text: '' },
          usageNotes: { mode: 'inherit', text: '' },
          blocks: { mode: 'inherit', value: {} },
          participation: { mode: 'inherit', value: 'medium' }
        },
        L4: { personalText: { mode: 'inherit', text: '' } }
      },
      scenes: { group: {}, private: {} }
    }]
  };
  const userProfile = {
    versions: [{
      id: 'u1',
      layers: {
        L1: { roleText: { mode: 'append', text: 'USER_APPEND' } },
        L2: { core: { mode: 'inherit', text: '' }, additional: { mode: 'inherit', text: '' } },
        L3: { expression: { mode: 'ignore' }, protocol: { mode: 'inherit', text: '' }, usageNotes: { mode: 'inherit', text: '' }, blocks: { mode: 'append', value: { 'behavior.qq-format': 'USER_BLOCK' } }, participation: { mode: 'override', value: 'high' } },
        L4: { personalText: { mode: 'inherit', text: '' } }
      },
      scenes: { group: { rules: 'USER_RULES' }, private: {} }
    }]
  };
  const ownerProfile = {
    versions: [{
      id: 'o1',
      layers: {
        L1: { roleText: { mode: 'override', text: 'OWNER_IDENTITY' } },
        L2: { core: { mode: 'inherit', text: '' }, additional: { mode: 'inherit', text: '' } },
        L3: { expression: { mode: 'inherit', text: '' }, protocol: { mode: 'inherit', text: '' }, usageNotes: { mode: 'inherit', text: '' }, blocks: { mode: 'inherit', value: {} }, participation: { mode: 'inherit', value: 'medium' } },
        L4: { personalText: { mode: 'inherit', text: '' } }
      },
      scenes: { group: {}, private: {} }
    }]
  };
  const state = { profiles: { shared: sharedProfile, users: { '20001': userProfile }, owners: { '20001': ownerProfile } } };
  const noGate = resolvePromptProfile({ subjectId: '20001', scene: 'group', gate: null, state });
  assert.equal(noGate.identityText, 'SHARED_IDENTITY');
  assert.equal(noGate.provenance.identity.tier, 'shared');
  const gated = resolvePromptProfile({ subjectId: '20001', scene: 'group', gate: { userProfileAllowed: true }, state });
  assert.equal(gated.identityText, 'OWNER_IDENTITY');
  assert.equal(gated.blocks['behavior.qq-format'], 'USER_BLOCK');
  assert.equal(gated.scenes.group.rules, 'USER_RULES');
  assert.equal(gated.refs.map(r => r.tier).join(','), 'shared,user,owner');
  assert.match(gated.revision, /shared@s1\+user@u1\+owner@o1/);
  assert.match(gated.contentHash, /^[a-f0-9]{64}$/);
  assert.notEqual(gated.contentHash, noGate.contentHash);
  assert.equal(typeof profileContentHash({ identityText: 'x' }), 'string');
  const setProfile = resolvePromptSetProfile({
    set: { api: { provider: 'synthetic' }, versions: [{ id: 'v1', number: 1, legacyPersona: 'LEGACY_PERSONA', layers: { L1: { roleText: { mode: 'override', text: 'SET_ROLE' } } }, scenes: {}, growthSurface: { personaVoice: 'calm' } }] },
    setScope: 'shared', scene: 'group', personalDisclosure: false
  });
  assert.equal(setProfile.identityText, 'SET_ROLE');
  assert.match(setProfile.expression, /LEGACY_PERSONA/);
  assert.equal(setProfile.personalDisclosure, false);
  assert.equal(setProfile.growthSurface.personaVoice, 'calm');
});

await check('5 isolated chat/prompt.js helpers: intent, trigger tier, history filtering', () => {
  assert.equal(isAtMe('hello @Bot', { selfNickname: 'Bot' }), true);
  assert.equal(isAtMe('[CQ:at,qq=99999] hi', { selfId: '99999' }), true);
  assert.equal(hitKeyword('hello WORLD', ['world']), true);
  const stripped = stripMentions({ text: '[引用 张三：keyword] @Bot 关键词', atNames: ['@Bot'] });
  assert.ok(!stripped.includes('keyword'));
  const tierPrivate = resolveContextTier({ isPrivate: true, cfg: { historyCount: 12 } });
  assert.equal(tierPrivate.shouldRespond, true);
  assert.equal(tierPrivate.count, 12);
  const tierAt = resolveContextTier({ triggerEntries: [{ atMe: true, text: 'hi' }], cfg: { contextTier: 1, historyCount: 7 } });
  assert.equal(tierAt.reason, '被艾特');
  const tierKeyword = resolveContextTier({ triggerEntries: [{ text: '@摸鱼小能手 你好' }], selfNickname: 'Bot', cfg: { contextTier: 2, keywords: ['鱼'], historyCount: 5 } });
  assert.equal(tierKeyword.reason, '未触发');
  const tierKeyword2 = resolveContextTier({ triggerEntries: [{ text: '有个鱼' }], cfg: { contextTier: 2, keywords: ['鱼'], historyCount: 5 } });
  assert.equal(tierKeyword2.reason, '关键词命中');
  const tierRandom = resolveContextTier({ triggerEntries: [{ text: 'hello' }], cfg: { contextTier: 3, randomPercent: 50, historyCount: 5 }, roll: 10 });
  assert.equal(tierRandom.reason, '随机命中(10%)');
  const tierPoke = resolveContextTier({ triggerEntries: [{ isPoke: true, text: '拍了拍 我' }], cfg: { contextTier: 1 } });
  assert.equal(tierPoke.reason, '拍了拍我');
  const tier4 = resolveContextTier({ triggerEntries: [{ text: 'hello' }], cfg: { contextTier: 4 } });
  assert.equal(tier4.reason, '全部响应');

  setConfig({
    store: { historyCount: 10, promptMessageMaxChars: 20, contextTier: 4 },
    globalBlocklist: ['30003'],
    blocklist: { '100': ['30004'] }
  });
  const messages = [
    makeMessage(1, '20001', 'Alice', 'first message with a long body for clipping', T0 - 50000),
    makeMessage(2, '30003', 'BlockedGlobal', 'blocked global', T0 - 40000),
    makeMessage(3, '30004', 'BlockedGroup', 'blocked group', T0 - 30000),
    makeMessage(4, '20002', 'Bob', 'recalled msg', T0 - 20000, { recalled: true }),
    makeMessage(5, '20002', 'Bob', 'poke event', T0 - 10000, { isPoke: true }),
    makeMessage(6, '20002', 'Bob', 'kept message @Bot', T0 - 5000, { replyId: 1 })
  ];
  const store = makeStore(messages);
  const past = buildPastState(store, 'group:100', {
    excludeIds: [], config: { store: { historyCount: 10, promptMessageMaxChars: 20 }, globalBlocklist: ['30003'], blocklist: { '100': ['30004'] } },
    readEligibility: {
      hasRanges: false,
      visible(chatKey, target) { return target.id !== 1; },
      excludesMid(chatKey, mid) { return String(mid) === '1'; }
    }
  });
  assert.ok(!past.text.includes('blocked global'));
  assert.ok(!past.text.includes('blocked group'));
  assert.ok(!past.text.includes('recalled msg'));
  assert.ok(!past.text.includes('poke event'));
  assert.ok(past.messages.some(m => m.id === 6));
  assert.ok(!past.text.includes('[引用'));
  const pastNoEligibility = buildPastState(store, 'group:100', {
    config: { store: { historyCount: 10, promptMessageMaxChars: 40 }, globalBlocklist: [], blocklist: {} }
  });
  assert.ok(pastNoEligibility.text.includes('kept message'));
  const triggerBlock = buildTriggerBlock([
    { id: 9, mid: 9, senderId: '20001', senderName: 'Alice', text: '@Bot hi', ts: T0, atMe: true }
  ], {
    kind: 'group', chatKey: 'group:100', selfNickname: 'Bot', store,
    readEligibility: null, promptIdentity: null, sceneMode: null
  }, null, { config: { persona: { botName: 'Bot' } } });
  assert.match(triggerBlock, /Alice/);
  assert.match(triggerBlock, /@你/);
  const cleaned = withoutUnavailableQuote({ text: '[引用 X：secret] visible', directText: 'visible' }, { recalled: true });
  assert.equal(cleaned.text, 'visible');
});

await check('6 dynamic prompt assembly (history, memory, source priority, budget, diagnostics)', () => {
  const history = [
    makeMessage(101, '20002', 'Bob', 'synthetic older line one', T0 - 120000),
    makeMessage(102, '20001', 'Alice', 'synthetic older line two', T0 - 60000),
    makeMessage(103, '20002', 'Bob', 'synthetic latest read line', T0 - 30000)
  ];
  const trigger = [makeMessage(104, '20001', 'Alice', '@Bot synthetic unread line', T0, { atMe: true })];
  const store = makeStore([...history, ...trigger]);
  setConfig({
    persona: { botName: 'TestBot', roleText: '' },
    sticker: { enabled: true, promptMaxStickers: 3 },
    store: {
      historyCount: 10,
      promptMessageMaxChars: 200,
      contextBudget: { strategy: 'budget', totalTokens: 4000, reserveOutputTokens: 400, historyRatio: 0.5, memoryRatio: 0.2, minRecentMessages: 1 },
      promptAnchor: { enabled: false }
    }
  });
  const session = {};
  const ctx = {
    chatKey: 'group:100', kind: 'group', chatId: '100', selfId: '99999', selfNickname: 'TestBot', botName: 'TestBot',
    triggerEntries: trigger, stickerEntries: [{ id: 's1', name: 'wave' }], now: T0, session,
    store, sourcePriority: true, proactive: false, corpusHint: 'synthetic corpus hint', contextHint: 'synthetic context hint',
    readMemberSections: () => ({ stableText: 'synthetic stable impression', recentText: 'synthetic recent impression' }),
    readMemberMemory: () => 'synthetic memory fallback', crossChatMemory: 'synthetic cross chat memory'
  };
  const dynamic = buildUserPromptLayers(ctx);
  assert.equal(dynamic.layers.length, 1);
  assert.equal(dynamic.layers[0].id, 'dynamic');
  assert.equal(dynamic.facts.scene, 'group');
  assert.ok(dynamic.facts.clockText.includes('2026'));
  assert.ok(dynamic.text.includes('synthetic older line one'));
  assert.ok(dynamic.text.includes('synthetic unread line'));
  assert.ok(dynamic.text.includes('synthetic stable impression'));
  assert.ok(dynamic.text.includes('synthetic recent impression'));
  assert.ok(dynamic.text.includes('synthetic cross chat memory'));
  assert.ok(dynamic.text.includes('来源优先级'));
  assert.ok(dynamic.text.includes('synthetic corpus hint'));
  const segmentIds = dynamic.layers[0].segments.map(s => s.id);
  assert.ok(segmentIds.includes('dynamic.memory'));
  assert.ok(segmentIds.includes('dynamic.memory-recent'));
  assert.ok(segmentIds.includes('dynamic.cross-chat-memory'));
  assert.ok(segmentIds.includes('dynamic.read'));
  assert.ok(segmentIds.includes('dynamic.unread'));
  assert.ok(segmentIds.includes('dynamic.source-priority'));
  assert.ok(segmentIds.includes('dynamic.guide'));
  assert.ok(segmentIds.includes('dynamic.time'));
  assert.equal(dynamic.budget.strategy, 'budget');
  assert.ok(dynamic.budget.systemTokens === 0 || typeof dynamic.budget.systemTokens === 'number');
  assert.ok(dynamic.budget.historyTokens > 0);
  assert.equal(dynamic.facts.history.anchored, false);
  assert.ok(Array.isArray(dynamic.messageSources['dynamic.read']));
  assert.equal(validateRuntimeFacts(dynamic.facts), dynamic.facts);
  assert.equal(validateRuntimeFacts.toString().length > 0, true);
  // budget shrinks selected history and records decision
  setConfig({
    persona: { botName: 'TestBot' },
    store: {
      historyCount: 100, promptMessageMaxChars: 200,
      contextBudget: { strategy: 'budget', totalTokens: 300, reserveOutputTokens: 60, historyRatio: 0.35, memoryRatio: 0.05, minRecentMessages: 1 },
      promptAnchor: { enabled: false }
    }
  });
  const many = Array.from({ length: 30 }, (_, i) => makeMessage(200 + i, '20002', 'Bob', `synthetic history entry number ${i} with enough text to consume budget`, T0 - (30 - i) * 1000));
  const ctx2 = { ...ctx, store: makeStore([...many, ...trigger]), triggerEntries: trigger, session: {} };
  const tight = buildUserPromptLayers(ctx2);
  assert.ok(tight.facts.history.dropped > 0);
  assert.ok(tight.budget.historyDropped > 0);
  assert.ok(tight.decisions['dynamic.read'] === 'history-token-budget' || tight.decisions['dynamic.read'] === 'history-count-limit' || tight.decisions['dynamic.read'] === 'wire-input-budget');
  assert.equal(validateRuntimeFacts(tight.facts), tight.facts);
  // anchor mode decisions
  const anchor = resolvePromptAnchor({
    readMessages: many.slice(-5), prevAnchor: null, maxExtraRead: 3, extraBudgetTokens: 1000, extraKeepTokens: 500,
    tokenOf: () => 2, now: T0
  });
  assert.equal(anchor.mode, 'reset');
  assert.ok(anchor.anchor.readIds.length >= 1);
  assert.match(anchor.reasonCode, /no-anchor|cold|anchor-age/);
});

await check('7 composePrompt + window mode + diagnostics + trimmer', () => {
  const system = assembleSystemPromptLayers({ persona: { botName: 'TestBot', roleText: '<PERSONA_PROMPT>' }, scene: 'group' });
  const store = makeStore([makeMessage(301, '20001', 'Alice', 'synthetic line', T0 - 1000), makeMessage(302, '20001', 'Alice', 'synthetic latest', T0)]);
  setConfig({ persona: { botName: 'TestBot' }, store: { historyCount: 5, promptMessageMaxChars: 80, contextBudget: {}, promptAnchor: { enabled: false } } });
  const ctx = { chatKey: 'group:100', kind: 'group', selfId: '99999', selfNickname: 'TestBot', botName: 'TestBot', triggerEntries: [makeMessage(302, '20001', 'Alice', 'synthetic latest', T0, { atMe: true })], stickerEntries: [], now: T0, session: {}, store, readMemberSections: () => ({ stableText: 'synthetic stable', recentText: '' }) };
  const dynamic = buildUserPromptLayers(ctx);
  const assembled = composePrompt({
    snapshot: { runId: 'run-1' }, assemblyId: 'asm-1', configRevision: 1, layerRevision: 2,
    system, user: dynamic, runtimeBudget: true,
    tools: [{ type: 'function', function: { name: 'send_message', description: 'synthetic' } }]
  });
  assert.deepEqual(assembled.messages.map(m => m.role), ['system', 'user']);
  assert.deepEqual(assembled.template.layerOrder, [...system.layers.map(l => l.id), 'dynamic']);
  assert.ok(assembled.segments.some(s => s.segmentId === 'dynamic.read' && s.decision === 'included'));
  assert.ok(assembled.segments.some(s => s.segmentId === 'dynamic.guide' && s.trust === 'trusted-instructions'));
  assert.ok(assembled.segments.every(s => s.contentRef !== undefined));
  assert.ok(assembled.budget.toolSchemaTokens > 0);
  assert.ok(assembled.budget.estimatedInputTokens > 0);
  const windowLayer = windowUserLayer([makeMessage(302, '20001', 'Alice', 'synthetic latest', T0)], T0);
  assert.equal(windowLayer.id, 'dynamic');
  const windowed = composePrompt({
    snapshot: { runId: 'run-2' }, assemblyId: 'asm-2', configRevision: 1, layerRevision: 2,
    system, user: dynamic, windowLayer, runtimeBudget: true, tools: []
  });
  assert.equal(windowed.template.window, true);
  assert.match(windowed.messages[1].content, /synthetic latest/);
  assert.equal(windowed.budget.historyMode, 'window');
  const trimmer = createPromptTrimmer(100, {});
  const trimmed = trimmer.memory('line1\nline2\nline3', 'dynamic.memory', () => {});
  assert.equal(typeof trimmed, 'string');
  assert.equal(clampTextToBudget('short', 100).trimmed, false);
  assert.equal(selectRecentByBudget([{ t: 'a' }, { t: 'b' }], { format: m => m.t, budgetTokens: 100 }).messages.length, 2);
  assert.equal(resolveContextBudget({ totalTokens: 1000, reserveOutputTokens: 100 }, { systemTokens: 100, toolsTokens: 50 }).remainingTokens, 750);
  assert.equal(usesWindowPrompt('private', '10001', { ready: true, personaModeFor: () => 'scoped', settings: () => ({ personaEnabled: true }) }, 'private:10001'), true);
  assert.ok(WINDOW_TOOL_IDS.has('send_message'));
});

await check('8 tool result history, request assembly, finalizePrompt and post-process', async () => {
  const assistantEntry = { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'calc', arguments: '{"x":1}' } }] };
  const assistantMsg = assistantProtocolMessage(assistantEntry, { message: { content: null }, managedConfigReceipt: null });
  assert.equal(assistantMsg.role, 'assistant');
  assert.equal(assistantMsg.tool_calls[0].id, 'call_1');
  const toolMsgs = toolProtocolMessages([{ role: 'tool', tool_call_id: 'call_1', name: 'calc', content: '{"result":2}' }], []);
  assert.deepEqual(toolMsgs[0], { role: 'tool', tool_call_id: 'call_1', content: '{"result":2}', name: 'calc' });
  const messages = [
    { role: 'system', content: 'system skeleton' },
    { role: 'user', content: 'do calc' },
    assistantMsg,
    ...toolMsgs
  ];
  const request = assembleRequest({
    plan: { messages: messages.slice(0, 2), configRevision: 7, promptVersion: null, layerRevision: 2, budget: { totalTokens: 4000 } },
    runId: 'run-1', requestId: 'req-2', assemblyId: 'asm-2', initialAssemblyId: 'asm-1', round: 1,
    inputResults: [{ toolResultId: 'tr-1', toolExecutionId: 'te-1' }],
    messages, initialTools: [{ type: 'function', function: { name: 'calc' } }],
    parameters: { toolChoice: 'auto', temperature: 0.2 }
  });
  assert.equal(request.phase, 'continuation');
  assert.deepEqual(request.inputToolResultIds, ['tr-1']);
  assert.deepEqual(request.inputToolExecutionIds, ['te-1']);
  let events = [];
  const meta = withObservation({
    describe: () => ({ digest: 'a'.repeat(64), keyVersion: 1 }),
    event: (type, fields) => events.push({ type, fields })
  }, () => requestAssemblyMetadata(request));
  assert.deepEqual(meta.messageRoles, ['system', 'user', 'assistant', 'tool']);
  assert.equal(meta.toolCount, 1);
  assert.equal(meta.inputToolResultCount, 1);
  assert.match(meta.promptFingerprint.digest, /^[a-f0-9]{64}$/);
  assert.equal(meta.toolSchemaFingerprint.digest, 'a'.repeat(64));
  const completion = completionInput(request);
  let binding = null;
  completion.onModelBinding({ bindingId: 'chat.legacy', bindingRevision: null, configurationRevision: 7, source: 'LEGACY', model: 'synthetic', provider: '', reason: null });
  assert.equal(request.modelBinding.model, 'synthetic');
  // finalizePrompt reconciles linked segments after a skill/session mutation.
  const planSegments = [
    { segmentId: 's1', messageIndex: 0, decision: 'included', reasonCode: null, estimatedTokens: 2, contentRef: { assemblyId: 'a' } },
    { segmentId: 's2', messageIndex: 1, decision: 'included', reasonCode: null, estimatedTokens: 2, contentRef: { assemblyId: 'a' } }
  ];
  const original = [{ role: 'user', content: 'one' }, { role: 'user', content: 'two' }];
  const planMessages = structuredClone(original);
  const finalMessages = [original[0], original[1], { role: 'system', content: 'opaque' }];
  original[0].content = 'one edited';
  const finalized = finalizePrompt({ assemblyId: 'a', messages: planMessages, segments: planSegments }, original, finalMessages);
  assert.equal(finalized.messages.length, 3);
  const s1 = finalized.segments.find(s => s.segmentId === 's1');
  assert.equal(s1.decision, 'transformed');
  assert.equal(s1.reasonCode, 'skill-message-mutated');
  assert.equal(finalized.segments.some(s => s.reasonCode === 'extension-opaque'), true);
  const hash1 = finalMessagesHash(messages);
  const hash2 = finalMessagesHash(messages.map(m => ({ ...m })));
  assert.equal(hash1, hash2);
  assert.notEqual(hash1, finalMessagesHash(messages.slice(0, 2)));
  const stages = await runPostProcess({
    stages: {
      expression: () => ({ outcome: 'unchanged', changed: false }),
      'skill-hook': () => ({ outcome: 'changed', changed: true, reasonCode: 'synthetic' }),
      review: () => ({ outcome: 'unchanged' })
    },
    context: { messages }, now: (() => { let t = 0; return () => (t += 5); })()
  });
  assert.deepEqual(stages.stages.map(s => s.id), POST_PROCESS_STAGE_IDS);
  assert.equal(stages.stages[1].changed, true);
  assert.equal(contributionDecision({ contributionId: 'c1', items: [1], reasonCode: 'r' }, [{ contributionIds: ['c1'], messageIndex: 0 }]).outcome, 'included');
  assert.equal(contributionDecision({ contributionId: 'c1', items: [1], reasonCode: 'r' }, [{ contributionIds: ['c1'], messageIndex: null, decision: 'omitted', reasonCode: 'budget' }]).reasonCode, 'budget');
  assert.deepEqual(collectMemberIds([{ senderId: '1' }, { senderId: '2', self: true }]), ['1']);
});

await check('9 temporary placeholders', async () => {
  const placeholderLayers = placeholderPromptLayers();
  assert.deepEqual(placeholderLayers.map(l => l.id), ['identity', 'safety', 'tools', 'personal', 'dynamic']);
  const rendered = renderPlaceholderPrompt();
  assert.ok(rendered.includes(PLACEHOLDER_TOKENS.personaPrompt));
  assert.ok(rendered.includes(PLACEHOLDER_TOKENS.systemPrompt));
  assert.ok(!rendered.includes('Amadeus'));
});

await check('10 buildSystemPrompt/buildUserPrompt wrappers and source-priority neutralization', () => {
  setConfig({ persona: { botName: 'TestBot', roleText: '<PERSONA_PROMPT>' }, store: { historyCount: 5, promptMessageMaxChars: 100, contextBudget: {}, promptAnchor: { enabled: false } } });
  const layers = buildSystemPromptLayers({ persona: { botName: 'TestBot', roleText: '<PERSONA_PROMPT>' }, scene: 'group' });
  assert.deepEqual(layers.layers.map(l => l.id), ['identity', 'safety', 'tools', 'personal']);
  const text = buildSystemPrompt({ persona: { botName: 'TestBot', roleText: '<PERSONA_PROMPT>' }, scene: 'group' });
  assert.equal(text, layers.text);
  assert.ok(!text.includes('Kondius'));
  assert.ok(!text.includes('bilibili'));
  const store = makeStore([makeMessage(1, '20001', 'Alice', 'synthetic history', T0)]);
  const ctx = { chatKey: 'group:100', kind: 'group', selfId: '99999', selfNickname: 'TestBot', botName: 'TestBot', triggerEntries: [makeMessage(2, '20001', 'Alice', 'synthetic unread', T0, { atMe: true })], stickerEntries: [], now: T0, session: {}, store, sourcePriority: true, readMemberSections: () => ({ stableText: 'synthetic stable', recentText: '' }) };
  const built = buildDynamicPromptInput(ctx);
  assert.equal(typeof built.runtime.getConfig, 'function');
  assert.equal(typeof built.runtime.buildPastState, 'function');
  const userText = buildUserPrompt(ctx);
  assert.ok(userText.includes('synthetic history'));
  assert.ok(userText.includes('synthetic unread'));
  assert.ok(userText.includes('来源优先级'));
  const facts = collectRuntimeFacts(buildDynamicPromptInput(ctx));
  assert.equal(facts.scene, 'group');
});

await check('11 outbound model visibility governs history, quotes, triggers and evidence uniformly', () => {
  setConfig({
    persona: { botName: 'TestBot' },
    store: { historyCount: 10, promptMessageMaxChars: 240, contextTier: 4, contextBudget: {}, promptAnchor: { enabled: false } }
  });
  const hiddenIds = new Set([2, 4]);
  const messages = [
    makeMessage(1, '20001', 'Alice', 'VISIBLE_HISTORY_LINE', T0 - 3000),
    makeMessage(2, 'self', 'TestBot', 'HIDDEN_QUOTE_SECRET', T0 - 2000, { self: true }),
    makeMessage(4, 'self', 'TestBot', 'HIDDEN_SELF_EVIDENCE', T0 - 1500, { self: true }),
    makeMessage(5, '20001', 'Alice', 'VISIBLE_LATEST_LINE', T0 - 1000),
    makeMessage(6, '20001', 'Alice', '[引用 Bob：HIDDEN_QUOTE_SECRET] VISIBLE_REPLY_BODY', T0, {
      replyId: 2, directText: 'VISIBLE_REPLY_BODY', atMe: true
    })
  ];
  const baseStore = makeStore(messages);
  const store = {
    ...baseStore,
    modelVisibility(chatKey) {
      return (message) => !hiddenIds.has(Number(message?.id ?? String(message?.mid ?? '')));
    },
    recent(chatKey, { limit = messages.length } = {}) {
      return messages.slice(-limit).map(m => ({ ...m }));
    }
  };
  const readEligibility = { hasRanges: false, visible: () => true, excludesMid: () => false };
  const past = buildPastState(store, 'group:100', {
    config: { store: { historyCount: 10, promptMessageMaxChars: 240 } }, readEligibility
  });
  assert.ok(past.text.includes('VISIBLE_HISTORY_LINE'));
  assert.ok(past.text.includes('VISIBLE_LATEST_LINE'));
  assert.ok(!past.text.includes('HIDDEN_QUOTE_SECRET'));
  assert.ok(!past.text.includes('HIDDEN_SELF_EVIDENCE'));

  const trigger = messages[4];
  const block = buildTriggerBlock([trigger], {
    kind: 'group', chatKey: 'group:100', selfNickname: 'TestBot', store,
    readEligibility: null, promptIdentity: null, sceneMode: null
  }, null, { config: { persona: { botName: 'TestBot' } } });
  assert.ok(block.includes('VISIBLE_REPLY_BODY'));
  assert.ok(!block.includes('HIDDEN_QUOTE_SECRET'));
  assert.ok(!block.includes('引用了你的消息'));
  assert.match(block, /引用原文未取得/);

  const hiddenSelf = messages[2];
  const legacyEntry = { text: '[引用 X：secret] body', directText: 'body' };
  assert.equal(withoutUnavailableQuote(legacyEntry, hiddenSelf), legacyEntry);
  const strippedHiddenSelf = withoutUnavailableQuote(legacyEntry, hiddenSelf,
    (m) => !hiddenIds.has(Number(m.id)));
  assert.equal(strippedHiddenSelf.text, 'body');
  assert.equal(strippedHiddenSelf.reply, null);

  const evidenceStoreMessages = [messages[0], messages[2], messages[3]];
  const evidenceStore = {
    ...makeStore(evidenceStoreMessages),
    modelVisibility() {
      return (message) => !hiddenIds.has(Number(message?.id ?? String(message?.mid ?? '')));
    },
    recent(chatKey, { limit = evidenceStoreMessages.length } = {}) {
      return evidenceStoreMessages.slice(-limit).map(m => ({ ...m }));
    }
  };
  const dynamic = buildUserPromptLayers({
    chatKey: 'group:100', kind: 'group', chatId: '100', selfId: '99999', selfNickname: 'TestBot', botName: 'TestBot',
    triggerEntries: [{ ...messages[1], self: false, id: 7, mid: 7, replyId: 4, text: 'reply to hidden self evidence', atMe: true }],
    stickerEntries: [], now: T0, session: {}, store: evidenceStore, sourcePriority: false,
    readMemberSections: () => ({ stableText: '', recentText: '' })
  });
  assert.ok(!dynamic.text.includes('HIDDEN_SELF_EVIDENCE'));
  assert.ok(!dynamic.text.includes('HIDDEN_QUOTE_SECRET'));

  // Non-numeric local IDs share the same public platform label in fallback and legacy quote projection.
  const localStore = makeStore([
    makeMessage(10, 'local-user', 'Local User', '[引用 Old(LocalChannel:local-user)：legacy quoted text] LOCAL_VISIBLE', T0 - 1000)
  ]);
  const localPast = buildPastState(localStore, 'private:local_local-user', {
    limit: 5, config: { store: { historyCount: 5, promptMessageMaxChars: 300 } }
  });
  assert.ok(localPast.text.includes('(LocalChannel:local-user)'));
  const identity = createPromptIdentity({
    messages: [makeMessage(10, 'local-user', 'Local User', 'legacy', T0)],
    triggerEntries: [{ ...makeMessage(10, 'local-user', 'Local User', 'legacy', T0), replyMeta: { senderId: 'local-user', sender: 'Old(LocalChannel:local-user)', text: 'legacy quoted text' } }],
    selfName: 'TestBot'
  });
  const localBlock = buildTriggerBlock([
    { ...makeMessage(10, 'local-user', 'Local User', '[引用 Old(LocalChannel:local-user)：legacy quoted text] LOCAL_VISIBLE', T0), directText: 'LOCAL_VISIBLE' }
  ], {
    kind: 'private', chatKey: 'private:local_local-user', selfNickname: 'TestBot', store: localStore,
    readEligibility: null, promptIdentity: identity, sceneMode: null
  }, null, { config: { persona: { botName: 'TestBot' } } });
  assert.ok(localBlock.includes('LOCAL_VISIBLE'));
  assert.ok(!localBlock.includes('LocalChannel:'));
  assert.match(localBlock, /\[引用 [^\n]+：legacy quoted text\]/);
});

console.log(JSON.stringify({ status: 'PASS', suite: 'prompt', checks }));
resetConfig();

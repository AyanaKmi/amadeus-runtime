import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CHAT, DEFAULT_STYLE, FIELDS, config, style, policy, token, renderStyle
} from '../src/bot/roles/policy.js';
import { roleStyleText, buildRoleProjectionSegment } from '../src/bot/roles/role-segment.js';
import {
  PERSONALITY_DEFAULTS, PERSONA_IDENTITY_PROMPT, personalityPolicy,
  validatePlan, validateEvaluation, validateDigest, fingerprint
} from '../src/bot/roles/personality-policy.js';
import { personalitySources } from '../src/bot/roles/personality-sources.js';
import {
  defaults as privacyDefaults, freshSpace, validateSpaces, validPersona, userInfoCategory
} from '../src/bot/privacy/schema.js';
import { validNote, makeNote, noteContext } from '../src/bot/privacy/notes.js';
import { validIgnoredPrefixes, matchesIgnoredPrefix } from '../src/bot/privacy/message-filter.js';
import {
  emptyProfile, normalizePersonaText, normalizePersonaTitle, personaSummary,
  validateProfile, validateState as validateProfileState, emptyState as emptyProfileState, normalizeState
} from '../src/bot/profile/schema.js';
import {
  hasId, isSubjectId, validateWorkflowProfiles, fitsWorkflowProfiles, removeWorkflowProfile
} from '../src/bot/profile/workflow-profile-schema.js';
import { GrowthService } from '../src/bot/growth/service.js';
import { emptyState as emptyGrowthState } from '../src/bot/growth/schema.js';
import { TraceStore, sanitizeRunRecord, localDayKey } from '../src/observability/trace-store.js';
import { formatLogArgument, logger } from '../src/observability/logger.js';
import {
  configureTraceConfig, configureTrace, traceEnabled, initTrace, traceSpan,
  buildRunRecord, finishTrace, chatDigest, chatKind
} from '../src/observability/trace.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-public-batch5-'));
let checks = 0;
const check = async (name, fn) => { await fn(); checks++; console.log('PASS', name); };

try {
  await check('role policy and projection keep placeholders only', async () => {
    assert.equal(CHAT.test('group:100001'), true);
    assert.equal(config({ enabled: true, allowedChats: ['group:100001'] }).enabled, true);
    assert.equal(style({ ...DEFAULT_STYLE }).tone, 'neutral');
    assert.equal(policy({ ...DEFAULT_STYLE, mode: 'suggest', autoConsider: false, allowedFields: ['tone'],
      trialHours: 24, windowHours: 168, minMaterials: 6, minIntervalMinutes: 60 }).mode, 'suggest');
    assert.equal(typeof token({ enabled: true }), 'string');
    assert.ok(renderStyle(DEFAULT_STYLE).includes('语气自然平和'));
    const version = { number: 1, roleText: '<ROLE_CARD>', style: { ...DEFAULT_STYLE } };
    assert.ok(roleStyleText({ version }).includes('表达偏好'));
    const segment = buildRoleProjectionSegment({ version, trialActive: true });
    assert.ok(segment.includes('<ROLE_CARD>'));
    assert.ok(segment.includes('限时试行'));
    assert.equal(typeof FIELDS.tone.includes, 'function');
  });

  await check('personality policy uses placeholder identity and validates plans', async () => {
    assert.equal(PERSONA_IDENTITY_PROMPT, '<PERSONA_PROMPT>');
    assert.equal(PERSONALITY_DEFAULTS.enabled, false);
    assert.equal(personalityPolicy({ enabled: true }).enabled, true);
    assert.throws(() => personalityPolicy({ unknown: true }), /invalid-personality-policy/);
    const items = [{ ref: 'm1' }];
    const plan = validatePlan({
      decision: 'propose', candidatePrompt: '<PERSONA_PROMPT>', candidateRoleText: '<ROLE_CARD>',
      noteUpdates: [{ text: '<NOTE>', evidenceRefs: ['m1'] }], evidenceRefs: ['m1'],
      reason: '<REASON>', alternatives: [], expectedBehaviors: [], watchFor: [], revertWhen: [],
      suggestions: [], scope: 'group:100001'
    }, items, 'group:100001');
    assert.equal(plan.decision, 'propose');
    assert.equal(plan.candidatePrompt, '<PERSONA_PROMPT>');
    const evaluation = validateEvaluation({
      riskLevel: 'low',
      checks: { permissions: true, privacy: true, evidence: true, consistency: true, tasks: true, interaction: true },
      scenarios: ['help', 'casual', 'disclosure', 'disagreement', 'silence'].map((id) => ({ id, passed: true, reason: '<PASS>' })),
      reason: '<EVALUATION>', gaps: [], watchFor: []
    });
    assert.equal(evaluation.blocked, false);
    const digest = validateDigest({
      facts: [{ text: '<FACT>', evidenceRefs: ['m1'] }], interpretations: [], counterexamples: [], questions: []
    }, items);
    assert.equal(digest.facts.length, 1);
    assert.equal(typeof fingerprint(digest), 'string');

    const memory = { query: () => ({ memberImpression: [{ userId: '100001', createdAt: 1, content: '<IMPRESSION>', target: '<TARGET>' }] }) };
    const corpus = {
      ready: true,
      search: async () => ({ results: [{ itemId: 'c1' }] }),
      read: () => ({ item: { title: '<TITLE>', body: '<BODY>', revision: 1 } })
    };
    const sources = personalitySources({ memory, corpus, allowed: () => true });
    const collected = await sources.collect('group:100001', '<QUERY>');
    assert.ok(collected.length >= 2);
    assert.equal(collected[0].kind, 'impression');
    const loaded = await sources.resolve('group:100001', { kind: 'corpus', locator: 'c1' });
    assert.ok(loaded.text.includes('<BODY>'));
  });

  await check('privacy and profile schemas accept synthetic placeholder records', async () => {
    assert.equal(userInfoCategory('兴趣'), '兴趣偏好');
    assert.equal(privacyDefaults().personaMode, 'default');
    const spaces = { '100001': freshSpace() };
    assert.equal(validateSpaces(spaces), true);
    assert.equal(validPersona({ tone: 'warm' }), true);
    assert.equal(validPersona({ tone: 'unknown' }), false);
    assert.equal(validIgnoredPrefixes(['<PREFIX>']), true);
    assert.equal(matchesIgnoredPrefix({ messageFilterEnabled: true, ignoredPrefixes: ['<PREFIX>'] }, '<PREFIX> text'), true);

    const note = makeNote({ tags: ['<TAG>'], basis: 'explicit', status: 'reported' }, {
      chatKey: 'group:100001', messageId: '<MESSAGE_ID>', quote: '<CHAT_EXCERPT>', now: 1000
    });
    assert.equal(validNote(note), true);
    assert.equal(note.source.via, 'app');
    assert.equal(noteContext(note, 1000).status, 'reported');

    const profile = emptyProfile('100001', 1000);
    profile.personaTitle = normalizePersonaTitle('  <PERSONA_TITLE>  ');
    profile.privatePart.text = normalizePersonaText('<PERSONA_PROMPT>');
    assert.equal(validateProfile(profile).ok, true);
    assert.equal(personaSummary('<PERSONA_PROMPT>'), '<PERSONA_PROMPT>');
    const profileState = emptyProfileState();
    profileState.profiles['100001'] = profile;
    assert.equal(validateProfileState(profileState).ok, true);
    assert.equal(normalizeState(profileState, 1000), profileState);

    const id = '11111111-1111-4111-8111-111111111111';
    assert.equal(hasId(id), true);
    assert.equal(isSubjectId('100001'), true);
    const record = {
      profileId: id,
      grant: {
        grantId: id, grantRevision: 1, issuer: '100001', authorityBindingEpoch: id, storeEpoch: id,
        allowedOperations: ['USE'], expiresAt: 1000, status: 'ACTIVE', operationId: null
      },
      draft: null, versions: [], activation: { activeVersionId: null, controlOperationId: null }, receipts: []
    };
    const workflowState = { workflowProfiles: { '100001': record } };
    assert.equal(validateWorkflowProfiles(workflowState), true);
    assert.equal(fitsWorkflowProfiles(workflowState), true);
    removeWorkflowProfile(workflowState, '100001');
    assert.equal(workflowState.workflowProfiles['100001'].grant.status, 'REVOKED');
    assert.equal(validateWorkflowProfiles(workflowState), true);
  });

  await check('growth service overview filters private chats by injected ownerId', async () => {
    const state = emptyGrowthState();
    state.materials = [
      { id: 'm1', chatKey: 'group:100001', text: '<CHAT_EXCERPT>' },
      { id: 'm2', chatKey: 'private:100001', text: '<CHAT_EXCERPT>' },
      { id: 'm3', chatKey: 'private:200002', text: '<CHAT_EXCERPT>' }
    ];
    const service = new GrowthService({ store: { read: async () => state } });
    const overview = await service.overview({ ownerId: '100001' });
    assert.equal(overview.counts.materials, 2);
    assert.equal(overview.counts.insights, 0);
  });

  await check('observability trace logger and trace store stay bounded and decoupled', async () => {
    const dataDir = path.join(root, 'observability');
    const logDir = path.join(dataDir, 'logs');
    process.env.AMADEUS_LOG_DIR = logDir;
    assert.match(formatLogArgument(new Error('raw')), /^\[error:/);
    const metadata = formatLogArgument({ stage: 'ingest', secret: '<API_KEY>', apiKey: '<API_KEY>' });
    assert.ok(metadata.includes('metadataOnly'));
    assert.equal(metadata.includes('<API_KEY>'), false);
    let seen = null;
    const unsubscribe = logger.onLog((entry) => { seen = entry; });
    logger.mirrorConsole = false;
    logger.setLevel('debug');
    logger.info('synthetic', 'line');
    logger.flush();
    unsubscribe();
    assert.equal(seen.module, 'synthetic');
    const logFiles = fs.readdirSync(logDir);
    assert.equal(logFiles.length, 1);
    assert.ok(logFiles[0].startsWith('amadeus-runtime-'));

    const record = sanitizeRunRecord({
      type: 'run', runId: 'run-1', startedAt: 1000, endedAt: 2000, status: 'ok',
      secret: 'drop', spans: [
        { stage: 'LLM', at: 1100, ms: 10, model: 'example-model', prompt: '<PERSONA_PROMPT>' },
        { stage: 'Tool', at: 1200, ms: 5, tool: 'send_message', contentType: 'unsafe' }
      ]
    });
    assert.equal(record.secret, undefined);
    assert.equal(record.spans[0].prompt, undefined);
    assert.equal(record.spans[1].tool, 'send_message');
    assert.equal(sanitizeRunRecord({ type: 'other', runId: 'x' }), null);

    const store = new TraceStore({ directory: path.join(dataDir, 'traces'), now: () => 1000 });
    assert.equal(store.append(record), true);
    await store.close();
    const runs = await store.readRuns({ runId: 'run-1' });
    assert.equal(runs.length, 1);
    assert.equal(runs[0].runId, 'run-1');
    assert.equal(localDayKey(new Date(2026, 0, 2, 12).getTime()), '2026-01-02');

    configureTraceConfig({ enabled: true, maxSpans: 16, sampleRate: 1, dataDir });
    assert.equal(traceEnabled(), true);
    const session = { id: 'run-2', chatKey: 'group:100001', startedAt: 1000, status: 'ok' };
    initTrace(session);
    traceSpan('Context', { sys: 12 }, session)();
    const appended = [];
    configureTrace({ append: (item) => appended.push(item) });
    const traceRecord = finishTrace(session);
    assert.equal(appended.length, 1);
    assert.equal(traceRecord.type, 'run');
    assert.equal(traceRecord.chat, chatDigest('group:100001'));
    assert.equal(chatKind('private:100001'), 'private');
    assert.equal(JSON.stringify(traceRecord).includes('<PERSONA_PROMPT>'), false);
    assert.equal(buildRunRecord(session).counts.spans >= 2, true);
    configureTraceConfig({ enabled: false });
    assert.equal(traceEnabled(), false);
  });

  console.log(JSON.stringify({ status: 'PASS', checks }));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

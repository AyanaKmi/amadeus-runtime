import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/storage/db.js';
import { migrateSync } from '../src/storage/migrations.js';
import { CORE_MIGRATIONS } from '../src/storage/migrations/core.js';
import {
  CONFIG_MIGRATIONS, ConfigRepository, SqliteConfigState,
  collectSecretPaths, redactConfigForRevision, newSecretSalt
} from '../src/storage/config/index.js';
import { preflightConfigFile } from '../src/storage/config/json-migration.js';
import { configFingerprint, isConfigVersion } from '../src/storage/config/version.js';
import { createLifecycle, lifecyclePolicyFromConfig, resolveLifecyclePolicy } from '../src/storage/lifecycle/index.js';
import { quickCheck, integrityCheck } from '../src/storage/integrity.js';
import { projectToolManagement } from '../src/capabilities/extensions/tool-management.js';
import { listBuiltinToolDescriptions } from '../src/capabilities/extensions/tool-management-descriptions.js';
import {
  emptyRuntimeFacts, validateRuntimeFacts, RUNTIME_FACTS_VERSION
} from '../src/bot/prompt/contract/facts.js';
import {
  emptyProfileVersion, validateProfileVersion, normalizeProfileVersion, profileKey, normalizePromptApi
} from '../src/bot/prompt/contract/profiles.js';
import { profileContentHash } from '../src/bot/prompt/resolve/hash.js';
import { resolvePromptProfile } from '../src/bot/prompt/resolve/merge.js';
import {
  POST_PROCESS_STAGE_IDS, finalMessagesHash, runPostProcess
} from '../src/bot/prompt/postprocess/pipeline.js';
import {
  normalizePersonName, normalizeDisplayName, resolvePersonName, personNamesForDisplay
} from '../src/identity/names.js';
import { normalizeTag, submitTag, confirmTag, revokeTag, expandTag, listTags } from '../src/identity/tags.js';
import { submitSubjectClaim, confirmSubjectClaim, CLAIM_STATES } from '../src/identity/claims.js';
import { createIdentityService } from '../src/identity/resolution.js';
import { setPersonService, getPersonService } from '../src/identity/person-handle.js';
import { sealedCredentialPatch } from '../src/credentials/guard.js';
import { credentialAuditRecord, appendCredentialAudit } from '../src/credentials/audit.js';
import { listCredentialReadModel, credentialEntry } from '../src/credentials/registry.js';
import { providerTestEndpointIdentity, isTrustedTransport, resolveProviderTestInput } from '../src/models/provider-test-binding.js';
import { applyCredentialWritePolicy } from '../src/models/credential-write-policy.js';
import { getManagedCallSiteContract, validateProviderModelReference } from '../src/models/managed-config-contract.js';
import {
  listOfficialPrices, resolveModelPrice, splitModelLabel, modelLabel
} from '../src/models/model-prices.js';
import { priceAt, isPeakHour, tokenCost } from '../src/observability/usage/pricing.js';
import {
  DEFAULT_NOTIFICATION_INSTRUCTIONS, notificationAllowed, validateNotificationSettings
} from '../src/tasks/notification-settings.js';
import { isControlledSource, sourceLabel, stripSourceTitle } from '../src/tasks/task-sources.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-public-batch4-'));
let checks = 0;
const check = async (name, fn) => { await fn(); checks++; console.log('PASS', name); };

try {
  await check('config schema repository and redacted revisions use synthetic data', async () => {
    const dir = path.join(root, 'config');
    fs.mkdirSync(dir, { recursive: true });
    const db = openDatabase({ file: path.join(dir, 'config.db'), dataDir: dir });
    migrateSync(db, { registry: [...CORE_MIGRATIONS, ...CONFIG_MIGRATIONS] });
    try {
      const config = { api: { provider: 'example', apiKey: '<API_KEY>' }, ownerId: '100001' };
      const salt = newSecretSalt();
      const { redacted, secrets } = redactConfigForRevision(config, salt);
      assert.deepEqual(collectSecretPaths(config), ['api.apiKey']);
      assert.equal('apiKey' in redacted.api, false);
      assert.equal(secrets.entries['api.apiKey'].present, true);

      const repo = new ConfigRepository(db);
      const productionVersion = configFingerprint(JSON.stringify(config));
      assert.equal(isConfigVersion(productionVersion), true);
      await repo.bootstrap({
        config, productionVersion, revision: 'rev-1', salt, redacted, secrets,
        secretPaths: collectSecretPaths(config), now: 1000
      });
      assert.equal(repo.integrityReport().ok, true);
      assert.equal(repo.readCurrentRow().config.api.apiKey, '<API_KEY>');
      assert.equal(repo.getRevision('rev-1').config.api.apiKey, undefined);
      assert.equal(repo.countRevisions(), 1);

      const state = new SqliteConfigState({
        repository: repo, decode: JSON.parse, encode: (value) => JSON.stringify(value), now: () => 5000
      });
      assert.equal(state.read().ownerId, '100001');
      let notified = null;
      const changed = state.transact((current) => ({ ...current, ownerId: '100002' }), {
        expectedRevision: state.state().revision,
        notify: (next) => { notified = next.ownerId; }
      });
      assert.equal(changed.receipt.persistence, 'YES');
      assert.equal(changed.receipt.notification, 'DELIVERED');
      assert.equal(notified, '100002');
      assert.equal(state.read().ownerId, '100002');
      assert.equal(repo.countRevisions(), 2);
      assert.throws(() => state.transact((current) => current, { expectedRevision: 'missing' }),
        (error) => error.code === 'CONFIG_REVISION_CONFLICT');
    } finally { db.close(); }
  });

  await check('config preflight masks secret paths in JSON fixtures', async () => {
    const file = path.join(root, 'fixture-config.json');
    fs.writeFileSync(file, JSON.stringify({ api: { provider: 'example', apiKey: '<API_KEY>' } }), 'utf8');
    const report = preflightConfigFile({ file, decode: JSON.parse });
    assert.equal(report.ok, true);
    assert.equal(report.secrets.count, 1);
    assert.deepEqual(report.secrets.maskedPaths, ['api.apiKey']);
    assert.equal(JSON.stringify(report).includes('<API_KEY>'), false);
  });

  await check('storage lifecycle plans, archives and deletes old synthetic events', async () => {
    const dir = path.join(root, 'lifecycle');
    fs.mkdirSync(dir, { recursive: true });
    const db = openDatabase({ file: path.join(dir, 'lifecycle.db'), dataDir: dir });
    migrateSync(db, { registry: CORE_MIGRATIONS });
    try {
      const now = Date.now();
      const day = 86400000;
      db.prepare("insert into storage_events(at, level, kind, code) values(?, 'info', 'synthetic', 'OLD')").run(now - 60 * day);
      db.prepare("insert into storage_events(at, level, kind, code) values(?, 'info', 'synthetic', 'NEW')").run(now - day);
      assert.equal(quickCheck(db).ok, true);
      assert.equal(integrityCheck(db).ok, true);
      const policy = lifecyclePolicyFromConfig(() => ({ lifecycle: { storageEventsDays: 30 } }));
      assert.equal(policy.storageEventsDays, 30);
      assert.equal(resolveLifecyclePolicy({ storageEventsDays: -1 }).storageEventsDays, 30);
      const lifecycle = createLifecycle(db, { dataDir: dir, now: () => now });
      const plan = lifecycle.plan();
      const item = plan.items.find((entry) => entry.id === 'storage-events');
      assert.ok(item);
      assert.equal(item.count, 1);
      const result = await lifecycle.apply(plan, { dryRun: false });
      assert.equal(result.ok, true);
      assert.ok(result.archive);
      const remaining = db.prepare('select code from storage_events').all().map((row) => row.code);
      assert.deepEqual(remaining, ['NEW']);
      assert.ok(lifecycle.capacity().database.dbBytes > 0);
    } finally { db.close(); }
  });

  await check('prompt facts profiles and resolver merge shared and user layers', async () => {
    const facts = emptyRuntimeFacts();
    facts.clockText = '<CLOCK_TEXT>';
    assert.equal(validateRuntimeFacts(facts).version, RUNTIME_FACTS_VERSION);
    assert.throws(() => validateRuntimeFacts({ ...facts, clockText: '' }), /clockText/);

    const base = emptyProfileVersion({ id: 'v1' });
    base.layers.L1.roleText = { mode: 'override', text: '<PERSONA_PROMPT>' };
    assert.deepEqual(validateProfileVersion(base), []);
    const normalized = normalizeProfileVersion(base);
    assert.equal(normalized.layers.L1.roleText.text, '<PERSONA_PROMPT>');
    assert.equal(profileKey('shared'), 'shared');
    assert.equal(profileKey('user', '100001'), 'user:100001');
    assert.throws(() => profileKey('user', 'bad'), (error) => error.code === 'PROMPT_PROFILE_INVALID');
    assert.deepEqual(normalizePromptApi({ temperature: 1, unknown: true }), { temperature: 1 });

    const shared = { activeVersionId: 'v1', versions: [{ ...base, id: 'v1' }] };
    const userVersion = emptyProfileVersion({ id: 'u1' });
    userVersion.layers.L4.personalText = { mode: 'override', text: '<PERSONAL_NOTE>' };
    const state = {
      profiles: { shared, users: { '100001': { activeVersionId: 'u1', versions: [userVersion] } }, owners: {} }
    };
    const resolved = resolvePromptProfile({
      state, subjectId: '100001', scene: 'group', gate: { userProfileAllowed: true }
    });
    assert.equal(resolved.identityText, '<PERSONA_PROMPT>');
    assert.equal(resolved.personalText, '<PERSONAL_NOTE>');
    assert.equal(resolved.contentHash, profileContentHash({
      identityText: '<PERSONA_PROMPT>', safetyCore: '', safetyAdditional: '', expression: '', protocol: '',
      usageNotes: '', blocks: {}, participation: 'medium', personalText: '<PERSONAL_NOTE>',
      personalDisclosure: false, scenes: { group: {}, private: {} }
    }));
  });

  await check('prompt postprocess keeps fixed order and stable final message hash', async () => {
    const seen = [];
    const stage = (id) => () => { seen.push(id); return { changed: id === 'expression' }; };
    const result = await runPostProcess({
      stages: { review: stage('review'), 'skill-hook': stage('skill-hook'), expression: stage('expression') },
      now: () => 0
    });
    assert.deepEqual(seen, [...POST_PROCESS_STAGE_IDS]);
    assert.equal(result.stages[0].changed, true);
    const failed = await runPostProcess({
      stages: { review: () => ({ changed: false, outcome: 'skipped', reasonCode: 'write-time-gate' }) },
      now: () => 0
    });
    assert.equal(failed.stages[1].reasonCode, 'stage-not-wired');
    assert.equal(failed.stages[2].reasonCode, 'write-time-gate');
    const left = [{ role: 'user', content: '<CHAT_EXCERPT>' }, { role: 'assistant', content: '<MODEL_REPLY>' }];
    const right = left.map((message) => ({ content: message.content, role: message.role }));
    assert.equal(finalMessagesHash(left), finalMessagesHash(right));
    assert.notEqual(finalMessagesHash(left), finalMessagesHash([{ role: 'user', content: 'other' }]));
  });

  await check('identity names tags claims and resolution accept synthetic services', async () => {
    assert.equal(normalizePersonName('  <MEMBER_NICKNAME>  '), '<MEMBER_NICKNAME>');
    assert.equal(normalizeDisplayName('<MEMBER_NICKNAME>'), '<MEMBER_NICKNAME>');
    assert.equal(normalizeTag('＃Example'), 'example');
    assert.throws(() => normalizeTag(''), /TAG_INVALID|标签不能为空/);

    const rows = [];
    const tagService = {
      addTag(input) {
        const existing = rows.find((row) => row.tag === input.tag && row.targetId === input.targetId && row.state !== 'revoked');
        if (existing && existing.state === input.state) return { changed: false, tag: existing };
        if (existing) { Object.assign(existing, input); return { changed: true, tag: existing }; }
        const tag = { ...input, scope: input.scope };
        rows.push(tag);
        return { changed: true, tag };
      },
      revokeTag(input) {
        const existing = rows.find((row) => row.tag === input.tag && row.targetId === input.targetId && row.state !== 'revoked');
        if (!existing) return { changed: false, tag: null };
        existing.state = 'revoked';
        return { changed: true, tag: existing };
      },
      listTags(filters = {}) {
        return rows.filter((row) => (!filters.tag || row.tag === filters.tag)
          && (!filters.state || row.state === filters.state)
          && (!filters.scope || (row.scope.kind === filters.scope.kind && row.scope.id === filters.scope.id)));
      }
    };
    const scope = { kind: 'chat', id: 'chat-1' };
    assert.equal(submitTag(tagService, { tag: 'Example', targetId: 'subject-1', scope }).code, 'TAG_CLAIMED');
    assert.equal(submitTag(tagService, { tag: 'example', targetId: 'subject-1', scope }).code, 'TAG_UNCHANGED');
    assert.equal(confirmTag(tagService, { tag: 'example', targetId: 'subject-1', scope }).tag.state, 'confirmed');
    assert.equal(expandTag(tagService, { tag: 'example', scope }).total, 1);
    assert.equal(listTags(tagService, { tag: 'example' }).total, 1);
    assert.equal(revokeTag(tagService, { tag: 'example', targetId: 'subject-1', scope }).code, 'TAG_REVOKED');

    const links = [];
    const claimService = {
      subjectOwners: () => [],
      linkSubject(input) {
        const existing = links.find((row) => row.personId === input.personId && row.subjectId === input.subjectId);
        if (existing && existing.state === input.state) return { changed: false, link: existing };
        const link = { ...input };
        if (existing) Object.assign(existing, link); else links.push(link);
        return { changed: true, revision: links.length, link };
      },
      revokeSubject(input) {
        const existing = links.find((row) => row.personId === input.personId && row.subjectId === input.subjectId);
        if (!existing) return { changed: false };
        existing.state = 'revoked';
        return { changed: true, revision: links.length + 1, link: existing };
      },
      listSubjectClaims: ({ state }) => links.filter((link) => link.state === state)
    };
    const claim = {
      personId: 'person-1', subjectId: 'subject-1', relation: 'owns',
      evidenceType: 'message', evidenceRef: '<MESSAGE_ID>', claimScope: { kind: 'chat', id: 'chat-1' }
    };
    assert.equal(submitSubjectClaim(claimService, claim).code, 'CLAIM_SUBMITTED');
    assert.equal(confirmSubjectClaim(claimService, { personId: 'person-1', subjectId: 'subject-1' }).code, 'CLAIM_CONFIRMED');
    assert.ok(CLAIM_STATES.includes('confirmed'));

    const person = {
      resolveAccount: (ref) => ref.id === '100001' ? { personId: 'person-1' } : null,
      findNamesByName: ({ name }) => name === '<MEMBER_NICKNAME>'
        ? [{ personId: 'person-1', platform: 'example', platformUid: '100001', chatKey: 'group:100001', name }]
        : [],
      listNamesForPerson: (personId) => personId === 'person-1'
        ? [{ name: '<MEMBER_NICKNAME>', kind: 'alias', chatKey: 'group:100001' }] : [],
      listView: (personId) => personId === 'person-1' ? {
        person: { personId: 'person-1' },
        accounts: [{ platform: 'example', platformUid: '100001', evidenceType: 'message' }],
        names: [{ name: '<MEMBER_NICKNAME>', kind: 'alias', isPrimary: true }],
        subjects: [{ subjectId: 'subject-1', relation: 'owns', state: 'confirmed' }]
      } : null
    };
    const identity = createIdentityService({ person });
    assert.equal(identity.resolveAccount({ platform: 'example', namespace: 'platform', id: '100001' }).preferredName, '<MEMBER_NICKNAME>');
    assert.equal(resolvePersonName(person, { name: '<MEMBER_NICKNAME>', chatKey: 'group:100001' }).status, 'resolved');
    assert.deepEqual(personNamesForDisplay(person, 'person-1'), ['<MEMBER_NICKNAME>']);
    assert.equal(identity.resolvePerson('person-1').relatedSubjects.count, 1);
    assert.equal(setPersonService(person), person);
    assert.equal(getPersonService(), person);
    setPersonService(null);
  });

  await check('credentials guard registry and audit avoid storing secret values', async () => {
    const sealed = { credentials: { sealed: true, refs: [] } };
    assert.equal(sealedCredentialPatch({ webSearch: { deepseek: { apiKey: '<API_KEY>' } } }, sealed), 'search.deepseek');
    assert.equal(sealedCredentialPatch({ api: { apiKey: '<API_KEY>' } }, { credentials: { sealed: false } }), null);
    const rows = listCredentialReadModel({
      providers: [{ id: 'provider-1', name: '<PROVIDER_NAME>' }],
      dshProviderKeys: { 'provider-1': '<API_KEY>' }
    }, {});
    assert.ok(rows.some((row) => row.credentialId === 'model.provider-key' && row.presence === 'present'));
    assert.equal(credentialEntry('search.deepseek').path, 'webSearch.deepseek.apiKey');
    const record = credentialAuditRecord({
      credentialId: 'search.deepseek', action: 'set', result: 'COMMITTED', reasonCode: 'TEST_REASON'
    }, () => 1000);
    assert.equal(record.actor.kind, 'owner');
    assert.equal(JSON.stringify(record).includes('<API_KEY>'), false);
    const dir = path.join(root, 'audit');
    assert.equal(appendCredentialAudit({ credentialId: 'search.deepseek', result: 'COMMITTED' }, { dir, now: () => 1000 }), true);
    assert.ok(fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8').includes('search.deepseek'));
  });

  await check('model contracts pricing and notification helpers stay pure', async () => {
    assert.equal(providerTestEndpointIdentity('https://example.invalid/v1/'), 'https://example.invalid/v1');
    assert.equal(isTrustedTransport('https://example.invalid/v1'), true);
    assert.equal(isTrustedTransport('http://example.invalid/v1'), false);
    assert.throws(() => providerTestEndpointIdentity('https://user:pass@example.invalid/v1'),
      (error) => error.code === 'PROVIDER_TEST_INVALID_INPUT');
    const input = resolveProviderTestInput({
      baseUrl: 'https://example.invalid/v1', model: 'example-model', providerId: 'provider-1'
    }, {
      providers: [{ id: 'provider-1', baseURL: 'https://example.invalid/v1' }],
      dshProviderKeys: { 'provider-1': '<API_KEY>' }
    });
    assert.equal(input.apiKey, '<API_KEY>');

    const write = applyCredentialWritePolicy({
      api: { provider: 'provider-1', apiKey: '<API_KEY>' }
    }, { api: { provider: 'provider-1' }, providers: [{ id: 'provider-1', baseURL: 'https://example.invalid/v1' }] });
    assert.equal(write.patch.api.apiKey, undefined);
    assert.equal(write.patch.dshProviderKeys['provider-1'], '<API_KEY>');
    const rejected = applyCredentialWritePolicy({
      api: { baseUrl: 'https://other.invalid/v1' }
    }, { api: { provider: 'provider-1' }, providers: [{ id: 'provider-1', baseURL: 'https://example.invalid/v1' }] });
    assert.equal(rejected.error.code, 'ENDPOINT_BINDING_REQUIRED');

    const contract = getManagedCallSiteContract('chat-agent-completion');
    assert.equal(contract.management, 'FUTURE_CONTRACT_ONLY');
    const reference = validateProviderModelReference({
      callSiteId: 'chat-agent-completion',
      reference: { providerId: 'provider-1', modelId: 'example-model', protocol: contract.protocol },
      directorySnapshot: { contractVersion: 1, provenance: 'SYNTHETIC_FIXTURE', providers: [] }
    });
    assert.equal(reference.scope, 'DECLARED_REFERENCE_CONTRACT_ONLY');

    assert.ok(listOfficialPrices().length > 0);
    assert.equal(typeof resolveModelPrice('deepseek-flash', {}).in, 'number');
    const label = modelLabel('example-vendor', 'example-model');
    assert.deepEqual(splitModelLabel(label), { vendor: 'example-vendor', model: 'example-model' });
    const price = priceAt({ in: 1, out: 2, cached: 0.5, peak: { in: 2, out: 4, cached: 1 } }, Date.UTC(2026, 0, 5, 2));
    assert.equal(typeof isPeakHour(Date.UTC(2026, 0, 5, 2)), 'boolean');
    assert.equal(Number.isFinite(tokenCost(100, 20, 30, { in: price.in, out: price.out, cached: price.cached })), true);

    assert.equal(typeof DEFAULT_NOTIFICATION_INSTRUCTIONS, 'string');
    assert.equal(notificationAllowed({ source: 'codex', status: 'completed', resultSummary: '<RESULT>' }, { enabled: true }), true);
    assert.equal(validateNotificationSettings({ notificationOrganizer: { baseUrl: 'https://example.invalid/v1' } }), undefined);
    assert.throws(() => validateNotificationSettings({ notificationOrganizer: { baseUrl: 'https://user:pass@example.invalid/v1' } }), /通知配置/);
    assert.equal(isControlledSource('codex'), true);
    assert.equal(sourceLabel('codex'), 'Codex');
    assert.equal(stripSourceTitle('Codex: <TASK_TITLE>'), '<TASK_TITLE>');
  });

  await check('tool management projects caller-supplied snapshots without executors', async () => {
    const descriptions = listBuiltinToolDescriptions();
    assert.ok(descriptions.length > 0);
    const empty = projectToolManagement();
    assert.equal(empty.tools.length, descriptions.length);
    assert.equal(empty.tools.every((row) => row.states.executionAuthorized === 'not-evaluated'), true);
    const definition = Object.freeze({
      id: 'send_message', name: '<TOOL_NAME>', description: '<TOOL_DESCRIPTION>',
      parameters: Object.freeze({ type: 'object' }), category: 'messaging', defaultEnabled: true
    });
    const projected = projectToolManagement({
      registryDefinitions: [definition],
      builtinDefinitions: [definition],
      sessionVisibleToolIds: ['send_message'],
      toolsConfig: { enabled: true }
    });
    const row = projected.tools.find((entry) => entry.toolId === 'send_message');
    assert.equal(row.states.registered, 'registered');
    assert.equal(row.states.sessionVisible, 'visible');
    assert.equal(row.states.declared, 'confirmed');
    assert.equal(row.sourceBinding, 'caller-bound-builtin-definition');
    assert.equal(row.inputSchema.value.type, 'object');
    assert.equal(row.execute, undefined);
    assert.throws(() => projectToolManagement({ sessionVisibleToolIds: ['send_message'] }), /invalid-tool-management-snapshot/);
    assert.equal(JSON.stringify(projected).includes('<API_KEY>'), false);
  });

  console.log(JSON.stringify({ status: 'PASS', checks }));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

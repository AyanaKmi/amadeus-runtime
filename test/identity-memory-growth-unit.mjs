import assert from 'node:assert/strict';
import {
  makeAccountRef, isAccountRef, accountRefKey, sameAccountRef,
  makeChatRef, makeProvisionalIdentity, isProvisional
} from '../src/identity/references.js';
import { buildIdentityGovernance, GOVERNANCE_CODE } from '../src/identity/governance.js';
import { PersonService } from '../src/identity/person.js';
import { emptyState, settings, settingsPatch, cleanText, purgeMaterials } from '../src/bot/growth/schema.js';
import { reviewSettings, reviewSettingsPatch, generationDecision } from '../src/bot/review/policy.js';
import { COGNITION_DOMAIN, COGNITION_COLLECTIONS, COGNITION_TABLES, COGNITION_MIGRATIONS, COGNITION_HISTORY_LIMIT } from '../src/storage/cognition/schema.js';

let checks = 0;
const check = (name, fn) => { fn(); checks++; console.log('PASS', name); };

check('identity references keep placeholder ids stable and scoped', () => {
  const account = makeAccountRef({ platform: 'example', id: 'user-1' });
  const same = makeAccountRef({ platform: 'example', id: 'user-1' });
  assert.equal(isAccountRef(account), true);
  assert.equal(sameAccountRef(account, same), true);
  assert.equal(accountRefKey(account), accountRefKey(same));
  assert.throws(
    () => makeAccountRef({ platform: 'example', id: 'user-1', namespace: 'chat', scope: {} }),
    (error) => error.code === 'INVALID_IDENTITY_REF'
  );
  const chat = makeChatRef({ platform: 'local', kind: 'private', id: 'chat-1' });
  assert.equal(chat.kind, 'private');
  const provisional = makeProvisionalIdentity({
    platform: 'example', displayName: '<MEMBER_NICKNAME>',
    source: { chatKey: 'local:<OWNER_ID>', mid: '<MESSAGE_ID>' }
  });
  assert.equal(isProvisional(provisional), true);
});

check('identity governance reports conflicts from read-only snapshot', () => {
  const governance = buildIdentityGovernance({
    persons: [{ personId: 'person-1', mergedInto: null }],
    accounts: [{ personId: 'person-1', platform: 'example', platformUid: 'user-1', state: 'confirmed' }],
    subjects: [{ subjectId: 'subject-1', displayName: '<SUBJECT_NAME>', identities: [{ kind: 'platform', externalId: 'user-1' }] }],
    subjectLinks: [{ personId: 'person-1', subjectId: 'subject-1', relation: 'owns', state: 'confirmed' }]
  });
  assert.equal(governance.counts.persons, 1);
  assert.ok(Array.isArray(governance.conflicts));
  assert.ok(governance.conflicts.every((item) => !String(item.code).includes('undefined')));
  assert.ok(GOVERNANCE_CODE.PERSON_MERGED);
});

check('PersonService is injection-only and rejects unstable account refs', () => {
  const calls = [];
  const service = new PersonService({
    repository: {
      resolveAccount(input) { calls.push(input); return input.platformUid === 'user-1' ? { personId: 'person-1' } : null; },
      requirePerson() { return { personId: 'person-1', mergedInto: null }; },
      canonicalOf() { return { personId: 'person-1' }; }
    }
  });
  assert.equal(service.resolveAccount(makeAccountRef({ platform: 'example', id: 'user-1' })).personId, 'person-1');
  assert.throws(() => service.resolveAccount(makeAccountRef({
    platform: 'example', id: 'chat-1', namespace: 'chat', scope: { chatKey: 'local:<OWNER_ID>' }
  })), (error) => error.code === 'PERSON_UNSTABLE_ACCOUNT_REF');
  assert.equal(calls.length, 1);
  assert.equal(service.resolveById('person-1').sourcePersonId, 'person-1');
});

check('evidence memory schema validates settings and redacts sensitive text', () => {
  const initial = settings({ batchSize: 999, maxJobsPerDay: 0 });
  assert.equal(initial.batchSize, 50);
  assert.equal(initial.maxJobsPerDay, 1);
  assert.throws(() => settingsPatch({ unknown: 1 }), /invalid-growth-input/i);
  const cleaned = cleanText('apiKey: secret-value-123 https://example.invalid/path');
  assert.equal(cleaned, 'apiKey: [已隐藏凭据] [链接已省略]');
  assert.ok(!cleaned.includes('secret-value-123'));
  assert.ok(!/example\.invalid/.test(cleaned));
});

check('evidence revocation cascades to episodes, insights, usages and jobs', () => {
  const state = emptyState();
  state.materials = [{ id: 'material-1', sourceKey: 'source-1', timestamp: 100 }];
  state.episodes = [{ id: 'episode-1', evidence: [{ materialId: 'material-1' }] }];
  state.insights = [
    { id: 'insight-1', evidenceIds: ['episode-1'], counterEvidenceIds: [], supersedesId: null, replacementId: null },
    { id: 'insight-2', evidenceIds: [], counterEvidenceIds: [], supersedesId: 'insight-1', replacementId: null }
  ];
  state.usages = [{ insightId: 'insight-1' }, { insightId: 'insight-2' }];
  state.jobs = [{ materialIds: ['material-1'], status: 'queued' }];
  const result = purgeMaterials(state, new Set(['material-1']), 1000);
  assert.deepEqual(result, { materials: 1, episodes: 1, insights: 2 });
  assert.equal(state.materials.length, 0);
  assert.equal(state.episodes.length, 0);
  assert.equal(state.insights.length, 0);
  assert.equal(state.jobs[0].status, 'cancelled');
  assert.equal(state.jobs[0].reason, 'evidence-deleted');
  assert.equal(state.tombstones[0].sourceKey, 'source-1');
});

check('review generation policy gates on evidence, fingerprint and conflicts', () => {
  const config = reviewSettings({ enabled: true, autoGenerate: true, minMaterials: 2, minCases: 2 });
  assert.throws(() => reviewSettingsPatch({ unknown: 1 }), /invalid-settings/);
  const entries = [
    { type: 'material', ref: 'm1', stamp: '1', time: 0 },
    { type: 'material', ref: 'm2', stamp: '2', time: 0 }
  ];
  const snapshot = { kind: 'digest', fingerprint: 'fp-1', items: entries.map((e) => ({ ...e })), manifest: { entries } };
  assert.equal(generationDecision(snapshot, null, config, 1000, true).ready, true);
  assert.equal(generationDecision(snapshot, null, config, 1000, false).reason, 'manual');
  assert.equal(generationDecision(snapshot, { fingerprint: 'fp-1', createdAt: 0, manifest: { entries } }, config, 1000, true).reason, 'unchanged');
  assert.equal(generationDecision({ ...snapshot, items: [] , manifest: { entries: [] } }, null, config, 1000, true).reason, 'no-evidence');
});

check('cognition schema exposes domains, collections, migrations and history limit', () => {
  assert.deepEqual(COGNITION_DOMAIN, { PROFILES: 'profiles', GROWTH: 'growth', MEMORY: 'memory' });
  assert.ok(Array.isArray(COGNITION_COLLECTIONS.growth));
  assert.deepEqual(COGNITION_TABLES, ['cognition_documents', 'cognition_document_revisions', 'cognition_index']);
  assert.ok(Array.isArray(COGNITION_MIGRATIONS) && COGNITION_MIGRATIONS.length >= 1);
  const migrationKeys = COGNITION_MIGRATIONS.map((migration) => `${migration.component}@${migration.version}`);
  assert.equal(new Set(migrationKeys).size, migrationKeys.length, 'cognition migrations must be unique per component and version');
  assert.equal(new Set(COGNITION_MIGRATIONS.map((migration) => migration.id)).size, COGNITION_MIGRATIONS.length, 'cognition migration ids must be unique');
  const versions = COGNITION_MIGRATIONS.map((migration) => migration.version);
  assert.deepEqual(versions, [...versions].sort((a, b) => a - b), 'cognition migrations must be registered in ascending version order');
  assert.ok(COGNITION_MIGRATIONS.every((migration) => migration.component === 'cognition'));
  const baseline = COGNITION_MIGRATIONS[0];
  assert.equal(baseline.version, 1);
  assert.equal(baseline.id, 'cognition:1:baseline');
  assert.match(baseline.checksum, /^[0-9a-f]{64}$/);
  assert.match(baseline.sql, /CREATE TABLE cognition_documents\b/);
  assert.match(baseline.sql, /CREATE TABLE cognition_document_revisions\b/);
  assert.match(baseline.sql, /CREATE TABLE cognition_index\b/);
  assert.match(baseline.sql, /CREATE INDEX idx_cognition_index_chat\b/);
  assert.match(baseline.sql, /CREATE INDEX idx_cognition_index_status\b/);
  assert.match(baseline.sql, /CREATE INDEX idx_cognition_index_updated\b/);
  assert.match(baseline.sql, /CREATE INDEX idx_cognition_revisions_domain_created\b/);
  assert.match(baseline.sql, /primary key \(domain, revision\)/i);
  assert.match(baseline.sql, /state_gzip blob/i);
  assert.ok(COGNITION_HISTORY_LIMIT > 0);
});

console.log(JSON.stringify({ status: 'PASS', checks }));

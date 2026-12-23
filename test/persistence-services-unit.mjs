import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GrowthFileStore } from '../src/bot/growth/file-store.js';
import { validateSynthesis } from '../src/bot/growth/synthesis.js';
import { emptyState } from '../src/bot/growth/schema.js';
import { buildEvidence, validateReport } from '../src/bot/review/evidence.js';
import { GrowthReviewService } from '../src/bot/review/service.js';
import { openMemoryStorageSync } from '../src/storage/memory/index.js';
import { openDatabase } from '../src/storage/db.js';
import { migrateSync } from '../src/storage/migrations.js';
import { CORE_MIGRATIONS } from '../src/storage/migrations/core.js';
import { COGNITION_MIGRATIONS, COGNITION_DOMAIN } from '../src/storage/cognition/schema.js';
import { CognitionRepository } from '../src/storage/cognition/repository.js';
import { SqliteDocumentStore } from '../src/storage/cognition/store.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-public-services-'));
let checks = 0;
const check = async (name, fn) => { await fn(); checks++; console.log('PASS', name); };

try {
  await check('GrowthFileStore reads, transacts and verifies placeholder state', async () => {
    const dir = path.join(root, 'growth');
    fs.mkdirSync(dir, { recursive: true });
    const db = openDatabase({ file: path.join(dir, 'growth.db'), dataDir: dir });
    try {
      migrateSync(db, { registry: [...CORE_MIGRATIONS, ...COGNITION_MIGRATIONS] });
      const repository = new CognitionRepository(db);
      const stateBackend = new SqliteDocumentStore({
        repository, domain: COGNITION_DOMAIN.GROWTH,
        fallback: emptyState, writer: 'growth'
      });
      const store = new GrowthFileStore({ directory: dir, stateBackend });
      const initial = await store.read();
      assert.equal(initial.revision, 0);
      await store.transact((state) => {
        state.materials.push({ id: 'material-1', sourceKey: '<SOURCE_KEY>', timestamp: 1 });
      });
      const next = await store.read();
      assert.equal(next.revision, 1);
      assert.equal(next.materials[0].id, 'material-1');
    } finally { db.close(); }
  });

  await check('validateSynthesis treats model output as quote-bound proposals', async () => {
    const materials = [{ id: 'material-1', subjectId: '1000001', text: '<CHAT_EXCERPT> alpha beta' }];
    const result = validateSynthesis({
      episodes: [{ key: 'e1', subjectId: '1000001', summary: '<EPISODE_SUMMARY>', evidence: [{ materialId: 'material-1', quote: 'alpha' }] }],
      insights: [{ subjectId: '1000001', episodeKeys: ['e1'], contexts: ['any'], topic: '<TOPIC>', claim: '<CLAIM>', specificity: 'specific', examples: [{ label: '<EXAMPLE>', episodeKeys: ['e1'] }], action: 'create' }],
      suggestions: []
    }, materials);
    assert.equal(result.episodes.length, 1);
    assert.equal(result.insights.length, 1);
    assert.throws(() => validateSynthesis({
      episodes: [{ key: 'e1', subjectId: '1000001', summary: '<EPISODE_SUMMARY>', evidence: [{ materialId: 'material-1', quote: 'not-in-source' }] }],
      insights: [], suggestions: []
    }, materials), /invalid-evidence/);
  });

  await check('review evidence manifest and report validation use reference stamps', async () => {
    const state = emptyState();
    const chatKey = 'local:<OWNER_ID>';
    state.materials = [{ id: 'material-1', chatKey, subjectId: '1000001', text: '<CHAT_EXCERPT>', createdAt: 500, updatedAt: 500, redacted: false }];
    const snapshot = buildEvidence(state, { chatKey, kind: 'digest', from: 0, to: 2000 });
    assert.equal(snapshot.items.length, 1);
    assert.ok(snapshot.fingerprint);
    const report = validateReport({
      observations: [{ text: '<OBSERVATION>', evidenceRefs: [snapshot.items[0].ref] }],
      hypotheses: [], alternatives: [], nextSteps: []
    }, snapshot);
    assert.equal(report.observations.length, 1);
    assert.equal(typeof GrowthReviewService, 'function');
  });

  await check('memory SQLite storage stores and reads synthetic impressions', async () => {
    const dir = path.join(root, 'memory');
    fs.mkdirSync(dir, { recursive: true });
    const store = openMemoryStorageSync({ dataDir: dir, file: path.join(dir, 'memory.db') });
    try {
      const chatKey = 'local:<OWNER_ID>';
      const put = store.repo.putMember({
        chatKey, userId: '<USER_ID>', name: '<MEMBER_NICKNAME>',
        impressions: [{ content: '<IMPRESSION_TEXT>' }]
      });
      assert.ok(put.revision >= 1);
      const member = store.repo.getMember(chatKey, '<USER_ID>');
      assert.equal(member.impressions[0].content, '<IMPRESSION_TEXT>');
      assert.equal(store.backend, 'sqlite');
    } finally { store.close(); }
  });

  await check('cognition document store persists revisions and rebuilds index', async () => {
    const dir = path.join(root, 'cognition');
    fs.mkdirSync(dir, { recursive: true });
    const db = openDatabase({ file: path.join(dir, 'cognition.db'), dataDir: dir });
    try {
      migrateSync(db, { registry: [...CORE_MIGRATIONS, ...COGNITION_MIGRATIONS] });
      const repo = new CognitionRepository(db);
      const store = new SqliteDocumentStore({
        repository: repo, domain: COGNITION_DOMAIN.GROWTH,
        fallback: () => ({ revision: 0, materials: [], episodes: [], insights: [], jobs: [], usages: [] })
      });
      assert.equal(store.load().revision, 0);
      const saved = store.save({ revision: 1, materials: [{ id: 'material-1', chatKey: 'local:<OWNER_ID>', text: '<CHAT_EXCERPT>', createdAt: 1, updatedAt: 1 }], episodes: [], insights: [], jobs: [], usages: [] });
      assert.equal(saved.changed, true);
      assert.equal(store.load().materials.length, 1);
      assert.ok(repo.historyStats().total >= 1);
    } finally { db.close(); }
  });

  console.log(JSON.stringify({ status: 'PASS', checks }));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

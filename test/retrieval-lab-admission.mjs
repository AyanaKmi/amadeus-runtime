// Agent E: evidence admission feature and three-layer tests.
import assert from 'node:assert/strict';
import {
  computeAdmissionFeatures, evaluateAdmission, threeLayerDecision,
  normalizeAdmissionPolicy, DEFAULT_ADMISSION_POLICY,
} from '../labs/retrieval/src/admission.mjs';
import { LexicalIndex } from '../labs/retrieval/src/lexical.mjs';

let checks = 0;
const check = (name, fn) => {
  try { fn(); checks += 1; console.log(`ok ${checks} - ${name}`); } catch (err) {
    console.error(`FAIL - ${name}: ${err?.stack ?? err}`); process.exitCode = 1;
  }
};

const corpus = {
  items: [
    {
      itemId: 'active-1', docId: 'doc-1', title: 'Sync Conflict Policy',
      text: 'sync.conflictPolicy default is keep-both; maxRetries is 3.', authority: 'official',
      identity: 'administered', category: 'tech', status: 'active', effectiveUntil: null, contradicts: [],
    },
    {
      itemId: 'active-2', docId: 'doc-2', title: 'Sync Related',
      text: 'sync conflict notes are renamed with suffix.', authority: 'official',
      identity: 'administered', category: 'tech', status: 'active', effectiveUntil: null, contradicts: [],
    },
    {
      itemId: 'old-1', docId: 'doc-old', title: 'Old Sync Conflict Policy',
      text: 'sync.conflictPolicy default is overwrite in old version.', authority: 'first_party',
      identity: 'administered', category: 'tech', status: 'superseded', effectiveUntil: '2026-01-01', contradicts: [],
    },
    {
      itemId: 'conflict-1', docId: 'doc-c', title: 'Community Sync Conflict Policy',
      text: 'sync.conflictPolicy default is merge; community claim.', authority: 'community',
      identity: 'ai_summary', category: 'tech', status: 'active', effectiveUntil: null,
      contradicts: ['active-1'],
    },
    {
      itemId: 'multi-a', docId: 'doc-m1', title: 'Battery Storage Charge',
      text: 'Charge the e-bike battery to 60 percent for long-term storage.', authority: 'official',
      identity: 'administered', category: 'other', status: 'active', effectiveUntil: null, contradicts: [],
    },
    {
      itemId: 'multi-b', docId: 'doc-m2', title: 'Battery Storage Temperature',
      text: 'Store the battery between 10 and 25 degrees.', authority: 'official',
      identity: 'administered', category: 'other', status: 'active', effectiveUntil: null, contradicts: [],
    },
  ],
  chunks: [
    { chunkId: 'active-1#c0', itemId: 'active-1', ordinal: 0, text: 'sync.conflictPolicy default is keep-both; maxRetries is 3.' },
    { chunkId: 'active-2#c0', itemId: 'active-2', ordinal: 0, text: 'sync conflict notes are renamed with suffix.' },
    { chunkId: 'old-1#c0', itemId: 'old-1', ordinal: 0, text: 'sync.conflictPolicy default is overwrite in old version.' },
    { chunkId: 'conflict-1#c0', itemId: 'conflict-1', ordinal: 0, text: 'sync.conflictPolicy default is merge; community claim.' },
    { chunkId: 'multi-a#c0', itemId: 'multi-a', ordinal: 0, text: 'Charge the e-bike battery to 60 percent for long-term storage.' },
    { chunkId: 'multi-b#c0', itemId: 'multi-b', ordinal: 0, text: 'Store the battery between 10 and 25 degrees.' },
  ],
};
const lexicalIndex = new LexicalIndex({ corpus, evalDate: '2026-12-17' });
const textMap = new Map(corpus.items.map((i) => [i.itemId, `${i.title}\n${i.text}`]));

check('default policy is diagnostic-only and never changes admission', () => {
  assert.equal(DEFAULT_ADMISSION_POLICY.mode, 'diagnostic');
  const p = normalizeAdmissionPolicy({});
  assert.equal(p.mode, 'diagnostic');
  const features = computeAdmissionFeatures({
    query: '`sync.conflictPolicy` 默认值是什么？',
    target: 'item',
    ranking: [{ itemId: 'active-1', score: 0.9 }, { itemId: 'active-2', score: 0.3 }],
    lexicalRanking: [{ itemId: 'active-1', score: 3 }, { itemId: 'active-2', score: 1 }],
    denseRanking: [{ itemId: 'active-1', score: 0.9 }, { itemId: 'active-2', score: 0.4 }],
    candidateTextById: textMap, lexicalIndex, corpus, evalDate: '2026-12-17',
  });
  assert.ok(features.lexicalCoverage > 0);
  assert.equal(features.identifierCoverage, 1);
  assert.ok(features.top1Top2Margin > 0);
  assert.equal(features.denseBm25Top1Agreement, true);
  assert.equal(features.topItemId, 'active-1');
  const diag = evaluateAdmission(features, { mode: 'diagnostic', minIdentifierCoverage: 1, minLexicalCoverage: 0.99 });
  assert.equal(diag.mode, 'diagnostic');
  assert.equal(diag.admitted, true);
  assert.equal(diag.admissionDecision, 'diagnostic_only_no_rejection');
  assert.deepEqual(diag.reasons, []);
  assert.equal(diag.diagnosticSufficient, false);
  assert.ok(diag.diagnosticReasons.includes('low_lexical_coverage'));
});

check('enforce mode is opt-in and rejects missing identifier / low lexical coverage', () => {
  const features = computeAdmissionFeatures({
    query: '`unknown.configKey` 默认值',
    target: 'item',
    ranking: [{ itemId: 'active-2', score: 0.8 }, { itemId: 'active-1', score: 0.2 }],
    lexicalRanking: [{ itemId: 'active-2', score: 2 }],
    denseRanking: [{ itemId: 'active-2', score: 0.7 }],
    candidateTextById: textMap, lexicalIndex, corpus, evalDate: '2026-12-17',
  });
  assert.equal(features.identifierCoverage, 0);
  assert.ok(features.missingRequiredConditions.some((c) => c.startsWith('missing_identifiers:')));
  const diag = evaluateAdmission(features, { mode: 'diagnostic' });
  assert.equal(diag.admitted, true);
  assert.equal(diag.diagnosticSufficient, false);
  const enforce = evaluateAdmission(features, { mode: 'enforce', minIdentifierCoverage: 0.5 });
  assert.equal(enforce.mode, 'enforce');
  assert.equal(enforce.admitted, false);
  assert.ok(enforce.reasons.includes('missing_identifier'));
  const enforceLex = evaluateAdmission(features, { mode: 'enforce', minIdentifierCoverage: 0, minLexicalCoverage: 0.99 });
  assert.equal(enforceLex.admitted, false);
  assert.ok(enforceLex.reasons.includes('low_lexical_coverage'));
});

check('margin, dense/BM25 agreement, and multi-source/multi-evidence features', () => {
  const features = computeAdmissionFeatures({
    query: 'How should a Northwind e-bike battery be charged and stored for long-term storage?',
    target: 'item',
    ranking: [{ itemId: 'multi-a', score: 0.8 }, { itemId: 'multi-b', score: 0.4 }, { itemId: 'active-1', score: 0.1 }],
    lexicalRanking: [{ itemId: 'multi-a', score: 2 }, { itemId: 'multi-b', score: 1 }],
    denseRanking: [{ itemId: 'multi-b', score: 0.8 }, { itemId: 'multi-a', score: 0.6 }],
    candidateTextById: textMap, lexicalIndex, corpus, evalDate: '2026-12-17',
  });
  assert.equal(features.denseBm25Top1Agreement, false);
  assert.ok(features.top1Top2Margin > 0);
  assert.ok(features.denseBm25OverlapAt5 > 0);
  assert.ok(features.multiEvidenceTop1TermCoverage > 0);
  assert.ok(features.multiEvidenceUnionTermCoverage >= features.multiEvidenceTop1TermCoverage);
  assert.ok(features.multiEvidenceGain >= 0);
  assert.ok(features.distinctDocumentsInCandidates >= 2);
  assert.ok(features.multiEvidenceUnionIdentifierCoverage === null || features.multiEvidenceUnionIdentifierCoverage >= 0);
});

check('version/time conflict uses corpus metadata (superseded sibling + contradictions)', () => {
  const staleFeatures = computeAdmissionFeatures({
    query: 'What is the current default of `sync.conflictPolicy`?',
    target: 'item',
    ranking: [{ itemId: 'active-1', score: 0.8 }, { itemId: 'active-2', score: 0.1 }],
    lexicalRanking: [{ itemId: 'active-1', score: 2 }],
    denseRanking: [{ itemId: 'active-1', score: 0.8 }],
    candidateTextById: textMap, lexicalIndex, corpus, evalDate: '2026-12-17',
  });
  assert.equal(staleFeatures.versionTimeConflict, true);
  assert.ok(staleFeatures.conflictSignals.includes('stale_sibling_high_overlap'));
  assert.ok(staleFeatures.staleSiblingIds.includes('old-1'));
  const conflictFeatures = computeAdmissionFeatures({
    query: '`sync.conflictPolicy` default',
    target: 'item',
    ranking: [{ itemId: 'active-1', score: 0.8 }, { itemId: 'conflict-1', score: 0.5 }],
    lexicalRanking: [{ itemId: 'active-1', score: 2 }],
    denseRanking: [{ itemId: 'active-1', score: 0.8 }],
    candidateTextById: textMap, lexicalIndex, corpus, evalDate: '2026-12-17',
  });
  assert.equal(conflictFeatures.versionTimeConflict, true);
  assert.ok(conflictFeatures.conflictSignals.includes('conflicting_candidates_in_top'));
  const rejectConflict = evaluateAdmission(conflictFeatures, { mode: 'enforce', requireNoVersionTimeConflict: true });
  assert.ok(rejectConflict.reasons.includes('version_time_conflict'));
  assert.equal(rejectConflict.admitted, false);
});

check('missing quantity condition and opt-in linear classifier', () => {
  const features = computeAdmissionFeatures({
    query: 'What is the default value 5 N·m for the active config?',
    target: 'item',
    ranking: [{ itemId: 'active-1', score: 0.9 }],
    lexicalRanking: [{ itemId: 'active-1', score: 2 }],
    denseRanking: [{ itemId: 'active-1', score: 0.9 }],
    candidateTextById: new Map([['active-1', 'sync.conflictPolicy default is keep-both; maxRetries is 3.']]),
    lexicalIndex, corpus, evalDate: '2026-12-17',
  });
  assert.ok(features.missingRequiredConditions.includes('missing_quantity'));
  const classifierPolicy = normalizeAdmissionPolicy({
    mode: 'enforce',
    minIdentifierCoverage: 0,
    classifier: { weights: { lexicalCoverage: 0.01, denseBm25Top1Agreement: 0.01 }, bias: -10, threshold: 0.5 },
  });
  const res = evaluateAdmission(features, classifierPolicy);
  assert.ok(res.classifierScore != null && res.classifierScore < 0.5);
  assert.ok(res.reasons.includes('low_classifier_score'));
  assert.equal(res.admitted, false);
});

check('three layers keep candidate recall / admission / model answer separate', () => {
  const features = computeAdmissionFeatures({
    query: '`sync.conflictPolicy` default',
    target: 'item',
    ranking: [{ itemId: 'active-1', score: 0.9 }],
    lexicalRanking: [{ itemId: 'active-1', score: 2 }],
    denseRanking: [{ itemId: 'active-1', score: 0.9 }],
    candidateTextById: textMap, lexicalIndex, corpus, evalDate: '2026-12-17',
  });
  const layers = threeLayerDecision({ features, policy: { mode: 'diagnostic' }, candidateCount: 1 });
  assert.equal(layers.candidateLayer.layer, 'candidate_recall');
  assert.equal(layers.candidateLayer.recalled, true);
  assert.equal(layers.admissionLayer.layer, 'evidence_admission');
  assert.equal(layers.admissionLayer.admitted, true);
  assert.equal(layers.answerLayer.layer, 'model_answer');
  assert.equal(layers.answerLayer.status, 'NOT_RUN');
  assert.match(layers.admissionLayer.features.semantics, /diagnostic_features_not_factual/);
});

console.log(`admission checks: ${checks} passed`);

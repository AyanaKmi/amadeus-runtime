#!/usr/bin/env node
// Independent temporary Document RAG reuse example.
//
// Uses only the public package subpath `amadeus-runtime/document-rag` with
// explicit synthetic scope and in-memory text: no file reads, persistence,
// Python worker, network, model or credentials. Run from the repository root:
// node examples/document-rag.mjs

import assert from 'node:assert/strict';
import {
  createPublicDocumentRag,
  renderCitation,
  validateCitationLocator
} from 'amadeus-runtime/document-rag';

const NOW = 1_800_000_000_000;
const SCOPE_A = Object.freeze({ chatKey: 'local:alpha', sessionId: 'sess-a' });
const SCOPE_B = Object.freeze({ chatKey: 'local:beta', sessionId: 'sess-b' });

const rag = createPublicDocumentRag({
  now: () => NOW,
  semantic: false,
  authorize: async () => true
});

try {
  const added = await rag.addDocument({
    refId: 'doc-refund',
    scope: SCOPE_A,
    title: 'Synthetic Handbook.md',
    format: 'md',
    revision: 'rev-1',
    text: [
      '# Synthetic Handbook',
      '',
      '## Refund',
      '',
      'Workshop passes are refundable within 14 days of purchase.',
      '',
      '## Shipping',
      '',
      'Physical orders ship within 3 business days.'
    ].join('\n')
  });
  assert.equal(added.ok, true);
  assert.equal(added.persisted, false);
  assert.ok(added.chunkCount > 0);

  const found = await rag.search('refund window 14 days', {
    scope: SCOPE_A,
    topK: 2,
    mode: 'lexical'
  });
  assert.equal(found.ok, true);
  assert.ok(found.results.length > 0);
  const hit = found.results[0];
  assert.equal(hit.refId, 'doc-refund');
  assert.equal(validateCitationLocator(hit.citation), true);
  const label = renderCitation({ citation: hit.citation });
  assert.equal(hit.label, label);
  assert.ok(label.includes('Synthetic Handbook.md'));

  // Scope isolation: another chat/session cannot see the document.
  const isolated = await rag.search('refund window 14 days', {
    scope: SCOPE_B,
    topK: 2,
    mode: 'lexical'
  });
  assert.equal(isolated.ok, true);
  assert.equal(isolated.results.length, 0);

  const revoked = rag.revoke('doc-refund', SCOPE_A);
  assert.equal(revoked.ok, true);
  assert.ok(revoked.removed >= 1);

  const afterRevoke = await rag.search('refund window 14 days', {
    scope: SCOPE_A,
    topK: 2,
    mode: 'lexical'
  });
  assert.equal(afterRevoke.results.length, 0);

  console.log(
    `DOCUMENT RAG REUSE OK: ref=${hit.refId} chunk=${hit.chunkId} citation=${JSON.stringify(label)} revoked=true`
  );
} finally {
  rag.clear();
}

// Public document RAG consumer unit test.
// Offline and deterministic: synthetic documents / extracted shapes only, no
// Python, no network, no real files, no user data, no data directory writes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createPublicDocumentRag,
  decorateSearchResult,
  extractAndAdd,
  mapExtractedDocument,
  toPublicDocumentRagError
} from '../src/capabilities/rag/public-document-rag.js';
import {
  buildCitationLocator,
  renderCitation,
  validateCitationLocator
} from '../src/capabilities/rag/citation-locator.js';
import {
  createTemporaryDocumentRag,
  TempRagError
} from '../src/capabilities/rag/temporary-document-rag.js';
import {
  DocumentWorkerError,
  validateExtractResult
} from '../src/capabilities/files/document-worker-client.js';

const NOW = 1_700_000_000_000;
const SCOPE_A = Object.freeze({ chatKey: 'local:alpha', sessionId: 'sess-a' });
const SCOPE_B = Object.freeze({ chatKey: 'local:beta', sessionId: 'sess-b' });

function makeConsumer(extra = {}) {
  return createPublicDocumentRag({
    now: () => NOW,
    semantic: false,
    authorize: async () => true,
    ...extra
  });
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('synthetic md add -> search preserves formal facts, locator, citation and label', async () => {
  const input = {
    refId: 'doc-md',
    scope: SCOPE_A,
    title: 'Handbook.md',
    format: 'md',
    revision: 'rev-md',
    text: [
      '# Handbook',
      '',
      '## Refund',
      '',
      'Refund window is 14 days from purchase. Keep the receipt.',
      '',
      '## Shipping',
      '',
      'Shipping takes 3 days.'
    ].join('\n')
  };
  const consumer = makeConsumer();
  const added = await consumer.addDocument(input);
  assert.equal(added.ok, true);
  assert.equal(added.refId, 'doc-md');
  assert.equal(added.format, 'md');
  assert.equal(added.revision, 'rev-md');
  assert.ok(added.chunkCount > 0);
  assert.equal(added.persisted, false);
  assert.ok(added.expiresAt > NOW);

  const query = 'refund window 14 days';
  const options = { scope: SCOPE_A, topK: 3, mode: 'lexical' };
  const result = await consumer.search(query, options);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'OK');
  assert.equal(result.effectiveMode, 'lexical');
  assert.equal(result.degraded, null);
  assert.equal(result.ran, true);
  assert.equal(result.persisted, false);
  assert.equal(result.query, query);
  assert.equal(result.mode, 'lexical');
  assert.deepEqual(result.scope, SCOPE_A);
  assert.ok(result.results.length > 0);

  const hit = result.results[0];
  assert.equal(hit.refId, 'doc-md');
  assert.equal(hit.sourceType, 'temp_document');
  assert.equal(hit.title, 'Handbook.md');
  assert.ok(hit.score > 0);
  assert.equal(hit.lexicalScore, hit.score);
  assert.equal(hit.semanticScore, null);
  assert.deepEqual(hit.locator.lineRange, { start: 5, end: 5 });
  assert.ok(hit.headingPath.includes('Refund'));
  assert.equal(hit.titlePath[0], 'Handbook.md');
  assert.equal(hit.citation.sourceType, 'temp_document');
  assert.equal(hit.citation.sourceId, 'doc-md');
  assert.equal(hit.citation.title, 'Handbook.md');
  assert.equal(hit.citation.chunkId, hit.chunkId);
  assert.equal(hit.citation.revision, 'rev-md');
  assert.equal(validateCitationLocator(hit.citation), true);
  for (const key of ['page', 'sheet', 'rowRange', 'slide', 'paragraph']) {
    assert.equal(Object.hasOwn(hit.citation, key), false, `md citation must not invent ${key}`);
  }
  assert.equal(hit.label, renderCitation({ citation: hit.citation }));
  assert.ok(hit.label.includes('Handbook.md'));
  assert.deepEqual(result.citations[0], buildCitationLocator(hit.citation));

  // Ranking / scores / statuses come from the formal RAG implementation.
  const direct = createTemporaryDocumentRag({
    now: () => NOW,
    semantic: false,
    authorize: async () => true
  });
  await direct.addDocument(input);
  const directResult = await direct.search(query, options);
  const shape = value => value.results.map(item => ({
    refId: item.refId,
    chunkId: item.chunkId,
    score: item.score,
    lexicalScore: item.lexicalScore,
    semanticScore: item.semanticScore,
    locator: item.locator
  }));
  assert.deepEqual(shape(result), shape(directResult));
  for (const key of ['ok', 'status', 'effectiveMode', 'degraded', 'ran', 'persisted', 'query', 'mode', 'scope', 'truncated']) {
    assert.deepEqual(result[key], directResult[key], `formal fact changed: ${key}`);
  }
});

test('synthetic xlsx segments keep sheet/rowRange locator and renderCitation label', async () => {
  const consumer = makeConsumer();
  const added = await consumer.addDocument({
    refId: 'doc-xlsx',
    scope: SCOPE_A,
    title: 'Quotes.xlsx',
    format: 'xlsx',
    revision: 'rev-xlsx',
    segments: [
      { index: 0, kind: 'row', locator: { sheet: 'Quote', row: 1 }, text: 'Item | Amount' },
      { index: 1, kind: 'row', locator: { sheet: 'Quote', row: 7 }, text: 'Quarterly total alpha 98000' }
    ]
  });
  assert.equal(added.ok, true);
  assert.equal(added.format, 'xlsx');
  assert.equal(added.persisted, false);

  const result = await consumer.search('alpha 98000', { scope: SCOPE_A, topK: 2, mode: 'lexical' });
  assert.equal(result.ok, true);
  assert.equal(result.results.length, 1);
  const hit = result.results[0];
  assert.equal(hit.refId, 'doc-xlsx');
  assert.deepEqual(hit.locator, { sheet: 'Quote', rowRange: { start: 7, end: 7 } });
  assert.equal(hit.citation.sheet, 'Quote');
  assert.deepEqual(hit.citation.rowRange, { start: 7, end: 7 });
  assert.equal(hit.citation.revision, 'rev-xlsx');
  assert.equal(hit.citation.title, 'Quotes.xlsx');
  assert.equal(validateCitationLocator(hit.citation), true);
  assert.equal(hit.label, renderCitation({ citation: hit.citation }));
  assert.ok(hit.label.includes('工作表 Quote'));
  assert.ok(hit.label.includes('第7-7行'));
  assert.equal(Object.hasOwn(hit.citation, 'page'), false);
});

test('scope isolation and revoke/clear/inspect lifecycle forward formal semantics', async () => {
  const consumer = makeConsumer();
  const addedA = await consumer.addDocument({
    refId: 'shared-ref',
    scope: SCOPE_A,
    title: 'A.txt',
    format: 'txt',
    text: 'alphaonly uniquewordone in scope a'
  });
  const addedB = await consumer.addDocument({
    refId: 'shared-ref',
    scope: SCOPE_B,
    title: 'B.txt',
    format: 'txt',
    text: 'betaonly uniquewordtwo in scope b'
  });
  assert.equal(addedA.ok, true);
  assert.equal(addedB.ok, true);

  const hitA = await consumer.search('alphaonly', { scope: SCOPE_A, mode: 'lexical' });
  assert.equal(hitA.results.length, 1);
  assert.equal(hitA.results[0].title, 'A.txt');
  const hitB = await consumer.search('betaonly', { scope: SCOPE_B, mode: 'lexical' });
  assert.equal(hitB.results.length, 1);
  assert.equal(hitB.results[0].title, 'B.txt');

  const crossA = await consumer.search('betaonly', { scope: SCOPE_A, mode: 'lexical' });
  assert.equal(crossA.ok, true);
  assert.equal(crossA.results.length, 0);
  assert.equal(crossA.citations.length, 0);
  const crossSession = await consumer.search('alphaonly', {
    scope: { chatKey: SCOPE_A.chatKey, sessionId: 'other-session' },
    mode: 'lexical'
  });
  assert.equal(crossSession.ok, true);
  assert.equal(crossSession.results.length, 0);

  assert.deepEqual(await consumer.search('token'), {
    ok: false,
    error: { code: 'INVALID_SCOPE', message: 'chatKey and sessionId are required' }
  });
  assert.deepEqual(await consumer.search('token', { scope: { chatKey: SCOPE_A.chatKey } }), {
    ok: false,
    error: { code: 'INVALID_SCOPE', message: 'chatKey and sessionId are required' }
  });
  assert.deepEqual(await consumer.clearScope({ chatKey: SCOPE_A.chatKey }), {
    ok: false,
    error: { code: 'INVALID_SCOPE', message: 'chatKey and sessionId are required' }
  });
  assert.deepEqual(await consumer.addDocument({
    refId: 'top-level-scope',
    chatKey: SCOPE_A.chatKey,
    sessionId: SCOPE_A.sessionId,
    title: 'TopLevel.txt',
    format: 'txt',
    text: 'top level scope token'
  }), {
    ok: false,
    error: { code: 'INVALID_SCOPE', message: 'chatKey and sessionId are required' }
  });
  assert.deepEqual(await consumer.search('token', {
    chatKey: SCOPE_A.chatKey,
    sessionId: SCOPE_A.sessionId
  }), {
    ok: false,
    error: { code: 'INVALID_SCOPE', message: 'chatKey and sessionId are required' }
  });

  const scopedRevoke = consumer.revoke('shared-ref', { chatKey: SCOPE_A.chatKey, sessionId: SCOPE_A.sessionId });
  assert.deepEqual(scopedRevoke, { ok: true, removed: 1 });
  const inspectedA = await consumer.inspectDocument('shared-ref', SCOPE_A);
  assert.equal(inspectedA.ok, true);
  assert.equal(inspectedA.exists, false);
  const inspectedB = await consumer.inspectDocument('shared-ref', SCOPE_B);
  assert.equal(inspectedB.ok, true);
  assert.equal(inspectedB.exists, true);
  assert.equal(inspectedB.title, 'B.txt');
  assert.equal(inspectedB.authorized, true);
  const afterRevokeA = await consumer.search('alphaonly', { scope: SCOPE_A, mode: 'lexical' });
  assert.equal(afterRevokeA.ok, true);
  assert.equal(afterRevokeA.reason, 'no-documents');
  assert.equal(afterRevokeA.results.length, 0);
  const stillB = await consumer.search('betaonly', { scope: SCOPE_B, mode: 'lexical' });
  assert.equal(stillB.results.length, 1);

  assert.deepEqual(consumer.clearScope(SCOPE_B), { ok: true, removed: 1 });
  const status = consumer.getStatus();
  assert.equal(status.ok, true);
  assert.equal(status.persisted, false);
  assert.equal(status.documents, 0);
  assert.equal(status.chunks, 0);
  assert.equal(status.cacheEntries, 0);

  await consumer.addDocument({
    refId: 'clear-doc', scope: SCOPE_A, title: 'Clear.txt', format: 'txt', text: 'clear lifecycle token'
  });
  assert.equal(consumer.getStatus().documents, 1);
  assert.deepEqual(consumer.clear(), { ok: true });
  assert.equal(consumer.getStatus().documents, 0);
});

test('explicit authorization, authorize callback, revocation and injected-now expiry', async () => {
  let clock = NOW;

  // Without an authorize callback the formal module requires explicit authorized:true.
  const explicit = createPublicDocumentRag({ now: () => clock, semantic: false });
  const base = { refId: 'explicit-doc', scope: SCOPE_A, title: 'Explicit.md', format: 'md', text: 'explicit auth token' };
  const missingApproval = await explicit.addDocument(base);
  assert.equal(missingApproval.ok, false);
  assert.deepEqual(missingApproval, {
    ok: false,
    error: { code: 'UNAUTHORIZED', message: 'document is not authorized' }
  });
  assert.equal((await explicit.addDocument({ ...base, authorized: false })).error.code, 'UNAUTHORIZED');
  const approved = await explicit.addDocument({ ...base, authorized: true });
  assert.equal(approved.ok, true);
  assert.equal(approved.persisted, false);

  const extractedDenied = await explicit.addExtractedDocument(
    { format: 'txt', text: 'explicit extracted auth token' },
    { refId: 'explicit-extracted', scope: SCOPE_A, title: 'Extract.txt' }
  );
  assert.equal(extractedDenied.ok, false);
  assert.equal(extractedDenied.error.code, 'UNAUTHORIZED');
  const extractedApproved = await explicit.addExtractedDocument(
    { format: 'txt', text: 'explicit extracted auth token' },
    { refId: 'explicit-extracted', scope: SCOPE_A, title: 'Extract.txt', authorized: true }
  );
  assert.equal(extractedApproved.ok, true);

  // With an authorize callback, the callback is authoritative for add/search/inspect.
  const calls = [];
  let allow = true;
  const authRag = createPublicDocumentRag({
    now: () => clock,
    semantic: false,
    authorize: async (context) => {
      calls.push(context);
      if (context.refId === 'denied-ref') return false;
      return allow;
    }
  });
  const deniedByCallback = await authRag.addDocument({
    refId: 'denied-ref', scope: SCOPE_A, title: 'Denied.txt', format: 'txt',
    text: 'denied callback token', authorized: true
  });
  assert.equal(deniedByCallback.ok, false);
  assert.equal(deniedByCallback.error.code, 'UNAUTHORIZED');
  const addCall = calls.find(call => call.operation === 'add' && call.refId === 'denied-ref');
  assert.ok(addCall);
  assert.deepEqual(addCall.scope, SCOPE_A);
  assert.equal(addCall.chatKey, SCOPE_A.chatKey);
  assert.equal(addCall.sessionId, SCOPE_A.sessionId);

  const allowed = await authRag.addDocument({
    refId: 'allowed-ref', scope: SCOPE_A, title: 'Allowed.txt', format: 'txt',
    text: 'allowed authorization token', authorized: false
  });
  assert.equal(allowed.ok, true);
  calls.length = 0;
  const found = await authRag.search('allowed authorization', { scope: SCOPE_A, mode: 'lexical' });
  assert.equal(found.ok, true);
  assert.equal(found.results.length, 1);
  const searchCall = calls.find(call => call.operation === 'search' && call.refId === 'allowed-ref');
  assert.ok(searchCall);
  assert.equal(searchCall.document.refId, 'allowed-ref');
  assert.equal(searchCall.document.title, 'Allowed.txt');
  assert.equal(searchCall.document.format, 'txt');

  allow = false;
  const revokedInspect = await authRag.inspectDocument('allowed-ref', SCOPE_A);
  assert.equal(revokedInspect.ok, true);
  assert.equal(revokedInspect.exists, false);
  assert.equal(revokedInspect.authorized, false);
  assert.equal(revokedInspect.revoked, true);
  const deniedSearch = await authRag.search('allowed authorization', { scope: SCOPE_A, mode: 'lexical' });
  assert.equal(deniedSearch.ok, true);
  assert.equal(deniedSearch.status, 'OK');
  assert.equal(deniedSearch.reason, 'no-documents');
  assert.equal(deniedSearch.results.length, 0);
  assert.equal(deniedSearch.citations.length, 0);

  const throwingRag = createPublicDocumentRag({
    now: () => clock,
    semantic: false,
    authorize: async () => { throw new Error('SYNTHETIC_LEAK_MARKER_throw'); }
  });
  const thrownResult = await throwingRag.addDocument({
    refId: 'throw-ref', scope: SCOPE_A, format: 'txt', text: 'x', authorized: true
  });
  assert.equal(thrownResult.error.code, 'UNAUTHORIZED');
  assert.ok(!JSON.stringify(thrownResult).includes('SYNTHETIC_LEAK_MARKER_throw'));

  // Expiry uses only injected now; no real clock is read.
  const ttlRag = createPublicDocumentRag({
    now: () => clock,
    semantic: false,
    limits: { defaultTtlMs: 1000 },
    authorize: async () => true
  });
  const ttlAdded = await ttlRag.addDocument({
    refId: 'ttl-doc', scope: SCOPE_A, title: 'TTL.md', format: 'md', text: 'ttl unique token'
  });
  assert.equal(ttlAdded.ok, true);
  assert.equal(ttlAdded.expiresAt, NOW + 1000);
  assert.equal(ttlAdded.persisted, false);
  assert.equal((await ttlRag.search('ttl unique', { scope: SCOPE_A, mode: 'lexical' })).results.length, 1);

  const alreadyExpired = await ttlRag.addDocument({
    refId: 'expired-doc', scope: SCOPE_A, format: 'txt', text: 'x', expiresAt: NOW
  });
  assert.equal(alreadyExpired.ok, false);
  assert.equal(alreadyExpired.error.code, 'EXPIRED');
  const customExpiry = await ttlRag.addDocument({
    refId: 'custom-doc', scope: SCOPE_A, title: 'Custom.txt', format: 'txt',
    text: 'custom expiry unique token', expiresAt: NOW + 5000
  });
  assert.equal(customExpiry.ok, true);
  assert.equal(customExpiry.expiresAt, NOW + 5000);

  clock = NOW + 1000;
  const ttlInspect = await ttlRag.inspectDocument('ttl-doc', SCOPE_A);
  assert.equal(ttlInspect.ok, true);
  assert.equal(ttlInspect.exists, false);
  assert.equal(ttlInspect.expired, true);
  const afterTtl = await ttlRag.search('ttl unique', {
    scope: SCOPE_A, mode: 'lexical', refIds: ['ttl-doc']
  });
  assert.equal(afterTtl.ok, true);
  assert.equal(afterTtl.reason, 'no-documents');
  assert.equal(afterTtl.results.length, 0);

  clock = NOW + 5000;
  const customInspect = await ttlRag.inspectDocument('custom-doc', SCOPE_A);
  assert.equal(customInspect.exists, false);
  assert.equal(customInspect.expired, true);
  assert.equal(ttlRag.getStatus().documents, 0);
});

test('structured error codes are stable and underlying messages are not leaked', async () => {
  const consumer = makeConsumer();
  for (const query of ['', '   ', undefined, null, 42]) {
    const result = await consumer.search(query, { scope: SCOPE_A });
    assert.deepEqual(Object.keys(result).sort(), ['error', 'ok']);
    assert.deepEqual(Object.keys(result.error).sort(), ['code', 'message']);
    assert.deepEqual(result, {
      ok: false,
      error: { code: 'INVALID_INPUT', message: 'invalid input' }
    });
  }
  assert.deepEqual(await consumer.addDocument({ scope: SCOPE_A, format: 'txt', text: 'x' }), {
    ok: false,
    error: { code: 'INVALID_INPUT', message: 'invalid input' }
  });
  assert.deepEqual(await consumer.addDocument({
    refId: 'bad-format', scope: SCOPE_A, format: 'exe', text: 'x'
  }), {
    ok: false,
    error: { code: 'UNSUPPORTED_FORMAT', message: 'unsupported document format' }
  });
  assert.deepEqual(await consumer.addDocument({
    refId: 'no-format', scope: SCOPE_A, title: 'file.unknown', text: 'x'
  }), {
    ok: false,
    error: { code: 'UNSUPPORTED_FORMAT', message: 'unsupported document format' }
  });

  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await consumer.addDocument({
    refId: 'cancel-add', scope: SCOPE_A, format: 'txt', text: 'x'
  }, { signal: controller.signal }), {
    ok: false,
    error: { code: 'CANCELLED', message: 'operation cancelled' }
  });

  const cancelledSearch = await consumer.search('token', { scope: SCOPE_A, signal: controller.signal });
  assert.equal(cancelledSearch.ok, false);
  assert.equal(cancelledSearch.status, 'NOT_RUN');
  assert.equal(cancelledSearch.effectiveMode, null);
  assert.equal(cancelledSearch.reason, 'cancelled');
  assert.equal(cancelledSearch.ran, false);
  assert.equal(cancelledSearch.degraded, null);
  assert.equal(cancelledSearch.mode, 'auto');
  assert.equal(cancelledSearch.query, 'token');
  assert.deepEqual(cancelledSearch.scope, SCOPE_A);
  assert.equal(cancelledSearch.truncated, false);
  assert.equal(cancelledSearch.persisted, false);
  assert.deepEqual(cancelledSearch.results, []);
  assert.deepEqual(cancelledSearch.citations, []);
  assert.deepEqual(cancelledSearch.error, { code: 'CANCELLED', message: 'operation cancelled' });

  const capacityRag = createPublicDocumentRag({
    now: () => NOW, semantic: false, authorize: async () => true, limits: { maxDocuments: 1 }
  });
  assert.equal((await capacityRag.addDocument({
    refId: 'cap-1', scope: SCOPE_A, format: 'txt', text: 'capacity one'
  })).ok, true);
  assert.deepEqual(await capacityRag.addDocument({
    refId: 'cap-2', scope: SCOPE_A, format: 'txt', text: 'capacity two'
  }), {
    ok: false,
    error: { code: 'CAPACITY_EXCEEDED', message: 'temporary document capacity exceeded' }
  });

  assert.throws(
    () => mapExtractedDocument(null),
    error => error instanceof TempRagError && error.code === 'INVALID_INPUT'
  );
  assert.equal((await consumer.addExtractedDocument({ format: 'txt' }, {
    refId: 'empty-extracted', scope: SCOPE_A
  })).error.code, 'INVALID_INPUT');
  assert.equal((await consumer.addExtractedDocument({ format: 'txt', text: 'x' }, {
    refId: 'no-scope-extracted'
  })).error.code, 'INVALID_SCOPE');
  assert.throws(
    () => mapExtractedDocument({ format: 'txt', text: 'x' }, {
      refId: 'top-level-scope-extracted',
      chatKey: SCOPE_A.chatKey,
      sessionId: SCOPE_A.sessionId
    }),
    error => error instanceof TempRagError && error.code === 'INVALID_SCOPE'
  );

  const marker = 'SYNTHETIC_LEAK_MARKER_5c1d';
  const mappedTempError = toPublicDocumentRagError(new TempRagError('UNAUTHORIZED', `denied ${marker}`));
  assert.deepEqual(mappedTempError, { code: 'UNAUTHORIZED', message: 'document is not authorized' });
  assert.ok(!JSON.stringify(mappedTempError).includes(marker));
  const mappedWorkerError = toPublicDocumentRagError(new DocumentWorkerError('DEPENDENCY_MISSING', marker));
  assert.deepEqual(mappedWorkerError, {
    code: 'DEPENDENCY_MISSING',
    message: 'document worker dependency is missing'
  });
  assert.ok(!JSON.stringify(mappedWorkerError).includes(marker));
  assert.deepEqual(toPublicDocumentRagError(new Error(marker)), {
    code: 'INTERNAL_ERROR',
    message: 'document operation failed'
  });
});

test('synthetic DocumentWorker extract shape maps without losing locator/revision/contentSha256', async () => {
  const marker = 'SYNTHETIC_LEAK_MARKER_5c1d';
  const contentSha256 = 'a'.repeat(64);
  const row1Text = 'Synthetic Report | 合成报告';
  const row5Text = 'Growth | 稳定 | 42';
  const rawExtract = {
    format: 'xlsx',
    parserVersion: 'synthetic-parser-1',
    contentSha256,
    segments: [
      {
        index: 0,
        kind: 'row',
        locator: { sheet: 'Report', row: 1 },
        text: row1Text,
        chars: Array.from(row1Text).length,
        cells: [{ col: 'A', value: 'Synthetic Report' }, { col: 'B', value: '合成报告' }],
        headingPath: ['Report']
      },
      {
        index: 1,
        kind: 'row',
        locator: { sheet: 'Report', row: 5 },
        text: row5Text,
        chars: Array.from(row5Text).length,
        cells: [
          { col: 'A', value: 'Growth' },
          { col: 'B', value: '稳定' },
          { col: 'C', value: '42' }
        ],
        headingPath: ['Report']
      }
    ],
    structure: { sheets: ['Report'] },
    warnings: [`path=${marker}`],
    metadata: { fileName: 'synthetic-report.xlsx', sourcePath: marker },
    chars: Array.from(row1Text).length + Array.from(row5Text).length,
    complete: true
  };
  const [extracted, validationError] = validateExtractResult(rawExtract, 'xlsx');
  assert.equal(validationError, null);
  assert.ok(extracted);

  const mapped = mapExtractedDocument(extracted, {
    refId: 'worker-xlsx-1', scope: SCOPE_A, title: 'Synthetic Report', authorized: true
  });
  assert.equal(mapped.refId, 'worker-xlsx-1');
  assert.equal(mapped.format, 'xlsx');
  assert.deepEqual(mapped.scope, SCOPE_A);
  assert.equal(mapped.revision, contentSha256);
  assert.equal(mapped.contentSha256, contentSha256);
  assert.deepEqual(mapped.segments, extracted.segments);
  assert.equal(mapped.metadata, undefined);
  assert.equal(mapped.warnings, undefined);
  assert.ok(!JSON.stringify(mapped).includes(marker));
  const overridden = mapExtractedDocument(extracted, {
    refId: 'worker-xlsx-override', scope: SCOPE_A, revision: 'rev-override'
  });
  assert.equal(overridden.revision, 'rev-override');
  assert.equal(overridden.contentSha256, contentSha256);

  const explicit = createPublicDocumentRag({ now: () => NOW, semantic: false });
  const added = await explicit.addExtractedDocument(extracted, {
    refId: 'worker-xlsx-1', scope: SCOPE_A, title: 'Synthetic Report', authorized: true
  });
  assert.equal(added.ok, true);
  assert.equal(added.refId, 'worker-xlsx-1');
  assert.equal(added.format, 'xlsx');
  assert.equal(added.title, 'Synthetic Report');
  assert.equal(added.revision, contentSha256);
  assert.equal(added.persisted, false);

  const result = await explicit.search('Growth 稳定', { scope: SCOPE_A, topK: 3, mode: 'lexical' });
  assert.equal(result.ok, true);
  assert.equal(result.results.length, 1);
  const hit = result.results[0];
  assert.equal(hit.refId, 'worker-xlsx-1');
  assert.deepEqual(hit.locator, { sheet: 'Report', rowRange: { start: 5, end: 5 } });
  assert.equal(hit.citation.sourceId, 'worker-xlsx-1');
  assert.equal(hit.citation.title, 'Synthetic Report');
  assert.equal(hit.citation.revision, contentSha256);
  assert.equal(hit.citation.sheet, 'Report');
  assert.deepEqual(hit.citation.rowRange, { start: 5, end: 5 });
  assert.equal(validateCitationLocator(hit.citation), true);
  assert.equal(hit.label, renderCitation({ citation: hit.citation }));
  assert.ok(hit.label.includes('工作表 Report'));
  assert.ok(hit.label.includes('第5-5行'));
  assert.deepEqual(result.citations[0], hit.citation);
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes(marker));
  assert.ok(!serialized.includes('sourcePath'));

  // extractAndAdd only forwards explicit params to the supplied client.
  const consumer = makeConsumer();
  const params = { inputPath: 'synthetic-input.xlsx', format: 'xlsx', fileName: 'synthetic-report.xlsx' };
  const clientCalls = [];
  const fakeClient = {
    async extract(receivedParams, options) {
      clientCalls.push({ params: receivedParams, options });
      return extracted;
    }
  };
  const extractOptions = { timeoutMs: 123 };
  const extractedAdded = await extractAndAdd(
    consumer,
    fakeClient,
    params,
    { refId: 'worker-xlsx-2', scope: SCOPE_A, title: 'Synthetic Report 2', authorized: true },
    extractOptions
  );
  assert.equal(extractedAdded.ok, true);
  assert.equal(extractedAdded.revision, contentSha256);
  assert.equal(extractedAdded.title, 'Synthetic Report 2');
  assert.equal(extractedAdded.persisted, false);
  assert.equal(clientCalls.length, 1);
  assert.deepEqual(clientCalls[0].params, params);
  assert.deepEqual(clientCalls[0].options, extractOptions);

  const methodAdded = await consumer.extractAndAdd(fakeClient, params, {
    refId: 'worker-xlsx-3', scope: SCOPE_A, title: 'Synthetic Report 3', authorized: true
  });
  assert.equal(methodAdded.ok, true);
  assert.equal(clientCalls.length, 2);
  const combined = await consumer.search('Growth 稳定', { scope: SCOPE_A, topK: 10, mode: 'lexical' });
  assert.equal(combined.ok, true);
  assert.ok(combined.results.some(item => item.refId === 'worker-xlsx-2'));
  assert.ok(combined.results.some(item => item.refId === 'worker-xlsx-3'));
  for (const item of combined.results) {
    assert.equal(item.label, renderCitation({ citation: item.citation }));
  }

  const failingClient = {
    async extract() {
      throw new DocumentWorkerError('DEPENDENCY_MISSING', marker);
    }
  };
  const failed = await extractAndAdd(consumer, failingClient, params, {
    refId: 'worker-fail', scope: SCOPE_A, authorized: true
  });
  assert.deepEqual(failed, {
    ok: false,
    error: { code: 'DEPENDENCY_MISSING', message: 'document worker dependency is missing' }
  });
  assert.ok(!JSON.stringify(failed).includes(marker));
  assert.deepEqual(await extractAndAdd(consumer, {}, params, {}), {
    ok: false,
    error: { code: 'INVALID_INPUT', message: 'invalid input' }
  });
});

test('state is persisted:false and no database or file is created', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-doc-rag-'));
  const previousDataDir = process.env.AMADEUS_DATA_DIR;
  process.env.AMADEUS_DATA_DIR = tempDir;
  try {
    const consumer = makeConsumer();
    const added = await consumer.addDocument({
      refId: 'memory-only', scope: SCOPE_A, title: 'Memory.md', format: 'md', text: 'memory only token'
    });
    assert.equal(added.ok, true);
    assert.equal(added.persisted, false);
    const result = await consumer.search('memory only', { scope: SCOPE_A, mode: 'lexical' });
    assert.equal(result.ok, true);
    assert.equal(result.results.length, 1);
    assert.equal(result.persisted, false);
    const status = consumer.getStatus();
    assert.equal(status.ok, true);
    assert.equal(status.persisted, false);
    assert.equal(status.documents, 1);
    assert.ok(status.chunks >= 1);
    assert.deepEqual(fs.readdirSync(tempDir), []);
    assert.deepEqual(consumer.clear(), { ok: true });
    assert.equal(consumer.getStatus().documents, 0);
    assert.deepEqual(fs.readdirSync(tempDir), []);
  } finally {
    if (previousDataDir === undefined) delete process.env.AMADEUS_DATA_DIR;
    else process.env.AMADEUS_DATA_DIR = previousDataDir;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('decorateSearchResult is a pure formal-locator projection', () => {
  const raw = {
    ok: true,
    status: 'OK',
    effectiveMode: 'lexical',
    degraded: null,
    ran: true,
    persisted: false,
    results: [{
      refId: 'pure-doc',
      sourceType: 'temp_document',
      sourceId: 'pure-doc',
      chunkId: 'pure-doc#c0',
      title: 'Pure.txt',
      locator: { sheet: 'Sheet1', rowRange: { start: 2, end: 3 } },
      citation: {
        sourceType: 'temp_document',
        sourceId: 'pure-doc',
        title: 'Pure.txt',
        chunkId: 'pure-doc#c0',
        revision: 'r1',
        sheet: 'Sheet1',
        rowRange: { start: 2, end: 3 }
      },
      score: 1
    }],
    citations: [{
      sourceType: 'temp_document',
      sourceId: 'pure-doc',
      title: 'Pure.txt',
      chunkId: 'pure-doc#c0',
      revision: 'r1',
      sheet: 'Sheet1',
      rowRange: { start: 2, end: 3 }
    }]
  };
  const decorated = decorateSearchResult(raw);
  assert.equal(decorated.status, 'OK');
  assert.equal(decorated.results[0].score, 1);
  assert.equal(decorated.results[0].label, renderCitation({ citation: decorated.results[0].citation }));
  assert.equal(validateCitationLocator(decorated.results[0].citation), true);
  assert.equal(decorated.citations[0].revision, 'r1');
  assert.equal(Object.hasOwn(decorated, 'error'), false);
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}`);
    console.error(error?.stack || error);
  }
}
if (failed) {
  console.error(`[document-rag-public-unit] ${failed}/${tests.length} failed`);
  process.exit(1);
}
console.log(`[document-rag-public-unit] ${tests.length}/${tests.length} passed`);

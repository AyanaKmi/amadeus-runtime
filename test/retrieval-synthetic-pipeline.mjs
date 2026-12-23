import test from 'node:test';
import assert from 'node:assert/strict';
import { runSyntheticPipeline, chunkParagraph, assembleContext } from '../labs/retrieval/run-synthetic-pipeline.mjs';

test('synthetic pipeline: load -> segment -> index -> query -> TopK -> source -> context -> metrics', async () => {
  const result = await runSyntheticPipeline({ provider: 'deterministic' });
  assert.equal(result.pipelineType, 'retrieval-pipeline');
  assert.equal(result.dataset.synthetic, true);
  assert.equal(result.dataset.datasetValidation.ok, true);
  assert.equal(result.dataset.corpusValidation.ok, true);
  assert.equal(result.dataset.counts.documents, 7);
  assert.ok(result.dataset.counts.paragraphs >= 10);
  assert.ok(result.dataset.counts.chunks >= result.dataset.counts.paragraphs);
  assert.equal(result.dataset.counts.queries, 10);
  assert.equal(result.dataset.counts.answerable, 9);
  assert.equal(result.dataset.counts.unanswerable, 1);
  assert.ok(result.dataset.hardCases.length >= 4);

  const run = result.runs.deterministic;
  assert.equal(run.status, 'COMPLETED');
  assert.equal(run.generation.status, 'NOT_RUN');
  assert.match(run.embedding.semanticQuality, /not semantic/i);
  assert.equal(run.metrics.primary.target, 'chunk');
  assert.equal(run.metrics.primary.counts.total, 10);
  assert.equal(run.metrics.primary.counts.answerable, 9);
  assert.equal(run.metrics.primary.counts.unanswerable, 1);
  assert.equal(run.metrics.primary.metrics.hit_at_5.n, 9);
  assert.ok(run.metrics.primary.candidateStats.noResultRate >= 0);
  assert.ok(run.metrics.primary.latency.n === 10);
  for (const target of ['item', 'chunk']) {
    for (const variant of ['H0-core', 'H0-formal', 'H1', 'H4', 'H5', 'H7']) {
      const block = run.metrics.variants[target][variant];
      assert.equal(block.rows.length, 10);
      assert.ok(Object.hasOwn(block.metrics, 'mrr'));
    }
  }

  const byId = Object.fromEntries(run.perQuery.map((row) => [row.id, row]));
  assert.ok(!byId.q03.topK.some((entry) => entry.chunkId?.startsWith('doc-cache-policy-old#')));
  assert.ok(byId.q03.topK.some((entry) => entry.chunkId === 'doc-cache-policy#p1#c0'), 'active policy chunk should be in TopK');
  const q01Relevant = byId.q01.topK.find((entry) => entry.chunkId === 'doc-node-runtime#p1#c0');
  assert.ok(q01Relevant, 'q01 relevant chunk should be in TopK');
  assert.equal(q01Relevant.source.docId, 'doc-node-runtime');
  assert.equal(q01Relevant.source.paragraphId, 'p1');
  assert.ok(byId.q02.context.citations.length > 0);
  const firstCitation = byId.q02.context.citations[0];
  assert.ok(firstCitation.docId && firstCitation.paragraphId && firstCitation.chunkId);
  assert.match(byId.q02.context.text, new RegExp(`doc=${firstCitation.docId} paragraph=${firstCitation.paragraphId}`));
  assert.equal(byId.q09.answerable, false);
  assert.equal(byId.q09.generationStatus, 'NOT_RUN');

  // Context budget is enforced and citations retain source locations.
  const ctx = assembleContext(byId.q07.topK, Object.fromEntries(
    byId.q07.topK.filter((e) => e.source).map((e) => [e.chunkId, e.source]),
  ), { maxChars: 120, maxItems: 2 });
  assert.ok(ctx.chars <= 120);
  assert.ok(ctx.citations.length <= 2);
});

test('chunkParagraph preserves offsets and splits long paragraphs deterministically', () => {
  const text = `${'Sentence one about identifiers. '.repeat(8)}Tail sentence.`;
  const chunks = chunkParagraph(text, { maxChunkChars: 80 });
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.equal(text.slice(chunk.charStart, chunk.charEnd), chunk.text);
    assert.ok(chunk.text.length <= 80);
  }
  assert.deepEqual(chunks, chunkParagraph(text, { maxChunkChars: 80 }));
});

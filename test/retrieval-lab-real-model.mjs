// Agent E: real-model integration test (real multilingual-e5-small vectors;
// deterministic fixture vectors are never used as quality evidence here).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import {
  createRealEmbeddingProvider, DEFAULT_MODEL_DIR, assertRealProvider,
} from '../labs/retrieval/src/providers.mjs';
import { cosineSimilarity } from '../labs/retrieval/src/vector-index.mjs';

let provider = null;
try {
  if (!fs.existsSync(DEFAULT_MODEL_DIR)) {
    console.log(`NOT_RUN real-model: model directory missing: ${DEFAULT_MODEL_DIR}`);
    process.exit(0);
  }
  const t0 = performance.now();
  provider = await createRealEmbeddingProvider({ preferDClient: true });
  assertRealProvider(provider);
  const initStatus = await provider.initialize();
  assert.ok(initStatus.ready === true);
  assert.ok(String(provider.backend).includes('client.mjs') || String(provider.backend).includes('DirectRealProvider'));
  const query = '`sync.conflictPolicy` 的默认值是什么？';
  const passages = [
    '同步冲突策略由 sync.conflictPolicy 控制，默认值为 keep-both。',
    '轮胎在越野骑行时建议胎压为 18 psi。',
    'Aurora export --format jsonl 默认只导出未归档笔记。',
  ];
  const qv = await provider.embedQuery(query);
  const dv = await provider.embedDocuments(passages);
  assert.ok(qv instanceof Float32Array);
  assert.equal(qv.length, 384);
  assert.ok(dv.every((v) => v instanceof Float32Array && v.length === 384));
  for (const v of [qv, ...dv]) {
    assert.ok(v.every((x) => Number.isFinite(x)));
    const norm = Math.hypot(...v);
    assert.ok(Math.abs(norm - 1) < 1e-4, `norm ${norm}`);
  }
  const simRelevant = cosineSimilarity(qv, dv[0]);
  const simUnrelated = cosineSimilarity(qv, dv[1]);
  assert.ok(simRelevant > simUnrelated + 0.02, `expected relevant > unrelated, got ${simRelevant} vs ${simUnrelated}`);
  const qv2 = await provider.embedQuery(query);
  assert.deepEqual([...qv2], [...qv]);
  const enQuery = await provider.embedQuery('What is the default autosave interval?');
  const enDocs = await provider.embedDocuments([
    '自动保存间隔默认为 15 秒。',
    'Trade good types include salt and timber.',
  ]);
  assert.ok(cosineSimilarity(enQuery, enDocs[0]) > cosineSimilarity(enQuery, enDocs[1]),
    'cross-lingual query should prefer matching Chinese evidence over unrelated English passage');
  const elapsedMs = performance.now() - t0;
  const status = provider.status();
  console.log(JSON.stringify({
    check: 'real-model',
    backend: provider.backend,
    backendNote: provider.backendNote ?? null,
    modelId: provider.modelId,
    modelRevision: provider.modelRevision,
    dtype: provider.dtype,
    dimensions: 384,
    simRelevant: Number(simRelevant.toFixed(4)),
    simUnrelated: Number(simUnrelated.toFixed(4)),
    elapsedMs: Number(elapsedMs.toFixed(1)),
    status,
  }));
} catch (err) {
  console.error(`FAIL - real-model: ${err?.stack ?? err}`);
  process.exitCode = 1;
} finally {
  if (provider && typeof provider.dispose === 'function') {
    try { await provider.dispose(); } catch { /* ignore */ }
  }
}

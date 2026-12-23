#!/usr/bin/env node
// Offline synthetic retrieval pipeline for the Phase 04 E migration.
//
// Stages: synthetic documents -> deterministic segmentation -> corpus/dataset
// validation -> lexical index + exact vector index -> query -> hybrid ranking
// -> Top-K with source locators -> context assembly -> evaluation metrics.
//
// Deterministic fixture vectors exercise algorithm/cache/ranking plumbing only;
// they are NOT semantic embeddings and must not be read as retrieval-quality
// evidence. Real embedding vectors are optional and require a local model and
// @huggingface/transformers runtime supplied by the caller (never downloaded).
// There is no answer-generation stage here: generation remains NOT_RUN.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import {
  ExperimentContext,
  evaluateVariant,
  DEFAULT_EXPERIMENT_CONFIG,
} from './src/experiment-core.mjs';
import {
  createDeterministicFixtureProvider,
  createRealEmbeddingProvider,
  assertRealProvider,
} from './src/providers.mjs';
import { validateCorpus, validateDataset } from '../../scripts/retrieval-eval/dataset.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const DOCS_PATH = path.join(HERE, 'data', 'synthetic-documents.json');
const DATASET_PATH = path.join(HERE, 'data', 'synthetic-dataset.json');

const VARIANTS = ['H0-core', 'H0-formal', 'H1', 'H4', 'H5', 'H7'];
const PRIMARY_VARIANT = 'H5';
const PRIMARY_TARGET = 'chunk';

function parseArgs(argv) {
  const args = {
    provider: 'deterministic',
    out: null,
    evalDate: '2026-12-17',
    maxContextChars: 800,
    topK: 10,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--provider') { args.provider = argv[++i]; }
    else if (arg === '--out') { args.out = argv[++i]; }
    else if (arg === '--eval-date') { args.evalDate = argv[++i]; }
    else if (arg === '--max-context-chars') { args.maxContextChars = Number(argv[++i]); }
    else if (arg === '--top-k') { args.topK = Number(argv[++i]); }
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node labs/retrieval/run-synthetic-pipeline.mjs [--provider deterministic|real|both] [--out FILE] [--eval-date YYYY-MM-DD] [--max-context-chars N] [--top-k N]');
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!['deterministic', 'real', 'both'].includes(args.provider)) {
    throw new Error('--provider must be deterministic, real, or both');
  }
  if (!Number.isInteger(args.topK) || args.topK < 1 || args.topK > 50) {
    throw new Error('--top-k must be an integer between 1 and 50');
  }
  if (!Number.isInteger(args.maxContextChars) || args.maxContextChars < 50) {
    throw new Error('--max-context-chars must be an integer >= 50');
  }
  return args;
}

function validateDocuments(docSet) {
  if (!docSet || docSet.synthetic !== true) throw new Error('synthetic documents must declare synthetic: true');
  if (!docSet.license) throw new Error('synthetic documents must declare a license');
  if (!Array.isArray(docSet.documents) || docSet.documents.length === 0) {
    throw new Error('synthetic documents must be a non-empty array');
  }
  const seenDocs = new Set();
  for (const doc of docSet.documents) {
    if (!doc.docId || seenDocs.has(doc.docId)) throw new Error(`invalid or duplicate docId: ${doc.docId}`);
    seenDocs.add(doc.docId);
    if (!Array.isArray(doc.paragraphs) || doc.paragraphs.length === 0) {
      throw new Error(`document ${doc.docId} has no paragraphs`);
    }
    const seenParagraphs = new Set();
    for (const paragraph of doc.paragraphs) {
      if (!paragraph.paragraphId || seenParagraphs.has(paragraph.paragraphId)) {
        throw new Error(`invalid or duplicate paragraphId in ${doc.docId}: ${paragraph.paragraphId}`);
      }
      seenParagraphs.add(paragraph.paragraphId);
      if (typeof paragraph.text !== 'string' || paragraph.text.length === 0) {
        throw new Error(`empty paragraph ${doc.docId}#${paragraph.paragraphId}`);
      }
    }
  }
}

function sentenceSpans(text) {
  const boundaries = [];
  const re = /[。！？]|[.!?](?=\s|$)/g;
  let last = 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    const end = match.index + match[0].length;
    if (end > last) boundaries.push([last, end]);
    last = end;
  }
  if (last < text.length) boundaries.push([last, text.length]);
  return boundaries
    .map(([start, end]) => {
      let s = start;
      let e = end;
      while (s < e && /\s/.test(text[s])) s += 1;
      while (e > s && /\s/.test(text[e - 1])) e -= 1;
      return [s, e];
    })
    .filter(([start, end]) => end > start);
}

/** Deterministic paragraph-preserving chunking with exact source offsets. */
export function chunkParagraph(text, { maxChunkChars = 220 } = {}) {
  const pieces = [];
  for (const [start, end] of sentenceSpans(text)) {
    if (end - start <= maxChunkChars) {
      pieces.push([start, end]);
      continue;
    }
    let pos = start;
    while (pos < end) {
      let cut = Math.min(end, pos + maxChunkChars);
      if (cut < end) {
        const space = text.lastIndexOf(' ', cut);
        if (space > pos + 20) cut = space;
      }
      pieces.push([pos, cut]);
      pos = cut;
      while (pos < end && /\s/.test(text[pos])) pos += 1;
    }
  }
  const ranges = [];
  let current = null;
  for (const [start, end] of pieces) {
    if (!current) current = { start, end };
    else if (end - current.start <= maxChunkChars) current.end = end;
    else { ranges.push(current); current = { start, end }; }
  }
  if (current) ranges.push(current);
  return ranges.map(({ start, end }, index) => {
    let s = start;
    let e = end;
    while (s < e && /\s/.test(text[s])) s += 1;
    while (e > s && /\s/.test(text[e - 1])) e -= 1;
    return {
      index,
      text: text.slice(s, e),
      charStart: s,
      charEnd: e,
    };
  });
}

/** Convert source documents into retrieval-dataset-1 corpus items/chunks. */
export function buildCorpusFromDocuments(docSet) {
  validateDocuments(docSet);
  const maxChunkChars = docSet.chunkingDefaults?.maxChunkChars ?? 220;
  const items = [];
  const chunks = [];
  const locators = {};
  let ordinal = 0;
  for (const doc of docSet.documents) {
    const fullText = doc.paragraphs.map((p) => p.text).join('\n');
    items.push({
      itemId: doc.docId,
      docId: doc.docId,
      title: doc.title,
      text: fullText,
      authority: doc.authority,
      identity: doc.identity,
      category: doc.category,
      status: doc.status,
      effectiveFrom: doc.effectiveFrom ?? null,
      effectiveUntil: doc.effectiveUntil ?? null,
      contradicts: Array.isArray(doc.contradicts) ? doc.contradicts : [],
      synthetic: true,
    });
    for (const paragraph of doc.paragraphs) {
      const parts = chunkParagraph(paragraph.text, { maxChunkChars });
      parts.forEach((part, index) => {
        const chunkId = `${doc.docId}#${paragraph.paragraphId}#c${index}`;
        const locator = {
          docId: doc.docId,
          docTitle: doc.title,
          paragraphId: paragraph.paragraphId,
          heading: paragraph.heading ?? '',
          chunkIndex: index,
          charStart: part.charStart,
          charEnd: part.charEnd,
        };
        locators[chunkId] = locator;
        chunks.push({
          chunkId,
          itemId: doc.docId,
          ordinal,
          charStart: part.charStart,
          charEnd: part.charEnd,
          text: part.text,
          headingPath: paragraph.heading ? `${doc.title} > ${paragraph.heading}` : doc.title,
          locator,
        });
        ordinal += 1;
      });
    }
  }
  return {
    corpus: {
      schemaVersion: 1,
      datasetId: docSet.datasetId,
      synthetic: true,
      description: 'Self-authored synthetic retrieval corpus generated deterministically from synthetic-documents.json.',
      provenance: {
        kind: 'self_authored_public_domain',
        license: docSet.license,
        sourceFile: 'data/synthetic-documents.json',
      },
      items,
      chunks,
    },
    locators,
    chunking: {
      algorithm: 'sentence-boundary-pack-with-hard-split',
      maxChunkChars,
      documents: docSet.documents.length,
      paragraphs: docSet.documents.reduce((sum, d) => sum + d.paragraphs.length, 0),
      chunks: chunks.length,
    },
  };
}

export function assembleContext(ranking, locators, { maxChars = 800, maxItems = 5 } = {}) {
  const citations = [];
  const parts = [];
  let used = 0;
  let truncated = false;
  for (const entry of ranking ?? []) {
    if (citations.length >= maxItems) { truncated = true; break; }
    const chunkId = entry.chunkId;
    const locator = chunkId ? locators[chunkId] : null;
    if (!chunkId || !locator) continue;
    const snippet = String(entry.text ?? entry.snippet ?? '');
    if (!snippet) continue;
    const citationNo = citations.length + 1;
    const block = `[${citationNo}] doc=${locator.docId} paragraph=${locator.paragraphId} chunk=${chunkId} chars=${locator.charStart}-${locator.charEnd}\n${snippet}`;
    const separator = parts.length ? 2 : 0;
    if (used + separator + block.length > maxChars) {
      truncated = true;
      break;
    }
    parts.push(block);
    used += separator + block.length;
    citations.push({
      citation: citationNo,
      rank: entry.rank ?? citationNo,
      score: entry.score ?? null,
      itemId: entry.itemId ?? locator.docId,
      chunkId,
      docId: locator.docId,
      paragraphId: locator.paragraphId,
      heading: locator.heading,
      charStart: locator.charStart,
      charEnd: locator.charEnd,
      snippet,
    });
  }
  return {
    text: parts.join('\n\n'),
    citations,
    chars: used,
    maxChars,
    truncated,
  };
}

function compactRows(evaluation, topK) {
  return evaluation.perQuery.map((row) => ({
    id: row.id,
    category: row.category,
    answerability: row.answerability,
    scorable: row.scorable,
    rankingCount: row.rankingCount,
    hitAtK: row.hit[topK] ?? null,
    recallAtK: row.recall[topK] ?? null,
    precisionAtK: row.precision?.[topK] ?? null,
    mrr: row.mrr,
    ndcgAtK: row.ndcg?.[topK] ?? null,
    predicted: row.predicted,
    noAnswerReason: row.noAnswerReason,
  }));
}

function extraCounts(evaluation, topK) {
  const rows = evaluation.perQuery;
  const total = rows.length;
  const empty = rows.filter((r) => r.rankingCount === 0).length;
  const answerable = rows.filter((r) => r.answerability === 'answerable');
  const unanswerable = rows.filter((r) => r.answerability === 'unanswerable');
  const rate = (num, den) => (den > 0 ? Number((num / den).toFixed(4)) : null);
  return {
    noResultCount: empty,
    noResultRate: rate(empty, total),
    answerableNoResultRate: rate(answerable.filter((r) => r.rankingCount === 0).length, answerable.length),
    unanswerableNoResultRate: rate(unanswerable.filter((r) => r.rankingCount === 0).length, unanswerable.length),
    meanReturnedCandidates: Number((rows.reduce((s, r) => s + r.rankingCount, 0) / (total || 1)).toFixed(3)),
    maxReturnedCandidates: rows.reduce((m, r) => Math.max(m, r.rankingCount), 0),
  };
}

function runTelemetry(provider, evaluation, summary, extra) {
  const m = evaluation.metrics;
  return {
    provider: {
      kind: provider.kind,
      modelId: provider.modelId,
      modelRevision: provider.modelRevision ?? null,
      dimensions: provider.dimensions,
      normalization: provider.normalization ?? null,
      semanticQuality: String(provider.kind ?? '').startsWith('real-model') ? 'real-local-model-vectors' : 'NOT_SEMANTIC_DETERMINISTIC_TEST_VECTORS',
    },
    target: evaluation.target,
    split: evaluation.split,
    counts: evaluation.counts,
    ks: evaluation.ks,
    metrics: {
      hit_at_1: m.hit_at_1,
      hit_at_5: m.hit_at_5,
      recall_at_5: m.recall_at_5,
      recall_at_10: m.recall_at_10,
      precision_at_5: m.precision_at_5,
      precision_at_10: m.precision_at_10,
      mrr: m.mrr,
      ndcg_at_10: m.ndcg_at_10,
    },
    abstention: summary.abstention,
    candidateStats: extra,
    latency: summary.latencyMs,
    categories: summary.categoriesFromRows,
  };
}

async function evaluateWithProvider({ corpus, locators, queries, provider, evalDate, maxContextChars, topK }) {
  const started = performance.now();
  const context = new ExperimentContext({ corpus, provider, evalDate });
  await context.initialize();
  const initMs = performance.now() - started;
  const variants = {};
  let primaryResult = null;
  for (const target of ['item', 'chunk']) {
    variants[target] = {};
    for (const variant of VARIANTS) {
      const res = await evaluateVariant({
        context,
        queries,
        split: 'dev',
        target,
        variant,
        config: DEFAULT_EXPERIMENT_CONFIG,
        bootstrapGroup: false,
        collectPerQuery: true,
      });
      const extra = extraCounts(res.evaluation, topK);
      const fm = res.evaluation.metrics;
      variants[target][variant] = {
        variant,
        target,
        metrics: {
          hit_at_1: fm.hit_at_1,
          hit_at_5: fm.hit_at_5,
          recall_at_5: fm.recall_at_5,
          recall_at_10: fm.recall_at_10,
          precision_at_5: fm.precision_at_5,
          precision_at_10: fm.precision_at_10,
          mrr: fm.mrr,
          ndcg_at_10: fm.ndcg_at_10,
        },
        abstention: res.summary.abstention,
        latency: res.summary.latencyMs,
        candidateStats: extra,
        multiEvidence: res.summary.multiEvidence,
        protection: res.summary.protection,
        rows: compactRows(res.evaluation, topK),
      };
      if (target === PRIMARY_TARGET && variant === PRIMARY_VARIANT) {
        primaryResult = res;
      }
    }
  }

  const chunkById = new Map(corpus.chunks.map((c) => [c.chunkId, c]));
  const perQuery = queries.map((q) => {
    const ranking = primaryResult.rankings[q.id] ?? [];
    const top = ranking.slice(0, topK).map((entry, index) => {
      const chunk = entry.chunkId ? chunkById.get(entry.chunkId) : null;
      const locator = entry.chunkId ? locators[entry.chunkId] : null;
      return {
        rank: entry.rank ?? index + 1,
        itemId: entry.itemId ?? null,
        chunkId: entry.chunkId ?? null,
        score: entry.score != null ? Number(Number(entry.score).toFixed(6)) : null,
        source: locator
          ? {
              docId: locator.docId,
              paragraphId: locator.paragraphId,
              heading: locator.heading,
              chunkId: entry.chunkId,
              charStart: locator.charStart,
              charEnd: locator.charEnd,
            }
          : null,
        text: chunk?.text ?? null,
      };
    });
    const context = assembleContext(ranking.map((entry) => {
      const chunk = entry.chunkId ? chunkById.get(entry.chunkId) : null;
      return { ...entry, text: chunk?.text ?? '' };
    }), locators, { maxChars: maxContextChars, maxItems: Math.min(5, topK) });
    const latencyMs = primaryResult.timings[q.id];
    return {
      id: q.id,
      query: q.query,
      category: q.category,
      answerable: q.answerable,
      overallStatus: 'COMPLETED',
      generationStatus: 'NOT_RUN',
      returnedCount: ranking.length,
      noResult: ranking.length === 0,
      topK: top,
      context,
      relevantItemIds: q.relevantItemIds,
      relevantChunkIds: q.relevantChunkIds,
      latencyMs: latencyMs != null ? Number(latencyMs.toFixed(4)) : null,
    };
  });

  const primaryEvaluation = primaryResult.evaluation;
  const primaryExtra = extraCounts(primaryEvaluation, topK);
  const primarySummary = primaryResult.summary;
  const totalMs = performance.now() - started;
  return {
    status: 'COMPLETED',
    pipelineType: 'retrieval-pipeline',
    generation: {
      status: 'NOT_RUN',
      reason: 'No generator is implemented or authorized in the migrated retrieval lab; no mock or fabricated answer is produced.',
      admissionLayer: 'diagnostic evidence features only; admission score is not factual-correctness probability',
    },
    embedding: {
      kind: provider.kind,
      backend: provider.backend ?? null,
      modelId: provider.modelId,
      modelRevision: provider.modelRevision ?? null,
      dimensions: provider.dimensions,
      normalization: provider.normalization ?? null,
      semanticQuality: String(provider.kind ?? '').startsWith('real-model')
        ? 'real local model vectors (environment-dependent, not bundled)'
        : 'deterministic hash-derived test vectors ONLY; not semantic embeddings',
      modelDir: provider.modelDir ? redactPath(provider.modelDir) : null,
      runtimeDir: provider.runtimeDir ? redactPath(provider.runtimeDir) : null,
    },
    pipeline: {
      primaryVariant: PRIMARY_VARIANT,
      primaryTarget: PRIMARY_TARGET,
      contextAssembly: {
        maxContextChars,
        maxCitations: Math.min(5, topK),
        strategy: 'primary chunk ranking with source locator/citation headers and character budget',
      },
      queryCount: queries.length,
      documents: corpus.items.length,
      chunks: corpus.chunks.length,
      timings: {
        totalWallMs: Number(totalMs.toFixed(3)),
        contextInitializeMs: Number(initMs.toFixed(3)),
        provider: context.stats,
      },
    },
    metrics: {
      primary: runTelemetry(provider, primaryEvaluation, primarySummary, primaryExtra),
      variants,
    },
    perQuery,
  };
}

function redactPath(value) {
  return String(value ?? '')
    .replaceAll(REPO_ROOT, '<migrated-root>')
    .replace(/[A-Za-z]:[\\/][^\s'"<>|,;]+/g, '<local-path>');
}

function redactMessage(message) {
  return redactPath(String(message ?? ''))
    .replace(/\/[^\s'"<>|,;]+/g, '<local-path>')
    .slice(0, 500);
}

async function tryRealProvider() {
  let provider = null;
  try {
    provider = await createRealEmbeddingProvider({ preferDClient: true });
    assertRealProvider(provider);
    await provider.initialize();
    return { ok: true, provider };
  } catch (error) {
    try { await provider?.dispose?.(); } catch { /* ignore */ }
    const message = String(error?.message ?? error);
    const missing = /missing|not found|MODEL_NOT_FOUND|MODEL_RUNTIME_MISSING|Cannot find module|cannot find/i.test(message);
    return {
      ok: false,
      error: {
        status: missing ? 'NOT_RUN' : 'BLOCKED',
        reason: redactMessage(message),
        note: 'Real model/runtime are optional and not bundled; supply a local ONNX model and transformers runtime to run this branch. No deterministic vectors are substituted for real-model metrics.',
      },
    };
  }
}

export async function runSyntheticPipeline(options = {}) {
  const args = {
    provider: 'deterministic',
    evalDate: '2026-12-17',
    maxContextChars: 800,
    topK: 10,
    ...options,
  };
  const docSet = JSON.parse(fs.readFileSync(DOCS_PATH, 'utf8'));
  const dataset = JSON.parse(fs.readFileSync(DATASET_PATH, 'utf8'));
  const { corpus, locators, chunking } = buildCorpusFromDocuments(docSet);
  const corpusValidation = validateCorpus(corpus);
  if (!corpusValidation.ok) {
    throw new Error(`synthetic corpus validation failed: ${corpusValidation.errors.join('; ')}`);
  }
  const datasetValidation = validateDataset(dataset, corpus);
  if (!datasetValidation.ok) {
    throw new Error(`synthetic dataset validation failed: ${datasetValidation.errors.join('; ')}`);
  }

  const out = {
    schemaVersion: 'phase04-e-retrieval-evaluation-1',
    generatedAt: new Date().toISOString(),
    pipelineType: 'retrieval-pipeline',
    dataset: {
      datasetId: dataset.datasetId,
      corpusVersion: dataset.corpusVersion,
      synthetic: true,
      license: docSet.license,
      provenance: docSet.provenance,
      sourceEvidence: 'self-authored synthetic documents; no private corpus or user records',
      counts: {
        documents: corpus.items.length,
        paragraphs: chunking.paragraphs,
        chunks: corpus.chunks.length,
        queries: dataset.queries.length,
        answerable: dataset.queries.filter((q) => q.answerable === true).length,
        unanswerable: dataset.queries.filter((q) => q.answerable === false).length,
        categories: datasetValidation.summary.categories,
      },
      hardCases: dataset.hardCases,
      datasetValidation: {
        ok: true,
        warnings: datasetValidation.warnings,
        summary: {
          schemaVersion: datasetValidation.summary.schemaVersion,
          splits: datasetValidation.summary.splits,
          answerability: datasetValidation.summary.answerability,
          layers: datasetValidation.summary.layers,
        },
      },
      corpusValidation: {
        ok: true,
        warnings: corpusValidation.warnings,
      },
    },
    chunking,
    reproduction: {
      cwd: 'migrated/',
      offlineDeterministic: 'node labs/retrieval/run-synthetic-pipeline.mjs --provider deterministic --out <file>',
      realModel: 'set AMADEUS_EMBEDDING_RUNTIME_DIR (or legacy TA01_NODE_INFERENCE_DIR) to a local node-inference directory, then: node labs/retrieval/run-synthetic-pipeline.mjs --provider real --out <file>',
      note: 'No network access or automatic model download is performed.',
    },
    limitations: [
      'Small hand-authored synthetic dataset (7 documents, 10 queries): metrics are functional/regression checks only, not production accuracy or real-user quality evidence.',
      'Deterministic fixture vectors are hash-derived test vectors, not semantic embeddings; their dense branch and hybrid rankings are not evidence of semantic retrieval quality.',
      'Real-model results depend on a locally supplied ONNX model/runtime and are labeled separately; no model weights are bundled.',
      'H0-core (isolated lexical core) and H0-formal (CorpusSearch default) are different calibers and reported separately.',
      'No answer-generation model is called; generation status is NOT_RUN and admission is diagnostic-only.',
      'No reranker or LLM query rewrite is implemented or run.',
    ],
    runs: {},
  };

  if (args.provider === 'deterministic' || args.provider === 'both') {
    const provider = createDeterministicFixtureProvider({ dimensions: 32 });
    await provider.initialize();
    try {
      out.runs.deterministic = await evaluateWithProvider({
        corpus, locators, queries: dataset.queries, provider,
        evalDate: args.evalDate, maxContextChars: args.maxContextChars, topK: args.topK,
      });
    } finally {
      await provider.dispose();
    }
  }

  if (args.provider === 'real' || args.provider === 'both') {
    const real = await tryRealProvider();
    if (!real.ok) {
      out.runs.real = { status: real.error.status, pipelineType: 'retrieval-pipeline', generation: { status: 'NOT_RUN' }, error: real.error };
    } else {
      try {
        out.runs.real = await evaluateWithProvider({
          corpus, locators, queries: dataset.queries, provider: real.provider,
          evalDate: args.evalDate, maxContextChars: args.maxContextChars, topK: args.topK,
        });
      } catch (error) {
        out.runs.real = {
          status: /missing|not found|MODEL_NOT_FOUND|MODEL_RUNTIME_MISSING/i.test(String(error?.message)) ? 'NOT_RUN' : 'BLOCKED',
          pipelineType: 'retrieval-pipeline',
          generation: { status: 'NOT_RUN' },
          error: {
            status: 'BLOCKED',
            reason: redactMessage(error?.message ?? error),
            note: 'Real-model run failed; no deterministic fallback metrics are substituted.',
          },
        };
      } finally {
        try { await real.provider.dispose(); } catch { /* ignore */ }
      }
    }
  }

  out.status = {
    deterministic: out.runs.deterministic?.status ?? 'NOT_REQUESTED',
    real: out.runs.real?.status ?? 'NOT_REQUESTED',
  };
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = await runSyntheticPipeline(args);
  const text = `${JSON.stringify(result, null, 2)}\n`;
  if (args.out) {
    const outPath = path.resolve(args.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, text, 'utf8');
    console.log(JSON.stringify({
      ok: true,
      out: redactPath(outPath),
      status: result.status,
      summary: {
        deterministicPrimary: result.runs.deterministic?.metrics?.primary?.metrics ?? null,
        realPrimary: result.runs.real?.metrics?.primary?.metrics ?? null,
      },
    }, null, 2));
  } else {
    process.stdout.write(text);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`FAIL - synthetic pipeline: ${error?.stack ?? error}`);
    process.exitCode = 1;
  });
}

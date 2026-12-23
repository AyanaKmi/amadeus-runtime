// Dev-only H0-H7 ablation with the REAL embedding model (Agent D client).
// NEVER reads the frozen L3 test split (dataset.json / test labels). All
// parameter selection uses dataset.dev.json only.
//
// Usage:
//   node labs/retrieval/run-dev-ablation.mjs [--dataset DEV_DATASET] [--corpus CORPUS]
//     [--out-dir output/embedding-lab] [--model-dir MODEL_DIR]

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  createRealEmbeddingProvider, assertRealProvider, DEFAULT_MODEL_DIR,
  CHUNKING_VERSION, EMBEDDING_PIPELINE_VERSION,
} from './src/providers.mjs';
import {
  ExperimentContext, normalizeExperimentConfig, evaluateVariant, VARIANT_IDS,
  DEFAULT_EXPERIMENT_CONFIG,
} from './src/experiment-core.mjs';
import {
  pairedBootstrapRows, DEFAULT_BOOTSTRAP_SAMPLES, DEFAULT_BOOTSTRAP_SEED,
} from './src/bootstrap.mjs';
import {
  extractKeyIdentifiers, classifyQueryType, countKeyIdentifierRegressions,
  identifierKindSummary, deriveCorpusEntityNames,
} from './src/identifier-protection.mjs';
import { rewriteQuery, rewriteStats } from './src/query-rewrite.mjs';
import { DEFAULT_ADMISSION_POLICY, normalizeAdmissionPolicy } from './src/admission.mjs';
import { validateDataset, validateCorpus } from '../../scripts/retrieval-eval/dataset.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const defaultDataset = path.join(repoRoot, 'test/fixtures/retrieval/phase03b/dataset.dev.json');
const defaultCorpus = path.join(repoRoot, 'test/fixtures/retrieval/phase03b/corpus.json');
const defaultOutDir = path.join(repoRoot, 'output/embedding-lab');

function argValue(argv, flag, fallback = null) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : fallback;
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function gitCommit() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function round4(v) { return v == null ? null : Number(Number(v).toFixed(4)); }

function compactSummary(summary) {
  const m = summary.metrics;
  const val = (entry) => (entry?.value == null ? null : round4(entry.value));
  return {
    counts: summary.counts,
    hit_at_1: { value: val(m.hit_at_1), n: m.hit_at_1?.n ?? 0 },
    hit_at_5: { value: val(m.hit_at_5), n: m.hit_at_5?.n ?? 0 },
    recall_at_10: { value: val(m.recall_at_10), n: m.recall_at_10?.n ?? 0 },
    recall_at_5: { value: val(m.recall_at_5), n: m.recall_at_5?.n ?? 0 },
    mrr: { value: val(m.mrr), n: m.mrr?.n ?? 0 },
    ndcg_at_10: { value: val(m.ndcg_at_10), n: m.ndcg_at_10?.n ?? 0 },
    falseRecall: summary.abstention.falseRecall,
    wrongAdmission: summary.abstention.wrongAdmission,
    falseReject: summary.abstention.falseReject,
    multiEvidence: {
      n: summary.multiEvidence.n,
      fullRecallAt5: summary.multiEvidence.fullRecallAt5,
      fullRecallAt10: summary.multiEvidence.fullRecallAt10,
      meanRecallAt5: summary.multiEvidence.meanRecallAt5,
      meanRecallAt10: summary.multiEvidence.meanRecallAt10,
    },
    candidateFullRecallAtK: summary.candidateFullRecallAtK,
    latencyMs: summary.latencyMs,
    categories: Object.fromEntries(Object.entries(summary.categories).map(([cat, b]) => [cat, {
      n: b.counts.total,
      scorable: b.counts.scorableAnswerable,
      hit_at_5: b.hit_at_5.value,
      recall_at_10: b.recall_at_10.value,
      mrr: b.mrr.value,
      ndcg_at_10: b.ndcg_at_10.value,
      falseRecall: b.falseRecall.value,
      falseReject: b.falseReject.value,
    }])),
    protection: summary.protection,
  };
}

function compositeScore(resultsByTarget) {
  const targets = ['item', 'chunk'];
  const pick = (target, metric) => resultsByTarget[target]?.summary?.metrics?.[metric]?.value ?? null;
  const mean = (fn) => {
    const vals = targets.map(fn).filter((v) => typeof v === 'number' && Number.isFinite(v));
    return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  };
  const meanNdcg10 = mean((t) => pick(t, 'ndcg_at_10'));
  const meanHit5 = mean((t) => pick(t, 'hit_at_5'));
  const meanMrr = mean((t) => pick(t, 'mrr'));
  const meanRecall10 = mean((t) => pick(t, 'recall_at_10'));
  const composite = (meanNdcg10 ?? 0) * 0.4 + (meanHit5 ?? 0) * 0.25 + (meanMrr ?? 0) * 0.2 + (meanRecall10 ?? 0) * 0.15;
  return { composite: round4(composite), meanNdcg10: round4(meanNdcg10), meanHit5: round4(meanHit5), meanMrr: round4(meanMrr), meanRecall10: round4(meanRecall10) };
}

function evalTargets({ context, queries, targets, variant, config, bootstrap = false }) {
  return (async () => {
    const out = {};
    for (const target of targets) {
      out[target] = await evaluateVariant({
        context, queries, split: 'dev', target, variant, config,
        bootstrapSamples: DEFAULT_BOOTSTRAP_SAMPLES, bootstrapSeed: DEFAULT_BOOTSTRAP_SEED,
        collectPerQuery: false, // details collected for final variants below if needed
      });
      void bootstrap;
    }
    return out;
  })();
}

function stabilizeBootstrap({ queries, variantEval, baselineEval, samples, seed }) {
  return pairedBootstrapRows({
    queries,
    rowsA: variantEval.evaluation.perQuery,
    rowsB: baselineEval.evaluation.perQuery,
    samples,
    seed,
    confidence: 0.95,
  });
}

function pickBestGrid(entries) {
  return entries.slice().sort((a, b) => {
    if (b.score.composite !== a.score.composite) return b.score.composite - a.score.composite;
    if (b.score.meanNdcg10 !== a.score.meanNdcg10) return b.score.meanNdcg10 - a.score.meanNdcg10;
    if (b.score.meanHit5 !== a.score.meanHit5) return b.score.meanHit5 - a.score.meanHit5;
    if (b.score.meanMrr !== a.score.meanMrr) return b.score.meanMrr - a.score.meanMrr;
    if (a.id !== b.id) return String(a.id).localeCompare(String(b.id));
    return 0;
  })[0];
}

function metricDelta(a, b) {
  return a == null || b == null ? null : round4(a - b);
}

function main() {
  const argv = process.argv.slice(2);
  const datasetPath = path.resolve(argValue(argv, '--dataset', defaultDataset));
  const corpusPath = path.resolve(argValue(argv, '--corpus', defaultCorpus));
  const outDir = path.resolve(argValue(argv, '--out-dir', defaultOutDir));
  const modelDir = path.resolve(argValue(argv, '--model-dir', DEFAULT_MODEL_DIR));
  if (path.basename(datasetPath) === 'dataset.json') {
    throw new Error('run-dev-ablation refuses the full/frozen dataset.json; use dataset.dev.json (dev split only)');
  }
  const dataset = JSON.parse(fs.readFileSync(datasetPath, 'utf8'));
  const corpus = JSON.parse(fs.readFileSync(corpusPath, 'utf8'));
  if (dataset.queries.some((q) => q.split !== 'dev')) throw new Error('dev ablation dataset must contain dev queries only');
  const corpusValidation = validateCorpus(corpus);
  const datasetValidation = validateDataset(dataset, corpus);
  if (!corpusValidation.ok) throw new Error(`corpus validation failed: ${corpusValidation.errors.slice(0, 5).join('; ')}`);
  if (!datasetValidation.ok) throw new Error(`dataset validation failed: ${datasetValidation.errors.slice(0, 5).join('; ')}`);
  const queries = dataset.queries.filter((q) => q.split === 'dev');
  const datasetSha256 = sha256File(datasetPath);
  const corpusSha256 = sha256File(corpusPath);
  const commit = gitCommit();
  const entities = deriveCorpusEntityNames(corpus);
  void entities;

  return (async () => {
    const runStart = performance.now();
    const provider = await createRealEmbeddingProvider({ modelDir, preferDClient: true });
    assertRealProvider(provider);
    await provider.initialize();
    const context = new ExperimentContext({ corpus, provider, evalDate: '2026-12-17' });
    await context.initialize();
    const modelIdentity = {
      providerKind: provider.kind,
      backend: provider.backend,
      backendNote: provider.backendNote ?? null,
      modelId: provider.modelId,
      modelRevision: provider.modelRevision,
      revisionKnown: provider.revisionKnown ?? false,
      dtype: provider.dtype,
      dimensions: provider.dimensions,
      normalization: provider.normalization,
      queryPrefix: provider.queryPrefix,
      passagePrefix: provider.passagePrefix,
      embeddingPipelineVersion: EMBEDDING_PIPELINE_VERSION,
      chunkingVersion: CHUNKING_VERSION,
      passageTemplate: 'item.title + "\\n" + chunk.text',
      indexEntries: context.corpusCtx.activeChunks.length,
      rejectedVectors: context.denseIndex.rejected.length,
      passageEmbeddingMs: context.passageEmbeddingMs,
      initializeMs: context.initializeMs,
    };

    const targets = ['item', 'chunk'];
    // 1) Baselines and H1 dense-only.
    const baseline = {};
    for (const variant of ['H0-formal', 'H0-core', 'H1']) {
      baseline[variant] = await evalTargets({ context, queries, targets, variant, config: DEFAULT_EXPERIMENT_CONFIG });
      console.log(`evaluated ${variant}`);
    }

    // 2) Small explainable H2/H3/H4/H5 dev tuning grid.
    const gridCombos = [
      { id: 'ck20_k60_w50', candidateK: 20, rrfK: 60, lexicalWeight: 0.5, denseWeight: 0.5, rationale: 'shallower candidate pool, neutral weights' },
      { id: 'ck50_k60_w50', candidateK: 50, rrfK: 60, lexicalWeight: 0.5, denseWeight: 0.5, rationale: 'default pool, neutral weights' },
      { id: 'ck50_k10_w50', candidateK: 50, rrfK: 10, lexicalWeight: 0.5, denseWeight: 0.5, rationale: 'sharper RRF top-rank emphasis' },
      { id: 'ck50_k60_w60', candidateK: 50, rrfK: 60, lexicalWeight: 0.6, denseWeight: 0.4, rationale: 'slightly more lexical weight' },
      { id: 'ck50_k60_w40', candidateK: 50, rrfK: 60, lexicalWeight: 0.4, denseWeight: 0.6, rationale: 'slightly more dense weight' },
      { id: 'ck50_k60_w35', candidateK: 50, rrfK: 60, lexicalWeight: 0.35, denseWeight: 0.65, rationale: 'more dense semantic emphasis' },
    ];
    const tuningGrid = [];
    const evalGrid = async (variant, combo) => {
      const cfg = normalizeExperimentConfig({
        ...DEFAULT_EXPERIMENT_CONFIG, candidateK: combo.candidateK, rrfK: combo.rrfK,
        lexicalWeight: combo.lexicalWeight, denseWeight: combo.denseWeight,
      });
      const evals = await evalTargets({ context, queries, targets, variant, config: cfg });
      const score = compositeScore(evals);
      const entry = {
        variant, comboId: combo.id, rationale: combo.rationale,
        config: { candidateK: combo.candidateK, finalK: DEFAULT_EXPERIMENT_CONFIG.finalK, rrfK: combo.rrfK, lexicalWeight: combo.lexicalWeight, denseWeight: combo.denseWeight },
        score, item: compactSummary(evals.item.summary), chunk: compactSummary(evals.chunk.summary),
      };
      tuningGrid.push(entry);
      console.log(`grid ${variant} ${combo.id}: composite=${score.composite} ndcg=${score.meanNdcg10}`);
      return { entry, evals };
    };
    // H2 union depends on candidateK only.
    for (const ck of [20, 50]) await evalGrid('H2', { id: `ck${ck}`, candidateK: ck, rrfK: 60, lexicalWeight: 0.5, denseWeight: 0.5, rationale: 'candidate union depth' });
    // H3 standard RRF depends on candidateK/rrfK only.
    for (const combo of gridCombos.filter((c) => c.id !== 'ck50_k60_w60' && c.id !== 'ck50_k60_w40' && c.id !== 'ck50_k60_w35')) {
      await evalGrid('H3', combo);
    }
    // H4 weighted RRF and H5 RRF+identifier protection use all small combos.
    for (const combo of gridCombos) {
      await evalGrid('H4', combo);
      await evalGrid('H5', combo);
    }
    const bestH2 = pickBestGrid(tuningGrid.filter((e) => e.variant === 'H2'));
    const bestH3 = pickBestGrid(tuningGrid.filter((e) => e.variant === 'H3'));
    const bestH4 = pickBestGrid(tuningGrid.filter((e) => e.variant === 'H4'));
    const bestH5 = pickBestGrid(tuningGrid.filter((e) => e.variant === 'H5'));
    const rankingCandidates = [bestH2, bestH3, bestH4, bestH5].filter(Boolean);
    const bestOverall = pickBestGrid(rankingCandidates);
    const bestEntryByVariant = { H2: bestH2, H3: bestH3, H4: bestH4, H5: bestH5 };
    const chosenParams = {
      candidateK: bestOverall.config.candidateK,
      finalK: bestOverall.config.finalK,
      rrfK: bestOverall.config.rrfK,
      lexicalWeight: bestOverall.config.lexicalWeight,
      denseWeight: bestOverall.config.denseWeight,
    };
    const baseVariant = bestOverall.variant;
    const chosenBaseConfig = normalizeExperimentConfig({
      ...DEFAULT_EXPERIMENT_CONFIG,
      ...chosenParams,
      baseVariant,
      identifierProtection: { enabled: true, retentionK: 1, applyToAll: false },
      admission: { ...DEFAULT_ADMISSION_POLICY },
    });

    // 3) H6 admission experiment: small opt-in enforce grid (default stays diagnostic).
    const admissionPolicies = [
      { id: 'enforce_id0.5', minIdentifierCoverage: 0.5, minLexicalCoverage: 0, minTop1Margin: 0, requireDenseBm25Top1Agreement: false, requireNoVersionTimeConflict: false },
      { id: 'enforce_id0.5_lex0.2', minIdentifierCoverage: 0.5, minLexicalCoverage: 0.2, minTop1Margin: 0, requireDenseBm25Top1Agreement: false, requireNoVersionTimeConflict: false },
      { id: 'enforce_id0.5_lex0.3', minIdentifierCoverage: 0.5, minLexicalCoverage: 0.3, minTop1Margin: 0, requireDenseBm25Top1Agreement: false, requireNoVersionTimeConflict: false },
      { id: 'enforce_id0.75_lex0.25_margin0.1', minIdentifierCoverage: 0.75, minLexicalCoverage: 0.25, minTop1Margin: 0.1, requireDenseBm25Top1Agreement: false, requireNoVersionTimeConflict: false },
    ];
    const admissionGrid = [];
    for (const pol of admissionPolicies) {
      const cfg = normalizeExperimentConfig({
        ...chosenBaseConfig,
        admission: { ...DEFAULT_ADMISSION_POLICY, mode: 'enforce', ...pol },
      });
      const evals = await evalTargets({ context, queries, targets, variant: 'H6', config: cfg });
      const itemS = compactSummary(evals.item.summary);
      const chunkS = compactSummary(evals.chunk.summary);
      const score = compositeScore(evals);
      const baseFR = baseline['H0-core'].item.summary.abstention.falseRecall.value ?? 1;
      const fr = itemS.falseRecall.value ?? 0;
      const frej = itemS.falseReject.value ?? 0;
      const admissionScore = round4((baseFR - fr) - 0.5 * frej);
      const entry = {
        id: pol.id, policy: { ...DEFAULT_ADMISSION_POLICY, mode: 'enforce', ...pol },
        score: { ...score, admissionScore, falseRecallReduction: round4(baseFR - fr) },
        item: itemS, chunk: chunkS,
      };
      admissionGrid.push(entry);
      console.log(`H6 ${pol.id}: wrongAdmission=${itemS.falseRecall.value} falseReject=${itemS.falseReject.value}`);
      void cfg;
    }
    const bestAdmission = admissionGrid.slice().sort((a, b) => {
      const aOk = (a.item.falseReject.value ?? 0) <= 0.05 ? 1 : 0;
      const bOk = (b.item.falseReject.value ?? 0) <= 0.05 ? 1 : 0;
      if (bOk !== aOk) return bOk - aOk;
      if (b.score.admissionScore !== a.score.admissionScore) return b.score.admissionScore - a.score.admissionScore;
      if ((a.item.falseReject.value ?? 1) !== (b.item.falseReject.value ?? 1)) return (a.item.falseReject.value ?? 1) - (b.item.falseReject.value ?? 1);
      return a.id.localeCompare(b.id);
    })[0];
    const chosenH6Config = normalizeExperimentConfig({
      ...chosenBaseConfig,
      admission: bestAdmission.policy,
    });

    // 4) H7 deterministic rewrite/multi-query small grid.
    const rewriteCombos = [
      { id: 'max2_tokens', maxVariants: 2, includeTokenVariant: true, rationale: 'original + one rewrite (identifier decomposition/alias)' },
      { id: 'max3_tokens', maxVariants: 3, includeTokenVariant: true, rationale: 'original + two low-cost variants' },
      { id: 'max4_tokens', maxVariants: 4, includeTokenVariant: true, rationale: 'up to four variants incl token split' },
      { id: 'max4_notokens', maxVariants: 4, includeTokenVariant: false, rationale: 'up to 4 variants without keyword token split' },
    ];
    const rewriteGrid = [];
    for (const rw of rewriteCombos) {
      const cfg = normalizeExperimentConfig({
        ...chosenBaseConfig,
        queryRewrite: { maxVariants: rw.maxVariants, includeTokenVariant: rw.includeTokenVariant, originalWeight: 1, variantWeight: 1 },
      });
      const evals = await evalTargets({ context, queries, targets, variant: 'H7', config: cfg });
      const score = compositeScore(evals);
      const entry = {
        id: rw.id, rationale: rw.rationale, queryRewrite: cfg.queryRewrite,
        score, item: compactSummary(evals.item.summary), chunk: compactSummary(evals.chunk.summary),
      };
      rewriteGrid.push(entry);
      console.log(`H7 ${rw.id}: composite=${score.composite} ndcg=${score.meanNdcg10}`);
    }
    const bestRewrite = rewriteGrid.slice().sort((a, b) => {
      if (b.score.composite !== a.score.composite) return b.score.composite - a.score.composite;
      if (b.score.meanNdcg10 !== a.score.meanNdcg10) return b.score.meanNdcg10 - a.score.meanNdcg10;
      if (a.queryRewrite.maxVariants !== b.queryRewrite.maxVariants) return a.queryRewrite.maxVariants - b.queryRewrite.maxVariants;
      return a.id.localeCompare(b.id);
    })[0];
    const chosenH7Config = normalizeExperimentConfig({
      ...chosenBaseConfig,
      queryRewrite: { ...bestRewrite.queryRewrite },
    });

    // 5) Final H0-H7 runs on both targets with dev-selected parameters.
    const finalConfigs = {
      'H0-formal': normalizeExperimentConfig(DEFAULT_EXPERIMENT_CONFIG),
      'H0-core': normalizeExperimentConfig(DEFAULT_EXPERIMENT_CONFIG),
      H1: normalizeExperimentConfig(DEFAULT_EXPERIMENT_CONFIG),
      H2: normalizeExperimentConfig({ ...DEFAULT_EXPERIMENT_CONFIG, candidateK: chosenParams.candidateK, rrfK: chosenParams.rrfK }),
      H3: normalizeExperimentConfig({ ...DEFAULT_EXPERIMENT_CONFIG, ...chosenParams }),
      H4: normalizeExperimentConfig({ ...DEFAULT_EXPERIMENT_CONFIG, ...chosenParams }),
      H5: normalizeExperimentConfig({ ...DEFAULT_EXPERIMENT_CONFIG, ...chosenParams, identifierProtection: { enabled: true, retentionK: 1, applyToAll: false } }),
      H6: chosenH6Config,
      H7: chosenH7Config,
    };
    const final = {};
    for (const variant of VARIANT_IDS) {
      const out = {};
      for (const target of targets) {
        out[target] = await evaluateVariant({
          context, queries, split: 'dev', target, variant, config: finalConfigs[variant],
          bootstrapSamples: DEFAULT_BOOTSTRAP_SAMPLES, bootstrapSeed: DEFAULT_BOOTSTRAP_SEED,
          collectPerQuery: ['H5', 'H6', 'H7', 'H1'].includes(variant),
        });
      }
      final[variant] = out;
      console.log(`final ${variant} item nDCG@10=${out.item.summary.metrics.ndcg_at_10.value} chunk nDCG@10=${out.chunk.summary.metrics.ndcg_at_10.value}`);
    }

    // 6) Bootstrap + identifier regression diagnostics (dev labels only for metrics).
    const bootstrap = {};
    const identifierRegression = {};
    const textMaps = { item: context.corpusCtx.textByIdFor('item'), chunk: context.corpusCtx.textByIdFor('chunk') };
    for (const variant of ['H0-formal', ...VARIANT_IDS]) {
      bootstrap[variant] = {};
      identifierRegression[variant] = {};
      for (const target of targets) {
        const bCore = stabilizeBootstrap({
          queries,
          variantEval: final[variant][target],
          baselineEval: final['H0-core'][target],
          samples: DEFAULT_BOOTSTRAP_SAMPLES,
          seed: DEFAULT_BOOTSTRAP_SEED,
        });
        const bFormal = stabilizeBootstrap({
          queries,
          variantEval: final[variant][target],
          baselineEval: final['H0-formal'][target],
          samples: DEFAULT_BOOTSTRAP_SAMPLES,
          seed: DEFAULT_BOOTSTRAP_SEED,
        });
        bootstrap[variant][target] = { vsH0Core: bCore, vsH0Formal: bFormal };
        const baseRanks = final['H0-core'][target].rankings;
        const curRanks = final[variant][target].rankings;
        identifierRegression[variant][target] = countKeyIdentifierRegressions({
          queries, candidateTextById: textMaps[target], rankingsA: baseRanks, rankingsB: curRanks,
          target, K: 10, entities: context.corpusCtx.entities,
        });
      }
    }
    // Protection regression check H4 -> H5 (same selected params).
    const protectionRegression = {};
    for (const target of targets) {
      protectionRegression[target] = countKeyIdentifierRegressions({
        queries, candidateTextById: textMaps[target],
        rankingsA: final.H4[target].rankings, rankingsB: final.H5[target].rankings,
        target, K: 10, entities: context.corpusCtx.entities,
      });
    }

    // 7) Selection of frozen candidate variant (ranking-quality based; admission
    // stays diagnostic by contract, H6 enforce recorded as opt-in experiment).
    const baseScore = compositeScore(final[baseVariant]);
    const h7Score = compositeScore(final.H7);
    const frozenVariant = h7Score.composite > baseScore.composite ? 'H7' : baseVariant;
    const frozenScore = compositeScore(final[frozenVariant]);
    const selectedConfig = normalizeExperimentConfig({
      ...chosenBaseConfig,
      baseVariant,
      queryRewrite: { ...chosenH7Config.queryRewrite },
      identifierProtection: { enabled: true, retentionK: 1, applyToAll: false },
      admission: { ...DEFAULT_ADMISSION_POLICY }, // default diagnostic only
    });
    const frozenAlgorithm = {
      variant: frozenVariant,
      baseVariant,
      params: { ...chosenParams },
      identifierProtection: { ...selectedConfig.identifierProtection },
      queryRewrite: { ...selectedConfig.queryRewrite },
      admission: {
        mode: 'diagnostic',
        defaultPolicy: { ...DEFAULT_ADMISSION_POLICY },
      },
      admissionExperiment: {
        mode: 'enforce',
        policy: { ...bestAdmission.policy },
        note: 'Opt-in experiment only; default admission mode remains diagnostic (never rejects/changes rankings).',
      },
      selectionRule: 'dev-only ranking composite 0.40*mean(nDCG@10) + 0.25*mean(Hit@5) + 0.20*mean(MRR) + 0.15*mean(Recall@10) averaged over item+chunk; H7 replaces base only if strictly higher composite',
    };

    const frozenConfig = {
      schemaVersion: 'amadeus-lab-1-frozen-config-1',
      frozenAt: new Date().toISOString(),
      frozenBy: 'Agent E',
      baselineCommit: commit,
      selectionSplit: 'dev',
      frozenTestRead: false,
      seed: {
        bootstrapSeed: DEFAULT_BOOTSTRAP_SEED,
        bootstrapSamples: DEFAULT_BOOTSTRAP_SAMPLES,
        prng: 'mulberry32',
      },
      dataset: {
        path: path.relative(repoRoot, datasetPath).replace(/\\/g, '/'),
        sha256: datasetSha256,
        split: 'dev',
        queries: queries.length,
        answerable: queries.filter((q) => q.answerable === true).length,
        unanswerable: queries.filter((q) => q.answerable === false).length,
        groups: new Set(queries.map((q) => q.group)).size,
      },
      corpus: {
        path: path.relative(repoRoot, corpusPath).replace(/\\/g, '/'),
        sha256: corpusSha256,
        items: corpus.items.length,
        chunks: corpus.chunks.length,
      },
      model: modelIdentity,
      algorithm: frozenAlgorithm,
      selection: {
        method: frozenAlgorithm.selectionRule,
        winnersByVariant: {
          H2: bestH2?.comboId ?? null,
          H3: bestH3?.comboId ?? null,
          H4: bestH4?.comboId ?? null,
          H5: bestH5?.comboId ?? null,
          H6: bestAdmission.id,
          H7: bestRewrite.id,
        },
        baseWinner: { variant: baseVariant, comboId: bestOverall.comboId, score: baseScore },
        h7Score,
        frozenVariant,
        frozenScore,
        rationale: frozenVariant === 'H7'
          ? 'H7 deterministic rewrite/multi-query improved dev composite over base candidate; default admission remains diagnostic.'
          : 'H7 did not improve dev composite over base candidate; frozen candidate keeps simpler base variant.',
        gridEntries: tuningGrid.map((e) => ({ variant: e.variant, comboId: e.comboId, score: e.score, item_ndcg10: e.item.ndcg_at_10.value, chunk_ndcg10: e.chunk.ndcg_at_10.value })),
        admissionGrid: admissionGrid.map((e) => ({ id: e.id, score: e.score, item_falseRecall: e.item.falseRecall, item_falseReject: e.item.falseReject })),
        rewriteGrid: rewriteGrid.map((e) => ({ id: e.id, score: e.score, queryRewrite: e.queryRewrite })),
      },
      frozenDevMetrics: {
        item: compactSummary(final[frozenVariant].item.summary),
        chunk: compactSummary(final[frozenVariant].chunk.summary),
      },
      testInvocation: [
        'node labs/retrieval/run-experiment.mjs --dataset test/fixtures/retrieval/phase03b/dataset.json --corpus test/fixtures/retrieval/phase03b/corpus.json --split test --target both --variant frozen --config output/embedding-lab/ablation/frozen-config.json --model-dir "runtime/node-inference/model-cache/Xenova/multilingual-e5-small" --output output/retrieval-lab/independent/test-frozen.json --bootstrap-group --bootstrap-samples 4000 --bootstrap-seed 20261217',
        'node labs/retrieval/run-experiment.mjs --dataset test/fixtures/retrieval/phase03b/dataset.json --corpus test/fixtures/retrieval/phase03b/corpus.json --split test --target both --variant all --config output/embedding-lab/ablation/frozen-config.json --model-dir "runtime/node-inference/model-cache/Xenova/multilingual-e5-small" --output output/retrieval-lab/independent/test-all-variants.json --bootstrap-group --bootstrap-samples 4000 --bootstrap-seed 20261217',
      ],
      notes: [
        'Frozen solely from L3 dev split (dataset.dev.json); frozen test split was not read or used for selection.',
        'H0-formal is production CorpusSearch default (composite authority/freshness/scope ranking); H0-core is isolated lexical core used as hybrid lexical branch. They are reported separately and not mixed.',
        'H2 candidate union uses best-source-rank ordering, not raw score addition; H3/H4 use RRF ranks; H5 adds deterministic post-fusion identifier protection.',
        'Default admission mode is diagnostic only; H6 enforce policy is an explicit opt-in experiment, not applied by default.',
      ],
    };

    // 8) Write outputs.
    const ablationDir = path.join(outDir, 'ablation');
    const vectorDir = path.join(outDir, 'vector');
    const hybridDir = path.join(outDir, 'hybrid');
    fs.mkdirSync(ablationDir, { recursive: true });
    fs.mkdirSync(vectorDir, { recursive: true });
    fs.mkdirSync(hybridDir, { recursive: true });
    fs.writeFileSync(path.join(ablationDir, 'frozen-config.json'), JSON.stringify(frozenConfig, null, 2) + '\n', 'utf8');

    const ablationJson = {
      schemaVersion: 'amadeus-lab-1-dev-ablation-1',
      generatedAt: new Date().toISOString(),
      commit,
      datasetSha256,
      corpusSha256,
      split: 'dev',
      frozenTestRead: false,
      model: modelIdentity,
      contextStats: context.stats,
      runMs: Number((performance.now() - runStart).toFixed(1)),
      seed: frozenConfig.seed,
      inputs: {
        datasetPath: path.relative(repoRoot, datasetPath).replace(/\\/g, '/'),
        corpusPath: path.relative(repoRoot, corpusPath).replace(/\\/g, '/'),
        queries: queries.length,
        answerable: frozenConfig.dataset.answerable,
        unanswerable: frozenConfig.dataset.unanswerable,
      },
      calibers: {
        'H0-formal': 'Formal CorpusSearch default (identifierTerms=true, k1=1.2 b=0.75, diagnostic confidence, composite authority/freshness/scope ranking) over fixture snapshot; topK<=10.',
        'H0-core': 'Isolated lexical core (same lexical scoring/gates as H0-formal lexical branch) used as lexical source for H2-H7; reported separately.',
        H1: 'Exact vector scan dense-only using real multilingual-e5-small (q4/q8) passage/query embeddings; active+floor-eligible chunks; L2 cosine.',
        H2: 'BM25 lexical-core + dense candidate union ranked by best source rank (no raw score sum).',
        H3: 'Standard RRF: sum 1/(rrfK+rank).',
        H4: 'Weighted RRF: lexicalWeight/(rrfK+rank_lex) + denseWeight/(rrfK+rank_dense).',
        H5: 'Weighted RRF + deterministic post-fusion identifier protection.',
        H6: 'Best candidate + opt-in evidence admission enforce experiment (default diagnostic remains).',
        H7: 'Best candidate + deterministic query rewrite/multi-query RRF (original always retained).',
      },
      variants: Object.fromEntries(VARIANT_IDS.map((variant) => [variant, {
        config: finalConfigs[variant],
        item: compactSummary(final[variant].item.summary),
        chunk: compactSummary(final[variant].chunk.summary),
        bootstrap: bootstrap[variant],
        identifierRegressionsVsH0Core: identifierRegression[variant],
        protectionRegressionH4ToH5: variant === 'H5' ? protectionRegression : undefined,
      }])),
      protectionRegressionH4ToH5: protectionRegression,
      tuningGrid,
      admissionGrid,
      rewriteGrid,
      selection: frozenConfig.selection,
      frozenConfigPath: 'output/embedding-lab/ablation/frozen-config.json',
      frozenConfigSha256: crypto.createHash('sha256').update(JSON.stringify(frozenConfig)).digest('hex'),
    };
    fs.writeFileSync(path.join(ablationDir, 'dev-ablation.json'), JSON.stringify(ablationJson, null, 2) + '\n', 'utf8');

    // Vector baseline report (H1 dense only).
    const vectorBaseline = {
      schemaVersion: 'amadeus-lab-1-vector-baseline-1',
      generatedAt: new Date().toISOString(),
      split: 'dev',
      frozenTestRead: false,
      model: modelIdentity,
      index: {
        entries: context.corpusCtx.activeChunks.length,
        dimensions: context.indexDimensions,
        metric: 'cosine',
        normalization: 'l2',
        vectorType: 'Float32Array',
        rejectedVectors: context.denseIndex.rejected.length,
        dedupeContent: true,
        filters: 'active + effectiveUntil>=evalDate + floor (administered or official/first_party); withdrawn/tombstone/not-visible excluded',
      },
      realVsSynthetic: 'H1 quality uses real multilingual-e5-small vectors via Agent D client; synthetic deterministic vectors are used only for algorithm/cache/unit/performance tests and are never used as quality evidence.',
      testSet: { H1: { item: compactSummary(final.H1.item.summary), chunk: compactSummary(final.H1.chunk.summary) } },
      baselines: {
        'H0-formal': { item: compactSummary(final['H0-formal'].item.summary), chunk: compactSummary(final['H0-formal'].chunk.summary) },
        'H0-core': { item: compactSummary(final['H0-core'].item.summary), chunk: compactSummary(final['H0-core'].chunk.summary) },
      },
      bootstrap: { item: bootstrap.H1.item, chunk: bootstrap.H1.chunk },
    };
    fs.writeFileSync(path.join(vectorDir, 'vector-baseline.json'), JSON.stringify(vectorBaseline, null, 2) + '\n', 'utf8');
    const vectorMd = [
      '# Exact vector retrieval baseline (H1 Dense only, L3 dev)',
      '',
      `- Model: ${modelIdentity.modelId} (${modelIdentity.dtype}, ${modelIdentity.dimensions}d, L2), backend: ${modelIdentity.backend}`,
      `- Embedding pipeline: ${modelIdentity.embeddingPipelineVersion}; chunking: ${modelIdentity.chunkingVersion}; passage template: ${modelIdentity.passageTemplate}`,
      `- Index: ${context.corpusCtx.activeChunks.length} active/eligible chunks, exact Float32Array cosine scan, rejected vectors=${context.denseIndex.rejected.length}`,
      '- Real model vectors are used for H1 quality; deterministic synthetic vectors are only used in algorithm/cache/perf tests.',
      '- p50/p95 latency is warm in-process retrieval after query vectors are prepared (model embedding time recorded separately in metadata).',
      '- Synthetic performance benchmark is in `../performance/REPORT.md`.',
      '',
      '| Target | Variant | Hit@5 | Recall@10 | MRR | nDCG@10 | Multi-ev Full@5/10 | WrongAdmission | FalseReject | p50 ms | p95 ms |',
      '|---|---|---:|---:|---:|---:|---|---|---|---:|---:|',
      ...['item', 'chunk'].map((target) => {
        const s = vectorBaseline.testSet.H1[target];
        const h0 = vectorBaseline.baselines['H0-formal'][target];
        const row = (label, x) => `| ${target} | ${label} | ${x.hit_at_5.value} | ${x.recall_at_10.value} | ${x.mrr.value} | ${x.ndcg_at_10.value} | ${x.multiEvidence.fullRecallAt5.value}/${x.multiEvidence.fullRecallAt10.value} (n=${x.multiEvidence.n}) | ${x.wrongAdmission.numerator}/${x.wrongAdmission.n} | ${x.falseReject.numerator}/${x.falseReject.n} | ${x.latencyMs.p50} | ${x.latencyMs.p95} |`;
        return `${row('H1 Dense only', s)}\n${row('H0-formal (reference)', h0)}`;
      }),
      '',
      'Bootstrap H1 vs H0-core / H0-formal (samples=4000, seed=20261217, query+group): see `vector-baseline.json`.',
      '',
    ];
    fs.writeFileSync(path.join(vectorDir, 'REPORT.md'), vectorMd.join('\n'), 'utf8');

    // Identifier protection report.
    const identifierStats = {
      queriesWithIdentifiers: 0,
      identifierKindCounts: {},
      queryTypes: {},
      byQuery: [],
    };
    for (const q of queries) {
      const ids = extractKeyIdentifiers(q.query, { entities: context.corpusCtx.entities });
      const qt = classifyQueryType(q.query, ids);
      identifierStats.queryTypes[qt.queryType] = (identifierStats.queryTypes[qt.queryType] ?? 0) + 1;
      if (ids.length) identifierStats.queriesWithIdentifiers += 1;
      for (const id of ids) identifierStats.identifierKindCounts[id.kind] = (identifierStats.identifierKindCounts[id.kind] ?? 0) + 1;
      identifierStats.byQuery.push({ id: q.id, category: q.category, query: q.query, queryType: qt.queryType, identifiers: ids.map((i) => ({ raw: i.raw, kind: i.kind })) });
    }
    const identifierReport = {
      schemaVersion: 'amadeus-lab-1-identifier-protection-1',
      generatedAt: new Date().toISOString(),
      split: 'dev',
      extraction: identifierStats,
      statsH5: {
        item: final.H5.item.summary.protection,
        chunk: final.H5.chunk.summary.protection,
      },
      statsH7: {
        item: final.H7.item.summary.protection,
        chunk: final.H7.chunk.summary.protection,
      },
      keyIdentifierRegressionsVsH0Core: identifierRegression,
      protectionRegressionH4ToH5: protectionRegression,
      h0CoreVsH4VsH5ExactCategory: {
        item: {
          'H0-core': compactSummary(final['H0-core'].item.summary).categories.exact,
          H4: compactSummary(final.H4.item.summary).categories.exact,
          H5: compactSummary(final.H5.item.summary).categories.exact,
        },
        chunk: {
          'H0-core': compactSummary(final['H0-core'].chunk.summary).categories.exact,
          H4: compactSummary(final.H4.chunk.summary).categories.exact,
          H5: compactSummary(final.H5.chunk.summary).categories.exact,
        },
      },
      rules: [
        'Generic extraction: quoted/backtick spans, multipart keys, camelCase, CLI flags, versions, filenames, error/model codes, quantities, section references, mixed-script tokens, title-case phrases, plus corpus-metadata-derived entity names.',
        'Post-fusion deterministic tiering: exact-match candidates (all query identifiers present) first; conservative lexical retention when no exact candidate exists; base fusion order preserved otherwise.',
        'No fixture-specific answer mappings or hardcoded item lists.',
      ],
    };
    fs.writeFileSync(path.join(hybridDir, 'identifier-protection.json'), JSON.stringify(identifierReport, null, 2) + '\n', 'utf8');

    // Query rewrite report.
    const rewrites = queries.map((q) => ({ id: q.id, ...rewriteQuery(q.query, { entities: context.corpusCtx.entities, maxVariants: bestRewrite.queryRewrite.maxVariants, includeTokenVariant: bestRewrite.queryRewrite.includeTokenVariant }) }));
    const rwStats = rewriteStats(rewrites);
    const baseMetrics = final[baseVariant];
    const h7Metrics = final.H7;
    const rewriteReport = {
      schemaVersion: 'amadeus-lab-1-query-rewrite-1',
      generatedAt: new Date().toISOString(),
      split: 'dev',
      llmRewrite: { status: 'NOT_RUN', reason: 'no authorized generation model / no new default model calls' },
      deterministic: {
        version: 'deterministic-rewrite-v1',
        aliasMapVersion: 'generic-technical-aliases-v1',
        chosenConfig: chosenH7Config.queryRewrite,
        stats: rwStats,
        queryCounts: {
          originalQueries: queries.length,
          totalVariantQueries: rewrites.reduce((sum, r) => sum + r.variants.length, 0),
          meanVariantsPerQuery: rwStats.meanVariantsPerQuery,
          extraEmbeddingTexts: rwStats.totalVariants - queries.length,
          contextUniqueQueryTexts: context.stats.uniqueQueryTexts,
          contextQueryEmbedCalls: context.stats.queryEmbedCalls,
          contextQueryEmbedMsTotal: context.stats.queryEmbedMsTotal,
          latencyScope: 'per-query latencyMs is warm in-process retrieval (lexical+dense scan+fusion+protection) after query vectors are prepared; cold model embedding cost is measured separately via contextQueryEmbedMsTotal/query counts',
        },
        drift: {
          originalRetainedRate: rwStats.originalRetainedRate,
          driftedQueries: rwStats.driftedQueries,
          driftRate: rwStats.driftRate,
          method: 'variants only decompose/expand original tokens and generic aliases; original query always retained first; novel identifier check',
        },
        perQuery: rewrites,
      },
      comparison: {
        baseVariant,
        base: { item: compactSummary(baseMetrics.item.summary), chunk: compactSummary(baseMetrics.chunk.summary) },
        H7: { item: compactSummary(h7Metrics.item.summary), chunk: compactSummary(h7Metrics.chunk.summary) },
        unanswerableFalseRecall: {
          base: { item: baseMetrics.item.summary.abstention.falseRecall, chunk: baseMetrics.chunk.summary.abstention.falseRecall },
          H7: { item: h7Metrics.item.summary.abstention.falseRecall, chunk: h7Metrics.chunk.summary.abstention.falseRecall },
        },
        delta: {
          item: {
            hit_at_5: metricDelta(h7Metrics.item.summary.metrics.hit_at_5.value, baseMetrics.item.summary.metrics.hit_at_5.value),
            recall_at_10: metricDelta(h7Metrics.item.summary.metrics.recall_at_10.value, baseMetrics.item.summary.metrics.recall_at_10.value),
            mrr: metricDelta(h7Metrics.item.summary.metrics.mrr.value, baseMetrics.item.summary.metrics.mrr.value),
            ndcg_at_10: metricDelta(h7Metrics.item.summary.metrics.ndcg_at_10.value, baseMetrics.item.summary.metrics.ndcg_at_10.value),
            falseRecall: metricDelta(h7Metrics.item.summary.abstention.falseRecall.value, baseMetrics.item.summary.abstention.falseRecall.value),
            falseReject: metricDelta(h7Metrics.item.summary.abstention.falseReject.value, baseMetrics.item.summary.abstention.falseReject.value),
          },
          chunk: {
            hit_at_5: metricDelta(h7Metrics.chunk.summary.metrics.hit_at_5.value, baseMetrics.chunk.summary.metrics.hit_at_5.value),
            recall_at_10: metricDelta(h7Metrics.chunk.summary.metrics.recall_at_10.value, baseMetrics.chunk.summary.metrics.recall_at_10.value),
            mrr: metricDelta(h7Metrics.chunk.summary.metrics.mrr.value, baseMetrics.chunk.summary.metrics.mrr.value),
            ndcg_at_10: metricDelta(h7Metrics.chunk.summary.metrics.ndcg_at_10.value, baseMetrics.chunk.summary.metrics.ndcg_at_10.value),
            falseRecall: metricDelta(h7Metrics.chunk.summary.abstention.falseRecall.value, baseMetrics.chunk.summary.abstention.falseRecall.value),
            falseReject: metricDelta(h7Metrics.chunk.summary.abstention.falseReject.value, baseMetrics.chunk.summary.abstention.falseReject.value),
          },
        },
        rewriteGrid,
      },
    };
    fs.writeFileSync(path.join(hybridDir, 'query-rewrite.json'), JSON.stringify(rewriteReport, null, 2) + '\n', 'utf8');

    // Admission report.
    const admissionDetails = final.H6.item.details ? Object.values(final.H6.item.details) : [];
    const admissionReport = {
      schemaVersion: 'amadeus-lab-1-admission-1',
      generatedAt: new Date().toISOString(),
      split: 'dev',
      layers: {
        candidate_recall: { status: 'evaluated', note: 'ranking metrics are candidate-layer; H0-H7 ranking does not reject' },
        evidence_admission: {
          status: 'evaluated',
          defaultMode: DEFAULT_ADMISSION_POLICY.mode,
          defaultPolicy: DEFAULT_ADMISSION_POLICY,
          experimentMode: 'enforce (opt-in only)',
          chosenExperimentPolicy: bestAdmission.policy,
        },
        model_answer: { status: 'NOT_RUN', reason: 'no authorized generation model call in this lab; admission != factual correctness; similarity/fusion scores are not calibrated probabilities' },
      },
      note: 'Similarity/fusion score is never treated as calibrated factual correctness; features are deterministic diagnostics.',
      admissionGrid,
      chosenExperiment: bestAdmission,
      h6Metrics: { item: compactSummary(final.H6.item.summary), chunk: compactSummary(final.H6.chunk.summary) },
      diagnostics: {
        itemQueryCount: admissionDetails.length,
        featuresSummary: admissionDetails.length ? {
          withIdentifiers: admissionDetails.filter((d) => d.admission?.features?.identifierCount > 0).length,
          missingIdentifierQueries: admissionDetails.filter((d) => (d.admission?.features?.missingRequiredConditions ?? []).some((x) => x.startsWith('missing_identifiers'))).length,
          versionTimeConflictQueries: admissionDetails.filter((d) => d.admission?.features?.versionTimeConflict).length,
          denseBm25AgreementQueries: admissionDetails.filter((d) => d.admission?.features?.denseBm25Top1Agreement).length,
          missingQuantityQueries: admissionDetails.filter((d) => (d.admission?.features?.missingRequiredConditions ?? []).includes('missing_quantity')).length,
        } : null,
        perQuery: admissionDetails.map((d) => ({
          id: d.id, category: d.category, answerable: d.answerable,
          admitted: d.predictionsForQuery,
          diagnosticReasons: d.admission?.reasons ?? [],
          features: d.admission?.features ?? null,
        })),
      },
      rerank: { status: 'NOT_RUN', reason: 'no authorized rerank model available/configured; small rerank comparison not run' },
    };
    fs.writeFileSync(path.join(hybridDir, 'admission.json'), JSON.stringify(admissionReport, null, 2) + '\n', 'utf8');

    const admissionMd = [
      '# Evidence sufficiency / admission (L3 dev)',
      '',
      '- Default admission mode is **diagnostic only**: computed features never change rankings or reject queries.',
      '- H6 enforce policies below are explicit opt-in experiments; model-answer layer is NOT_RUN; similarity != factual correctness.',
      '- Three layers: candidate recall (ranking) / evidence admission (opt-in diagnostic features) / model answer (NOT_RUN).',
      '',
      '| Policy | Item FalseRecall | Item FalseReject | AdmissionScore |',
      '|---|---:|---:|---:|',
      ...admissionGrid.map((g) => `| ${g.id} | ${g.item.falseRecall.numerator}/${g.item.falseRecall.n} | ${g.item.falseReject.numerator}/${g.item.falseReject.n} | ${g.score.admissionScore} |`),
      '',
      'Full features/policy JSON in `admission.json`. Rerank: NOT_RUN.',
      '',
    ];
    fs.writeFileSync(path.join(hybridDir, 'REPORT-admission.md'), admissionMd.join('\n'), 'utf8');

    // Ablation report markdown.
    const categoryOrder = ['exact', 'cross_lingual', 'paraphrase', 'fuzzy', 'multi_evidence', 'distractor', 'stale_conflict', 'unanswerable'];
    const variantsOrder = ['H0-formal', 'H0-core', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7'];
    const fmtVal = (v) => (v == null ? 'null' : Number(v).toFixed(4));
    const tableFor = (target) => {
      const lines = [
        `### ${target} target`,
        '',
        '| Variant | Hit@5 | Recall@10 | MRR | nDCG@10 | MultiEv Full@5 / Full@10 (n) | WrongAdmission | FalseReject | p50 ms | p95 ms |',
        '|---|---:|---:|---:|---:|---|---|---|---:|---:|',
      ];
      for (const variant of variantsOrder) {
        const s = final[variant][target].summary;
        lines.push(`| ${variant} | ${fmtVal(s.metrics.hit_at_5.value)} | ${fmtVal(s.metrics.recall_at_10.value)} | ${fmtVal(s.metrics.mrr.value)} | ${fmtVal(s.metrics.ndcg_at_10.value)} | ${fmtVal(s.multiEvidence.fullRecallAt5.value)} / ${fmtVal(s.multiEvidence.fullRecallAt10.value)} (n=${s.multiEvidence.n}) | ${s.abstention.wrongAdmission.numerator}/${s.abstention.wrongAdmission.n} | ${s.abstention.falseReject.numerator}/${s.abstention.falseReject.n} | ${s.latencyMs.p50 ?? null} | ${s.latencyMs.p95 ?? null} |`);
      }
      return lines.join('\n');
    };
    const categoryTable = (target, metric = 'ndcg_at_10') => {
      const lines = [
        `### ${target} by category (${metric})`,
        '',
        `| Variant | ${categoryOrder.join(' | ')} |`,
        `|---|${categoryOrder.map(() => '---:').join('|')}|`,
      ];
      for (const variant of variantsOrder) {
        const cats = compactSummary(final[variant][target].summary).categories;
        lines.push(`| ${variant} | ${categoryOrder.map((c) => (cats[c]?.[metric] == null ? 'null' : fmtVal(cats[c][metric]))).join(' | ')} |`);
      }
      return lines.join('\n');
    };
    const reportMd = [
      '# retrieval lab — Agent E L3 dev ablation (H0-H7)',
      '',
      `- Split: **dev only** (${queries.length} queries: ${frozenConfig.dataset.answerable} answerable / ${frozenConfig.dataset.unanswerable} unanswerable; groups=${frozenConfig.dataset.groups}); frozen test split was NOT read or used for selection.`,
      `- Dataset sha256: \`${datasetSha256}\`; corpus sha256: \`${corpusSha256}\`; baseline commit: \`${commit}\`.`,
      `- Real model vectors: \`${modelIdentity.modelId}\` (${modelIdentity.dtype}, ${modelIdentity.dimensions}d, L2), backend=\`${modelIdentity.backend}\`, revision=\`${modelIdentity.modelRevision}\`, entries=${modelIdentity.indexEntries}.`,
      '- Synthetic fixture vectors were used ONLY for unit/cache/perf tests, never for the dev quality table below.',
      `- Bootstrap: samples=${DEFAULT_BOOTSTRAP_SAMPLES}, seed=${DEFAULT_BOOTSTRAP_SEED}, paired query + paired group; see dev-ablation.json.`,
      '- Latency scope: p50/p95 are warm in-process retrieval after query vectors are prepared (model embedding recorded separately in JSON metadata).',
      '- H0-formal = production CorpusSearch default; H0-core = isolated lexical core (hybrid lexical branch). They are separate calibers and not mixed.',
      `- Frozen candidate: **${frozenVariant}** (baseVariant=${baseVariant}, params=${JSON.stringify(chosenParams)}); admission default=diagnostic; H6 enforce=opt-in.`,
      '',
      tableFor('item'),
      '',
      tableFor('chunk'),
      '',
      categoryTable('item', 'ndcg_at_10'),
      '',
      categoryTable('chunk', 'ndcg_at_10'),
      '',
      '## Selection / tuning summaries (dev only)',
      '',
      `- Base winner: ${baseVariant} (${bestOverall.comboId}) score=${JSON.stringify(bestOverall.score)}`,
      `- H7 rewrite winner: ${bestRewrite.id} score=${JSON.stringify(bestRewrite.score)}`,
      `- H6 admission experiment winner: ${bestAdmission.id}`,
      `- Frozen: ${frozenVariant} score=${JSON.stringify(frozenScore)}`,
      '',
      `Full per-query gain/loss lists, per-category metrics, bootstrap CIs, protection regression counts, tuning grids in \`dev-ablation.json\`.`,
      '',
      '## Reports',
      '',
      '- `../vector/vector-baseline.json` + `../vector/REPORT.md` (H1 dense baseline)',
      '- `../vector/cache-scenarios.json` (derived vector cache 12 scenarios)',
      '- `../hybrid/identifier-protection.json` (identifier protection metrics)',
      '- `../hybrid/query-rewrite.json` (deterministic rewrite experiment; LLM rewrite NOT_RUN)',
      '- `../hybrid/admission.json` + `../hybrid/REPORT-admission.md` (three layers; rerank NOT_RUN)',
      '- `../performance/vector-benchmark.json` + `../performance/REPORT.md` (synthetic performance 100/1k/10k/50k)',
      '- `frozen-config.json` (frozen candidate for Agent F test execution)',
      '',
    ];
    fs.writeFileSync(path.join(ablationDir, 'REPORT.md'), reportMd.join('\n'), 'utf8');

    // Identifier protection markdown.
    const ipMd = [
      '# Exact identifier protection (L3 dev)',
      '',
      `- Queries with identifiers: ${identifierStats.queriesWithIdentifiers}/${queries.length}; kinds: ${JSON.stringify(identifierStats.identifierKindCounts)}`,
      `- Query types: ${JSON.stringify(identifierStats.queryTypes)}`,
      `- H5 protection stats (item): ${JSON.stringify(final.H5.item.summary.protection)}`,
      `- H5 protection stats (chunk): ${JSON.stringify(final.H5.chunk.summary.protection)}`,
      `- H4 -> H5 key identifier regressions: item=${protectionRegression.item.regressions}, chunk=${protectionRegression.chunk.regressions}`,
      `- Regressions vs H0-core: ${JSON.stringify(Object.fromEntries(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7'].map((v) => [v, { item: identifierRegression[v].item.regressions, chunk: identifierRegression[v].chunk.regressions }])))}`,
      '',
      'Rules are generic (no hardcoded fixture answers); detailed extraction and per-query data in `identifier-protection.json`.',
      '',
    ];
    fs.writeFileSync(path.join(hybridDir, 'REPORT-identifier-protection.md'), ipMd.join('\n'), 'utf8');

    // Query rewrite markdown.
    const rwMd = [
      '# Deterministic query rewrite / multi-query (L3 dev)',
      '',
      `- LLM rewrite: **NOT_RUN** (no authorized generation model / no new default model calls).`,
      `- Chosen deterministic config: ${JSON.stringify(chosenH7Config.queryRewrite)}`,
      `- Variants: ${JSON.stringify(rwStats)}`,
      `- Query counts: original=${queries.length}, total variant queries=${rewriteReport.deterministic.queryCounts.totalVariantQueries}, extra embedding texts=${rewriteReport.deterministic.queryCounts.extraEmbeddingTexts}, unique query texts embedded=${context.stats.uniqueQueryTexts}, query embed calls=${context.stats.queryEmbedCalls}, total query embed ms=${context.stats.queryEmbedMsTotal}`,
      '- Latency scope: per-query latencyMs is warm in-process retrieval after query vectors are prepared; cold model embedding is reported by query embed calls/ms above.',
      `- Original retained rate: ${rwStats.originalRetainedRate}; drift rate: ${rwStats.driftRate}; drifted queries: ${rwStats.driftedQueries}`,
      `- H7 vs ${baseVariant} delta (item): ${JSON.stringify(rewriteReport.comparison.delta.item)}`,
      `- H7 vs ${baseVariant} delta (chunk): ${JSON.stringify(rewriteReport.comparison.delta.chunk)}`,
      `- Unanswerable false recall: base item=${baseMetrics.item.summary.abstention.falseRecall.numerator}/${baseMetrics.item.summary.abstention.falseRecall.n}; H7 item=${h7Metrics.item.summary.abstention.falseRecall.numerator}/${h7Metrics.item.summary.abstention.falseRecall.n} (rewrite keeps original query, does not add knowledge / should not fabricate answerability; retrieval-only variants return candidates)`,
      `- Latency: base item p50=${baseMetrics.item.summary.latencyMs.p50}ms p95=${baseMetrics.item.summary.latencyMs.p95}ms; H7 item p50=${h7Metrics.item.summary.latencyMs.p50}ms p95=${h7Metrics.item.summary.latencyMs.p95}ms`,
      '',
      'Original meaning drift: original query is always variant 0; variants only decompose/expand original tokens; novel identifier check reported above.',
      '',
    ];
    fs.writeFileSync(path.join(hybridDir, 'REPORT-query-rewrite.md'), rwMd.join('\n'), 'utf8');

    console.log(JSON.stringify({
      frozenVariant, baseVariant, chosenParams,
      frozenConfig: path.join(ablationDir, 'frozen-config.json'),
      ablationJson: path.join(ablationDir, 'dev-ablation.json'),
      report: path.join(ablationDir, 'REPORT.md'),
      runMs: ablationJson.runMs,
    }, null, 2));
  })();
}

main().catch((err) => {
  console.error(`run-dev-ablation failed: ${err?.stack ?? err}`);
  process.exitCode = 1;
});

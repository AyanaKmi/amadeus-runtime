// Agent F-callable retrieval experiment CLI (frozen config / variants / test).
// Uses REAL embedding vectors via Agent D labs/embedding/src/client.mjs (or
// explicit direct fallback recorded truthfully). No tuning; does not modify
// dataset/config. For dev selection use labs/retrieval/run-dev-ablation.mjs.
//
// Usage:
//   node labs/retrieval/run-experiment.mjs --dataset PATH --corpus PATH
//     --split dev|test|all --target item|chunk|both
//     --variant frozen|H0-formal|H0-core|H1|H2|H3|H4|H5|H6|H7|all
//     --config output/embedding-lab/ablation/frozen-config.json
//     --model-dir PATH --output FILE --bootstrap-group
//     --bootstrap-samples 4000 --bootstrap-seed 20261217
//     [--eval-date YYYY-MM-DD] [--json] [--ranking-out FILE] [--include-details]

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  createRealEmbeddingProvider, assertRealProvider, DEFAULT_MODEL_DIR,
} from './src/providers.mjs';
import {
  ExperimentContext, normalizeExperimentConfig, evaluateVariant, VARIANT_IDS,
  DEFAULT_EXPERIMENT_CONFIG,
} from './src/experiment-core.mjs';
import {
  pairedBootstrapRows, DEFAULT_BOOTSTRAP_SAMPLES, DEFAULT_BOOTSTRAP_SEED,
} from './src/bootstrap.mjs';
import { countKeyIdentifierRegressions } from './src/identifier-protection.mjs';
import { validateDataset, validateCorpus } from '../../scripts/retrieval-eval/dataset.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const defaultFrozenConfig = path.join(repoRoot, 'output/embedding-lab/ablation/frozen-config.json');

class CliError extends Error {
  constructor(code, message) { super(message); this.exitCode = code; }
}

function parseArgs(argv) {
  const args = {
    dataset: null,
    corpus: null,
    split: 'dev',
    target: 'both',
    variant: 'frozen',
    config: null,
    modelDir: DEFAULT_MODEL_DIR,
    output: null,
    rankingOut: null,
    bootstrapGroup: false,
    bootstrapSamples: DEFAULT_BOOTSTRAP_SAMPLES,
    bootstrapSeed: DEFAULT_BOOTSTRAP_SEED,
    evalDate: '2026-12-17',
    json: false,
    includeDetails: false,
    help: false,
  };
  const need = (i, flag) => {
    if (i + 1 >= argv.length) throw new CliError(2, `missing value for ${flag}`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dataset') { args.dataset = need(i, a); i += 1; }
    else if (a === '--corpus') { args.corpus = need(i, a); i += 1; }
    else if (a === '--split') { args.split = need(i, a); i += 1; }
    else if (a === '--target') { args.target = need(i, a); i += 1; }
    else if (a === '--variant') { args.variant = need(i, a); i += 1; }
    else if (a === '--config') { args.config = need(i, a); i += 1; }
    else if (a === '--model-dir') { args.modelDir = need(i, a); i += 1; }
    else if (a === '--output') { args.output = need(i, a); i += 1; }
    else if (a === '--ranking-out') { args.rankingOut = need(i, a); i += 1; }
    else if (a === '--bootstrap-group') args.bootstrapGroup = true;
    else if (a === '--bootstrap-samples') { args.bootstrapSamples = Number(need(i, a)); i += 1; }
    else if (a === '--bootstrap-seed') { args.bootstrapSeed = Number(need(i, a)); i += 1; }
    else if (a === '--eval-date') { args.evalDate = need(i, a); i += 1; }
    else if (a === '--json') args.json = true;
    else if (a === '--include-details') args.includeDetails = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new CliError(2, `unknown argument: ${a}`);
  }
  if (args.help) return args;
  if (!args.dataset) throw new CliError(2, '--dataset is required (for test pass test/fixtures/retrieval/phase03b/dataset.json)');
  if (!args.corpus) throw new CliError(2, '--corpus is required');
  if (!['dev', 'test', 'all', 'train'].includes(args.split)) throw new CliError(2, `invalid --split: ${args.split}`);
  if (!['item', 'chunk', 'both'].includes(args.target)) throw new CliError(2, `invalid --target: ${args.target}`);
  const validVariants = new Set(['frozen', 'all', ...VARIANT_IDS]);
  if (!validVariants.has(args.variant)) throw new CliError(2, `invalid --variant: ${args.variant}`);
  if (!Number.isInteger(args.bootstrapSamples) || args.bootstrapSamples < 1) {
    throw new CliError(2, '--bootstrap-samples must be a positive integer');
  }
  if (!Number.isInteger(args.bootstrapSeed) || args.bootstrapSeed < 0) {
    throw new CliError(2, '--bootstrap-seed must be a non-negative integer');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(args.evalDate)) throw new CliError(2, '--eval-date must be YYYY-MM-DD');
  return args;
}

function readJson(file, label) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) {
    throw new CliError(2, `cannot read ${label}: ${file} (${err.code ?? 'ERROR'})`);
  }
  try { return JSON.parse(text); } catch {
    throw new CliError(2, `invalid JSON in ${label}: ${file}`);
  }
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function gitCommit() {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim(); }
  catch { return 'unknown'; }
}

function round4(v) { return v == null ? null : Number(Number(v).toFixed(4)); }

function compactSummary(summary) {
  const m = summary.metrics;
  const val = (e) => (e?.value == null ? null : round4(e.value));
  return {
    counts: summary.counts,
    hit_at_1: { value: val(m.hit_at_1), n: m.hit_at_1?.n ?? 0 },
    hit_at_5: { value: val(m.hit_at_5), n: m.hit_at_5?.n ?? 0 },
    recall_at_5: { value: val(m.recall_at_5), n: m.recall_at_5?.n ?? 0 },
    recall_at_10: { value: val(m.recall_at_10), n: m.recall_at_10?.n ?? 0 },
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
    latencyMs: summary.latencyMs,
    protection: summary.protection,
  };
}

function resolveFrozenVariant(frozenConfig) {
  const v = frozenConfig?.algorithm?.variant;
  if (!VARIANT_IDS.includes(v)) throw new CliError(2, `frozen config has invalid algorithm.variant: ${JSON.stringify(v)}`);
  return v;
}

function configForRequested({ requested, frozenConfig, normalizedConfig }) {
  if (requested === 'frozen') {
    return { requested, variant: resolveFrozenVariant(frozenConfig), config: normalizedConfig };
  }
  if (requested === 'H6' && normalizedConfig.admission?.mode !== 'enforce'
    && frozenConfig?.algorithm?.admissionExperiment?.mode === 'enforce') {
    const p = frozenConfig.algorithm.admissionExperiment.policy ?? {};
    return { requested, variant: 'H6', config: normalizeExperimentConfig({ ...normalizedConfig, admission: { ...p, mode: 'enforce' } }) };
  }
  return { requested, variant: requested, config: normalizedConfig };
}

async function run(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log('Usage: node labs/retrieval/run-experiment.mjs --dataset PATH --corpus PATH --split dev|test|all --target item|chunk|both --variant frozen|all|H0-formal|H0-core|H1..H7 --config FILE --model-dir PATH --output FILE [--ranking-out FILE] [--bootstrap-group] [--bootstrap-samples N] [--bootstrap-seed N] [--eval-date YYYY-MM-DD] [--json] [--include-details]');
    return 0;
  }
  const datasetPath = path.resolve(args.dataset);
  const corpusPath = path.resolve(args.corpus);
  const modelDir = path.resolve(args.modelDir);
  const dataset = readJson(datasetPath, 'dataset');
  const corpus = readJson(corpusPath, 'corpus');
  const corpusValidation = validateCorpus(corpus);
  if (!corpusValidation.ok) {
    console.error(`corpus validation failed (${corpusValidation.errors.length} errors):`);
    for (const e of corpusValidation.errors.slice(0, 20)) console.error(`  - ${e}`);
    return 3;
  }
  const datasetValidation = validateDataset(dataset, corpus);
  if (!datasetValidation.ok) {
    console.error(`dataset validation failed (${datasetValidation.errors.length} errors):`);
    for (const e of datasetValidation.errors.slice(0, 20)) console.error(`  - ${e}`);
    return 3;
  }
  let frozenConfig = null;
  let frozenConfigPath = null;
  let frozenConfigSha256 = null;
  if (args.config || args.variant === 'frozen') {
    frozenConfigPath = path.resolve(args.config ?? defaultFrozenConfig);
    frozenConfig = readJson(frozenConfigPath, 'frozen config');
    frozenConfigSha256 = sha256File(frozenConfigPath);
    if (frozenConfig.selectionSplit && args.split === 'dev' && frozenConfig.selectionSplit !== 'dev') {
      throw new CliError(2, 'frozen config selectionSplit mismatch');
    }
  }
  const normalizedConfig = normalizeExperimentConfig(frozenConfig ?? DEFAULT_EXPERIMENT_CONFIG);
  const targets = args.target === 'both' ? ['item', 'chunk'] : [args.target];
  const queries = dataset.queries.filter((q) => args.split === 'all' || q.split === args.split);
  if (!queries.length) throw new CliError(3, `no queries for split=${args.split}`);
  const datasetSha256 = sha256File(datasetPath);
  const corpusSha256 = sha256File(corpusPath);
  const commit = gitCommit();
  const runStart = performance.now();

  const provider = await createRealEmbeddingProvider({ modelDir, preferDClient: true });
  assertRealProvider(provider);
  await provider.initialize();
  const context = new ExperimentContext({ corpus, provider, evalDate: args.evalDate });
  await context.initialize();
  const modelInfo = {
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
    indexEntries: context.corpusCtx.activeChunks.length,
    rejectedVectors: context.denseIndex.rejected.length,
    passageEmbeddingMs: context.passageEmbeddingMs,
    initializeMs: context.initializeMs,
  };

  let plans;
  if (args.variant === 'all') {
    plans = VARIANT_IDS.map((v) => configForRequested({ requested: v, frozenConfig, normalizedConfig }));
  } else {
    const selected = configForRequested({ requested: args.variant, frozenConfig, normalizedConfig });
    const basePlans = ['H0-formal', 'H0-core']
      .filter((v) => v !== selected.variant)
      .map((v) => ({ requested: v, variant: v, config: normalizeExperimentConfig(DEFAULT_EXPERIMENT_CONFIG) }));
    plans = [...basePlans, selected];
  }
  // De-duplicate by variant; prefer selected plan config when same variant.
  const planByVariant = new Map();
  for (const plan of plans) planByVariant.set(plan.variant, plan);
  const orderedPlans = [...planByVariant.values()].sort((a, b) => VARIANT_IDS.indexOf(a.variant) - VARIANT_IDS.indexOf(b.variant));

  const rawEval = { item: {}, chunk: {} };
  const allRankings = {};
  for (const plan of orderedPlans) {
    for (const target of targets) {
      const evalRes = await evaluateVariant({
        context, queries, split: args.split, target, variant: plan.variant, config: plan.config,
        bootstrapSamples: args.bootstrapSamples, bootstrapSeed: args.bootstrapSeed,
        collectPerQuery: true,
      });
      rawEval[target][plan.variant] = evalRes;
      allRankings[`${target}:${plan.variant}`] = evalRes.rankings;
    }
    console.log(`evaluated ${plan.variant}${plan.requested !== plan.variant ? ` (requested ${plan.requested})` : ''}`);
  }

  const textMaps = { item: context.corpusCtx.textByIdFor('item'), chunk: context.corpusCtx.textByIdFor('chunk') };
  const results = { item: {}, chunk: {} };
  for (const plan of orderedPlans) {
    for (const target of targets) {
      const evalRes = rawEval[target][plan.variant];
      const boot = {};
      for (const base of ['H0-formal', 'H0-core']) {
        if (!rawEval[target][base]) continue;
        boot[`vs_${base}`] = pairedBootstrapRows({
          queries,
          rowsA: rawEval[target][plan.variant].evaluation.perQuery,
          rowsB: rawEval[target][base].evaluation.perQuery,
          samples: args.bootstrapSamples,
          seed: args.bootstrapSeed,
          confidence: 0.95,
        });
      }
      const regressions = {};
      for (const base of ['H0-formal', 'H0-core']) {
        if (!rawEval[target][base]) continue;
        regressions[`vs_${base}`] = countKeyIdentifierRegressions({
          queries,
          candidateTextById: textMaps[target],
          rankingsA: rawEval[target][base].rankings,
          rankingsB: evalRes.rankings,
          target,
          K: 10,
          entities: context.corpusCtx.entities,
        });
      }
      const includePerQuery = args.includeDetails || args.variant !== 'all';
      results[target][plan.variant] = {
        variant: plan.variant,
        requestedAs: plan.requested,
        config: plan.config,
        summary: compactSummary(evalRes.summary),
        predictions: evalRes.predictions,
        bootstrap: boot,
        identifierRegressions: regressions,
        queryCount: evalRes.queryCount,
        perQuery: includePerQuery ? Object.values(evalRes.details ?? {}).map((d) => ({
          id: d.id, query: d.query, category: d.category, language: d.language, group: d.group,
          answerable: d.answerable, relevantItemIds: d.relevantItemIds, relevantChunkIds: d.relevantChunkIds,
          returnedItemIds: d.returnedItemIds, returnedChunkIds: d.returnedChunkIds,
          latencyMs: d.latencyMs, queryType: d.queryType, identifiers: d.identifiers,
          protection: d.protection,
          multiQuery: d.multiQuery ? { variantCount: d.multiQuery.variantCount, variants: d.multiQuery.variants?.map((v) => v.kind) } : null,
          admission: d.admission ? { admitted: d.admission.admitted, reasons: d.admission.reasons, features: d.admission.features } : null,
          predictionsForQuery: d.predictionsForQuery,
        })) : undefined,
      };
    }
  }
  const selectedPlan = args.variant === 'all' ? null : orderedPlans.find((p) => p.requested === args.variant || p.variant === args.variant)
    ?? orderedPlans[orderedPlans.length - 1];
  const output = {
    schemaVersion: 'amadeus-lab-1-retrieval-experiment-1',
    generatedAt: new Date().toISOString(),
    commit,
    split: args.split,
    target: args.target,
    variantRequested: args.variant,
    selectedVariant: selectedPlan?.variant ?? null,
    frozenConfig: frozenConfigPath ? {
      path: path.relative(repoRoot, frozenConfigPath).replace(/\\/g, '/'),
      sha256: frozenConfigSha256,
    } : null,
    seed: { bootstrapSeed: args.bootstrapSeed, bootstrapSamples: args.bootstrapSamples, prng: 'mulberry32' },
    bootstrap: { group: true, query: true, groupFlagProvided: args.bootstrapGroup, samples: args.bootstrapSamples, seed: args.bootstrapSeed },
    inputs: {
      datasetPath: path.relative(repoRoot, datasetPath).replace(/\\/g, '/'),
      corpusPath: path.relative(repoRoot, corpusPath).replace(/\\/g, '/'),
      datasetSha256,
      corpusSha256,
      datasetId: dataset.datasetId,
      corpusVersion: dataset.corpusVersion,
      queries: queries.length,
      answerable: queries.filter((q) => q.answerable === true).length,
      unanswerable: queries.filter((q) => q.answerable === false).length,
      groups: new Set(queries.map((q) => q.group ?? q.id)).size,
    },
    model: modelInfo,
    contextStats: {
      ...context.stats,
      initializeMs: context.initializeMs,
      passageEmbeddingMs: context.passageEmbeddingMs,
    },
    evalDate: args.evalDate,
    runMs: Number((performance.now() - runStart).toFixed(1)),
    results,
    notes: [
      'No tuning is performed by this CLI; parameters come from the frozen config supplied on the command line.',
      'H0-formal and H0-core are separate calibers; H0-formal is production CorpusSearch default, H0-core is the isolated lexical core used by hybrid variants.',
      'Real embedding vectors are produced by the real model adapter (Agent D client when available) and are never synthetic fixture vectors.',
      'Default admission is diagnostic; H6 uses the frozen opt-in admissionExperiment policy when present.',
    ],
  };
  if (args.output) {
    const outPath = path.resolve(args.output);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(output, null, 2) + '\n', 'utf8');
  }
  if (args.rankingOut) {
    const rankingPath = path.resolve(args.rankingOut);
    fs.mkdirSync(path.dirname(rankingPath), { recursive: true });
    fs.writeFileSync(rankingPath, JSON.stringify({ schemaVersion: 'amadeus-lab-1-rankings-1', split: args.split, targets, rankings: allRankings }, null, 2) + '\n', 'utf8');
  }
  if (args.json) {
    console.log(JSON.stringify(output, null, 2));
  } else {
    for (const target of targets) {
      for (const plan of orderedPlans) {
        const s = results[target][plan.variant].summary;
        const boot = results[target][plan.variant].bootstrap?.['vs_H0-formal']?.byMetric?.ndcg_at_10;
        const ci = boot ? ` CI=[${round4(boot.queryLevel.ci[0])},${round4(boot.queryLevel.ci[1])}] groupCI=[${round4(boot.groupLevel.ci[0])},${round4(boot.groupLevel.ci[1])}]` : '';
        const dr = results[target][plan.variant].identifierRegressions?.['vs_H0-formal'];
        console.log(`${target.padEnd(5)} ${plan.variant.padEnd(10)} Hit@5=${s.hit_at_5.value} Recall@10=${s.recall_at_10.value} MRR=${s.mrr.value} nDCG@10=${s.ndcg_at_10.value} wrongAdmission=${s.wrongAdmission.numerator}/${s.wrongAdmission.n} falseReject=${s.falseReject.numerator}/${s.falseReject.n} p95=${s.latencyMs.p95}ms deltaNdcgVsH0formal=${boot ? round4(boot.queryLevel.observed) : 'null'}${ci}${dr ? ` idRegressions=${dr.regressions}` : ''}`);
      }
    }
  }
  return 0;
}

export { parseArgs };
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((err) => {
    if (err instanceof CliError) {
      console.error(err.message);
      process.exitCode = err.exitCode;
    } else {
      console.error(`runtime error: ${err?.stack ?? err}`);
      process.exitCode = 4;
    }
  });
}

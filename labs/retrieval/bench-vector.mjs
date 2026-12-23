// Exact vector scan performance benchmark (synthetic vectors ONLY; not a
// retrieval-quality experiment). Sizes 100 / 1,000 / 10,000 / 50,000, dim 384.
// Usage:
//   node labs/retrieval/bench-vector.mjs [--out JSON] [--report MD]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { ExactVectorIndex, prepareVector } from './src/vector-index.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const defaultOut = path.join(repoRoot, 'output/embedding-lab/performance/vector-benchmark.json');
const defaultReport = path.join(repoRoot, 'output/embedding-lab/performance/REPORT.md');

function argValue(argv, flag, fallback = null) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : fallback;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeVector(rng, dim) {
  const v = new Float32Array(dim);
  let sumSq = 0;
  for (let i = 0; i < dim; i += 1) {
    const x = Math.fround(rng() * 2 - 1);
    v[i] = x;
    sumSq += x * x;
  }
  const norm = Math.sqrt(sumSq) || 1;
  for (let i = 0; i < dim; i += 1) v[i] = Math.fround(v[i] / norm);
  return v;
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeLatency(values) {
  if (!values.length) return { n: 0, min: null, p50: null, p95: null, max: null, mean: null };
  const sorted = [...values].sort((a, b) => a - b);
  const round = (v) => Number(v.toFixed(4));
  return {
    n: values.length,
    min: round(sorted[0]),
    p50: round(percentile(values, 50)),
    p95: round(percentile(values, 95)),
    max: round(sorted[sorted.length - 1]),
    mean: round(values.reduce((a, b) => a + b, 0) / values.length),
  };
}

const sizes = [100, 1000, 10000, 50000];
const dimensions = 384;
const topK = 10;
const rng = mulberry32(20261217);
const results = [];

for (const size of sizes) {
  const queryCount = size <= 1000 ? 50 : size <= 10000 ? 20 : 10;
  // Consume RNG deterministically per size but reset seed per size so each
  // scale is independently reproducible.
  const localRng = mulberry32(20261217 + size);
  const before = process.memoryUsage();
  const tBuild = performance.now();
  const index = new ExactVectorIndex({ dimensions, metric: 'cosine', normalize: true });
  const vectors = new Array(size);
  for (let i = 0; i < size; i += 1) vectors[i] = makeVector(localRng, dimensions);
  const entries = new Array(size);
  for (let i = 0; i < size; i += 1) {
    entries[i] = {
      entryId: `entry-${i}`,
      itemId: `item-${Math.floor(i / 2)}`,
      chunkId: `chunk-${i}`,
      contentHash: `hash-${i}`,
      vector: vectors[i],
    };
  }
  index.addEntries(entries);
  const buildMs = performance.now() - tBuild;
  const afterBuild = process.memoryUsage();
  const queries = new Array(queryCount);
  for (let q = 0; q < queryCount; q += 1) queries[q] = makeVector(localRng, dimensions);
  // Warm-up one query (not included in samples).
  index.query(queries[0], { topK, target: 'item' });
  const latencies = [];
  const queryStart = performance.now();
  for (let q = 0; q < queryCount; q += 1) {
    const t0 = performance.now();
    const res = index.query(queries[q], { topK, target: 'item' });
    latencies.push(performance.now() - t0);
    if (!res.ok || res.results.length !== Math.min(topK, size / 2)) {
      throw new Error(`unexpected query result at size=${size}: ${res.ok} ${res.results?.length}`);
    }
    for (let i = 1; i < res.results.length; i += 1) {
      if (res.results[i - 1].score < res.results[i].score) throw new Error('non-monotonic scores');
    }
  }
  const totalQueryMs = performance.now() - queryStart;
  const afterQueries = process.memoryUsage();
  const roundMb = (n) => Number((n / (1024 * 1024)).toFixed(2));
  results.push({
    size,
    dimensions,
    target: 'item',
    metric: 'cosine',
    normalization: 'l2',
    topK,
    queryCount,
    syntheticVectorsOnly: true,
    vectorBytes: size * dimensions * 4,
    vectorMb: roundMb(size * dimensions * 4),
    buildMs: Number(buildMs.toFixed(2)),
    queryLatencyMs: summarizeLatency(latencies),
    totalQueryLoopMs: Number(totalQueryMs.toFixed(2)),
    queriesPerSecond: Number((queryCount / (totalQueryMs / 1000)).toFixed(2)),
    memoryMb: {
      before: { rss: roundMb(before.rss), heapUsed: roundMb(before.heapUsed), arrayBuffers: roundMb(before.arrayBuffers ?? 0), external: roundMb(before.external) },
      afterBuild: { rss: roundMb(afterBuild.rss), heapUsed: roundMb(afterBuild.heapUsed), arrayBuffers: roundMb(afterBuild.arrayBuffers ?? 0), external: roundMb(afterBuild.external) },
      afterQueries: { rss: roundMb(afterQueries.rss), heapUsed: roundMb(afterQueries.heapUsed), arrayBuffers: roundMb(afterQueries.arrayBuffers ?? 0), external: roundMb(afterQueries.external) },
    },
    rejectedEntries: index.rejected.length,
  });
  // Release references before next scale.
  entries.length = 0;
  vectors.length = 0;
  if (global.gc) global.gc();
}

const report = {
  schemaVersion: 'amadeus-lab-1-vector-benchmark-1',
  generatedAt: new Date().toISOString(),
  note: 'Synthetic random unit vectors only. Algorithm/performance evidence, NOT retrieval quality/real-model evidence. Real quality uses L3 dev corpus+queries with real multilingual-e5-small vectors.',
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpuCount: os.cpus().length,
    cpuModel: os.cpus()[0]?.model ?? null,
    availableParallelism: typeof os.availableParallelism === 'function' ? os.availableParallelism() : null,
    uvThreadpoolSize: process.env.UV_THREADPOOL_SIZE ?? null,
    workerThreads: 0,
    execution: 'single-threaded JavaScript exact flat scan on Float32Array (no native BLAS/worker threads)',
    totalMemoryMb: Number((os.totalmem() / (1024 * 1024)).toFixed(1)),
  },
  method: {
    vectorStorage: 'Float32Array',
    scoring: 'dot product of L2-normalized vectors (cosine)',
    tieBreak: 'score desc, itemId asc, chunkId asc, entryId asc',
    dedupe: 'best chunk per item (target=item), identical contentHash deduped',
    dimensions,
    sizes,
  },
  results,
};

const outPath = path.resolve(argValue(process.argv.slice(2), '--out', defaultOut));
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

const reportPath = path.resolve(argValue(process.argv.slice(2), '--report', defaultReport));
const lines = [
  '# Vector exact-scan performance (synthetic only)',
  '',
  '> Synthetic random unit vectors, dim=384, Float32Array exact cosine scan in single-threaded Node.',
  '> This is algorithm/performance evidence only, NOT retrieval quality evidence.',
  '',
  `- Node: ${report.environment.node} / ${report.environment.platform}/${report.environment.arch} / CPU threads: ${report.environment.cpuCount}`,
  `- Storage: ${report.method.vectorStorage}; scoring: ${report.method.scoring}; tie-break: ${report.method.tieBreak}`,
  '',
  '| N | dim | build ms | p50 ms | p95 ms | max ms | QPS | vector MB | RSS after build MB | heap after build MB |',
  '|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ...results.map((r) => `| ${r.size} | ${r.dimensions} | ${r.buildMs} | ${r.queryLatencyMs.p50} | ${r.queryLatencyMs.p95} | ${r.queryLatencyMs.max} | ${r.queriesPerSecond} | ${r.vectorMb} | ${r.memoryMb.afterBuild.rss} | ${r.memoryMb.afterBuild.heapUsed} |`),
  '',
  `Query samples per size: ${results.map((r) => `${r.size}:${r.queryCount}`).join(', ')}. Full per-size memory snapshots in \`vector-benchmark.json\`.`,
  '',
];
fs.writeFileSync(reportPath, lines.join('\n'), 'utf8');
console.log(JSON.stringify({ out: outPath, report: reportPath, sizes: results.map((r) => ({
  size: r.size, buildMs: r.buildMs, p50: r.queryLatencyMs.p50, p95: r.queryLatencyMs.p95, qps: r.queriesPerSecond,
})) }, null, 2));

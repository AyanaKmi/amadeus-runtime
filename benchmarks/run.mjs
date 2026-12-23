// Engineering benchmark: bounded unread pagination (wake-scan).
//
// Synthetic data only. No storage, network, model, channel or filesystem access
// other than an optional --out JSON report. The correctness test suite lives in
// test/engineering-cases-unit.mjs and is run separately.
//
// Usage:
//   node benchmarks/run.mjs [--out <file>] [--samples <n>] [--warmup <n>] [--sizes 100,500,501,1000,10000,100000]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { scanWakeUnread, WAKE_SCAN_BATCH_SIZE } from '../src/bot/chat/wake-scan.js';
import {
  SYNTHETIC_BASE_TS,
  createSyntheticUnreadLog,
  createUnreadReader,
} from './lib/unread-log.mjs';

const DEFAULT_SIZES = [100, 500, 501, 1000, 10000, 100000];
const SCENARIO_NAMES = ['mechanical_tail', 'verified_floor_tail', 'active_first'];

function getArg(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index >= 0 && index + 1 < process.argv.length) return process.argv[index + 1];
  return fallback;
}

const sampleCount = Math.max(5, Number(getArg('--samples', '51')) || 51);
const warmupCount = Math.max(1, Number(getArg('--warmup', '5')) || 5);
const outPath = getArg('--out', null);
const sizes = String(getArg('--sizes', DEFAULT_SIZES.join(',')))
  .split(',')
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isInteger(value) && value > 0);

function round(value) {
  return Math.round(value * 1000) / 1000;
}

function statsOf(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const n = sorted.length;
  // Nearest-rank percentile: index = ceil(q * n) - 1 on the sorted samples.
  const pick = (q) => sorted[Math.min(n - 1, Math.max(0, Math.ceil(q * n) - 1))];
  const mean = sorted.reduce((total, value) => total + value, 0) / n;
  return {
    n,
    p50Ms: round(pick(0.5)),
    p95Ms: round(pick(0.95)),
    minMs: round(sorted[0]),
    maxMs: round(sorted[n - 1]),
    meanMs: round(mean),
  };
}

/**
 * Build one scan scenario bound to a fresh reader over the shared synthetic log.
 * `measureOnce` resets counters, times a single scan (including reader stats
 * bookkeeping and the scenario callback), and returns the scan result.
 */
function createScenario(name, log, count) {
  const reader = createUnreadReader(log);
  let decisions = 0;
  const lastEntry = log.messages[count - 1];
  const firstEntry = log.messages[0];

  const options = {
    store: reader.store,
    chatKey: log.chatKey,
    batchSize: WAKE_SCAN_BATCH_SIZE,
    // Production callers snapshot the current high-water local id before the
    // scan; the cursor then stops at that bound without a trailing empty page.
    highWaterId: lastEntry.id,
    // Measure the scan logic itself; event-loop scheduling is out of scope.
    yieldControl: async () => {},
  };

  if (name === 'mechanical_tail') {
    const targetId = lastEntry.id;
    options.decide = (entry) => {
      decisions += 1;
      return { shouldWake: Number(entry.id) === targetId };
    };
  } else if (name === 'verified_floor_tail') {
    options.verified = true;
    options.floorTs = lastEntry.ts;
  } else if (name === 'active_first') {
    options.active = true;
    options.decide = () => {
      decisions += 1;
      return { shouldWake: true };
    };
  } else {
    throw new Error(`unknown scenario: ${name}`);
  }

  async function runOnce() {
    decisions = 0;
    reader.resetStats();
    const started = performance.now();
    const result = await scanWakeUnread(options);
    const elapsedMs = performance.now() - started;
    return { result, elapsedMs, decisions, stats: { ...reader.stats } };
  }

  return {
    options,
    runOnce,
    expected: { firstId: firstEntry.id, lastId: lastEntry.id, firstTs: firstEntry.ts, lastTs: lastEntry.ts },
  };
}

function validateRun(name, count, run, expected) {
  const failures = [];
  const expect = (label, actual, wanted) => {
    if (actual !== wanted) failures.push(`${label}: expected ${JSON.stringify(wanted)}, got ${JSON.stringify(actual)}`);
  };
  const { result, decisions, stats } = run;
  const expectedPages = name === 'active_first' ? 1 : Math.ceil(count / WAKE_SCAN_BATCH_SIZE);

  expect('result.pages', result.pages, expectedPages);
  expect('stats.calls', stats.calls, expectedPages);
  expect('result.highWaterId', result.highWaterId, expected.lastId);
  expect('stats.maxPage <= batchSize', stats.maxPage <= WAKE_SCAN_BATCH_SIZE, true);

  if (name === 'mechanical_tail') {
    expect('result.scanned', result.scanned, count);
    expect('decisions', decisions, count);
    expect('result.hasTrigger', result.hasTrigger, true);
    expect('result.decision.sourceEntryId', result.decision?.sourceEntryId, expected.lastId);
    expect('result.batchFloorTs', result.batchFloorTs, expected.lastTs);
    expect('stats.rowsReturned', stats.rowsReturned, count);
  } else if (name === 'verified_floor_tail') {
    expect('result.scanned', result.scanned, count);
    expect('decisions', decisions, 0);
    expect('result.hasTrigger', result.hasTrigger, true);
    expect('result.batchFloorTs', result.batchFloorTs, expected.lastTs);
    expect('result.decision', result.decision, null);
    expect('stats.rowsReturned', stats.rowsReturned, count);
  } else {
    expect('result.scanned', result.scanned, 1);
    expect('decisions', decisions, 1);
    expect('result.hasTrigger', result.hasTrigger, true);
    expect('result.decision.sourceEntryId', result.decision?.sourceEntryId, expected.firstId);
    expect('result.batchFloorTs', result.batchFloorTs, expected.firstTs);
    expect('stats.rowsReturned', stats.rowsReturned, 1);
  }
  return failures;
}

const invariantFailures = [];
const scales = [];

for (const count of sizes) {
  const log = createSyntheticUnreadLog({ count });
  const scale = { messages: count, batchSize: WAKE_SCAN_BATCH_SIZE, scenarios: {} };

  for (const name of SCENARIO_NAMES) {
    const scenario = createScenario(name, log, count);

    for (let i = 0; i < warmupCount; i += 1) await scenario.runOnce();

    // One un-timed verification pass supplies deterministic metrics and checks
    // that every measured configuration produces the expected result.
    const verification = await scenario.runOnce();
    const failures = validateRun(name, count, verification, scenario.expected);
    if (failures.length) invariantFailures.push({ messages: count, scenario: name, failures });

    const samplesMs = [];
    for (let i = 0; i < sampleCount; i += 1) {
      const run = await scenario.runOnce();
      samplesMs.push(run.elapsedMs);
    }

    const deterministic = {
      pages: verification.result.pages,
      scannedEntries: verification.result.scanned,
      decisions: verification.decisions,
      readerCalls: verification.stats.calls,
      entriesVisitedByReader: verification.stats.entriesVisited,
      rowsReturned: verification.stats.rowsReturned,
      maxPageSize: verification.stats.maxPage,
      hasTrigger: verification.result.hasTrigger,
      decisionSourceEntryId: verification.result.decision?.sourceEntryId ?? null,
      batchFloorTs: Number.isFinite(verification.result.batchFloorTs) ? verification.result.batchFloorTs : null,
      invariantsPassed: failures.length === 0,
    };

    scale.scenarios[name] = {
      stats: statsOf(samplesMs),
      deterministic,
    };
  }

  scales.push(scale);
}

const cpus = os.cpus();
const report = {
  suite: 'engineering-wake-scan-benchmark',
  version: 1,
  generatedAt: new Date().toISOString(),
  source: {
    module: 'src/bot/chat/wake-scan.js',
    function: 'scanWakeUnread',
    defaultBatchSize: WAKE_SCAN_BATCH_SIZE,
  },
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    cpuModel: cpus[0]?.model ?? null,
    cpuCount: cpus.length,
    execArgv: process.execArgv,
  },
  measurement: {
    clock: 'performance.now()',
    samplesPerScenario: sampleCount,
    warmupPerScenario: warmupCount,
    percentileMethod: 'nearest-rank on sorted samples: index = ceil(q * n) - 1',
    sizes,
    defaultSizes: DEFAULT_SIZES,
    yieldControl: 'async no-op (measures scan + reader work; event-loop scheduling outside timing)',
    reader: 'in-memory fixture mirroring the ordered-local-id cursor reader (binary search past cursor, bounded forward collection, excludes read/self entries)',
    data: 'synthetic unread messages with local ids 1..N, ts = baseTs + id*1000, no read/self entries; generated in memory; every scan uses highWaterId = N like a production snapshot',
    baseTs: SYNTHETIC_BASE_TS,
    scenarioNotes: {
      mechanical_tail: 'unverified backlog scan; only the final unread entry is accepted as a trigger',
      verified_floor_tail: 'verified scan with floorTs = timestamp of the final entry; locates the earliest unread entry at/after the floor across all pages',
      active_first: 'active mode; probes only the first unread entry regardless of backlog size',
    },
    scope: 'Measures the pure scan loop and the in-memory cursor reader. It does not measure SQLite cold-load latency; wall-clock values are environment-specific observations, not cross-machine gates.',
  },
  invariants: {
    allPassed: invariantFailures.length === 0,
    failures: invariantFailures,
  },
  scales,
};

if (outPath) {
  const resolved = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}

console.log(JSON.stringify(report, null, 2));
if (!report.invariants.allPassed) process.exitCode = 1;

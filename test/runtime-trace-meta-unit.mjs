#!/usr/bin/env node
// Runtime Trace LLM metadata whitelist regression (Phase 03 B06).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRuntimeContext } from '../src/runtime/index.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-trace-meta-'));
const rt = createRuntimeContext({
  config: {
    dataDir: tmp,
    logDir: tmp,
    provider: 'mock',
    model: 'mock-model',
    trace: { enabled: true, sampleRate: 1, maxSpans: 128, failOpen: true }
  },
  env: {},
  clock: () => 1700000000000
});
try {
  const run = rt.createRun({ runId: 'trace-meta-run', sessionId: 'trace-meta-session', model: 'mock-model' });
  const inv = run.invoke({ invocationId: 'inv-trace-meta' });
  run.modelCall({
    call: 1,
    provider: 'mock',
    invocationId: inv.id,
    model: 'mock-model',
    usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7, prompt_tokens: 3, completion_tokens: 4 },
    durationMs: 5,
    error: { code: 'MODEL_RATE_LIMITED', message: 'synthetic-secret-text' },
    errorCode: 'MODEL_RATE_LIMITED',
    cancelReason: 'CALLER_CANCELLED',
    prompt: 'synthetic prompt must not persist',
    ['api' + 'Key']: 'synthetic-marker-must-not-persist'
  });
  const record = run.finish('ok');
  assert.equal(record.status, 'ok');
  await rt.close();
  const runs = await rt.trace.readRuns({ runId: 'trace-meta-run', limit: 1 });
  assert.equal(runs.length, 1);
  const span = runs[0].spans.find(item => item.stage === 'LLM');
  assert.ok(span);
  assert.equal(span.provider, 'mock');
  assert.equal(span.invocationId, 'inv-trace-meta');
  assert.equal(span.errorCode, 'MODEL_RATE_LIMITED');
  assert.equal(span.cancelReason, 'CALLER_CANCELLED');
  assert.equal(span.ok, false);
  assert.equal(span.in, 3);
  assert.equal(span.out, 4);
  const text = JSON.stringify(runs[0]);
  assert.equal(text.includes('synthetic prompt'), false);
  assert.equal(text.includes('synthetic-key'), false);
  assert.equal(text.includes('synthetic-secret-text'), false);
  console.log('PASS runtime trace LLM metadata whitelist');
  console.log(JSON.stringify({ status: 'PASS', suite: 'runtime-trace-meta-unit', checks: 1 }));
} finally {
  await rt.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

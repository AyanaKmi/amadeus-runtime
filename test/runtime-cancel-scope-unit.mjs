#!/usr/bin/env node
// Runtime cancellation scope regression (M02).
// Offline only: temp directory, synthetic config, no provider/network calls.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createRuntimeContext,
  runContextOf,
  runStateOf
} from '../src/runtime/index.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-cancel-scope-'));
const rt = createRuntimeContext({
  config: { dataDir: tmp, logDir: tmp, provider: 'mock', trace: { enabled: false } },
  env: {}
});

try {
  // 1. Runtime-level abort propagates to Run and Invocation and stops new Runs.
  const runA = rt.createRun({ runId: 'cancel-scope-run-a' });
  const invA = runA.invoke({ invocationId: 'inv-a', timeoutMs: 60000 });
  const invA2 = runA.invoke({ invocationId: 'inv-a2', timeoutMs: 60000 });
  rt.abort(Object.assign(new Error('synthetic-runtime-abort'), { code: 'SYNTHETIC_RUNTIME_ABORT' }));
  assert.equal(rt.signal.aborted, true);
  assert.equal(runA.runSignal.aborted, true);
  assert.equal(invA.signal.aborted, true);
  assert.equal(invA2.signal.aborted, true);
  assert.throws(() => rt.createRun({ runId: 'after-runtime-abort' }), error => error.code === 'RUNTIME_ABORTED');
  assert.equal(runStateOf(runA).finished, false);
  runA.finish('cancelled');
  assert.equal(runStateOf(runA).finished, true);

  // 2. Invocation-level abort (method and context view) never escalates to the Run.
  const rt2 = createRuntimeContext({
    config: { dataDir: path.join(tmp, 'rt2'), logDir: path.join(tmp, 'rt2'), provider: 'mock', trace: { enabled: false } },
    env: {}
  });
  const runB = rt2.createRun({ runId: 'cancel-scope-run-b' });
  const invB = runB.invoke({ invocationId: 'inv-b', timeoutMs: 60000 });
  const invB2 = runB.invoke({ invocationId: 'inv-b2', timeoutMs: 60000 });
  assert.equal(runContextOf(invB.context), runB);
  const contextAbort = invB.context.abort;
  assert.notEqual(contextAbort, runB.abort);

  invB.context.abort(Object.assign(new Error('synthetic-context-abort'), { code: 'SYNTHETIC_CONTEXT_ABORT' }));
  assert.equal(invB.signal.aborted, true);
  assert.equal(invB.context.runSignal.aborted, true);
  assert.equal(runB.runSignal.aborted, false);
  assert.equal(invB2.signal.aborted, false);
  assert.equal(runStateOf(runB).finished, false);

  // The view must not expose run-level terminal controls.
  assert.throws(() => invB.context.finish('ok'), error => error.code === 'INVOCATION_CANNOT_FINISH_RUN');
  assert.equal(runStateOf(runB).finished, false);

  // Invocation-level cancel (context view) is also call-scoped.
  invB2.context.cancel(Object.assign(new Error('synthetic-context-cancel'), { code: 'SYNTHETIC_CONTEXT_CANCEL' }));
  assert.equal(invB2.signal.aborted, true);
  assert.equal(runB.runSignal.aborted, false);
  assert.equal(runStateOf(runB).finished, false);

  // Run-level abort propagates to remaining Invocations but does not write the terminal state.
  const invB3 = runB.invoke({ invocationId: 'inv-b3', timeoutMs: 60000 });
  runB.abortRun(Object.assign(new Error('synthetic-run-abort'), { code: 'SYNTHETIC_RUN_ABORT' }));
  assert.equal(runB.runSignal.aborted, true);
  assert.equal(invB3.signal.aborted, true);
  assert.equal(runStateOf(runB).finished, false);
  runB.finish('cancelled');
  assert.equal(runStateOf(runB).finished, true);
  assert.equal(runB.cancel(), null);
  await rt2.close();

  // 3. No lingering timers/listeners: invocations release their timers on abort.
  const rt3 = createRuntimeContext({
    config: { dataDir: path.join(tmp, 'rt3'), logDir: path.join(tmp, 'rt3'), provider: 'mock', trace: { enabled: false } },
    env: {}
  });
  const runs = [];
  for (let i = 0; i < 20; i++) {
    const run = rt3.createRun({ runId: `cancel-scope-bulk-${i}` });
    run.invoke({ invocationId: `bulk-${i}`, timeoutMs: 60000 }).abort();
    assert.equal(run.runSignal.aborted, false);
    run.finish('ok');
    runs.push(run);
  }
  assert.equal(runs.every(run => runStateOf(run).finished), true);
  await rt3.close();
  console.log('PASS runtime cancel scope: runtime/run/invocation isolation and release');
  console.log(JSON.stringify({ status: 'PASS', suite: 'runtime-cancel-scope-unit', checks: 3 }));
} finally {
  await rt.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

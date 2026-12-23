// G-06 / TR12 reliability probe for the migrated private tool executor.
// Demonstrates true timeout/cancel/late-result/lock-capacity semantics using
// synthetic calls only (no network, no production data, no real handlers).
import assert from 'node:assert/strict';
import {
  createToolExecutionState, executeToolBatch, toolAllowsAutomaticRetry,
  noteBlockingToolAttempt, findBlockingToolSideEffect
} from '../src/bot/chat/tool-execution.js';
import { shouldInvalidateToolCacheResult, createToolResultCache } from '../src/bot/chat/tool-result-cache.js';
import { runGuardedInvocation, getToolInvocationFacts } from '../src/bot/chat/tool-invocation-guard.js';
import { createToolPolicyResolver } from '../src/bot/chat/tool-execution-policy.js';

// MA-12: explicit policy resolver for the synthetic test tool catalog.
const testPolicy = createToolPolicyResolver({
  definitions: [
    { id: 'get_recent_messages', execution: { effect: 'read', parallel: true, dedupe: true, runCache: true, retryEffect: 'read' } },
    { id: 'github_read', execution: { effect: 'read', parallel: true, dedupe: true, runCache: true, retryEffect: 'read' } },
    { id: 'memory_query', execution: { effect: 'read', parallel: true, dedupe: true, runCache: true, retryEffect: 'read' } },
    { id: 'web_search', execution: { effect: 'read', parallel: true, dedupe: true, runCache: true, retryEffect: 'read' } },
    { id: 'tool_load', execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'repeatable' } },
    { id: 'finish', execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'repeatable' } },
    { id: 'memory_append', execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'non-idempotent' } },
    { id: 'set_reminder', execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'non-idempotent' } },
    { id: 'memory_remove', execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'non-idempotent' } },
    { id: 'send_message', execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'external' } }
  ]
});

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const call = (name, args = '{}') => ({ id: `${name}-${Math.random().toString(16).slice(2, 8)}`, function: { name, arguments: args } });
const checks = [];
const findings = [];
const check = async (name, fn) => {
  const detail = await fn();
  checks.push({ name, pass: true, ...(detail === undefined ? {} : { detail }) });
  console.log(`PASS ${name}`);
};

await check('timeout returns without releasing unsettled underlying call capacity', async () => {
  const state = createToolExecutionState({ maxParallel: 1 });
  let release;
  let settled = false;
  const t0 = performance.now();
  const batch = await executeToolBatch([call('send_message', '{"messages":"x"}')], async () => {
    await new Promise(resolve => { release = resolve; });
    settled = true;
    return { content: 'late-write-result' };
  }, { state, timeoutMs: 30, resolvePolicy: testPolicy });
  const elapsed = Number((performance.now() - t0).toFixed(1));
  assert.equal(batch[0].timedOut, true);
  assert.equal(batch[0].value.isError, true);
  assert.equal(settled, false);
  assert.equal(state.active, 1);
  assert.equal(state.limit, 1);
  assert.equal(state.stats.timeouts, 1);
  assert.equal(state.stats.started, 1);
  assert.equal(state.stats.lateCompletions, 0);
  return { elapsedMs: elapsed, state: { active: state.active, stats: { ...state.stats } } };
});

await check('never-settling handler: later calls fail closed as notStarted instead of hanging/releasing', async () => {
  const state = createToolExecutionState({ maxParallel: 1 });
  let release;
  let neverReleased = true;
  const first = await executeToolBatch([call('send_message', '{"messages":"first"}')], async () => {
    await new Promise(resolve => { release = resolve; });
    neverReleased = false;
    return { content: 'late' };
  }, { state, timeoutMs: 25, resolvePolicy: testPolicy });
  assert.equal(first[0].timedOut, true);
  assert.equal(state.active, 1);

  let secondRuns = 0;
  const second = await executeToolBatch([call('send_message', '{"messages":"second"}')], async () => {
    secondRuns += 1;
    return { content: 'second' };
  }, { state, maxParallel: 1, timeoutMs: 1000, resolvePolicy: testPolicy });
  assert.equal(secondRuns, 0);
  assert.equal(second[0].notStarted, true);
  assert.equal(second[0].started, false);
  assert.match(second[0].value.content, /未启动/);
  assert.equal(state.active, 1);
  assert.equal(state.stats.notStarted, 1);
  assert.equal(neverReleased, true);

  // A separate Run-scoped state is unaffected (capacity is not global).
  const otherState = createToolExecutionState({ maxParallel: 1 });
  let otherRuns = 0;
  const other = await executeToolBatch([call('send_message')], async () => { otherRuns += 1; return { content: 'ok' }; }, { state: otherState, resolvePolicy: testPolicy });
  assert.equal(otherRuns, 1);
  assert.equal(other[0].value.content, 'ok');
  assert.equal(otherState.active, 0);

  // Release the stuck underlying call: capacity is returned only now, late result dropped.
  release();
  await sleep(15);
  assert.equal(state.active, 0);
  assert.equal(state.stats.lateCompletions, 1);
  return {
    firstTimedOut: first[0].timedOut,
    secondNotStarted: second[0].notStarted,
    otherRunUnaffected: otherRuns === 1,
    activeAfterLateSettle: state.active,
    statsAfterLateSettle: { ...state.stats }
  };
});

await check('cancellation returns cancelled result but capacity stays occupied until underlying settles', async () => {
  const state = createToolExecutionState({ maxParallel: 1 });
  const controller = new AbortController();
  let handlerSignal = null;
  let rejectUnderlying;
  let lateRejected = false;
  const pending = executeToolBatch([call('memory_append', '{"x":1}')], async (_call, _index, opts) => {
    handlerSignal = opts.signal;
    await new Promise((_resolve, reject) => { rejectUnderlying = reject; });
    return { content: 'never' };
  }, { state, signal: controller.signal, resolvePolicy: testPolicy });
  await sleep(20);
  controller.abort();
  const results = await pending;
  assert.equal(results[0].cancelled, true);
  assert.equal(handlerSignal.aborted, true);
  assert.equal(state.active, 1);
  assert.equal(state.stats.cancellations, 1);

  // Late rejection from the cancelled write must not become an unhandled rejection
  // and only returns capacity when it actually settles.
  rejectUnderlying(new Error('late-write-failure'));
  process.once('unhandledRejection', () => { lateRejected = true; });
  await sleep(30);
  assert.equal(state.active, 0);
  assert.equal(state.stats.lateErrors, 1);
  assert.equal(lateRejected, false);
  return { stats: { ...state.stats }, active: state.active };
});

await check('non-idempotent writes are blocked from automatic retry and cache reuse after start', async () => {
  assert.equal(toolAllowsAutomaticRetry('memory_append', testPolicy), false);
  assert.equal(toolAllowsAutomaticRetry('send_message', testPolicy), false);
  assert.equal(toolAllowsAutomaticRetry('memory_query', testPolicy), true);
  assert.equal(toolAllowsAutomaticRetry('finish', testPolicy), true);
  assert.equal(testPolicy('memory_append').retryEffect, 'non-idempotent');
  assert.equal(testPolicy('web_search').retryEffect, 'read');

  // Timed-out/uncertain write is recorded as a blocking attempt for session retry.
  const messages = [];
  noteBlockingToolAttempt(messages, 'memory_append', testPolicy);
  const blocking = findBlockingToolSideEffect(messages, testPolicy);
  assert.equal(blocking.name, 'memory_append');
  assert.equal(blocking.effect, 'non-idempotent');
  assert.equal(blocking.isError, true);

  // Even a failed toolCall record blocks automatic replay (side effect may have committed).
  const failedRecord = [{ toolCall: { name: 'send_message', isError: true } }];
  assert.equal(findBlockingToolSideEffect(failedRecord, testPolicy).name, 'send_message');
  assert.equal(findBlockingToolSideEffect(failedRecord, testPolicy).effect, 'external');

  // A started write invalidates the run cache; a pre-handler guard reject does not.
  const started = await runGuardedInvocation({
    ctx: {}, invoke: () => ({ content: 'uncertain', isError: false })
  });
  assert.equal(getToolInvocationFacts(started).started, true);
  assert.equal(shouldInvalidateToolCacheResult('memory_append', started, testPolicy), true);
  const cache = createToolResultCache({ resolvePolicy: testPolicy });
  cache.remember('web_search', '{"q":"a"}', 'cached', { callOrdinal: 1 });
  assert.equal(cache.lookup('web_search', '{"q":"a"}').chars, 6);
  cache.clear();
  assert.equal(cache.lookup('web_search', '{"q":"a"}'), null);
  return { blocking, startedInvalidatesCache: true };
});

await check('observed metadata issue: timeout/cancel/failure rows hardcode effect=read', async () => {
  // Recorded as a low-severity finding for the reliability review; no behavioral
  // assertion is made because the private executor currently contains this shape.
  const state = createToolExecutionState({ maxParallel: 1 });
  let release;
  const timed = await executeToolBatch([call('send_message')], async () => {
    await new Promise(resolve => { release = resolve; });
    return { content: 'late' };
  }, { state, timeoutMs: 15, resolvePolicy: testPolicy });
  release();
  await sleep(10);
  const actualEffect = timed[0].effect;
  findings.push({
    id: 'REL-01',
    severity: 'LOW',
    observation: 'executeToolBatch timeout/cancel/failure result rows set effect="read" regardless of resolved policy',
    example: { tool: 'send_message', policyEffect: testPolicy('send_message').effect, resultEffect: actualEffect },
    impact: 'Diagnostic/trace metadata can mislabel a timed-out write as read; capacity/retry/cache decisions do not use this field.'
  });
  return { actualEffect, expectedFromPolicy: testPolicy('send_message').effect };
});

const failed = checks.filter(c => !c.pass);
console.log(`TOOL-RELIABILITY checks: ${checks.length - failed.length}/${checks.length} PASS`);
console.log(JSON.stringify({ checks, findings }, null, 2));
if (failed.length) process.exitCode = 1;

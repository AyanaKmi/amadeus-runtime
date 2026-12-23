// Public template behavior contract tests (owned by scripts/public-template).
// Run: node test/template-contract-unit.mjs
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  TRACE_VERSION, STAGES, configureTraceConfig, configureTrace, traceEnabled, traceSampleRate,
  isSampled, initTrace, recordSpan, traceSpan, withTraceSession, noteIngress, ingressStartedAt,
  adoptIngress, noteQueueStart, noteQueueRequeue, flushQueue, contextMeta, historyChars,
  llmTokens, traceSend, buildRunRecord, finishTrace, chatDigest, chatKind
} from '../src/observability/trace.js';
import { logger, formatLogArgument } from '../src/observability/logger.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-public-template-contract-'));
let checks = 0;
const check = async (name, fn) => { await fn(); checks++; console.log('PASS', name); };
const expectThrow = (fn) => {
  try { fn(); } catch (error) { return error; }
  assert.fail('expected function to throw');
};
const expectReject = async (promise) => {
  try { await promise; } catch (error) { return error; }
  assert.fail('expected promise to reject');
};
const savedEnv = {
  AMADEUS_LOG_DIR: process.env.AMADEUS_LOG_DIR,
  AMADEUS_DATA_DIR: process.env.AMADEUS_DATA_DIR
};
const restoreEnv = () => {
  if (savedEnv.AMADEUS_LOG_DIR === undefined) delete process.env.AMADEUS_LOG_DIR;
  else process.env.AMADEUS_LOG_DIR = savedEnv.AMADEUS_LOG_DIR;
  if (savedEnv.AMADEUS_DATA_DIR === undefined) delete process.env.AMADEUS_DATA_DIR;
  else process.env.AMADEUS_DATA_DIR = savedEnv.AMADEUS_DATA_DIR;
};

const dataDir = path.join(root, 'data');
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, 'telemetry.json'), JSON.stringify({ installId: 'install-test-1' }));

try {
  // ── trace ───────────────────────────────────────────────────────────────
  await check('trace constants and config normalization match the runtime contract', async () => {
    assert.equal(TRACE_VERSION, 2);
    assert.deepEqual(STAGES, ['Ingress', 'Queue', 'Wake', 'Session', 'Context', 'LLM', 'Tool', 'Send', 'Total', 'Extension']);

    configureTrace({ append: null });
    configureTraceConfig({ enabled: false });
    assert.equal(traceEnabled(), false);
    assert.equal(traceSampleRate(), null);

    const enabled = configureTraceConfig({ enabled: true, maxSpans: 16, sampleRate: 1, dataDir });
    assert.deepEqual(enabled, { enabled: true, maxSpans: 16, sampleRate: 1, dataDir });
    assert.equal(traceEnabled(), true);
    assert.equal(traceSampleRate(), 1);

    // Returned snapshot is a copy, not the live config object.
    enabled.enabled = false;
    assert.equal(traceEnabled(), true);

    // Empty/null/non-finite sampleRate falls back to the default 1 (never silently off).
    for (const value of ['', null, 'not-a-number', undefined]) {
      configureTraceConfig({ sampleRate: value });
      assert.equal(traceSampleRate(), 1, `sampleRate=${String(value)}`);
    }
    configureTraceConfig({ sampleRate: -3 });
    assert.equal(traceSampleRate(), 0);
    configureTraceConfig({ sampleRate: 9 });
    assert.equal(traceSampleRate(), 1);
    configureTraceConfig({ sampleRate: 0.5 });
    assert.equal(traceSampleRate(), 0.5);

    // maxSpans clamps into [8, 512] with 128 fallback.
    configureTraceConfig({ maxSpans: 2 });
    assert.equal(configureTraceConfig().maxSpans, 8);
    configureTraceConfig({ maxSpans: 9999 });
    assert.equal(configureTraceConfig().maxSpans, 512);
    configureTraceConfig({ maxSpans: 'not-a-number' });
    assert.equal(configureTraceConfig().maxSpans, 128);

    // enabled only follows strict boolean true, like the private config read.
    configureTraceConfig({ enabled: 'true' });
    assert.equal(traceEnabled(), false);
    configureTraceConfig({ enabled: 1 });
    assert.equal(traceEnabled(), false);
    configureTraceConfig({ enabled: true });
    assert.equal(traceEnabled(), true);

    // Empty dataDir does not replace the current directory.
    const before = configureTraceConfig().dataDir;
    configureTraceConfig({ dataDir: '' });
    assert.equal(configureTraceConfig().dataDir, before);
    configureTraceConfig({ dataDir });
    assert.equal(configureTraceConfig().dataDir, dataDir);
  });

  await check('trace sampling is deterministic and edge rates are exact', async () => {
    configureTraceConfig({ enabled: true, sampleRate: 0 });
    assert.equal(isSampled('run-1'), false);
    assert.equal(traceSampleRate(), 0);
    configureTraceConfig({ sampleRate: 1 });
    assert.equal(isSampled('run-1'), true);
    configureTraceConfig({ sampleRate: 0.5 });
    let sampled = 0;
    for (let i = 0; i < 200; i++) {
      const id = `run-${i}`;
      const first = isSampled(id);
      assert.equal(isSampled(id), first, 'sampling decision must be stable per runId');
      if (first) sampled++;
    }
    assert.ok(sampled > 20 && sampled < 180, `unexpected sample count ${sampled}`);
    configureTraceConfig({ sampleRate: 1 });
  });

  await check('trace salt derives from telemetry installId and refreshes on configure', async () => {
    configureTraceConfig({ enabled: true, sampleRate: 1, dataDir });
    const digest = chatDigest('group:100001');
    assert.match(digest, /^[0-9a-f]{16}$/);
    assert.equal(digest, createHmac('sha256', 'install-test-1').update('group:100001').digest('hex').slice(0, 16));
    assert.equal(chatDigest('group:100001'), digest);
    assert.notEqual(chatDigest('private:100001'), digest);
    assert.equal(chatKind('private:100001'), 'private');
    assert.equal(chatKind('group:1'), 'group');
    assert.equal(chatKind('other:1'), 'other');
    assert.equal(chatKind(undefined), 'other');

    fs.writeFileSync(path.join(dataDir, 'telemetry.json'), JSON.stringify({ installId: 'install-test-2' }));
    configureTraceConfig({ dataDir });
    assert.equal(chatDigest('group:100001'), createHmac('sha256', 'install-test-2').update('group:100001').digest('hex').slice(0, 16));

    const bareDir = path.join(root, 'bare-data');
    fs.mkdirSync(bareDir, { recursive: true });
    configureTraceConfig({ dataDir: bareDir });
    assert.equal(chatDigest('group:100001'), createHmac('sha256', 'local').update('group:100001').digest('hex').slice(0, 16));
    configureTraceConfig({ dataDir });
  });

  await check('trace lifecycle initializes bounded state and sanitizes span metadata', async () => {
    configureTraceConfig({ enabled: true, sampleRate: 1, maxSpans: 16, dataDir });
    const session = { id: 'run-1', runId: 'exec-1', chatKey: 'group:100001', startedAt: 1000, endedAt: 2000, status: 'ok' };
    const state = initTrace(session);
    assert.deepEqual(state, {
      version: 2, sampled: true, spans: [], dropped: 0, sends: 0,
      waitFrom: null, queueRequeues: 0, firstSendAt: null, finished: false
    });
    assert.equal(initTrace(session), state);

    recordSpan(session, 'Ingress', 1000, 5, { kind: 'message', unread: 2, secret: 'DROP-ME' });
    recordSpan(session, 'LLM', 1100.4, 10.6, {
      executionRunId: 'exec-1', assemblyId: 'asm-1', requestId: 'req-1',
      call: 1, round: 1, in: 100, cached: 10, out: 20, reasoning: 5,
      first: 'unobservable', ok: true, model: 'example-model',
      prompt: '<PERSONA_PROMPT>', token: 'DROP-ME'
    });
    recordSpan(session, 'Tool', 1200, 5, {
      tool: 'tool_load', call: 1, round: 1, ok: true, blocked: false,
      par: true, dedup: false, exec: 4, origin: 'native', load: true,
      kind: 'read', outcome: 'hit', reason: 'ok', token: 'DROP-ME'
    });
    recordSpan(session, 'Send', 1300, 3, { part: 1, first: true, ok: true });
    recordSpan(session, 'LLM', -50, -2, { ok: false, model: 'bad model!', error: 'raw-error-secret' });
    recordSpan(session, 'Unknown', 1, 1, {});

    const spans = session.trace.spans;
    assert.equal(spans.length, 5);
    assert.equal(spans[0].sessionId, 'run-1');
    assert.equal(spans[0].secret, undefined);
    assert.equal(spans[0].error, undefined);
    assert.deepEqual(spans[0], { sessionId: 'run-1', stage: 'Ingress', start: 1000, duration: 5, kind: 'message', unread: 2 });
    assert.equal(spans[1].start, 1100);
    assert.equal(spans[1].duration, 11);
    assert.equal(spans[1].prompt, undefined);
    assert.equal(spans[1].token, undefined);
    assert.equal(spans[2].load, true);
    assert.equal(spans[2].par, true);
    assert.deepEqual(spans[4], { sessionId: 'run-1', stage: 'LLM', start: 0, duration: 0, ok: false, error: 'operation-failed' });
    assert.equal(JSON.stringify(session.trace).includes('raw-error-secret'), false);
    assert.equal(JSON.stringify(session.trace).includes('<PERSONA_PROMPT>'), false);
  });

  await check('trace buffer cap drops overflow yet keeps Total in the last slot', async () => {
    configureTraceConfig({ enabled: true, sampleRate: 1, maxSpans: 4, dataDir });
    assert.equal(configureTraceConfig().maxSpans, 8);
    const session = { id: 'cap-run', startedAt: 1000, status: 'ok' };
    initTrace(session);
    for (let i = 0; i < 10; i++) recordSpan(session, 'LLM', 1000 + i, 1, { call: i });
    assert.equal(session.trace.spans.length, 8);
    assert.equal(session.trace.dropped, 2);
    recordSpan(session, 'Total', 1000, 500, { status: 'ok' });
    assert.equal(session.trace.spans.length, 8);
    assert.equal(session.trace.dropped, 3);
    assert.equal(session.trace.spans[7].stage, 'Total');
    assert.equal(session.trace.spans[7].status, 'ok');
    assert.equal(session.trace.spans[7].sessionId, 'cap-run');
    configureTraceConfig({ maxSpans: 16 });
  });

  await check('trace run record shape, counts, usage and compact spans are stable', async () => {
    configureTraceConfig({ enabled: true, sampleRate: 1, maxSpans: 128, dataDir });
    const session = {
      id: 'run-1', runId: 'exec-1', chatKey: 'group:100001', startedAt: 1000, endedAt: 2000,
      status: 'ok', model: 'example-model', contextTier: 2, contextLimit: 50,
      usage: { promptTokens: 100, cachedTokens: 10, completionTokens: 20, extra: { reasoningTokens: 5 }, calls: 1 }
    };
    initTrace(session);
    recordSpan(session, 'Ingress', 1000, 5, { kind: 'message', unread: 2 });
    recordSpan(session, 'LLM', 1100, 10, {
      executionRunId: 'exec-1', assemblyId: 'asm-1', requestId: 'req-1',
      call: 1, round: 1, in: 100, cached: 10, out: 20, reasoning: 5,
      first: 'unobservable', ok: true, model: 'example-model'
    });
    recordSpan(session, 'Tool', 1200, 5, { tool: 'tool_load', call: 1, round: 1, ok: true, load: true });
    recordSpan(session, 'Send', 1300, 3, { part: 1, first: true, ok: true });
    recordSpan(session, 'LLM', 1400, 5, { ok: false });

    const record = buildRunRecord(session);
    assert.equal(record.v, 2);
    assert.equal(record.type, 'run');
    assert.equal(record.runId, 'run-1');
    assert.equal(record.executionRunId, 'exec-1');
    assert.equal(record.sessionId, 'run-1');
    assert.equal(record.chat, chatDigest('group:100001'));
    assert.equal(record.kind, 'group');
    assert.equal(record.startedAt, 1000);
    assert.equal(record.endedAt, 2000);
    assert.equal(record.durationMs, 1000);
    assert.equal(record.status, 'ok');
    assert.equal(record.model, 'example-model');
    assert.equal(record.tier, 2);
    assert.equal(record.historyLimit, 50);
    assert.equal(record.firstToken, 'unobservable');
    assert.deepEqual(record.usage, { in: 100, cached: 10, out: 20, reasoning: 5, calls: 1 });
    assert.deepEqual(record.counts, { calls: 2, tools: 1, toolLoads: 1, sends: 1, spans: 5, dropped: 0 });
    assert.equal(record.firstSendMs, 300);
    assert.equal(record.spans.length, 5);
    assert.deepEqual(record.spans[0], { at: 1000, ms: 5, stage: 'Ingress', kind: 'message', unread: 2 });
    assert.equal(record.spans[2].tool, 'tool_load');
    assert.equal(record.spans.every((span) => !Object.hasOwn(span, 'sessionId')), true);
    assert.equal(JSON.stringify(record).includes('<PERSONA_PROMPT>'), false);

    const minimal = { id: 'run-2', startedAt: 10, endedAt: 20 };
    initTrace(minimal);
    const minimalRecord = buildRunRecord(minimal);
    assert.equal(Object.hasOwn(minimalRecord, 'executionRunId'), false);
    assert.equal(Object.hasOwn(minimalRecord, 'sessionId'), false);
    assert.equal(minimalRecord.status, 'unknown');
    assert.equal(minimalRecord.model, '');
    assert.equal(minimalRecord.tier, null);
    assert.equal(minimalRecord.historyLimit, null);
    assert.equal(minimalRecord.chat, chatDigest(undefined));
    assert.equal(minimalRecord.kind, 'other');
    assert.equal(minimalRecord.firstSendMs, null);
    assert.deepEqual(minimalRecord.usage, { in: 0, cached: 0, out: 0, reasoning: 0, calls: 0 });
    assert.deepEqual(minimalRecord.counts, { calls: 0, tools: 0, toolLoads: 0, sends: 0, spans: 0, dropped: 0 });

    // Unsampled sessions never build a record.
    configureTraceConfig({ sampleRate: 0 });
    const unsampled = { id: 'run-u', startedAt: 10, endedAt: 20 };
    assert.equal(initTrace(unsampled).sampled, false);
    recordSpan(unsampled, 'LLM', 10, 1, {});
    assert.equal(unsampled.trace.spans.length, 0);
    assert.equal(buildRunRecord(unsampled), null);
    configureTraceConfig({ sampleRate: 1 });
    assert.equal(buildRunRecord({ trace: { sampled: false, spans: [] } }), null);
  });

  await check('trace finish persists once, marks Total, and isolates sink failures', async () => {
    configureTraceConfig({ enabled: true, sampleRate: 1, maxSpans: 16, dataDir });
    const appended = [];
    const sink = { append: (item) => appended.push(item) };
    assert.equal(configureTrace(sink), sink);
    const session = { id: 'run-finish', chatKey: 'private:100001', startedAt: 1000, endedAt: 2000, status: 'done' };
    initTrace(session);
    recordSpan(session, 'LLM', 1100, 10, { call: 1 });
    const record = finishTrace(session);
    assert.equal(session.trace.finished, true);
    assert.equal(appended.length, 1);
    assert.equal(appended[0], record);
    assert.equal(record.status, 'done');
    const total = record.spans.find((span) => span.stage === 'Total');
    assert.ok(total);
    assert.equal(total.at, 1000);
    assert.equal(total.status, 'done');
    assert.ok(total.ms >= 0);
    assert.equal(finishTrace(session), null);
    assert.equal(appended.length, 1);

    assert.equal(finishTrace({ id: 'no-trace' }), null);
    configureTrace({ append: () => { throw new Error('sink-down'); } });
    const failing = { id: 'run-fail-sink', startedAt: 1000, endedAt: 2000, status: 'ok' };
    initTrace(failing);
    const failingRecord = finishTrace(failing);
    assert.ok(failingRecord);
    assert.equal(failingRecord.runId, 'run-fail-sink');

    assert.equal(configureTrace({}), null);
    assert.equal(configureTrace(null), null);
    assert.equal(configureTrace(undefined), null);
    configureTrace({ append: (item) => appended.push(item) });
  });

  await check('traceSpan, withTraceSession and traceSend preserve context and error markers', async () => {
    configureTraceConfig({ enabled: true, sampleRate: 1, maxSpans: 32, dataDir });
    configureTrace(null);
    const session = { id: 'run-span', chatKey: 'group:1', startedAt: 1000, endedAt: 2000, status: 'ok' };
    initTrace(session);

    const noopOutside = traceSpan('LLM', { call: 1 });
    noopOutside(new Error('ignored'));
    assert.equal(session.trace.spans.length, 0);
    assert.equal(typeof traceSpan('Nope', {}), 'function');

    await withTraceSession(session, async () => {
      await new Promise((resolve) => setImmediate(resolve));
      const end = traceSpan('Tool', { tool: 'search', call: 1, ok: false }, session);
      end(new Error('secret-error-text'), { exec: 10, blocked: true });
      end(new Error('second-end'), { call: 99 });
    });
    assert.equal(session.trace.spans.length, 1);
    const span = session.trace.spans[0];
    assert.equal(span.stage, 'Tool');
    assert.equal(span.tool, 'search');
    assert.equal(span.exec, 10);
    assert.equal(span.blocked, true);
    assert.equal(span.error, 'operation-failed');
    assert.equal(JSON.stringify(span).includes('secret-error-text'), false);

    await withTraceSession(session, async () => {
      const end1 = traceSend();
      assert.equal(session.trace.sends, 1);
      end1();
      const end2 = traceSend();
      assert.equal(session.trace.sends, 2);
      end2();
    });
    const sends = session.trace.spans.filter((entry) => entry.stage === 'Send');
    assert.equal(sends.length, 2);
    assert.deepEqual(sends.map((entry) => [entry.part, entry.first]), [[1, true], [2, false]]);
    assert.equal(typeof session.trace.firstSendAt, 'number');
    const record = buildRunRecord(session);
    assert.equal(record.counts.sends, 2);
    assert.ok(record.firstSendMs >= 0);

    // Disabled trace: every entry point is a no-op.
    configureTraceConfig({ enabled: false });
    assert.equal(traceSampleRate(), null);
    assert.equal(initTrace({ id: 'x' }), null);
    const untouched = { id: 'untouched' };
    assert.equal(traceSpan('LLM', {}, untouched) instanceof Function, true);
    traceSpan('LLM', {}, untouched)();
    assert.equal(untouched.trace, undefined);
    assert.equal(withTraceSession(untouched, () => 'direct'), 'direct');
    const disabledSend = traceSend(untouched);
    disabledSend();
    assert.equal(untouched.trace, undefined);
    assert.equal(finishTrace(untouched), null);
  });

  await check('trace queue, ingress, context and token helpers follow the whitelist contract', async () => {
    configureTraceConfig({ enabled: true, sampleRate: 1, maxSpans: 32, dataDir });
    const session = { id: 'run-queue', startedAt: 1000, status: 'ok' };
    initTrace(session);
    noteQueueRequeue(session);
    noteQueueRequeue(session);
    assert.equal(session.trace.queueRequeues, 2);
    noteQueueStart(session);
    assert.equal(typeof session.trace.waitFrom, 'number');
    session.trace.waitFrom = 5000;
    flushQueue(session, {});
    assert.equal(session.trace.waitFrom, undefined);
    const queueSpan = session.trace.spans.find((span) => span.stage === 'Queue');
    assert.equal(queueSpan.start, 5000);
    assert.equal(queueSpan.mode, 'capacity');
    assert.equal(queueSpan.requeues, 2);
    flushQueue(session, {});
    assert.equal(session.trace.spans.filter((span) => span.stage === 'Queue').length, 1);

    const debounce = { id: 'run-debounce', startedAt: 1000 };
    initTrace(debounce);
    debounce.trace.waitFrom = 2000;
    flushQueue(debounce, {});
    const debounceSpan = debounce.trace.spans.find((span) => span.stage === 'Queue');
    assert.equal(debounceSpan.mode, 'debounce');
    assert.equal(debounceSpan.requeues, 0);
    noteQueueStart({}); // no trace state -> no-op

    const entry = {};
    noteIngress(entry, 700, 20, { kind: 'poke', unread: 1 });
    assert.equal(ingressStartedAt(session, entry), 700);
    adoptIngress(session, [entry, {}]);
    const ingressSpan = session.trace.spans.find((span) => span.stage === 'Ingress');
    assert.equal(ingressSpan.start, 700);
    assert.equal(ingressSpan.duration, 20);
    assert.equal(ingressSpan.kind, 'poke');
    assert.equal(ingressSpan.unread, 2);
    assert.equal(ingressStartedAt(session, entry), 700);
    assert.equal(ingressStartedAt(session, {}), 700);
    assert.equal(ingressStartedAt({}, {}), undefined);
    adoptIngress({ id: 'no-trace' }, [entry]);

    const promptSession = {
      promptAssembly: {
        system: { chars: 10 }, user: { chars: 20 }, layers: [{}, {}], tools: { actual: ['a', 'b', 'c'] }
      },
      contextTier: 2,
      contextLimit: 100,
      contextBudget: {
        strategy: 'budget', totalTokens: 1000, systemTokens: 100, historyTokens: 200,
        memoryTokens: 300, onDemandTokens: 400, historyDropped: 2, overBudget: true,
        anchor: { mode: 'recent', reasonCode: 'r1', tokens: 50, extraTokens: 5, droppedExtras: 1, epoch: 3, cold: true },
        coverage: { injected: true, reasonCode: 'ok' }
      }
    };
    assert.deepEqual(contextMeta(promptSession), {
      sys: 10, user: 20, layers: 2, tools: 3, tier: 2, historyLimit: 100,
      strat: 'budget', budgetTok: 1000, sysTok: 100, histTok: 200, memTok: 300, onTok: 400, histDrop: 2, over: true,
      anchor: 'recent', anchorReason: 'r1', anchorTok: 50, extraTok: 5, extraDrop: 1, anchorEpoch: 3,
      anchorCold: true, coverage: 'injected', coverageReason: 'ok'
    });
    assert.equal(contextMeta({}), null);
    assert.deepEqual(contextMeta({ promptAssembly: { layers: [], tools: {} }, contextBudget: { strategy: 'count', coverage: { injected: false } } }), {
      sys: 0, user: 0, layers: 0, strat: 'count', coverage: 'skipped'
    });

    assert.equal(historyChars('abc【已读信息】hello【未读信息】xyz'), 11);
    assert.equal(historyChars('no markers here'), 0);
    assert.equal(historyChars('x【已读信息】tail'), 10);
    assert.equal(historyChars(null), 0);

    assert.deepEqual(llmTokens(null), { known: false, in: 0, cached: 0, out: 0, reasoning: 0 });
    assert.deepEqual(
      llmTokens({ prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 3 }, completion_tokens_details: { reasoning_tokens: 2 } }),
      { known: true, in: 10, cached: 3, out: 5, reasoning: 2 }
    );
    assert.deepEqual(
      llmTokens({ prompt_tokens: 10, completion_tokens: 5, prompt_cache_hit_tokens: 4 }),
      { known: true, in: 10, cached: 4, out: 5, reasoning: 0 }
    );
    assert.deepEqual(
      llmTokens({ prompt_tokens: 10, completion_tokens: 5, cached_tokens: 6 }),
      { known: true, in: 10, cached: 6, out: 5, reasoning: 0 }
    );
    assert.deepEqual(
      llmTokens({ prompt_tokens: '10', completion_tokens: 'not-a-number', prompt_tokens_details: { cached_tokens: -2 } }),
      { known: false, in: 10, cached: 0, out: 0, reasoning: 0 }
    );
    configureTraceConfig({ enabled: false });
  });

  // ── logger ──────────────────────────────────────────────────────────────
  await check('logger formatLogArgument exposes only fixed metadata and error codes', async () => {
    assert.equal(formatLogArgument(new Error('raw')), '[error:operation-failed]');
    const coded = Object.assign(new Error('raw'), { code: 'E_TEST_CODE' });
    assert.equal(formatLogArgument(coded), '[error:E_TEST_CODE]');
    assert.equal(formatLogArgument(Object.assign(new Error('raw'), { code: 'bad code!' })), '[error:operation-failed]');
    assert.equal(formatLogArgument(Object.assign(new Error('raw'), { code: 'a'.repeat(41) })), '[error:operation-failed]');

    const metadata = formatLogArgument({
      stage: 'ingest', status: 'ok', count: 3, enabled: false, operationId: 'op-1',
      secret: '<API_KEY>', apiKey: '<API_KEY>', nested: { a: 1 }, bad: 'has space'
    });
    assert.deepEqual(JSON.parse(metadata), { metadataOnly: true, status: 'ok', stage: 'ingest', operationId: 'op-1', count: 3, enabled: false });
    assert.equal(metadata.includes('<API_KEY>'), false);
    assert.equal(formatLogArgument({ get verdict() { throw new Error('getter'); } }), JSON.stringify({ metadataOnly: true }));
    assert.equal(formatLogArgument({ outcome: 'x'.repeat(161) }), JSON.stringify({ metadataOnly: true }));
    assert.equal(formatLogArgument('plain text'), 'plain text');
    assert.equal(formatLogArgument(42), '42');
    assert.equal(formatLogArgument(null), 'null');
    assert.equal(formatLogArgument(undefined), 'undefined');
    const cyclic = {};
    cyclic.self = cyclic;
    assert.equal(formatLogArgument(cyclic), JSON.stringify({ metadataOnly: true }));
    const hostile = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('boom'); } });
    assert.equal(formatLogArgument(hostile), '[metadata-unavailable]');
  });

  await check('logger levels, memory buffer, listeners and reentrancy guard', async () => {
    const logDir = path.join(root, 'logs-main');
    process.env.AMADEUS_LOG_DIR = logDir;
    delete process.env.AMADEUS_DATA_DIR;
    const previousLevel = logger.getLevel();
    const previousMirror = logger.mirrorConsole;
    logger.mirrorConsole = false;
    try {
      logger.setLevel('debug');
      assert.equal(logger.getLevel(), 'debug');
      logger.setLevel('not-a-level');
      assert.equal(logger.getLevel(), 'debug');

      const seen = [];
      const unsubscribe = logger.onLog((entry) => { seen.push(entry); });
      logger.info('mod-a', 'hello', 1);
      assert.equal(seen.length, 1);
      assert.equal(seen[0].level, 'info');
      assert.equal(seen[0].module, 'mod-a');
      assert.equal(seen[0].text, 'hello 1');
      assert.equal(typeof seen[0].ts, 'number');
      unsubscribe();
      logger.info('mod-a', 'after-unsubscribe');
      assert.equal(seen.length, 1);

      const thrower = logger.onLog(() => { throw new Error('listener'); });
      assert.doesNotThrow(() => logger.warn('mod-b', 'listener throws'));
      thrower();

      let reentrant = 0;
      const guard = logger.onLog((entry) => {
        if (entry.module === 'outer') logger.info('inner', 'must be dropped');
        reentrant++;
      });
      logger.info('outer', 'once');
      guard();
      assert.equal(reentrant, 1);
      assert.equal(logger.recent(50).some((entry) => entry.module === 'inner'), false);

      logger.info('mod-c', 'one');
      logger.info('mod-c', 'two');
      logger.info('mod-c', 'three');
      assert.deepEqual(logger.recent(2).map((entry) => entry.text), ['two', 'three']);
      assert.deepEqual(logger.recent(-1).map((entry) => entry.text), ['three']);
      assert.ok(logger.recent(0).length >= 3);
      assert.equal(logger.recent(10000).length <= 500, true);

      const metaEntry = { stage: 's', secret: '<API_KEY>' };
      logger.error('', 'with-meta', metaEntry);
      const last = logger.recent(1)[0];
      assert.equal(last.module, 'app');
      assert.equal(last.text, `with-meta ${JSON.stringify({ metadataOnly: true, stage: 's' })}`);
      assert.equal(JSON.stringify(logger.memory).includes('<API_KEY>'), false);

      logger.flush();
      const files = fs.readdirSync(logDir).filter((name) => name.endsWith('.log'));
      assert.equal(files.length, 1);
      assert.match(files[0], /^amadeus-runtime-\d{4}-\d{2}-\d{2}\.log$/);
      const content = fs.readFileSync(path.join(logDir, files[0]), 'utf8');
      assert.match(content, /^\d{1,2}:\d{2}:\d{2} \[INFO \] \[mod-a\] hello 1$/m);
      assert.match(content, /^\d{1,2}:\d{2}:\d{2} \[WARN \] \[mod-b\] listener throws$/m);
      assert.match(content, /^\d{1,2}:\d{2}:\d{2} \[INFO \] \[outer\] once$/m);
      assert.match(content, /^\d{1,2}:\d{2}:\d{2} \[ERROR\] \[app\] with-meta /m);
      assert.equal(content.includes('must be dropped'), false);
      assert.equal(content.includes('after-unsubscribe'), true);
      assert.equal(content.includes('<API_KEY>'), false);
    } finally {
      logger.flush();
      logger.setLevel(previousLevel);
      logger.mirrorConsole = previousMirror;
    }
  });

  await check('logger level filter, truncation, data-dir fallback and prune semantics', async () => {
    const rootDir = path.join(root, 'logger-extra');
    const logDir = path.join(rootDir, 'logs');
    process.env.AMADEUS_LOG_DIR = logDir;
    const previousLevel = logger.getLevel();
    const previousMirror = logger.mirrorConsole;
    logger.mirrorConsole = false;
    try {
      logger.setLevel('warn');
      logger.debug('m', 'debug-dropped');
      logger.info('m', 'info-dropped');
      logger.warn('m', 'warn-kept');
      logger.flush();
      const files = fs.readdirSync(logDir).filter((name) => name.endsWith('.log'));
      const content = fs.readFileSync(path.join(logDir, files[0]), 'utf8');
      assert.equal(content.includes('debug-dropped'), false);
      assert.equal(content.includes('info-dropped'), false);
      assert.equal(content.includes('warn-kept'), true);
      // Level filtering only affects disk; memory still records everything.
      assert.equal(logger.recent(10).some((entry) => entry.text === 'debug-dropped'), true);

      logger.setLevel('error');
      logger.error('big', 'x'.repeat(70 * 1024));
      logger.flush();
      const bigContent = fs.readFileSync(path.join(logDir, fs.readdirSync(logDir).find((name) => name.endsWith('.log'))), 'utf8');
      assert.equal(bigContent.includes('…（过长已截断）'), true);
      const lastLine = bigContent.trimEnd().split('\n').at(-1);
      assert.ok(lastLine.length <= 64 * 1024 + '…（过长已截断）'.length + 2);

      // AMADEUS_LOG_DIR unset -> AMADEUS_DATA_DIR/logs, then cwd/data/logs default.
      delete process.env.AMADEUS_LOG_DIR;
      process.env.AMADEUS_DATA_DIR = path.join(rootDir, 'data-root');
      logger.setLevel('info');
      logger.info('m', 'data-dir-fallback');
      logger.flush();
      const fallbackFiles = fs.readdirSync(path.join(rootDir, 'data-root', 'logs'));
      assert.equal(fallbackFiles.some((name) => /^amadeus-runtime-\d{4}-\d{2}-\d{2}\.log$/.test(name)), true);
      assert.equal(fs.readFileSync(path.join(rootDir, 'data-root', 'logs', fallbackFiles[0]), 'utf8').includes('data-dir-fallback'), true);

      // prune removes only stale .log files and leaves fresh/non-log files alone.
      const pruneDir = path.join(rootDir, 'prune');
      fs.mkdirSync(pruneDir, { recursive: true });
      const stale = path.join(pruneDir, 'stale.log');
      const fresh = path.join(pruneDir, 'fresh.log');
      const note = path.join(pruneDir, 'note.txt');
      for (const file of [stale, fresh, note]) fs.writeFileSync(file, 'synthetic');
      const oldTime = new Date(Date.now() - 9 * 86400000);
      fs.utimesSync(stale, oldTime, oldTime);
      fs.utimesSync(note, oldTime, oldTime);
      process.env.AMADEUS_LOG_DIR = pruneDir;
      logger.prune();
      assert.equal(fs.existsSync(stale), false);
      assert.equal(fs.existsSync(fresh), true);
      assert.equal(fs.existsSync(note), true);
      process.env.AMADEUS_LOG_DIR = path.join(rootDir, 'missing-dir');
      assert.doesNotThrow(() => logger.prune());
    } finally {
      logger.flush();
      logger.setLevel(previousLevel);
      logger.mirrorConsole = previousMirror;
    }
  });

  console.log(JSON.stringify({ status: 'PASS', checks }));
} finally {
  configureTrace({});
  configureTraceConfig({ enabled: false });
  restoreEnv();
  fs.rmSync(root, { recursive: true, force: true });
}

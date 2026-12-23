// Phase 03 Agent F — Runtime Integration Tests (VERIFY, independent acceptance).
//
// Runs with plain `node test/runtime-integration.mjs`. Zero external dependencies.
// Every scenario drives the real public modules (Runtime Context, Session manager,
// Prompt assembler, Model Gateway + Mock/OpenAI-compatible provider, Tool registry /
// policy / approval / executor, Trace/Logger ports). Nothing is executed against a
// real remote model, QQ/DSH service, production config or real credentials.
// All HTTP traffic goes to a temporary 127.0.0.1 stub that the test closes itself.
//
// Sensitive-looking literals are assembled from fragments at runtime so that the
// public-tree self-check never sees scanner-shaped credential literals in source.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRuntimeContext, runStateOf, runContextOf } from '../src/runtime/index.js';
import { createSessionManager } from '../src/runtime/session/index.js';
import {
  createModelGateway, createMockProvider, createOpenAICompatibleProvider
} from '../src/runtime/gateway/index.js';
import {
  createToolRegistry, createToolPolicy, createApprovalPort, createToolExecutor, createExampleToolset
} from '../src/runtime/tools/index.js';
import { createPromptAssembler } from '../src/runtime/prompt/index.js';

const testFile = fileURLToPath(import.meta.url);
const publicRoot = path.resolve(path.dirname(testFile), '..');
void publicRoot;
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-f03-integration-'));
const BASE_TIME = 1800000000000;

// Synthetic values (never real): built from fragments so the scanner does not match them.
const joinParts = (...parts) => parts.join('-');
const SYNTH = Object.freeze({
  credential: joinParts('synth', 'cred', 'f03', '7d2a9c41'),
  userMarker: joinParts('user', 'body', 'marker', 'f03', 'alcove'),
  promptMarker: joinParts('prompt', 'marker', 'f03', 'beacon'),
  argMarker: joinParts('arg', 'sensitive', 'f03', 'cobalt'),
  vaultPath: ['C:', 'synthetic', 'vault', 'f03', 'notes.txt'].join(path.sep)
});

const runtimes = [];
const stubStates = [];
let checks = 0;

async function check(name, fn) {
  await fn();
  checks += 1;
  console.log('PASS', name);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function rejects(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected promise rejection');
}

function deferred() {
  let resolve;
  let rejectLater;
  const promise = new Promise((res, rej) => { resolve = res; rejectLater = rej; });
  return { promise, resolve, reject: rejectLater };
}

function makeRuntime(name, options = {}) {
  const dataDir = path.join(tmpRoot, name, 'data');
  const logDir = path.join(tmpRoot, name, 'logs');
  const config = {
    dataDir,
    logDir,
    provider: options.provider ?? 'mock',
    model: options.model ?? 'mock-model',
    ...(options.config ?? {}),
    trace: { enabled: true, sampleRate: 1, maxSpans: 128, failOpen: true, ...(options.traceConfig ?? {}) }
  };
  const runtime = createRuntimeContext({
    env: options.env ?? {},
    config,
    ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {})
  });
  runtimes.push(runtime);
  return runtime;
}

// L1–L4 trusted runtime layers; L5 is optionally added by the caller.
function baseLayers() {
  return [
    { layer: 'L1', source: 'runtime', trust: 'trusted', content: '你是一个通用集成测试助手。' },
    { layer: 'L2', source: 'runtime', trust: 'trusted', content: '遵守工具权限与审批约束。' },
    { layer: 'L3', source: 'runtime', trust: 'trusted', content: '仅在需要时调用暴露的工具。' },
    { layer: 'L4', source: 'runtime', trust: 'trusted', content: '回答保持简洁。' }
  ];
}

function assistantToolMessage(response) {
  return {
    role: 'assistant',
    content: response.content ?? '',
    toolCalls: response.toolCalls.map((call) => ({ id: call.id, name: call.name, arguments: call.arguments }))
  };
}

function toolHistoryMessage(call, result) {
  const content = typeof result.content === 'string'
    ? result.content
    : JSON.stringify({ ok: result.ok, status: result.status, error: result.error ?? null });
  return { role: 'tool', toolCallId: call.id, name: call.name, content };
}

function readTraceRecords(runtime) {
  const dir = runtime.paths.traces;
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.jsonl')) continue;
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { /* skip malformed line */ }
    }
  }
  return out;
}

function snapshotDir(dir) {
  if (!dir || !fs.existsSync(dir)) return '';
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    try {
      if (fs.statSync(full).isFile()) out.push({ name, content: fs.readFileSync(full, 'utf8') });
    } catch { /* ignore */ }
  }
  return JSON.stringify(out);
}

// Asserts that none of the forbidden synthetic markers appears in text without
// echoing the marker values in the failure message.
function assertClean(label, text, forbidden) {
  const serialized = typeof text === 'string' ? text : String(text);
  for (const item of forbidden) {
    if (serialized.includes(item)) {
      throw new Error(`synthetic marker leaked in ${label} (${item.length} chars)`);
    }
  }
}

async function withTimerTracking(fn) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const active = new Map();
  globalThis.setTimeout = function patchedSetTimeout(callback, ms, ...args) {
    let handle;
    handle = realSetTimeout(() => {
      active.delete(handle);
      if (typeof callback === 'function') callback(...args);
    }, ms);
    // Keep instrumentation timers referenced so a test waiting on a timer-driven
    // timeout is never silently exited by its own unref() call.
    try { handle.unref = () => handle; } catch { /* ignore */ }
    active.set(handle, ms);
    return handle;
  };
  globalThis.clearTimeout = function patchedClearTimeout(handle) {
    active.delete(handle);
    return realClearTimeout(handle);
  };
  try {
    return await fn(active);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
}

async function captureProcessOutput(fn) {
  const chunks = [];
  const originalOut = process.stdout.write;
  const originalErr = process.stderr.write;
  process.stdout.write = function patchedOut(chunk) { chunks.push(String(chunk)); return true; };
  process.stderr.write = function patchedErr(chunk) { chunks.push(String(chunk)); return true; };
  try {
    const result = await fn();
    return { result, text: chunks.join('') };
  } finally {
    process.stdout.write = originalOut;
    process.stderr.write = originalErr;
  }
}

// ---------------------------------------------------------------------------
// 6 helper: local HTTP stub (127.0.0.1, ephemeral port, closed explicitly).
// ---------------------------------------------------------------------------
async function startStub() {
  const state = {
    requests: [],
    mode: 'normal',
    server: null,
    baseUrl: null,
    async closeServer() {
      if (!state.server) return;
      try { state.server.closeAllConnections?.(); } catch { /* ignore */ }
      const server = state.server;
      state.server = null;
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };
  state.server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { body = null; }
      state.requests.push({ method: req.method, url: req.url, headers: req.headers, raw, body });
      const sendJson = (status, payload) => {
        const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
        res.writeHead(status, {
          'content-type': 'application/json',
          'x-request-id': `stub-req-${state.requests.length}`
        });
        res.end(text);
      };
      if (state.mode === 'error401') {
        sendJson(401, { error: { message: `denied ${SYNTH.promptMarker} ${SYNTH.credential}`, code: 'authentication_error', type: 'invalid_request_error' } });
        return;
      }
      if (state.mode === 'error500') {
        sendJson(500, { error: { message: `boom ${SYNTH.promptMarker} ${SYNTH.credential} ${SYNTH.argMarker}`, code: 'server_error' } });
        return;
      }
      if (state.mode === 'error429') {
        sendJson(429, { error: { message: `slow down ${SYNTH.promptMarker}`, code: 'rate_limit_error' } });
        return;
      }
      if (state.mode === 'malformed') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(`this-is-not-json ${SYNTH.promptMarker}`);
        return;
      }
      const hasToolResult = Array.isArray(body?.messages) && body.messages.some((m) => m.role === 'tool');
      if (hasToolResult) {
        sendJson(200, {
          id: 'stub-resp-2',
          model: body?.model ?? 'stub-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'stub final answer' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 21, completion_tokens: 4, total_tokens: 25 }
        });
        return;
      }
      sendJson(200, {
        id: 'stub-resp-1',
        model: body?.model ?? 'stub-model',
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'stub-call-1',
              type: 'function',
              function: { name: 'search_documents', arguments: JSON.stringify({ query: 'registry policy', limit: 2 }) }
            }]
          },
          finish_reason: 'tool_calls'
        }],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }
      });
    });
  });
  await new Promise((resolve, reject) => {
    state.server.once('error', reject);
    state.server.listen(0, '127.0.0.1', () => {
      state.baseUrl = `http://127.0.0.1:${state.server.address().port}`;
      resolve();
    });
  });
  stubStates.push(state);
  return state;
}

// ---------------------------------------------------------------------------
// 1. Normal tool-calling chain across Runtime → Session → Prompt → Gateway →
//    Tool executor → Session → Prompt → Gateway → RunControl → Trace → close.
// ---------------------------------------------------------------------------
async function checkNormalToolChain() {
  const toolset = createExampleToolset({ now: () => BASE_TIME });
  const registry = createToolRegistry();
  toolset.register(registry, { trusted: true });
  const runtime = makeRuntime('normal');
  const executor = createToolExecutor({ registry, policy: createToolPolicy(), runtime });
  const gateway = createModelGateway({ runtime, providers: [createMockProvider({ id: 'mock' })], defaultProvider: 'mock' });
  const manager = createSessionManager({ runtime });
  const session = manager.createSession({ id: 'session-normal' });
  const control = session.createRun({ runId: 'run-normal', model: 'mock-model' });
  control.start();
  session.appendMessage({ role: 'user', content: 'registry policy' });

  const assembler = createPromptAssembler({ model: 'mock-model', providerId: 'mock' });
  const tools = registry.projectModelDefinitions({ allow: ['search_documents'] });
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'search_documents');
  assert.equal('handler' in tools[0], false);

  const assembled1 = assembler.assemble({ session, layers: baseLayers(), tools, sessionId: session.id });
  assert.deepEqual(assembled1.layers.map((layer) => layer.id), ['identity', 'safety', 'tools', 'personal', 'dynamic']);
  assert.equal(assembled1.layers.filter((layer) => layer.hidden !== true).length, 4);
  assert.equal(assembled1.layers[4].hidden, true);
  assert.deepEqual(assembled1.messages.map((message) => message.role), ['system', 'user']);
  assert.equal(assembled1.messages[1].content, 'registry policy');
  assert.equal(assembled1.diagnostics.tools.names[0], 'search_documents');
  const request1 = assembler.buildRequest({ assembled: assembled1, model: 'mock-model', providerId: 'mock', toolChoice: 'auto' });

  control.markWaiting();
  const response1 = await gateway.complete(request1, { run: control.run });
  control.markRunning();
  assert.equal(response1.mock, true);
  assert.equal(response1.stopReason, 'tool_calls');
  assert.equal(response1.toolCalls.length, 1);
  const call = response1.toolCalls[0];
  assert.equal(call.name, 'search_documents');
  assert.equal(call.id, 'mock-call-1-1');
  assert.equal(call.arguments.query, 'registry policy');

  session.appendMessage(assistantToolMessage(response1));
  control.markWaiting();
  const toolResult = await executor.execute(call, { run: control.run });
  control.markRunning();
  assert.equal(toolResult.ok, true);
  assert.equal(toolResult.status, 'completed');
  assert.equal(toolResult.attempts, 1);
  assert.equal(toolResult.invocationId, 'inv-2');
  assert.equal(toolset.handlerCalls.search_documents, 1);
  assert.equal(toolset.handlerCalls.calculate, 0);
  assert.ok(toolResult.content.includes('doc-1'), 'tool result should include the synthetic document id');
  session.appendMessage(toolHistoryMessage(call, toolResult));

  const assembled2 = assembler.assemble({ session, layers: baseLayers(), tools, sessionId: session.id });
  assert.deepEqual(assembled2.messages.map((message) => message.role), ['system', 'user', 'assistant', 'tool']);
  const request2 = assembler.buildRequest({ assembled: assembled2, model: 'mock-model', providerId: 'mock' });
  control.markWaiting();
  const response2 = await gateway.complete(request2, { run: control.run });
  control.markRunning();
  assert.equal(response2.toolCalls.length, 0);
  assert.ok(response2.content.includes('mock: tool results ->'), 'final answer should consume tool results');
  assert.ok(response2.content.includes('search_documents(mock-call-1-1)=ok'), 'final answer should reference the paired tool call');
  assert.ok(response2.content.includes('doc-1'), 'final answer should derive from the actual tool result');
  session.appendMessage({ role: 'assistant', content: response2.content });

  const history = session.getHistory({ limit: 50 });
  assert.deepEqual(history.map((message) => message.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(history[1].toolCalls[0].id, history[2].toolCallId);
  assert.equal(history[2].toolCallId, call.id);
  assert.equal(history[2].name, call.name);
  assert.equal(history[3].content, response2.content);

  const terminal = control.finish('succeeded');
  assert.equal(terminal.status, 'SUCCEEDED');
  assert.equal(terminal.traceStatus, 'ok');
  assert.equal(terminal.errorCode, null);
  assert.equal(session.activeRun, null);
  assert.equal(control.terminal, true);

  const closed = await runtime.close();
  assert.equal(closed.ok, true);
  const runs = await runtime.trace.readRuns({ runId: 'run-normal' });
  assert.equal(runs.length, 1);
  const traceRun = runs[0];
  assert.equal(traceRun.status, 'ok');
  assert.equal(traceRun.sessionId, 'session-normal');
  assert.equal(traceRun.model, 'mock-model');
  const llmSpans = traceRun.spans.filter((span) => span.stage === 'LLM');
  const toolSpans = traceRun.spans.filter((span) => span.stage === 'Tool');
  const totalSpans = traceRun.spans.filter((span) => span.stage === 'Total');
  assert.equal(llmSpans.length, 2);
  assert.equal(toolSpans.length, 1);
  assert.equal(totalSpans.length, 1);
  for (const span of llmSpans) {
    assert.equal(span.ok, true);
    assert.equal(span.provider, 'mock');
    assert.equal(span.model, 'mock-model');
    assert.equal(span.errorCode, undefined);
    assert.equal(typeof span.invocationId, 'string');
  }
  assert.deepEqual(llmSpans.map((span) => span.invocationId), ['inv-1', 'inv-3']);
  assert.equal(toolSpans[0].tool, 'search_documents');
  assert.equal(toolSpans[0].ok, true);
  assert.equal(toolSpans[0].blocked, false);
  assert.equal(toolSpans[0].outcome, 'completed');
  assert.equal(toolSpans[0].exec, 1);
  assert.equal(toolSpans[0].reason, 'DEFAULT_READ_ONLY_ALLOW');
  // The Tool span carries the string call id through the whitelisted `callId`
  // field; the legacy numeric `call` field stays absent for tool-call ids.
  assert.equal(toolSpans[0].callId, call.id);
  assert.equal(toolSpans[0].call, undefined);
  assert.equal(totalSpans[0].status, 'ok');
  assert.equal(totalSpans[0].calls, 2);
  assert.equal(totalSpans[0].tools, 1);
  assert.equal(traceRun.counts.calls, 2);
  assert.equal(traceRun.counts.tools, 1);
  assert.equal(readTraceRecords(runtime).filter((record) => record.runId === 'run-normal').length, 1);
  assert.equal(toolset.handlerCalls.search_documents, 1);
  assert.equal(runStateOf(control.run).finished, true);
  assert.equal(runStateOf(control.run).invocations.size, 0);
}

// ---------------------------------------------------------------------------
// 2. Permission denial chain: model asks for an unauthorized tool, policy denies.
// ---------------------------------------------------------------------------
async function checkPermissionDeniedChain() {
  const toolset = createExampleToolset({ now: () => BASE_TIME });
  const registry = createToolRegistry();
  toolset.register(registry, { trusted: true });
  const runtime = makeRuntime('deny');
  const executor = createToolExecutor({ registry, policy: createToolPolicy(), runtime });
  const gateway = createModelGateway({ runtime, providers: [createMockProvider({ id: 'mock' })], defaultProvider: 'mock' });
  const manager = createSessionManager({ runtime });
  const session = manager.createSession({ id: 'session-deny' });
  const control = session.createRun({ runId: 'run-deny', model: 'mock-model' });
  control.start();
  session.appendMessage({ role: 'user', content: 'create_task synthetic denied task' });

  const assembler = createPromptAssembler({ model: 'mock-model', providerId: 'mock' });
  const tools = registry.projectModelDefinitions({ allow: ['create_task'] });
  const assembled = assembler.assemble({ session, layers: baseLayers(), tools, sessionId: session.id });
  const request = assembler.buildRequest({ assembled, model: 'mock-model', providerId: 'mock' });
  const response = await gateway.complete(request, { run: control.run });
  assert.equal(response.toolCalls.length, 1);
  const call = response.toolCalls[0];
  assert.equal(call.name, 'create_task');
  session.appendMessage(assistantToolMessage(response));

  const result = await executor.execute(call, { run: control.run });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'denied');
  assert.equal(result.tool, 'create_task');
  assert.equal(result.callId, call.id);
  assert.equal(result.attempts, 0);
  assert.equal(result.error.code, 'HIGH_RISK_DEFAULT_DENY');
  assert.equal(result.policy.decision, 'DENY');
  assert.equal(result.policy.code, 'HIGH_RISK_DEFAULT_DENY');
  assert.equal(result.sideEffect, 'NON_IDEMPOTENT_WRITE');
  assert.equal(result.invocationId, undefined);
  assert.equal(toolset.handlerCalls.create_task, 0);
  assert.equal(toolset.taskCount(), 0);
  session.appendMessage(toolHistoryMessage(call, result));

  const denyExecutor = createToolExecutor({ registry, policy: createToolPolicy({ deny: ['search_documents'] }), runtime });
  const deniedRead = await denyExecutor.execute(
    { id: 'deny-read-1', name: 'search_documents', arguments: { query: 'registry' } },
    { run: control.run }
  );
  assert.equal(deniedRead.status, 'denied');
  assert.equal(deniedRead.error.code, 'POLICY_DENY_LIST');
  assert.equal(deniedRead.attempts, 0);
  assert.equal(deniedRead.invocationId, undefined);
  assert.equal(toolset.handlerCalls.search_documents, 0);
  assert.equal(control.status, 'RUNNING');

  const final = control.finish('succeeded');
  assert.equal(final.status, 'SUCCEEDED');
  assert.equal(final.traceStatus, 'ok');
  await runtime.close();
  const runs = await runtime.trace.readRuns({ runId: 'run-deny' });
  assert.equal(runs.length, 1);
  const traceRun = runs[0];
  assert.equal(traceRun.status, 'ok');
  const toolSpans = traceRun.spans.filter((span) => span.stage === 'Tool');
  assert.equal(toolSpans.length, 2);
  assert.equal(toolSpans[0].tool, 'create_task');
  assert.equal(toolSpans[0].blocked, true);
  assert.equal(toolSpans[0].ok, false);
  assert.equal(toolSpans[0].outcome, 'denied');
  assert.equal(toolSpans[0].reason, 'HIGH_RISK_DEFAULT_DENY');
  assert.equal(toolSpans[0].exec, 0);
  assert.equal(toolSpans[0].error, 'operation-failed');
  assert.equal(toolSpans[0].callId, call.id);
  assert.equal(toolSpans[1].tool, 'search_documents');
  assert.equal(toolSpans[1].reason, 'POLICY_DENY_LIST');
  assert.equal(toolSpans[1].blocked, true);
  assert.equal(toolSpans[1].callId, 'deny-read-1');
  assert.equal(traceRun.counts.tools, 2);
  assert.equal(traceRun.counts.calls, 1);
  assert.equal(toolset.taskCount(), 0);
}

// ---------------------------------------------------------------------------
// 3. Approval chain for create_task: unavailable / denied / approved / one-time /
//    binding mismatches.
// ---------------------------------------------------------------------------
async function checkApprovalChain() {
  const toolset = createExampleToolset({ now: () => BASE_TIME });
  const registry = createToolRegistry();
  toolset.register(registry, { trusted: true });
  const runtime = makeRuntime('approval');
  const policy = createToolPolicy({ allow: ['create_task'] });

  const approvalRequests = [];
  const approvePort = createApprovalPort({
    decide(request) {
      approvalRequests.push(request);
      return {
        approved: true,
        approvalId: 'approval-f03-once',
        callId: request.callId,
        tool: request.tool,
        runId: request.runId,
        sessionId: request.sessionId,
        argsHash: request.argsHash
      };
    }
  });
  const deniedRequests = [];
  const denyPort = createApprovalPort({ decide(request) { deniedRequests.push(request); return false; } });
  let mismatchField = null;
  const mismatchPort = createApprovalPort({
    decide() {
      const field = mismatchField;
      const out = { approved: true, approvalId: `approval-mismatch-${field}` };
      out[field] = field === 'argsHash' ? 'mismatched-args-hash' : `mismatched-${field}`;
      return out;
    }
  });

  const execNoApproval = createToolExecutor({ registry, policy, runtime });
  const execDeny = createToolExecutor({ registry, policy, approval: denyPort, runtime });
  const execApprove = createToolExecutor({ registry, policy, approval: approvePort, runtime });
  const execMismatch = createToolExecutor({ registry, policy, approval: mismatchPort, runtime });

  const gateway = createModelGateway({ runtime, providers: [createMockProvider({ id: 'mock' })], defaultProvider: 'mock' });
  const manager = createSessionManager({ runtime });
  const session = manager.createSession({ id: 'session-approval' });
  const control = session.createRun({ runId: 'run-approval', model: 'mock-model' });
  control.start();
  session.appendMessage({ role: 'user', content: 'create_task approval chain task' });

  const assembler = createPromptAssembler({ model: 'mock-model', providerId: 'mock' });
  const tools = registry.projectModelDefinitions({ allow: ['create_task'] });
  const assembled1 = assembler.assemble({ session, layers: baseLayers(), tools, sessionId: session.id });
  const request1 = assembler.buildRequest({ assembled: assembled1, model: 'mock-model', providerId: 'mock' });
  const response1 = await gateway.complete(request1, { run: control.run });
  assert.equal(response1.toolCalls.length, 1);
  const call = response1.toolCalls[0];
  assert.equal(call.name, 'create_task');
  session.appendMessage(assistantToolMessage(response1));

  // No approval implementation: fail closed, never auto-approve.
  const noApproval = await execNoApproval.execute(call, { run: control.run });
  assert.equal(noApproval.status, 'approval_required');
  assert.equal(noApproval.error.code, 'TOOL_APPROVAL_UNAVAILABLE');
  assert.equal(noApproval.attempts, 0);
  assert.equal(toolset.handlerCalls.create_task, 0);
  assert.equal(toolset.taskCount(), 0);

  // Explicit denial: no execution.
  const denied = await execDeny.execute(call, { run: control.run });
  assert.equal(denied.status, 'approval_required');
  assert.equal(denied.error.code, 'TOOL_APPROVAL_DENIED');
  assert.equal(denied.attempts, 0);
  assert.equal(deniedRequests.length, 1);
  assert.equal(toolset.handlerCalls.create_task, 0);
  assert.equal(toolset.taskCount(), 0);

  // Bound approval: executes exactly once.
  const approved = await execApprove.execute(call, { run: control.run });
  assert.equal(approved.ok, true);
  assert.equal(approved.status, 'completed');
  assert.equal(approved.attempts, 1);
  assert.equal(approved.error, undefined);
  assert.equal(toolset.handlerCalls.create_task, 1);
  assert.equal(toolset.taskCount(), 1);
  const approvedPayload = JSON.parse(approved.content);
  assert.equal(approvedPayload.task.title, call.arguments.title);
  assert.equal(approvalRequests.length, 1);
  const approvalRequest = approvalRequests[0];
  assert.equal(approvalRequest.callId, call.id);
  assert.equal(approvalRequest.tool, 'create_task');
  assert.deepEqual(approvalRequest.args, call.arguments);
  assert.equal(approvalRequest.runId, control.runId);
  assert.equal(approvalRequest.sessionId, session.id);
  assert.equal(approvalRequest.sideEffect, 'NON_IDEMPOTENT_WRITE');
  assert.equal(approvalRequest.policy.decision, 'REQUIRE_APPROVAL');
  assert.match(approvalRequest.argsHash, /^[0-9a-f]{64}$/);
  assert.equal(Object.isFrozen(approvalRequest), true);

  // Same one-time approval token cannot be consumed by another call.
  const reuseCall = { id: 'approval-reuse-2', name: 'create_task', arguments: { title: 'reused approval must fail' } };
  const reused = await execApprove.execute(reuseCall, { run: control.run });
  assert.equal(reused.status, 'approval_required');
  assert.equal(reused.error.code, 'TOOL_APPROVAL_REUSED');
  assert.equal(reused.attempts, 0);
  assert.equal(toolset.taskCount(), 1);
  assert.equal(toolset.handlerCalls.create_task, 1);
  assert.equal(approvalRequests.length, 2, 'approval port must be asked again per call');

  // Binding mismatches on callId / argsHash / runId never execute.
  for (const field of ['callId', 'argsHash', 'runId']) {
    mismatchField = field;
    const mismatchCall = { id: `mismatch-call-${field}`, name: 'create_task', arguments: { title: `mismatch ${field}` } };
    const mismatched = await execMismatch.execute(mismatchCall, { run: control.run });
    assert.equal(mismatched.status, 'approval_required', `mismatch on ${field} must not execute`);
    assert.equal(mismatched.error.code, 'TOOL_APPROVAL_BINDING_MISMATCH');
    assert.equal(mismatched.attempts, 0);
  }
  assert.equal(toolset.taskCount(), 1);
  assert.equal(toolset.handlerCalls.create_task, 1);

  session.appendMessage(toolHistoryMessage(call, approved));
  const assembled2 = assembler.assemble({ session, layers: baseLayers(), tools, sessionId: session.id });
  const request2 = assembler.buildRequest({ assembled: assembled2, model: 'mock-model', providerId: 'mock' });
  const response2 = await gateway.complete(request2, { run: control.run });
  assert.equal(response2.toolCalls.length, 0);
  assert.ok(response2.content.includes('tool results ->'));
  assert.ok(response2.content.includes('task-1'));
  session.appendMessage({ role: 'assistant', content: response2.content });

  const terminal = control.finish('succeeded');
  assert.equal(terminal.status, 'SUCCEEDED');
  await runtime.close();
  const runs = await runtime.trace.readRuns({ runId: 'run-approval' });
  assert.equal(runs.length, 1);
  const traceRun = runs[0];
  assert.equal(traceRun.status, 'ok');
  const toolSpans = traceRun.spans.filter((span) => span.stage === 'Tool');
  assert.equal(toolSpans.length, 7);
  assert.equal(toolSpans.filter((span) => span.outcome === 'completed').length, 1);
  assert.equal(toolSpans.filter((span) => span.outcome === 'completed')[0].exec, 1);
  assert.equal(toolSpans.filter((span) => span.outcome === 'approval_required').length, 6);
  assert.equal(traceRun.spans.filter((span) => span.stage === 'LLM').length, 2);
  assert.equal(traceRun.counts.tools, 7);
  assert.equal(traceRun.counts.calls, 2);
  assert.equal(toolset.taskCount(), 1);
}

// ---------------------------------------------------------------------------
// 4. Non-idempotent write failures: no automatic retry, late/settled results,
//    timeout marks sideEffectUncertain.
// ---------------------------------------------------------------------------
async function checkNonIdempotentWrite() {
  const toolset = createExampleToolset({ now: () => BASE_TIME });
  const registry = createToolRegistry();
  toolset.register(registry, { trusted: true });
  const runtime = makeRuntime('nonidem');
  const policy = createToolPolicy({ allow: ['create_task'] });
  const approval = createApprovalPort({ decide: () => true });
  const executor = createToolExecutor({ registry, policy, approval, runtime });
  const manager = createSessionManager({ runtime });
  const session = manager.createSession({ id: 'session-nonidem' });
  const control = session.createRun({ runId: 'run-nonidem', model: 'mock-model' });
  control.start();
  const baseDef = toolset.definitions.find((definition) => definition.name === 'create_task');
  assert.ok(baseDef);

  // (a) write succeeds, then the handler throws.
  registry.register({
    ...baseDef,
    handler(args, ctx) {
      baseDef.handler(args, ctx);
      throw new Error('synthetic post-write failure');
    }
  }, { trusted: true, replace: true });
  const resultA = await executor.execute(
    { id: 'write-throw-1', name: 'create_task', arguments: { title: 'write then throw' } },
    { run: control.run }
  );
  assert.equal(toolset.taskCount(), 1);
  assert.equal(toolset.handlerCalls.create_task, 1);
  assert.equal(resultA.ok, false);
  assert.equal(resultA.status, 'error');
  assert.equal(resultA.attempts, 1);
  assert.equal(resultA.error.code, 'TOOL_HANDLER_ERROR');
  assert.equal(resultA.error.retryable, false);
  // A handler that throws after starting a non-read-only tool must mark the
  // side effect as uncertain (the write may already have happened), and the raw
  // handler error message must not be copied into the result.
  assert.equal(resultA.error.sideEffectUncertain, true);
  assert.equal(resultA.error.message.includes('synthetic post-write failure'), false);

  // (b) a retryable-looking thrown error is still never auto-retried for a write.
  registry.register({
    ...baseDef,
    handler(args, ctx) {
      baseDef.handler(args, ctx);
      const error = new Error('synthetic retryable-looking write failure');
      error.retryable = true;
      throw error;
    }
  }, { trusted: true, replace: true });
  const resultB = await executor.execute(
    { id: 'write-throw-2', name: 'create_task', arguments: { title: 'write then retryable-looking failure' } },
    { run: control.run }
  );
  assert.equal(toolset.taskCount(), 2);
  assert.equal(toolset.handlerCalls.create_task, 2);
  assert.equal(resultB.status, 'error');
  assert.equal(resultB.attempts, 1);
  assert.equal(resultB.error.retryable, true);
  assert.equal(resultB.error.sideEffectUncertain, true);

  // (c) write succeeds, then a per-call cancel: cancelled result marks uncertainty.
  const cancelGate = deferred();
  const cancelStarted = deferred();
  registry.register({
    ...baseDef,
    handler(args, ctx) {
      baseDef.handler(args, ctx);
      cancelStarted.resolve();
      return cancelGate.promise.then(() => 'late handler result');
    }
  }, { trusted: true, replace: true });
  const callController = new AbortController();
  const pendingCancel = executor.execute(
    { id: 'write-cancel-tool-1', name: 'create_task', arguments: { title: 'write then cancel' } },
    { run: control.run, signal: callController.signal }
  );
  await cancelStarted.promise;
  callController.abort('user cancelled tool');
  const resultC = await pendingCancel;
  assert.equal(resultC.status, 'cancelled');
  assert.equal(resultC.attempts, 1);
  assert.equal(resultC.error.code, 'TOOL_CANCELLED');
  assert.equal(resultC.error.sideEffectUncertain, true);
  assert.equal(toolset.taskCount(), 3);
  assert.equal(toolset.handlerCalls.create_task, 3);
  cancelGate.resolve();
  await sleep(10);
  assert.equal(toolset.taskCount(), 3, 'cancelled write must not be re-run');
  assert.equal(executor.stats.active, 0, 'late handler settlement must release the slot');

  // (d) write succeeds, then the handler never settles: timeout marks uncertainty.
  let hangStarted;
  const hangStartedPromise = new Promise((resolve) => { hangStarted = resolve; });
  registry.register({
    ...baseDef,
    timeoutMs: 25,
    handler(args, ctx) {
      baseDef.handler(args, ctx);
      hangStarted();
      return new Promise(() => {});
    }
  }, { trusted: true, replace: true });
  const resultD = await withTimerTracking(async (active) => {
    const pending = executor.execute(
      { id: 'write-hang-1', name: 'create_task', arguments: { title: 'write then hang' } },
      { run: control.run }
    );
    await hangStartedPromise;
    const result = await pending;
    assert.equal(active.size, 0, 'executor timeout timer must be cleared');
    return result;
  });
  assert.equal(toolset.taskCount(), 4);
  assert.equal(toolset.handlerCalls.create_task, 4);
  assert.equal(resultD.status, 'timeout');
  assert.equal(resultD.attempts, 1);
  assert.equal(resultD.error.code, 'TOOL_TIMEOUT');
  assert.equal(resultD.error.sideEffectUncertain, true);
  // Documented PARTIAL: a never-settling handler keeps its semaphore slot/lock
  // until the promise settles; the executor does not force-terminate it.
  assert.equal(executor.stats.active, 1);

  const terminal = control.finish('succeeded');
  assert.equal(terminal.status, 'SUCCEEDED');
  await runtime.close();
  const runs = await runtime.trace.readRuns({ runId: 'run-nonidem' });
  assert.equal(runs.length, 1);
  const toolSpans = runs[0].spans.filter((span) => span.stage === 'Tool');
  assert.equal(toolSpans.length, 4);
  assert.deepEqual(toolSpans.map((span) => span.outcome), ['error', 'error', 'cancelled', 'timeout']);
  assert.deepEqual(toolSpans.map((span) => span.exec), [1, 1, 1, 1]);
  assert.deepEqual(toolSpans.map((span) => span.callId), ['write-throw-1', 'write-throw-2', 'write-cancel-tool-1', 'write-hang-1']);
  assert.equal(toolSpans.every((span) => span.call === undefined), true);
  assert.equal(toolSpans.every((span) => span.ok === false), true);
  assert.equal(toolSpans[2].error, 'operation-failed');
  assert.equal(toolSpans[3].error, 'operation-failed');
}

// ---------------------------------------------------------------------------
// 5.1 Invocation-scope cancellation.
// ---------------------------------------------------------------------------
async function checkInvocationScopes() {
  const runtime = makeRuntime('inv-scope');
  const manager = createSessionManager({ runtime });
  const session = manager.createSession({ id: 'session-inv' });
  const control = session.createRun({ runId: 'run-inv', model: 'mock-model' });
  control.start();
  const inv1 = control.invoke({});
  const inv2 = control.invoke({});
  assert.equal(inv1.id, 'inv-1');
  assert.equal(inv2.id, 'inv-2');
  assert.equal(runContextOf(inv1.context), control.run);
  assert.equal(runStateOf(inv1.context), runStateOf(control.run));

  inv1.context.abort('stop-one');
  assert.equal(inv1.signal.aborted, true);
  assert.equal(inv2.signal.aborted, false);
  assert.equal(control.run.runSignal.aborted, false);
  assert.equal(control.status, 'RUNNING');
  assert.equal(runStateOf(control.run).finished, false);

  inv2.dispose();
  assert.equal(inv2.signal.aborted, true);
  assert.equal(control.run.runSignal.aborted, false);

  const inv3 = control.invoke({});
  const inv4 = control.invoke({});
  control.abort('run-level-abort');
  assert.equal(inv3.signal.aborted, true);
  assert.equal(inv4.signal.aborted, true);
  assert.equal(control.status, 'RUNNING', 'run.abort must not write a terminal state');
  assert.equal(control.terminal, false);

  const cancelled = control.cancel('final cancel');
  assert.equal(cancelled.status, 'CANCELLED');
  assert.equal(cancelled.traceStatus, 'cancelled');
  assert.equal(runStateOf(control.run).invocations.size, 0);

  const control2 = session.createRun({ runId: 'run-inv-2', model: 'mock-model' });
  control2.start();
  const inv5 = control2.invoke({});
  const terminal2 = control2.finish('succeeded');
  assert.equal(terminal2.status, 'SUCCEEDED');
  assert.equal(inv5.signal.aborted, true);
  assert.equal(runStateOf(control2.run).invocations.size, 0);

  await runtime.close();
  const runs = await runtime.trace.readRuns();
  assert.equal(runs.find((run) => run.runId === 'run-inv').status, 'cancelled');
  assert.equal(runs.find((run) => run.runId === 'run-inv-2').status, 'ok');
}

// ---------------------------------------------------------------------------
// 5.2 Tool cancellation (run-level and per-call) with late handler results.
// ---------------------------------------------------------------------------
async function checkToolCancellation() {
  const toolset = createExampleToolset({ now: () => BASE_TIME });
  const registry = createToolRegistry();
  toolset.register(registry, { trusted: true });
  const runtime = makeRuntime('tool-cancel');
  const policy = createToolPolicy({ allow: ['create_task'] });
  const approval = createApprovalPort({ decide: () => true });
  const executor = createToolExecutor({ registry, policy, approval, runtime });
  const manager = createSessionManager({ runtime });
  const session = manager.createSession({ id: 'session-tool-cancel' });
  const baseDef = toolset.definitions.find((definition) => definition.name === 'create_task');

  // Run-level cancel while a write is in flight.
  const gate1 = deferred();
  const started1 = deferred();
  registry.register({
    ...baseDef,
    handler(args, ctx) {
      baseDef.handler(args, ctx);
      started1.resolve();
      return gate1.promise.then(() => 'late write result');
    }
  }, { trusted: true, replace: true });
  const control = session.createRun({ runId: 'run-tool-cancel', model: 'mock-model' });
  control.start();
  const pending1 = executor.execute(
    { id: 'write-run-cancel-1', name: 'create_task', arguments: { title: 'cancelled with run' } },
    { run: control.run }
  );
  await started1.promise;
  const cancelled = control.cancel('run cancelled mid-write');
  assert.equal(cancelled.status, 'CANCELLED');
  const result1 = await pending1;
  assert.equal(result1.status, 'cancelled');
  assert.equal(result1.attempts, 1);
  assert.equal(result1.error.code, 'TOOL_CANCELLED');
  assert.equal(result1.error.sideEffectUncertain, true);
  assert.equal(toolset.taskCount(), 1);
  assert.equal(toolset.handlerCalls.create_task, 1);
  gate1.resolve();
  await sleep(10);
  assert.equal(control.status, 'CANCELLED');
  assert.equal(control.terminal, true);
  assert.equal(toolset.taskCount(), 1);
  const lateFinish = control.finish('succeeded');
  assert.equal(lateFinish.status, 'CANCELLED');
  assert.equal(control.diagnostics.lateFinishCount, 1);

  // Per-call cancel: Run stays RUNNING and trace records the cancelled tool span.
  const gate2 = deferred();
  const started2 = deferred();
  registry.register({
    ...baseDef,
    handler(args, ctx) {
      baseDef.handler(args, ctx);
      started2.resolve();
      return gate2.promise.then(() => 'late write result 2');
    }
  }, { trusted: true, replace: true });
  const control2 = session.createRun({ runId: 'run-tool-cancel-2', model: 'mock-model' });
  control2.start();
  const callController = new AbortController();
  const pending2 = executor.execute(
    { id: 'write-call-cancel-2', name: 'create_task', arguments: { title: 'cancelled with call' } },
    { run: control2.run, signal: callController.signal }
  );
  await started2.promise;
  callController.abort('call cancelled');
  const result2 = await pending2;
  assert.equal(result2.status, 'cancelled');
  assert.equal(result2.error.sideEffectUncertain, true);
  assert.equal(control2.status, 'RUNNING');
  assert.equal(control2.run.runSignal.aborted, false);
  gate2.resolve();
  await sleep(10);
  assert.equal(control2.status, 'RUNNING');
  assert.equal(toolset.taskCount(), 2);
  assert.equal(toolset.handlerCalls.create_task, 2);
  const terminal2 = control2.finish('succeeded');
  assert.equal(terminal2.status, 'SUCCEEDED');

  // Late handler failure after a per-call cancel: ignored, no unhandled
  // rejection, Run untouched, resources released once the promise settles.
  const gate3 = deferred();
  const started3 = deferred();
  registry.register({
    ...baseDef,
    handler(args, ctx) {
      baseDef.handler(args, ctx);
      started3.resolve();
      return gate3.promise;
    }
  }, { trusted: true, replace: true });
  const control3 = session.createRun({ runId: 'run-tool-cancel-3', model: 'mock-model' });
  control3.start();
  const callController3 = new AbortController();
  const pending3 = executor.execute(
    { id: 'write-call-cancel-3', name: 'create_task', arguments: { title: 'late failure after cancel' } },
    { run: control3.run, signal: callController3.signal }
  );
  await started3.promise;
  callController3.abort('call cancelled before late failure');
  const result3 = await pending3;
  assert.equal(result3.status, 'cancelled');
  gate3.reject(new Error('synthetic late handler failure'));
  await sleep(10);
  assert.equal(control3.status, 'RUNNING');
  assert.equal(toolset.taskCount(), 3);
  assert.equal(toolset.handlerCalls.create_task, 3);
  assert.equal(executor.stats.active, 0);
  const terminal3 = control3.finish('succeeded');
  assert.equal(terminal3.status, 'SUCCEEDED');

  await runtime.close();
  const runs = await runtime.trace.readRuns();
  const run1 = runs.find((run) => run.runId === 'run-tool-cancel');
  const run2 = runs.find((run) => run.runId === 'run-tool-cancel-2');
  const run3 = runs.find((run) => run.runId === 'run-tool-cancel-3');
  assert.equal(run1.status, 'cancelled');
  // The run-level cancel finishes the trace before the tool result returns, so
  // the late tool result is intentionally not recorded in the terminal trace.
  assert.equal(run1.spans.filter((span) => span.stage === 'Tool').length, 0);
  assert.equal(run1.counts.tools, 0);
  assert.equal(run2.status, 'ok');
  const toolSpans2 = run2.spans.filter((span) => span.stage === 'Tool');
  assert.equal(toolSpans2.length, 1);
  assert.equal(toolSpans2[0].outcome, 'cancelled');
  assert.equal(toolSpans2[0].ok, false);
  assert.equal(toolSpans2[0].exec, 1);
  assert.equal(toolSpans2[0].callId, 'write-call-cancel-2');
  assert.equal(run2.counts.tools, 1);
  assert.equal(run2.counts.calls, 0);
  assert.equal(run3.status, 'ok');
  const toolSpans3 = run3.spans.filter((span) => span.stage === 'Tool');
  assert.equal(toolSpans3.length, 1);
  assert.equal(toolSpans3[0].outcome, 'cancelled');
  assert.equal(toolSpans3[0].callId, 'write-call-cancel-3');
}

// ---------------------------------------------------------------------------
// 5.3 Model request cancellation, gateway timeout, invocation timers.
// ---------------------------------------------------------------------------
async function checkModelCancellationAndTimers() {
  const runtime = makeRuntime('model-cancel');
  const provider = createMockProvider({ id: 'mock', delayMs: 60 });
  const gateway = createModelGateway({ runtime, providers: [provider], defaultProvider: 'mock' });
  const manager = createSessionManager({ runtime });
  const session = manager.createSession({ id: 'session-model-cancel' });
  const assembler = createPromptAssembler({ model: 'mock-model', providerId: 'mock' });
  session.appendMessage({ role: 'user', content: 'hello model' });
  const assembled = assembler.assemble({ session, layers: baseLayers(), tools: [], sessionId: session.id });
  const request = assembler.buildRequest({ assembled, model: 'mock-model', providerId: 'mock' });

  // Run-level cancel while the model request is in flight.
  const control = session.createRun({ runId: 'run-model-cancel', model: 'mock-model' });
  control.start();
  const pending = gateway.complete(request, { run: control.run });
  await sleep(10);
  control.cancel('cancel the model request');
  const cancelError = await rejects(pending);
  assert.equal(cancelError.code, 'CANCELLED');
  assert.equal(control.status, 'CANCELLED');
  await sleep(80);
  assert.equal(control.status, 'CANCELLED', 'late provider completion must not change the terminal status');
  assert.equal(control.terminal, true);

  // Gateway timeout: bounded, timer-cleared, does not change the Run, late
  // provider completion does not recover or finish the Run.
  const control2 = session.createRun({ runId: 'run-model-timeout', model: 'mock-model' });
  control2.start();
  const timeoutError = await withTimerTracking(async (active) => {
    const error = await rejects(gateway.complete(request, { run: control2.run, timeoutMs: 20 }));
    assert.equal(active.size, 0, 'gateway timeout timer must be cleared');
    return error;
  });
  assert.equal(timeoutError.code, 'TIMEOUT');
  assert.equal(control2.status, 'RUNNING');
  await sleep(80);
  assert.equal(control2.status, 'RUNNING');
  assert.equal(control2.terminal, false);
  const failed = control2.finish('failed', { error: { code: 'TIMEOUT' } });
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.errorCode, 'TIMEOUT');

  // Invocation timeout/dispose timers are cleared and do not touch the Run.
  const control3 = session.createRun({ runId: 'run-inv-timers', model: 'mock-model' });
  control3.start();
  await withTimerTracking(async (active) => {
    const inv = control3.invoke({ timeoutMs: 5000 });
    inv.dispose();
    assert.equal(inv.signal.aborted, true);
    assert.equal(active.size, 0, 'disposed invocation timer must be cleared');
    const invB = control3.invoke({ timeoutMs: 25 });
    await new Promise((resolve) => {
      if (invB.signal.aborted) resolve();
      else invB.signal.addEventListener('abort', resolve, { once: true });
    });
    assert.equal(invB.signal.aborted, true);
    assert.equal(invB.signal.reason?.code, 'INVOCATION_TIMEOUT');
    assert.equal(active.size, 0);
    assert.equal(control3.status, 'RUNNING');
  });
  const terminal3 = control3.finish('succeeded');
  assert.equal(terminal3.status, 'SUCCEEDED');

  await runtime.close();
  const runs = await runtime.trace.readRuns();
  const run1 = runs.find((run) => run.runId === 'run-model-cancel');
  const run2 = runs.find((run) => run.runId === 'run-model-timeout');
  assert.equal(run1.status, 'cancelled');
  // The run-level cancel finalizes the trace before the in-flight gateway call
  // records its outcome, so the late LLM error span is dropped by design.
  assert.equal(run1.counts.calls, 0);
  assert.equal(run1.spans.filter((span) => span.stage === 'LLM').length, 0);
  assert.equal(run1.spans.filter((span) => span.stage === 'Total')[0].status, 'cancelled');
  assert.equal(run2.status, 'error');
  const llm2 = run2.spans.filter((span) => span.stage === 'LLM');
  assert.equal(llm2.length, 1);
  assert.equal(llm2[0].ok, false);
  assert.equal(llm2[0].errorCode, 'TIMEOUT');
}

// ---------------------------------------------------------------------------
// 5.4 Two parallel Sessions: cancellation isolation and concurrency.
// ---------------------------------------------------------------------------
async function checkParallelSessions() {
  const toolset = createExampleToolset({ now: () => BASE_TIME });
  const registry = createToolRegistry();
  toolset.register(registry, { trusted: true });
  const runtime = makeRuntime('parallel');
  const baseDef = toolset.definitions.find((definition) => definition.name === 'search_documents');
  const gates = { a: deferred(), b: deferred() };
  const starts = { a: deferred(), b: deferred() };
  registry.register({
    ...baseDef,
    async handler(args, ctx) {
      starts[args.query].resolve();
      await gates[args.query].promise;
      return baseDef.handler(args, ctx);
    }
  }, { trusted: true, replace: true });
  const executor = createToolExecutor({ registry, policy: createToolPolicy(), runtime });
  const manager = createSessionManager({ runtime });
  const sessionA = manager.createSession({ id: 'session-par-a' });
  const sessionB = manager.createSession({ id: 'session-par-b' });
  const controlA = sessionA.createRun({ runId: 'run-par-a', model: 'mock-model' });
  const controlB = sessionB.createRun({ runId: 'run-par-b', model: 'mock-model' });
  controlA.start();
  controlB.start();
  sessionA.appendMessage({ role: 'user', content: 'run a' });
  sessionB.appendMessage({ role: 'user', content: 'run b' });

  const pendingA = executor.execute(
    { id: 'par-call-a', name: 'search_documents', arguments: { query: 'a' } },
    { run: controlA.run }
  );
  const pendingB = executor.execute(
    { id: 'par-call-b', name: 'search_documents', arguments: { query: 'b' } },
    { run: controlB.run }
  );
  await Promise.all([starts.a.promise, starts.b.promise]);
  controlA.cancel('cancel session A run');
  const resultA = await pendingA;
  assert.equal(resultA.status, 'cancelled');
  assert.equal(controlA.status, 'CANCELLED');
  assert.equal(controlB.status, 'RUNNING');
  assert.equal(controlB.run.runSignal.aborted, false);
  assert.equal(controlB.terminal, false);
  gates.a.resolve();
  gates.b.resolve();
  const resultB = await pendingB;
  assert.equal(resultB.ok, true);
  assert.equal(resultB.status, 'completed');
  await sleep(10);
  const terminalB = controlB.finish('succeeded');
  assert.equal(terminalB.status, 'SUCCEEDED');
  assert.equal(sessionA.activeRun, null);
  assert.equal(sessionB.activeRun, null);
  assert.equal(toolset.handlerCalls.search_documents, 2);
  assert.equal(sessionA.getHistory({ limit: 10 })[0].content, 'run a');
  assert.equal(sessionB.getHistory({ limit: 10 })[0].content, 'run b');

  await runtime.close();
  const runs = await runtime.trace.readRuns();
  const runA = runs.find((run) => run.runId === 'run-par-a');
  const runB = runs.find((run) => run.runId === 'run-par-b');
  assert.equal(runA.status, 'cancelled');
  assert.equal(runA.sessionId, 'session-par-a');
  assert.equal(runB.status, 'ok');
  assert.equal(runB.sessionId, 'session-par-b');
  assert.equal(runB.counts.tools, 1);
  const toolSpansB = runB.spans.filter((span) => span.stage === 'Tool');
  assert.equal(toolSpansB.length, 1);
  assert.equal(toolSpansB[0].tool, 'search_documents');
  assert.equal(toolSpansB[0].ok, true);
}

// ---------------------------------------------------------------------------
// 5.5 Runtime close during an active Run: cleanup, terminal convergence, and no
//     storage writes after close.
// ---------------------------------------------------------------------------
async function checkRuntimeClose() {
  const toolset = createExampleToolset({ now: () => BASE_TIME });
  const registry = createToolRegistry();
  toolset.register(registry, { trusted: true });
  const runtime = makeRuntime('runtime-close');
  const baseDef = toolset.definitions.find((definition) => definition.name === 'search_documents');
  const gate = deferred();
  const started = deferred();
  registry.register({
    ...baseDef,
    async handler(args, ctx) {
      started.resolve();
      await gate.promise;
      return baseDef.handler(args, ctx);
    }
  }, { trusted: true, replace: true });
  const executor = createToolExecutor({ registry, policy: createToolPolicy(), runtime });
  const manager = createSessionManager({ runtime });
  const session = manager.createSession({ id: 'session-close' });
  const control = session.createRun({ runId: 'run-close', model: 'mock-model' });
  control.start();
  const pending = executor.execute(
    { id: 'close-call-1', name: 'search_documents', arguments: { query: 'close' } },
    { run: control.run }
  );
  await started.promise;

  const closeResult = await runtime.close();
  assert.equal(closeResult.ok, true);
  assert.equal(runtime.closed, true);
  assert.equal(control.status, 'CANCELLED');
  assert.equal(control.terminal, true);
  assert.equal(control.result.runtimeClosed, true);
  assert.equal(control.result.traceRecord, null);
  assert.equal(session.closed, true);
  assert.equal(manager.closed, true);
  assert.equal(runStateOf(control.run).finished, true);
  assert.equal(runStateOf(control.run).invocations.size, 0);
  assert.throws(() => session.createRun({}), (error) => error.code === 'SESSION_CLOSED');
  assert.throws(() => manager.createSession({}), (error) => error.code === 'SESSION_MANAGER_CLOSED');
  assert.throws(() => runtime.createRun({ model: 'mock-model' }), (error) => error.code === 'RUNTIME_CLOSED');
  assert.throws(() => session.appendMessage({ role: 'user', content: 'after close' }), (error) => error.code === 'SESSION_CLOSED');

  const runsBefore = await runtime.trace.readRuns({ runId: 'run-close' });
  assert.equal(runsBefore.length, 1);
  assert.equal(runsBefore[0].status, 'cancelled');
  const traceSnapshot = snapshotDir(runtime.paths.traces);
  const logSnapshot = snapshotDir(runtime.paths.logs);

  gate.resolve();
  const result = await pending;
  assert.equal(result.status, 'cancelled');
  await sleep(15);
  assert.equal(control.status, 'CANCELLED');
  assert.equal(control.finish('succeeded').status, 'CANCELLED');
  assert.equal(control.cancel('late').status, 'CANCELLED');
  assert.equal(snapshotDir(runtime.paths.traces), traceSnapshot, 'no trace writes after close');
  assert.equal(snapshotDir(runtime.paths.logs), logSnapshot, 'no log writes after close');
  const runsAfter = await runtime.trace.readRuns({ runId: 'run-close' });
  assert.equal(runsAfter.length, 1);
  assert.equal(readTraceRecords(runtime).filter((record) => record.runId === 'run-close').length, 1);
}

// ---------------------------------------------------------------------------
// 5.6 Cancel/complete race determinism and idempotent terminal finish.
// ---------------------------------------------------------------------------
async function checkFinishRace() {
  const runtime = makeRuntime('race');
  const manager = createSessionManager({ runtime });
  const session = manager.createSession({ id: 'session-race' });

  const controlA = session.createRun({ runId: 'run-race-a', model: 'mock-model' });
  controlA.start();
  const firstA = controlA.finish('succeeded');
  const secondA = controlA.cancel('late cancel');
  assert.equal(firstA.status, 'SUCCEEDED');
  assert.equal(secondA, firstA);
  assert.equal(controlA.status, 'SUCCEEDED');
  assert.equal(controlA.diagnostics.lateCancelCount, 1);

  const controlB = session.createRun({ runId: 'run-race-b', model: 'mock-model' });
  controlB.start();
  const firstB = controlB.cancel('cancel first');
  const secondB = controlB.finish('succeeded');
  const thirdB = controlB.finish('failed');
  assert.equal(firstB.status, 'CANCELLED');
  assert.equal(secondB, firstB);
  assert.equal(thirdB, firstB);
  assert.equal(controlB.status, 'CANCELLED');
  assert.equal(controlB.diagnostics.lateFinishCount, 2);
  assert.deepEqual(controlB.diagnostics.lateFinishStatuses, ['SUCCEEDED', 'FAILED']);

  const controlC = session.createRun({ runId: 'run-race-c', model: 'mock-model' });
  controlC.start();
  const firstC = controlC.finish('failed', { error: { code: 'SYNTH_NOTE_FAILURE' } });
  const secondC = controlC.finish('failed', { error: { code: 'OTHER_SYNTH_CODE' } });
  assert.equal(firstC.status, 'FAILED');
  assert.equal(firstC.errorCode, 'SYNTH_NOTE_FAILURE');
  assert.equal(firstC.traceStatus, 'error');
  assert.equal(secondC, firstC);
  assert.equal(controlC.status, 'FAILED');
  assert.equal(controlC.diagnostics.lateFinishCount, 1);

  await runtime.close();
  const records = readTraceRecords(runtime);
  for (const runId of ['run-race-a', 'run-race-b', 'run-race-c']) {
    assert.equal(records.filter((record) => record.runId === runId).length, 1);
  }
  assert.equal(records.find((record) => record.runId === 'run-race-a').status, 'ok');
  assert.equal(records.find((record) => record.runId === 'run-race-b').status, 'cancelled');
  assert.equal(records.find((record) => record.runId === 'run-race-c').status, 'error');
}

// ---------------------------------------------------------------------------
// 6. Local HTTP protocol integration with the OpenAI-compatible provider.
// ---------------------------------------------------------------------------
async function checkHttpProtocol() {
  const stub = await startStub();
  const layers = baseLayers();
  layers[3] = { layer: 'L4', source: 'runtime', trust: 'trusted', content: `回答保持简洁。${SYNTH.promptMarker}` };
  const runtime = makeRuntime('http', {
    provider: 'openai-compatible',
    model: 'stub-model',
    config: { baseUrl: stub.baseUrl },
    apiKey: SYNTH.credential
  });
  const toolset = createExampleToolset({ now: () => BASE_TIME });
  const registry = createToolRegistry();
  toolset.register(registry, { trusted: true });
  const provider = createOpenAICompatibleProvider({ id: 'stub', baseUrl: stub.baseUrl });
  const gateway = createModelGateway({ runtime, providers: [provider], defaultProvider: 'stub' });
  const executor = createToolExecutor({ registry, policy: createToolPolicy(), runtime });
  const manager = createSessionManager({ runtime });
  const session = manager.createSession({ id: 'session-http' });
  const control = session.createRun({ runId: 'run-http', model: 'stub-model' });
  control.start();
  session.appendMessage({ role: 'user', content: 'registry policy' });
  const assembler = createPromptAssembler({ model: 'stub-model', providerId: 'stub' });
  const tools = registry.projectModelDefinitions({ allow: ['search_documents'] });

  const assembled1 = assembler.assemble({ session, layers, tools, sessionId: session.id });
  const request1 = assembler.buildRequest({ assembled: assembled1, model: 'stub-model', providerId: 'stub', toolChoice: 'auto' });
  const response1 = await gateway.complete(request1, { run: control.run });

  assert.equal(stub.requests.length, 1);
  const wire1 = stub.requests[0];
  assert.equal(wire1.method, 'POST');
  assert.equal(wire1.url, '/chat/completions');
  assert.equal(wire1.headers.authorization, `Bearer ${SYNTH.credential}`);
  assert.ok(String(wire1.headers['content-type']).startsWith('application/json'));
  assert.equal(wire1.body.model, 'stub-model');
  assert.equal(wire1.body.stream, false);
  assert.equal(wire1.body.tool_choice, 'auto');
  assert.equal(wire1.body.messages[0].role, 'system');
  assert.ok(wire1.body.messages[0].content.includes('集成测试助手'));
  assert.ok(wire1.body.messages[0].content.includes(SYNTH.promptMarker));
  assert.equal(wire1.body.messages[1].role, 'user');
  assert.equal(wire1.body.messages[1].content, 'registry policy');
  assert.equal(wire1.body.tools.length, 1);
  const wireTool = wire1.body.tools[0];
  assert.equal(wireTool.type, 'function');
  assert.equal(wireTool.function.name, 'search_documents');
  assert.equal(typeof wireTool.function.description, 'string');
  assert.equal(wireTool.function.parameters.type, 'object');
  assert.ok(wireTool.function.parameters.properties.query);
  assert.equal('handler' in wireTool.function, false);
  assert.equal(JSON.stringify(wire1.body).includes('"handler"'), false);
  assert.equal(JSON.stringify(wire1.body).includes('"trusted"'), false);
  assert.equal(JSON.stringify(wire1.body).includes('"sideEffect"'), false);

  assert.equal(response1.mock, undefined, 'non-mock provider responses must not carry mock:true');
  assert.equal(response1.stopReason, 'tool_calls');
  assert.equal(response1.usage.inputTokens, 11);
  assert.equal(response1.usage.outputTokens, 7);
  assert.equal(response1.usage.totalTokens, 18);
  assert.equal(response1.usage.source, 'provider');
  assert.equal(response1.toolCalls.length, 1);
  const call = response1.toolCalls[0];
  assert.equal(call.id, 'stub-call-1');
  assert.equal(call.name, 'search_documents');
  assert.deepEqual(call.arguments, { query: 'registry policy', limit: 2 });

  session.appendMessage(assistantToolMessage(response1));
  const toolResult = await executor.execute(call, { run: control.run });
  assert.equal(toolResult.ok, true);
  assert.equal(toolResult.status, 'completed');
  assert.ok(toolResult.content.includes('doc-1'));
  session.appendMessage(toolHistoryMessage(call, toolResult));

  const assembled2 = assembler.assemble({ session, layers, tools, sessionId: session.id });
  const request2 = assembler.buildRequest({ assembled: assembled2, model: 'stub-model', providerId: 'stub' });
  const response2 = await gateway.complete(request2, { run: control.run });
  assert.equal(stub.requests.length, 2);
  const wire2 = stub.requests[1];
  assert.equal(wire2.body.model, 'stub-model');
  const wireMessages = wire2.body.messages;
  assert.deepEqual(wireMessages.map((message) => message.role), ['system', 'user', 'assistant', 'tool']);
  const assistantWire = wireMessages[2];
  assert.equal(Array.isArray(assistantWire.tool_calls), true);
  assert.equal(assistantWire.tool_calls.length, 1);
  assert.equal(assistantWire.tool_calls[0].id, 'stub-call-1');
  assert.equal(assistantWire.tool_calls[0].type, 'function');
  assert.equal(assistantWire.tool_calls[0].function.name, 'search_documents');
  assert.equal(typeof assistantWire.tool_calls[0].function.arguments, 'string');
  assert.deepEqual(JSON.parse(assistantWire.tool_calls[0].function.arguments), { query: 'registry policy', limit: 2 });
  const toolWire = wireMessages[3];
  assert.equal(toolWire.role, 'tool');
  assert.equal(toolWire.tool_call_id, 'stub-call-1');
  assert.equal(toolWire.content, toolResult.content);
  assert.equal(wireMessages.some((message) => 'toolCalls' in message || 'toolCallId' in message), false);
  assert.equal(wire2.body.tools.length, 1);
  assert.equal(wire2.body.tools[0].function.name, 'search_documents');
  assert.equal(response2.content, 'stub final answer');
  assert.equal(response2.toolCalls.length, 0);
  assert.equal(response2.usage.inputTokens, 21);
  assert.equal(response2.usage.outputTokens, 4);
  assert.equal(response2.usage.totalTokens, 25);

  session.appendMessage({ role: 'assistant', content: response2.content });
  const normalTerminal = control.finish('succeeded');
  assert.equal(normalTerminal.status, 'SUCCEEDED');

  // HTTP error normalization on a second Run (no retries).
  const controlErr = session.createRun({ runId: 'run-http-errors', model: 'stub-model' });
  controlErr.start();
  const errorGateway = createModelGateway({
    runtime,
    providers: [provider],
    defaultProvider: 'stub',
    retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 }
  });
  const modes = [
    ['error401', 'UNAUTHORIZED', 401, false],
    ['error500', 'PROVIDER_ERROR', 500, true],
    ['error429', 'RATE_LIMITED', 429, true],
    ['malformed', 'MALFORMED_RESPONSE', null, false]
  ];
  for (const [mode, code, status, retryable] of modes) {
    stub.mode = mode;
    const before = stub.requests.length;
    const error = await rejects(errorGateway.complete(request1, { run: controlErr.run }));
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    assert.equal(error.retryable, retryable);
    assert.equal(stub.requests.length, before + 1, `no retries expected for ${mode}`);
    const serialized = JSON.stringify({
      name: error.name, code: error.code, message: error.message, providerId: error.providerId,
      status: error.status, requestId: error.requestId, retryable: error.retryable
    });
    assertClean(`http error ${mode}`, serialized, [SYNTH.credential, SYNTH.promptMarker, SYNTH.argMarker]);
  }
  stub.mode = 'normal';
  const errorTerminal = controlErr.finish('failed', { error: { code: 'UNAUTHORIZED' } });
  assert.equal(errorTerminal.status, 'FAILED');

  const closed = await runtime.close();
  assert.equal(closed.ok, true);
  const runs = await runtime.trace.readRuns();
  const normalRun = runs.find((run) => run.runId === 'run-http');
  const errorRun = runs.find((run) => run.runId === 'run-http-errors');
  assert.equal(normalRun.status, 'ok');
  const normalLlm = normalRun.spans.filter((span) => span.stage === 'LLM');
  const normalTool = normalRun.spans.filter((span) => span.stage === 'Tool');
  assert.equal(normalLlm.length, 2);
  assert.equal(normalTool.length, 1);
  assert.equal(normalLlm[0].provider, 'stub');
  assert.equal(normalLlm[0].model, 'stub-model');
  assert.equal(normalLlm[0].in, 11);
  assert.equal(normalLlm[0].out, 7);
  assert.equal(normalLlm[1].in, 21);
  assert.equal(normalLlm[1].out, 4);
  assert.equal(normalTool[0].tool, 'search_documents');
  assert.equal(normalTool[0].outcome, 'completed');
  assert.equal(normalTool[0].callId, 'stub-call-1');
  assert.equal(normalRun.counts.calls, 2);
  assert.equal(normalRun.counts.tools, 1);
  assert.equal(errorRun.status, 'error');
  const errorLlm = errorRun.spans.filter((span) => span.stage === 'LLM');
  assert.equal(errorLlm.length, 4);
  assert.equal(errorLlm.every((span) => span.ok === false), true);
  assert.deepEqual(errorLlm.map((span) => span.errorCode), ['UNAUTHORIZED', 'PROVIDER_ERROR', 'RATE_LIMITED', 'MALFORMED_RESPONSE']);

  assert.equal(stub.server.listening, true);
  await stub.closeServer();
  assert.equal(stub.server, null);
}

// ---------------------------------------------------------------------------
// 7. Privacy: synthetic credential / user body / prompt / tool args / path must
//    not reach logger, Trace, runtime-generated errors, config display, or test
//    output. Necessary transport (model request) and in-memory Session history
//    are judged separately.
// ---------------------------------------------------------------------------
async function checkPrivacy() {
  const toolset = createExampleToolset({ now: () => BASE_TIME });
  const registry = createToolRegistry();
  toolset.register(registry, { trusted: true });
  const runtime = makeRuntime('privacy', { apiKey: SYNTH.credential });
  const policy = createToolPolicy();
  const executor = createToolExecutor({ registry, policy, runtime });
  const seenRequests = [];
  const provider = createMockProvider({ id: 'mock', onCall(request) { seenRequests.push(request); } });
  const gateway = createModelGateway({ runtime, providers: [provider], defaultProvider: 'mock' });
  const manager = createSessionManager({ runtime });
  const session = manager.createSession({ id: 'session-privacy' });
  const control = session.createRun({ runId: 'run-privacy', model: 'mock-model' });
  control.start();
  const allMarkers = [SYNTH.credential, SYNTH.userMarker, SYNTH.promptMarker, SYNTH.argMarker, SYNTH.vaultPath];
  const userText = [SYNTH.userMarker, SYNTH.argMarker, SYNTH.vaultPath, 'search_documents', 'registry'].join(' ');
  session.appendMessage({ role: 'user', content: userText });
  const layers = baseLayers();
  layers[0] = { layer: 'L1', source: 'runtime', trust: 'trusted', content: `通用集成测试助手。${SYNTH.promptMarker}` };
  const assembler = createPromptAssembler({ model: 'mock-model', providerId: 'mock' });
  const tools = registry.projectModelDefinitions({ allow: ['search_documents'] });

  const captured = await captureProcessOutput(async () => {
    const assembled1 = assembler.assemble({ session, layers, tools, sessionId: session.id });
    const request1 = assembler.buildRequest({ assembled: assembled1, model: 'mock-model', providerId: 'mock' });
    const response1 = await gateway.complete(request1, { run: control.run });
    const call = response1.toolCalls[0];
    session.appendMessage(assistantToolMessage(response1));
    const toolResult = await executor.execute(call, { run: control.run });
    session.appendMessage(toolHistoryMessage(call, toolResult));
    const assembled2 = assembler.assemble({ session, layers, tools, sessionId: session.id });
    const request2 = assembler.buildRequest({ assembled: assembled2, model: 'mock-model', providerId: 'mock' });
    const response2 = await gateway.complete(request2, { run: control.run });
    session.appendMessage({ role: 'assistant', content: response2.content });
    return { response1, toolResult, response2 };
  });
  assert.equal(captured.result.toolResult.ok, true);
  assert.equal(seenRequests.length, 2);
  // Necessary model transport carries the prompt/user text/tool data...
  assert.ok(JSON.stringify(seenRequests[0]).includes(SYNTH.promptMarker), 'model request must carry the prompt for transport');
  assert.ok(JSON.stringify(seenRequests[0]).includes(SYNTH.userMarker), 'model request must carry the user message for transport');
  assert.ok(JSON.stringify(seenRequests[1]).includes(SYNTH.argMarker), 'second model request must carry the tool result for transport');
  // ...and Session history keeps the conversation in memory...
  const history = session.getHistory({ limit: 50 });
  assert.equal(history[0].content.includes(SYNTH.userMarker), true);
  assert.equal(history[0].content.includes(SYNTH.vaultPath), true);
  assert.equal(history[2].content.includes(SYNTH.argMarker), true);

  // Runtime-generated tool errors do not echo sensitive arguments.
  const invalid = await executor.execute(
    { id: 'privacy-invalid-1', name: 'search_documents', arguments: { query: SYNTH.argMarker, limit: 999 } },
    { run: control.run }
  );
  assert.equal(invalid.status, 'invalid_arguments');
  assert.equal(invalid.attempts, 0);
  assertClean('tool invalid-arguments error', JSON.stringify({ error: invalid.error, policy: invalid.policy ?? null }), allMarkers);
  const denyExecutor = createToolExecutor({ registry, policy: createToolPolicy({ deny: ['search_documents'] }), runtime });
  const denied = await denyExecutor.execute(
    { id: 'privacy-denied-1', name: 'search_documents', arguments: { query: SYNTH.argMarker } },
    { run: control.run }
  );
  assert.equal(denied.status, 'denied');
  assertClean('tool policy-denial error', JSON.stringify({ error: denied.error, policy: denied.policy }), allMarkers);

  // Gateway error serialization does not contain prompt/user/credential values.
  const assembledErr = assembler.assemble({ session, layers, tools: [] });
  const errorRequest = assembler.buildRequest({
    assembled: assembledErr,
    model: 'mock-model',
    providerId: 'mock',
    options: { metadata: { mock: { scenario: 'malformed' } } }
  });
  const gatewayError = await rejects(gateway.complete(errorRequest, {}));
  assert.equal(gatewayError.code, 'MALFORMED_RESPONSE');
  assertClean('gateway error', JSON.stringify({
    code: gatewayError.code, message: gatewayError.message, providerId: gatewayError.providerId,
    status: gatewayError.status, requestId: gatewayError.requestId
  }), allMarkers);

  // Handler-thrown errors keep their code/retryable semantics but never copy the
  // raw handler message into the result (it may contain sensitive arguments).
  const searchDef = toolset.definitions.find((definition) => definition.name === 'search_documents');
  registry.register({
    ...searchDef,
    handler(args) { throw new Error(`synthetic handler failure ${args.query}`); }
  }, { trusted: true, replace: true });
  const handlerError = await executor.execute(
    { id: 'privacy-handler-error-1', name: 'search_documents', arguments: { query: SYNTH.argMarker } }
  );
  assert.equal(handlerError.status, 'error');
  assert.equal(handlerError.error.code, 'TOOL_HANDLER_ERROR');
  assert.equal(typeof handlerError.error.message, 'string');
  assert.equal(handlerError.error.message.includes(SYNTH.argMarker), false);

  const terminal = control.finish('succeeded');
  assert.equal(terminal.status, 'SUCCEEDED');
  await runtime.close();

  const loggerEntries = runtime.logger.recent(500);
  assert.ok(loggerEntries.length >= 2, 'gateway should log bounded audit lines');
  assertClean('logger entries', JSON.stringify(loggerEntries), allMarkers);
  assertClean('logger files', snapshotDir(runtime.paths.logs), allMarkers);
  const traceRecords = readTraceRecords(runtime);
  assert.ok(traceRecords.some((record) => record.runId === 'run-privacy'));
  assertClean('trace files', snapshotDir(runtime.paths.traces), allMarkers);
  assertClean('config snapshot', JSON.stringify(runtime.config.snapshot()), allMarkers);
  assertClean('credential describe', JSON.stringify(runtime.credentials.describe({ providerId: 'model' })), allMarkers);
  assertClean('captured test output', captured.text, allMarkers);
}

// ---------------------------------------------------------------------------
// 8. Visible L5 chain: Prompt Runtime appends L5 as a trailing user message, and
//    the Mock Provider must still consume the tool result produced by the most
//    recent assistant toolCalls. Also verifies the Tool trace span carries the
//    string callId while the legacy numeric `call` field stays absent.
// ---------------------------------------------------------------------------
async function checkVisibleL5Chain() {
  const toolset = createExampleToolset({ now: () => BASE_TIME });
  const registry = createToolRegistry();
  toolset.register(registry, { trusted: true });
  const runtime = makeRuntime('l5');
  const executor = createToolExecutor({ registry, policy: createToolPolicy(), runtime });
  const gateway = createModelGateway({ runtime, providers: [createMockProvider({ id: 'mock' })], defaultProvider: 'mock' });
  const manager = createSessionManager({ runtime });
  const session = manager.createSession({ id: 'session-l5' });
  const control = session.createRun({ runId: 'run-l5', model: 'mock-model' });
  control.start();
  session.appendMessage({ role: 'user', content: 'registry policy' });
  const assembler = createPromptAssembler({ model: 'mock-model', providerId: 'mock' });
  const tools = registry.projectModelDefinitions({ allow: ['search_documents'] });
  const layersWithL5 = [
    ...baseLayers(),
    {
      layer: 'L5',
      source: 'runtime',
      trust: 'trusted',
      content: '动态上下文：集成测试环境。\n[[tool:search_documents {"query":"registry policy"}]]'
    }
  ];

  // E assembles L1–L5 into [system, history..., user(L5)].
  const assembled1 = assembler.assemble({ session, layers: layersWithL5, tools, sessionId: session.id });
  assert.equal(assembled1.layers.length, 5);
  assert.equal(assembled1.layers[4].hidden, false);
  assert.deepEqual(assembled1.messages.map((message) => message.role), ['system', 'user', 'user']);
  const request1 = assembler.buildRequest({ assembled: assembled1, model: 'mock-model', providerId: 'mock', toolChoice: 'auto' });
  const response1 = await gateway.complete(request1, { run: control.run });
  assert.equal(response1.toolCalls.length, 1);
  const call = response1.toolCalls[0];
  assert.equal(call.name, 'search_documents');
  assert.deepEqual(call.arguments, { query: 'registry policy' });
  session.appendMessage(assistantToolMessage(response1));
  const toolResult = await executor.execute(call, { run: control.run });
  assert.equal(toolResult.ok, true);
  assert.ok(toolResult.content.includes('doc-1'));
  session.appendMessage(toolHistoryMessage(call, toolResult));

  const assembled2 = assembler.assemble({ session, layers: layersWithL5, tools, sessionId: session.id });
  assert.deepEqual(assembled2.messages.map((message) => message.role), ['system', 'user', 'assistant', 'tool', 'user']);
  const request2 = assembler.buildRequest({ assembled: assembled2, model: 'mock-model', providerId: 'mock' });
  const response2 = await gateway.complete(request2, { run: control.run });
  // Visible trailing L5 must not hide the tool result from the Mock Provider.
  assert.equal(response2.toolCalls.length, 0, 'second Mock call must consume the tool result despite trailing L5');
  assert.ok(response2.content.includes('mock: tool results ->'));
  assert.ok(response2.content.includes('search_documents(mock-call-1-1)=ok'));
  assert.ok(response2.content.includes('doc-1'));
  session.appendMessage({ role: 'assistant', content: response2.content });
  assert.equal(toolset.handlerCalls.search_documents, 1);

  // toolChoice:'none' also consumes the available tool result.
  const request2none = assembler.buildRequest({
    assembled: assembled2, model: 'mock-model', providerId: 'mock', toolChoice: 'none'
  });
  const response2none = await gateway.complete(request2none, { run: control.run });
  assert.equal(response2none.toolCalls.length, 0);
  assert.ok(response2none.content.includes('mock: tool results ->'));
  assert.ok(response2none.content.includes('doc-1'));

  const terminal = control.finish('succeeded');
  assert.equal(terminal.status, 'SUCCEEDED');
  await runtime.close();
  const runs = await runtime.trace.readRuns({ runId: 'run-l5' });
  assert.equal(runs.length, 1);
  const traceRun = runs[0];
  assert.equal(traceRun.status, 'ok');
  const toolSpans = traceRun.spans.filter((span) => span.stage === 'Tool');
  assert.equal(toolSpans.length, 1);
  assert.equal(toolSpans[0].callId, call.id);
  assert.equal(toolSpans[0].call, undefined);
  assert.equal(toolResult.callId, call.id);
  assert.equal(traceRun.spans.filter((span) => span.stage === 'LLM').length, 3);
  assert.equal(toolset.handlerCalls.search_documents, 1);
}

async function cleanup() {
  for (const state of stubStates) {
    if (state.server && state.server.listening) {
      try { state.server.closeAllConnections?.(); } catch { /* ignore */ }
      try { await new Promise((resolve) => state.server.close(() => resolve())); } catch { /* ignore */ }
    }
  }
  for (const runtime of runtimes) {
    try { await runtime.close(); } catch { /* ignore */ }
  }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
}

async function main() {
  try {
    await check('1 normal tool-call chain (Prompt L1-L5, session, tools, mock, trace)', checkNormalToolChain);
    await check('2 permission denial chain (policy DENY, handler 0, trace blocked)', checkPermissionDeniedChain);
    await check('3 approval chain (unavailable/deny/approve/one-time/binding)', checkApprovalChain);
    await check('4 non-idempotent write (no retry, timeout/cancel uncertainty)', checkNonIdempotentWrite);
    await check('5.1 invocation-scope cancellation isolation', checkInvocationScopes);
    await check('5.2 tool cancellation (run-level and per-call, late results)', checkToolCancellation);
    await check('5.3 model cancellation, gateway timeout, invocation timers', checkModelCancellationAndTimers);
    await check('5.4 parallel sessions (cancel isolation and concurrency)', checkParallelSessions);
    await check('5.5 runtime close (convergence, rejects new work, no post-close writes)', checkRuntimeClose);
    await check('5.6 cancel/complete race and idempotent terminal finish', checkFinishRace);
    await check('6 local HTTP protocol integration and error normalization', checkHttpProtocol);
    await check('7 privacy (logger/trace/errors/config/output vs necessary transport)', checkPrivacy);
    await check('8 visible L5 chain (Mock consumes tool results, Tool trace callId)', checkVisibleL5Chain);
  } finally {
    await cleanup();
  }
  console.log(JSON.stringify({
    status: 'PASS',
    suite: 'runtime-integration',
    checks,
    node: process.version
  }));
}

main().catch((error) => {
  console.error('FAIL', error && error.stack ? error.stack : error);
  process.exitCode = 1;
});

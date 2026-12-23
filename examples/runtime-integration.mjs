#!/usr/bin/env node
// Low-level Runtime integration example (NOT an automatic Agent Loop or CLI).
//
// It explicitly drives: Runtime -> Session -> RunControl -> prompt assembly ->
// Mock Model Gateway -> Tool Runtime -> tool result -> second model call ->
// Session history -> Run terminal state -> Trace query -> Runtime close.
// All data is synthetic, all providers are local Mock, and no network is used.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createRuntimeContext,
  createSessionManager,
  createModelGateway,
  createMockProvider,
  createPromptAssembler,
  createToolRegistry,
  createToolPolicy,
  createApprovalPort,
  createToolExecutor,
  createExampleToolset
} from '../src/runtime/index.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-runtime-example-'));
const runtime = createRuntimeContext({
  config: {
    dataDir: tmp,
    logDir: tmp,
    provider: 'mock',
    model: 'mock-model',
    trace: { enabled: true, sampleRate: 1, maxSpans: 128, failOpen: true }
  },
  env: {}
});
let manager = null;

try {
  manager = createSessionManager({ runtime });
  const session = manager.createSession({ id: 'example-session' });

  const registry = createToolRegistry();
  const toolset = createExampleToolset({ now: () => 1700000000000 });
  toolset.register(registry, { trusted: true });
  const policy = createToolPolicy({
    allow: ['search_documents', 'calculate'],
    deny: ['create_task']
  });
  const executor = createToolExecutor({
    registry,
    policy,
    approval: createApprovalPort(),
    runtime
  });

  const gateway = createModelGateway({
    runtime,
    providers: [createMockProvider({ id: 'mock', scenario: 'auto' })],
    defaultProvider: 'mock'
  });
  const assembler = createPromptAssembler({
    maxChars: 12000,
    maxHistoryMessages: 20,
    budgetPolicy: 'error'
  });

  const runControl = session.createRun({ runId: 'example-run', sessionId: session.id });
  runControl.start();

  // The model sees only the trusted, model-visible projection of allowed tools.
  const visibleTools = registry.projectModelDefinitions({ allow: ['search_documents', 'calculate'] });
  // The directive is consumed by the deterministic Mock Provider; it is not a
  // production protocol. The Mock chooses this tool from request.tools and the
  // arguments from the schema plus the user text.
  session.appendMessage({
    role: 'user',
    content: 'Search the synthetic documents for "registry". [[tool:search_documents {"query":"registry"}]]'
  });

  const firstPrompt = assembler.assemble({ session, tools: visibleTools });
  const firstRequest = assembler.buildRequest({
    assembled: firstPrompt,
    model: 'mock-model',
    providerId: 'mock'
  });

  const firstInvocation = runControl.invoke({ invocationId: 'inv-model-1', timeoutMs: 5000 });
  const firstResponse = await gateway.complete(firstRequest, {
    run: runControl.run,
    invocation: firstInvocation
  });
  firstInvocation.dispose();

  assert.equal(firstResponse.mock, true);
  assert.equal(firstResponse.toolCalls.length, 1);
  const toolCall = firstResponse.toolCalls[0];

  // Record the assistant tool call before its result, then resolve it below.
  session.appendMessage({
    role: 'assistant',
    content: firstResponse.content,
    toolCalls: firstResponse.toolCalls
  });

  runControl.markWaiting();
  const toolResult = await executor.execute(toolCall, { run: runControl.run });
  session.appendMessage({
    role: 'tool',
    toolCallId: toolCall.id,
    name: toolCall.name,
    content: toolResult.ok
      ? toolResult.content
      : JSON.stringify({ error: toolResult.error ?? { code: 'TOOL_FAILED' } })
  });

  runControl.markRunning();
  const secondPrompt = assembler.assemble({ session, tools: visibleTools });
  const secondRequest = assembler.buildRequest({
    assembled: secondPrompt,
    model: 'mock-model',
    providerId: 'mock'
  });

  const secondInvocation = runControl.invoke({ invocationId: 'inv-model-2', timeoutMs: 5000 });
  const secondResponse = await gateway.complete(secondRequest, {
    run: runControl.run,
    invocation: secondInvocation
  });
  secondInvocation.dispose();
  session.appendMessage({ role: 'assistant', content: secondResponse.content });

  const terminal = runControl.finish('SUCCEEDED');
  const summaryBeforeClose = {
    sessionId: session.id,
    runId: runControl.runId,
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    handlerCalls: toolset.handlerCalls.search_documents,
    toolOk: toolResult.ok,
    finalAnswer: secondResponse.content,
    status: terminal.status,
    traceStatus: terminal.traceStatus
  };

  manager.close();
  await runtime.close();
  const traceRecords = await runtime.trace.readRuns({ runId: runControl.runId, limit: 1 });
  const trace = traceRecords[0];
  assert.ok(trace, 'trace record should be flushed after runtime.close()');
  const spans = trace.spans.map(span => span.stage);
  assert.ok(spans.includes('LLM'));
  assert.ok(spans.includes('Tool'));
  assert.ok(spans.includes('Total'));

  console.log(JSON.stringify({
    ...summaryBeforeClose,
    trace: {
      status: trace.status,
      calls: trace.counts.calls,
      tools: trace.counts.tools,
      spans
    },
    note: 'Low-level integration example with local Mock Provider and synthetic data; no remote model or automatic Agent Loop.'
  }, null, 2));
} finally {
  try { manager?.close(); } catch { /* best effort */ }
  try { await runtime.close(); } catch { /* best effort */ }
  fs.rmSync(tmp, { recursive: true, force: true });
}

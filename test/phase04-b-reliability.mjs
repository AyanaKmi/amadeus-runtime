// Validation 03: reliability contracts on the migrated original loop and helpers:
// maxRounds, tool_call_id, guard/availability rejection, retry eligibility and
// non-idempotent side effects, cancellation propagation/terminal state, errors,
// Context Identity, request-assembler and reply-rescue.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase04-b-reliability-'));
process.env.AMADEUS_DATA_DIR = dataDir;

const { runAgent } = await import('../src/bot/chat/agent-runner.js');
const { executeTool, prepareToolInvocation, executePreparedTool, toOpenAiTools } = await import('../src/bot/chat/tools.js');
const { executeToolBatch, toolSideEffect, toolAllowsAutomaticRetry, findBlockingToolSideEffect, TOOL_SIDE_EFFECT, noteBlockingToolAttempt, toolEffect } = await import('../src/bot/chat/tool-execution.js');
const { createInvocationContext, runContextOf } = await import('../src/runtime/context-identity.js');
const { assembleRequest, assistantProtocolMessage, completionInput } = await import('../src/bot/chat/request-assembler.js');
const { buildToolProtocolMessages: toolProtocolMessages } = await import('../src/agent-runtime/message-protocol.js');
const { createToolPolicyResolver } = await import('../src/bot/chat/tool-execution-policy.js');
const { privateLooseSend, noReplyFinishReason, rescueUnsentReply } = await import('../src/bot/chat/reply-rescue.js');
const { SessionRegistry } = await import('../src/bot/chat/sessions.js');
const { InMemorySessionRepository } = await import('../src/storage/sessions/in-memory-repository.js');
const { createToolRegistry } = await import('../src/capabilities/extensions/tool-registry.js');
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/runtime/public-config.js');

setRuntimeConfig(structuredClone(DEFAULT_CONFIG));
const results = [];
const check = async (name, fn) => {
  await fn();
  results.push({ name, status: 'PASS' });
  console.log(`PASS ${name}`);
};
const schema = { type: 'object', properties: {} };
const call = (name, id = 'c1', args = {}) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
// MA-12: tool policy is supplied through an explicit resolver instead of ID-only defaults.
const builtInToolPolicy = createToolPolicyResolver({
  definitions: [
    { id: 'get_recent_messages', execution: { effect: 'read', parallel: true, dedupe: true, runCache: true, retryEffect: 'read' } },
    { id: 'github_read', execution: { effect: 'read', parallel: true, dedupe: true, runCache: true, retryEffect: 'read' } },
    { id: 'tool_load', execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'repeatable' } },
    { id: 'finish', execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'repeatable' } },
    { id: 'set_reminder', execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'non-idempotent' } },
    { id: 'memory_append', execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'non-idempotent' } },
    { id: 'memory_remove', execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'non-idempotent' } },
    { id: 'send_message', execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'external' } }
  ]
});

function fixture(script, { defs = [], rounds = 6, ctxExtra = {}, toolDefsExtra = [], toolRegistry = null } = {}) {
  const session = { id: 'rel-unit', startedAt: Date.now(), sent: [], messages: [],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, calls: 0 }, rounds: 0 };
  const ctx = { session, chatKey: 'group:100', loadedTools: new Set(), toolAvailability: () => ({ enabled: true }), assertPrivacy() {}, ...ctxExtra };
  const allDefs = [...defs, ...toolDefsExtra];
  const context = { cfg: { api: { maxRounds: rounds }, store: {} }, messages: [
    { role: 'system', content: 'system' }, { role: 'user', content: 'user' }
  ], toolDefs: allDefs, openAiTools: toOpenAiTools(allDefs), ctx, skillContext: { chatKey: 'group:100' },
  ...(toolRegistry ? { toolRegistry } : {}) };
  const requests = [];
  let index = 0;
  const complete = async (input) => {
    requests.push(structuredClone(input.messages));
    const next = script[index++];
    if (next instanceof Error) throw next;
    assert.ok(next, 'unexpected extra LLM request');
    return { message: next, usage: {}, model: 'mock', raw: { id: 'mock-response' } };
  };
  const controller = new AbortController();
  const deps = { signal: controller.signal, triggerEntries: [], sessions: { update() {} }, complete };
  return { session, ctx, context, requests, controller, deps, run: (extra = {}) => runAgent(session, context, { ...deps, ...extra }) };
}

await check('maxRounds: tool-only rounds stop at limit with round-limit terminal semantics', async () => {
  let executions = 0;
  const f = fixture([
    { tool_calls: [call('read_tool', 'r1')] },
    { tool_calls: [call('read_tool', 'r2')] },
    { tool_calls: [call('read_tool', 'r3')] }
  ], { rounds: 3, defs: [{ id: 'read_tool', execute: async () => { executions += 1; return { content: `ok${executions}` }; } }] });
  const result = await f.run();
  assert.equal(result.status, 'noreply');
  assert.equal(f.requests.length, 3);
  assert.equal(executions, 3);
  assert.equal(f.session.rounds, 3);
  assert.equal(f.session.finishReason, '轮次用尽，未发送任何消息');
  assert.equal(f.session.outcome.turn.end, 'round-limit');
  // Requests carry the cumulative protocol history; each new tool result is tied to its own id.
  for (let i = 1; i < 3; i++) {
    const ids = f.requests[i].filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
    assert.deepEqual(ids, Array.from({ length: i }, (_, k) => `r${k + 1}`));
  }
});

await check('Guard/policy: unavailable tool and unknown tool are rejected before execution', async () => {
  let executions = 0;
  const defs = [{ id: 'send_message', name: 'send_message', tier: 'core', parameters: schema,
    execute: async () => { executions += 1; return { content: '{}' }; } }];
  const f = fixture([
    { tool_calls: [call('send_message', 'g1', { messages: 'hi' })] },
    { tool_calls: [call('unknown_tool', 'g2', {})] },
    { content: 'end' }
  ], { defs, ctxExtra: { toolAvailability: () => ({ enabled: false, code: 'tool-disabled', reason: '该工具已被关闭' }) } });
  await f.run();
  assert.equal(executions, 0, 'rejected tool must not execute');
  const toolMessages = f.requests[2].filter((m) => m.role === 'tool');
  assert.deepEqual(toolMessages.map((m) => m.tool_call_id), ['g1', 'g2']);
  assert.match(toolMessages[0].content, /已被关闭/);
  assert.match(toolMessages[1].content, /未知工具 unknown_tool/);
  assert.ok(f.session.toolFailures.some((x) => x.toolId === 'send_message' && x.code === 'availability-changed'));
  assert.ok(f.session.toolFailures.some((x) => x.toolId === 'unknown_tool' && x.code === 'not-in-active-catalog'));
});

await check('Guard/policy: optional tool requires tool_load before execution', async () => {
  const defs = [{ id: 'hidden_optional', name: 'hidden_optional', tier: 'optional', parameters: schema,
    execute: async () => ({ content: 'ran' }) }];
  const f1 = fixture([{ tool_calls: [call('hidden_optional', 'h1')] }, { content: 'end' }], { defs });
  await f1.run();
  assert.match(f1.requests[1].find((m) => m.role === 'tool').content, /尚未加载/);
  const ctx = { loadedTools: new Set(['hidden_optional']), toolAvailability: () => ({ enabled: true }) };
  const f2 = fixture([{ tool_calls: [call('hidden_optional', 'h2')] }, { content: 'end' }], { defs, ctxExtra: ctx });
  await f2.run();
  assert.match(f2.requests[1].find((m) => m.role === 'tool').content, /^ran$/);
});

await check('Retry eligibility: read/repeatable allowed; non-idempotent/external/unknown blocked', async () => {
  assert.equal(toolSideEffect('get_recent_messages', builtInToolPolicy), TOOL_SIDE_EFFECT.READ);
  assert.equal(toolSideEffect('github_read', builtInToolPolicy), TOOL_SIDE_EFFECT.READ);
  assert.equal(toolSideEffect('tool_load', builtInToolPolicy), TOOL_SIDE_EFFECT.REPEATABLE);
  assert.equal(toolSideEffect('finish', builtInToolPolicy), TOOL_SIDE_EFFECT.REPEATABLE);
  assert.equal(toolAllowsAutomaticRetry('get_recent_messages', builtInToolPolicy), true);
  assert.equal(toolAllowsAutomaticRetry('tool_load', builtInToolPolicy), true);
  assert.equal(toolSideEffect('set_reminder', builtInToolPolicy), TOOL_SIDE_EFFECT.NON_IDEMPOTENT);
  assert.equal(toolSideEffect('memory_remove', builtInToolPolicy), TOOL_SIDE_EFFECT.NON_IDEMPOTENT);
  assert.equal(toolSideEffect('send_message', builtInToolPolicy), TOOL_SIDE_EFFECT.EXTERNAL);
  assert.equal(toolSideEffect('some_future_tool', builtInToolPolicy), TOOL_SIDE_EFFECT.UNCERTAIN);
  assert.equal(toolAllowsAutomaticRetry('set_reminder', builtInToolPolicy), false);
  assert.equal(toolAllowsAutomaticRetry('send_message', builtInToolPolicy), false);
  assert.equal(toolAllowsAutomaticRetry('some_future_tool', builtInToolPolicy), false);
  assert.equal(findBlockingToolSideEffect([
    { toolCall: { name: 'tool_load', isError: false } },
    { toolCall: { name: 'get_recent_messages', isError: false } }
  ], builtInToolPolicy), null);
  assert.deepEqual(findBlockingToolSideEffect([
    { toolCall: { name: 'get_recent_messages', isError: false } },
    { toolCall: { name: 'set_reminder', isError: true } }
  ], builtInToolPolicy), { name: 'set_reminder', effect: 'non-idempotent', isError: true });
});

await check('Side effects: blocking attempt recorded before execute; write never cached; read cached', async () => {
  const writeCalls = [];
  const blockingRegistry = createToolRegistry();
  try {
    blockingRegistry.registerTool({ id: 'memory_append', name: 'memory_append', parameters: schema,
      execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'non-idempotent' },
      execute: async () => ({ content: 'registered' }) }, { trustedExecution: true });
    blockingRegistry.registerTool({ id: 'github_read', name: 'github_read', parameters: schema,
      execution: { effect: 'read', parallel: true, dedupe: true, runCache: true, retryEffect: 'read' },
      execute: async () => ({ content: 'registered' }) }, { trustedExecution: true });
    // runAgent registers the blocking attempt before the handler executes, even if it throws.
    const f = fixture([
      { tool_calls: [call('memory_append', 'w1', { content: 'x' })] },
      { content: 'end' }
    ], { toolRegistry: blockingRegistry, defs: [{ id: 'memory_append', name: 'memory_append', parameters: schema, execute: async () => {
      writeCalls.push('attempt');
      throw new Error('write handler failed');
    } }] });
    await f.run();
    assert.equal(writeCalls.length, 1);
    const blocking = findBlockingToolSideEffect(f.session.messages, builtInToolPolicy);
    assert.deepEqual(blocking, { name: 'memory_append', effect: 'non-idempotent', isError: true });
    // Negative control: read tool leaves no blocking fact.
    assert.equal(findBlockingToolSideEffect([{ toolCall: { name: 'github_read', isError: true } }], builtInToolPolicy), null);
  } finally {
    blockingRegistry.dispose?.();
  }

  // Same write args twice in one run => executed twice (no write cache); read cached once.
  const cacheRegistry = createToolRegistry();
  try {
    cacheRegistry.registerTool({ id: 'write_tool', name: 'write_tool', parameters: schema,
      execution: { effect: 'write', parallel: false, dedupe: false, runCache: false, retryEffect: 'external' },
      execute: async () => { writeCalls.push('write_tool'); return { content: 'written' }; } }, { trustedExecution: true });
    cacheRegistry.registerTool({ id: 'read_cached', name: 'read_cached', parameters: schema,
      execution: { effect: 'read', parallel: true, dedupe: true, runCache: true, retryEffect: 'read' },
      execute: async () => { writeCalls.push('read_cached'); return { content: 'read' }; } }, { trustedExecution: true });
    const writeDefs = [cacheRegistry.getTool('write_tool')];
    const f2 = fixture([
      { tool_calls: [call('write_tool', 'a1', { v: 1 })] },
      { tool_calls: [call('write_tool', 'a2', { v: 1 })] },
      { content: 'end' }
    ], { toolRegistry: cacheRegistry, defs: writeDefs });
    await f2.run();
    assert.equal(writeCalls.filter((x) => x === 'write_tool').length, 2, 'write executes every declared call');
    const readDefs = [cacheRegistry.getTool('read_cached')];
    const f3 = fixture([
      { tool_calls: [call('read_cached', 'r1', { q: 1 })] },
      { tool_calls: [call('read_cached', 'r2', { q: 1 })] },
      { content: 'end' }
    ], { toolRegistry: cacheRegistry, defs: readDefs });
    await f3.run();
    assert.equal(writeCalls.filter((x) => x === 'read_cached').length, 1, 'identical read in same run reused from cache');
    const reused = f3.session.messages.find((m) => m.toolCall?.callId === 'r2')?.toolCall;
    assert.ok(reused);
    assert.match(reused.result, /cached/);
    const dynamicPolicy = createToolPolicyResolver({
      definitions: [cacheRegistry.getTool('write_tool'), cacheRegistry.getTool('read_cached')]
    });
    assert.equal(toolEffect('write_tool', dynamicPolicy), 'write');
    assert.equal(toolEffect('read_cached', dynamicPolicy), 'read');
  } finally {
    cacheRegistry.dispose?.();
  }
});

await check('Cancellation: pre-abort returns aborted without model call; in-flight signal propagates; terminal persisted', async () => {
  from_label: {
    const f = fixture([]);
    f.controller.abort();
    const result = await f.run();
    assert.equal(result.status, 'aborted');
    assert.equal(f.requests.length, 0);
    break from_label;
  }
  // Abort while model request is waiting.
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const f2 = fixture([]);
  const complete = (input) => new Promise((_resolve, reject) => {
    started();
    assert.equal(input.signal.aborted, false);
    input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true });
  });
  const running = f2.run({ complete });
  await startedPromise;
  const abortReason = Object.assign(new Error('user cancelled'), { code: 'USER_ABORT' });
  f2.controller.abort(abortReason);
  await assert.rejects(running, (error) => error === abortReason);
  assert.equal(f2.controller.signal.aborted, true);

  // Abort during tool execution propagates to tool signal and loop returns aborted status.
  let toolStarted;
  const toolStartedPromise = new Promise((resolve) => { toolStarted = resolve; });
  let observedToolSignal = null;
  const f3 = fixture([{ tool_calls: [call('slow_tool', 's1')] }], {
    rounds: 3,
    defs: [{ id: 'slow_tool', name: 'slow_tool', parameters: schema, execute: async (invokeCtx) => {
      observedToolSignal = invokeCtx.runSignal;
      toolStarted();
      return new Promise((_resolve, reject) => {
        invokeCtx.runSignal.addEventListener('abort', () => reject(invokeCtx.runSignal.reason), { once: true });
      });
    } }]
  });
  const running3 = f3.run();
  await toolStartedPromise;
  const toolAbort = Object.assign(new Error('tool cancel'), { code: 'TOOL_CANCEL' });
  f3.controller.abort(toolAbort);
  const result3 = await running3;
  assert.equal(observedToolSignal.aborted, true);
  assert.equal(observedToolSignal.reason, toolAbort);
  assert.equal(result3.status, 'aborted');

  // Stable terminal state via real SessionRegistry (terminal write guard).
  const repo = new InMemorySessionRepository();
  const sessions = new SessionRegistry(0, { repository: repo });
  const s = sessions.create({ chatKey: 'group:term', trigger: [], triggerSummary: 'abort test' });
  sessions.finish(s.id, 'aborted', 'user-abort');
  const stored = sessions.get(s.id);
  assert.equal(stored.status, 'aborted');
  assert.equal(stored.abortReason, 'user-abort');
  assert.equal(stored.endedAt > 0, true);
  assert.equal(sessions.finish(s.id, 'done'), null, 'second finish cannot overwrite terminal state');
  assert.equal(sessions.get(s.id).status, 'aborted');
});

await check('Errors: model failure propagates; tool failure becomes error result and failure record', async () => {
  const f = fixture([new Error('model down')]);
  await assert.rejects(f.run(), /model down/);
  const f2 = fixture([
    { tool_calls: [call('boom', 'e1')] },
    { content: 'end' }
  ], { defs: [{ id: 'boom', name: 'boom', parameters: schema, execute: async () => { throw new Error('handler exploded'); } }] });
  const result = await f2.run();
  assert.equal(result.status, 'noreply');
  const toolMsg = f2.requests[1].find((m) => m.role === 'tool');
  assert.equal(toolMsg.tool_call_id, 'e1');
  assert.match(toolMsg.content, /handler exploded/);
  assert.ok(f2.session.toolFailures.some((x) => x.toolId === 'boom' && x.code === 'tool-error'));
});

await check('Context Identity: root/sibling/nested views, signal isolation and runAgent root reuse', async () => {
  const root = { chatKey: 'group:100', value: 1 };
  assert.equal(runContextOf(root), root);
  const a = createInvocationContext(root, new AbortController().signal);
  const b = createInvocationContext(root, new AbortController().signal);
  assert.notEqual(a, root); assert.notEqual(a, b);
  assert.equal(runContextOf(a), root);
  const nested = createInvocationContext(a, new AbortController().signal);
  assert.equal(runContextOf(nested), root);
  nested.value = 2;
  assert.equal(root.value, 2);

  // Call signal timeout affects only that call; Run abort reaches combined call signal.
  const runController = new AbortController();
  const runRoot = { chatKey: 'group:100', runSignal: runController.signal, writes: [] };
  const seen = new Map();
  const defs = ['get_recent_messages', 'get_chats'].map((id, index) => ({
    id, name: id, tier: 'core', parameters: schema,
    async execute(invokeCtx) {
      seen.set(id, { root: runContextOf(invokeCtx), ownSignal: invokeCtx.runSignal !== runRoot.runSignal });
      if (index === 0) return new Promise((_resolve, reject) => {
        invokeCtx.runSignal.addEventListener('abort', () => reject(invokeCtx.runSignal.reason ?? new Error('aborted')), { once: true });
      });
      await new Promise((resolve) => setTimeout(resolve, 2));
      return { content: 'ok' };
    }
  }));
  const batch = await executeToolBatch(
    [call('get_recent_messages', 't1'), call('get_chats', 't2')],
    async (toolCall, _index, options) => executeTool(defs, runRoot, toolCall.function.name, '{}', { signal: options.signal }),
    { maxParallel: 2, dedupeOf: [-1, -1], timeoutMs: 15 }
  );
  assert.equal(batch[0].timedOut, true);
  assert.equal(batch[1].value.content, 'ok');
  assert.equal(seen.get('get_recent_messages').root, runRoot);
  assert.equal(seen.get('get_chats').root, runRoot);
  assert.equal(seen.get('get_recent_messages').ownSignal, true);
  assert.equal(runController.signal.aborted, false);

  // runAgent shares one root context across rounds; another Run is isolated.
  const counts = new WeakMap();
  const sharedDef = { id: 'search_messages', name: 'search_messages', tier: 'core', parameters: schema,
    async execute(ctx) {
      const rootCtx = runContextOf(ctx);
      const count = (counts.get(rootCtx) ?? 0) + 1;
      counts.set(rootCtx, count);
      return { content: JSON.stringify({ count }) };
    } };
  const runOnce = async (label) => {
    const session = { id: `s-${label}`, sent: [], messages: [], rounds: 0,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0 } };
    const controller = new AbortController();
    const ctx = { chatKey: 'group:100', loadedTools: new Set(), toolAvailability: () => ({ enabled: true }), assertPrivacy() {}, session, emit() {} };
    let step = 0;
    await runAgent(session, {
      cfg: { api: { maxRounds: 4 } }, messages: [{ role: 'user', content: 'fixture' }],
      toolDefs: [sharedDef], openAiTools: toOpenAiTools([sharedDef]), ctx, skillContext: { chatKey: ctx.chatKey }
    }, { signal: controller.signal, triggerEntries: [], sessions: { update() {} }, complete: async () => {
      step += 1;
      if (step === 1) return { message: { role: 'assistant', content: null, tool_calls: [call('search_messages', 'c1')] } };
      if (step === 2) return { message: { role: 'assistant', content: null, tool_calls: [call('search_messages', 'c2')] } };
      return { message: { role: 'assistant', content: null } };
    } });
    assert.equal(ctx.runSignal, controller.signal);
    return session.messages.filter((m) => m.toolCall).map((m) => JSON.parse(m.toolCall.result).count);
  };
  assert.deepEqual(await runOnce('A'), [1, 2]);
  assert.deepEqual(await runOnce('B'), [1, 2]);
});

await check('request-assembler: protocol messages, continuation metadata and completion input', async () => {
  const toolMsgs = toolProtocolMessages([{ role: 'tool', tool_call_id: 'c1', name: 'echo', content: 'ok', isError: true }], []);
  assert.deepEqual(toolMsgs, [{ role: 'tool', tool_call_id: 'c1', content: 'ok', name: 'echo' }]);
  const assistant = assistantProtocolMessage({ role: 'assistant', content: null, tool_calls: [] }, {
    message: { reasoning_content: 'reasoning-chain' },
    managedConfigReceipt: { thinkingDialect: 'deepseek', thinkingWire: { representation: 'ENABLED' } }
  });
  assert.equal(assistant.reasoning_content, 'reasoning-chain');
  const plain = assistantProtocolMessage({ role: 'assistant', content: 'x', tool_calls: undefined }, { message: {} });
  assert.equal(Object.hasOwn(plain, 'raw'), false);
  assert.equal(Object.hasOwn(plain, 'reasoning_content'), false);

  const req = assembleRequest({
    plan: { configRevision: 7, promptVersion: 'p1', budget: { hardInputTokens: null }, messages: [] },
    runId: 'run1', requestId: 'req2', assemblyId: 'asm2', initialAssemblyId: 'asm1', round: 1,
    continuationOfRequestId: 'req1', inputResults: [{ toolResultId: 'tr1', toolExecutionId: 'te1' }],
    messages: [{ role: 'user', content: 'hi' }], initialTools: [{ type: 'function', function: { name: 'echo' } }],
    updatedToolDefs: [{ id: 'send_message' }], modelBinding: { model: 'm', provider: 'p' },
    parameters: { configuredTemperature: 0.7, maxRounds: 4 }
  });
  assert.equal(req.phase, 'continuation');
  assert.equal(req.continuationOfRequestId, 'req1');
  assert.deepEqual(req.inputToolResultIds, ['tr1']);
  assert.deepEqual(req.inputToolExecutionIds, ['te1']);
  assert.deepEqual(req.tools.map((t) => t.function.name), ['send_message']);
  assert.equal(req.modelBinding.reason, 'binding-unresolved');
  assert.equal(req.configRevision, 7);
  const input = completionInput(req);
  assert.equal(input.toolChoice, 'auto');
  input.onModelBinding({ bindingId: 'b1', bindingRevision: 2, configurationRevision: 3, source: 'test', model: 'm2', provider: 'p2', reason: null });
  assert.equal(req.modelBinding.bindingId, 'b1');
  assert.equal(req.modelBinding.model, 'm2');
});

await check('reply-rescue: loose-send guards, no-reply reason and synthetic send tool call', async () => {
  assert.deepEqual(privateLooseSend('普通成稿回复'), ['普通成稿回复']);
  assert.deepEqual(privateLooseSend('让我先想一下再回复'), []);
  assert.deepEqual(privateLooseSend('```js\ncode\n```'), []);
  assert.deepEqual(privateLooseSend('x'.repeat(241)), []);
  assert.equal(noReplyFinishReason({ text: '', sent: 0 }), '本轮无输出（模型未调用任何工具）');
  assert.match(noReplyFinishReason({ text: 'abc', sent: 0 }), /正文 3 字未发送/);
  assert.equal(noReplyFinishReason({ text: 'abc', sent: 1 }), '已发言，本轮后续无新增输出');
  const calls = await rescueUnsentReply({
    text: '要发出去的原句',
    cap: (name) => name === 'reply.loose-send' ? ({ text }) => ({ messages: [text] }) : null
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'function');
  assert.equal(calls[0].function.name, 'send_message');
  assert.match(calls[0].id, /^rescue_/);
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { messages: ['要发出去的原句'] });
  const blocked = await rescueUnsentReply({
    text: '要发出去的原句',
    cap: (name) => name === 'reply.is-planning-text' ? () => ({ planning: true }) : null
  });
  assert.deepEqual(blocked, []);
});

const out = { status: 'PASS', suite: 'reliability', checks: results.length, results };
fs.mkdirSync(path.join(os.tmpdir(), 'amadeus-phase04-b-outputs'), { recursive: true });
fs.writeFileSync(path.join(os.tmpdir(), 'amadeus-phase04-b-outputs', 'reliability.json'), JSON.stringify(out, null, 2));
console.log('PASS reliability', JSON.stringify({ status: out.status, checks: out.checks }));
fs.rmSync(dataDir, { recursive: true, force: true });

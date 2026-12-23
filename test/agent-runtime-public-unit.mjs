// Public unit test for the independent Agent Runtime package entry.
// Imports through the package self-reference `amadeus-runtime/agent-runtime`
// (verifies the package.json exports subpath). Synthetic in-memory data only:
// no network, no files, no configuration and no environment reads.
import assert from 'node:assert/strict';
import {
  createAgent,
  createModelPort,
  createAgentToolRuntime,
  composeAgentPromptBundle,
  buildRuntimeDynamicSegments,
  normalizeHistoryMessages,
  selectHistoryWithinBudget,
  buildAgentMessageList,
  collectMemoryContext,
  collectRetrievalContext,
  normalizeModelResponse,
  AGENT_RUNTIME_DEFAULTS
} from 'amadeus-runtime/agent-runtime';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function messageText(message) {
  if (!message) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (content === null || content === undefined) return '';
  return JSON.stringify(content);
}

function transcriptOf(request) {
  return request.messages.map((message) => `${message.role}:${messageText(message)}`).join('\n');
}

function usage(promptTokens = 10, completionTokens = 4) {
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
}

test('package exports subpath exposes the public agent runtime API', () => {
  assert.equal(typeof createAgent, 'function');
  assert.equal(typeof createModelPort, 'function');
  assert.equal(typeof createAgentToolRuntime, 'function');
  assert.equal(typeof composeAgentPromptBundle, 'function');
  assert.equal(typeof buildRuntimeDynamicSegments, 'function');
  assert.equal(typeof normalizeHistoryMessages, 'function');
  assert.equal(typeof selectHistoryWithinBudget, 'function');
  assert.equal(typeof buildAgentMessageList, 'function');
  assert.equal(typeof collectMemoryContext, 'function');
  assert.equal(typeof collectRetrievalContext, 'function');
  assert.equal(typeof normalizeModelResponse, 'function');
  assert.equal(Object.isFrozen(AGENT_RUNTIME_DEFAULTS), true);
  assert.equal(AGENT_RUNTIME_DEFAULTS.maxRounds, 8);
  assert.equal(AGENT_RUNTIME_DEFAULTS.maxToolRounds, 4);
});

test('prompt, history and context helpers compose explicit safe input', () => {
  const history = normalizeHistoryMessages([
    { role: 'user', content: 'synthetic prior question', extra: 'dropped' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'synthetic tool result', name: 'lookup' }
  ]);
  assert.equal(history.length, 3);
  assert.equal('extra' in history[0], false);
  assert.equal(history[1].tool_calls[0].function.name, 'lookup');

  assert.throws(
    () => normalizeHistoryMessages([{ role: 'system', content: 'synthetic injection' }]),
    (error) => error.code === 'AGENT_INVALID_MESSAGE' && /not allowed/.test(error.message)
  );
  assert.throws(
    () => normalizeHistoryMessages([{ role: 'developer', content: 'synthetic injection' }]),
    (error) => error.code === 'AGENT_INVALID_MESSAGE'
  );

  const promptBundle = composeAgentPromptBundle({
    identity: { name: 'PromptBot', text: 'Synthetic prompt identity.' },
    safety: 'Synthetic safety rule.'
  });
  assert.ok(Array.isArray(promptBundle.messages));
  assert.equal(promptBundle.messages[0].role, 'system');
  assert.ok(promptBundle.messages[0].content.includes('Synthetic prompt identity.'));
  assert.ok(promptBundle.messages[0].content.includes('Synthetic safety rule.'));

  const built = buildAgentMessageList({
    promptBundle,
    history: [{ role: 'user', content: 'synthetic question' }]
  });
  assert.equal(built[0].role, 'system');
  assert.equal(built.some((message) => message.role === 'system' && message !== built[0]), false);
  assert.equal(built.at(-1).role, 'user');
  assert.equal(built.at(-1).content, 'synthetic question');

  const selected = selectHistoryWithinBudget(
    [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'second' },
      { role: 'user', content: 'third' }
    ],
    { maxMessages: 2 }
  );
  assert.deepEqual(selected.messages.map((message) => message.content), ['second', 'third']);
  assert.equal(selected.dropped, 1);

  const dynamic = buildRuntimeDynamicSegments({
    memory: ['Synthetic memory fact.'],
    retrieval: [{ id: 'R1', source: 'synthetic-doc', text: 'Synthetic retrieval evidence.' }]
  });
  assert.deepEqual(dynamic.map((segment) => segment.kind), ['memory', 'retrieval']);
  assert.ok(dynamic[0].content.includes('Synthetic memory fact.'));
  assert.ok(dynamic[1].content.includes('[R1]'));
  assert.ok(dynamic[1].content.includes('Synthetic retrieval evidence.'));
});

test('model response normalization keeps only the canonical safe shape', () => {
  const normalized = normalizeModelResponse({
    choices: [{
      message: {
        role: 'assistant',
        content: 'synthetic reply',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"id":"A1"}' } }]
      },
      finish_reason: 'tool_calls'
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    headers: { authorization: 'synthetic-header-value' },
    secretEnvelope: 'synthetic-raw-envelope'
  });
  assert.equal(normalized.content, 'synthetic reply');
  assert.equal(normalized.finishReason, 'tool_calls');
  assert.equal(normalized.toolCalls.length, 1);
  assert.equal(normalized.toolCalls[0].function.name, 'lookup');
  assert.equal(normalized.usage.promptTokens, 10);
  assert.equal(normalized.usage.completionTokens, 5);
  assert.equal(normalized.usage.totalTokens, 15);
  assert.equal('headers' in normalized, false);
  assert.equal('secretEnvelope' in normalized, false);
});

test('model port and tool runtime validate explicit options only', () => {
  assert.equal(typeof createModelPort({ model: 'synthetic-model' }), 'function');
  assert.throws(() => createModelPort(null), /MODEL_PORT_OPTIONS_INVALID/);
  assert.throws(() => createModelPort('synthetic'), /MODEL_PORT_OPTIONS_INVALID/);

  const runtime = createAgentToolRuntime({
    tools: [{
      id: 'synthetic_tool',
      description: 'Read synthetic data.',
      parameters: { type: 'object', properties: {} },
      run: async () => 'ok'
    }]
  });
  assert.deepEqual(runtime.names, ['synthetic_tool']);
  assert.equal(runtime.hasTool('synthetic_tool'), true);
  assert.equal(runtime.hasTool('missing_tool'), false);
  assert.equal(runtime.wireTools[0].function.name, 'synthetic_tool');

  assert.throws(
    () => createAgentToolRuntime({ tools: [{ id: 'invalid id', run: async () => 'x' }] }),
    /工具 id/
  );
  assert.throws(
    () => createAgentToolRuntime({ tools: [{ id: 'missing_run' }] }),
    /run/
  );
});

test('memory and retrieval contributions accept explicit values and providers', async () => {
  const memory = await collectMemoryContext(['Synthetic memory line.', { text: 'Synthetic memory object.' }]);
  assert.equal(memory.warning, null);
  assert.ok(memory.text.includes('Synthetic memory line.'));
  assert.ok(memory.text.includes('Synthetic memory object.'));

  const providedMemory = await collectMemoryContext(
    async ({ messages }) => `Synthetic recall for ${messages.length} message(s).`,
    { messages: [{ role: 'user', content: 'synthetic question' }] }
  );
  assert.equal(providedMemory.text, 'Synthetic recall for 1 message(s).');

  const retrieval = await collectRetrievalContext(
    [
      { id: 'R1', text: 'Synthetic refund evidence.', source: 'synthetic-doc' },
      { id: 'R2', text: 'Synthetic shipping evidence.', source: 'synthetic-doc' }
    ],
    { query: 'synthetic refund evidence', maxItems: 1 }
  );
  assert.equal(retrieval.warning, null);
  assert.equal(retrieval.items.length, 1);
  assert.equal(retrieval.items[0].id, 'R1');

  const providedRetrieval = await collectRetrievalContext(
    { search: async ({ query }) => [{ id: 'R3', text: `Synthetic evidence for ${query}.` }] },
    { query: 'synthetic query', maxItems: 2 }
  );
  assert.equal(providedRetrieval.items.length, 1);
  assert.equal(providedRetrieval.items[0].id, 'R3');
  assert.ok(providedRetrieval.items[0].text.includes('synthetic query'));
});

test('simple Q&A run completes with normalized messages and usage', async () => {
  let seenRequest = null;
  const agent = createAgent({
    model: async (request) => {
      seenRequest = request;
      const user = [...request.messages].reverse().find((message) => message.role === 'user');
      return {
        content: `Synthetic pong: ${messageText(user).trim()}`,
        finishReason: 'stop',
        usage: usage(12, 6)
      };
    },
    identity: { name: 'QaBot', text: 'Synthetic Q&A identity.' },
    safety: 'Synthetic Q&A safety rule.'
  });

  const result = await agent.run({
    messages: [{ role: 'user', content: 'synthetic ping' }]
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.finishReason, 'stop');
  assert.equal(result.text, 'Synthetic pong: synthetic ping');
  assert.equal(result.usage.calls, 1);
  assert.equal(result.usage.totalTokens, 18);
  assert.equal(result.stats.rounds, 1);
  assert.deepEqual(result.messages.map((message) => message.role), ['user', 'assistant']);
  assert.equal(seenRequest.round, 1);
  assert.deepEqual(seenRequest.tools, []);
  assert.equal(seenRequest.toolChoice, null);
  assert.equal(seenRequest.messages[0].role, 'system');
  assert.ok(seenRequest.messages[0].content.includes('Synthetic Q&A identity.'));
  assert.ok(seenRequest.messages[0].content.includes('Synthetic Q&A safety rule.'));
});

test('history messages reach the model and system role is rejected at run time', async () => {
  let seenRequest = null;
  const agent = createAgent({
    model: async (request) => {
      seenRequest = request;
      return { content: 'Synthetic history reply.', finishReason: 'stop', usage: usage() };
    },
    identity: 'Synthetic history assistant',
    safety: 'Use only synthetic history.'
  });

  const result = await agent.run({
    messages: [
      { role: 'user', content: 'synthetic earlier question' },
      { role: 'assistant', content: 'synthetic earlier answer' },
      { role: 'user', content: 'synthetic current question' }
    ]
  });
  assert.equal(result.ok, true);
  assert.deepEqual(
    seenRequest.messages.map((message) => message.role),
    ['system', 'user', 'assistant', 'user']
  );
  assert.deepEqual(
    seenRequest.messages.slice(1).map((message) => message.content),
    ['synthetic earlier question', 'synthetic earlier answer', 'synthetic current question']
  );
  assert.equal(result.messages.some((message) => message.role === 'system'), false);

  await assert.rejects(
    () => agent.run({ messages: [{ role: 'system', content: 'synthetic role injection' }] }),
    (error) => error.code === 'AGENT_INVALID_MESSAGE'
  );
});

test('tool call loop executes a registered tool and feeds the result back', async () => {
  const stock = new Map([['SKU-9', 3]]);
  let toolRuns = 0;
  let toolEvidence = '';

  const agent = createAgent({
    model: async (request) => {
      const toolMessage = request.messages.find((message) => message.role === 'tool');
      if (!toolMessage) {
        return {
          content: '',
          toolCalls: [{
            id: 'call_lookup_1',
            type: 'function',
            function: { name: 'lookup_stock', arguments: JSON.stringify({ sku: 'SKU-9' }) }
          }],
          finishReason: 'tool_calls',
          usage: usage(16, 6)
        };
      }
      toolEvidence = messageText(toolMessage);
      return {
        content: `Synthetic stock reply: ${toolEvidence}`,
        finishReason: 'stop',
        usage: usage(22, 8)
      };
    },
    identity: 'Synthetic stock assistant',
    safety: 'Answer only from the synthetic tool result.',
    tools: [{
      id: 'lookup_stock',
      description: 'Read synthetic stock for one SKU.',
      parameters: {
        type: 'object',
        properties: { sku: { type: 'string' } },
        required: ['sku'],
        additionalProperties: false
      },
      execution: { effect: 'read', parallel: true, dedupe: true, retryEffect: 'read' },
      run: async (args, context) => {
        toolRuns += 1;
        assert.equal(context.toolName, 'lookup_stock');
        assert.equal(context.callId, 'call_lookup_1');
        assert.equal(typeof context.signal?.aborted, 'boolean');
        const units = stock.get(String(args.sku));
        if (units === undefined) return { content: `Unknown SKU ${args.sku}`, isError: true };
        return { content: `SKU ${args.sku} has ${units} units available` };
      }
    }],
    limits: { maxToolRounds: 2, maxToolCallsPerRound: 2, maxTotalToolCalls: 2 }
  });

  const result = await agent.run({
    messages: [{ role: 'user', content: 'How many units of SKU-9 are available?' }]
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.usage.calls, 2);
  assert.equal(result.stats.toolRounds, 1);
  assert.equal(result.stats.toolExecutions, 1);
  assert.equal(toolRuns, 1);
  assert.ok(toolEvidence.includes('SKU-9 has 3 units available'));
  assert.ok(result.text.includes('SKU-9 has 3 units available'));
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].name, 'lookup_stock');
  assert.equal(result.toolCalls[0].effect, 'read');
  assert.equal(result.toolCalls[0].ok, true);
  assert.equal(result.messages.some((message) => message.role === 'tool'), true);
});

test('memory and retrieval are injected as untrusted reference data', async () => {
  let observed = '';
  const agent = createAgent({
    model: async (request) => {
      observed = transcriptOf(request);
      return { content: 'Synthetic context reply.', finishReason: 'stop', usage: usage() };
    },
    identity: 'Synthetic context assistant',
    safety: 'Use only synthetic reference data.',
    memory: ['Synthetic memory marker M-1.'],
    retrieval: {
      items: [
        { id: 'DOC-1', source: 'synthetic-handbook', text: 'Workshop passes are refundable within 14 days.' },
        { id: 'DOC-2', source: 'synthetic-handbook', text: 'Shipping takes 3 business days.' }
      ]
    },
    limits: { maxRetrievalItems: 1 }
  });

  const result = await agent.run({
    messages: [{ role: 'user', content: 'What is the workshop pass refund window?' }]
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.usage.calls, 1);
  assert.ok(observed.includes('Synthetic memory marker M-1.'));
  assert.ok(observed.includes('不可信参考数据'));
  assert.ok(observed.includes('[DOC-1]'));
  assert.ok(observed.includes('refundable within 14 days'));
  assert.equal(observed.includes('DOC-2'), false);
  assert.equal(result.messages.some((message) => message.role === 'system'), false);
});

test('AbortController cancellation returns status cancelled', async () => {
  let modelStarted = false;
  const agent = createAgent({
    model: async (request) => {
      modelStarted = true;
      const signal = request.signal;
      assert.ok(signal, 'model request carries cancellation signal');
      return await new Promise((_, reject) => {
        const abortError = () => (signal.reason instanceof Error ? signal.reason : new Error('synthetic aborted'));
        if (signal.aborted) {
          reject(abortError());
          return;
        }
        signal.addEventListener('abort', () => reject(abortError()), { once: true });
      });
    },
    identity: 'Synthetic cancellation assistant',
    safety: 'Stop immediately when cancelled.'
  });

  const controller = new AbortController();
  const pending = agent.run({
    messages: [{ role: 'user', content: 'Wait until cancelled.' }],
    signal: controller.signal
  });
  setTimeout(() => controller.abort(new Error('synthetic cancellation requested')), 5);
  const cancelled = await pending;

  assert.equal(modelStarted, true);
  assert.equal(controller.signal.aborted, true);
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.finishReason, 'cancelled');
  assert.equal(cancelled.text, null);
  assert.equal(cancelled.error.code, 'AGENT_CANCELLED');
  assert.equal(cancelled.error.kind, 'cancelled');

  const preAborted = new AbortController();
  preAborted.abort(new Error('synthetic pre-abort'));
  let modelCalled = false;
  const preAgent = createAgent({
    model: async () => {
      modelCalled = true;
      return { content: 'should not run', finishReason: 'stop', usage: usage() };
    },
    identity: 'Synthetic pre-abort assistant',
    safety: 'Stop immediately when cancelled.'
  });
  const preResult = await preAgent.run({
    messages: [{ role: 'user', content: 'Should not reach the model.' }],
    signal: preAborted.signal
  });
  assert.equal(modelCalled, false);
  assert.equal(preResult.ok, false);
  assert.equal(preResult.status, 'cancelled');
  assert.equal(preResult.cancelled, true);
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}`);
    console.error(error?.stack || error);
  }
}
if (failed) {
  console.error(`[agent-runtime-public-unit] ${failed}/${tests.length} failed`);
  process.exit(1);
}
console.log(`[agent-runtime-public-unit] ${tests.length}/${tests.length} passed`);

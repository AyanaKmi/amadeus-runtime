// Public model client unit test: wire construction and cancellation before any
// physical request. Uses only public tree modules and an in-process transport
// stub; no network, credentials or private files are required.
import assert from 'node:assert/strict';
import { chatCompletion as chatCompletionRaw, chatCompletionWithRetry as chatCompletionWithRetryRaw } from '../src/models/llm.js';
import { getClientIdentity, getSessionPrefix } from '../src/models/model-environment.js';
import { resetConfig, setConfig } from '../src/runtime/public-config.js';
import { resetTransport, setTransport } from '../src/runtime/transport.js';

// MA-12: chatCompletion requires an explicit skillManager (null = no extensions).
// These wire/cancellation tests exercise the no-extension mode.
const chatCompletion = (input, ...rest) => chatCompletionRaw({ skillManager: null, ...input }, ...rest);
const chatCompletionWithRetry = (input, ...rest) => chatCompletionWithRetryRaw({ skillManager: null, ...input }, ...rest);

function jsonResponse(payload) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
}

function successBody(model = 'synthetic-model') {
  return {
    id: 'chatcmpl-public-unit',
    model,
    choices: [{ message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
  };
}

function configureApi(extra = {}) {
  resetConfig();
  setConfig({
    api: {
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'test-key',
      model: 'synthetic-model',
      temperature: 0.7,
      timeoutMs: 5000,
      ...extra
    }
  });
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('adapter exposes the public client identity', () => {
  assert.equal(getClientIdentity(), 'amadeus-runtime/0.4');
  assert.equal(getSessionPrefix(), 'amadeus');
});

test('normal request constructs the wire body and returns the parsed response', async () => {
  configureApi();
  const calls = [];
  const tools = [{
    type: 'function',
    function: {
      name: 'lookup',
      description: 'Synthetic lookup tool',
      parameters: { type: 'object', properties: {} }
    }
  }];
  setTransport(async (url, options) => {
    calls.push({
      url: String(url),
      method: options?.method,
      headers: options?.headers,
      body: JSON.parse(String(options?.body)),
      signal: options?.signal
    });
    return jsonResponse(successBody());
  });
  try {
    const result = await chatCompletion({
      messages: [
        { role: 'system', content: 'You are a test assistant.' },
        { role: 'user', content: 'ping' }
      ],
      tools,
      toolChoice: 'auto',
      temperature: 0.2,
      maxTokens: 32
    });
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.equal(call.url, 'http://127.0.0.1:9/v1/chat/completions');
    assert.equal(call.method, 'POST');
    assert.equal(call.headers['content-type'], 'application/json');
    assert.equal(call.headers.authorization, 'Bearer test-key');
    assert.equal(call.body.model, 'synthetic-model');
    assert.equal(call.body.stream, false);
    assert.equal(call.body.temperature, 0.2);
    assert.equal(call.body.max_tokens, 32);
    assert.deepEqual(call.body.messages, [
      { role: 'system', content: 'You are a test assistant.' },
      { role: 'user', content: 'ping' }
    ]);
    assert.deepEqual(call.body.tools, tools);
    assert.equal(call.body.tool_choice, 'auto');
    assert.ok(call.signal instanceof AbortSignal);
    assert.equal(result.message.content, 'pong');
    assert.equal(result.finishReason, 'stop');
    assert.equal(result.usage.total_tokens, 12);
    assert.equal(result.model, 'synthetic-model');
  } finally {
    resetTransport();
    resetConfig();
  }
});

test('identity headers use the public adapter values', async () => {
  configureApi({ model: 'opencode-go/synthetic' });
  const calls = [];
  setTransport(async (url, options) => {
    calls.push({ url: String(url), headers: options?.headers });
    return jsonResponse(successBody('opencode-go/synthetic'));
  });
  try {
    const result = await chatCompletion({
      messages: [{ role: 'user', content: 'identity' }]
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers['user-agent'], getClientIdentity());
    assert.match(calls[0].headers['x-opencode-session'], new RegExp(`^${getSessionPrefix()}-`));
    assert.equal(result.message.content, 'pong');
  } finally {
    resetTransport();
    resetConfig();
  }
});

test('pre-aborted direct request makes zero physical requests and preserves the reason', async () => {
  configureApi();
  let physical = 0;
  let beforeRequestCalls = 0;
  setTransport(async () => {
    physical += 1;
    return jsonResponse(successBody());
  });
  try {
    const reason = Object.assign(new Error('caller aborted before start'), { code: 'TEST_PRE_ABORT' });
    const controller = new AbortController();
    controller.abort(reason);
    await assert.rejects(
      () => chatCompletion({
        messages: [{ role: 'user', content: 'never sent' }],
        signal: controller.signal,
        beforeRequest: () => { beforeRequestCalls += 1; }
      }),
      (error) => {
        assert.equal(error, reason);
        assert.equal(error.code, 'TEST_PRE_ABORT');
        return true;
      }
    );
    assert.equal(physical, 0);
    assert.equal(beforeRequestCalls, 0);
  } finally {
    resetTransport();
    resetConfig();
  }
});

test('abort during beforeRequest makes zero physical requests and preserves the reason', async () => {
  configureApi();
  let physical = 0;
  let beforeRequestCalls = 0;
  setTransport(async () => {
    physical += 1;
    return jsonResponse(successBody());
  });
  try {
    const reason = Object.assign(new Error('caller aborted in beforeRequest'), { code: 'TEST_BEFORE_ABORT' });
    const controller = new AbortController();
    await assert.rejects(
      () => chatCompletion({
        messages: [{ role: 'user', content: 'never sent' }],
        signal: controller.signal,
        beforeRequest: () => {
          beforeRequestCalls += 1;
          controller.abort(reason);
        }
      }),
      (error) => {
        assert.equal(error, reason);
        assert.equal(error.code, 'TEST_BEFORE_ABORT');
        return true;
      }
    );
    assert.equal(physical, 0);
    assert.equal(beforeRequestCalls, 1);
  } finally {
    resetTransport();
    resetConfig();
  }
});

test('pre-aborted retry wrapper makes zero physical requests and does not retry', async () => {
  configureApi();
  let physical = 0;
  let beforeRequestCalls = 0;
  setTransport(async () => {
    physical += 1;
    return jsonResponse(successBody());
  });
  try {
    const reason = Object.assign(new Error('caller aborted retry wrapper'), { code: 'TEST_RETRY_ABORT' });
    const controller = new AbortController();
    controller.abort(reason);
    await assert.rejects(
      () => chatCompletionWithRetry({
        messages: [{ role: 'user', content: 'never sent' }],
        signal: controller.signal,
        beforeRequest: () => { beforeRequestCalls += 1; }
      }, 2),
      (error) => {
        assert.equal(error, reason);
        return true;
      }
    );
    assert.equal(physical, 0);
    assert.equal(beforeRequestCalls, 0);
  } finally {
    resetTransport();
    resetConfig();
  }
});

test('abort in beforeRequest stops the retry wrapper without waiting or retrying', async () => {
  configureApi();
  let physical = 0;
  let beforeRequestCalls = 0;
  setTransport(async () => {
    physical += 1;
    return jsonResponse(successBody());
  });
  try {
    const reason = Object.assign(new Error('caller aborted before retry'), { code: 'TEST_RETRY_BEFORE_ABORT' });
    const controller = new AbortController();
    const startedAt = Date.now();
    await assert.rejects(
      () => chatCompletionWithRetry({
        messages: [{ role: 'user', content: 'never sent' }],
        signal: controller.signal,
        beforeRequest: () => {
          beforeRequestCalls += 1;
          controller.abort(reason);
        }
      }, 2),
      (error) => {
        assert.equal(error, reason);
        return true;
      }
    );
    assert.equal(physical, 0);
    assert.equal(beforeRequestCalls, 1);
    assert.ok(Date.now() - startedAt < 1000, 'cancellation must not sleep for retry backoff');
  } finally {
    resetTransport();
    resetConfig();
  }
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
  console.error(`[t02-models-public-unit] ${failed}/${tests.length} failed`);
  process.exit(1);
}
console.log(`[t02-models-public-unit] ${tests.length}/${tests.length} passed`);

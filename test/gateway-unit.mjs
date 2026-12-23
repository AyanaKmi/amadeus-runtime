// Model Gateway offline unit/contract tests.
// Zero external dependencies. Uses only os.tmpdir(), synthetic credentials and a
// local 127.0.0.1 HTTP stub; never contacts a real remote model or reads real keys.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createCredentialPort, createRuntimeContext, runStateOf
} from '../src/runtime/index.js';
import {
  createModelGateway, createProviderRegistry, createMockProvider,
  createOpenAICompatibleProvider, ModelError, normalizeModelRequest, normalizeUsage
} from '../src/runtime/gateway/index.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-gateway-unit-'));
const testFile = fileURLToPath(import.meta.url);
const publicRoot = path.resolve(path.dirname(testFile), '..');
const runtimes = [];
let checks = 0;
const check = async (name, fn) => { await fn(); checks += 1; console.log('PASS', name); };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const reject = async promise => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected promise rejection');
};

const syntheticKey = 'synthetic-gateway-key-0001';
const syntheticPromptMarker = 'prompt-marker-never-persist-0001';

function readTree(dir) {
  const out = [];
  const walk = current => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push({ path: full, text: fs.readFileSync(full, 'utf8') });
    }
  };
  walk(dir);
  return out;
}

function makeRuntime(name, { trace = false, apiKey, config = {} } = {}) {
  const dataDir = path.join(root, name);
  const traceConfig = { enabled: trace, sampleRate: 1, maxSpans: 128, failOpen: true, ...(config.trace || {}) };
  const runtime = createRuntimeContext({
    env: {},
    config: { dataDir, provider: 'mock', model: 'mock-model', ...config, trace: traceConfig },
    ...(apiKey !== undefined ? { apiKey } : {})
  });
  runtimes.push(runtime);
  return runtime;
}

function calculateTool(counter) {
  return {
    name: 'calculate',
    description: 'synthetic calculator',
    parameters: {
      type: 'object',
      properties: { expression: { type: 'string' } },
      required: ['expression'],
      additionalProperties: false
    },
    handler: () => { counter.value += 1; return 'should-not-run'; }
  };
}

function echoTool(counter) {
  return {
    name: 'echo',
    description: 'synthetic echo',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false
    },
    handler: () => { counter.value += 1; return 'should-not-run'; }
  };
}

async function startStub() {
  const requests = [];
  const counts = new Map();
  const timers = new Set();
  const sendRaw = (res, status, text, headers = {}) => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(text),
      ...headers
    });
    res.end(text);
  };
  const sendJson = (res, status, value, headers = {}) => sendRaw(res, status, JSON.stringify(value), headers);
  const sendDelayed = (ms, fn) => {
    const timer = setTimeout(() => { timers.delete(timer); try { fn(); } catch { /* client may be gone */ } }, ms);
    timers.add(timer);
  };
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      let json = null;
      try { json = JSON.parse(body); } catch { /* non-JSON request */ }
      const record = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
        json,
        index: requests.length + 1
      };
      requests.push(record);
      const model = json?.model;
      const count = (counts.get(model) || 0) + 1;
      counts.set(model, count);
      const messages = Array.isArray(json?.messages) ? json.messages : [];
      const lastUser = [...messages].reverse().find(message => message.role === 'user');
      const userText = lastUser?.content ?? '';
      const ok = (content, usage) => sendJson(res, 200, {
        id: 'chatcmpl-stub-1',
        object: 'chat.completion',
        model,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        ...(usage !== undefined ? { usage } : {})
      });
      switch (model) {
        case 'ok-model':
          ok(`stub answer: ${userText}`, {
            prompt_tokens: 11,
            completion_tokens: 7,
            total_tokens: 18,
            prompt_tokens_details: { cached_tokens: 3 },
            completion_tokens_details: { reasoning_tokens: 2 }
          });
          break;
        case 'partial-usage-model':
          ok('partial usage', { prompt_tokens: 4 });
          break;
        case 'no-usage-model':
          ok('no usage');
          break;
        case 'tool-model':
          sendJson(res, 200, {
            id: 'chatcmpl-tool-1',
            model,
            choices: [{
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{
                  id: 'call-abc',
                  type: 'function',
                  function: { name: 'calculate', arguments: JSON.stringify({ expression: '6*7' }) }
                }]
              },
              finish_reason: 'tool_calls'
            }],
            usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
          });
          break;
        case 'tool-result-model':
          ok('stub final: tool result received', { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 });
          break;
        case 'rate-model':
          sendJson(res, 429, { error: { code: 'rate_limit_exceeded', type: 'rate_limit_error', message: 'rate limited' } }, { 'retry-after': '0' });
          break;
        case 'flaky-model':
          if (count <= 2) {
            sendJson(res, 429, { error: { code: 'rate_limit_exceeded', type: 'rate_limit_error' } }, { 'retry-after': '0' });
          } else {
            ok('flaky recovered', { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 });
          }
          break;
        case 'server-error-model':
          sendJson(res, 500, { error: { code: 'server_error', type: 'server_error', message: 'upstream exploded' } });
          break;
        case 'bad-request-model':
          sendJson(res, 400, { error: { code: 'invalid_request_error', type: 'invalid_request_error', message: 'bad' } });
          break;
        case 'unauthorized-model':
          sendJson(res, 401, {
            error: {
              code: 'invalid_api_key',
              type: 'authentication_error',
              message: `Incorrect API key provided: ${syntheticKey}; prompt: ${syntheticPromptMarker}`
            }
          }, { 'x-request-id': syntheticKey });
          break;
        case 'echo-key-model':
          sendJson(res, 200, {
            id: syntheticKey,
            model: syntheticKey,
            choices: [{ index: 0, message: { role: 'assistant', content: 'echo key id' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
          }, { 'x-request-id': syntheticKey });
          break;
        case 'bad-json-model':
          sendRaw(res, 200, '{"choices": [');
          break;
        case 'empty-body-model':
          sendRaw(res, 200, '');
          break;
        case 'bad-args-model':
          sendJson(res, 200, {
            id: 'chatcmpl-bad-args',
            model,
            choices: [{
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{
                  id: 'call-bad', type: 'function',
                  function: { name: 'calculate', arguments: '{"expression":' }
                }]
              },
              finish_reason: 'tool_calls'
            }]
          });
          break;
        case 'array-args-model':
          sendJson(res, 200, {
            id: 'chatcmpl-array-args',
            model,
            choices: [{
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{
                  id: 'call-array', type: 'function',
                  function: { name: 'calculate', arguments: '[1,2]' }
                }]
              },
              finish_reason: 'tool_calls'
            }]
          });
          break;
        case 'null-args-model':
          sendJson(res, 200, {
            id: 'chatcmpl-null-args',
            model,
            choices: [{
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{
                  id: 'call-null', type: 'function',
                  function: { name: 'calculate', arguments: 'null' }
                }]
              },
              finish_reason: 'tool_calls'
            }]
          });
          break;
        case 'slow-model':
          sendDelayed(250, () => ok('slow done', { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }));
          break;
        default:
          sendJson(res, 404, { error: { code: 'model_not_found', type: 'not_found_error' } });
      }
    });
  });
  await new Promise((resolve, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  return {
    requests,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    async close() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise(resolve => server.close(() => resolve()));
    }
  };
}

let stub = null;
try {
  stub = await startStub();

  await check('1 registry register/get/list/duplicate/replace/remove/clear lifecycle', async () => {
    const registry = createProviderRegistry();
    const mock = createMockProvider({ id: 'mock-a' });
    assert.equal(registry.has('mock-a'), false);
    assert.throws(() => registry.get('mock-a'), error => error instanceof ModelError && error.code === 'PROVIDER_NOT_FOUND' && error.providerId === 'mock-a');
    assert.equal(registry.register('mock-a', mock), mock);
    assert.equal(registry.has('mock-a'), true);
    assert.equal(registry.get('mock-a'), mock);
    const listed = registry.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0], mock);
    assert.equal(listed[0].id, 'mock-a');
    assert.equal(listed[0].kind, 'mock');
    assert.deepEqual(listed[0].capabilities, { tools: true, streaming: false });
    assert.ok(Object.isFrozen(listed[0]));
    assert.throws(() => registry.register('mock-a', createMockProvider({ id: 'mock-a' })), error => error.code === 'PROVIDER_EXISTS');

    const retireable = id => {
      let closed = 0;
      const provider = {
        id,
        kind: 'mock',
        capabilities: { tools: false, streaming: false },
        async complete() { throw new ModelError('INVALID_REQUEST', { providerId: id }); },
        close() { closed += 1; }
      };
      return { provider, get closedCount() { return closed; } };
    };
    const first = retireable('life');
    registry.register('life', first.provider);
    const second = retireable('life');
    registry.register('life', second.provider, { replace: true });
    assert.equal(first.closedCount, 1);
    assert.equal(second.closedCount, 0);
    assert.equal(registry.get('life'), second.provider);
    assert.equal(registry.remove('life'), true);
    assert.equal(second.closedCount, 1);
    assert.equal(registry.has('life'), false);
    assert.throws(() => registry.remove('life'), error => error.code === 'PROVIDER_NOT_FOUND');

    const third = retireable('clear-a');
    const fourth = retireable('clear-b');
    registry.register('clear-a', third.provider);
    registry.register('clear-b', fourth.provider);
    assert.equal(registry.clear(), 3);
    assert.equal(third.closedCount, 1);
    assert.equal(fourth.closedCount, 1);
    assert.equal(registry.list().length, 0);

    const fromMap = createProviderRegistry({ providers: { mapped: createMockProvider({ id: 'mapped' }) } });
    assert.equal(fromMap.has('mapped'), true);
    const fromArray = createProviderRegistry({ providers: [createMockProvider({ id: 'listed' })] });
    assert.equal(fromArray.has('listed'), true);
  });

  await check('2 registry invalid provider, unknown id and closed lifecycle', async () => {
    const registry = createProviderRegistry();
    const mock = createMockProvider({ id: 'ok' });
    assert.throws(() => registry.register('bad id', mock), error => error.code === 'CONFIG_ERROR');
    assert.throws(() => registry.register('ok', { ...mock, id: 'other' }), error => error.code === 'CONFIG_ERROR');
    assert.throws(
      () => registry.register('ok', { id: 'ok', kind: 'mock', capabilities: { tools: true, streaming: true }, complete: async () => {} }),
      error => error.code === 'CONFIG_ERROR'
    );
    assert.throws(() => registry.register('ok', { id: 'ok', kind: 'mock', capabilities: { tools: true, streaming: false } }), error => error.code === 'CONFIG_ERROR');
    assert.throws(() => createProviderRegistry({ providers: 'nope' }), error => error.code === 'CONFIG_ERROR');
    registry.register('ok', mock);
    registry.close();
    assert.equal(registry.closed, true);
    assert.equal(registry.has('ok'), false);
    assert.throws(() => registry.get('ok'), error => error.code === 'PROVIDER_NOT_FOUND');
    assert.throws(() => registry.register('ok', mock), error => error.code === 'CONFIG_ERROR');
    registry.close();
  });

  await check('3 gateway provider wiring, missing provider, duplicate registration and close', async () => {
    const runtime = makeRuntime('gw-wiring');
    const gateway = createModelGateway({ runtime, providers: [createMockProvider({ id: 'mock' })] });
    assert.equal(gateway.defaultProvider, 'mock');
    const response = await gateway.complete({ model: 'mock-model', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(response.providerId, 'mock');
    assert.equal(response.mock, true);
    const missing = await reject(gateway.complete({
      providerId: 'missing', model: 'mock-model', messages: [{ role: 'user', content: 'hi' }]
    }));
    assert.equal(missing.code, 'PROVIDER_NOT_FOUND');
    assert.equal(missing.retryable, false);
    assert.throws(() => gateway.registerProvider('mock', createMockProvider({ id: 'mock' })), error => error.code === 'PROVIDER_EXISTS');
    const replacement = createMockProvider({ id: 'mock' });
    gateway.registerProvider('mock', replacement, { replace: true });
    assert.equal(gateway.registry.get('mock'), replacement);
    assert.throws(() => createModelGateway({ runtime: {} }), error => error.code === 'CONFIG_ERROR');
    assert.throws(() => createModelGateway({ runtime, defaultProvider: 'bad id' }), error => error.code === 'CONFIG_ERROR');
    assert.throws(() => createModelGateway({ runtime, retry: { maxRetries: -1 } }), error => error.code === 'CONFIG_ERROR');
    assert.throws(() => createModelGateway({ runtime, budget: { maxOutputTokens: 0 } }), error => error.code === 'CONFIG_ERROR');
    const closedGateway = createModelGateway({ runtime, providers: [createMockProvider({ id: 'mock' })] });
    assert.deepEqual(closedGateway.close(), { ok: true });
    assert.equal(closedGateway.closed, true);
    const closedError = await reject(closedGateway.complete({ model: 'mock-model', messages: [{ role: 'user', content: 'hi' }] }));
    assert.equal(closedError.code, 'CONFIG_ERROR');
    assert.deepEqual(closedGateway.close(), { ok: true });
  });

  await check('4 mock text response consumes request, sets mock:true and keeps missing usage null', async () => {
    const runtime = makeRuntime('mock-text');
    const gateway = createModelGateway({ runtime, providers: [createMockProvider({ id: 'mock' })] });
    const response = await gateway.complete({
      model: 'mock-model',
      messages: [{ role: 'system', content: 'synthetic system' }, { role: 'user', content: 'hello gateway' }]
    });
    assert.equal(response.mock, true);
    assert.equal(response.providerId, 'mock');
    assert.equal(response.model, 'mock-model');
    assert.match(response.content, /hello gateway/);
    assert.deepEqual(response.toolCalls, []);
    assert.deepEqual(response.usage, { inputTokens: null, outputTokens: null, totalTokens: null, source: 'missing' });
    assert.equal(response.stopReason, 'stop');
    assert.equal(typeof response.id, 'string');
    assert.deepEqual(
      Object.keys(response).sort(),
      ['content', 'id', 'mock', 'model', 'providerId', 'stopReason', 'toolCalls', 'usage']
    );
    const emptyText = await gateway.complete({ model: 'mock-model', messages: [{ role: 'user', content: '' }] });
    assert.match(emptyText.content, /no user text/);
  });

  await check('5 mock single tool call derives arguments from request.tools', async () => {
    const runtime = makeRuntime('mock-tool-single');
    const gateway = createModelGateway({ runtime, providers: [createMockProvider({ id: 'mock' })] });
    const counter = { value: 0 };
    const tools = [calculateTool(counter)];
    const response = await gateway.complete({
      model: 'mock-model',
      messages: [{ role: 'user', content: 'Please calculate 6 * 7' }],
      tools
    });
    assert.equal(counter.value, 0);
    assert.equal(response.toolCalls.length, 1);
    assert.equal(response.toolCalls[0].name, 'calculate');
    assert.deepEqual(response.toolCalls[0].arguments, { expression: '6 * 7' });
    assert.equal(response.stopReason, 'tool_calls');
    assert.match(response.toolCalls[0].id, /^mock-call-/);
    assert.equal(response.mock, true);

    const openAiShape = [{
      type: 'function',
      function: {
        name: 'calculate',
        description: 'synthetic calculator',
        parameters: { type: 'object', properties: { expression: { type: 'string' } }, required: ['expression'] }
      }
    }];
    const second = await gateway.complete({
      model: 'mock-model',
      messages: [{ role: 'user', content: 'calculate 1+2' }],
      tools: openAiShape,
      toolChoice: { type: 'function', function: { name: 'calculate' } }
    });
    assert.equal(second.toolCalls.length, 1);
    assert.deepEqual(second.toolCalls[0].arguments, { expression: '1+2' });

    const textOnly = await gateway.complete({
      model: 'mock-model',
      messages: [{ role: 'user', content: 'no tools please' }],
      tools,
      toolChoice: 'none'
    });
    assert.equal(textOnly.toolCalls.length, 0);
    assert.match(textOnly.content, /no tools please/);
  });

  await check('6 mock multi-tool call returns unique ids and schema arguments', async () => {
    const runtime = makeRuntime('mock-tool-multi');
    const gateway = createModelGateway({ runtime, providers: [createMockProvider({ id: 'mock' })] });
    const counter = { value: 0 };
    const response = await gateway.complete({
      model: 'mock-model',
      messages: [{ role: 'user', content: 'Please echo this and calculate 2 + 3' }],
      tools: [echoTool(counter), calculateTool(counter)]
    });
    assert.equal(counter.value, 0);
    assert.equal(response.toolCalls.length, 2);
    assert.deepEqual(response.toolCalls.map(call => call.name), ['echo', 'calculate']);
    assert.equal(new Set(response.toolCalls.map(call => call.id)).size, 2);
    assert.match(response.toolCalls[0].arguments.text, /Please echo this and calculate 2 \+ 3/);
    assert.deepEqual(response.toolCalls[1].arguments, { expression: '2 + 3' });
    assert.equal(response.stopReason, 'tool_calls');

    const forced = await gateway.complete({
      model: 'mock-model',
      messages: [{ role: 'user', content: 'ignore me' }],
      tools: [echoTool(counter), calculateTool(counter)],
      metadata: { mock: { scenario: 'multi-tool', toolNames: ['calculate', 'echo'] } }
    });
    assert.deepEqual(forced.toolCalls.map(call => call.name), ['calculate', 'echo']);
  });

  await check('7 mock tool result backfill depends on actual result content and never executes tools', async () => {
    const runtime = makeRuntime('mock-tool-result');
    const gateway = createModelGateway({ runtime, providers: [createMockProvider({ id: 'mock' })] });
    const counter = { value: 0 };
    const tools = [calculateTool(counter)];
    const base = [
      { role: 'user', content: 'calculate 6*7' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'calculate', arguments: { expression: '6*7' } }] }
    ];
    const ok = await gateway.complete({
      model: 'mock-model',
      messages: [...base, { role: 'tool', toolCallId: 'call-1', name: 'calculate', content: '42' }],
      tools
    });
    assert.match(ok.content, /calculate/);
    assert.match(ok.content, /42/);
    assert.doesNotMatch(ok.content, /failed/);
    assert.deepEqual(ok.toolCalls, []);
    assert.equal(ok.stopReason, 'stop');

    const failed = await gateway.complete({
      model: 'mock-model',
      messages: [...base, { role: 'tool', toolCallId: 'call-1', name: 'calculate', content: 'ERROR: synthetic backend rejection' }],
      tools
    });
    assert.match(failed.content, /failed/);
    assert.match(failed.content, /synthetic backend rejection/);
    assert.notEqual(failed.content, ok.content);
    assert.equal(counter.value, 0);
  });

  await check('8 gateway invalid requests are rejected before provider work', async () => {
    const runtime = makeRuntime('invalid-requests');
    let calls = 0;
    const gateway = createModelGateway({
      runtime,
      providers: [createMockProvider({ id: 'mock', onCall: () => { calls += 1; } })]
    });
    const user = { role: 'user', content: 'x' };
    const validTool = {
      name: 'calculate',
      parameters: { type: 'object', properties: { expression: { type: 'string' } } }
    };
    const cases = [
      { providerId: 'mock', messages: [user] },
      { providerId: 'mock', model: 'mock-model', messages: [] },
      { providerId: 'mock', model: 'mock-model', messages: [{ role: 'tool', content: 'x' }] },
      { providerId: 'mock', model: 'mock-model', messages: [{ role: 'bogus', content: 'x' }] },
      { providerId: 'mock', model: 'mock-model', messages: [user], tools: [{ name: 'bad name' }] },
      { providerId: 'mock', model: 'mock-model', messages: [user], tools: [validTool], toolChoice: { name: 'missing' } },
      { providerId: 'mock', model: 'mock-model', messages: [user], toolChoice: 'required' },
      {
        providerId: 'mock', model: 'mock-model',
        messages: [{ role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'calculate', arguments: [] }] }, user]
      },
      { providerId: 'mock', model: 'mock-model', messages: [user], maxOutputTokens: 0 },
      { providerId: 'mock', model: 'mock-model', messages: [user], temperature: 9 },
      { providerId: 'mock', model: 'mock-model', messages: [user], metadata: { mock: { scenario: 'not-a-scenario' } } }
    ];
    for (const request of cases) {
      const error = await reject(gateway.complete(request));
      assert.equal(error.code, 'INVALID_REQUEST', JSON.stringify(request).slice(0, 80));
      assert.equal(error.retryable, false);
    }
    assert.equal(calls, 0);

    let noToolCalls = 0;
    const noToolsGateway = createModelGateway({
      runtime,
      providers: [createMockProvider({ id: 'notools', capabilities: { tools: false }, onCall: () => { noToolCalls += 1; } })]
    });
    const noToolsError = await reject(noToolsGateway.complete({
      providerId: 'notools', model: 'mock-model', messages: [user], tools: [validTool]
    }));
    assert.equal(noToolsError.code, 'INVALID_REQUEST');
    assert.equal(noToolCalls, 0);
  });

  await check('9 mock transient failures are retried and recover within bounds', async () => {
    const runtime = makeRuntime('mock-retries');
    let calls = 0;
    const gateway = createModelGateway({
      runtime,
      providers: [createMockProvider({
        id: 'mock', transientFailures: 2, transientCode: 'PROVIDER_ERROR',
        onCall: () => { calls += 1; }
      })],
      retry: { maxRetries: 2, baseDelayMs: 0, maxDelayMs: 0 }
    });
    const response = await gateway.complete({ model: 'mock-model', messages: [{ role: 'user', content: 'after retry' }] });
    assert.equal(calls, 3);
    assert.match(response.content, /after retry/);

    let rateCalls = 0;
    const rateGateway = createModelGateway({
      runtime: makeRuntime('mock-retries-rate'),
      providers: [createMockProvider({
        id: 'mock', transientFailures: 1, transientCode: 'RATE_LIMITED',
        onCall: () => { rateCalls += 1; }
      })],
      retry: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 }
    });
    const rateResponse = await rateGateway.complete({ model: 'mock-model', messages: [{ role: 'user', content: 'rate retry' }] });
    assert.equal(rateCalls, 2);
    assert.match(rateResponse.content, /rate retry/);
  });

  await check('10 retry hard cap and non-retryable error codes are enforced', async () => {
    const runtime = makeRuntime('retry-cap');
    let calls = 0;
    const alwaysError = {
      id: 'always',
      kind: 'custom',
      capabilities: { tools: false, streaming: false },
      async complete() {
        calls += 1;
        throw new ModelError('PROVIDER_ERROR', { providerId: 'always' });
      }
    };
    const gateway = createModelGateway({
      runtime,
      providers: [alwaysError],
      defaultProvider: 'always',
      retry: { maxRetries: 100, baseDelayMs: 0, maxDelayMs: 0 }
    });
    const capped = await reject(gateway.complete({ model: 'm', messages: [{ role: 'user', content: 'x' }] }));
    assert.equal(capped.code, 'PROVIDER_ERROR');
    assert.equal(capped.retryable, true);
    assert.equal(calls, 6); // default hard cap: max 5 retries = 6 total attempts

    for (const code of ['TIMEOUT', 'CANCELLED', 'INVALID_REQUEST', 'MALFORMED_RESPONSE', 'UNAUTHORIZED']) {
      let attempts = 0;
      const provider = {
        id: 'never',
        kind: 'custom',
        capabilities: { tools: false, streaming: false },
        async complete() {
          attempts += 1;
          throw new ModelError(code, { providerId: 'never' });
        }
      };
      const nonRetryGateway = createModelGateway({
        runtime,
        providers: [provider],
        defaultProvider: 'never',
        retry: { maxRetries: 2, baseDelayMs: 0, maxDelayMs: 0 }
      });
      const error = await reject(nonRetryGateway.complete({ model: 'm', messages: [{ role: 'user', content: 'x' }] }));
      assert.equal(error.code, code);
      assert.equal(error.retryable, false);
      assert.equal(attempts, 1, code);
    }
  });

  await check('11 gateway timeout and active cancellation are not retried', async () => {
    const runtime = makeRuntime('mock-timeout');
    let calls = 0;
    const gateway = createModelGateway({
      runtime,
      providers: [createMockProvider({ id: 'mock', delayMs: 300, onCall: () => { calls += 1; } })],
      retry: { maxRetries: 2, baseDelayMs: 0, maxDelayMs: 0 }
    });
    const timeout = await reject(gateway.complete(
      { model: 'mock-model', messages: [{ role: 'user', content: 'slow' }] },
      { timeoutMs: 25 }
    ));
    assert.equal(timeout.code, 'TIMEOUT');
    assert.equal(timeout.retryable, false);
    assert.equal(calls, 1);

    calls = 0;
    const controller = new AbortController();
    const pending = gateway.complete({
      model: 'mock-model',
      messages: [{ role: 'user', content: 'cancel me' }],
      signal: controller.signal
    }).then(value => ({ ok: true, value }), error => ({ ok: false, error }));
    setTimeout(() => controller.abort(), 20);
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'CANCELLED');
    assert.equal(result.error.retryable, false);
    assert.equal(calls, 1);
  });

  await check('12 mock scenarios: malformed, invalid-request, empty and over-budget', async () => {
    const runtime = makeRuntime('mock-scenarios');
    let calls = 0;
    const gateway = createModelGateway({
      runtime,
      providers: [createMockProvider({ id: 'mock', onCall: () => { calls += 1; } })],
      retry: { maxRetries: 2, baseDelayMs: 0, maxDelayMs: 0 }
    });
    for (const scenario of ['malformed', 'invalid-arguments']) {
      const before = calls;
      const error = await reject(gateway.complete({
        model: 'mock-model',
        messages: [{ role: 'user', content: 'x' }],
        metadata: { mock: { scenario } }
      }));
      assert.equal(error.code, 'MALFORMED_RESPONSE');
      assert.equal(error.retryable, false);
      assert.equal(calls - before, 1);
    }
    const beforeInvalid = calls;
    const invalidRequest = await reject(gateway.complete({
      model: 'mock-model',
      messages: [{ role: 'user', content: 'x' }],
      metadata: { mock: { scenario: 'invalid-request' } }
    }));
    assert.equal(invalidRequest.code, 'INVALID_REQUEST');
    assert.equal(calls - beforeInvalid, 1);

    const empty = await gateway.complete({
      model: 'mock-model',
      messages: [{ role: 'user', content: 'empty please' }],
      metadata: { mock: { scenario: 'empty' } }
    });
    assert.equal(empty.content, '');
    assert.deepEqual(empty.toolCalls, []);
    assert.equal(empty.mock, true);

    const beforeBudget = calls;
    const budget = await reject(gateway.complete({
      model: 'mock-model',
      messages: [{ role: 'user', content: 'over budget please' }],
      metadata: { mock: { scenario: 'over-budget' } }
    }));
    assert.equal(budget.code, 'BUDGET_EXHAUSTED');
    assert.equal(budget.retryable, false);
    assert.equal(calls - beforeBudget, 1);
  });

  await check('13 gateway budget precheck, purpose profile reuse and response-byte cap', async () => {
    const runtime = makeRuntime('budget-precheck');
    let calls = 0;
    const gateway = createModelGateway({
      runtime,
      providers: [createMockProvider({ id: 'mock', onCall: () => { calls += 1; } })],
      retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 },
      budget: { maxOutputTokens: 5 }
    });
    const precheck = await reject(gateway.complete({
      model: 'mock-model',
      messages: [{ role: 'user', content: 'x' }],
      maxOutputTokens: 6
    }));
    assert.equal(precheck.code, 'BUDGET_EXHAUSTED');
    assert.equal(precheck.retryable, false);
    assert.equal(calls, 0);

    let growthCalls = 0;
    const growthGateway = createModelGateway({
      runtime: makeRuntime('budget-purpose'),
      providers: [createMockProvider({
        id: 'growth-mock',
        usage: { inputTokens: 1, outputTokens: 9000, totalTokens: 9001, source: 'provider' },
        onCall: () => { growthCalls += 1; }
      })],
      defaultProvider: 'growth-mock',
      retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 },
      budget: { purposeId: 'growth' }
    });
    const growth = await reject(growthGateway.complete({
      model: 'mock-model', messages: [{ role: 'user', content: 'x' }]
    }));
    assert.equal(growth.code, 'BUDGET_EXHAUSTED');
    assert.equal(growthCalls, 1);

    const unknownPurposeGateway = createModelGateway({
      runtime: makeRuntime('budget-unknown-purpose'),
      providers: [createMockProvider({ id: 'mock' })],
      retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 },
      budget: { purposeId: 'not-a-profile' }
    });
    const unknownPurpose = await reject(unknownPurposeGateway.complete({
      model: 'mock-model', messages: [{ role: 'user', content: 'x' }]
    }));
    assert.equal(unknownPurpose.code, 'CONFIG_ERROR');

    const bytesGateway = createModelGateway({
      runtime: makeRuntime('budget-bytes'),
      providers: [createMockProvider({ id: 'mock' })],
      retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 },
      budget: { maxResponseBytes: 40 }
    });
    const bytes = await reject(bytesGateway.complete({
      model: 'mock-model',
      messages: [{ role: 'user', content: 'this user text guarantees the mock response exceeds forty bytes' }],
      maxOutputTokens: 1
    }));
    assert.equal(bytes.code, 'BUDGET_EXHAUSTED');
  });

  function makeStubProvider(overrides = {}) {
    return createOpenAICompatibleProvider({
      id: 'stub-openai',
      baseUrl: stub.baseUrl,
      credentialPort: createCredentialPort({ apiKey: syntheticKey, env: {} }),
      timeoutMs: 2000,
      ...overrides
    });
  }

  await check('14 openai-compatible normal text roundtrip against local stub', async () => {
    const runtime = makeRuntime('openai-text');
    const provider = makeStubProvider();
    const gateway = createModelGateway({
      runtime, providers: [provider], defaultProvider: 'stub-openai',
      retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 }
    });
    const before = stub.requests.length;
    const response = await gateway.complete({
      model: 'ok-model',
      messages: [{ role: 'system', content: 'system prompt' }, { role: 'user', content: 'hello stub' }],
      maxOutputTokens: 123,
      temperature: 0.2
    });
    assert.equal(stub.requests.length, before + 1);
    const request = stub.requests[stub.requests.length - 1];
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/v1/chat/completions');
    assert.equal(request.headers.authorization, `Bearer ${syntheticKey}`);
    assert.equal(request.body.includes(syntheticKey), false);
    assert.equal(request.url.includes(syntheticKey), false);
    assert.deepEqual(request.json, {
      model: 'ok-model',
      messages: [{ role: 'system', content: 'system prompt' }, { role: 'user', content: 'hello stub' }],
      stream: false,
      max_tokens: 123,
      temperature: 0.2
    });
    assert.equal(response.providerId, 'stub-openai');
    assert.equal(response.model, 'ok-model');
    assert.match(response.content, /hello stub/);
    assert.equal('mock' in response, false);
    assert.equal(response.stopReason, 'stop');
    assert.deepEqual(response.toolCalls, []);
    assert.deepEqual(response.usage, { inputTokens: 11, outputTokens: 7, totalTokens: 18, source: 'provider' });
    assert.deepEqual(
      Object.keys(response).sort(),
      ['content', 'id', 'model', 'providerId', 'stopReason', 'toolCalls', 'usage']
    );
    assert.equal(response.usage.prompt_tokens, undefined);
  });

  await check('15 openai-compatible tool call roundtrip serializes tool_calls/tool_call_id and parses arguments', async () => {
    const runtime = makeRuntime('openai-tools');
    let handlerCalls = 0;
    const tools = [{
      type: 'function',
      function: {
        name: 'calculate',
        description: 'synthetic calculator',
        parameters: {
          type: 'object',
          properties: { expression: { type: 'string' } },
          required: ['expression'],
          additionalProperties: false
        }
      },
      handler: () => { handlerCalls += 1; return 'should-not-run'; }
    }];
    const gateway = createModelGateway({
      runtime, providers: [makeStubProvider()], defaultProvider: 'stub-openai',
      retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 }
    });
    const before = stub.requests.length;
    const first = await gateway.complete({
      model: 'tool-model',
      messages: [{ role: 'user', content: 'calculate 6*7' }],
      tools,
      toolChoice: { type: 'function', function: { name: 'calculate' } }
    });
    const toolRequest = stub.requests[before];
    assert.equal(JSON.stringify(toolRequest.json).includes('handler'), false);
    assert.deepEqual(toolRequest.json.tools, [{
      type: 'function',
      function: {
        name: 'calculate',
        description: 'synthetic calculator',
        parameters: tools[0].function.parameters
      }
    }]);
    assert.deepEqual(toolRequest.json.tool_choice, { type: 'function', function: { name: 'calculate' } });
    assert.equal(first.stopReason, 'tool_calls');
    assert.equal(first.content, '');
    assert.deepEqual(first.toolCalls, [{ id: 'call-abc', name: 'calculate', arguments: { expression: '6*7' } }]);
    assert.deepEqual(first.usage, { inputTokens: 3, outputTokens: 2, totalTokens: 5, source: 'provider' });

    const second = await gateway.complete({
      model: 'tool-result-model',
      messages: [
        { role: 'user', content: 'calculate 6*7' },
        { role: 'assistant', content: '', toolCalls: first.toolCalls },
        { role: 'tool', toolCallId: first.toolCalls[0].id, name: 'calculate', content: '42' }
      ],
      tools
    });
    const followUp = stub.requests[before + 1];
    const assistantMessage = followUp.json.messages[1];
    assert.deepEqual(assistantMessage.tool_calls, [{
      id: 'call-abc',
      type: 'function',
      function: { name: 'calculate', arguments: '{"expression":"6*7"}' }
    }]);
    assert.deepEqual(followUp.json.messages[2], {
      role: 'tool', tool_call_id: 'call-abc', content: '42', name: 'calculate'
    });
    assert.equal(second.content, 'stub final: tool result received');
    assert.equal(second.stopReason, 'stop');
    assert.equal(handlerCalls, 0);
    assert.equal(stub.requests.length, before + 2);
  });

  await check('16 openai-compatible usage normalization keeps missing fields null', async () => {
    const runtime = makeRuntime('openai-usage');
    const gateway = createModelGateway({
      runtime, providers: [makeStubProvider()], defaultProvider: 'stub-openai',
      retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 }
    });
    const full = await gateway.complete({ model: 'ok-model', messages: [{ role: 'user', content: 'usage full' }] });
    assert.deepEqual(full.usage, { inputTokens: 11, outputTokens: 7, totalTokens: 18, source: 'provider' });
    assert.deepEqual(Object.keys(full.usage).sort(), ['inputTokens', 'outputTokens', 'source', 'totalTokens']);

    const partial = await gateway.complete({ model: 'partial-usage-model', messages: [{ role: 'user', content: 'partial' }] });
    assert.deepEqual(partial.usage, { inputTokens: 4, outputTokens: null, totalTokens: null, source: 'provider' });

    const none = await gateway.complete({ model: 'no-usage-model', messages: [{ role: 'user', content: 'none' }] });
    assert.deepEqual(none.usage, { inputTokens: null, outputTokens: null, totalTokens: null, source: 'missing' });

    assert.deepEqual(normalizeUsage({ prompt_tokens: 9 }), { inputTokens: null, outputTokens: null, totalTokens: null, source: 'missing' });
    assert.deepEqual(normalizeUsage({ inputTokens: -1, outputTokens: 3.5 }), { inputTokens: null, outputTokens: null, totalTokens: null, source: 'missing' });
  });

  await check('17 openai-compatible 401 is normalized without leaking provider body or credential', async () => {
    const runtime = makeRuntime('openai-401');
    const gateway = createModelGateway({
      runtime, providers: [makeStubProvider()], defaultProvider: 'stub-openai',
      retry: { maxRetries: 2, baseDelayMs: 0, maxDelayMs: 0 }
    });
    const before = stub.requests.length;
    const error = await reject(gateway.complete({
      model: 'unauthorized-model',
      messages: [{ role: 'user', content: 'x' }]
    }));
    assert.equal(error instanceof ModelError, true);
    assert.equal(error.code, 'UNAUTHORIZED');
    assert.equal(error.retryable, false);
    assert.equal(error.status, 401);
    assert.equal(error.providerId, 'stub-openai');
    assert.equal(error.providerCode, 'invalid_api_key');
    assert.equal(error.requestId, null);
    const serialized = `${error.message} ${JSON.stringify(error)}`;
    assert.equal(serialized.includes(syntheticKey), false);
    assert.equal(serialized.includes(syntheticPromptMarker), false);
    assert.equal(serialized.includes('Incorrect API key provided'), false);
    assert.equal(stub.requests.length, before + 1); // 401 is not retried
  });

  await check('18 openai-compatible 429/5xx retries, 400 mapping and recovery', async () => {
    const runtime = makeRuntime('openai-http-errors');
    const provider = makeStubProvider();
    const makeGateway = maxRetries => createModelGateway({
      runtime, providers: [provider], defaultProvider: 'stub-openai',
      retry: { maxRetries, baseDelayMs: 0, maxDelayMs: 0 }
    });
    let before = stub.requests.length;
    const rate = await reject(makeGateway(1).complete({ model: 'rate-model', messages: [{ role: 'user', content: 'x' }] }));
    assert.equal(rate.code, 'RATE_LIMITED');
    assert.equal(rate.retryable, true);
    assert.equal(rate.status, 429);
    assert.equal(rate.providerCode, 'rate_limit_exceeded');
    assert.equal(rate.retryAfterMs, 0);
    assert.equal(stub.requests.length - before, 2);

    before = stub.requests.length;
    const server = await reject(makeGateway(1).complete({ model: 'server-error-model', messages: [{ role: 'user', content: 'x' }] }));
    assert.equal(server.code, 'PROVIDER_ERROR');
    assert.equal(server.retryable, true);
    assert.equal(server.status, 500);
    assert.equal(stub.requests.length - before, 2);

    before = stub.requests.length;
    const bad = await reject(makeGateway(0).complete({ model: 'bad-request-model', messages: [{ role: 'user', content: 'x' }] }));
    assert.equal(bad.code, 'INVALID_REQUEST');
    assert.equal(bad.retryable, false);
    assert.equal(bad.status, 400);
    assert.equal(stub.requests.length - before, 1);

    before = stub.requests.length;
    const recovered = await makeGateway(2).complete({ model: 'flaky-model', messages: [{ role: 'user', content: 'x' }] });
    assert.equal(recovered.content, 'flaky recovered');
    assert.equal(stub.requests.length - before, 3);
  });

  await check('19 openai-compatible malformed JSON and invalid tool arguments produce MALFORMED_RESPONSE without retry', async () => {
    const runtime = makeRuntime('openai-malformed');
    const gateway = createModelGateway({
      runtime, providers: [makeStubProvider()], defaultProvider: 'stub-openai',
      retry: { maxRetries: 2, baseDelayMs: 0, maxDelayMs: 0 }
    });
    for (const model of ['bad-json-model', 'empty-body-model', 'bad-args-model', 'array-args-model', 'null-args-model']) {
      const before = stub.requests.length;
      const error = await reject(gateway.complete({ model, messages: [{ role: 'user', content: 'x' }] }));
      assert.equal(error.code, 'MALFORMED_RESPONSE', model);
      assert.equal(error.retryable, false);
      assert.equal(stub.requests.length - before, 1, model);
    }
  });

  await check('20 openai-compatible timeout, cancellation and missing credential', async () => {
    const runtime = makeRuntime('openai-abort');
    const timeoutProvider = makeStubProvider({ timeoutMs: 40 });
    const before = stub.requests.length;
    const timeout = await reject(timeoutProvider.complete(
      { model: 'slow-model', messages: [{ role: 'user', content: 'timeout' }] },
      { credential: { apiKey: syntheticKey } }
    ));
    assert.equal(timeout.code, 'TIMEOUT');
    assert.equal(timeout.retryable, false);
    assert.equal(stub.requests.length, before + 1);

    const cancelProvider = makeStubProvider({ id: 'stub-cancel', timeoutMs: 0 });
    const cancelGateway = createModelGateway({
      runtime, providers: [cancelProvider], defaultProvider: 'stub-cancel',
      retry: { maxRetries: 2, baseDelayMs: 0, maxDelayMs: 0 }
    });
    const cancelBefore = stub.requests.length;
    const controller = new AbortController();
    const pending = cancelGateway.complete({
      model: 'slow-model',
      messages: [{ role: 'user', content: 'cancel' }],
      signal: controller.signal
    }).then(value => ({ ok: true, value }), error => ({ ok: false, error }));
    setTimeout(() => controller.abort(), 20);
    const cancelled = await pending;
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.error.code, 'CANCELLED');
    assert.equal(cancelled.error.retryable, false);
    assert.equal(stub.requests.length - cancelBefore, 1);

    const noCredentialProvider = createOpenAICompatibleProvider({
      id: 'stub-no-cred', baseUrl: stub.baseUrl, timeoutMs: 2000
    });
    const noCredentialGateway = createModelGateway({
      runtime: makeRuntime('openai-no-cred'),
      providers: [noCredentialProvider], defaultProvider: 'stub-no-cred',
      retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 }
    });
    const credBefore = stub.requests.length;
    const missing = await reject(noCredentialGateway.complete({
      model: 'ok-model', messages: [{ role: 'user', content: 'x' }]
    }));
    assert.equal(missing.code, 'CREDENTIAL_MISSING');
    assert.equal(missing.retryable, false);
    assert.equal(stub.requests.length, credBefore);
  });

  await check('21 openai-compatible network error and endpoint validation', async () => {
    const temp = http.createServer();
    await new Promise(resolve => temp.listen(0, '127.0.0.1', resolve));
    const closedPort = temp.address().port;
    await new Promise(resolve => temp.close(resolve));
    const offlineProvider = createOpenAICompatibleProvider({
      id: 'stub-offline',
      baseUrl: `http://127.0.0.1:${closedPort}/v1`,
      timeoutMs: 2000,
      credentialPort: createCredentialPort({ apiKey: syntheticKey, env: {} })
    });
    const before = stub.requests.length;
    const network = await reject(offlineProvider.complete({
      model: 'ok-model', messages: [{ role: 'user', content: 'x' }]
    }));
    assert.equal(network.code, 'NETWORK_ERROR');
    assert.equal(network.retryable, true);
    assert.equal(stub.requests.length, before);

    const userinfoUrl = ['http://', 'user', ':', 'pass', '@', '127.0.0.1', ':1234/v1'].join('');
    for (const badUrl of [
      'http://127.0.0.1:1234/v1?x=1',
      'http://127.0.0.1:1234/v1#frag',
      userinfoUrl,
      'ftp://127.0.0.1:1234/v1'
    ]) {
      assert.throws(() => createOpenAICompatibleProvider({ baseUrl: badUrl }), error => error.code === 'CONFIG_ERROR');
    }

    const noBase = createOpenAICompatibleProvider({
      id: 'stub-no-base', credentialPort: createCredentialPort({ apiKey: syntheticKey, env: {} })
    });
    const noBaseError = await reject(noBase.complete({
      model: 'ok-model', messages: [{ role: 'user', content: 'x' }]
    }));
    assert.equal(noBaseError.code, 'CONFIG_ERROR');
    const explicit = await noBase.complete({
      model: 'ok-model',
      baseUrl: stub.baseUrl,
      messages: [{ role: 'user', content: 'explicit url' }]
    }, { credential: { apiKey: syntheticKey } });
    assert.match(explicit.content, /explicit url/);

    const mismatchProvider = makeStubProvider();
    const mismatch = await reject(mismatchProvider.complete({
      model: 'ok-model',
      baseUrl: 'http://127.0.0.1:9/v1',
      messages: [{ role: 'user', content: 'x' }]
    }, { credential: { apiKey: syntheticKey } }));
    assert.equal(mismatch.code, 'CONFIG_ERROR');
  });

  await check('22 credential resolution via runtime and injected port; no key in trace, logs, config or URL', async () => {
    const keyRuntime = makeRuntime('creds-runtime', { trace: true, apiKey: syntheticKey });
    const keyGateway = createModelGateway({
      runtime: keyRuntime,
      providers: [makeStubProvider()],
      defaultProvider: 'stub-openai',
      retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 }
    });
    const run = keyRuntime.createRun({ runId: 'run-gw-cred', model: 'ok-model' });
    const invocation = run.invoke({ invocationId: 'inv-gw-cred' });
    const before = stub.requests.length;
    const response = await keyGateway.complete({
      model: 'ok-model',
      messages: [{ role: 'user', content: `credential via runtime ${syntheticPromptMarker}` }]
    }, { run, invocation });
    assert.match(response.content, new RegExp(syntheticPromptMarker));
    const request = stub.requests[before];
    assert.equal(request.headers.authorization, `Bearer ${syntheticKey}`);
    assert.equal(request.url.includes(syntheticKey), false);
    assert.equal(request.body.includes(syntheticKey), false);
    assert.equal(JSON.stringify(keyRuntime.config.snapshot()).includes(syntheticKey), false);
    run.finish('ok');
    await keyRuntime.close();
    const trace = await keyRuntime.trace.readRuns({ runId: 'run-gw-cred' });
    assert.equal(trace.length, 1);
    const persisted = [
      JSON.stringify(trace),
      ...keyRuntime.logger.recent(200).map(entry => entry.text),
      ...readTree(keyRuntime.paths.root).map(file => file.text)
    ].join('\n');
    assert.equal(persisted.includes(syntheticKey), false);
    assert.equal(persisted.includes(syntheticPromptMarker), false);

    const injectedRuntime = makeRuntime('creds-injected');
    const injectedProvider = createOpenAICompatibleProvider({
      id: 'stub-injected',
      baseUrl: stub.baseUrl,
      credentialPort: createCredentialPort({ apiKey: syntheticKey, env: {} }),
      timeoutMs: 2000
    });
    const injectedGateway = createModelGateway({
      runtime: injectedRuntime, providers: [injectedProvider], defaultProvider: 'stub-injected',
      retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 }
    });
    const injectedResponse = await injectedGateway.complete({
      model: 'ok-model', messages: [{ role: 'user', content: 'credential via port' }]
    });
    assert.match(injectedResponse.content, /credential via port/);

    const echoRuntime = makeRuntime('creds-echo-id', { trace: true, apiKey: syntheticKey });
    const echoProvider = makeStubProvider({ id: 'stub-echo' });
    const echoGateway = createModelGateway({
      runtime: echoRuntime, providers: [echoProvider], defaultProvider: 'stub-echo',
      retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 }
    });
    const echoRun = echoRuntime.createRun({ runId: 'run-gw-echo-id', model: 'echo-key-model' });
    const echoInvocation = echoRun.invoke({ invocationId: 'inv-gw-echo-id' });
    const echoed = await echoGateway.complete({
      model: 'echo-key-model', messages: [{ role: 'user', content: 'echo id' }]
    }, { run: echoRun, invocation: echoInvocation });
    assert.equal(echoed.content, 'echo key id');
    assert.notEqual(echoed.id, syntheticKey);
    assert.equal(echoed.model, 'echo-key-model');
    echoRun.finish('ok');
    await echoRuntime.close();
    const echoedPersisted = [
      JSON.stringify(await echoRuntime.trace.readRuns({ runId: 'run-gw-echo-id' })),
      ...echoRuntime.logger.recent(200).map(entry => entry.text),
      ...readTree(echoRuntime.paths.root).map(file => file.text)
    ].join('\n');
    assert.equal(echoedPersisted.includes(syntheticKey), false);
  });

  await check('23 trace/logger association records run, invocation, provider, model, duration, usage and errorCode without prompts', async () => {
    const runtime = makeRuntime('trace-llm', { trace: true });
    const provider = createMockProvider({
      id: 'mock',
      usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 }
    });
    const gateway = createModelGateway({ runtime, providers: [provider] });
    const run = runtime.createRun({ runId: 'run-gw-trace-a', model: 'mock-model' });
    const invocation = run.invoke({ invocationId: 'inv-gw-trace-1' });
    const promptMarker = `PROMPT-MARKER-${Date.now()}-NOT-PERSISTED`;
    const response = await gateway.complete({
      model: 'mock-model',
      messages: [{ role: 'system', content: 'SYSTEM-MARKER-NOT-PERSISTED' }, { role: 'user', content: promptMarker }]
    }, { run, invocation });
    assert.match(response.content, new RegExp(promptMarker));
    assert.deepEqual(response.usage, { inputTokens: 7, outputTokens: 5, totalTokens: 12, source: 'provider' });
    const finished = run.finish('ok');
    assert.equal(finished.status, 'ok');
    await runtime.close();
    const runs = await runtime.trace.readRuns({ runId: 'run-gw-trace-a' });
    assert.equal(runs.length, 1);
    const llm = runs[0].spans.find(span => span.stage === 'LLM');
    assert.ok(llm);
    assert.equal(llm.ok, true);
    assert.equal(llm.model, 'mock-model');
    assert.equal(llm.provider, 'mock');
    assert.equal(llm.invocationId, 'inv-gw-trace-1');
    assert.equal(llm.in, 7);
    assert.equal(llm.out, 5);
    assert.equal(llm.errorCode, undefined);
    assert.equal(Number.isFinite(llm.ms), true);
    const traceDump = JSON.stringify(runs[0]);
    assert.equal(traceDump.includes(promptMarker), false);
    assert.equal(traceDump.includes('SYSTEM-MARKER-NOT-PERSISTED'), false);
    const logs = runtime.logger.recent(200).filter(entry => entry.module === 'gateway').map(entry => entry.text).join('\n');
    assert.match(logs, /provider=mock\b/);
    assert.match(logs, /model=mock-model\b/);
    assert.match(logs, /run=run-gw-trace-a\b/);
    assert.match(logs, /invocation=inv-gw-trace-1\b/);
    assert.match(logs, /duration_ms=\d+/);
    assert.match(logs, /ok=true\b/);
    assert.match(logs, /error=none\b/);
    assert.match(logs, /attempts=1\b/);
    assert.match(logs, /usage_in=7\b/);
    assert.match(logs, /usage_out=5\b/);
    assert.match(logs, /usage_total=12\b/);
    assert.match(logs, /usage_source=provider\b/);
    assert.equal(logs.includes(promptMarker), false);
    void invocation;
  });

  await check('24 gateway without Run creates no Trace root; run-owned invocation is created and disposed', async () => {
    const runtime = makeRuntime('trace-norun', { trace: true });
    const gateway = createModelGateway({ runtime, providers: [createMockProvider({ id: 'mock' })] });
    await gateway.complete({ model: 'mock-model', messages: [{ role: 'user', content: 'no run' }] });
    const beforeRuns = await runtime.trace.readRuns({});
    assert.equal(beforeRuns.length, 0);
    const noRunLog = runtime.logger.recent(50).filter(entry => entry.module === 'gateway').at(-1)?.text ?? '';
    assert.match(noRunLog, /run=none\b/);
    assert.match(noRunLog, /invocation=none\b/);

    const run = runtime.createRun({ runId: 'run-gw-owned', model: 'mock-model' });
    const response = await gateway.complete({
      model: 'mock-model', messages: [{ role: 'user', content: 'owned invocation' }]
    }, { run });
    assert.match(response.content, /owned invocation/);
    const state = runStateOf(run);
    assert.equal(state.invocationCount, 1);
    assert.equal(state.invocations.size, 0);
    run.finish('ok');
    await runtime.close();
    const afterRuns = await runtime.trace.readRuns({ runId: 'run-gw-owned' });
    assert.equal(afterRuns.length, 1);
    const llm = afterRuns[0].spans.find(span => span.stage === 'LLM');
    assert.equal(llm.invocationId, 'inv-1');
    assert.equal(llm.provider, 'mock');
    assert.equal(llm.ok, true);
    const logs = runtime.logger.recent(100).filter(entry => entry.module === 'gateway').map(entry => entry.text).join('\n');
    assert.match(logs, /invocation=inv-1\b/);
  });

  await check('25 parallel Runs are isolated and sibling invocation abort does not cancel the other Run', async () => {
    const runtime = makeRuntime('parallel-runs', { trace: true });
    const gateway = createModelGateway({ runtime, providers: [createMockProvider({ id: 'mock' })] });
    const runA = runtime.createRun({ runId: 'run-gw-par-a', model: 'mock-model' });
    const runB = runtime.createRun({ runId: 'run-gw-par-b', model: 'mock-model' });
    const invA = runA.invoke({ invocationId: 'inv-gw-par-a' });
    const invB = runB.invoke({ invocationId: 'inv-gw-par-b' });
    const pA = gateway.complete({
      model: 'mock-model',
      messages: [{ role: 'user', content: 'A-marker' }],
      metadata: { mock: { delayMs: 500 } }
    }, { run: runA, invocation: invA }).then(value => ({ ok: true, value }), error => ({ ok: false, error }));
    await sleep(20);
    const pB = gateway.complete({
      model: 'mock-model',
      messages: [{ role: 'user', content: 'B-marker' }],
      metadata: { mock: { delayMs: 10 } }
    }, { run: runB, invocation: invB }).then(value => ({ ok: true, value }), error => ({ ok: false, error }));
    const resultB = await pB;
    assert.equal(resultB.ok, true);
    assert.match(resultB.value.content, /B-marker/);
    invA.abort(new Error('synthetic sibling cancel'));
    const resultA = await pA;
    assert.equal(resultA.ok, false);
    assert.equal(resultA.error.code, 'CANCELLED');
    assert.equal(resultA.error.retryable, false);
    assert.equal(runA.runSignal.aborted, false);
    assert.equal(runB.runSignal.aborted, false);
    assert.equal(invB.signal.aborted, false);
    runA.finish('cancelled');
    runB.finish('ok');
    await runtime.close();
    const recordsA = await runtime.trace.readRuns({ runId: 'run-gw-par-a' });
    const recordsB = await runtime.trace.readRuns({ runId: 'run-gw-par-b' });
    assert.equal(recordsA.length, 1);
    assert.equal(recordsB.length, 1);
    const llmA = recordsA[0].spans.find(span => span.stage === 'LLM');
    const llmB = recordsB[0].spans.find(span => span.stage === 'LLM');
    assert.equal(llmA.ok, false);
    assert.equal(llmA.errorCode, 'CANCELLED');
    assert.equal(llmA.provider, 'mock');
    assert.equal(llmA.invocationId, 'inv-gw-par-a');
    assert.equal(llmA.cancelReason, 'CANCELLED');
    assert.equal(llmB.ok, true);
    assert.equal(llmB.errorCode, undefined);
    assert.equal(llmB.provider, 'mock');
    assert.equal(llmB.invocationId, 'inv-gw-par-b');
    const traceText = JSON.stringify([recordsA[0], recordsB[0]]);
    assert.equal(traceText.includes('A-marker'), false);
    assert.equal(traceText.includes('B-marker'), false);
    const logs = runtime.logger.recent(200).filter(entry => entry.module === 'gateway').map(entry => entry.text);
    assert.ok(logs.some(line => line.includes('run=run-gw-par-a') && line.includes('error=CANCELLED')));
    assert.ok(logs.some(line => line.includes('run=run-gw-par-b') && line.includes('ok=true')));
  });

  await check('26 gateway close leaves an externally supplied registry open', async () => {
    const runtime = makeRuntime('close-external');
    const registry = createProviderRegistry();
    const provider = createMockProvider({ id: 'mock' });
    const gateway = createModelGateway({ runtime, registry });
    gateway.registerProvider('mock', provider);
    assert.equal(gateway.defaultProvider, 'mock');
    gateway.close();
    assert.equal(gateway.closed, true);
    assert.equal(registry.closed, false);
    assert.equal(registry.has('mock'), true);
    assert.throws(() => gateway.registerProvider('other', createMockProvider({ id: 'other' })), error => error.code === 'CONFIG_ERROR');
    assert.equal(registry.has('other'), false);
  });

  await check('27 trace records errorCode for a failed provider call', async () => {
    const runtime = makeRuntime('trace-error', { trace: true });
    const gateway = createModelGateway({
      runtime,
      providers: [createMockProvider({ id: 'mock' })],
      retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 }
    });
    const run = runtime.createRun({ runId: 'run-gw-trace-err', model: 'mock-model' });
    const invocation = run.invoke({ invocationId: 'inv-gw-trace-err' });
    const error = await reject(gateway.complete({
      model: 'mock-model',
      messages: [{ role: 'user', content: 'x' }],
      metadata: { mock: { scenario: 'malformed' } }
    }, { run, invocation }));
    assert.equal(error.code, 'MALFORMED_RESPONSE');
    run.finish('error', { error: { code: 'MALFORMED_RESPONSE' } });
    await runtime.close();
    const runs = await runtime.trace.readRuns({ runId: 'run-gw-trace-err' });
    assert.equal(runs.length, 1);
    const llm = runs[0].spans.find(span => span.stage === 'LLM');
    assert.equal(llm.ok, false);
    assert.equal(llm.errorCode, 'MALFORMED_RESPONSE');
    assert.equal(llm.provider, 'mock');
    assert.equal(llm.invocationId, 'inv-gw-trace-err');
    const logs = runtime.logger.recent(100).filter(entry => entry.module === 'gateway').map(entry => entry.text).join('\n');
    assert.match(logs, /ok=false\b/);
    assert.match(logs, /error=MALFORMED_RESPONSE\b/);
  });

  await check('28 mock consumes tool results with trailing user/L5 context and toolChoice none', async () => {
    const runtime = makeRuntime('mock-l5-tool-result');
    const gateway = createModelGateway({ runtime, providers: [createMockProvider({ id: 'mock' })] });
    const counter = { value: 0 };
    const tools = [calculateTool(counter)];
    const history = [
      { role: 'user', content: 'calculate 6*7' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call-l5', name: 'calculate', arguments: { expression: '6*7' } }] },
      { role: 'tool', toolCallId: 'call-l5', name: 'calculate', content: '42' },
      { role: 'user', content: 'L5 dynamic context: current time is synthetic' }
    ];
    const withNone = await gateway.complete({
      model: 'mock-model', messages: history, tools, toolChoice: 'none'
    });
    assert.deepEqual(withNone.toolCalls, []);
    assert.match(withNone.content, /calculate/);
    assert.match(withNone.content, /42/);
    assert.match(withNone.content, /call-l5/);

    const withAuto = await gateway.complete({ model: 'mock-model', messages: history, tools });
    assert.deepEqual(withAuto.toolCalls, []);
    assert.match(withAuto.content, /42/);

    const multiHistory = [
      { role: 'user', content: 'multi' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'call-a', name: 'calculate', arguments: { expression: '1+1' } },
          { id: 'call-b', name: 'echo', arguments: { text: 'hi' } }
        ]
      },
      { role: 'tool', toolCallId: 'call-b', content: 'echo-result' },
      { role: 'tool', toolCallId: 'call-a', content: '2' },
      { role: 'user', content: 'L5 trailing context' }
    ];
    const multi = await gateway.complete({
      model: 'mock-model',
      messages: multiHistory,
      tools: [calculateTool(counter), echoTool(counter)],
      toolChoice: 'none'
    });
    assert.deepEqual(multi.toolCalls, []);
    assert.match(multi.content, /echo\(call-b\)/);
    assert.match(multi.content, /calculate\(call-a\)/);
    assert.match(multi.content, /echo-result/);
    assert.match(multi.content, /2/);

    const forced = await gateway.complete({
      model: 'mock-model',
      messages: history,
      tools,
      toolChoice: 'none',
      metadata: { mock: { scenario: 'tool-call' } }
    });
    assert.deepEqual(forced.toolCalls, []);
    assert.match(forced.content, /42/);

    const staleHistory = [
      { role: 'user', content: 'old' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call-old', name: 'calculate', arguments: { expression: '1+1' } }] },
      { role: 'tool', toolCallId: 'call-old', content: '2' },
      { role: 'assistant', content: 'old final answer' },
      { role: 'user', content: 'brand new question' }
    ];
    const fresh = await gateway.complete({
      model: 'mock-model', messages: staleHistory, tools, toolChoice: 'none'
    });
    assert.deepEqual(fresh.toolCalls, []);
    assert.match(fresh.content, /brand new question/);
    assert.doesNotMatch(fresh.content, /tool results/);
    assert.equal(counter.value, 0);
  });

  console.log(JSON.stringify({ status: 'PASS', checks, suite: 'gateway-unit', node: process.version, publicRoot }));
} finally {
  if (stub) await stub.close();
  for (const runtime of runtimes) {
    try { await runtime.close(); } catch { /* already closed or best-effort cleanup */ }
  }
  fs.rmSync(root, { recursive: true, force: true });
}

// C01 Model migration offline validation.
// No real credentials, no real remote models: synthetic config, injectable Mock
// Provider adapter, and a local 127.0.0.1 HTTP stub only.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  setConfig, resetConfig, getConfig, updateConfig, getConfigState
} from '../src/runtime/public-config.js';
import { setTransport, resetTransport } from '../src/runtime/transport.js';
import {
  chatCompletion as chatCompletionRaw, chatCompletionWithRetry as chatCompletionWithRetryRaw,
  isRetryableError, listModels,
  addUsage, emptyUsage, cacheHitRate, estimateCost, resolveApiKey
} from '../src/models/llm.js';

// MA-12: chatCompletion requires an explicit skillManager (null = no extensions).
// This migrated unit fixture exercises the no-extension mode.
const chatCompletion = (input, ...rest) => chatCompletionRaw({ skillManager: null, ...input }, ...rest);
const chatCompletionWithRetry = (input, ...rest) => chatCompletionWithRetryRaw({ skillManager: null, ...input }, ...rest);
import { resolveChatCredentialSource } from '../src/models/chat-credential-source.js';
import {
  parseDshSettings, currentProviders, upsertProvider, removeProvider,
  fetchModelsFrom, testProvider, testModelChat
} from '../src/models/providers.js';
import { requestStructuredJson } from '../src/models/structured-json.js';
import { withDeepSeekOutputFloor, withResponseByteFloor, isDeepSeekModel, DEEPSEEK_MIN_OUTPUT_TOKENS, MAX_RESPONSE_BYTES_CEILING } from '../src/models/output-budget.js';
import { outputLimitWireMatches } from '../src/models/managed-output-limit.js';
import {
  resolveThinkingRequest, buildThinkingParams, stripThinkingParams,
  looksLikeThinkingRejection, extractReasoning, extractReasoningTokens
} from '../src/models/thinking.js';
import {
  providerTestEndpointIdentity, isTrustedTransport, resolveProviderTestInput
} from '../src/models/provider-test-binding.js';
import { resolveBudget } from '../src/runtime/model-execution/budget-resolver.js';
import { ModelExecutionError, toModelExecutionError } from '../src/runtime/model-execution/failure.js';
import { __setImageCompatConverter, __resetImageCompatCache } from '../src/models/image-compat.js';
import {
  providerBaseUrlDefault, providerCredentialEnvNames, normalizeProviderBaseUrl
} from '../src/models/provider-catalog.js';
import { lookupVisionDoc } from '../src/models/model-vision-docs.js';
import { resolveVisionRoute, resolveVisionModel } from '../src/models/vision-routing.js';

let checks = 0;
const check = async (name, fn) => {
  await fn();
  checks += 1;
  console.log('PASS', name);
};

const SYNTHETIC_KEY = 'synthetic-local-key-0001';
const SYNTHETIC_FALLBACK_KEY = 'synthetic-fallback-key-0002';

function startStub() {
  const requests = [];
  let handler = () => ({ status: 404, json: { error: { message: 'no handler' } } });
  const timers = new Set();
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', async () => {
      let json = null;
      try { json = raw ? JSON.parse(raw) : null; } catch { /* keep raw */ }
      const record = { method: req.method, url: req.url, headers: req.headers, raw, json };
      requests.push(record);
      let result;
      try { result = await handler(record, requests.length); }
      catch (error) { result = { status: 500, json: { error: { message: String(error?.message ?? error) } } }; }
      const send = () => {
        if (res.destroyed || res.writableEnded) return;
        const status = result.status ?? 200;
        const body = result.raw !== undefined ? result.raw : JSON.stringify(result.json ?? {});
        res.writeHead(status, { 'content-type': result.contentType ?? 'application/json', 'content-length': Buffer.byteLength(body) });
        res.end(body);
      };
      if (result.delayMs) {
        const timer = setTimeout(() => { timers.delete(timer); send(); }, result.delayMs);
        timers.add(timer);
      } else send();
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    resolve({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      requests,
      setHandler(fn) { handler = fn; },
      reset() { requests.length = 0; },
      close() {
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
        server.closeAllConnections?.();
        return new Promise(done => server.close(() => done()));
      }
    });
  }));
}

function okResponse({ content = 'ok', usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, model = 'synthetic-ok', toolCalls = null } = {}) {
  const message = { role: 'assistant', content };
  if (toolCalls) message.tool_calls = toolCalls;
  return {
    status: 200,
    json: {
      id: 'chatcmpl-stub', object: 'chat.completion', model,
      choices: [{ index: 0, message, finish_reason: toolCalls ? 'tool_calls' : 'stop' }],
      usage
    }
  };
}

const stub = await startStub();
const stubBase = stub.baseUrl;

try {
  await check('1 config/credential source is synthetic and never reads private config', () => {
    resetConfig();
    const cfg = getConfig();
    assert.match(cfg.api.baseUrl, /^http:\/\/127\.0\.0\.1/);
    assert.equal(cfg.api.apiKey, '');
    assert.equal(getConfigState().backend, 'memory');
    assert.equal(resolveApiKey(getConfig()), '');
    const picked = resolveChatCredentialSource({
      api: { provider: 'p1', apiKey: 'top-key' },
      providers: [{ id: 'p1', apiKey: 'legacy-key' }],
      dshProviderKeys: { p1: 'dsh-key' }
    });
    assert.deepEqual(picked, { apiKey: 'dsh-key', source: 'DSH_PROVIDER_KEYS' });
    assert.equal(resolveApiKey({ api: { provider: 'p1', apiKey: 'top-key' }, providers: [{ id: 'p1', apiKey: 'legacy-key' }], dshProviderKeys: {} }), 'legacy-key');
    assert.equal(resolveApiKey({ api: { apiKey: '******' } }), '');
  });

  await check('2 provider binding policy and provider catalog use in-memory config only', () => {
    assert.equal(isTrustedTransport(providerTestEndpointIdentity('https://example.invalid/v1/')), true);
    assert.equal(isTrustedTransport(providerTestEndpointIdentity('http://127.0.0.1:1234/v1')), true);
    assert.equal(isTrustedTransport(providerTestEndpointIdentity('http://example.invalid/v1')), false);
    assert.throws(() => providerTestEndpointIdentity('https://user:pass@example.invalid/v1'), e => e.code === 'PROVIDER_TEST_INVALID_INPUT');
    const resolved = resolveProviderTestInput(
      { baseUrl: 'https://example.invalid/v1', model: 'm1', providerId: 'p1' },
      { providers: [{ id: 'p1', baseURL: 'https://example.invalid/v1' }], dshProviderKeys: { p1: SYNTHETIC_KEY } }
    );
    assert.equal(resolved.apiKey, SYNTHETIC_KEY);

    resetConfig();
    const created = upsertProvider({ baseUrl: 'https://example.invalid/v1', apiKey: SYNTHETIC_KEY, models: [{ id: 'm1', name: 'Model One' }] });
    assert.equal(created.created, true);
    assert.equal(getConfig().dshProviderKeys[created.provider.id], SYNTHETIC_KEY);
    assert.equal(currentProviders()[0].apiKey, SYNTHETIC_KEY);
    assert.equal(removeProvider(created.provider.id), true);
    assert.equal(currentProviders().length, 0);
    // Shared provider catalog owns endpoint defaults, env aliases and URL normalization.
    assert.equal(providerBaseUrlDefault('opencode-go'), 'https://opencode.ai/zen/go/v1');
    assert.deepEqual(providerCredentialEnvNames('A6API_API_KEY'), ['A6API_API_KEY', 'A6API_APIKEY']);
    assert.equal(normalizeProviderBaseUrl('', { providerId: 'openrouter' }), 'https://openrouter.ai/api/v1');
    assert.equal(normalizeProviderBaseUrl('https://example.invalid/api', { wasAnthropic: true, providerId: 'x' }), 'https://example.invalid/api/v1');

    // Synthetic YAML import (local temp file, synthetic values only).
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-c-dsh-'));
    const yamlPath = path.join(dir, 'settings.yaml');
    fs.writeFileSync(yamlPath, [
      'llm-pi-ai:',
      '  providers:',
      '    local:',
      '      api: openai',
      '      baseURL: http://127.0.0.1:1234/v1',
      '      models:',
      '        - id: m1',
      '    openrouter:',
      '      api: openai',
      '      models:',
      '        - id: docs-model',
      '    anthropic-relay:',
      '      api: anthropic-messages',
      '      baseURL: https://example.invalid',
      '      models:',
      '        - id: m2',
      ''
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(dir, '.credentials.yaml'), 'refs:\n  LOCAL_KEY: synthetic-yaml-key\n', 'utf8');
    const parsed = parseDshSettings(yamlPath);
    assert.equal(parsed.length, 3);
    const local = parsed.find(p => p.id === 'local');
    assert.deepEqual(local.models, ['m1']);
    assert.equal(local.apiKey, '');
    const openrouter = parsed.find(p => p.id === 'openrouter');
    assert.equal(openrouter.baseURL, 'https://openrouter.ai/api/v1');
    assert.equal(openrouter.needsBaseUrl, false);
    const anthropic = parsed.find(p => p.id === 'anthropic-relay');
    assert.equal(anthropic.anthropicOrigin, true);
    assert.equal(anthropic.baseURL, 'https://example.invalid/v1');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('3 providers HTTP helpers hit local stub and classify statuses', async () => {
    stub.reset();
    stub.setHandler((record) => {
      if (record.url.endsWith('/models')) {
        if (record.headers.authorization === `Bearer ${SYNTHETIC_KEY}`) return { status: 200, json: { data: [{ id: 'm1' }, { id: 'm2' }] } };
        return { status: 401, json: { error: { message: 'bad key' } } };
      }
      return okResponse({ content: 'pong' });
    });
    const models = await fetchModelsFrom(stubBase, SYNTHETIC_KEY, 3000);
    assert.deepEqual(models, ['m1', 'm2']);
    await assert.rejects(fetchModelsFrom(stubBase, 'wrong-key', 3000), /HTTP 401/);
    const verdict = await testProvider({ id: 'p', baseURL: stubBase, apiKey: SYNTHETIC_KEY }, 3000);
    assert.equal(verdict.ok, true);
    assert.equal(verdict.verdict, 'ok');
    assert.equal(verdict.modelCount, 2);
    const bad = await testProvider({ id: 'p', baseURL: stubBase, apiKey: 'wrong-key' }, 3000);
    assert.equal(bad.verdict, 'bad-key');
    const chat = await testModelChat({ baseUrl: stubBase, apiKey: SYNTHETIC_KEY, model: 'synthetic-ok' });
    assert.equal(chat.ok, true);
    assert.match(chat.note, /pong/);

    // Untrusted endpoints fail closed before any transport call.
    let transportCalls = 0;
    setTransport(async () => { transportCalls += 1; throw new Error('unexpected transport'); });
    try {
      await assert.rejects(
        () => fetchModelsFrom('http://example.invalid/v1', SYNTHETIC_KEY, 500),
        error => error.code === 'MODEL_ENDPOINT_UNTRUSTED'
      );
      const untrusted = await testProvider({ id: 'p', baseURL: 'http://example.invalid/v1', apiKey: SYNTHETIC_KEY }, 500);
      assert.equal(untrusted.ok, false);
      assert.equal(untrusted.verdict, 'error');
      assert.match(untrusted.note, /不受信任/);
      await assert.rejects(
        () => testModelChat({ baseUrl: 'http://example.invalid/v1', apiKey: SYNTHETIC_KEY, model: 'synthetic-ok' }),
        error => error.code === 'MODEL_ENDPOINT_UNTRUSTED'
      );
      assert.equal(transportCalls, 0);

      // Network error details are redacted before returning diagnostics.
      setTransport(async () => { throw new Error(`network failed ${SYNTHETIC_KEY}`); });
      const failedProbe = await testProvider({ id: 'p', baseURL: stubBase, apiKey: SYNTHETIC_KEY }, 500);
      assert.equal(failedProbe.ok, false);
      assert.ok(!failedProbe.note.includes(SYNTHETIC_KEY));
    } finally { resetTransport(); }

    // API error messages never echo the resolved key.
    stub.setHandler(() => ({ status: 401, json: { error: { message: `invalid key ${SYNTHETIC_KEY}` } } }));
    const rejectedChat = await testModelChat({ baseUrl: stubBase, apiKey: SYNTHETIC_KEY, model: 'synthetic-ok' });
    assert.equal(rejectedChat.ok, false);
    assert.ok(!rejectedChat.note.includes(SYNTHETIC_KEY));
  });

  await check('4 structured-json transport (normal, invalid JSON, length, contract, HTTP)', async () => {
    stub.reset();
    let mode = 'ok';
    stub.setHandler(() => {
      if (mode === 'ok') return okResponse({ content: JSON.stringify({ answer: 42 }), usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 }, model: 'deepseek-chat' });
      if (mode === 'invalid') return okResponse({ content: 'not json' });
      if (mode === 'length') return { status: 200, json: { model: 'm', choices: [{ message: { content: '{"a":' }, finish_reason: 'length' }] } };
      if (mode === 'tools') return { status: 200, json: { model: 'm', choices: [{ message: { content: '{}', tool_calls: [{ id: '1' }] }, finish_reason: 'stop' }] } };
      return { status: 503, json: { error: { message: 'down' } } };
    });
    const api = { baseUrl: stubBase, apiKey: SYNTHETIC_KEY, model: 'deepseek-chat' };
    const ok = await requestStructuredJson({ api, system: 'sys', input: { x: 1 }, maxTokens: 100, purposeId: 'growth' });
    assert.equal(ok.answer, 42);
    assert.equal(ok.model, 'deepseek-chat');
    assert.equal(ok.usage.total_tokens, 7);
    const firstReq = stub.requests.at(-1);
    assert.equal(firstReq.json.max_tokens, DEEPSEEK_MIN_OUTPUT_TOKENS);
    assert.equal(firstReq.json.response_format.type, 'json_object');
    assert.equal(firstReq.headers.authorization, `Bearer ${SYNTHETIC_KEY}`);
    assert.equal(ok.trace.request.system, undefined);
    mode = 'invalid';
    await assert.rejects(requestStructuredJson({ api, system: 's', input: {}, prefix: 't' }), /t-model-invalid-json/);
    mode = 'length';
    await assert.rejects(requestStructuredJson({ api, system: 's', input: {}, prefix: 't' }), /t-model-length/);
    mode = 'tools';
    await assert.rejects(requestStructuredJson({ api, system: 's', input: {}, prefix: 't' }), /t-model-contract/);
    mode = 'http';
    const httpError = await requestStructuredJson({ api, system: 's', input: {}, prefix: 't' }).catch(e => e);
    assert.match(httpError.message, /t-model-http-error/);
    assert.ok(!JSON.stringify(httpError.trace ?? {}).includes(SYNTHETIC_KEY));
  });

  await check('5 budget/output-limit/thinking/vision pure logic', () => {
    assert.equal(isDeepSeekModel('deepseek-v4-flash'), true);
    assert.equal(withDeepSeekOutputFloor('deepseek-chat', 1200), 20000);
    assert.equal(withDeepSeekOutputFloor('gpt-4o', 1200), 1200);
    assert.equal(withResponseByteFloor(20000, 65536), 80000);
    assert.equal(withResponseByteFloor(100000, 1000), MAX_RESPONSE_BYTES_CEILING);
    assert.equal(outputLimitWireMatches({ max_tokens: 100 }, 100, 100), true);
    assert.equal(outputLimitWireMatches({ max_tokens: 200 }, 100, 100), false);
    assert.equal(outputLimitWireMatches({ max_completion_tokens: 100 }, 100, 100), false);
    assert.equal(outputLimitWireMatches({ max_tokens: 100, max_completion_tokens: 100 }, 100, 100), false);
    const budget = resolveBudget({ purposeId: 'growth', model: 'deepseek-chat' });
    assert.equal(budget.declared.maxTokens, 8000);
    assert.equal(budget.effective.maxTokens, 20000);
    assert.ok(budget.sources.includes('deepseek-floor'));
    const replayBudget = resolveBudget({ purposeId: 'prompt-replay', model: 'deepseek-chat' });
    assert.equal(replayBudget.effective.maxTokens, 20000);
    assert.equal(replayBudget.effective.maxResponseBytes, 80000);
    assert.ok(replayBudget.warnings.includes('response-cap-raised'));
    const over = resolveBudget({ purposeId: 'growth', model: 'gpt-4o', budgetIntent: { maxTokens: 60000 } });
    assert.equal(over.effective.maxTokens, 60000);
    assert.equal(over.declared.maxTokens, 60000);
    assert.throws(() => resolveBudget({ purposeId: 'growth', model: 'gpt-4o', budgetIntent: { maxTokens: 90000 } }), e => e.code === 'budget/response-cap');
    assert.throws(() => resolveBudget({ purposeId: 'unknown', model: 'm' }), e => e.code === 'MODEL_TASK_UNREGISTERED');
    const err = toModelExecutionError(Object.assign(Error('x'), { code: 'structured-model-invalid-json' }));
    assert.equal(err instanceof ModelExecutionError, true);
    assert.equal(err.category, 'parse');
    assert.equal(err.retryable, true);
    const th = resolveThinkingRequest({ baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', thinkingEffort: 'medium' }, { thinkingMode: 'on' });
    assert.equal(th.dialect, 'deepseek');
    assert.equal(th.effort, 'medium');
    assert.equal(th.on, true);
    const built = buildThinkingParams({ effort: th.effort, dialect: th.dialect, budget: th.budget });
    assert.equal(built.applied, true);
    assert.equal('thinking' in stripThinkingParams({ ...built.params, temperature: 1 }), false);
    assert.equal(looksLikeThinkingRejection('unsupported parameter thinking'), true);
    assert.equal(extractReasoning({ reasoning_content: 'thought' }), 'thought');
    assert.equal(extractReasoningTokens({ completion_tokens_details: { reasoning_tokens: 7 } }), 7);

    // Shared capability precedence: probe > declared > docs (model-vision-docs +
    // provider-catalog overrides) > unknown; unknown never disables vision.
    const probed = {
      api: { provider: 'p', model: 'text-only' },
      modelVision: { 'p|||text-only': { verdict: 'no-vision' } }
    };
    assert.equal(resolveVisionRoute(probed).enabled, false);
    assert.equal(resolveVisionRoute(probed).routeVerdict, 'no-vision');
    assert.equal(resolveVisionRoute({
      api: { provider: 'p', model: 'text-only', visionModel: 'vision-1' },
      modelVision: probed.modelVision
    }).configuredVisionModelUsable, true);
    assert.equal(resolveVisionRoute({
      api: { provider: 'p', model: 'text-only', visionModel: 'vision-2' },
      modelVision: probed.modelVision
    }).reason, 'specialized-vision-model');
    assert.equal(resolveVisionModel({
      api: { provider: 'openrouter', model: 'deepseek-v4-pro', visionModel: 'gpt-4o' }
    }), 'gpt-4o');
    assert.equal(resolveVisionModel(probed), '');

    const docsRoute = resolveVisionRoute({ api: { provider: 'openrouter', model: 'deepseek-v4-pro' } });
    assert.equal(docsRoute.enabled, false);
    assert.equal(docsRoute.routeVerdict, 'no-vision');
    assert.equal(resolveVisionRoute({
      api: { provider: 'opencode-go', model: 'deepseek-v4-pro' }
    }).mainVerdict, 'no-vision');
    const providerOverride = lookupVisionDoc('xiaomi-token-plan-cn', 'mimo-v2.5-pro');
    assert.equal(providerOverride.verdict, 'no-vision');
    assert.match(providerOverride.note, /Token Plan/);
    assert.equal(resolveVisionRoute({
      api: { provider: 'openrouter', model: 'deepseek-v4-pro' },
      modelVision: { 'openrouter|||deepseek-v4-pro': { verdict: 'vision' } }
    }).enabled, true);

    const declared = {
      api: { provider: 'p2', model: 'declared-model' },
      providers: [{ id: 'p2', models: ['declared-model'], modelCapabilities: { 'declared-model': { vision: false } } }]
    };
    assert.equal(resolveVisionRoute(declared).routeVerdict, 'no-vision');
    assert.equal(resolveVisionRoute({
      ...declared,
      modelVision: { 'p2|||declared-model': { verdict: 'vision' } }
    }).routeVerdict, 'vision');

    assert.equal(resolveVisionRoute({ api: { provider: 'p', model: 'unknown-model' } }).enabled, true);
    assert.equal(resolveVisionRoute({
      api: { provider: 'p', model: 'unknown-model', vision: false }
    }, { verdictOf: () => 'no-vision' }).reason, 'vision-disabled');
    assert.equal(resolveVisionRoute({ api: { provider: 'p', model: 'unknown-model' } }, {
      verdictOf: () => 'no-vision'
    }).enabled, false);
  });

  await check('6 Mock Provider injection: original chatCompletion contract and tool call parse', async () => {
    resetConfig();
    const seen = [];
    setTransport(async (url, options) => {
      seen.push({ url: String(url), options, body: JSON.parse(options.body) });
      return new Response(JSON.stringify(okResponse({
        content: null,
        model: 'mock-model',
        toolCalls: [{ id: 'call_1', type: 'function', function: { name: 'calculate', arguments: '{"expression":"1+1"}' } }],
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20, prompt_tokens_details: { cached_tokens: 4 } }
      }).json), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    try {
      setConfig({ api: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: SYNTHETIC_KEY, model: 'mock-model', timeoutMs: 5000 } });
      const tools = [{ type: 'function', function: { name: 'calculate', description: 'synthetic', parameters: { type: 'object', properties: {} } } }];
      const result = await chatCompletion({
        messages: [{ role: 'system', content: 'system' }, { role: 'user', content: 'compute' }],
        tools, toolChoice: 'auto', maxTokens: 64, temperature: 0.2
      });
      assert.equal(seen.length, 1);
      assert.equal(seen[0].url, 'http://127.0.0.1:9/v1/chat/completions');
      assert.equal(seen[0].options.method, 'POST');
      assert.equal(seen[0].options.headers.authorization, `Bearer ${SYNTHETIC_KEY}`);
      assert.equal(seen[0].body.model, 'mock-model');
      assert.equal(seen[0].body.stream, false);
      assert.equal(seen[0].body.max_tokens, 64);
      assert.equal(seen[0].body.temperature, 0.2);
      assert.equal(seen[0].body.tools.length, 1);
      assert.equal(seen[0].body.tool_choice, 'auto');
      assert.equal(result.message.tool_calls[0].function.name, 'calculate');
      assert.equal(result.finishReason, 'tool_calls');
      assert.equal(result.usage.total_tokens, 20);
      const u = emptyUsage();
      addUsage(u, result.usage);
      assert.equal(u.promptTokens, 12);
      assert.equal(u.completionTokens, 8);
      assert.equal(u.cachedTokens, 4);
      assert.equal(cacheHitRate(u), 4 / 12);
      const cost = estimateCost(u, {
        model: 'mock-model',
        config: { api: { modelPrices: { 'mock-model': { in: 1, out: 2, cached: 0.5 } } } },
        at: Date.UTC(2026, 0, 5, 2, 0, 0)
      });
      assert.ok(cost.cost > 0);
      assert.equal(cost.source, 'custom');
      assert.equal(cost.breakdown.fresh, (12 - 4) * 1 / 1e6);
      assert.equal(cost.breakdown.cached, 4 * 0.5 / 1e6);
      assert.equal(cost.breakdown.output, 8 * 2 / 1e6);
    } finally { resetTransport(); }
  });

  await check('7 local HTTP stub: system/user -> assistant tool_calls -> tool result backfill sequence', async () => {
    resetConfig();
    setConfig({ api: { baseUrl: stubBase, apiKey: SYNTHETIC_KEY, model: 'stub-model', timeoutMs: 5000 } });
    stub.reset();
    stub.setHandler((record) => {
      const messages = record.json.messages;
      if (messages.some(m => m.role === 'tool')) {
        assert.equal(messages.at(-1).role, 'tool');
        assert.equal(messages.at(-1).tool_call_id, 'call_abc');
        assert.equal(messages.at(-1).content, '{"sum":2}');
        assert.equal(messages.at(-2).role, 'assistant');
        assert.equal(messages.at(-2).tool_calls[0].id, 'call_abc');
        return okResponse({ content: 'final answer', model: 'stub-model' });
      }
      return okResponse({
        content: null, model: 'stub-model',
        toolCalls: [{ id: 'call_abc', type: 'function', function: { name: 'add', arguments: '{"a":1,"b":1}' } }]
      });
    });
    const tools = [{ type: 'function', function: { name: 'add', description: 'add two numbers', parameters: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } } } }];
    const first = await chatCompletion({
      messages: [{ role: 'system', content: 'you are a synthetic test agent' }, { role: 'user', content: 'add 1 and 1' }],
      tools
    });
    assert.equal(first.finishReason, 'tool_calls');
    const toolCall = first.message.tool_calls[0];
    assert.equal(toolCall.function.name, 'add');
    const second = await chatCompletion({
      messages: [
        { role: 'system', content: 'you are a synthetic test agent' },
        { role: 'user', content: 'add 1 and 1' },
        { role: 'assistant', content: first.message.content, tool_calls: first.message.tool_calls },
        { role: 'tool', tool_call_id: toolCall.id, name: 'add', content: JSON.stringify({ sum: 2 }) }
      ],
      tools
    });
    assert.equal(second.message.content, 'final answer');
    assert.equal(stub.requests.length, 2);
    assert.equal(stub.requests[0].json.messages[0].role, 'system');
    assert.equal(stub.requests[0].json.messages[1].role, 'user');
    assert.equal(stub.requests[0].headers.authorization, `Bearer ${SYNTHETIC_KEY}`);
    assert.equal(stub.requests[1].json.messages.map(m => m.role).join(','), 'system,user,assistant,tool');
    assert.equal(stub.requests[1].json.messages[2].tool_calls[0].function.name, 'add');
    // listModels uses the same configured endpoint and key.
    stub.setHandler((record) => record.url.endsWith('/models') ? { status: 200, json: { data: [{ id: 'm-a' }] } } : okResponse());
    const listed = await listModels();
    assert.deepEqual(listed, [{ id: 'm-a' }]);
  });

  await check('8 error normalization: 401/429/5xx/invalid JSON/missing choices + retryability', async () => {
    resetConfig();
    setConfig({ api: { baseUrl: stubBase, apiKey: SYNTHETIC_KEY, model: 'stub-model', timeoutMs: 5000 } });
    stub.reset();
    let status = 401;
    stub.setHandler(() => {
      if (status === 401) return { status: 401, json: { error: { message: 'unauthorized synthetic' } } };
      if (status === 429) return { status: 429, json: { error: { message: 'rate limit synthetic' } } };
      if (status === 500) return { status: 500, json: { error: { message: 'server down' } } };
      if (status === 'badjson') return { status: 200, raw: '<html>gateway error</html>', contentType: 'text/html' };
      if (status === 'nochoices') return { status: 200, json: { id: 'x', model: 'stub-model' } };
      return okResponse();
    });
    let error = await chatCompletion({ messages: [{ role: 'user', content: 'hi' }] }).catch(e => e);
    assert.match(error.message, /模型 API HTTP 401/);
    assert.ok(!error.message.includes(SYNTHETIC_KEY));
    assert.equal(isRetryableError(error), false);
    status = 429;
    error = await chatCompletion({ messages: [{ role: 'user', content: 'hi' }] }).catch(e => e);
    assert.match(error.message, /HTTP 429/);
    assert.ok(!error.message.includes(SYNTHETIC_KEY));
    assert.equal(isRetryableError(error), true);
    status = 500;
    error = await chatCompletion({ messages: [{ role: 'user', content: 'hi' }] }).catch(e => e);
    assert.match(error.message, /HTTP 500/);
    assert.ok(!error.message.includes(SYNTHETIC_KEY));
    assert.equal(isRetryableError(error), true);
    status = 'badjson';
    error = await chatCompletion({ messages: [{ role: 'user', content: 'hi' }] }).catch(e => e);
    assert.match(error.message, /无法解析的 JSON/);
    assert.match(error.message, /HTML/);
    assert.ok(!error.message.includes(SYNTHETIC_KEY));
    assert.equal(isRetryableError(error), true);
    status = 'nochoices';
    error = await chatCompletion({ messages: [{ role: 'user', content: 'hi' }] }).catch(e => e);
    assert.match(error.message, /缺少 choices/);
    assert.ok(!error.message.includes(SYNTHETIC_KEY));
    assert.equal(isRetryableError(Object.assign(Error('aborted'), { message: '已取消' })), false);
    assert.equal(isRetryableError(Object.assign(Error('timeout'), { code: 'ETIMEDOUT' })), true);
  });

  await check('9 chatCompletionWithRetry: retry 429, non-retry 401, fallback candidate', async () => {
    resetConfig();
    setConfig({ api: { baseUrl: stubBase, apiKey: SYNTHETIC_KEY, model: 'main-model', timeoutMs: 5000, fallbackModels: [{ model: 'fallback-model' }] } });
    stub.reset();
    let mode = '429-once';
    let mainCount = 0;
    stub.setHandler((record) => {
      const model = record.json.model;
      if (mode === '429-once') {
        mainCount += 1;
        if (mainCount === 1) return { status: 429, json: { error: { message: 'rate limit' } } };
        return okResponse({ content: 'retried ok', model });
      }
      if (mode === '401') return { status: 401, json: { error: { message: 'unauthorized' } } };
      if (model === 'main-model') return { status: 500, json: { error: { message: 'down' } } };
      return okResponse({ content: 'fallback ok', model });
    });
    const retried = await chatCompletionWithRetry({ messages: [{ role: 'user', content: 'hi' }] }, 1);
    assert.equal(retried.message.content, 'retried ok');
    assert.equal(mainCount, 2);
    assert.equal(retried._usedModel, 'main-model');
    assert.equal(typeof retried._usedApi.baseUrl, 'string');

    const before401 = stub.requests.length;
    mode = '401';
    await assert.rejects(chatCompletionWithRetry({ messages: [{ role: 'user', content: 'hi' }] }, 2), /HTTP 401/);
    // 401 is not retried on the same candidate, but the configured fallback candidate is still tried once.
    assert.equal(stub.requests.length - before401, 2);

    const beforeFallback = stub.requests.length;
    mode = 'fallback';
    const fallback = await chatCompletionWithRetry({ messages: [{ role: 'user', content: 'hi' }] }, 0);
    assert.equal(fallback.message.content, 'fallback ok');
    assert.equal(fallback._usedModel, 'fallback-model');
    assert.equal(stub.requests.length - beforeFallback, 2);
    assert.equal(stub.requests.at(-1).json.model, 'fallback-model');
  });

  await check('10 timeout and cancellation semantics', async () => {
    resetConfig();
    setConfig({ api: { baseUrl: stubBase, apiKey: SYNTHETIC_KEY, model: 'slow-model', timeoutMs: 5000 } });
    stub.reset();
    stub.setHandler(() => ({ ...okResponse(), delayMs: 250 }));
    const timed = await chatCompletion({
      messages: [{ role: 'user', content: 'slow' }],
      responseTimeouts: { headersMs: 60 }
    }).catch(e => e);
    assert.equal(timed.code, 'MODEL_RESPONSE_TIMEOUT');
    assert.equal(timed.timeoutKind, 'response-headers');
    assert.match(timed.message, /超时/);

    const controller = new AbortController();
    controller.abort(Object.assign(Error('已取消'), { name: 'AbortError' }));
    const aborted = await chatCompletion({
      messages: [{ role: 'user', content: 'cancel' }],
      signal: controller.signal
    }).catch(e => e);
    assert.match(aborted.message, /已取消/);
    assert.equal(isRetryableError(aborted), false);
  });

  await check('11 image-compat degrade path is executed once and re-sends with first frame', async () => {
    resetConfig();
    setConfig({ api: { baseUrl: stubBase, apiKey: SYNTHETIC_KEY, model: 'vision-model', timeoutMs: 5000 } });
    __resetImageCompatCache();
    __setImageCompatConverter(async () => 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=');
    stub.reset();
    let call = 0;
    stub.setHandler((record) => {
      call += 1;
      const url = record.json.messages[0].content.find(p => p.type === 'image_url')?.image_url?.url || '';
      if (url.startsWith('data:image/gif')) {
        return { status: 400, json: { error: { message: 'unsupported image format: image/gif' } } };
      }
      assert.ok(url.startsWith('data:image/png'));
      return okResponse({ content: 'saw image', model: 'vision-model' });
    });
    try {
      const result = await chatCompletion({
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'look at this GIF 原图（测试）' },
            { type: 'image_url', image_url: { url: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==' } }
          ]
        }]
      });
      assert.equal(result.message.content, 'saw image');
      assert.equal(result.degraded, true);
      assert.match(result.degradeNote, /GIF/);
      assert.equal(call, 2);
      assert.equal(stub.requests.length, 2);
    } finally { __setImageCompatConverter(null); __resetImageCompatCache(); }
  });

  console.log(JSON.stringify({ status: 'PASS', suite: 'model', checks }));
} finally {
  resetTransport();
  resetConfig();
  await stub.close();
}

// T02-R2 public model client isolation regression: request snapshots, Wire
// callback isolation, retries, degradation, concurrency and observation
// consistency. Uses only public tree modules and an in-process transport mock.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chatCompletion as chatCompletionRaw, chatCompletionWithRetry as chatCompletionWithRetryRaw } from '../src/models/llm.js';
import { resetConfig, setConfig } from '../src/runtime/public-config.js';
import { resetTransport, setTransport } from '../src/runtime/transport.js';
import { withObservation } from '../src/observability/operation-context.js';

// MA-12: chatCompletion requires an explicit skillManager (null = no extensions).
// These isolation tests exercise the no-extension mode.
const chatCompletion = (input, ...rest) => chatCompletionRaw({ skillManager: null, ...input }, ...rest);
const chatCompletionWithRetry = (input, ...rest) => chatCompletionWithRetryRaw({ skillManager: null, ...input }, ...rest);

const okBody = JSON.stringify({
  model: 'synthetic-model',
  choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
});

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => typeof payload === 'string' ? payload : JSON.stringify(payload)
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

const digest = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const describe = value => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return { chars: text.length, digest: digest(text), keyVersion: 'r2-public', qualification: 'metadata-only' };
};
function collector() {
  const events = [], inputs = [];
  const scope = {
    kind: 'model.call',
    purpose: 'chat',
    purposeId: 'chat',
    callId: '00000000-0000-4000-8000-000000000010',
    isActive: () => true,
    correlation: { sessionId: 'fixture-session', runId: 'fixture-run' },
    modelRequest: { attempts: 0 },
    describe,
    onModelInput: input => inputs.push(input),
    event: (type, fields = {}) => events.push({ type, ...fields })
  };
  return { events, inputs, scope };
}

const tests = [];
const test = (id, name, fn) => tests.push({ id, name, fn });

test('ISO-01', 'cancel during first beforeRequest checks once and sends zero physical requests', async () => {
  configureApi();
  let physical = 0, checks = 0;
  setTransport(async () => { physical += 1; return jsonResponse(okBody); });
  try {
    const reason = Object.assign(new Error('cancel during first beforeRequest'), { code: 'ISO01' });
    const controller = new AbortController();
    await assert.rejects(() => chatCompletion({
      messages: [{ role: 'user', content: 'original' }],
      signal: controller.signal,
      beforeRequest: () => { checks += 1; controller.abort(reason); }
    }), error => error === reason && error.code === 'ISO01');
    assert.equal(checks, 1);
    assert.equal(physical, 0);
  } finally { resetTransport(); resetConfig(); }
});

test('ISO-02', 'mutating caller messages in second beforeRequest does not change prepared request', async () => {
  configureApi();
  const messages = [{ role: 'user', content: 'original' }];
  const sent = [];
  let checks = 0;
  setTransport(async (_url, options) => { sent.push(JSON.parse(options.body)); return jsonResponse(okBody); });
  try {
    await chatCompletion({
      messages,
      beforeRequest: () => {
        checks += 1;
        if (checks === 2) messages[0].content = 'changed';
      }
    });
    assert.equal(checks, 2);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].messages[0].content, 'original');
    assert.equal(messages[0].content, 'changed');
  } finally { resetTransport(); resetConfig(); }
});

test('ISO-03', 'asynchronous caller mutation during second check does not drift prepared request', async () => {
  configureApi();
  const messages = [{ role: 'user', content: 'original' }];
  const sent = [];
  let checks = 0;
  setTransport(async (_url, options) => { sent.push(JSON.parse(options.body)); return jsonResponse(okBody); });
  try {
    await chatCompletion({
      messages,
      beforeRequest: async () => {
        checks += 1;
        if (checks === 2) {
          await new Promise(resolve => setTimeout(resolve, 5));
          messages[0].content = 'async-changed';
        }
      }
    });
    assert.equal(checks, 2);
    assert.equal(sent[0].messages[0].content, 'original');
    assert.equal(messages[0].content, 'async-changed');
  } finally { resetTransport(); resetConfig(); }
});

test('ISO-04', 'Wire callback in-place text mutation affects sent body only', async () => {
  configureApi();
  const messages = [{ role: 'user', content: 'original' }];
  const sent = [];
  setTransport(async (_url, options) => { sent.push(JSON.parse(options.body)); return jsonResponse(okBody); });
  try {
    await chatCompletion({
      messages,
      composeWireContext: body => {
        body.messages[0].content = 'callback';
        return { body };
      }
    });
    assert.equal(sent[0].messages[0].content, 'callback');
    assert.equal(messages[0].content, 'original');
  } finally { resetTransport(); resetConfig(); }
});

test('ISO-05', 'Wire callback mutating multimodal parts does not pollute caller nested objects', async () => {
  configureApi();
  const messages = [{
    role: 'user',
    content: [
      { type: 'text', text: 'original text' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
    ]
  }];
  const original = structuredClone(messages);
  const sent = [];
  setTransport(async (_url, options) => { sent.push(JSON.parse(options.body)); return jsonResponse(okBody); });
  try {
    await chatCompletion({
      messages,
      composeWireContext: body => {
        body.messages[0].content[0].text = 'wire text';
        body.messages[0].content[1].image_url.url = 'data:image/png;base64,BBBB';
        return { body };
      }
    });
    assert.equal(sent[0].messages[0].content[0].text, 'wire text');
    assert.equal(sent[0].messages[0].content[1].image_url.url, 'data:image/png;base64,BBBB');
    assert.deepEqual(messages, original);
  } finally { resetTransport(); resetConfig(); }
});

test('ISO-06', 'Wire callback mutating tool schema does not pollute caller tool definitions', async () => {
  configureApi();
  const tools = [{
    type: 'function',
    function: {
      name: 'lookup',
      description: 'original tool',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'original query' } },
        required: ['query']
      }
    }
  }];
  const original = structuredClone(tools);
  const sent = [];
  setTransport(async (_url, options) => { sent.push(JSON.parse(options.body)); return jsonResponse(okBody); });
  try {
    await chatCompletion({
      messages: [{ role: 'user', content: 'use tool' }],
      tools,
      composeWireContext: body => {
        body.tools[0].function.description = 'wire tool';
        body.tools[0].function.parameters.properties.query.description = 'wire query';
        body.tools[0].function.parameters.required.push('extra');
        return { body };
      }
    });
    assert.equal(sent[0].tools[0].function.description, 'wire tool');
    assert.equal(sent[0].tools[0].function.parameters.properties.query.description, 'wire query');
    assert.deepEqual(sent[0].tools[0].function.parameters.required, ['query', 'extra']);
    assert.deepEqual(tools, original);
  } finally { resetTransport(); resetConfig(); }
});

test('ISO-07', 'Wire callback returning an entirely new body object sends that body', async () => {
  configureApi();
  const messages = [{ role: 'user', content: 'original' }];
  const sent = [];
  setTransport(async (_url, options) => { sent.push(JSON.parse(options.body)); return jsonResponse(okBody); });
  try {
    await chatCompletion({
      messages,
      composeWireContext: body => ({
        body: { ...body, model: 'wire-model', messages: [{ role: 'user', content: 'replacement' }] }
      })
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].model, 'wire-model');
    assert.deepEqual(sent[0].messages, [{ role: 'user', content: 'replacement' }]);
    assert.deepEqual(messages, [{ role: 'user', content: 'original' }]);
  } finally { resetTransport(); resetConfig(); }
});

test('ISO-08', 'Wire callback mutation followed by throw leaves caller input untouched and sends nothing', async () => {
  configureApi();
  const messages = [{ role: 'user', content: 'original' }];
  const tools = [{ type: 'function', function: { name: 'lookup', description: 'original', parameters: { type: 'object', properties: {} } } }];
  const originalMessages = structuredClone(messages), originalTools = structuredClone(tools);
  let physical = 0;
  setTransport(async () => { physical += 1; return jsonResponse(okBody); });
  try {
    await assert.rejects(() => chatCompletion({
      messages,
      tools,
      composeWireContext: body => {
        body.messages[0].content = 'mutated-before-throw';
        body.tools[0].function.description = 'mutated-tool';
        throw new Error('wire callback failed');
      }
    }));
    assert.equal(physical, 0);
    assert.deepEqual(messages, originalMessages);
    assert.deepEqual(tools, originalTools);
  } finally { resetTransport(); resetConfig(); }
});

test('ISO-09', 'parameter degradation reuses clean base body without accumulating Wire edits', async () => {
  configureApi();
  const messages = [{ role: 'user', content: 'original' }];
  const bodies = [];
  const send = [];
  setTransport(async (_url, options) => {
    const body = JSON.parse(options.body);
    bodies.push(body);
    send.push(options.body);
    if (body.thinking) return jsonResponse({ error: { message: 'thinking is not supported for this model' } }, 400);
    return jsonResponse(okBody);
  });
  try {
    const result = await chatCompletion({
      messages,
      overrides: { baseUrl: 'https://api.deepseek.com/v1', apiKey: 'test-key', model: 'deepseek-chat', timeoutMs: 5000, thinkingMode: 'on' },
      composeWireContext: body => {
        body.messages[0].content = `${body.messages[0].content}|wire`;
        return { body };
      }
    });
    assert.equal(result.degraded, true);
    assert.equal(bodies.length, 2);
    assert.ok(bodies[0].thinking, 'first attempt must carry thinking parameter');
    assert.equal(Object.hasOwn(bodies[1], 'thinking'), false, 'degraded attempt must strip thinking parameter');
    assert.equal(bodies[0].messages[0].content, 'original|wire');
    assert.equal(bodies[1].messages[0].content, 'original|wire');
    assert.equal(messages[0].content, 'original');
  } finally { resetTransport(); resetConfig(); }
});

test('ISO-10', 'cancellation during retry prevents additional physical requests', async () => {
  configureApi();
  let physical = 0;
  const reason = Object.assign(new Error('cancelled after first failure'), { code: 'ISO10' });
  const controller = new AbortController();
  setTransport(async () => {
    physical += 1;
    controller.abort(reason);
    return jsonResponse({ error: { message: 'synthetic down' } }, 503);
  });
  try {
    await assert.rejects(() => chatCompletionWithRetry({
      messages: [{ role: 'user', content: 'retry' }],
      signal: controller.signal
    }, 1), error => error === reason && error.code === 'ISO10');
    assert.equal(physical, 1);
  } finally { resetTransport(); resetConfig(); }
});

test('ISO-11', 'two concurrent requests sharing caller messages do not cross-pollute', async () => {
  configureApi();
  const messages = [{ role: 'user', content: 'shared' }];
  const seen = [];
  setTransport(async (_url, options) => {
    const body = JSON.parse(options.body);
    seen.push(body.messages[0].content);
    await new Promise(resolve => setTimeout(resolve, 3));
    return jsonResponse(okBody);
  });
  try {
    await Promise.all([0, 1].map(index => chatCompletion({
      messages,
      composeWireContext: body => {
        body.messages[0].content = `wire-${index}`;
        return { body };
      }
    })));
    assert.deepEqual([...seen].sort(), ['wire-0', 'wire-1']);
    assert.equal(messages[0].content, 'shared');
  } finally { resetTransport(); resetConfig(); }
});

test('ISO-12', 'deeply nested JSON Schema is isolated from Wire callback mutations', async () => {
  configureApi();
  const tools = [{
    type: 'function',
    function: {
      name: 'deep_tool',
      description: 'deep tool',
      parameters: {
        type: 'object',
        properties: {
          level1: {
            type: 'object',
            properties: {
              level2: {
                type: 'object',
                properties: { value: { type: 'string', description: 'orig-deep' } }
              }
            }
          }
        }
      }
    }
  }];
  const original = structuredClone(tools);
  const sent = [];
  setTransport(async (_url, options) => { sent.push(JSON.parse(options.body)); return jsonResponse(okBody); });
  try {
    await chatCompletion({
      messages: [{ role: 'user', content: 'deep' }],
      tools,
      composeWireContext: body => {
        body.tools[0].function.parameters.properties.level1.properties.level2.properties.value.description = 'wire-deep';
        return { body };
      }
    });
    assert.equal(sent[0].tools[0].function.parameters.properties.level1.properties.level2.properties.value.description, 'wire-deep');
    assert.deepEqual(tools, original);
  } finally { resetTransport(); resetConfig(); }
});

test('ISO-13', 'large multimodal base64 payload remains intact while text Wire edits stay isolated', async () => {
  configureApi();
  const large = 'data:image/png;base64,' + 'QUFB'.repeat(32768);
  const messages = [{
    role: 'user',
    content: [
      { type: 'text', text: 'inspect' },
      { type: 'image_url', image_url: { url: large } }
    ]
  }];
  const original = structuredClone(messages);
  const sent = [];
  setTransport(async (_url, options) => { sent.push(JSON.parse(options.body)); return jsonResponse(okBody); });
  try {
    await chatCompletion({
      messages,
      composeWireContext: body => {
        body.messages[0].content[0].text = 'inspect-wire';
        return { body };
      }
    });
    assert.equal(sent[0].messages[0].content[0].text, 'inspect-wire');
    assert.equal(sent[0].messages[0].content[1].image_url.url, large);
    assert.deepEqual(messages, original);
  } finally { resetTransport(); resetConfig(); }
});

test('ISO-14', 'deeply frozen caller inputs remain valid and unmodified', async () => {
  configureApi();
  const deepFreeze = value => {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const child of Object.values(value)) deepFreeze(child);
    }
    return value;
  };
  const messages = deepFreeze([{ role: 'user', content: 'frozen' }]);
  const tools = deepFreeze([{ type: 'function', function: { name: 't', description: 'frozen tool', parameters: { type: 'object', properties: {} } } }]);
  const beforeMessages = structuredClone(messages), beforeTools = structuredClone(tools);
  const sent = [];
  setTransport(async (_url, options) => { sent.push(JSON.parse(options.body)); return jsonResponse(okBody); });
  try {
    const result = await chatCompletion({
      messages,
      tools,
      composeWireContext: body => {
        body.messages[0].content = 'frozen-wire';
        body.tools[0].function.description = 'frozen-wire-tool';
        return { body };
      }
    });
    assert.equal(result.message.content, 'ok');
    assert.equal(sent[0].messages[0].content, 'frozen-wire');
    assert.equal(sent[0].tools[0].function.description, 'frozen-wire-tool');
    assert.deepEqual(messages, beforeMessages);
    assert.deepEqual(tools, beforeTools);
  } finally { resetTransport(); resetConfig(); }
});

test('ISO-15', 'Wire digest, measured budget body and actual serialized request stay consistent', async () => {
  configureApi();
  const messages = [{ role: 'user', content: 'original', extra: undefined, stamp: { toJSON: () => 'stamped' }, literalNull: null }];
  const sent = [], measured = [], measuredRaw = [];
  setTransport(async (_url, options) => { sent.push(String(options.body)); return jsonResponse(okBody); });
  const c = collector();
  try {
    await withObservation(c.scope, () => chatCompletion({
      messages,
      composeWireContext: body => ({
        body: {
          ...body,
          messages: body.messages.map(message => ({
            ...message,
            content: 'wire-' + message.content,
            wireOnly: { toJSON: () => 'wire-stamped' }
          }))
        }
      }),
      measureWireInput: body => {
        measuredRaw.push(body);
        measured.push(JSON.parse(JSON.stringify(body)));
        return { estimatedTotalInputTokens: 3 };
      }
    }));
    assert.equal(sent.length, 1);
    assert.equal(measured.length, 1);
    assert.equal(measuredRaw[0].messages[0].wireOnly, 'wire-stamped', 'measured body must carry JSON-normalized Wire output');
    assert.equal(measured[0].messages[0].content, 'wire-original');
    assert.equal(measured[0].messages[0].stamp, 'stamped');
    assert.equal(measured[0].messages[0].wireOnly, 'wire-stamped');
    assert.equal(Object.hasOwn(measured[0].messages[0], 'extra'), false);
    assert.deepEqual(JSON.parse(sent[0]), measured[0]);
    assert.equal(c.inputs.length, 1);
    assert.equal(c.inputs[0].serialized, sent[0]);
    const started = c.events.find(event => event.type === 'model.attempt.started' || event.type.endsWith('.started') && event.request);
    assert.ok(started && started.request, 'attempt observation must carry wire request reference');
    const expected = describe(sent[0]);
    assert.equal(started.request.digest, expected.digest);
    assert.equal(started.request.chars, expected.chars);
  } finally { resetTransport(); resetConfig(); }
});

let failed = 0;
for (const { id, name, fn } of tests) {
  try {
    await fn();
    console.log(`PASS ${id} ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${id} ${name}`);
    console.error(error?.stack || error);
  }
}
if (failed) {
  console.error(`[t02-models-isolation-public-unit] ${failed}/${tests.length} failed`);
  process.exit(1);
}
console.log(`[t02-models-isolation-public-unit] ${tests.length}/${tests.length} passed`);

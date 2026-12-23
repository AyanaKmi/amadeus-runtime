// Validation 02: behavioral parity tests ported from private test/foundation-unit.mjs
// into the isolated migrated tree. No real model/LocalChannel/network/data is used.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase04-b-foundation-'));
process.env.AMADEUS_DATA_DIR = dataDir;

const { decideWake } = await import('../src/bot/chat/wake-policy.js');
const { runAgent } = await import('../src/bot/chat/agent-runner.js');
const { DEFAULT_CONFIG, deepMerge, setRuntimeConfig } = await import('../src/runtime/public-config.js');
const { traceSpan, withTraceSession, finishTrace, configureTraceConfig } = await import('../src/observability/trace.js');
configureTraceConfig({ enabled: false, dataDir });
const { SkillManager } = await import('../src/capabilities/extensions/skills/manager.js');

setRuntimeConfig(structuredClone(DEFAULT_CONFIG));
const results = [];
const check = async (name, fn) => {
  await fn();
  results.push({ name, status: 'PASS' });
  console.log(`PASS ${name}`);
};

const policy = (extra = {}) => decideWake({
  triggerEntries: [{ text: 'ordinary', atMe: false }],
  cfg: { contextTier: 1, historyCount: 8, keywords: ['hello'], randomPercent: 50 },
  roll: 99, ...extra
});

function fixture(script, { defs = [], rounds = 6 } = {}) {
  const session = { id: 'unit', startedAt: Date.now(), sent: [], messages: [],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0 }, rounds: 0 };
  const context = { cfg: { api: { maxRounds: rounds } }, messages: [
    { role: 'system', content: 'system' }, { role: 'user', content: 'user' }
  ], toolDefs: defs, openAiTools: [], ctx: { session }, skillContext: {} };
  const requests = [];
  let index = 0;
  const complete = async ({ messages }) => {
    requests.push(structuredClone(messages));
    const next = script[index++];
    if (next instanceof Error) throw next;
    assert.ok(next, 'unexpected extra LLM request');
    return { message: next, usage: {}, model: 'mock', raw: { id: 'mock-response' } };
  };
  const controller = new AbortController();
  const deps = { signal: controller.signal, triggerEntries: [], sessions: { update() {} }, complete };
  return { session, context, requests, controller, deps, run: (extra = {}) => runAgent(session, context, { ...deps, ...extra }) };
}
const call = (name, id = 'c1') => ({ id, type: 'function', function: { name, arguments: '{}' } });

await check('Wake: private / mention / keyword / random / non-trigger / active', async () => {
  assert.equal(policy({ isPrivate: true }).shouldWake, true);
  assert.equal(policy({ triggerEntries: [{ text: 'ordinary', atMe: true }] }).tier, 1);
  assert.equal(policy({ triggerEntries: [{ text: 'hello', atMe: false }],
    cfg: { contextTier: 2, historyCount: 8, keywords: ['hello'] } }).tier, 2);
  const random = policy({ cfg: { contextTier: 3, historyCount: 8, randomPercent: 50 }, roll: 1 });
  assert.equal(random.shouldWake, true);
  assert.equal(random.reason, '随机命中(1%)');
  assert.ok(Object.isFrozen(random));
  assert.equal(policy().shouldWake, false);
  assert.equal(policy({ activeTopic: 'topic' }).activeTopic, 'topic');
});

await check('Agent: plain text is noreply and never becomes a send effect', async () => {
  const f = fixture([{ content: 'private reasoning' }]);
  assert.equal((await f.run()).status, 'noreply');
  assert.equal(f.session.sent.length, 0);
  assert.equal(f.requests.length, 1);
});

await check('Agent: direct mention text-only gets one delivery round even at round limit', async () => {
  const send = { id: 'send_message', parameters: { type: 'object' }, execute: async ({ session }) => {
    session.sent.push({ type: 'text', text: 'confirmed reply' });
    return { content: 'ok' };
  } };
  const triggerEntries = [{ atMe: true, text: '明确提问' }];
  const f = fixture([{ content: 'draft should stay private' }, { tool_calls: [call('send_message')] }],
    { rounds: 1, defs: [send, { id: 'side_effect' }] });
  const requestedTools = [];
  const complete = args => { requestedTools.push(args.tools); return f.deps.complete(args); };
  assert.equal((await f.run({ triggerEntries, complete })).status, 'done');
  assert.equal(f.requests.length, 2);
  assert.match(f.requests[1].at(-1).content, /send_message/);
  assert.ok(!JSON.stringify(f.requests[1]).includes('draft should stay private'));
  assert.deepEqual(requestedTools[1].map(tool => tool.function.name), ['send_message']);

  const silent = fixture([{ content: 'draft' }, { content: 'still a draft' }], { defs: [send] });
  assert.equal((await silent.run({ triggerEntries })).status, 'noreply');
  assert.equal(silent.requests.length, 2);
  assert.deepEqual(silent.session.sent, []);
});

await check('Agent: one tool then finish preserves tool_call_id and strips raw', async () => {
  const f = fixture([{ tool_calls: [call('deliver')] }, { tool_calls: [call('finish', 'end')] }], {
    defs: [{ id: 'deliver', execute: async (ctx) => { ctx.session.sent.push({ text: 'sent' }); return { content: 'ok' }; } },
      { id: 'finish', execute: async () => ({ content: 'finished' }) }]
  });
  assert.equal((await f.run()).status, 'done');
  assert.equal(f.requests[1].find((m) => m.role === 'tool').tool_call_id, 'c1');
  assert.equal(f.session.outcome.turn.end, 'explicit-finish');
  assert.equal(f.requests.length, 2);
  assert.ok(f.requests[1].filter((m) => m.role === 'assistant').every((m) => !('raw' in m)));
});

await check('Agent: private content + finish is delivered once', async () => {
  const sends = [];
  const f = fixture([{ content: 'reply body', tool_calls: [call('finish', 'end')] }], {
    defs: [
      { id: 'finish', execute: async (ctx) => { ctx.session.finishReason ||= 'silence'; return { content: 'finished' }; } },
      { id: 'send_message', execute: async (ctx, args) => {
        sends.push(args.messages);
        ctx.session.sent.push({ type: 'text', text: args.messages });
        return { content: JSON.stringify({ ok: true }) };
      } },
    ]
  });
  f.context.ctx.privateTextReply = true;
  f.context.ctx.chatKey = 'private:1';
  const result = await f.run();
  assert.equal(result.status, 'done');
  assert.deepEqual(sends, ['reply body']);
  assert.equal(f.session.sent.length, 1);
  assert.equal(f.session.finalReplyDisposition.state, 'delivered');
});

await check('Agent: group content + finish stays silent', async () => {
  const sends = [];
  const f = fixture([{ content: 'group aside', tool_calls: [call('finish', 'end')] }], {
    defs: [
      { id: 'finish', execute: async (ctx) => { ctx.session.finishReason ||= 'silence'; return { content: 'finished' }; } },
      { id: 'send_message', execute: async (ctx, args) => { sends.push(args.messages); ctx.session.sent.push({ type: 'text', text: args.messages }); return { content: '{}' }; } },
    ]
  });
  f.context.ctx.chatKey = 'group:1';
  const result = await f.run();
  assert.equal(result.status, 'noreply');
  assert.deepEqual(sends, []);
  assert.equal(f.session.sent.length, 0);
  assert.equal(f.session.outcome.turn.end, 'explicit-finish');
});

await check('Agent: group no-tool end is implicit, not explicit silence', async () => {
  const f = fixture([{ content: '' }]);
  f.context.ctx.chatKey = 'group:1';
  assert.equal((await f.run()).status, 'noreply');
  assert.equal(f.session.outcome.turn.end, 'implicit-no-tool');
});

await check('Agent: private content + finish with read tool is not auto-sent', async () => {
  const sends = [];
  const f = fixture([{ content: 'let me check', tool_calls: [call('web_search', 'r1'), call('finish', 'end')] }], {
    defs: [
      { id: 'web_search', execute: async () => ({ content: 'result' }) },
      { id: 'finish', execute: async (ctx) => { ctx.session.finishReason ||= 'silence'; return { content: 'finished' }; } },
      { id: 'send_message', execute: async (ctx, args) => { sends.push(args.messages); ctx.session.sent.push({ type: 'text', text: args.messages }); return { content: '{}' }; } },
    ]
  });
  f.context.ctx.privateTextReply = true;
  f.context.ctx.chatKey = 'private:1';
  const result = await f.run();
  assert.equal(result.status, 'noreply');
  assert.deepEqual(sends, []);
});

await check('Agent: private send_message + finish does not resend same text', async () => {
  const sends = [];
  const sendCall = { id: 's1', type: 'function', function: { name: 'send_message', arguments: JSON.stringify({ messages: 'same text' }) } };
  const f = fixture([{ content: 'same text', tool_calls: [sendCall, call('finish', 'end')] }], {
    defs: [
      { id: 'finish', execute: async (ctx) => { ctx.session.finishReason ||= 'done'; return { content: 'finished' }; } },
      { id: 'send_message', execute: async (ctx, args) => { sends.push(args.messages); ctx.session.sent.push({ type: 'text', text: args.messages }); return { content: '{}' }; } },
    ]
  });
  f.context.ctx.privateTextReply = true;
  f.context.ctx.chatKey = 'private:1';
  const result = await f.run();
  assert.equal(result.status, 'done');
  assert.deepEqual(sends, ['same text']);
  assert.equal(f.session.sent.length, 1);
});

await check('Agent: private final reply retries one definite pre-send failure', async () => {
  let attempts = 0;
  const f = fixture([{ content: 'retry me', tool_calls: [call('finish', 'end')] }], {
    defs: [
      { id: 'finish', execute: async (ctx) => { ctx.session.finishReason ||= 'silence'; return { content: 'finished' }; } },
      { id: 'send_message', execute: async (ctx, args) => {
        attempts += 1;
        if (attempts === 1) return { content: 'rejected before transport', isError: true, deliveryState: 'failed', retryable: true };
        ctx.session.sent.push({ type: 'text', text: args.messages });
        return { content: '{}' };
      } },
    ]
  });
  f.context.ctx.privateTextReply = true;
  f.context.ctx.chatKey = 'private:1';
  const result = await f.run();
  assert.equal(result.status, 'done');
  assert.equal(attempts, 2);
  assert.equal(f.session.sent.length, 1);
  assert.equal(f.session.finalReplyDisposition.state, 'delivered');
});

await check('Agent: private unknown delivery is not retried', async () => {
  let attempts = 0;
  const f = fixture([{ content: 'unknown delivery', tool_calls: [call('finish', 'end')] }], {
    defs: [
      { id: 'finish', execute: async (ctx) => { ctx.session.finishReason ||= 'silence'; return { content: 'finished' }; } },
      { id: 'send_message', execute: async () => {
        attempts += 1;
        return { content: 'timeout', isError: true, deliveryState: 'unknown', retryable: true };
      } },
    ]
  });
  f.context.ctx.privateTextReply = true;
  f.context.ctx.chatKey = 'private:1';
  const result = await f.run();
  assert.equal(result.status, 'noreply');
  assert.equal(attempts, 1);
  assert.equal(f.session.finalReplyDisposition.state, 'unknown');
});

await check('Agent: multiple tools, thrown tool error and multimodal results return to model', async () => {
  const f = fixture([{ tool_calls: [call('broken'), call('image', 'c2')] }, { content: 'end' }], {
    defs: [{ id: 'broken', execute: async () => { throw new Error('fixture tool failure'); } },
      { id: 'image', execute: async () => ({ content: [
        { type: 'text', text: 'image result' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }
      ] }) }]
  });
  await f.run();
  const second = f.requests[1];
  assert.match(second.find((m) => m.role === 'tool').content, /fixture tool failure/);
  assert.deepEqual(second.filter((m) => m.role === 'tool').map((m) => m.tool_call_id), ['c1', 'c2']);
  assert.ok(Array.isArray(second.at(-1).content));
  assert.equal(second.at(-1).role, 'user');
});

await check('Agent: log preview, model clamp and retrieval references are independent', async () => {
  const content = 'x'.repeat(3000);
  const retrieval = { evidence: [{ itemId: 'ki_aaaaaaaaaa', revision: 1 }] };
  for (const maxResultChars of [0, 500]) {
    const f = fixture([{ tool_calls: [call('lookup')] }, { content: 'end' }], {
      defs: [{ id: 'lookup', execute: async () => ({ content, retrieval }) }]
    });
    f.context.cfg.store = { toolExecution: { maxResultChars } };
    await f.run();
    const sent = f.requests[1].find(row => row.role === 'tool');
    const saved = f.session.messages.find(row => row.toolCall)?.toolCall;
    assert.equal(saved.callId, sent.tool_call_id);
    assert.deepEqual(saved.retrieval, retrieval);
    assert.equal(Object.hasOwn(sent, 'retrieval'), false);
    assert.deepEqual(saved.resultDelivery, { originalChars: 3000, modelChars: sent.content.length,
      modelTruncated: maxResultChars > 0, logChars: saved.result.length, logTruncated: maxResultChars === 0,
      modelResponseRound: 2 });
    assert.equal(saved.result, sent.content.slice(0, 2000));
  }
  const last = fixture([{ tool_calls: [call('lookup')] }], {
    rounds: 1, defs: [{ id: 'lookup', execute: async () => ({ content }) }]
  });
  await last.run();
  assert.equal(last.session.messages.find(row => row.toolCall).toolCall.resultDelivery.modelResponseRound, null);
});

await check('Agent: LLM error propagates; aborted and maxRounds stop work', async () => {
  const broken = fixture([new Error('fixture LLM failure')]);
  await assert.rejects(broken.run(), /fixture LLM failure/);
  const aborted = fixture([]);
  aborted.controller.abort();
  assert.equal((await aborted.run()).status, 'aborted');
  assert.equal(aborted.requests.length, 0);
  const limited = fixture([{ tool_calls: [call('noop')] }], { rounds: 1,
    defs: [{ id: 'noop', execute: async () => ({ content: 'ok' }) }] });
  await limited.run();
  assert.equal(limited.requests.length, 1);
  assert.equal(limited.session.finishReason, '轮次用尽，未发送任何消息');
  assert.equal(limited.session.outcome.turn.end, 'round-limit');
});

await check('Agent: final-round reminder rides on the tool result instead of adding a user turn', async () => {
  const f = fixture([{ tool_calls: [call('lookup')] }, { content: 'end' }], {
    rounds: 4, defs: [{ id: 'lookup', execute: async () => ({ content: 'lookup result' }) }]
  });
  await f.run();
  const first = f.requests[0];
  assert.ok(!JSON.stringify(first).includes('【系统提醒】'), '前面轮次不提醒');
  const second = f.requests[1];
  assert.equal(second.at(-1).role, 'tool');
  assert.match(second.at(-1).content, /lookup result/);
  assert.match(second.at(-1).content, /【系统提醒】/);
  assert.equal(second.filter((m) => m.role === 'user').length, 1);
});

await check('Trace: off by default, bounded, scoped, idempotent, no raw secret error', async () => {
  const off = { id: 'off', startedAt: Date.now() };
  traceSpan('LLM', {}, off)();
  assert.equal(off.trace, undefined);
  configureTraceConfig({ enabled: true, maxSpans: 8, sampleRate: 1, dataDir });
  try {
    const session = { id: 'trace', startedAt: Date.now() };
    await withTraceSession(session, async () => {
      const end = traceSpan('Extension', { extensionId: 'safe_extension', apiKey: 'SECRET' });
      end(new Error('SECRET prompt cookie token'));
      end();
      for (let i = 0; i < 20; i++) traceSpan('LLM')();
    });
    finishTrace(session);
    assert.equal(session.trace.spans.length, 8);
    assert.ok(session.trace.dropped > 0);
    assert.equal(session.trace.spans.at(-1).stage, 'Total');
    assert.equal(session.trace.spans[0].error, 'operation-failed');
    assert.ok(!JSON.stringify(session.trace).includes('SECRET'));
    assert.equal(session.trace.spans[0].extensionId, 'safe_extension');
    const other = { id: 'other', startedAt: Date.now() };
    withTraceSession(other, () => traceSpan('LLM')());
    assert.equal(other.trace.spans[0].sessionId, 'other');
  } finally { configureTraceConfig({ enabled: false }); setRuntimeConfig(structuredClone(DEFAULT_CONFIG)); }
});

await check('Extension: real migrated SkillManager hook dispatch survives replace/unregister/clear', async () => {
  const manager = new SkillManager();
  const make = (id, hooks = {}) => ({ manifest: { id, name: id, defaultEnabled: true }, hooks });
  const seen = [];
  for (let i = 0; i < 100; i++) manager.register(make(`irrelevant_${i}`));
  manager.register(make('subscriber', { ping: () => seen.push('first') }));
  manager.registry.list = () => { throw new Error('hot path scanned all extensions'); };
  await manager.runHook('ping');
  assert.deepEqual(manager.getPromptSections(), []);
  assert.deepEqual(seen, ['first']);
  delete manager.registry.list;
  manager.register(make('subscriber', { pong: () => seen.push('second') }));
  await manager.runHook('ping');
  await manager.runHook('pong');
  assert.deepEqual(seen, ['first', 'second']);
  manager.unregister('subscriber');
  assert.equal(manager.registry.forHook('pong').length, 0);
  manager.registry.clear();
  assert.equal(manager.registry.forHook('ping').length, 0);
});

const out = { status: 'PASS', suite: 'foundation-parity', checks: results.length, results };
fs.mkdirSync(path.join(os.tmpdir(), 'amadeus-phase04-b-outputs'), { recursive: true });
fs.writeFileSync(path.join(os.tmpdir(), 'amadeus-phase04-b-outputs', 'foundation-parity.json'), JSON.stringify(out, null, 2));
console.log('PASS foundation-parity', JSON.stringify({ status: out.status, checks: out.checks }));
fs.rmSync(dataDir, { recursive: true, force: true });

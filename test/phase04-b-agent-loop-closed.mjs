// Validation 01: real migrated runAgent closed loop driven entirely in the isolated tree.
// Pipeline: ChatStore synthetic ingress -> wake-policy/wake-scan -> SessionRegistry session ->
// turn-runner/turn-outcome -> original runAgent loop -> request-assembler -> mock complete
// (OpenAI-compatible response) -> tool guard/execute -> tool result backfill with tool_call_id ->
// next model round -> send_message/finish -> trace/final status -> session finish cleanup.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase04-b-agent-loop-'));
process.env.AMADEUS_DATA_DIR = dataDir;

const { DEFAULT_CONFIG, setRuntimeConfig, getConfig } = await import('../src/runtime/public-config.js');
const { ChatStore } = await import('../src/bot/chat/store.js');
const { SessionRegistry } = await import('../src/bot/chat/sessions.js');
const { InMemoryChatRepository } = await import('../src/storage/chat/in-memory-repository.js');
const { InMemorySessionRepository } = await import('../src/storage/sessions/in-memory-repository.js');
const { decideWake } = await import('../src/bot/chat/wake-policy.js');
const { scanWakeUnread } = await import('../src/bot/chat/wake-scan.js');
const { createTurnRunner } = await import('../src/bot/chat/turn-runner.js');
const { createTurnOutcome } = await import('../src/bot/chat/turn-outcome.js');
const { buildRunRecord, configureTraceConfig } = await import('../src/observability/trace.js');
configureTraceConfig({ enabled: true, maxSpans: 128, sampleRate: 1, dataDir });
const { createToolRegistry } = await import('../src/capabilities/extensions/tool-registry.js');

const cfg = structuredClone(DEFAULT_CONFIG);
cfg.api.model = 'mock-offline-model';
cfg.api.provider = 'mock-offline';
cfg.api.maxRounds = 4;
cfg.store.contextTier = 1;
cfg.store.historyCount = 8;
cfg.store.keywords = [];
cfg.chatActive = { enabled: true, ttlMinutes: 30 }; // keep explicit finish path instead of auto-settle
cfg.trace = { enabled: true, maxSpans: 128, sampleRate: 1 };
setRuntimeConfig(cfg);

const schema = { type: 'object', properties: {} };
const calls = { echo: [], send: [], finish: [] };

function makeTools() {
  const registry = createToolRegistry();
  const registerTool = (def, options) => registry.registerTool(def, options);
  registerTool({
    id: 'echo', name: 'echo', description: 'controlled echo read tool', category: 'query', tier: 'core',
    parameters: schema,
    execution: { effect: 'read', parallel: true, dedupe: true, runCache: true, retryEffect: 'read' },
    execute: async (invokeCtx, args) => {
      calls.echo.push({ args, runSignalAborted: invokeCtx.runSignal?.aborted === true });
      return { content: JSON.stringify({ echoed: args.q ?? null, count: calls.echo.length }) };
    }
  }, { trustedExecution: true });
  registerTool({
    id: 'send_message', name: 'send_message', description: 'controlled send tool', category: 'messaging', tier: 'core',
    parameters: schema,
    execute: async (invokeCtx, args) => {
      calls.send.push(args.messages);
      invokeCtx.session.sent.push({ type: 'text', text: args.messages });
      return { content: JSON.stringify({ ok: true, messageIds: [calls.send.length] }) };
    }
  }, { trustedExecution: true });
  registerTool({
    id: 'finish', name: 'finish', description: 'controlled finish tool', category: 'messaging', tier: 'core',
    parameters: schema,
    execute: async (invokeCtx, args) => {
      calls.finish.push(args.reason ?? 'finish');
      invokeCtx.session.finishReason ||= args.reason || 'explicit finish';
      return { content: 'finished' };
    }
  }, { trustedExecution: true });
  return { registry, toolDefs: ['echo', 'send_message', 'finish'].map((id) => registry.getTool(id)) };
}

const { registry: toolRegistry, toolDefs } = makeTools();
const chatRepo = new InMemoryChatRepository();
const chatStore = new ChatStore(0, { repository: chatRepo });
const sessionRepo = new InMemorySessionRepository();
const sessions = new SessionRegistry(0, { repository: sessionRepo });
const chatKey = 'group:synthetic-001';

// 1) Synthetic channel-agnostic message entry (no LocalChannel/network/real data).
const entry = chatStore.appendIncoming(chatKey, {
  mid: 'synthetic-mid-1', ts: 1_800_000_000_000, senderId: 'u1', senderName: 'Synthetic User',
  text: '@Amadeus synthetic echo request', directText: 'synthetic echo request', atMe: true, atNames: ['@Amadeus']
});

// 2) Original wake-policy + wake-scan paging boundary.
const decision = decideWake({
  triggerEntries: [entry],
  cfg: { contextTier: 1, historyCount: 8, keywords: [], randomPercent: 0 },
  roll: 99
});
assert.equal(decision.shouldWake, true);
const scan = await scanWakeUnread({
  store: chatStore, chatKey, batchSize: 500,
  decide: (item) => decideWake({
    triggerEntries: [item],
    cfg: { contextTier: 1, historyCount: 8, keywords: [], randomPercent: 0 }, roll: 99
  }),
  yieldControl: async () => {}
});
assert.equal(scan.hasTrigger, true);
assert.equal(scan.decision.sourceEntryId, entry.id);
const drained = chatStore.drainUnreadFrom(chatKey, scan.batchFloorTs, { maxLocalId: chatStore.peekMaxLocalId(chatKey) });
assert.deepEqual(drained.batch.map((m) => m.id), [entry.id]);
assert.equal(drained.archived, 0);
assert.equal(chatStore.unreadCount(chatKey), 0);

// 3) Real SessionRegistry create + turn-runner/turn-outcome wrapper.
const session = sessions.create({ chatKey, trigger: drained.batch, triggerSummary: 'synthetic echo request', status: 'running' });
session.status = 'running';
session.chatKey = chatKey;
// 显式绑定本轮 Registry 实例；不可枚举，避免 SessionRepository 结构化克隆持久化时携带函数对象。
Object.defineProperty(session, 'toolRegistry', { value: toolRegistry, enumerable: false, configurable: true });
assert.equal(sessions.current.has(session.id), true);

const requests = [];
let step = 0;
const script = [
  {
    content: null,
    tool_calls: [{ id: 'call_echo_1', type: 'function', function: { name: 'echo', arguments: JSON.stringify({ q: 'ping' }) } }],
    usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
  },
  {
    content: null,
    tool_calls: [
      { id: 'call_echo_2', type: 'function', function: { name: 'echo', arguments: JSON.stringify({ q: 'ping' }) } },
      { id: 'call_send_1', type: 'function', function: { name: 'send_message', arguments: JSON.stringify({ messages: 'pong from migrated loop' }) } }
    ],
    usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26 }
  },
  {
    content: null,
    tool_calls: [{ id: 'call_finish_1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ reason: 'loop complete' }) } }],
    usage: { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35 }
  }
];
const complete = async (input) => {
  requests.push(structuredClone({ messages: input.messages, tools: input.tools, toolChoice: input.toolChoice, temperature: input.temperature }));
  assert.equal(input.signal.aborted, false);
  const next = script[step++];
  assert.ok(next, 'unexpected extra model round');
  return { message: next, usage: next.usage, model: 'mock-offline-model', raw: { id: `mock-response-${step}` } };
};

const events = [];
const activeTopics = new Map();
const outcome = createTurnOutcome({
  activeTopics, sessions,
  emit: (name, payload) => events.push({ name, payload }),
  releaseNormalIntent: () => {},
  getDeliveryRepo: () => null
});
const runner = createTurnRunner({
  store: chatStore, sessions,
  emit: (name, payload) => events.push({ name, payload }),
  getToolDefs: () => toolDefs,
  outcome,
  resolveChatName: async () => 'Synthetic Group',
  isAborted: () => false,
  isSessionAborted: () => false
});

const controller = new AbortController();
const runReturn = await runner.run(session, {
  kind: 'group', chatId: 'synthetic-001', chatKey,
  triggerEntries: drained.batch, tierInfo: decision, proactive: false,
  messages: [
    { role: 'system', content: 'Synthetic system prompt (offline).' },
    { role: 'user', content: 'synthetic echo request' }
  ],
  signal: controller.signal,
  complete
});

// 4) Assert full closed-loop contract.
// turn-runner (original source) records terminal state via outcome.finishSession and does not return a value.
assert.equal(runReturn, undefined);
assert.equal(session.status, 'done');
assert.equal(requests.length, 3, 'three model rounds: echo -> echo+send -> finish');
assert.equal(requests[0].toolChoice, 'auto');
assert.equal(requests[0].tools.length, 3);
assert.equal(requests[0].tools[0].type, 'function');
// Tool messages are backfilled with exact tool_call_id and in tool-call order.
const round2ToolMessages = requests[1].messages.filter((m) => m.role === 'tool');
assert.deepEqual(round2ToolMessages.map((m) => m.tool_call_id), ['call_echo_1']);
assert.match(round2ToolMessages[0].content, /"echoed":"ping"/);
const round3ToolMessages = requests[2].messages.filter((m) => m.role === 'tool');
assert.deepEqual(round3ToolMessages.map((m) => m.tool_call_id), ['call_echo_1', 'call_echo_2', 'call_send_1']);
// Assistant protocol messages never carry vendor raw payload back to the model.
assert.ok(requests[2].messages.filter((m) => m.role === 'assistant').every((m) => !('raw' in m)));
// Run-level read cache: second identical echo is served from cache, not executed twice.
assert.equal(calls.echo.length, 1, 'echo read tool executed once; second call served from run cache');
assert.deepEqual(calls.send, ['pong from migrated loop']);
assert.deepEqual(calls.finish, ['loop complete']);
assert.equal(session.sent.length, 1);
assert.equal(session.rounds, 3);
assert.equal(session.outcome.turn.end, 'explicit-finish');
assert.equal(session.usage.calls, 3);
assert.equal(session.usage.totalTokens, 75);
assert.equal(session.messages.filter((m) => m.toolCall).length, 4);
assert.equal(session.messages.find((m) => m.toolCall?.callId === 'call_send_1').toolCall.name, 'send_message');
assert.equal(events.some((e) => e.name === 'session-end'), true);
assert.equal(events.at(-1).name, 'session-end');
assert.equal(events.at(-1).payload.status, 'done');

// 5) Terminal persistence + trace/cleanup.
const stored = sessions.get(session.id);
assert.equal(stored.status, 'done');
assert.equal(stored.endedAt > 0, true);
assert.equal(stored.outcome.turn.end, 'explicit-finish');
assert.equal(sessions.current.has(session.id), false, 'finished session removed from live current map');
const trace = buildRunRecord(stored);
assert.ok(trace, 'trace record available');
const stages = trace.spans.map((s) => s.stage);
assert.ok(stages.includes('Session'));
assert.ok(stages.includes('LLM'));
assert.ok(stages.includes('Tool'));
assert.ok(stages.includes('Total'));
assert.equal(trace.counts.calls, 3);
assert.equal(trace.counts.tools, 4);
// Controlled send tool does not call traceSend (private delivery path not migrated).
assert.equal(trace.counts.sends, 0);
assert.equal(stored.trace.finished, true);

const out = {
  status: 'PASS',
  suite: 'agent-loop-closed',
  result: { status: stored.status, finishReason: stored.finishReason, turnEnd: stored.outcome.turn.end },
  requestRounds: requests.length,
  toolCallIds: {
    round2: round2ToolMessages.map((m) => m.tool_call_id),
    round3: round3ToolMessages.map((m) => m.tool_call_id)
  },
  toolExecutions: { echo: calls.echo.length, send: calls.send.length, finish: calls.finish.length },
  terminal: { status: stored.status, finishReason: stored.finishReason, turnEnd: stored.outcome.turn.end, sent: stored.sent.length },
  trace: { stages, counts: trace.counts }
};
fs.mkdirSync(path.join(os.tmpdir(), 'amadeus-phase04-b-outputs'), { recursive: true });
fs.writeFileSync(path.join(os.tmpdir(), 'amadeus-phase04-b-outputs', 'agent-loop-closed.json'), JSON.stringify(out, null, 2));
console.log('PASS agent-loop-closed', JSON.stringify(out));
fs.rmSync(dataDir, { recursive: true, force: true });

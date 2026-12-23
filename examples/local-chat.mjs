#!/usr/bin/env node
// Local Chat closed-loop example (original migrated Agent Loop + Local Channel +
// Phase 03 Mock Provider adapted to the legacy completion contract).
//
// Offline only: synthetic local user/message, temporary data directory, no
// remote model, no credentials, no external messaging protocol.
//
// Flow:
//   LocalChannel ingress -> ChatStore -> wake scan -> SessionRegistry ->
//   original turn-runner -> original agent-runner loop -> request assembly ->
//   Phase 03 Mock Provider (legacy adapter) -> original tool guard/executor ->
//   LocalChannel sender receipt -> original multi-round loop -> terminal state ->
//   Trace record -> cleanup.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalChannel } from '../src/local-channel/index.js';
import { localChatKey } from '../src/local-channel/identity.js';
import { DEFAULT_CONFIG, setRuntimeConfig } from '../src/runtime/public-config.js';
import { configureTraceConfig, buildRunRecord } from '../src/observability/trace.js';
import { createPublicChatStore } from '../src/storage/chat/public-store.js';
import { SessionRegistry } from '../src/bot/chat/sessions.js';
import { InMemorySessionRepository } from '../src/storage/sessions/in-memory-repository.js';
import { decideWake } from '../src/bot/chat/wake-policy.js';
import { scanWakeUnread } from '../src/bot/chat/wake-scan.js';
import { createTurnRunner } from '../src/bot/chat/turn-runner.js';
import { createTurnOutcome } from '../src/bot/chat/turn-outcome.js';
import { createToolRegistry } from '../src/capabilities/extensions/tool-registry.js';
import { createRuntimeContext, createModelGateway, createMockProvider } from '../src/runtime/index.js';
import { createLegacyGatewayAdapter } from '../src/runtime/model-adapters/legacy-gateway-adapter.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-local-chat-'));
process.env.AMADEUS_DATA_DIR = tempDir;
configureTraceConfig({ enabled: true, maxSpans: 128, sampleRate: 1, dataDir: tempDir });

// Chat storage selection: default is isolated in-memory state. Passing an
// explicit `--chat-sqlite=<file>` opt-in uses the formal Chat SQLite storage at
// that caller-provided temporary path only (never an implicit/production path).
const chatSqliteArg = process.argv.find((arg) => arg.startsWith('--chat-sqlite='));
const chatSqliteFile = chatSqliteArg ? chatSqliteArg.slice('--chat-sqlite='.length).trim() : '';

const cfg = structuredClone(DEFAULT_CONFIG);
cfg.api.model = 'mock-model';
cfg.api.provider = 'mock';
cfg.api.maxRounds = 4;
cfg.store.contextTier = 1;
cfg.store.historyCount = 8;
cfg.store.keywords = [];
cfg.chatActive = { enabled: true, ttlMinutes: 30 };
setRuntimeConfig(cfg);

const toolSchema = { type: 'object', properties: { q: { type: 'string' } } };
const calls = { echo: 0 };
function registerLocalTools() {
  const registry = createToolRegistry();
  const registerTool = (def, options) => registry.registerTool(def, options);
  registerTool({
    id: 'echo', name: 'echo', description: 'Synthetic read-only echo tool.',
    category: 'query', tier: 'core', parameters: toolSchema,
    execution: { effect: 'read', parallel: true, dedupe: true, runCache: true, retryEffect: 'read' },
    execute: async (_ctx, args) => {
      calls.echo += 1;
      return { content: JSON.stringify({ echoed: args.q ?? '', count: calls.echo }) };
    }
  }, { trustedExecution: true });
  registerTool({
    id: 'send_message', name: 'send_message', description: 'Send a text reply to the current local channel.',
    category: 'messaging', tier: 'core',
    parameters: { type: 'object', properties: { messages: { type: 'string' } }, required: ['messages'] },
    execute: async (ctx, args) => {
      const result = await ctx.sender.sendTextBatch(ctx.chatKey, args.messages);
      const confirmed = result.sent.filter(item => !item.deduped);
      ctx.session.sent.push(...confirmed.map(item => ({ type: 'text', text: item.text, at: item.at })));
      ctx.emit('session-update', ctx.session.id);
      return {
        content: JSON.stringify({
          state: 'sent',
          sent: confirmed.length,
          messageIds: confirmed.map(item => item.messageId),
          local: confirmed.every(item => item.local === true)
        })
      };
    }
  }, { trustedExecution: true });
  registerTool({
    id: 'finish', name: 'finish', description: 'Finish the current turn.',
    category: 'messaging', tier: 'core',
    parameters: { type: 'object', properties: { reason: { type: 'string' } } },
    execute: async (ctx, args) => {
      ctx.session.finishReason ||= args.reason || 'local finish';
      return { content: 'finished' };
    }
  }, { trustedExecution: true });
  return { registry, defs: ['echo', 'send_message', 'finish'].map((id) => registry.getTool(id)) };
}

async function runScenario({ label, text, scenario = 'auto', toolCallName, toolCallArguments }) {
  const runtime = createRuntimeContext({
    config: { dataDir: tempDir, logDir: tempDir, provider: 'mock', model: 'mock-model' },
    env: {}
  });
  const gateway = createModelGateway({
    runtime,
    providers: [createMockProvider({
      id: 'mock',
      scenario,
      ...(toolCallName ? { toolCallName, toolCallArguments } : {})
    })],
    defaultProvider: 'mock'
  });
  const complete = createLegacyGatewayAdapter({ gateway, providerId: 'mock', model: 'mock-model' }).complete;

  const channel = createLocalChannel({ now: () => 1_800_000_000_000 });
  const chatKey = localChatKey('local-user');
  const chatStorage = createPublicChatStore({
    backend: chatSqliteFile ? 'sqlite' : 'memory',
    file: chatSqliteFile || null,
    maxPerChat: 0
  });
  const chatStore = chatStorage.store;
  const sessions = new SessionRegistry(0, { repository: new InMemorySessionRepository() });
  const events = [];
  const { registry: toolRegistry, defs: toolDefs } = registerLocalTools();
  const outcome = createTurnOutcome({
    activeTopics: new Map(),
    sessions,
    emit: (name, payload) => events.push({ name, payload }),
    releaseNormalIntent: () => {},
    getDeliveryRepo: () => null
  });
  const runner = createTurnRunner({
    store: chatStore,
    sessions,
    sender: channel.sender,
    emit: (name, payload) => events.push({ name, payload }),
    getToolDefs: () => toolDefs,
    outcome,
    resolveChatName: async () => 'Local User',
    isAborted: () => false,
    isSessionAborted: () => false
  });

  try {
    let sessionId = null;
    channel.ingress.bindChat(chatKey, async () => {});
    const submitted = await channel.ingress.submit({ text });
    const incoming = submitted.entry;
    const stored = chatStore.appendIncoming(chatKey, {
      mid: incoming.mid, ts: incoming.ts, senderId: incoming.senderId, senderName: incoming.senderName,
      text: incoming.text, directText: incoming.directText, reply: null, media: [], atMe: true, atNames: []
    });
    const decision = decideWake({
      triggerEntries: [stored],
      cfg: { contextTier: 1, historyCount: 8, keywords: [], randomPercent: 0 },
      roll: 99,
      isPrivate: true
    });
    const scan = await scanWakeUnread({
      store: chatStore,
      chatKey,
      batchSize: 500,
      verified: true,
      floorTs: stored.ts,
      decide: () => decision,
      yieldControl: async () => {}
    });
    const drained = chatStore.drainUnreadFrom(chatKey, scan.batchFloorTs, {
      maxLocalId: chatStore.peekMaxLocalId(chatKey)
    });
    const session = sessions.create({
      chatKey,
      trigger: drained.batch,
      triggerSummary: text,
      status: 'running'
    });
    sessionId = session.id;
    const controller = new AbortController();
    await runner.run(session, {
      kind: 'private',
      chatId: 'local-user',
      chatKey,
      triggerEntries: drained.batch,
      tierInfo: decision,
      proactive: false,
      privateTextReply: true,
      messages: [
        { role: 'system', content: 'Synthetic local assistant.' },
        { role: 'user', content: text }
      ],
      signal: controller.signal,
      complete,
      toolRegistry
    });
    const storedSession = sessions.get(sessionId);
    const trace = buildRunRecord(storedSession);
    const receipts = channel.sender.drainOutbox();
    return {
      label,
      sessionId,
      status: storedSession.status,
      finishReason: storedSession.finishReason || null,
      sent: storedSession.sent,
      receipts,
      traceStages: trace ? trace.spans.map(span => span.stage) : [],
      traceCounts: trace ? trace.counts : null,
      echoCalls: calls.echo
    };
  } finally {
    channel.close();
    gateway.close();
    chatStorage.close();
    try { runtime.close?.(); } catch { /* runtime close is best effort in the example */ }
  }
}

try {
  calls.echo = 0;
  const plain = await runScenario({ label: 'plain-chat', text: 'hello local runtime', scenario: 'text' });

  calls.echo = 0;
  const tool = await runScenario({
    label: 'tool-call',
    text: 'please echo ping [[tool:echo {"q":"ping"}]]',
    scenario: 'auto'
  });

  assert.equal(plain.receipts.length > 0, true, 'plain chat should produce a local delivery receipt');
  assert.equal(plain.receipts.every(item => item.local === true), true);
  assert.ok(plain.traceStages.includes('LLM'));
  assert.ok(tool.traceStages.includes('Tool'));
  assert.ok(tool.echoCalls >= 1, 'tool-call scenario should execute the controlled echo tool');

  const summary = { status: 'PASS', scenarios: [plain, tool] };
  console.log(JSON.stringify(summary, null, 2));
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}

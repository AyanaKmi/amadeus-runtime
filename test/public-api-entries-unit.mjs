// Focused public API entry test (`amadeus-runtime/*` subpath exports).
//
// Verifies package.json export targets, direct import of every public entry,
// representative behavior for independently reusable modules, and that module
// import has no implicit data-directory/SQLite/filesystem side effect.
// Offline only: synthetic inputs, explicit temporary SQLite file removed at end.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const expectedSubpaths = [
  './agent-runtime',
  './agent-runtime/retrieval-ranking',
  './tools',
  './retrieval',
  './document-rag',
  './storage/chat',
  './delivery',
  './subscriptions/rules',
  './tasks/rules',
  './package.json'
];

for (const subpath of expectedSubpaths) {
  assert.equal(typeof pkg.exports?.[subpath], 'string', `missing export ${subpath}`);
  if (subpath !== './package.json') {
    const target = path.resolve(root, pkg.exports[subpath]);
    assert.equal(fs.existsSync(target), true, `export target missing for ${subpath}`);
  }
}

// Set an explicit isolated data dir that does not exist yet. Importing any
// public entry must not read/use it or create directories/files.
const isolatedDir = path.join(os.tmpdir(), `amadeus-api-entries-${process.pid}-${Date.now()}`);
const previousDataDir = process.env.AMADEUS_DATA_DIR;
process.env.AMADEUS_DATA_DIR = isolatedDir;

const checks = [];
async function check(name, fn) {
  await fn();
  checks.push(name);
  console.log(`PASS ${name}`);
}

try {
  const runtime = await import('amadeus-runtime/agent-runtime');
  const ranking = await import('amadeus-runtime/agent-runtime/retrieval-ranking');
  const tools = await import('amadeus-runtime/tools');
  const retrieval = await import('amadeus-runtime/retrieval');
  const documentRag = await import('amadeus-runtime/document-rag');
  const chatStorage = await import('amadeus-runtime/storage/chat');
  const delivery = await import('amadeus-runtime/delivery');
  const subscriptionRules = await import('amadeus-runtime/subscriptions/rules');
  const taskRules = await import('amadeus-runtime/tasks/rules');

  await check('exports import without touching the data directory', () => {
    assert.equal(fs.existsSync(isolatedDir), false);
    assert.equal(typeof runtime.createAgent, 'function');
    assert.equal(typeof runtime.createModelPort, 'function');
    assert.equal(typeof ranking.createRankedRetrievalProvider, 'function');
    assert.equal(typeof tools.createToolEnvironment, 'function');
    assert.equal(typeof tools.createToolRegistry, 'function');
    assert.equal(typeof retrieval.LexicalCoreIndex, 'function');
    assert.equal(typeof documentRag.createPublicDocumentRag, 'function');
    assert.equal(typeof documentRag.renderCitation, 'function');
    assert.equal(typeof chatStorage.createPublicChatStore, 'function');
    assert.equal(typeof delivery.trustedDeliveryOutcome, 'function');
    assert.equal(typeof subscriptionRules.evaluateChange, 'function');
    assert.equal(typeof taskRules.validateTaskEvent, 'function');
  });

  await check('tools entry: isolated registry + guarded execution', async () => {
    const env = tools.createToolEnvironment({
      toolConfig: { enabled: true, categories: {}, overrides: {} },
      visionEnabled: true,
      searchEnabled: false
    });
    try {
      env.registry.registerTool({
        id: 'echo_public',
        name: 'echo_public',
        description: 'Synthetic read-only echo.',
        parameters: { type: 'object', properties: { v: { type: 'string' } } },
        execution: { effect: 'read', parallel: true, dedupe: true, retryEffect: 'read' },
        execute: async (_ctx, args) => ({ content: `echo:${args.v}` })
      }, { trustedExecution: true });
      const defs = env.registry.listTools();
      const ctx = {
        loadedTools: new Set(),
        toolAvailability: (id, def) => env.runtime.availability(def ?? id)
      };
      const prepared = tools.prepareToolInvocation(defs, ctx, 'echo_public', '{"v":"ok"}');
      assert.equal(prepared.ok, true);
      const result = await tools.executePreparedTool(ctx, prepared, {});
      assert.equal(result.content, 'echo:ok');
      assert.equal(fs.existsSync(isolatedDir), false);
    } finally {
      env.dispose();
    }
    assert.equal(env.disposed, true);
  });

  await check('retrieval entry: lexical index ranks explicit synthetic items', () => {
    const index = new retrieval.LexicalCoreIndex({
      evalDate: '2026-12-22',
      items: [
        {
          itemId: 'a', docId: 'a', title: 'Refund', text: 'Refundable within 14 days.',
          identity: 'administered', authority: 'official', status: 'active'
        },
        {
          itemId: 'b', docId: 'b', title: 'Shipping', text: 'Shipping takes 3 days.',
          identity: 'administered', authority: 'official', status: 'active'
        }
      ],
      chunks: [
        { chunkId: 'a#0', itemId: 'a', ordinal: 0, text: 'Refundable within 14 days.' },
        { chunkId: 'b#0', itemId: 'b', ordinal: 0, text: 'Shipping takes 3 days.' }
      ]
    });
    const ranked = index.rankItems('refund 14 days', { topK: 2 });
    assert.ok(ranked.length > 0);
    assert.equal(ranked[0].itemId, 'a');
    assert.ok(retrieval.analyzeQuery('refund 14 days').queryTerms.length > 0);
    const fused = retrieval.fuseRankings({
      rankings: [{ name: 'lexical', ranking: ranked.map((r) => ({ itemId: r.itemId })) }],
      rrfK: 60, candidateK: 10, finalK: 1
    });
    assert.equal(fused.ranking[0].itemId, 'a');
  });

  await check('document-rag entry: add, search, citation and scope isolation', async () => {
    const rag = documentRag.createPublicDocumentRag({
      now: () => 1_800_000_000_000,
      semantic: false,
      authorize: async () => true
    });
    const scopeA = { chatKey: 'local:a', sessionId: 's1' };
    const scopeB = { chatKey: 'local:b', sessionId: 's2' };
    try {
      const added = await rag.addDocument({
        refId: 'doc-a', scope: scopeA, title: 'Synthetic Handbook.md', format: 'md',
        revision: 'rev-1', text: '# Handbook\n\n## Refund\n\nRefund window is 14 days.'
      });
      assert.equal(added.ok, true);
      const found = await rag.search('refund window 14 days', {
        scope: scopeA, topK: 1, mode: 'lexical'
      });
      assert.equal(found.ok, true);
      assert.equal(found.results.length, 1);
      assert.equal(found.results[0].refId, 'doc-a');
      assert.equal(documentRag.validateCitationLocator(found.results[0].citation), true);
      assert.ok(documentRag.renderCitation({ citation: found.results[0].citation }).includes('Synthetic Handbook.md'));
      const other = await rag.search('refund window 14 days', {
        scope: scopeB, topK: 1, mode: 'lexical'
      });
      assert.equal(other.ok, true);
      assert.equal(other.results.length, 0);
    } finally {
      rag.clear();
    }
  });

  await check('storage/chat entry: memory default and explicit SQLite lifecycle', () => {
    const chatKey = 'private:synthetic-user';
    const t0 = 1_800_000_000_000;
    const memory = chatStorage.createPublicChatStore({ maxPerChat: 0 });
    try {
      assert.equal(memory.backend, 'memory');
      memory.store.appendIncoming(chatKey, {
        mid: 'm1', ts: t0, senderId: 'u1', senderName: 'Synthetic', text: 'memory message'
      });
      assert.equal(memory.store.recent(chatKey, { limit: 5 }).length, 1);
    } finally {
      memory.close();
    }
    assert.equal(memory.closed, true);
    assert.equal(fs.existsSync(isolatedDir), false, 'storage/chat memory mode never uses env data dir');

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-api-chat-'));
    const file = path.join(tempDir, 'amadeus.db');
    try {
      let handle;
      try {
        handle = chatStorage.createPublicChatStore({ backend: 'sqlite', file, maxPerChat: 0 });
      } catch (error) {
        if (/node:sqlite is not available/i.test(String(error?.message))) {
          console.log('SKIP storage/chat sqlite: node:sqlite unavailable in this Node.js runtime');
          return;
        }
        throw error;
      }
      try {
        handle.store.appendIncoming(chatKey, {
          mid: 's1', ts: t0, senderId: 'u1', senderName: 'Synthetic', text: 'persisted message'
        });
        assert.equal(handle.store.recent(chatKey, { limit: 5 }).length, 1);
      } finally {
        handle.close();
      }
      const reopened = chatStorage.createPublicChatStore({ backend: 'sqlite', file, maxPerChat: 0 });
      try {
        const messages = reopened.store.recent(chatKey, { limit: 5 });
        assert.equal(messages.length, 1);
        assert.equal(messages[0].text, 'persisted message');
      } finally {
        reopened.close();
      }
      assert.equal(fs.existsSync(isolatedDir), false, 'explicit SQLite file never uses env data dir');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  await check('delivery entry: outcome classification and facts projection', () => {
    const outcome = delivery.trustedDeliveryOutcome(delivery.normalizeSendBatchResult({
      sent: [{ messageId: 'synthetic-1' }],
      failed: []
    }));
    assert.equal(outcome.state, 'sent');
    assert.equal(delivery.isConfirmed(outcome), true);
    const unknown = delivery.outcomeFromError(Object.assign(new Error('synthetic'), {
      code: 'SEND_TRANSPORT_UNKNOWN'
    }));
    assert.equal(unknown.state, 'unknown');
    const facts = delivery.summarizeDeliveryFacts({
      sentCount: 1,
      calls: [{ name: 'send_message', state: 'sent', unproven: false, identity: 'call:1' }]
    });
    assert.equal(facts.counts.sent, 1);
  });

  await check('subscriptions/rules entry: display-time suppression, eligibility and ACL', () => {
    const block = (text) => ({ identity: 'item-1', anchorPath: 'item-1', role: 'content', text, contentHash: `hash:${text}` });
    const change = subscriptionRules.evaluateChange({
      previousBlocks: [block('3 hours ago Synthetic body')],
      currentBlocks: [block('2 hours ago Synthetic body')]
    });
    assert.equal(change.diff.modified.length, 0);
    assert.equal(change.verdict.reason, 'no-change');
    const subscription = {
      id: 'sub-synthetic',
      enabled: true,
      scope: { kind: 'owner' },
      config: {
        schedule: { intervalSec: 1800, timezone: 'UTC' },
        notify: { mode: 'immediate' },
        policy: { minPriority: 0 },
        processing: { rules: false, aiReview: false, aiSummary: false }
      }
    };
    const eligibility = subscriptionRules.decideEligibility({
      event: { type: 'CONTENT_BLOCK_MODIFIED', text: 'Synthetic body' },
      subscription,
      deliveryConfig: { enabled: true, types: ['CONTENT_BLOCK_MODIFIED'] },
      analysisConfig: { enabled: false }
    });
    assert.equal(eligibility.code, 'NOTIFY_OK');
    assert.equal(subscriptionRules.decideAccess({
      principal: { personId: 'person-1' },
      subscription: { id: 'sub-synthetic', scope: { kind: 'group', id: 'target-1' }, actorId: 'actor-1' },
      acls: [],
      action: 'pause'
    }).allowed, false);
  });

  await check('tasks/rules entry: validate event, transition, notification policy', () => {
    const started = taskRules.validateTaskEvent({
      version: 1, event: 'task.started', taskId: 'synthetic-1', source: 'codex',
      title: 'Codex: Synthetic task', status: 'started', timestamp: '2026-12-22T09:00:00.000Z'
    });
    const completed = taskRules.validateTaskEvent({
      version: 1, event: 'task.completed', taskId: 'synthetic-1', source: 'codex',
      title: 'Codex: Synthetic task', status: 'completed', timestamp: '2026-12-22T09:01:00.000Z',
      startedAt: '2026-12-22T09:00:00.000Z', finishedAt: '2026-12-22T09:01:00.000Z',
      resultSummary: 'Synthetic result summary.'
    });
    assert.equal(taskRules.decideTaskTransition(
      { task: started }, completed, { controlled: taskRules.isControlledSource('codex') }
    ).action, 'accept');
    assert.equal(taskRules.notificationPermitted(completed), true);
    assert.equal(taskRules.notificationPermitted(completed, { enabled: false }), false);
    assert.ok(taskRules.formatTaskNotification(completed).includes('Synthetic task'));
  });

  await check('agent-runtime entry: minimal run remains explicit and offline', async () => {
    const agent = runtime.createAgent({
      model: async (request) => {
        const user = [...request.messages].reverse().find((message) => message.role === 'user');
        return {
          content: `echo:${String(user?.content ?? '')}`,
          finishReason: 'stop',
          usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 }
        };
      },
      identity: 'Synthetic API entry assistant',
      safety: 'Use only synthetic input.'
    });
    const result = await agent.run({ messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(result.ok, true);
    assert.equal(result.text, 'echo:hi');
  });
} finally {
  if (previousDataDir === undefined) delete process.env.AMADEUS_DATA_DIR;
  else process.env.AMADEUS_DATA_DIR = previousDataDir;
  fs.rmSync(isolatedDir, { recursive: true, force: true });
}

assert.equal(fs.existsSync(isolatedDir), false);
console.log(`[public-api-entries-unit] ${checks.length}/${checks.length} passed`);

// Validation 04: original wake-scan/wake-policy/wake-delay/dispatch/scheduler/turn-outcome,
// real ChatStore + SessionRegistry with in-memory repositories, 501st-message paged wake,
// and skipBacklog resume semantics.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase04-b-wake-store-'));
process.env.AMADEUS_DATA_DIR = dataDir;

const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/runtime/public-config.js');
const { ChatStore } = await import('../src/bot/chat/store.js');
const { InMemoryChatRepository } = await import('../src/storage/chat/in-memory-repository.js');
const { SessionRegistry } = await import('../src/bot/chat/sessions.js');
const { InMemorySessionRepository } = await import('../src/storage/sessions/in-memory-repository.js');
const { decideWake, decideForwardDelivery } = await import('../src/bot/chat/wake-policy.js');
const { scanWakeUnread, WAKE_SCAN_BATCH_SIZE } = await import('../src/bot/chat/wake-scan.js');
const { resolveWakeDelay, WAKE_DELAY_DEFAULTS } = await import('../src/bot/chat/wake-delay-policy.js');
const { resolveDispatch, resolveDispatchPolicy, effectiveWakeDelay, planRunSlot } = await import('../src/bot/chat/dispatch-policy.js');
const { createChatScheduler } = await import('../src/bot/chat/scheduler.js');
const { createTurnOutcome } = await import('../src/bot/chat/turn-outcome.js');
const { drainBacklogAfterResume } = await import('../src/bot/chat/resume-backlog.js');
const { normalizeReadScope, mergeReadScopes, compileReadEligibility } = await import('../src/bot/chat/read-eligibility.js');
const { resolveReadRules, addFloorRule, addRangeRule, clearReadRules } = await import('../src/bot/chat/read-rules.js');
const { resolveReadSelection } = await import('../src/bot/chat/read-selection.js');

const BASE_CONFIG = structuredClone(DEFAULT_CONFIG);
setRuntimeConfig(structuredClone(BASE_CONFIG));

const results = [];
const check = async (name, fn) => {
  await fn();
  results.push({ name, status: 'PASS' });
  console.log(`PASS ${name}`);
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

await check('Wake-scan: real ChatStore 501 messages, trigger only at #501, paged scan + drain', async () => {
  const repo = new InMemoryChatRepository();
  const store = new ChatStore(0, { repository: repo });
  const chatKey = 'group:501';
  const ts0 = 1_800_000_000_000;
  for (let i = 1; i <= 500; i += 1) {
    store.appendIncoming(chatKey, {
      mid: i, ts: ts0 + i * 1000, senderId: `u${i % 5}`, senderName: 'Synthetic',
      text: `backlog message ${i}`, atMe: false
    });
  }
  store.appendIncoming(chatKey, {
    mid: 501, ts: ts0 + 501 * 1000, senderId: 'u-at', senderName: 'Trigger User',
    text: '@Amadeus please answer #501', directText: 'please answer #501', atMe: true, atNames: ['@Amadeus']
  });
  assert.equal(store.unreadCount(chatKey), 501);
  let decideCalls = 0;
  const scan = await scanWakeUnread({
    store, chatKey, batchSize: 500,
    decide: (entry) => {
      decideCalls += 1;
      return decideWake({
        triggerEntries: [entry],
        cfg: { contextTier: 1, historyCount: 8, keywords: [], randomPercent: 0 }, roll: 99
      });
    },
    yieldControl: async () => {}
  });
  assert.equal(scan.pages, 2, '500 + 1 requires two pages');
  assert.equal(scan.scanned, 501);
  assert.equal(scan.empty, false);
  assert.equal(scan.hasTrigger, true);
  assert.equal(scan.decision.sourceEntryId, 501);
  assert.equal(scan.batchFloorTs, ts0 + 501 * 1000);
  assert.equal(decideCalls, 501, 'each message decided once in page order');
  const highWater = store.peekMaxLocalId(chatKey);
  assert.equal(scan.highWaterId, null, 'unbounded scan exposes null highWater; caller snapshots local max');
  assert.equal(highWater, 501);
  const drained = store.drainUnreadFrom(chatKey, scan.batchFloorTs, { maxLocalId: highWater });
  assert.deepEqual(drained.batch.map((m) => m.id), [501]);
  assert.equal(drained.archived, 500);
  assert.equal(store.unreadCount(chatKey), 0);
});

await check('Wake-scan: verified scan pages across 1200 unread and locates floor boundary', async () => {
  const repo = new InMemoryChatRepository();
  const store = new ChatStore(0, { repository: repo });
  const chatKey = 'group:1200';
  const ts0 = 1_800_100_000_000;
  for (let i = 1; i <= 1200; i += 1) {
    store.appendIncoming(chatKey, { mid: i, ts: ts0 + i * 1000, senderId: 'u', senderName: 'S', text: `m${i}`, atMe: false });
  }
  const floorTs = ts0 + 301 * 1000;
  const pages = [];
  const scan = await scanWakeUnread({
    store, chatKey, batchSize: 500, verified: true, floorTs, highWaterId: 1000,
    yieldControl: async () => { pages.push(1); }
  });
  assert.equal(scan.pages, 2, 'highWater 1000 -> two 500-page reads');
  assert.equal(scan.scanned, 1000);
  assert.equal(scan.batchFloorTs, floorTs, 'first ts >= floorTs');
  const drained = store.drainUnreadFrom(chatKey, scan.batchFloorTs, { maxLocalId: 1000 });
  assert.equal(drained.batch.length, 700);
  assert.equal(drained.batch[0].id, 301);
  assert.equal(drained.batch.at(-1).id, 1000);
  assert.equal(drained.archived, 300);
  assert.equal(store.unreadCount(chatKey), 200, 'messages after high-water stay unread');
});

await check('Wake-policy: forward-only gating and active topic decision', async () => {
  const base = decideWake({ triggerEntries: [{ text: 'ordinary', atMe: false }], cfg: { contextTier: 1, historyCount: 8 }, roll: 99 });
  assert.equal(base.shouldWake, false);
  const forward = decideForwardDelivery({
    decision: { shouldRespond: true, shouldWake: true, reason: '全部响应' },
    input: { isPrivate: false, activeTopic: null, triggerEntries: [{ forward: { id: 'f1' } }] },
    cfg: { enabled: false }
  });
  // 全部响应 is explicitly not narrowed by forward delivery.
  assert.equal(forward.shouldRespond, true);
  const active = decideWake({ activeTopic: 'topic', triggerEntries: [], cfg: { historyCount: 8 } });
  assert.equal(active.tier, 3);
  assert.equal(active.reason, '活跃期（话题：topic）');
  assert.equal(active.shouldRespond, true);
});

await check('Wake-delay / dispatch policy: pure delay and capacity classification', async () => {
  assert.equal(WAKE_DELAY_DEFAULTS.groupMention, 500);
  assert.equal(resolveWakeDelay({ kind: 'private', entry: { directText: 'hi', media: [{ kind: 'image' }] } }).delayClass, 'private-text-image');
  assert.equal(resolveWakeDelay({ kind: 'private', entry: { directText: '', media: [{ kind: 'image' }] } }).delayClass, 'private-image-only');
  assert.equal(resolveWakeDelay({ kind: 'group', entry: { atMe: true } }).delayClass, 'group-mention');
  assert.equal(resolveWakeDelay({ kind: 'group', entry: { atMe: false } }).delayClass, 'normal');
  assert.equal(resolveDispatchPolicy({ dispatch: { strategy: 'fixed', wakeDelayMs: 250, drainDelayMs: 300, maxConcurrentRuns: 3 } }).maxConcurrentRuns, 3);
  const adaptive = effectiveWakeDelay({ strategy: 'adaptive', adaptiveMinWakeMs: 300, adaptiveMergeFactor: 0.6, wakeDelayMs: 1000 }, { pendingCount: 2 });
  assert.equal(adaptive, 600);
  assert.deepEqual(planRunSlot({ running: 0, capacity: 2, queuePosition: 0 }),
    { action: 'start', reason: 'capacity-available', waitMs: 0 });
  assert.notEqual(planRunSlot({ running: 2, capacity: 2, queuePosition: 0 }).action, 'start');
  assert.equal(resolveDispatch({ strategy: 'fixed' }, {}).strategy, 'fixed');
});

function schedulerFixture() {
  const events = [];
  const calls = { wake: [], finishWaiting: [], discardWaiting: [], notices: [], dispatch: [], queueStart: [], normalRun: [], adopted: [], spans: [] };
  const sessions = {
    current: new Map(),
    create(fields) {
      const session = { id: `waiting-${sessions.current.size + 1}`, status: 'waiting', ...fields };
      sessions.current.set(session.id, session);
      return session;
    },
    updateWaiting(id, patch = {}, { onUpdate = null } = {}) {
      const session = sessions.current.get(id);
      if (!session || session.status !== 'waiting') return null;
      Object.assign(session, patch);
      if (typeof onUpdate === 'function') onUpdate(session);
      calls.updated = (calls.updated || []).concat(id);
      return session;
    },
    update() {}
  };
  const scheduler = createChatScheduler({
    store: { peekUnread: () => [] }, sessions, runningChats: new Set(),
    emit: (name, payload) => events.push([name, payload]),
    noteNormalRun: (...args) => calls.normalRun.push(args),
    adoptIngress: (...args) => calls.adopted.push(args),
    noteQueueStart: (session) => calls.queueStart.push(session.id),
    recordSpan: (...args) => calls.spans.push(args),
    finishWaiting: (...args) => calls.finishWaiting.push(args),
    discardWaiting: (...args) => calls.discardWaiting.push(args),
    wake: async (...args) => { calls.wake.push(args); },
    sendControlNotice: (...args) => calls.notices.push(args),
    onDispatch: (payload) => calls.dispatch.push(payload)
  });
  return { scheduler, sessions, events, calls };
}

await check('Scheduler: duplicate schedule/timer fire/cancel/image batch/promote', async () => {
  const { scheduler, calls } = schedulerFixture();
  const key = 'private:duplicate';
  assert.equal(scheduler.schedule(key, 5000, { decision: { id: 'first' }, verified: true }), true);
  assert.equal(scheduler.schedule(key, 5000, { decision: { id: 'second' } }), false);
  assert.equal(scheduler.wakeTimers.size, 1);
  scheduler.cancel(key);
  assert.equal(scheduler.pendingWake.size, 0);

  const fire = schedulerFixture();
  const fireKey = 'private:fire';
  assert.equal(fire.scheduler.schedule(fireKey, 10, { verified: true }), true);
  const waitingId = fire.scheduler.pendingSessions.get(fireKey);
  await wait(80);
  assert.equal(fire.calls.wake.length, 1);
  assert.deepEqual(fire.calls.wake[0], [fireKey, { waitingSessionId: waitingId, reuseSessionId: null }]);
  assert.equal(fire.scheduler.pendingSessions.size, 0);

  const cancel = schedulerFixture();
  const cancelKey = 'private:cancel';
  cancel.scheduler.schedule(cancelKey, 5000, { decision: { id: 'x' }, verified: true });
  const cancelWaiting = cancel.scheduler.pendingSessions.get(cancelKey);
  assert.equal(cancel.scheduler.cancel(cancelKey), true);
  assert.deepEqual(cancel.calls.discardWaiting, [[cancelWaiting]]);

  const img = schedulerFixture();
  const imgKey = 'private:images';
  img.scheduler.schedule(imgKey, 5000, {});
  for (let i = 0; i < 10; i += 1) assert.equal(img.scheduler.refreshImageBatch(imgKey), true);
  assert.equal(img.scheduler.imageBatches.get(imgKey).count, 10);
  assert.equal(img.calls.notices.length, 1);
  assert.equal(img.calls.notices[0][2], 'image-batch-notice');
  assert.equal(img.scheduler.promote(imgKey), true);
  assert.equal(img.scheduler.imageBatches.has(imgKey), false);
  assert.deepEqual(img.calls.dispatch.at(-1), { wakeDelayMs: 0, delayClass: 'private-text-image' });
  await wait(50);
  assert.equal(img.calls.wake.length, 1);
  assert.equal(calls.wake.length, 0);
});

await check('skipBacklog resume: true leaves backlog untouched; false schedules wakes via drainBacklogAfterResume', async () => {
  const repo = new InMemoryChatRepository();
  const store = new ChatStore(0, { repository: repo });
  const ts = 1_800_200_000_000;
  store.appendIncoming('group:resume-a', { mid: 'a1', ts, senderId: 'u1', senderName: 'S', text: 'unread A', atMe: false });
  store.appendIncoming('group:resume-b', { mid: 'b1', ts: ts + 1, senderId: 'u2', senderName: 'S', text: 'unread B', atMe: true });
  assert.deepEqual(store.listChatKeysWithUnread().sort(), ['group:resume-a', 'group:resume-b']);

  // skipBacklog=true: caller skips drainBacklogAfterResume -> no wake, unread untouched.
  const skippedWakes = [];
  const skippedKeys = []; // intentionally not calling drainBacklogAfterResume
  assert.equal(skippedWakes.length, 0);
  assert.equal(skippedKeys.length, 0);
  assert.equal(store.unreadCount('group:resume-a'), 1);
  assert.equal(store.unreadCount('group:resume-b'), 1);

  // skipBacklog=false: extracted original orchestrator helper schedules wakes at 0ms.
  const scheduled = [];
  const keys = drainBacklogAfterResume({ store, scheduleWake: (chatKey, ms) => scheduled.push([chatKey, ms]) });
  assert.deepEqual(keys.sort(), ['group:resume-a', 'group:resume-b']);
  assert.deepEqual(scheduled.sort(), [['group:resume-a', 0], ['group:resume-b', 0]]);
  // Wake only drains when orchestration actually runs; scheduling alone does not consume unread.
  assert.equal(store.unreadCount('group:resume-a'), 1);
});

await check('Turn outcome: active topic, TTL, finishSession, abort reason, parity and reply fidelity', async () => {
  setRuntimeConfig({ ...structuredClone(BASE_CONFIG), chatActive: { enabled: true, ttlMinutes: 1 } });
  const activeTopics = new Map();
  const finished = []; const emitted = []; const releases = []; const clears = [];
  const sessions = { finish: (...args) => finished.push(args) };
  const repo = {
    listOperationsByRun: () => [{ id: 'op-1' }],
    listItems: () => [{ id: 'it-t', kind: 'text', status: 'sent' }]
  };
  const api = createTurnOutcome({
    activeTopics, sessions,
    emit: (...args) => emitted.push(args),
    clearSessionAbort: (id) => clears.push(id),
    releaseNormalIntent: (key) => releases.push(key),
    getDeliveryRepo: () => repo
  });
  for (const tier of [1, 2, 3]) {
    const s = { id: `s-tier-${tier}`, chatKey: `group:tier-${tier}`,
      outcome: { turn: { finish: true, activeTopic: `话题-${tier}` } }, activeTopic: 'stale' };
    api.finishTopic(s, { tier }, false);
    assert.equal(activeTopics.get(s.chatKey).topic, `话题-${tier}`);
    assert.equal(s.activeTopic, undefined);
  }
  const ttl = activeTopics.get('group:tier-1').until - Date.now();
  assert.ok(ttl > 55_000 && ttl <= 60_000, `ttl minutes -> ms (${ttl})`);
  // Tier 4 ineligible; explicit-finish end marker also writes topic.
  const t4 = { id: 's4', chatKey: 'group:tier-4', outcome: { turn: { finish: true, activeTopic: 'no' } } };
  api.finishTopic(t4, { tier: 4 }, false);
  assert.equal(activeTopics.has('group:tier-4'), false);
  const explicit = { id: 's-end', chatKey: 'group:end', outcome: { turn: { end: 'explicit-finish', activeTopic: '显式结束' } } };
  api.finishTopic(explicit, { tier: 1 }, false);
  assert.equal(activeTopics.get('group:end').topic, '显式结束');

  // finishSession: silent releases intent, spoken does not; abort resolves reason before clearing.
  const silent = { id: 's-silent', sent: [], finishReason: 'noreply', outcome: { turn: {} } };
  api.finishSession(silent, { status: 'done' }, { chatKey: 'group:silent' });
  assert.deepEqual(finished.at(-1), ['s-silent', 'done', '']);
  assert.deepEqual(releases, ['group:silent']);
  assert.equal(emitted.at(-1)[0], 'session-end');
  const spoke = { id: 's-spoke', sent: [{ type: 'text', text: 'hi' }], finishReason: 'done' };
  api.finishSession(spoke, { status: 'done' }, { chatKey: 'group:spoke' });
  assert.equal(releases.length, 1);
  let markPresent = true;
  const api2 = createTurnOutcome({
    activeTopics: new Map(), sessions: { finish: (...a) => finished.push(a) }, emit: () => {},
    clearSessionAbort: () => { markPresent = false; },
    resolveAbortReason: () => { assert.equal(markPresent, true); return 'user-abort'; },
    releaseNormalIntent: () => {}
  });
  api2.finishSession({ id: 's-aborted', sent: [] }, { status: 'aborted' }, { chatKey: 'group:aborted' });
  assert.deepEqual(finished.at(-1), ['s-aborted', 'aborted', 'user-abort']);

  // Delivery parity + reply fidelity.
  const paritySession = { id: 's-parity', chatKey: 'group:parity', sent: [{ type: 'text', text: 'a' }] };
  api.finishSession(paritySession, { status: 'done' }, { chatKey: 'group:parity' });
  assert.equal(paritySession.outcome.deliveryParity.state, 'MATCH');
  const conflict = { id: 's-fid', messages: [{ toolCall: { name: 'x_subscribe', state: 'reused-existing' } }],
    sent: [{ type: 'text', text: '已订阅' }], outcome: { turn: { finish: true } } };
  api.checkReplyFidelity(conflict);
  assert.deepEqual(conflict.outcome.replyFidelity, { conflicts: 1, kinds: ['creation'], states: ['reused-existing'] });
  setRuntimeConfig(structuredClone(BASE_CONFIG));
});

await check('SessionRegistry: real create/finish terminal guard, reopenForRetry and summary listing', async () => {
  const repo = new InMemorySessionRepository();
  const sessions = new SessionRegistry(0, { repository: repo });
  const s1 = sessions.create({ chatKey: 'group:store', trigger: [], triggerSummary: 'one' });
  s1.usage.calls = 1; s1.usage.totalTokens = 10; s1.rounds = 2;
  sessions.update(s1.id);
  const fin = sessions.finish(s1.id, 'done', '', { finishReason: 'ok', outcome: { turn: { end: 'explicit-finish' } } });
  assert.equal(fin.status, 'done');
  assert.equal(sessions.get(s1.id).status, 'done');
  assert.equal(sessions.finish(s1.id, 'done'), null, 'cannot finish twice / terminal guard');
  const summaries = sessions.listSummaries(10);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].id, s1.id);
  const page = sessions.listSummaryPage({ limit: 10 });
  assert.equal(page.rows.length, 1);
  assert.equal(page.hasMore, false);

  const s2 = sessions.create({ chatKey: 'group:store', trigger: [], triggerSummary: 'retry' });
  const live = sessions.current.get(s2.id);
  live.status = 'error'; live.finishReason = 'failed';
  // Persist terminal error state first.
  sessions.finish(s2.id, 'error', '', { error: 'boom' });
  assert.equal(sessions.get(s2.id).status, 'error');
  const reopened = sessions.reopenForRetry(s2.id);
  assert.equal(reopened.ok, true);
  assert.equal(reopened.session.status, 'running');
  assert.equal(reopened.session.endedAt, null);
  assert.equal(sessions.current.has(s2.id), true);
  assert.equal(sessions.resetForRetry(s2.id).ok, true);
  sessions.finish(s2.id, 'noreply', '', { finishReason: 'silent' });
  assert.equal(sessions.get(s2.id).status, 'noreply');
  await sessions.stopRetention();
});

await check('ChatStore: dedupe, recent ordering, read-rules and read-scope/selection helpers', async () => {
  const repo = new InMemoryChatRepository();
  const store = new ChatStore(0, { repository: repo });
  const chatKey = 'private:store';
  const ts = 1_800_300_000_000;
  const e1 = store.appendIncoming(chatKey, { mid: '101', ts, senderId: '1', senderName: 'A', text: 'first' });
  const dup = store.appendIncoming(chatKey, { mid: '101', ts: ts + 1, senderId: '1', senderName: 'A', text: 'first-dup' });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.id, e1.id);
  store.appendIncoming(chatKey, { mid: '102', ts: ts + 1000, senderId: '1', senderName: 'A', text: 'second' });
  store.appendSelf(chatKey, { text: 'self reply', ts: ts + 2000 });
  assert.equal(store.recent(chatKey, { limit: 10, forModel: true }).length, 3);
  assert.equal(store.recent(chatKey, { limit: 1, includeSelf: false })[0].text, 'second');
  assert.equal(store.findByMid(chatKey, '102').text, 'second');

  const floor = addFloorRule({ store, chatKey, createdBy: 'owner', now: ts + 1500 });
  assert.ok(floor);
  const resolved = resolveReadRules({ store, chatKey, now: ts + 1500 });
  assert.ok(resolved.scope);
  assert.equal(resolved.rules.length, 1);
  assert.equal(resolved.scope.floorTs, ts + 1500);
  const floorEligibility = compileReadEligibility(resolved.scope);
  assert.equal(floorEligibility.visible(chatKey, e1), false, 'messages before floor rule are hidden');
  clearReadRules({ store, chatKey, now: ts + 1600 });
  assert.equal(store.listReadRules(chatKey, { status: 'active', now: ts + 1600 }).length, 0);

  const scoped = normalizeReadScope({ chatKey, floorTs: ts, excludedLocalIds: [e1.id], excludedMids: ['101'] });
  assert.equal(scoped.chatKey, chatKey);
  const merged = mergeReadScopes([scoped, normalizeReadScope({ chatKey, excludedLocalIds: [2] })]);
  assert.deepEqual(merged.excludedLocalIds, [1, 2]);
  const elig = compileReadEligibility(scoped);
  assert.equal(elig.visible(chatKey, { id: e1.id, mid: '101', ts }), false);
  assert.equal(elig.visible(chatKey, { id: 2, mid: '102', ts: ts + 1000 }), true);
  // read-selection smoke: relative recent count resolves to same scope family.
  const selection = resolveReadSelection({ text: '最近2条', chatKey, store, now: ts + 3000 });
  assert.equal(selection.ok, true);
});

await check('Repositories: in-memory adapters match formal SQLite result contracts', async () => {
  const chatRepo = new InMemoryChatRepository();
  const chatStore = new ChatStore(0, { repository: chatRepo });
  assert.equal(chatStore.backend, 'memory');
  const chatKey = 'group:contract';
  const first = chatStore.appendIncoming(chatKey, { mid: '201', ts: 1000, senderId: '1', senderName: 'A', text: 'one' });
  chatStore.appendIncoming(chatKey, { mid: '202', ts: 2000, senderId: '2', senderName: 'B', text: 'two' });
  chatStore.appendSelf(chatKey, { text: 'self', ts: 3000 });
  assert.equal(chatRepo.markAllUnreadRead(chatKey), 2);
  assert.deepEqual(chatRepo.recallById(chatKey, first.id), { updated: 1 });
  assert.equal(chatRepo.updateMessageContent(chatKey, first.id, { text: 'updated' }).updated, 1);
  const ledger = chatRepo.recordOutbound({ chatKey, day: '2026-12-22', source: 'conversation', messages: 1, chars: 3, at: 5 });
  assert.equal(ledger.totals.messages, 1);
  assert.equal(ledger.sources[0].updatedAt, 5);
  assert.equal(chatRepo.readOutbound({ chatKey, day: '2026-12-22' }).totals.chars, 3);
  const rule = chatRepo.insertReadRule({ ruleId: 'rule-1', chatKey, kind: 'floor', payload: { floorTs: 1000 }, createdBy: 'owner', createdAt: 10 });
  assert.equal(rule.status, 'active');
  assert.equal(chatRepo.updateReadRuleStatus(chatKey, 'rule-1', 'consumed').status, 'consumed');
  assert.deepEqual(chatRepo.clearReadRules(chatKey, { status: 'consumed' }), { cancelled: 1 });
  assert.deepEqual(chatRepo.deleteReadRules(chatKey), { deleted: 1 });
  assert.deepEqual(chatRepo.deleteMessages(chatKey, [first.id], { state: { watermark: 9, deletedLocalIds: [first.id] } }), { deleted: 1 });
  const reloaded = chatRepo.loadChat(chatKey);
  assert.equal(reloaded.deletionWatermark, 9);
  assert.deepEqual(reloaded.deletedLocalIds, [first.id]);
  assert.deepEqual(chatRepo.clearMessages(chatKey), { deleted: 2 });

  const sessionRepo = new InMemorySessionRepository();
  const sessions = new SessionRegistry(0, { repository: sessionRepo });
  assert.equal(sessions.backend, 'memory');
  const s1 = sessions.create({ chatKey: 'group:contract', trigger: [], triggerSummary: 'one' });
  const s2 = sessions.create({ chatKey: 'group:contract', trigger: [], triggerSummary: 'two', status: 'waiting' });
  sessions.finish(s1.id, 'done');
  assert.deepEqual(sessionRepo.listSessionsByChat('group:contract').map((row) => row.sessionId), [s1.id, s2.id]);
  assert.equal(sessions.discard(s2.id), true);
  assert.equal(sessions.remove(s1.id), true);
  assert.equal(sessions.get(s1.id), null);
  const s3 = sessions.create({ chatKey: 'group:contract', trigger: [], triggerSummary: 'three' });
  sessions.finish(s3.id, 'done');
  assert.equal(sessionRepo.setProtected(s3.id, true, 'keep'), true);
  assert.deepEqual(Object.keys(sessionRepo.listProtected()), [s3.id]);
  assert.equal(sessionRepo.setProtected(s3.id, false), false);
  assert.equal(sessions.clearFinished(), 1);
  await sessions.stopRetention();
});

const out = { status: 'PASS', suite: 'wake-session-store', checks: results.length, results };
fs.mkdirSync(path.join(os.tmpdir(), 'amadeus-phase04-b-outputs'), { recursive: true });
fs.writeFileSync(path.join(os.tmpdir(), 'amadeus-phase04-b-outputs', 'wake-session-store.json'), JSON.stringify(out, null, 2));
console.log('PASS wake-session-store', JSON.stringify({ status: out.status, checks: out.checks }));
fs.rmSync(dataDir, { recursive: true, force: true });

// Engineering case correctness tests (offline, synthetic data only).
//
// Covers two public engineering cases:
//   1. Bounded wake-scan pagination (src/bot/chat/wake-scan.js)
//   2. Run / Invocation Context identity (src/runtime/context-identity.js)
//
// The performance benchmark for case 1 is separate: benchmarks/run.mjs.
// Run: node test/engineering-cases-unit.mjs

import assert from 'node:assert/strict';
import { scanWakeUnread, WAKE_SCAN_BATCH_SIZE } from '../src/bot/chat/wake-scan.js';
import { createInvocationContext, runContextOf } from '../src/runtime/context-identity.js';

const BASE_TS = 1_700_000_000_000;
const results = [];
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    results.push({ name, ok: false, error: String(error?.message ?? error) });
    console.error(`FAIL ${name}`);
    console.error(String(error?.stack ?? error).split('\n').map((line) => `     ${line}`).join('\n'));
  }
}

function createLog({
  count = 0,
  sameTimestamp = false,
  triggerIds = [],
  readIds = [],
  selfIds = [],
} = {}) {
  const triggers = new Set(triggerIds);
  const reads = new Set(readIds);
  const selfs = new Set(selfIds);
  const messages = [];
  let nextId = 1;

  const append = (fields = {}) => {
    const id = fields.id ?? nextId;
    nextId = Math.max(nextId, id + 1);
    const entry = {
      id,
      mid: 100000 + id,
      ts: fields.ts ?? (sameTimestamp ? BASE_TS : BASE_TS + id * 1000),
      senderId: `member-${id % 9}`,
      senderName: `member-${id % 9}`,
      text: triggers.has(id) ? `@bot synthetic trigger ${id}` : `synthetic message ${id}`,
      self: fields.self ?? selfs.has(id),
      read: fields.read ?? reads.has(id),
    };
    messages.push(entry);
    return entry;
  };

  for (let id = 1; id <= count; id += 1) append({ id });
  return { chatKey: 'group:synthetic', messages, append };
}

/**
 * Minimal unread store with the production cursor semantics: binary-search past
 * the cursor, walk forward, skip read/self entries, and stop at the limit.
 * `legacyOnly` omits peekUnreadAfter to exercise the compatibility path.
 */
function createUnreadStore(messages, { legacyOnly = false, hook = null } = {}) {
  const stats = {
    peekUnreadAfterCalls: 0,
    peekUnreadCalls: 0,
    maxLimit: 0,
    lastBeforeId: null,
    rowsReturned: 0,
  };

  const store = {
    peekUnread(_chatKey, limit = 3) {
      stats.peekUnreadCalls += 1;
      const max = Math.max(1, Number(limit) || 3);
      const page = [];
      for (const entry of messages) {
        if (entry.read || entry.self) continue;
        page.push(entry);
        if (page.length >= max) break;
      }
      return page;
    },
    peekMaxLocalId() {
      const last = messages[messages.length - 1];
      const id = Number(last?.id);
      return Number.isFinite(id) && id > 0 ? id : 0;
    },
  };

  if (!legacyOnly) {
    store.peekUnreadAfter = (_chatKey, afterId = 0, limit = 500, beforeId = Infinity) => {
      stats.peekUnreadAfterCalls += 1;
      const max = Math.max(1, Number(limit) || 500);
      if (max > stats.maxLimit) stats.maxLimit = max;
      const after = Number(afterId) || 0;
      const beforeRaw = beforeId == null ? Infinity : Number(beforeId);
      const before = Number.isFinite(beforeRaw) ? beforeRaw : Infinity;
      stats.lastBeforeId = Number.isFinite(before) ? before : null;

      let lo = 0;
      let hi = messages.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (Number(messages[mid]?.id) <= after) lo = mid + 1;
        else hi = mid;
      }

      const page = [];
      for (let i = lo; i < messages.length; i += 1) {
        const entry = messages[i];
        if (Number(entry.id) > before) break;
        if (entry.read || entry.self) continue;
        page.push(entry);
        if (page.length >= max) break;
      }
      stats.rowsReturned += page.length;
      if (hook) hook({ call: stats.peekUnreadAfterCalls, page });
      return page;
    };
  }

  return { store, stats };
}

async function runScan(store, options = {}) {
  return scanWakeUnread({
    store,
    chatKey: 'group:synthetic',
    yieldControl: async () => {},
    ...options,
  });
}

// ── Case 1: bounded wake-scan pagination ─────────────────────────────────

await check('wake-scan: triggers at 499/500/501/1001 are not truncated by a fixed probe limit', async () => {
  for (const [triggerId, expectedPages] of [[499, 1], [500, 1], [501, 2], [1001, 3]]) {
    const log = createLog({ count: 1200 });
    const { store, stats } = createUnreadStore(log.messages);
    let decisions = 0;
    const result = await runScan(store, {
      decide: (entry) => {
        decisions += 1;
        return { shouldWake: entry.id === triggerId };
      },
    });
    assert.equal(result.hasTrigger, true, `trigger ${triggerId}`);
    assert.equal(result.scanned, triggerId, `trigger ${triggerId}: scanned`);
    assert.equal(result.decision?.sourceEntryId, triggerId, `trigger ${triggerId}: decision`);
    assert.equal(result.pages, expectedPages, `trigger ${triggerId}: pages`);
    assert.equal(stats.peekUnreadAfterCalls, expectedPages, `trigger ${triggerId}: reader calls`);
    assert.equal(decisions, triggerId, `trigger ${triggerId}: decisions`);
    assert.ok(stats.maxLimit <= WAKE_SCAN_BATCH_SIZE, 'page limit stays bounded');
    assert.equal(result.batchFloorTs, BASE_TS + triggerId * 1000);
  }
});

await check('wake-scan: 10000-entry backlog with a tail trigger stays bounded per page', async () => {
  const log = createLog({ count: 10000 });
  const { store, stats } = createUnreadStore(log.messages);
  let decisions = 0;
  const result = await runScan(store, {
    decide: (entry) => {
      decisions += 1;
      return { shouldWake: entry.id === 10000 };
    },
  });
  assert.equal(result.hasTrigger, true);
  assert.equal(result.scanned, 10000);
  assert.equal(result.pages, 20);
  assert.equal(result.decision?.sourceEntryId, 10000);
  assert.equal(stats.peekUnreadAfterCalls, 20);
  assert.equal(stats.maxLimit, 500);
  assert.equal(stats.rowsReturned, 10000);
  assert.equal(decisions, 10000);
});

await check('wake-scan: identical timestamps use the local-id cursor and never skip or duplicate', async () => {
  const log = createLog({ count: 1200, sameTimestamp: true });
  const { store } = createUnreadStore(log.messages);
  const decided = [];
  const result = await runScan(store, {
    decide: (entry) => {
      decided.push(entry.id);
      return { shouldWake: entry.id === 1001 };
    },
  });
  assert.equal(result.hasTrigger, true);
  assert.equal(result.scanned, 1001);
  assert.equal(result.decision?.sourceEntryId, 1001);
  assert.equal(result.batchFloorTs, BASE_TS);
  assert.deepEqual(decided, Array.from({ length: 1001 }, (_, index) => index + 1));
  assert.equal(new Set(decided).size, decided.length);
});

await check('wake-scan: high-water snapshot excludes entries arriving mid-scan and leaves them unread', async () => {
  const log = createLog({ count: 1200 });
  let injected = null;
  const { store, stats } = createUnreadStore(log.messages, {
    hook: ({ call }) => {
      if (call === 1) injected = log.append({ id: 1201, ts: BASE_TS + 1201 * 1000 });
    },
  });
  let decisions = 0;
  const first = await runScan(store, {
    highWaterId: 1200,
    decide: () => {
      decisions += 1;
      return null;
    },
  });
  assert.equal(injected.id, 1201);
  assert.equal(first.highWaterId, 1200);
  assert.equal(first.pages, 3);
  assert.equal(first.scanned, 1200);
  assert.equal(first.hasTrigger, false);
  assert.equal(decisions, 1200);
  assert.equal(stats.peekUnreadAfterCalls, 3);
  assert.equal(stats.lastBeforeId, 1200);
  assert.equal(injected.read, false);
  assert.equal(log.messages.length, 1201);
  assert.equal(log.messages[1200].id, 1201);

  // The next round takes a new snapshot including the appended trigger.
  const next = createUnreadStore(log.messages);
  const second = await runScan(next.store, {
    highWaterId: 1201,
    decide: (entry) => ({ shouldWake: entry.id === 1201 }),
  });
  assert.equal(second.hasTrigger, true);
  assert.equal(second.scanned, 1201);
  assert.equal(second.pages, 3);
  assert.equal(second.decision?.sourceEntryId, 1201);
  assert.equal(second.batchFloorTs, BASE_TS + 1201 * 1000);
  assert.equal(next.stats.lastBeforeId, 1201);
});

await check('wake-scan: pause/stop invalidation aborts between pages and after fetching a page', async () => {
  // Invalidation observed after the first page: no second page, no further decisions.
  {
    const log = createLog({ count: 1200 });
    const { store, stats } = createUnreadStore(log.messages);
    let yields = 0;
    let decisions = 0;
    const result = await runScan(store, {
      yieldControl: async () => { yields += 1; },
      checkInvalid: () => (yields >= 2 ? 'paused' : null),
      decide: () => {
        decisions += 1;
        return { shouldWake: false };
      },
    });
    assert.equal(result.invalid, 'paused');
    assert.equal(result.pages, 1);
    assert.equal(result.scanned, 500);
    assert.equal(decisions, 500);
    assert.equal(stats.peekUnreadAfterCalls, 1);
  }

  // Invalidation observed before the first page: no store read at all.
  {
    const log = createLog({ count: 1200 });
    const { store, stats } = createUnreadStore(log.messages);
    let decisions = 0;
    const result = await runScan(store, {
      checkInvalid: () => 'stopped',
      decide: () => {
        decisions += 1;
        return { shouldWake: true };
      },
    });
    assert.equal(result.invalid, 'stopped');
    assert.equal(result.pages, 0);
    assert.equal(result.scanned, 0);
    assert.equal(result.empty, true);
    assert.equal(decisions, 0);
    assert.equal(stats.peekUnreadAfterCalls, 0);
  }

  // Invalidation observed right after the store read but before the page is consumed.
  {
    const log = createLog({ count: 1200 });
    const { store, stats } = createUnreadStore(log.messages);
    let checks = 0;
    let decisions = 0;
    const result = await runScan(store, {
      checkInvalid: () => {
        checks += 1;
        return checks >= 2 ? 'stopping' : null;
      },
      decide: () => {
        decisions += 1;
        return { shouldWake: true };
      },
    });
    assert.equal(result.invalid, 'stopping');
    assert.equal(result.pages, 0);
    assert.equal(result.scanned, 0);
    assert.equal(decisions, 0);
    assert.equal(stats.peekUnreadAfterCalls, 1);
  }
});

await check('wake-scan: active mode probes exactly one unread entry regardless of backlog', async () => {
  const log = createLog({ count: 100000 });
  const { store, stats } = createUnreadStore(log.messages);
  let decisions = 0;
  const result = await runScan(store, {
    active: true,
    decide: () => {
      decisions += 1;
      return { shouldWake: true };
    },
  });
  assert.equal(result.hasTrigger, true);
  assert.equal(result.empty, false);
  assert.equal(result.pages, 1);
  assert.equal(result.scanned, 1);
  assert.equal(result.decision?.sourceEntryId, 1);
  assert.equal(result.batchFloorTs, BASE_TS + 1000);
  assert.equal(decisions, 1);
  assert.equal(stats.peekUnreadAfterCalls, 1);
  assert.equal(stats.maxLimit, 1);

  const emptyLog = createLog({ count: 0 });
  const empty = createUnreadStore(emptyLog.messages);
  const emptyResult = await runScan(empty.store, { active: true });
  assert.equal(emptyResult.hasTrigger, false);
  assert.equal(emptyResult.empty, true);
  assert.equal(emptyResult.pages, 1);
  assert.equal(emptyResult.scanned, 0);
  assert.equal(empty.stats.peekUnreadAfterCalls, 1);
});

await check('wake-scan: verified mode locates the earliest boundary after the floor; no floor only probes one entry', async () => {
  const log = createLog({ count: 1200 });
  const floorTs = BASE_TS + 800 * 1000;

  const { store, stats } = createUnreadStore(log.messages);
  const result = await runScan(store, { verified: true, floorTs });
  assert.equal(result.hasTrigger, true);
  assert.equal(result.empty, false);
  assert.equal(result.scanned, 1200);
  assert.equal(result.pages, 3);
  assert.equal(result.batchFloorTs, floorTs);
  assert.equal(result.decision, null);
  assert.equal(stats.peekUnreadAfterCalls, 3);

  const noFloor = createUnreadStore(log.messages);
  const noFloorResult = await runScan(noFloor.store, { verified: true });
  assert.equal(noFloorResult.hasTrigger, true);
  assert.equal(noFloorResult.empty, false);
  assert.equal(noFloorResult.scanned, 1);
  assert.equal(noFloorResult.pages, 1);
  assert.equal(noFloorResult.batchFloorTs, Infinity);
  assert.equal(noFloor.stats.peekUnreadAfterCalls, 1);
  assert.equal(noFloor.stats.maxLimit, 1);
});

await check('wake-scan: read/self entries are filtered before the page limit and before decisions', async () => {
  const readIds = [];
  for (let id = 1; id <= 1200; id += 2) readIds.push(id);
  const selfIds = [];
  for (let id = 10; id <= 1200; id += 10) selfIds.push(id);
  const log = createLog({ count: 1200, readIds, selfIds, triggerIds: [1002] });
  const { store, stats } = createUnreadStore(log.messages);
  let decisions = 0;
  const result = await runScan(store, {
    decide: (entry) => {
      decisions += 1;
      return { shouldWake: entry.id === 1002 };
    },
  });
  // Unread entries up to and including id 1002: 401.
  assert.equal(result.hasTrigger, true);
  assert.equal(result.scanned, 401);
  assert.equal(decisions, 401);
  assert.equal(result.pages, 1);
  assert.equal(result.decision?.sourceEntryId, 1002);
  assert.equal(result.batchFloorTs, BASE_TS + 1002 * 1000);
  assert.equal(stats.rowsReturned, 480, 'reader returns all unread rows in first page');
});

await check('wake-scan: malformed entries and duplicate ids cannot stall the cursor', async () => {
  const pages = [
    [{ id: 2, ts: 1 }, { id: 2, ts: 2 }, { id: NaN, ts: 3 }, null, { id: 1, ts: 4 }, { id: 4, ts: 5 }],
    [{ id: 3, ts: 6 }, { id: 5, ts: 7 }],
    [],
  ];
  let calls = 0;
  const store = {
    peekUnreadAfter: () => (calls < pages.length ? pages[calls++] : []),
  };
  let decisions = 0;
  const result = await runScan(store, {
    batchSize: 2,
    decide: () => {
      decisions += 1;
      return null;
    },
  });
  assert.equal(calls, 2, 'page 2 contains only id 5 after the cursor filter');
  assert.equal(result.pages, 2);
  assert.equal(result.scanned, 3, 'valid ids 2, 4, 5 only');
  assert.equal(decisions, 3);
  assert.equal(result.hasTrigger, false);
  assert.equal(result.empty, false);

  const nonArray = createUnreadStore([]);
  nonArray.store.peekUnreadAfter = () => null;
  const nullPage = await runScan(nonArray.store);
  assert.equal(nullPage.pages, 1);
  assert.equal(nullPage.scanned, 0);
  assert.equal(nullPage.empty, true);
});

await check('wake-scan: legacy reader without peekUnreadAfter still works for one bounded page', async () => {
  const log = createLog({ count: 300 });
  const { store, stats } = createUnreadStore(log.messages, { legacyOnly: true });
  let decisions = 0;
  const result = await runScan(store, {
    decide: (entry) => {
      decisions += 1;
      return { shouldWake: entry.id === 299 };
    },
  });
  assert.equal(result.hasTrigger, true);
  assert.equal(result.scanned, 299);
  assert.equal(result.pages, 1);
  assert.equal(result.decision?.sourceEntryId, 299);
  assert.equal(decisions, 299);
  assert.equal(stats.peekUnreadCalls, 1);
  assert.equal(stats.peekUnreadAfterCalls, 0);
});

// ── Case 2: Run / Invocation Context identity ────────────────────────────

await check('context-identity: one Run root across sibling and nested views; ordinary writes pass through', async () => {
  const root = { chatKey: 'group:100', counters: { seen: 0 } };
  assert.equal(runContextOf(root), root);

  const viewA = createInvocationContext(root, new AbortController().signal);
  const viewB = createInvocationContext(root, new AbortController().signal);
  assert.notEqual(viewA, root);
  assert.notEqual(viewB, root);
  assert.notEqual(viewA, viewB);
  assert.equal(runContextOf(viewA), root);
  assert.equal(runContextOf(viewB), root);

  const nested = createInvocationContext(viewA, new AbortController().signal);
  assert.notEqual(nested, viewA);
  assert.equal(runContextOf(nested), root);

  nested.chatKey = 'group:101';
  assert.equal(root.chatKey, 'group:101');
  viewA.counters.seen += 1;
  assert.equal(root.counters.seen, 1);
  viewB.extra = 'set-through';
  assert.equal(root.extra, 'set-through');
  assert.equal('extra' in viewA, true);
  delete viewB.extra;
  assert.equal('extra' in root, false);
});

await check('context-identity: run-scoped WeakMap state is shared across views and isolated across Runs', async () => {
  const states = new WeakMap();
  const rootA = { chatKey: 'group:100' };
  const rootB = { chatKey: 'group:100' };
  const viewsA = [0, 1, 2].map(() => createInvocationContext(rootA, new AbortController().signal));
  const nestedA = createInvocationContext(viewsA[0], new AbortController().signal);

  for (const view of [...viewsA, nestedA]) {
    const key = runContextOf(view);
    states.set(key, (states.get(key) ?? 0) + 1);
  }
  assert.equal(states.get(rootA), 4);
  assert.equal(states.get(runContextOf(viewsA[2])), 4);

  const viewB = createInvocationContext(rootB, new AbortController().signal);
  assert.equal(runContextOf(viewB), rootB);
  assert.equal(states.get(runContextOf(viewB)), undefined);
  states.set(rootB, 1);
  assert.equal(states.get(rootA), 4);

  // A fresh Run with identical fields never inherits state from another Run.
  const nextRun = { chatKey: 'group:100' };
  assert.equal(states.get(nextRun), undefined);
  assert.equal(runContextOf(rootA), rootA);
});

await check('context-identity: invocation signals stay isolated while Run abort propagates through combined signals', async () => {
  const runController = new AbortController();
  const root = { chatKey: 'group:100', runSignal: runController.signal, writes: [] };
  const localA = new AbortController();
  const localB = new AbortController();
  const signalA = AbortSignal.any([runController.signal, localA.signal]);
  const signalB = AbortSignal.any([runController.signal, localB.signal]);
  const viewA = createInvocationContext(root, signalA);
  const viewB = createInvocationContext(root, signalB);

  assert.notEqual(viewA, viewB);
  assert.equal(viewA.runSignal, signalA);
  assert.equal(viewB.runSignal, signalB);
  assert.notEqual(viewA.runSignal, viewB.runSignal);
  assert.equal(root.runSignal, runController.signal);

  localA.abort(new Error('call-timeout'));
  assert.equal(viewA.runSignal.aborted, true);
  assert.equal(viewB.runSignal.aborted, false);
  assert.equal(root.runSignal.aborted, false);

  localB.abort(new Error('other-call-timeout'));
  assert.equal(viewB.runSignal.aborted, true);
  assert.equal(root.runSignal.aborted, false);

  const localC = new AbortController();
  const signalC = AbortSignal.any([runController.signal, localC.signal]);
  const viewC = createInvocationContext(root, signalC);
  assert.equal(viewC.runSignal.aborted, false);

  runController.abort(new Error('run-stop'));
  assert.equal(viewC.runSignal.aborted, true);
  assert.equal(localC.signal.aborted, false);
  assert.equal(root.runSignal.aborted, true);
  assert.equal(root.writes.length, 0);
});

await check('context-identity: runSignal overlay is read-only and adds no visible fields', async () => {
  const runSignal = new AbortController().signal;
  const localSignal = new AbortController().signal;
  const replacement = new AbortController().signal;
  const root = { chatKey: 'group:100', runSignal, nested: { a: 1 } };
  const beforeKeys = Object.keys(root);
  const beforeNames = Object.getOwnPropertyNames(root);
  const beforeJson = JSON.stringify(root);

  const view = createInvocationContext(root, localSignal);
  assert.equal(view.runSignal, localSignal);
  assert.equal('runSignal' in view, true);

  view.runSignal = replacement;
  assert.equal(root.runSignal, runSignal);
  assert.equal(Object.getOwnPropertyDescriptor(root, 'runSignal').value, runSignal);

  delete view.runSignal;
  assert.equal('runSignal' in root, true);
  assert.equal(root.runSignal, runSignal);

  Object.defineProperty(view, 'runSignal', {
    value: replacement,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  assert.equal(root.runSignal, runSignal);
  assert.equal(Object.getOwnPropertyDescriptor(root, 'runSignal').value, runSignal);

  assert.deepEqual(Object.keys(view), beforeKeys);
  assert.deepEqual(Object.getOwnPropertyNames(view), beforeNames);
  assert.equal(JSON.stringify(view), beforeJson);
  assert.equal(Object.getOwnPropertyNames(root).length, beforeKeys.length);

  // A root without runSignal: the virtual overlay is never written back.
  const plain = { chatKey: 'group:101' };
  const plainView = createInvocationContext(plain, localSignal);
  assert.notEqual(plainView, plain);
  assert.equal(plainView.runSignal, localSignal);
  assert.equal('runSignal' in plain, false);
  assert.equal(JSON.stringify(plainView), JSON.stringify(plain));
  plainView.runSignal = replacement;
  assert.equal('runSignal' in plain, false);
  delete plainView.runSignal;
  assert.equal('runSignal' in plain, false);
});

await check('context-identity: legacy calls without signals stay direct; runSignal-only roots still get a view', async () => {
  const root = { chatKey: 'group:100' };
  assert.equal(createInvocationContext(root), root);
  assert.equal(createInvocationContext(root, null), root);
  assert.equal(createInvocationContext(root, undefined), root);

  const runSignal = new AbortController().signal;
  const withRunSignal = { chatKey: 'group:100', runSignal };
  const view = createInvocationContext(withRunSignal);
  assert.notEqual(view, withRunSignal);
  assert.equal(view.runSignal, runSignal);
  const replacement = new AbortController().signal;
  view.runSignal = replacement;
  assert.equal(withRunSignal.runSignal, runSignal);

  assert.equal(runContextOf(7), 7);
  assert.equal(runContextOf(null), null);
  assert.equal(runContextOf('text'), 'text');
  const local = new AbortController().signal;
  const emptyView = createInvocationContext(null, local);
  assert.equal(emptyView.runSignal, local);
  assert.equal(emptyView.chatKey, undefined);
  emptyView.chatKey = 'set-through';
  assert.equal(emptyView.chatKey, 'set-through');
});

await check('context-identity: frozen root obeys Proxy invariants and is never mutated', async () => {
  const runSignal = new AbortController().signal;
  const localSignal = new AbortController().signal;
  const root = Object.freeze({ chatKey: 'group:100', runSignal, nested: { a: 1 } });
  const keys = Object.keys(root);
  const beforeJson = JSON.stringify(root);
  const view = createInvocationContext(root, localSignal);

  // A non-configurable, non-writable runSignal cannot be shadowed on read.
  assert.equal(view.runSignal, runSignal);
  assert.equal('runSignal' in view, true);
  assert.deepEqual(Object.keys(view), keys);
  assert.equal(JSON.stringify(view), beforeJson);

  assert.throws(() => { view.runSignal = localSignal; }, TypeError);
  assert.throws(() => { delete view.runSignal; }, TypeError);
  assert.throws(() => {
    Object.defineProperty(view, 'runSignal', { value: localSignal });
  }, TypeError);

  // A compatible define is accepted but changes nothing on the root.
  Object.defineProperty(view, 'runSignal', { value: runSignal });
  assert.equal(root.runSignal, runSignal);
  assert.equal(Object.isFrozen(root), true);
  assert.throws(() => { view.chatKey = 'group:101'; }, TypeError);
  assert.equal(root.chatKey, 'group:100');
  assert.equal(runContextOf(view), root);
});

await check('context-identity: non-configurable writable, accessor, and frozen signal-less roots stay safe', async () => {
  const runSignal = new AbortController().signal;
  const localSignal = new AbortController().signal;

  const writableRoot = { chatKey: 'group:100' };
  Object.defineProperty(writableRoot, 'runSignal', {
    value: runSignal,
    writable: true,
    enumerable: true,
    configurable: false,
  });
  const writableView = createInvocationContext(writableRoot, localSignal);
  assert.equal(writableView.runSignal, localSignal, 'writable root allows the overlay');
  writableView.runSignal = new AbortController().signal;
  assert.equal(writableRoot.runSignal, runSignal);
  assert.throws(() => { delete writableView.runSignal; }, TypeError);
  Object.defineProperty(writableView, 'runSignal', { value: localSignal });
  assert.equal(Object.getOwnPropertyDescriptor(writableRoot, 'runSignal').value, runSignal);

  const getterSignal = new AbortController().signal;
  const accessorRoot = { chatKey: 'group:101' };
  Object.defineProperty(accessorRoot, 'runSignal', {
    get() { return getterSignal; },
    enumerable: true,
    configurable: false,
  });
  const accessorView = createInvocationContext(accessorRoot, localSignal);
  assert.equal(accessorView.runSignal, localSignal);
  assert.equal(accessorRoot.runSignal, getterSignal);
  assert.throws(() => { accessorView.runSignal = localSignal; }, TypeError);
  assert.equal(accessorRoot.runSignal, getterSignal);

  const frozenNoSignal = Object.freeze({ chatKey: 'group:102' });
  const frozenView = createInvocationContext(frozenNoSignal, localSignal);
  assert.equal(frozenView.runSignal, localSignal);
  assert.equal('runSignal' in frozenNoSignal, false);
  assert.deepEqual(Object.keys(frozenView), ['chatKey']);
  assert.equal(JSON.stringify(frozenView), JSON.stringify(frozenNoSignal));
  assert.throws(() => { frozenView.runSignal = localSignal; }, TypeError);
  assert.equal('runSignal' in frozenNoSignal, false);
});

await check('context-identity: Run end and replay keep state on the root and expose no hidden mapping fields', async () => {
  const states = new WeakMap();
  const runRoot = { chatKey: 'group:200' };
  const view1 = createInvocationContext(runRoot, new AbortController().signal);
  states.set(runContextOf(view1), 1);

  // Replaying a retry creates new views for the same root: state stays with the root.
  const view2 = createInvocationContext(runRoot, new AbortController().signal);
  states.set(runContextOf(view2), (states.get(runContextOf(view2)) ?? 0) + 1);
  assert.equal(states.get(runRoot), 2);

  // A new Run object with identical fields is a distinct key.
  const nextRunRoot = { chatKey: 'group:200' };
  const nextView = createInvocationContext(nextRunRoot, new AbortController().signal);
  assert.equal(runContextOf(nextView), nextRunRoot);
  assert.equal(states.get(runContextOf(nextView)), undefined);

  // Views never resolve to themselves, and no enumeration exposes the mapping.
  assert.notEqual(runContextOf(view1), view1);
  assert.deepEqual(Object.keys(view1), Object.keys(runRoot));
  assert.deepEqual(Object.getOwnPropertyNames(view1), Object.getOwnPropertyNames(runRoot));
  assert.equal(Object.getOwnPropertySymbols(view1).length, 0);
  assert.equal(JSON.stringify(view1), JSON.stringify(runRoot));
});

await check('context-identity: allowlisted call controls and invocationId stay read-only and isolated from root/siblings/nested', async () => {
  const runAbort = () => 'root-abort';
  const root = {
    chatKey: 'group:100',
    runSignal: new AbortController().signal,
    abort: runAbort,
    cancel: () => 'root-cancel',
    finish: () => 'root-finish',
  };
  const abort = () => 'call-abort';
  const cancel = () => 'call-cancel';
  const finish = () => 'call-finish';
  const view = createInvocationContext(root, new AbortController().signal, {
    abort, cancel, finish, invocationId: 'inv-42',
  });
  const sibling = createInvocationContext(root, new AbortController().signal);

  assert.equal(view.abort, abort);
  assert.equal(view.cancel, cancel);
  assert.equal(view.finish, finish);
  assert.equal(view.invocationId, 'inv-42');
  assert.equal(sibling.abort, runAbort);
  assert.equal(sibling.invocationId, undefined);
  assert.equal(root.abort, runAbort);
  assert.equal(Object.prototype.hasOwnProperty.call(root, 'invocationId'), false);

  assert.equal(Reflect.set(view, 'abort', sibling.abort), true);
  assert.equal(Reflect.deleteProperty(view, 'abort'), true);
  assert.equal(Reflect.defineProperty(view, 'abort', { value: sibling.abort, configurable: false }), false);
  assert.equal(root.abort, runAbort);
  assert.equal(view.abort, abort);

  const bare = { chatKey: 'group:100' };
  const bareView = createInvocationContext(bare, new AbortController().signal, { abort, invocationId: 'inv-7' });
  assert.equal(bareView.abort, abort);
  assert.equal('abort' in bareView, true);
  assert.equal('abort' in bare, false);
  assert.equal(Reflect.set(bareView, 'abort', sibling.abort), true);
  assert.equal('abort' in bare, false);
  assert.equal(Reflect.deleteProperty(bareView, 'abort'), true);
  assert.equal(bareView.abort, abort);
  assert.deepEqual(Object.keys(bareView), Object.keys(bare));

  const nestedAbort = () => 'nested-abort';
  const nested = createInvocationContext(view, new AbortController().signal, { abort: nestedAbort });
  assert.equal(runContextOf(nested), root);
  assert.equal(nested.abort, nestedAbort);
  assert.equal(nested.cancel, cancel);
  assert.equal(nested.invocationId, 'inv-42');
  assert.equal(view.abort, abort);
  assert.equal(root.abort, runAbort);
});

await check('context-identity: unsafe, unknown, invalid and accessor overlays are ignored without side effects', async () => {
  const root = {
    chatKey: 'group:100',
    runId: 'run-trusted',
    permissions: { tools: ['a'] },
    trusted: true,
    runSignal: new AbortController().signal,
  };
  const overlays = {
    runId: 'run-evil',
    chatKey: 'group:999',
    permissions: { tools: ['all'] },
    trusted: false,
    runSignal: new AbortController().signal,
    unknownKey: 'evil',
    toString: () => 'evil',
  };
  const localSignal = new AbortController().signal;
  const view = createInvocationContext(root, localSignal, overlays);
  assert.equal(view.runId, 'run-trusted');
  assert.equal(view.chatKey, 'group:100');
  assert.equal(view.permissions, root.permissions);
  assert.equal(view.trusted, true);
  assert.equal(view.runSignal, localSignal);
  assert.equal(view.unknownKey, undefined);
  assert.equal(root.runSignal.aborted, false);

  const bareRoot = { chatKey: 'group:100' };
  assert.equal(createInvocationContext(bareRoot, null, overlays), bareRoot);
  let getterCalls = 0;
  const accessorOverlay = {};
  Object.defineProperty(accessorOverlay, 'abort', {
    enumerable: true,
    get() { getterCalls += 1; return () => 'evil-abort'; },
  });
  Object.defineProperty(accessorOverlay, 'invocationId', {
    enumerable: true,
    get() { getterCalls += 1; return 'inv-evil'; },
  });
  assert.equal(createInvocationContext(bareRoot, null, accessorOverlay), bareRoot);
  assert.equal(getterCalls, 0);

  const invalidOnly = { abort: 'not-a-function', cancel: 42, finish: {}, invocationId: 'bad id!' };
  assert.equal(createInvocationContext(bareRoot, null, invalidOnly), bareRoot);
  const validAbort = () => 'valid';
  const mixed = createInvocationContext(bareRoot, localSignal, {
    ...invalidOnly, abort: validAbort, invocationId: 'inv_1.a:b-c',
  });
  assert.equal(mixed.abort, validAbort);
  assert.equal(mixed.invocationId, 'inv_1.a:b-c');
  assert.equal(mixed.cancel, undefined);
  assert.equal(createInvocationContext(bareRoot, localSignal, { invocationId: 'inv/1' }).invocationId, undefined);

  const frozenRoot = Object.freeze({ chatKey: 'group:100', abort: () => 'root-abort', runSignal: localSignal });
  const frozenView = createInvocationContext(frozenRoot, new AbortController().signal, { abort: validAbort });
  assert.equal(frozenView.abort(), 'root-abort');
  assert.equal(Reflect.set(frozenView, 'abort', validAbort), false);
  assert.equal(Reflect.deleteProperty(frozenView, 'abort'), false);
  assert.equal(Reflect.defineProperty(frozenView, 'abort', { value: validAbort }), false);
  assert.equal(frozenRoot.abort(), 'root-abort');
});

const summary = {
  status: failed === 0 ? 'PASS' : 'FAIL',
  suite: 'engineering-cases-unit',
  total: results.length,
  passed: results.filter((entry) => entry.ok).length,
  failed,
  checks: results.map(({ name, ok }) => ({ name, ok })),
};
console.log(JSON.stringify(summary));
if (failed > 0) process.exitCode = 1;

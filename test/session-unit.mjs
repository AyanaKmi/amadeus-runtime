// Session / Run 生命周期离线单测（node 直接可运行）。
// 来源类型：公开独立实现（测试夹具）。
// 仅使用 os.tmpdir() 临时目录、内存 Trace Store 夹具与合成数据；不接入真实模型/QQ/外部服务，
// 不读取私有仓库或生产数据目录，不修改 process.env。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createRuntimeContext, createTracePort, runStateOf, runContextOf, runIdentityOf
} from '../src/runtime/index.js';
import {
  createSessionManager, SessionError,
  SESSION_RUN_STATUSES, SESSION_RUN_TERMINAL_STATUSES, SESSION_RUN_TRACE_STATUS,
  DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT
} from '../src/runtime/session/index.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-public-session-'));
const runtimes = [];
let checks = 0;
const check = async (name, fn) => { await fn(); checks++; console.log('PASS', name); };

function makeRuntime(name, options = {}) {
  const dataDir = path.join(root, name);
  const runtimeOptions = {
    env: {},
    config: {
      dataDir,
      provider: 'mock',
      model: 'mock-model',
      trace: { enabled: options.trace === true, sampleRate: 1, maxSpans: 64, failOpen: true }
    }
  };
  if (options.tracePort) runtimeOptions.tracePort = options.tracePort;
  const rt = createRuntimeContext(runtimeOptions);
  runtimes.push(rt);
  return rt;
}

function makeRecordingTrace(records) {
  const store = {
    append(record) { records.push(record); return true; },
    async readRuns() { return records.slice(); },
    async close() { return { pending: 0, skipped: 0, writeFailures: 0 }; }
  };
  return createTracePort({ enabled: true, failOpen: true, store });
}

function throwsSession(fn, code, field) {
  assert.throws(fn, error => {
    assert.equal(error instanceof SessionError, true, `expected SessionError, got ${error && error.name}: ${error && error.message}`);
    assert.equal(error.code, code);
    if (field !== undefined) assert.equal(error.field, field);
    return true;
  });
}

function throwsRuntime(fn, code) {
  assert.throws(fn, error => {
    assert.equal(error.code, code);
    return true;
  });
}

const syntheticAbort = code => Object.assign(new Error(`synthetic-${code}`), { code });

try {
  await check('1 manager/session create, list, get, duplicate, invalid and idempotent close', async () => {
    throwsSession(() => createSessionManager(), 'SESSION_INVALID_ARGUMENT', 'runtime');
    throwsSession(() => createSessionManager(null), 'SESSION_INVALID_ARGUMENT', 'options');
    throwsSession(() => createSessionManager([]), 'SESSION_INVALID_ARGUMENT', 'options');
    throwsSession(() => createSessionManager({}), 'SESSION_INVALID_ARGUMENT', 'runtime');
    throwsSession(() => createSessionManager({ runtime: {} }), 'SESSION_INVALID_ARGUMENT', 'runtime.createRun');
    throwsSession(
      () => createSessionManager({ runtime: { createRun() {}, signal: {} } }),
      'SESSION_INVALID_ARGUMENT', 'runtime.signal'
    );

    const rt = makeRuntime('mgr-basic');
    throwsSession(() => createSessionManager({ runtime: rt, maxHistoryMessages: 0 }), 'SESSION_INVALID_ARGUMENT', 'maxHistoryMessages');
    throwsSession(() => createSessionManager({ runtime: rt, now: 1 }), 'SESSION_INVALID_ARGUMENT', 'now');
    const manager = createSessionManager({ runtime: rt });
    assert.equal(manager.kind, 'session-manager');
    assert.equal(manager.closed, false);

    const auto = manager.createSession();
    assert.match(auto.id, /^session-/);
    const a = manager.createSession({ id: 'session-a' });
    const b = manager.createSession({ id: 'session-b' });
    assert.equal(a.kind, 'session');
    assert.equal(a.id, 'session-a');
    assert.equal(typeof a.createdAt, 'number');
    assert.equal(a.closed, false);
    assert.equal(a.activeRun, null);
    assert.equal(a.messageCount, 0);
    assert.equal(manager.getSession('session-a'), a);
    assert.deepEqual(manager.listSessions().map(s => s.id), [auto.id, 'session-a', 'session-b']);

    throwsSession(() => manager.createSession({ id: 'session-a' }), 'SESSION_ID_EXISTS');
    throwsSession(() => manager.createSession({ id: 'bad id' }), 'SESSION_ID_INVALID', 'session.id');
    throwsSession(() => manager.createSession({ id: 1 }), 'SESSION_ID_INVALID', 'session.id');
    throwsSession(() => manager.createSession({ id: 'x', sessionId: 'y' }), 'SESSION_INVALID_ARGUMENT', 'session.id');
    throwsSession(() => manager.getSession('missing'), 'SESSION_NOT_FOUND');
    throwsSession(() => manager.getSession('bad id'), 'SESSION_ID_INVALID', 'id');
    throwsSession(() => manager.closeSession('missing'), 'SESSION_NOT_FOUND');

    a.appendMessage({ role: 'user', content: 'a-only' });
    b.appendMessage({ role: 'user', content: 'b-only' });
    assert.deepEqual(a.getHistory().map(m => m.content), ['a-only']);
    assert.deepEqual(b.getHistory().map(m => m.content), ['b-only']);

    const closed = manager.closeSession('session-a');
    assert.equal(closed.id, 'session-a');
    assert.equal(closed.closed, true);
    assert.equal(closed.cancelledRunId, null);
    assert.equal(manager.closeSession('session-a'), closed); // 幂等返回首次结果
    assert.equal(a.closed, true);
    assert.equal(manager.getSession('session-a'), a); // 仍可查询已关闭会话以读取历史
    assert.deepEqual(manager.listSessions().map(s => s.id), [auto.id, 'session-b']);
    assert.deepEqual(manager.listSessions({ includeClosed: true }).map(s => s.id), [auto.id, 'session-a', 'session-b']);
    assert.deepEqual(a.getHistory().map(m => m.content), ['a-only']); // 关闭后历史可读
    throwsSession(() => a.appendMessage({ role: 'user', content: 'late' }), 'SESSION_CLOSED');
    throwsSession(() => a.createRun(), 'SESSION_CLOSED');

    const summary = manager.close();
    assert.equal(summary.ok, true);
    assert.equal(summary.closedSessions, 3);
    assert.equal(summary.cancelledRuns, 0);
    assert.equal(summary.source, 'manager-close');
    assert.equal(manager.close(), summary);
    assert.equal(manager.closed, true);
    assert.equal(b.closed, true);
    throwsSession(() => manager.createSession(), 'SESSION_MANAGER_CLOSED');
    throwsSession(() => manager.getSession('session-b'), 'SESSION_MANAGER_CLOSED');
    throwsSession(() => manager.listSessions(), 'SESSION_MANAGER_CLOSED');
    throwsSession(() => manager.closeSession('session-b'), 'SESSION_MANAGER_CLOSED');
  });

  await check('2 run creation reuses runtime Run root/Trace root and validates options', async () => {
    const records = [];
    const rt = makeRuntime('run-create', { tracePort: makeRecordingTrace(records) });
    const manager = createSessionManager({ runtime: rt });
    const session = manager.createSession({ id: 'session-run' });
    assert.equal(SESSION_RUN_STATUSES.includes('CREATED'), true);

    const control = session.createRun({ runId: 'run-session-1' });
    assert.equal(control.kind, 'run-control');
    assert.equal(control.id, 'run-session-1');
    assert.equal(control.runId, 'run-session-1');
    assert.equal(control.sessionId, 'session-run');
    assert.equal(control.session, session);
    assert.equal(control.model, 'mock-model');
    assert.equal(control.status, 'CREATED');
    assert.equal(control.terminal, false);
    assert.equal(control.run.kind, 'run');
    assert.equal(control.run.runId, 'run-session-1');
    assert.equal(control.run.sessionId, 'session-run');
    assert.equal(control.run.session, session);
    assert.equal(runContextOf(control.run), control.run);
    assert.equal(runIdentityOf(control.run), control.run);
    assert.equal(runStateOf(control.run).runId, 'run-session-1');
    assert.equal(runStateOf(control.run).session, session);
    assert.equal(runStateOf(control.run).finished, false);
    assert.equal(session.activeRun, control);

    throwsSession(() => session.createRun({ session: {} }), 'SESSION_INVALID_ARGUMENT', 'run.session');
    throwsSession(() => session.createRun({ sessionId: 'other' }), 'SESSION_INVALID_ARGUMENT', 'run.sessionId');
    throwsSession(() => session.createRun(null), 'SESSION_INVALID_ARGUMENT', 'run.options');
    throwsSession(() => session.createRun([]), 'SESSION_INVALID_ARGUMENT', 'run.options');

    assert.equal(session.activeRun, control);
    control.finish('succeeded');
    assert.equal(session.activeRun, null);
    // 非法 Run 选项由 runtime 拒绝，且不占用 Session 活动槽。
    throwsRuntime(() => session.createRun({ runId: 'bad id' }), 'RUN_ID_INVALID');
    assert.equal(session.activeRun, null);
    throwsRuntime(() => session.createRun({ model: '' }), 'RUNTIME_INVALID_ARGUMENT');
    assert.equal(session.activeRun, null);
    const next = session.createRun({ runId: 'run-session-2' });
    assert.equal(next.status, 'CREATED');
    assert.equal(next.startedAt, runStateOf(next.run).startedAt);
    next.cancel();
    await rt.close();
    assert.equal(records.filter(r => r.runId === 'run-session-1').length, 1);
    assert.equal(records.filter(r => r.runId === 'run-session-2').length, 1);
  });

  await check('3 state machine legal transitions and illegal transitions', async () => {
    const records = [];
    const rt = makeRuntime('state-machine', { tracePort: makeRecordingTrace(records) });
    const manager = createSessionManager({ runtime: rt });
    const session = manager.createSession({ id: 'session-sm' });

    const a = session.createRun({ runId: 'run-sm-a' });
    throwsSession(() => a.markWaiting(), 'SESSION_RUN_INVALID_TRANSITION', 'CREATED->WAITING');
    // invoke 参数错误来自 runtime；失败不改变状态。
    throwsRuntime(() => a.invoke({ invocationId: 'bad id' }), 'INVOCATION_ID_INVALID');
    assert.equal(a.status, 'CREATED');
    assert.equal(a.start(), 'RUNNING');
    assert.equal(a.start(), 'RUNNING'); // 已 RUNNING 幂等
    assert.equal(a.markWaiting(), 'WAITING');
    assert.equal(a.markWaiting(), 'WAITING'); // 已 WAITING 幂等
    assert.equal(a.markRunning(), 'RUNNING');
    assert.equal(a.markRunning(), 'RUNNING');
    assert.equal(a.markWaiting(), 'WAITING');
    throwsSession(() => a.invoke(), 'SESSION_RUN_INVALID_TRANSITION', 'WAITING->RUNNING');
    assert.equal(a.status, 'WAITING');
    a.markRunning();
    const invocation = a.invoke({ invocationId: 'inv-sm-1' });
    assert.equal(invocation.runId, 'run-sm-a');
    assert.equal(a.status, 'RUNNING');
    const result = a.finish('succeeded');
    assert.equal(result.status, 'SUCCEEDED');
    assert.deepEqual(SESSION_RUN_TRACE_STATUS, { SUCCEEDED: 'ok', FAILED: 'error', CANCELLED: 'cancelled', PARTIAL: 'partial' });
    assert.equal(SESSION_RUN_TERMINAL_STATUSES.includes('SUCCEEDED'), true);
    throwsSession(() => a.start(), 'SESSION_RUN_TERMINAL', 'SUCCEEDED:start');
    throwsSession(() => a.markWaiting(), 'SESSION_RUN_TERMINAL', 'SUCCEEDED:markWaiting');
    throwsSession(() => a.markRunning(), 'SESSION_RUN_TERMINAL', 'SUCCEEDED:markRunning');
    throwsSession(() => a.invoke(), 'SESSION_RUN_TERMINAL', 'SUCCEEDED:invoke');
    throwsRuntime(() => a.run.invoke(), 'RUN_FINISHED');
    assert.equal(a.status, 'SUCCEEDED');
    assert.equal(invocation.signal.aborted, true); // finish 释放 Invocation

    // CREATED -> RUNNING 也可通过 markRunning；CREATED 直接进入终态合法。
    const b = session.createRun({ runId: 'run-sm-b' });
    assert.equal(b.markRunning(), 'RUNNING');
    assert.equal(b.finish('cancelled').status, 'CANCELLED');
    const c = session.createRun({ runId: 'run-sm-c' });
    throwsSession(() => c.finish('not-a-status'), 'SESSION_RUN_INVALID_STATUS', 'status');
    throwsSession(() => c.finish(42), 'SESSION_RUN_INVALID_STATUS', 'status');
    assert.equal(c.status, 'CREATED');
    throwsSession(() => c.finish('succeeded', null), 'SESSION_INVALID_ARGUMENT', 'finish.options');
    assert.equal(c.status, 'CREATED');
    assert.equal(c.finish('ok').status, 'SUCCEEDED');
    await rt.close();
  });

  await check('4 terminal idempotency, late success/failure, cancel race, PARTIAL evidence', async () => {
    const records = [];
    const rt = makeRuntime('terminal', { tracePort: makeRecordingTrace(records) });
    const manager = createSessionManager({ runtime: rt });
    const session = manager.createSession({ id: 'session-terminal' });

    // 成功终态 + 迟到失败/取消
    const a = session.createRun({ runId: 'run-t-a' });
    a.start();
    const ok = a.finish('succeeded');
    assert.equal(ok.status, 'SUCCEEDED');
    assert.equal(ok.traceStatus, 'ok');
    assert.equal(ok.traceRecord.status, 'ok');
    assert.equal(ok.errorCode, null);
    assert.equal(Object.isFrozen(ok), true);
    assert.equal(a.finish('failed', { error: { code: 'LATE_FAILURE' } }), ok);
    assert.equal(a.finish('cancelled'), ok);
    assert.equal(a.cancel(syntheticAbort('LATE_CANCEL')), ok);
    assert.equal(a.status, 'SUCCEEDED');
    assert.equal(records.filter(r => r.runId === 'run-t-a').length, 1);
    assert.equal(records.find(r => r.runId === 'run-t-a').status, 'ok');
    assert.equal(a.diagnostics.lateFinishCount, 2);
    assert.deepEqual([...a.diagnostics.lateFinishStatuses], ['FAILED', 'CANCELLED']);
    assert.equal(a.diagnostics.lateCancelCount, 1);
    assert.equal(a.result, ok);

    // 失败终态（带/不带错误码）
    const b = session.createRun({ runId: 'run-t-b' });
    b.start();
    const failed = b.finish('failed', { error: { code: 'SYNTHETIC_FAILURE' } });
    assert.equal(failed.status, 'FAILED');
    assert.equal(failed.traceStatus, 'error');
    assert.equal(failed.errorCode, 'SYNTHETIC_FAILURE');
    assert.equal(runStateOf(b.run).errorCode, 'SYNTHETIC_FAILURE');
    assert.equal(records.find(r => r.runId === 'run-t-b').status, 'error');
    assert.equal(b.finish('succeeded'), failed);
    assert.equal(records.filter(r => r.runId === 'run-t-b').length, 1);

    const b2 = session.createRun({ runId: 'run-t-b2' });
    const failedDefault = b2.finish('error');
    assert.equal(failedDefault.status, 'FAILED');
    assert.equal(failedDefault.errorCode, 'operation-failed');

    // 取消先到，迟到成功不改终态
    const c = session.createRun({ runId: 'run-t-c' });
    c.start();
    const inv = c.invoke();
    const cancelled = c.cancel(syntheticAbort('CANCEL_FIRST'));
    assert.equal(cancelled.status, 'CANCELLED');
    assert.equal(cancelled.traceStatus, 'cancelled');
    assert.equal(c.run.runSignal.aborted, true);
    assert.equal(inv.signal.aborted, true);
    assert.equal(records.find(r => r.runId === 'run-t-c').status, 'cancelled');
    assert.equal(c.finish('succeeded'), cancelled);
    assert.equal(c.finish('failed'), cancelled);
    assert.equal(c.cancel(), cancelled);
    assert.equal(c.status, 'CANCELLED');
    assert.equal(records.filter(r => r.runId === 'run-t-c').length, 1);
    assert.equal(c.diagnostics.lateFinishCount, 2);

    // PARTIAL 必须有明确业务证据
    const d = session.createRun({ runId: 'run-t-d' });
    throwsSession(() => d.finish('partial'), 'SESSION_RUN_PARTIAL_EVIDENCE_REQUIRED', 'evidence');
    throwsSession(() => d.finish('partial', { evidence: {} }), 'SESSION_RUN_PARTIAL_EVIDENCE_REQUIRED', 'evidence');
    throwsSession(() => d.finish('partial', { evidence: 'ok' }), 'SESSION_RUN_PARTIAL_EVIDENCE_REQUIRED', 'evidence');
    assert.equal(d.status, 'CREATED');
    const evidence = { completed: ['step-1'], failed: ['step-2'] };
    const partial = d.finish('partial', { evidence });
    assert.equal(partial.status, 'PARTIAL');
    assert.equal(partial.traceStatus, 'partial');
    assert.equal(partial.traceRecord.status, 'partial');
    assert.deepEqual(partial.evidence, { completed: ['step-1'], failed: ['step-2'] });
    assert.equal(Object.isFrozen(partial.evidence), true);
    evidence.completed.push('mutated-after-finish');
    assert.deepEqual(d.result.evidence.completed, ['step-1']);
    assert.equal(records.find(r => r.runId === 'run-t-d').status, 'partial');
    assert.equal(d.finish('succeeded'), partial);
    await rt.close();
  });

  await check('5 concurrency: one active run per session, different sessions isolated, cancel isolation', async () => {
    const records = [];
    const rt = makeRuntime('concurrency', { tracePort: makeRecordingTrace(records) });
    const manager = createSessionManager({ runtime: rt });
    const s1 = manager.createSession({ id: 'session-c1' });
    const s2 = manager.createSession({ id: 'session-c2' });

    const a = s1.createRun({ runId: 'run-c-a' });
    throwsSession(() => s1.createRun(), 'SESSION_RUN_ACTIVE');
    assert.equal(s1.activeRun, a);
    assert.equal(a.status, 'CREATED');

    const b = s2.createRun({ runId: 'run-c-b' });
    assert.equal(s2.activeRun, b);
    assert.equal(b.status, 'CREATED');
    a.invoke({ invocationId: 'inv-c-a' });
    b.invoke({ invocationId: 'inv-c-b' });

    // 取消 s1 的 Run 不影响 s2
    a.cancel(syntheticAbort('CANCEL_S1'));
    assert.equal(s1.activeRun, null);
    assert.equal(a.status, 'CANCELLED');
    assert.equal(a.run.runSignal.aborted, true);
    assert.equal(b.run.runSignal.aborted, false);
    assert.equal(b.status, 'RUNNING');
    assert.equal(b.terminal, false);
    assert.equal(s2.activeRun, b);

    // s1 可以立即创建下一个 Run，与 s2 并发
    const a2 = s1.createRun({ runId: 'run-c-a2' });
    a2.start();
    assert.equal(b.status, 'RUNNING'); // b.invoke 已将其从 CREATED 推进到 RUNNING
    b.start();
    b.finish('succeeded');
    assert.equal(s2.activeRun, null);
    assert.equal(a2.finish('succeeded').status, 'SUCCEEDED');

    // 关闭 s1 不影响 s2
    const b2 = s2.createRun({ runId: 'run-c-b2' });
    b2.start();
    const closeS1 = manager.closeSession('session-c1');
    assert.equal(closeS1.closed, true);
    assert.equal(b2.status, 'RUNNING');
    assert.equal(b2.terminal, false);
    assert.equal(s2.activeRun, b2);
    b2.finish('succeeded');

    assert.equal(records.find(r => r.runId === 'run-c-a').status, 'cancelled');
    assert.equal(records.find(r => r.runId === 'run-c-b').status, 'ok');
    assert.equal(records.find(r => r.runId === 'run-c-b2').status, 'ok');
    await rt.close();
  });

  await check('6 Invocation scope: context.abort only invocation; Run cancel propagates; identity stable', async () => {
    const records = [];
    const rt = makeRuntime('invocation', { tracePort: makeRecordingTrace(records) });
    const manager = createSessionManager({ runtime: rt });
    const session = manager.createSession({ id: 'session-inv' });
    const control = session.createRun({ runId: 'run-inv' });
    control.start();

    const inv1 = control.invoke({ invocationId: 'inv-1', timeoutMs: 60000 });
    const inv2 = control.invoke({ invocationId: 'inv-2' });
    const inv3 = control.invoke({ invocationId: 'inv-3' });
    assert.equal(control.status, 'RUNNING');
    assert.equal(inv1.context.runId, 'run-inv');
    assert.equal(inv1.context.runSignal, inv1.signal);
    assert.equal(runContextOf(inv1.context), control.run);
    assert.equal(runIdentityOf(inv1.context), control.run);
    assert.equal(runStateOf(inv1.context), runStateOf(control.run));
    assert.notEqual(inv1.signal, inv2.signal);

    // invocation.abort 仅取消自己
    inv1.abort(syntheticAbort('INV1_ABORT'));
    assert.equal(inv1.signal.aborted, true);
    assert.equal(inv2.signal.aborted, false);
    assert.equal(inv3.signal.aborted, false);
    assert.equal(control.run.runSignal.aborted, false);
    assert.equal(control.status, 'RUNNING');
    assert.equal(runStateOf(control.run).finished, false);

    // invocation.context.abort 仅取消 invocation（不能触达 Run 根 abort）
    inv2.context.abort(syntheticAbort('INV2_CONTEXT_ABORT'));
    assert.equal(inv2.signal.aborted, true);
    assert.equal(inv2.context.runSignal.aborted, true);
    assert.equal(inv3.signal.aborted, false);
    assert.equal(control.run.runSignal.aborted, false);
    assert.equal(control.status, 'RUNNING');
    assert.equal(runStateOf(control.run).finished, false);
    assert.equal(runContextOf(inv2.context), control.run);

    // dispose 仅取消自己
    inv3.dispose();
    assert.equal(inv3.signal.aborted, true);
    assert.equal(control.run.runSignal.aborted, false);

    // Run 级取消传播到剩余 Invocation
    const inv4 = control.invoke({ invocationId: 'inv-4' });
    const inv5 = control.invoke({ invocationId: 'inv-5' });
    control.abort(syntheticAbort('RUN_ABORT'));
    assert.equal(control.run.runSignal.aborted, true);
    assert.equal(inv4.signal.aborted, true);
    assert.equal(inv5.signal.aborted, true);
    assert.equal(inv4.context.runSignal.aborted, true);
    assert.equal(control.status, 'RUNNING'); // abort 只传播信号，不写终态
    assert.equal(control.terminal, false);
    const cancelled = control.cancel(syntheticAbort('RUN_CANCEL'));
    assert.equal(cancelled.status, 'CANCELLED');
    assert.equal(control.run.runSignal.aborted, true);
    assert.equal(records.filter(r => r.runId === 'run-inv').length, 1);
    assert.equal(records.find(r => r.runId === 'run-inv').status, 'cancelled');

    // 兄弟 Run/其他 Session 不受影响
    const other = manager.createSession({ id: 'session-inv-other' });
    const otherRun = other.createRun({ runId: 'run-inv-other' });
    const otherInv = otherRun.invoke({ invocationId: 'inv-other' });
    assert.equal(otherInv.signal.aborted, false);
    assert.equal(otherRun.run.runSignal.aborted, false);
    otherRun.finish('succeeded');
    assert.equal(records.find(r => r.runId === 'run-inv-other').status, 'ok');
    await rt.close();
  });

  await check('7 Runtime close cleans active Runs, closes sessions, trace written once', async () => {
    const records = [];
    const rt = makeRuntime('runtime-close', { tracePort: makeRecordingTrace(records) });
    const manager = createSessionManager({ runtime: rt });
    const s1 = manager.createSession({ id: 'session-rc1' });
    const s2 = manager.createSession({ id: 'session-rc2' });
    s1.appendMessage({ role: 'user', content: 'keep-in-history' });

    const c1 = s1.createRun({ runId: 'run-rc-1' });
    c1.start();
    const inv1 = c1.invoke({ timeoutMs: 60000 });
    const c2 = s2.createRun({ runId: 'run-rc-2' });
    c2.markRunning();

    const closed = await rt.close();
    assert.equal(closed.ok, true);
    assert.equal(rt.closed, true);
    assert.equal(rt.signal.aborted, true);
    assert.equal(manager.closed, true);
    assert.equal(s1.closed, true);
    assert.equal(s2.closed, true);
    assert.equal(c1.status, 'CANCELLED');
    assert.equal(c1.terminal, true);
    assert.equal(c2.status, 'CANCELLED');
    assert.equal(c2.terminal, true);
    assert.equal(inv1.signal.aborted, true);
    assert.equal(inv1.context.runSignal.aborted, true);
    assert.equal(c1.run.runSignal.aborted, true);
    assert.equal(c2.run.runSignal.aborted, true);
    assert.equal(s1.activeRun, null);
    assert.equal(s2.activeRun, null);
    assert.equal(c1.result.runtimeClosed, true);
    assert.equal(c1.result.traceRecord, null); // Trace 由 runtime.close 的 Run 根完成路径写入

    // 迟到成功不重写终态/Trace
    const adopted = c1.result;
    assert.equal(c1.finish('succeeded'), adopted);
    assert.equal(c1.cancel(), adopted);
    assert.equal(c1.status, 'CANCELLED');
    assert.equal(records.filter(r => r.runId === 'run-rc-1').length, 1);
    assert.equal(records.filter(r => r.runId === 'run-rc-2').length, 1);
    assert.equal(records.find(r => r.runId === 'run-rc-1').status, 'cancelled');
    assert.equal(records.find(r => r.runId === 'run-rc-2').status, 'cancelled');

    throwsSession(() => s1.createRun(), 'SESSION_CLOSED');
    throwsRuntime(() => rt.createRun(), 'RUNTIME_CLOSED');
    const repeat = manager.close();
    assert.equal(repeat.source, 'runtime-close');
    assert.equal(repeat.adoptedRuns, 2);
    assert.equal(manager.close(), repeat);
    assert.deepEqual(s1.getHistory(), [{ role: 'user', content: 'keep-in-history' }]); // 关闭后历史可读
  });

  await check('8 runtime.abort stops new runs and later close reconciles session state', async () => {
    const records = [];
    const rt = makeRuntime('runtime-abort', { tracePort: makeRecordingTrace(records) });
    const manager = createSessionManager({ runtime: rt });
    const active = manager.createSession({ id: 'session-ra-active' });
    const idle = manager.createSession({ id: 'session-ra-idle' });
    const control = active.createRun({ runId: 'run-ra' });
    control.start();
    const inv = control.invoke();

    rt.abort(syntheticAbort('RUNTIME_ABORT'));
    assert.equal(rt.signal.aborted, true);
    assert.equal(control.run.runSignal.aborted, true);
    assert.equal(inv.signal.aborted, true);
    assert.equal(control.status, 'RUNNING'); // abort 不替调用方写终态
    assert.equal(control.terminal, false);
    throwsRuntime(() => rt.createRun(), 'RUNTIME_ABORTED');
    throwsRuntime(() => idle.createRun(), 'RUNTIME_ABORTED');
    assert.equal(idle.activeRun, null);

    // 之后 close：listener 已因 abort 消耗，session 侧惰性同步 + runtime Run 根写 cancelled
    await rt.close();
    assert.equal(manager.closed, true);
    assert.equal(active.closed, true);
    assert.equal(idle.closed, true);
    assert.equal(control.status, 'CANCELLED');
    assert.equal(control.result.runtimeClosed, true);
    assert.equal(records.filter(r => r.runId === 'run-ra').length, 1);
    assert.equal(records.find(r => r.runId === 'run-ra').status, 'cancelled');
    assert.equal(manager.close().source, 'runtime-close');
  });

  await check('9 explicit manager.close/session.close cancel active runs; trace failure does not leak active slot', async () => {
    const records = [];
    const rt = makeRuntime('explicit-close', { tracePort: makeRecordingTrace(records) });
    const manager = createSessionManager({ runtime: rt });
    const s1 = manager.createSession({ id: 'session-ec1' });
    const s2 = manager.createSession({ id: 'session-ec2' });
    const c1 = s1.createRun({ runId: 'run-ec-1' });
    c1.start();
    const inv = c1.invoke();
    const c2 = s2.createRun({ runId: 'run-ec-2' });
    c2.start();

    const s1Close = s1.close();
    assert.equal(s1Close.closed, true);
    assert.equal(s1Close.cancelledRunId, 'run-ec-1');
    assert.equal(c1.status, 'CANCELLED');
    assert.equal(inv.signal.aborted, true);
    assert.equal(s1.close(), s1Close);
    assert.equal(c2.status, 'RUNNING');
    assert.equal(c2.run.runSignal.aborted, false);
    assert.equal(records.find(r => r.runId === 'run-ec-1').status, 'cancelled');

    const mgrClose = manager.close();
    assert.equal(mgrClose.cancelledRuns, 1);
    assert.equal(c2.status, 'CANCELLED');
    assert.equal(s2.closed, true);
    assert.equal(records.find(r => r.runId === 'run-ec-2').status, 'cancelled');

    // Trace 写入失败（failOpen:false）：控制仍进入终态、释放活动槽，重复完成不再写 Trace。
    let appendCalls = 0;
    const throwingStore = {
      append() { appendCalls += 1; throw new Error('synthetic-store-failure'); },
      async readRuns() { return []; },
      async close() { return { pending: 0, skipped: 0, writeFailures: 0 }; }
    };
    const failingPort = createTracePort({ store: throwingStore, enabled: true, failOpen: false });
    const rt2 = makeRuntime('trace-fail', { tracePort: failingPort });
    const manager2 = createSessionManager({ runtime: rt2 });
    const s3 = manager2.createSession({ id: 'session-tf' });
    const c3 = s3.createRun({ runId: 'run-tf-1' });
    c3.start();
    assert.throws(() => c3.finish('succeeded'), error => error.code === 'TRACE_WRITE_FAILED');
    assert.equal(appendCalls, 1);
    assert.equal(c3.status, 'SUCCEEDED');
    assert.equal(c3.terminal, true);
    assert.equal(s3.activeRun, null);
    assert.equal(c3.result.traceRecord, null);
    assert.equal(c3.result.traceError.code, 'TRACE_WRITE_FAILED');
    const replay = c3.finish('failed');
    assert.equal(replay, c3.result);
    assert.equal(appendCalls, 1);
    const c4 = s3.createRun({ runId: 'run-tf-2' });
    assert.throws(() => c4.cancel(), error => error.code === 'TRACE_WRITE_FAILED');
    assert.equal(appendCalls, 2);
    assert.equal(c4.status, 'CANCELLED');
    assert.equal(s3.activeRun, null);
    await manager2.close();
    await rt.close();
    await rt2.close();
  });

  await check('10 history validation, copies, roles, internal system and prompt projection', async () => {
    const rt = makeRuntime('history-basic');
    const manager = createSessionManager({ runtime: rt });
    const s1 = manager.createSession({ id: 'session-h1' });
    const s2 = manager.createSession({ id: 'session-h2' });

    const metadata = { source: 'unit', nested: { n: 1 } };
    const userInput = { role: 'user', content: 'hello', name: 'owner', metadata };
    const userCopy = s1.appendMessage(userInput);
    assert.deepEqual(userCopy, { role: 'user', content: 'hello', name: 'owner', metadata: { source: 'unit', nested: { n: 1 } } });
    assert.notEqual(userCopy, userInput);
    assert.notEqual(userCopy.metadata, metadata);
    metadata.nested.n = 99;
    userInput.content = 'mutated';
    assert.deepEqual(s1.getHistory().at(0), { role: 'user', content: 'hello', name: 'owner', metadata: { source: 'unit', nested: { n: 1 } } });

    s1.appendMessage({ role: 'system', content: 'sys-public' });
    s1.appendMessage({ role: 'system', content: 'sys-internal', internal: true });
    s1.appendMessage({
      role: 'assistant',
      content: 'calling tools',
      toolCalls: [
        { id: 'call-1', name: 'calculate', arguments: { expression: '1+1' } },
        { id: 'call-2', name: 'search_documents', arguments: { query: 'x' } }
      ]
    });
    s1.appendMessage({ role: 'tool', toolCallId: 'call-1', name: 'calculate', content: '2' });
    s1.appendMessage({ role: 'tool', toolCallId: 'call-2', content: 'doc' });
    s1.appendMessage({ role: 'assistant', content: 'done' });

    const allDefault = s1.getHistory({ limit: 20 });
    assert.deepEqual(allDefault.map(m => m.role), ['user', 'system', 'assistant', 'tool', 'tool', 'assistant']);
    assert.equal(allDefault.some(m => m.content === 'sys-internal'), false);
    const withInternal = s1.getHistory({ limit: 20, includeInternal: true });
    assert.equal(withInternal.some(m => m.content === 'sys-internal' && m.internal === true), true);
    const toolCallMessage = allDefault.find(m => m.role === 'assistant' && m.toolCalls);
    assert.deepEqual(toolCallMessage.toolCalls, [
      { id: 'call-1', name: 'calculate', arguments: { expression: '1+1' } },
      { id: 'call-2', name: 'search_documents', arguments: { query: 'x' } }
    ]);
    assert.equal(allDefault.find(m => m.role === 'tool').toolCallId, 'call-1');

    // 深拷贝：修改读取结果不影响存储
    const read1 = s1.getHistory();
    read1[0].content = 'changed';
    read1[0].metadata.source = 'changed';
    read1[2].toolCalls[0].arguments.expression = '9*9';
    const read2 = s1.getHistory();
    assert.equal(read2[0].content, 'hello');
    assert.equal(read2[0].metadata.source, 'unit');
    assert.equal(read2[2].toolCalls[0].arguments.expression, '1+1');
    assert.equal(s1.messageCount, 7);

    // Prompt 最小结构：无 metadata/internal，保留 name/toolCalls/toolCallId
    const prompt = s1.getPromptHistory({ limit: 20 });
    assert.equal(prompt.some(m => Object.hasOwn(m, 'metadata')), false);
    assert.equal(prompt.some(m => Object.hasOwn(m, 'internal')), false);
    assert.equal(prompt.some(m => m.content === 'sys-internal'), false);
    assert.equal(prompt.find(m => m.role === 'user').name, 'owner');
    assert.deepEqual(prompt.find(m => m.role === 'assistant' && m.toolCalls).toolCalls[0], {
      id: 'call-1', name: 'calculate', arguments: { expression: '1+1' }
    });
    assert.equal(prompt.find(m => m.role === 'tool').toolCallId, 'call-1');

    // 不同 Session 历史隔离
    s2.appendMessage({ role: 'user', content: 'other' });
    assert.deepEqual(s2.getHistory().map(m => m.content), ['other']);
    assert.equal(s1.getHistory({ limit: 20 }).length, 6);
    assert.equal(DEFAULT_HISTORY_LIMIT, 50);
    assert.equal(MAX_HISTORY_LIMIT, 500);
    await rt.close();
  });

  await check('11 history association and invalid structures are rejected without mutation', async () => {
    const rt = makeRuntime('history-invalid');
    const manager = createSessionManager({ runtime: rt });
    const session = manager.createSession({ id: 'session-hi' });

    const bad = (message, code, field) => {
      throwsSession(() => session.appendMessage(message), code, field);
      assert.equal(session.messageCount, 0);
    };
    bad(null, 'SESSION_HISTORY_INVALID_MESSAGE', 'message');
    bad([], 'SESSION_HISTORY_INVALID_MESSAGE', 'message');
    bad({ role: 'User', content: 'x' }, 'SESSION_HISTORY_INVALID_ROLE', 'role');
    bad({ role: 'developer', content: 'x' }, 'SESSION_HISTORY_INVALID_ROLE', 'role');
    bad({ role: 'user' }, 'SESSION_HISTORY_INVALID_CONTENT', 'content');
    bad({ role: 'user', content: 1 }, 'SESSION_HISTORY_INVALID_CONTENT', 'content');
    bad({ role: 'user', content: 'x', extra: true }, 'SESSION_HISTORY_INVALID_FIELD', 'message.extra');
    bad({ role: 'user', content: 'x', metadata: [] }, 'SESSION_HISTORY_INVALID_METADATA', 'metadata');
    bad({ role: 'user', content: 'x', metadata: { fn: () => 1 } }, 'SESSION_HISTORY_INVALID_VALUE', 'metadata.fn');
    bad({ role: 'assistant', content: 'x', name: 'n' }, 'SESSION_HISTORY_INVALID_FIELD', 'message.name');
    bad({ role: 'assistant', content: 'x', toolCalls: {} }, 'SESSION_HISTORY_INVALID_TOOL_CALLS', 'toolCalls');
    bad({ role: 'assistant', content: 'x', toolCalls: [{ id: 'c', name: 't', arguments: [] }] }, 'SESSION_HISTORY_INVALID_TOOL_CALLS', 'toolCalls[0].arguments');
    bad({ role: 'assistant', content: 'x', toolCalls: [{ id: 'c', name: 't', arguments: {} }, { id: 'c', name: 'u', arguments: {} }] }, 'SESSION_HISTORY_DUPLICATE_TOOL_CALL', 'toolCalls[1].id');
    bad({ role: 'tool', content: 'x' }, 'SESSION_HISTORY_INVALID_TOOL_RESULT', 'toolCallId');
    bad({ role: 'system', content: 'x', internal: 'yes' }, 'SESSION_HISTORY_INVALID_FIELD', 'message.internal');
    bad({ role: 'system', content: 'x', name: 'n' }, 'SESSION_HISTORY_INVALID_FIELD', 'message.name');

    // 孤立 tool 结果
    bad({ role: 'tool', toolCallId: 'missing', content: 'x' }, 'SESSION_HISTORY_UNKNOWN_TOOL_CALL', 'toolCallId');

    // 合法 tool call / 未回填期间禁止非 tool 消息
    session.appendMessage({
      role: 'assistant', content: 'call',
      toolCalls: [{ id: 'call-1', name: 'calculate', arguments: {} }]
    });
    throwsSession(
      () => session.appendMessage({ role: 'user', content: 'interrupt' }),
      'SESSION_HISTORY_UNRESOLVED_TOOL_CALLS', 'toolCalls'
    );
    throwsSession(
      () => session.appendMessage({ role: 'assistant', content: 'again', toolCalls: [{ id: 'call-1', name: 'x', arguments: {} }] }),
      'SESSION_HISTORY_UNRESOLVED_TOOL_CALLS', 'toolCalls'
    );
    throwsSession(
      () => session.appendMessage({ role: 'tool', toolCallId: 'call-1', name: 'wrong', content: 'x' }),
      'SESSION_HISTORY_TOOL_NAME_MISMATCH', 'name'
    );
    assert.equal(session.messageCount, 1);
    session.appendMessage({ role: 'tool', toolCallId: 'call-1', name: 'calculate', content: '2' });
    assert.equal(session.messageCount, 2);
    throwsSession(
      () => session.appendMessage({ role: 'tool', toolCallId: 'call-1', content: 'again' }),
      'SESSION_HISTORY_DUPLICATE_TOOL_RESULT', 'toolCallId'
    );
    // 跨消息重复 toolCall id
    throwsSession(
      () => session.appendMessage({
        role: 'assistant', content: 'dup',
        toolCalls: [{ id: 'call-1', name: 'calculate', arguments: {} }]
      }),
      'SESSION_HISTORY_DUPLICATE_TOOL_CALL', 'toolCalls'
    );
    assert.equal(session.messageCount, 2);
    session.appendMessage({ role: 'user', content: 'next' });
    assert.equal(session.messageCount, 3);
    assert.deepEqual(session.getHistory().map(m => m.role), ['assistant', 'tool', 'user']);
    await rt.close();
  });

  await check('12 history read bounds, pair-preserving trimming, limit validation and message cap', async () => {
    const rt = makeRuntime('history-limits');
    const manager = createSessionManager({ runtime: rt, maxHistoryMessages: 6 });
    const session = manager.createSession({ id: 'session-hl' });
    session.appendMessage({ role: 'user', content: 'u1' });
    session.appendMessage({
      role: 'assistant', content: 'a1',
      toolCalls: [{ id: 'c1', name: 't', arguments: {} }]
    });
    session.appendMessage({ role: 'tool', toolCallId: 'c1', content: 'r1' });
    session.appendMessage({ role: 'user', content: 'u2' });
    session.appendMessage({ role: 'assistant', content: 'a2' });
    session.appendMessage({ role: 'user', content: 'u3' });
    assert.equal(session.messageCount, 6);
    throwsSession(() => session.appendMessage({ role: 'user', content: 'u4' }), 'SESSION_HISTORY_FULL', 'history');
    assert.equal(session.messageCount, 6);

    const contents = list => list.map(m => m.content);
    assert.deepEqual(contents(session.getHistory()), ['u1', 'a1', 'r1', 'u2', 'a2', 'u3']);
    assert.deepEqual(contents(session.getHistory({ limit: 2 })), ['a2', 'u3']);
    assert.deepEqual(contents(session.getHistory({ limit: 3 })), ['u2', 'a2', 'u3']);
    assert.deepEqual(contents(session.getHistory({ limit: 4 })), ['u2', 'a2', 'u3']);
    assert.deepEqual(contents(session.getHistory({ limit: 5 })), ['a1', 'r1', 'u2', 'a2', 'u3']);
    assert.deepEqual(contents(session.getHistory({ limit: 1 })), ['u3']);
    assert.equal(session.getHistory({ limit: 5 })[0].role, 'assistant');
    assert.equal(session.getHistory({ limit: 5 })[0].toolCalls[0].id, 'c1');
    assert.equal(session.getHistory({ limit: 5 })[1].role, 'tool');

    for (const limit of [0, -1, 1.5, '2', MAX_HISTORY_LIMIT + 1, null]) {
      throwsSession(() => session.getHistory({ limit }), 'SESSION_HISTORY_INVALID_LIMIT', 'limit');
    }
    throwsSession(() => session.getHistory(null), 'SESSION_HISTORY_INVALID_ARGUMENT', 'options');
    throwsSession(() => session.getHistory([]), 'SESSION_HISTORY_INVALID_ARGUMENT', 'options');
    throwsSession(() => session.getHistory({ includeInternal: 'yes' }), 'SESSION_HISTORY_INVALID_ARGUMENT', 'includeInternal');
    throwsSession(() => session.getPromptHistory(null), 'SESSION_HISTORY_INVALID_ARGUMENT', 'options');

    // 最新组为 assistant(toolCalls)+tool（长度 2）且 limit=1：不拆散配对，返回空数组。
    const pairSession = manager.createSession({ id: 'session-hl-pair' });
    pairSession.appendMessage({
      role: 'assistant', content: 'call',
      toolCalls: [{ id: 'p1', name: 't', arguments: {} }]
    });
    pairSession.appendMessage({ role: 'tool', toolCallId: 'p1', content: 'result' });
    assert.deepEqual(pairSession.getHistory({ limit: 1 }), []);
    assert.equal(pairSession.getHistory({ limit: 2 }).length, 2);
    assert.equal(pairSession.getHistory({ limit: 2 })[0].role, 'assistant');
    await rt.close();
  });

  await check('13 real trace files persist once per terminal run with mapped statuses', async () => {
    const rt = makeRuntime('real-trace', { trace: true });
    const manager = createSessionManager({ runtime: rt });
    const session = manager.createSession({ id: 'session-trace' });

    const ok = session.createRun({ runId: 'run-trace-ok' });
    ok.start();
    const inv = ok.invoke({ invocationId: 'inv-trace' });
    ok.run.modelCall({ call: 1, round: 1, model: 'mock-model', usage: { prompt_tokens: 4, completion_tokens: 2 }, ok: true });
    ok.run.span('Send', { part: 1, first: true })(null, { ok: true });
    inv.dispose();
    const okResult = ok.finish('succeeded');
    assert.equal(okResult.traceRecord.status, 'ok');

    const failed = session.createRun({ runId: 'run-trace-failed' });
    failed.start();
    failed.finish('failed', { error: { code: 'TRACE_FAILURE' } });

    const cancelled = session.createRun({ runId: 'run-trace-cancelled' });
    cancelled.start();
    cancelled.cancel(syntheticAbort('TRACE_CANCEL'));

    const partial = session.createRun({ runId: 'run-trace-partial' });
    partial.start();
    partial.finish('partial', { evidence: { completed: ['a'], failed: ['b'] } });

    await rt.close();
    const records = await rt.trace.readRuns({ from: 0 });
    assert.equal(records.length, 4);
    const byId = new Map(records.map(record => [record.runId, record]));
    assert.equal(byId.get('run-trace-ok').status, 'ok');
    assert.equal(byId.get('run-trace-ok').sessionId, 'session-trace');
    assert.equal(byId.get('run-trace-ok').spans.some(span => span.stage === 'LLM' && span.ok === true), true);
    assert.equal(byId.get('run-trace-ok').spans.some(span => span.stage === 'Send' && span.ok === true), true);
    assert.equal(byId.get('run-trace-ok').spans.at(-1).stage, 'Total');
    assert.equal(byId.get('run-trace-failed').status, 'error');
    assert.equal(byId.get('run-trace-cancelled').status, 'cancelled');
    assert.equal(byId.get('run-trace-partial').status, 'partial');
    assert.equal(byId.get('run-trace-ok').spans.some(span => span.stage === 'Total' && span.status === 'ok'), true);
    assert.equal(byId.get('run-trace-partial').spans.some(span => span.stage === 'Total' && span.status === 'partial'), true);
    assert.equal(manager.closed, true);
    assert.equal(session.closed, true);
  });

  await check('14 history and run state stay isolated across sessions of one manager', async () => {
    const records = [];
    const rt = makeRuntime('isolation', { tracePort: makeRecordingTrace(records) });
    const manager = createSessionManager({ runtime: rt });
    const a = manager.createSession({ id: 'session-iso-a' });
    const b = manager.createSession({ id: 'session-iso-b' });
    const ra = a.createRun({ runId: 'run-iso-a' });
    const rb = b.createRun({ runId: 'run-iso-b' });
    ra.markRunning();
    rb.markRunning();
    a.appendMessage({ role: 'user', content: 'a-msg' });
    b.appendMessage({ role: 'user', content: 'b-msg' });
    a.appendMessage({
      role: 'assistant', content: 'a-call', toolCalls: [{ id: 'a-call-1', name: 't', arguments: {} }]
    });
    // 同 id 的 toolCall 在另一个 Session 独立存在
    b.appendMessage({
      role: 'assistant', content: 'b-call', toolCalls: [{ id: 'a-call-1', name: 't', arguments: {} }]
    });
    a.appendMessage({ role: 'tool', toolCallId: 'a-call-1', content: 'a-result' });
    b.appendMessage({ role: 'tool', toolCallId: 'a-call-1', content: 'b-result' });
    assert.deepEqual(a.getHistory().map(m => m.content), ['a-msg', 'a-call', 'a-result']);
    assert.deepEqual(b.getHistory().map(m => m.content), ['b-msg', 'b-call', 'b-result']);

    ra.finish('failed', { error: { code: 'A_FAILED' } });
    assert.equal(rb.status, 'RUNNING');
    assert.equal(runStateOf(ra.run).errorCode, 'A_FAILED');
    assert.equal(runStateOf(rb.run).errorCode, null);
    assert.equal(b.activeRun, rb);
    rb.finish('succeeded');
    assert.equal(runStateOf(rb.run).errorCode, null);
    assert.equal(records.find(r => r.runId === 'run-iso-a').status, 'error');
    assert.equal(records.find(r => r.runId === 'run-iso-b').status, 'ok');
    await rt.close();
  });

  console.log(JSON.stringify({ status: 'PASS', checks, suite: 'session-unit' }));
} finally {
  for (const rt of runtimes) {
    try { await rt.close(); } catch { /* 清理不掩盖测试断言 */ }
  }
  fs.rmSync(root, { recursive: true, force: true });
}

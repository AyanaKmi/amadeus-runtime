// Turn runner: assemble one chat turn, run the model/tool loop, then persist the
// terminal state. The Orchestrator keeps the public facade and supplies the
// mutable runtime services; this module owns the per-turn orchestration order.
import { randomUUID } from 'node:crypto';
import { waitForRun } from './run-abort.js';
import { buildAgentContext } from './context-builder.js';
import { scopeAuditOf } from './scope-read-eligibility.js';
import { runAgent, resetReplyState } from './agent-runner.js';
import { withObservation, observeOperation, withModelInputObserver } from '../../observability/operation-context.js';
import { traceSpan, withTraceSession, traceEnabled, contextMeta, historyChars } from '../../observability/trace.js';
import { runWithDataContext, lineageDb } from '../../storage/lineage/runtime.js';
import { linkPromptContext } from '../../storage/lineage/evidence.js';

export function createTurnRunner({
  store,
  memory,
  stickers,
  externalChannel,
  sessions,
  emit = () => {},
  getToolDefs = () => [],
  sender,
  reminders,
  videoReader,
  promptAnchors,
  growth,
  roles,
  corpus,
  profiles,
  needs,
  dshFallback,
  dayDigest,
  runtimeDocs,
  taskCards,
  usage,
  workflowProfileConsumption,
  contextScope = null,
  resolveChatName = async () => '',
  runRecorder = null,
  runScopeFactory = null,
  isAborted = () => false,
  isSessionAborted = () => false,
  outcome = {},
} = {}) {
  // Assemble one run, delegate model protocol, then persist its terminal state.
  async function run(session, options) {
    let runRecord;
    try { runRecord = runRecorder?.begin(session.id); } catch { /* optional observer */ }
    const runId = runRecord?.runId || randomUUID();
    session.runId = runId;
    if (session.trace?.finished) delete session.trace;
    let scope = runRecord?.scope || { purpose: 'chat', correlation: { sessionId: session.id, runId } };
    try { scope = runScopeFactory?.(session, scope) || scope; } catch { /* optional capture must not interrupt chat */ }
    let outcome = 'failed', failure = null;
    try {
      return await withObservation(scope, async () => {
        const result = await executeAgent(session, options);
        outcome = session.status || 'returned';
        return result;
      });
    } catch (error) {
      failure = error;
      outcome = session.status && session.status !== 'running' ? session.status : 'failed';
      throw error;
    } finally {
      try { runRecord?.finish(outcome, failure); } catch { /* optional observer */ }
    }
  }

  async function executeAgent(session, options) {
    // 生效域在 Run 启动时解析一次：在途切换不改变本轮读写域。
    const scopeAtStart = resolveContextScope(session.chatKey);
    const scopeAudit = scopeAuditOf(scopeAtStart.read, scopeAtStart.writeScopeId);
    if (scopeAudit) session.contextScope = scopeAudit;
    const scopedOptions = scopeAtStart.read ? { ...options, scopeRead: scopeAtStart.read } : options;
    // S6-B：一次会话执行的数据上下文。仓储层/工具调用在同一异步栈里写审计时，
    // 自动带上 sessionId / runId / requestId，不用逐层传参。
    return runWithDataContext({
      sessionId: session.id,
      runId: session.runId ?? null,
      requestId: `${session.id}:${session.runId ?? 'run'}`,
      actor: 'orchestrator',
      purpose: 'chat-run',
      scopeId: scopeAtStart.writeScopeId,
      scopeRead: scopeAtStart.read,
    }, () => executeAgentWithContext(session, scopedOptions));
  }

  function resolveContextScope(chatKey) {
    if (!contextScope?.bindings) return { read: null, writeScopeId: null };
    let read = null;
    let writeScopeId = null;
    try {
      read = contextScope.bindings.resolveRead(chatKey);
    } catch {
      read = { mode: 'none', ids: [], truncated: false, cycle: null, reason: 'SCOPE_CORRUPT', failedClosed: true };
    }
    try {
      const write = contextScope.bindings.resolveWrite(chatKey);
      writeScopeId = write?.scoped ? write.scopeId : null;
    } catch {
      writeScopeId = null;
    }
    return { read, writeScopeId };
  }

  async function executeAgentWithContext(session, options) {
    const signal = options.signal;
    resetReplyState();
    const identityTrace = {
      reqStatus: options.requesterStatus ?? 'unknown',
      reqCand: Math.max(0, Number(options.requesterCount) || 0),
    };
    if (options.requesterId) identityTrace.reqId = String(options.requesterId);
    const endContext = traceSpan('Context', { executionRunId: session.runId, ...identityTrace }, session);
    let context;
    try {
      context = await waitForRun(() => withTraceSession(session, () => observeOperation('projection', {}, () => buildAgentContext(session, options, {
        store, memory, stickers,
        externalChannel, sessions, emit,
        toolDefs: getToolDefs(), sender, reminders,
        videoReader, promptAnchors,
        resolveChatName, growth, roles, corpus, profiles, needs, dshFallback,
        dayDigest,
        runtimeDocs, taskCards, usage,
        workflowProfileConsumption,
      }))), signal);
      endContext(null, (() => {
        if (!traceEnabled()) return null;
        const meta = contextMeta(session) || {};
        meta.assemblyId = context.assembly?.assemblyId;
        const history = historyChars(session.userPrompt);
        if (history > 0) meta.history = history;
        return meta;
      })());
    } catch (error) { endContext(error); throw error; }
    signal.throwIfAborted();
    // S6-B：Prompt 装配完成后立即登记派生/读取关系（真实快照 + 真实消息集合）。
    try {
      const db = lineageDb();
      if (db && session.promptSnapshotRef?.snapshotId) {
        linkPromptContext(db, {
          session,
          chatKey: options.chatKey,
          memoryReferences: session.memorySourceRefs ?? [],
          contextSources: session.contextSourceMessages ?? [],
          actor: 'orchestrator',
        });
      }
    } catch { /* 谱系失败不能阻断对话；degraded 计数由运行时记录 */ }
    const result = await withTraceSession(session, () => withModelInputObserver(context.onModelInput, () => runAgent(session, context, {
      signal, triggerEntries: options.triggerEntries,
      tierInfo: options.tierInfo, sessions, emit,
      isAborted,
      isSessionAborted: () => isSessionAborted(session.id),
      // L3 minimal decoupling: forward optional explicit model/tool ports for offline hosts.
      ...(options.complete ? { complete: options.complete } : {}),
      ...(options.execute ? { execute: options.execute } : {}),
      ...(options.toolRegistry ? { toolRegistry: options.toolRegistry } : {})
    })));
    if (signal.reason?.code === 'GROUP_RUN_DEADLINE') throw signal.reason;
    outcome.checkReplyFidelity?.(session);
    // 活跃期等控制意图统一在本轮结束后应用；runner 只记录 session.outcome.turn。
    try { outcome.finishTopic?.(session, options.tierInfo, options.proactive); } catch { /* 状态应用失败不能阻断会话收尾 */ }
    outcome.finishSession?.(session, result, options);
  }

  return { run };
}

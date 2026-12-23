// Pure TaskBridge rules: bounded task event validation/normalization,
// notification text formatting/composition, and read-only query projection.
// No runtime config, storage, filesystem, observability or sender imports.
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isQqIdString } from '../../shared/identity-lexical.js';
import { redactSensitiveText } from '../../shared/redaction.js';
import { isTaskSource, sourceLabel, stripSourceTitle } from './task-sources.js';
import { isTaskStatus, isTerminalTaskStatus, isTerminalExecutionState,
  normalizeTaskStatus, normalizeExecutionState, normalizeConnectionState,
  isControlledRecord } from './task-state.js';
import { normalizeNotificationState, isNotificationFailureKind, isNotificationRecoveryOutcome } from './notification-delivery.js';

export const TASK_EVENT_LIMIT = 16 * 1024;
export const RESULT_SUMMARY_LIMIT = 4000;
export const RESULT_SUMMARY_JSON_LIMIT = 12 * 1024;
export const RESULT_PREVIEW_LIMIT = 800;
export const NOTIFICATION_RECOVERY_LIMIT = 3;
export const QUERY_RECORD_BYTES = 64 * 1024;
export const taskIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

// Structured evidence that the original TaskBridge notification was never handed
// to transport: pre-send owner rejection or an explicit pre-send/remote rejection.
const clearNotSentKinds = new Set(['owner-unavailable', 'owner-changed', 'send-rejected']);
// A recovery entry only proves "definitely not sent" when it carries bounded
// explicit rejection evidence. Legacy `failed`/`send-error` entries are ambiguous.
const clearFailedRecoveryKinds = new Set(['send-rejected']);

const fields = new Set(['version', 'event', 'taskId', 'source', 'title', 'status', 'timestamp',
  'startedAt', 'finishedAt', 'exitCode', 'summary', 'resultSummary', 'requesterQQ', 'project', 'artifacts', 'tests', 'error', 'metadata']);
const secretKey = /token|secret|password|cookie|api.?key|authorization|stdout|stderr|command|environment/i;

export function bridgeError(status, message) {
  return Object.assign(new Error(message), { status, expose: true });
}

function text(value, max, field) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) {
    throw bridgeError(400, `Invalid ${field}`);
  }
  return redactSensitiveText(value);
}

function timestamp(value, field) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value)
    || !Number.isFinite(Date.parse(value))) throw bridgeError(400, `Invalid ${field}`);
  return value;
}

function resultSummary(value) {
  if (typeof value !== 'string' || Array.from(value).length > RESULT_SUMMARY_LIMIT
    || Buffer.byteLength(JSON.stringify(value)) > RESULT_SUMMARY_JSON_LIMIT
    || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) throw bridgeError(400, 'Invalid resultSummary');
  // Defense at the public event boundary, including future non-Codex producers.
  const safe = redactSensitiveText(value.toWellFormed().replace(/\r\n?/g, '\n').replace(/\t/g, ' ').trim());
  // Redaction can expand a short value; validate the resulting stored field too.
  if (Array.from(safe).length > RESULT_SUMMARY_LIMIT || Buffer.byteLength(JSON.stringify(safe)) > RESULT_SUMMARY_JSON_LIMIT) {
    throw bridgeError(400, 'Invalid resultSummary');
  }
  return safe || undefined;
}

function details(value, depth = 0) {
  if (depth > 3) throw bridgeError(400, 'Details too deep');
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') return text(value, 512, 'detail');
  if (Array.isArray(value) && value.length <= 16) return value.map(v => details(v, depth + 1));
  if (value && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length <= 16) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => {
      if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(k)) throw bridgeError(400, 'Invalid detail key');
      return [k, secretKey.test(k) ? '[redacted]' : details(v, depth + 1)];
    }));
  }
  throw bridgeError(400, 'Invalid details');
}

export function validateTaskEvent(input, controlled = false) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype) throw bridgeError(400, 'Invalid event');
  if (Buffer.byteLength(JSON.stringify(input)) > TASK_EVENT_LIMIT) throw bridgeError(413, 'Event too large');
  if (Object.keys(input).some(k => !fields.has(k))) throw bridgeError(400, 'Unknown event field');
  if (input.version !== 1 || !isTaskStatus(input.status) || input.event !== `task.${input.status}`) {
    throw bridgeError(400, 'Invalid version/event/status');
  }
  if (typeof input.taskId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(input.taskId)) throw bridgeError(400, 'Invalid taskId');
  if (!isTaskSource(input.source)) throw bridgeError(400, 'Invalid source');
  const out = { version: 1, event: input.event, taskId: input.taskId, source: input.source,
    title: text(input.title, 160, 'title'), status: input.status, timestamp: timestamp(input.timestamp, 'timestamp') };
  if (input.requesterQQ !== undefined) {
    if (typeof input.requesterQQ !== 'string' || !isQqIdString(input.requesterQQ)) throw bridgeError(400, 'Invalid requesterQQ');
    out.requesterQQ = input.requesterQQ;
  }
  for (const k of ['startedAt', 'finishedAt']) if (input[k] !== undefined) out[k] = timestamp(input[k], k);
  if (out.startedAt && out.finishedAt && Date.parse(out.finishedAt) < Date.parse(out.startedAt)) throw bridgeError(400, 'Invalid task times');
  if (input.exitCode !== undefined) {
    if (input.exitCode !== null && !Number.isSafeInteger(input.exitCode)) throw bridgeError(400, 'Invalid exitCode');
    out.exitCode = input.exitCode;
  }
  if (input.status === 'started' && (out.finishedAt || input.exitCode !== undefined)) throw bridgeError(400, 'Started event has terminal fields');
  if (input.status === 'completed' && out.exitCode != null && out.exitCode !== 0) throw bridgeError(400, 'Completed event has nonzero exit');
  for (const k of ['summary', 'project', 'error']) if (input[k] !== undefined) out[k] = text(input[k], k === 'project' ? 256 : 512, k);
  if (input.resultSummary !== undefined) {
    if (input.status !== 'completed' && !(controlled && ['failed', 'cancelled'].includes(input.status))) throw bridgeError(400, 'Result requires completed event');
    const result = resultSummary(input.resultSummary);
    if (result) out.resultSummary = result;
  }
  for (const k of ['artifacts', 'tests', 'metadata']) if (input[k] !== undefined) out[k] = details(input[k]);
  return out;
}

const NOTIFICATION_REASONS = {
  completed: '完成', error: '运行出错', blocked: '被阻塞',
  'max-tokens': '达到 token 上限', 'max-turn-requests': '达到轮次上限',
  refusal: '拒绝继续', aborted: '被中止', unknown: '原因未知'
};

export function formatTaskNotification(task, organizedBody = null) {
  const agent = sourceLabel(task.source);
  const title = stripSourceTitle(task.title);
  const completed = task.status === 'completed';
  const lines = [`${completed ? '✅' : '❌'} ${agent} ${completed ? '完成' : task.status === 'cancelled' ? '已取消' : '失败'} · ${title}`, ''];
  if (completed || task.resultSummary) {
    if (typeof organizedBody === 'string' && Array.from(organizedBody).length <= 1600) {
      lines.push(organizedBody);
    } else if (task.resultSummary) {
      const points = Array.from(task.resultSummary);
      lines.push('结果：', points.slice(0, RESULT_PREVIEW_LIMIT).join(''));
      if (points.length > RESULT_PREVIEW_LIMIT) lines.push('……（结果过长，通知仅显示摘要）');
    } else lines.push('任务已完成，但未提供结果摘要。');
    lines.push('');
  }
  // Bounded Harness metadata: never the prompt, tool payload or raw reason text.
  const reasonKind = task.metadata?.externalReasonKind;
  if (!completed && typeof reasonKind === 'string' && NOTIFICATION_REASONS[reasonKind]) {
    lines.push(`原因：${NOTIFICATION_REASONS[reasonKind]}`);
  }
  const errorCode = task.metadata?.externalErrorCode;
  if (typeof errorCode === 'string' && /^[A-Z][A-Z0-9_]{1,31}$/.test(errorCode)) lines.push(`错误码：${errorCode}`);
  if (task.startedAt && task.finishedAt) {
    const duration = Date.parse(task.finishedAt) - Date.parse(task.startedAt);
    if (Number.isFinite(duration) && duration >= 0) {
      const seconds = Math.floor(duration / 1000);
      lines.push(`耗时：${Math.floor(seconds / 60)}m ${seconds % 60}s`);
    }
  }
  if (task.exitCode != null) lines.push(`退出码：${task.exitCode}`);
  // Short host session id helps locate the run in the host UI; it is not a
  // command handle and is never used by /dsh send.
  const sessionId = task.metadata?.externalSessionId;
  if (task.source === 'deepseek-harness' && typeof sessionId === 'string') {
    const distinct = sessionId.replace(/^session-/, '');
    if (distinct.length > 8) lines.push(`宿主会话：${distinct.slice(0, 8)}…`);
  }
  if (!completed) lines.push(task.status === 'cancelled'
    ? '建议：如仍需执行，请重新发起。'
    : '建议：在对应 Agent 会话中查看详情后重试。');
  return lines.join('\n');
}

const DELEGATED_TASK_PREFIX = 'dsh-control-';
export const delegatedGenerationTaskId = requestId => `${DELEGATED_TASK_PREFIX}${requestId}`;
const COMMAND_HINTS = Object.freeze({
  codex: '继续任务：/codex send <上一条 ID> <指令>\n查看任务：/codex status <上一条 ID>\n最近任务：/codex list',
  'deepseek-harness': '继续任务：/dsh send <上一条 ID> <指令>\n查看任务：/dsh status <上一条 ID>\n最近任务：/dsh list'
});
const sameProjectPath = (a, b) => typeof a === 'string' && typeof b === 'string'
  && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

// Hints are only useful while the owning controller is still enabled and the
// task's project remains allowed; otherwise the message would teach a command
// that is guaranteed to fail.
export function controllerHintsAllowed(record, config = {}) {
  const cwd = record?.control?.cwd;
  if (typeof cwd !== 'string') return false;
  const control = config.externalAgentControl || {};
  if (!Object.values(control.projects || {}).some(value => sameProjectPath(value, cwd))) return false;
  if (record.task?.source === 'codex') return control.enabled === true;
  if (record.task?.source === 'deepseek-harness') return config.externalAgentDsh?.enabled === true;
  return false;
}

// Composition rules: controlled tasks deliver the brief (when wanted), one
// plain-text Task ID and optional command hints; observed tasks keep the single
// brief; delegated generation is excluded before this runs.
export function buildTaskNotification(record, { organizedBody = null, includeBrief = true, hints = false } = {}) {
  const task = record?.task || {};
  const parts = [];
  if (includeBrief) parts.push(formatTaskNotification(task, organizedBody));
  if (isControlledRecord(record)) {
    if (typeof task.taskId === 'string' && task.taskId) parts.push(task.taskId);
    if (hints && COMMAND_HINTS[task.source]) parts.push(COMMAND_HINTS[task.source]);
  }
  return parts;
}

export function queryLabel(value, fallback = '未记录') {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  // Metadata labels can still contain private paths or credentials. Hide the
  // whole suspicious label rather than rendering arbitrary external text.
  if (/(?:[a-z]:[\\/]|\\\\|(?:^|[\s:])\/)|\b(?:Bearer|sk-|token|secret|password|cookie|authorization|api[_-]?key|credential)/i.test(value)) return '[标签已隐藏]';
  return Array.from(value.toWellFormed().replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ').trim()).slice(0, 64).join('') || fallback;
}

export function queryApprovalSummary(requests) {
  // Saved-field counts only, never a current capability or an execution verdict.
  // Match the existing v2 request limit without exposing raw request objects.
  const limit = 16;
  const states = { pending: 0, claimed: 0, decided: 0, invalidated: 0, resolved: 0, unknown: 0 };
  const responses = { notSent: 0, writtenUnconfirmed: 0, outcomeUnknown: 0, serverResolved: 0, itemCompleted: 0, unrecorded: 0 };
  for (const request of requests.slice(0, limit)) {
    const value = request && typeof request === 'object' && !Array.isArray(request) ? request : {};
    switch (value.state) {
      case 'pending': states.pending++; break;
      case 'claimed': states.claimed++; break;
      case 'approved': case 'rejected': states.decided++; break;
      case 'expired': case 'orphaned': states.invalidated++; break;
      case 'resolved': states.resolved++; break;
      default: states.unknown++;
    }
    switch (value.responseOutcome) {
      case 'not-sent': responses.notSent++; break;
      case 'written-unconfirmed': responses.writtenUnconfirmed++; break;
      case 'unknown': responses.outcomeUnknown++; break;
      case 'server-resolved': responses.serverResolved++; break;
      case 'item-completed': responses.itemCompleted++; break;
      default: responses.unrecorded++;
    }
  }
  return { recorded: Math.min(requests.length, limit), limited: requests.length > limit, states, responses };
}

export function queryConsistency(task, version) {
  // Only a local saved-record check, not a reducer or a native execution verdict.
  if (version !== 2) return { state: 'unknown', observations: ['record-version-unclassified'] };
  const observations = [];
  const taskTerminal = isTerminalTaskStatus(task.status), executionTerminal = isTerminalExecutionState(task.execution);
  if ([task.status, task.execution, task.connection, task.notification].includes('unknown')) observations.push('state-evidence-incomplete');
  // apply() commits these two terminal values together; no Requests writer sets a different terminal value.
  const conflict = taskTerminal && executionTerminal && task.status !== task.execution;
  if (conflict) observations.push('task-terminal-execution-terminal-mismatch');
  if (taskTerminal && ['starting', 'running', 'interrupt_requested', 'outcome_unknown'].includes(task.execution)) observations.push('task-terminal-execution-nonterminal');
  if (task.status === 'started' && executionTerminal) observations.push('started-task-execution-terminal');
  if (taskTerminal && task.observation.resultSummary !== 'recorded') observations.push('terminal-task-result-evidence-missing');
  if (executionTerminal && task.observation.lastItemStatus === 'inProgress') observations.push('terminal-execution-last-item-in-progress');
  if (taskTerminal && task.observation.turnTerminal === 'unknown') observations.push('terminal-task-turn-evidence-missing');
  const approvals = task.approvalSummary;
  if (approvals && (approvals.limited || approvals.states.unknown > 0 || approvals.responses.unrecorded > 0)) observations.push('approval-summary-evidence-incomplete');
  // No global "consistent" verdict: a narrow passing check cannot prove completeness.
  return { state: conflict ? 'inconsistent' : 'unknown', observations: observations.slice(0, 8) };
}

// Saved attempt facts only: a bounded count, bounded reason codes and timestamps.
// Raw sender errors, paths, payloads and credentials are never stored or projected.
export function queryNotificationDetail(value, time) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  if (!Number.isSafeInteger(value.attempts) || value.attempts < 0 || value.attempts > 16) return undefined;
  const detail = { attempts: value.attempts };
  const lastAttemptAt = value.attempts > 0 ? time(value.lastAttemptAt) : undefined;
  if (lastAttemptAt) detail.lastAttemptAt = lastAttemptAt;
  const outcomeAt = time(value.outcomeAt);
  if (outcomeAt) detail.outcomeAt = outcomeAt;
  if (isNotificationFailureKind(value.failureKind)) detail.failureKind = value.failureKind;
  return detail;
}

// Manual recovery keeps only bounded, sanitized attempt entries. Invalid entries
// are dropped instead of promoted, so a damaged record cannot invent delivery.
export function normalizeRecovery(value) {
  const entries = Array.isArray(value?.entries) ? value.entries : [];
  const clean = [];
  for (const raw of entries.slice(-NOTIFICATION_RECOVERY_LIMIT)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    if (!isNotificationRecoveryOutcome(raw.outcome)) continue;
    let at; try { at = timestamp(raw.at, 'at'); } catch { continue; }
    clean.push({ at, outcome: raw.outcome,
      ...((raw.outcome === 'failed' || raw.outcome === 'unknown') && isNotificationFailureKind(raw.failureKind)
        ? { failureKind: raw.failureKind } : {}) });
  }
  return { entries: clean };
}

export function queryRecovery(value) {
  const { entries } = normalizeRecovery(value);
  return entries.length ? { entries } : undefined;
}

export function recordIdentityOk(task, identity) {
  if (!task || typeof task.taskId !== 'string' || !taskIdPattern.test(task.taskId)
    || !isTaskSource(task.source)) return false;
  // JSON 后端：文件名必须是 sha256(taskId).json；SQLite 后端：主键即业务 taskId。
  if (identity?.fileName !== undefined) {
    return identity.fileName === `${createHash('sha256').update(task.taskId).digest('hex')}.json`;
  }
  if (identity?.key !== undefined) return identity.key === task.taskId;
  return false;
}

export function queryTask(record, sourceIdentity, canReadTask, includeResult) {
  const task = record?.task;
  if (!recordIdentityOk(task, sourceIdentity)) return null;
  const identity = { taskId: task.taskId,
    requesterQQ: typeof task.requesterQQ === 'string' && isQqIdString(task.requesterQQ) ? task.requesterQQ : undefined };
  // Caller-owned policy sees identity only, before labels, result access or
  // projection. TaskBridge has no Owner/user role knowledge.
  if (canReadTask(identity) !== true) return false;
  const control = record.version === 2 && record.control && typeof record.control === 'object' && !Array.isArray(record.control)
    ? record.control : {};
  const requests = Array.isArray(control.requests) ? control.requests : null;
  const protocol = record.version === 2
    ? (control.protocol === 'dsh-acp' ? 'dsh-acp' : 'codex-app-server') : undefined;
  const time = value => { try { return timestamp(value, 'time'); } catch { return undefined; } };
  const project = typeof task.project === 'string' ? task.project.split(/[\\/]/).filter(Boolean).at(-1) : undefined;
  const reason = record.task.metadata?.externalReasonKind;
  let result, resultRecord = 'unrecorded';
  if (includeResult && task.resultSummary !== undefined) {
    try {
      const saved = resultSummary(task.resultSummary);
      resultRecord = saved ? 'recorded' : 'unrecorded';
      if (task.status === 'completed' || record.version === 2) result = saved;
    } catch { resultRecord = 'unknown'; } // Invalid content is never echoed.
  }
  const notification = normalizeNotificationState(record.notification);
  // Attempt evidence only explains a claimed or resolved notification and stays
  // detail-only, like approvalSummary. Older records remain readable unchanged.
  const notificationDetail = includeResult && ['sent', 'uncertain'].includes(notification)
    ? queryNotificationDetail(record.notificationDetail, time) : undefined;
  const notificationRecovery = includeResult ? queryRecovery(record.notificationRecovery) : undefined;
  // Explicit projection: never return the raw record, error,
  // free-form metadata, Owner QQ, or native payload to the command layer.
  const projected = { ...identity, source: task.source, status: normalizeTaskStatus(task.status),
    ...(record.version === 2 ? { execution: normalizeExecutionState(control.execution),
      connection: normalizeConnectionState(control.connection),
      attention: requests ? requests.filter(r => r?.state === 'pending').length : 'unknown',
      ...(protocol ? { protocol } : {}),
      ...(task.source === 'deepseek-harness' && taskIdPattern.test(control.threadId)
        ? { session: control.threadId } : {}),
      ...(includeResult && requests ? { approvalSummary: queryApprovalSummary(requests) } : {}) } : {}),
    ...(includeResult ? { observation: {
      source: 'local-record', executionStarted: 'unknown', resultProduced: 'unknown', resultSummary: resultRecord,
      lastItemStatus: ['completed', 'failed', 'declined', 'inProgress'].includes(control.lastItem?.status) ? control.lastItem.status : 'unknown',
      turnTerminal: 'unknown',
      notification: { sendIntent: notification === 'attempting' ? 'recorded' : 'unknown',
        attempt: 'unknown', sender: 'unknown', deduped: 'unknown', delivery: 'unknown', read: 'unknown' }
    } } : {}),
    ...(result ? { resultSummary: result } : {}),
    title: queryLabel(task.title), project: queryLabel(project), timestamp: time(task.timestamp),
    startedAt: time(task.startedAt), finishedAt: time(task.finishedAt),
    reason: ['completed', 'error', 'blocked', 'max-tokens', 'max-turn-requests', 'refusal', 'aborted', 'unknown'].includes(reason) ? reason : undefined,
    ...(notificationDetail ? { notificationDetail } : {}),
    ...(notificationRecovery ? { notificationRecovery } : {}),
    notification };
  if (includeResult) projected.consistency = queryConsistency(projected, record.version);
  return projected;
}

// Original notification evidence counts as "explicitly not sent" only when the
// saved detail is structurally valid and names a pre-send/owner/explicit rejection.
export function notifiedWithoutSendEvidence(detail) {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return false;
  if (!Number.isSafeInteger(detail.attempts) || detail.attempts < 0 || detail.attempts > 16) return false;
  if (!clearNotSentKinds.has(detail.failureKind)) return false;
  if (detail.failureKind === 'owner-unavailable' || detail.failureKind === 'owner-changed') return detail.attempts === 0;
  return true;
}

// Damaged/unparseable recovery entries are dropped from the projection, but the
// presence of dropped evidence must never look like a clean history.
export function recoveryEvidenceDamaged(value) {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'object' || Array.isArray(value)) return true;
  if (!Array.isArray(value.entries)) return Object.keys(value).length > 0;
  if (value.entries.length > NOTIFICATION_RECOVERY_LIMIT) return true;
  for (const raw of value.entries) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !isNotificationRecoveryOutcome(raw.outcome)) return true;
    try { timestamp(raw.at, 'at'); } catch { return true; }
  }
  return false;
}

export { clearFailedRecoveryKinds };

// Pure task lifecycle core: status, execution, connection and attention
// vocabularies, predicates, query normalization and apply() transition rules.
// No imports: no QQ, Electron, config, storage, external agents or network.

export const TASK_STATUSES = Object.freeze(['started', 'completed', 'failed', 'cancelled']);
export const TERMINAL_TASK_STATUSES = Object.freeze(['completed', 'failed', 'cancelled']);
export const TASK_EXECUTION_STATES = Object.freeze([
  'starting', 'running', 'interrupt_requested', 'completed', 'failed', 'cancelled', 'outcome_unknown',
]);
export const TASK_CONNECTION_STATES = Object.freeze(['connected', 'disconnected', 'reconciling']);
export const TASK_ATTENTION_STATES = Object.freeze([
  'pending', 'claimed', 'approved', 'rejected', 'expired', 'resolved', 'orphaned',
]);
export const DELEGATED_GENERATION = 'delegated-generation';
const CONTROL_TASK = /^(codex|dsh)-control-/;

// A persisted v2 controlled task that owns its own notification path. Delegated
// generation records share the store but are excluded from normal notifications.
export function isControlledRecord(record) {
  return !!record && record.version === 2 && !!record.control
    && record.deliveryMode !== DELEGATED_GENERATION
    && CONTROL_TASK.test(record.task?.taskId || '');
}

const TASK_STATUS_SET = new Set(TASK_STATUSES);
const TERMINAL_TASK_STATUS_SET = new Set(TERMINAL_TASK_STATUSES);
const EXECUTION_STATE_SET = new Set(TASK_EXECUTION_STATES);
// Terminal execution values mirror terminal task statuses; outcome_unknown is
// explicitly non-terminal.
const TERMINAL_EXECUTION_STATE_SET = new Set(
  TASK_EXECUTION_STATES.filter(state => TERMINAL_TASK_STATUS_SET.has(state)));
const CONNECTION_STATE_SET = new Set(TASK_CONNECTION_STATES);
const ATTENTION_STATE_SET = new Set(TASK_ATTENTION_STATES);

export function isTaskStatus(value) { return TASK_STATUS_SET.has(value); }
export function isTerminalTaskStatus(value) { return TERMINAL_TASK_STATUS_SET.has(value); }
export function isExecutionState(value) { return EXECUTION_STATE_SET.has(value); }
export function isTerminalExecutionState(value) { return TERMINAL_EXECUTION_STATE_SET.has(value); }
export function isConnectionState(value) { return CONNECTION_STATE_SET.has(value); }
export function isAttentionState(value) { return ATTENTION_STATE_SET.has(value); }

export function normalizeTaskStatus(value) { return isTaskStatus(value) ? value : 'unknown'; }
export function normalizeExecutionState(value) { return isExecutionState(value) ? value : 'unknown'; }
export function normalizeConnectionState(value) { return isConnectionState(value) ? value : 'unknown'; }
export function normalizeAttentionState(value) { return isAttentionState(value) ? value : 'unknown'; }

// Mirror TaskBridge.apply() decisions:
//   - controlled records accept only native-controlled events;
//   - source/title form the immutable task identity;
//   - requesterQQ binds on first observation and cannot be reassigned;
//   - repeated status or any late `started` is an idempotent duplicate;
//   - no transition out of a terminal task status.
export function decideTaskTransition(previous, event, { controlled = false } = {}) {
  if (!previous) return { action: 'accept' };
  if (previous.control && !controlled) {
    return { action: 'conflict', status: 409, message: 'Controlled task requires native event authority' };
  }
  if (previous.task.source !== event.source || previous.task.title !== event.title) {
    return { action: 'conflict', status: 409, message: 'Task identity conflict' };
  }
  if (event.requesterQQ !== undefined && event.requesterQQ !== previous.task.requesterQQ) {
    return { action: 'conflict', status: 409, message: 'Task requester conflict' };
  }
  if (previous.task.status === event.status || event.status === 'started') {
    return { action: 'duplicate', status: previous.task.status };
  }
  if (previous.task.status !== 'started') {
    return { action: 'conflict', status: 409, message: 'Task already terminal' };
  }
  return { action: 'accept' };
}

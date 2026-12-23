// Public task rules entry (`amadeus-runtime/tasks/rules`).
//
// Thin aggregation of the formal pure task modules: source vocabulary, task
// event validation/redaction, lifecycle state vocabulary and transition
// decisions, notification text composition and eligibility, bounded query
// projection and pure query policy. No TaskBridge host, storage, config,
// network, platform sender or external agent process is loaded.

export {
  TASK_SOURCES,
  TASK_SOURCE_IDS,
  CONTROLLED_SOURCE_IDS,
  DEFAULT_NOTIFICATION_SOURCES,
  isTaskSource,
  isControlledSource,
  sourceLabel,
  stripSourceTaskIdPrefix,
  stripSourceTitle,
  resolveQuerySource
} from './task-sources.js';

export {
  TASK_STATUSES,
  TERMINAL_TASK_STATUSES,
  TASK_EXECUTION_STATES,
  TASK_CONNECTION_STATES,
  TASK_ATTENTION_STATES,
  isTaskStatus,
  isTerminalTaskStatus,
  isExecutionState,
  isTerminalExecutionState,
  isControlledRecord,
  normalizeTaskStatus,
  normalizeExecutionState,
  decideTaskTransition
} from './task-state.js';

export {
  TASK_EVENT_LIMIT,
  RESULT_SUMMARY_LIMIT,
  RESULT_PREVIEW_LIMIT,
  bridgeError,
  validateTaskEvent,
  formatTaskNotification,
  buildTaskNotification,
  queryTask,
  normalizeRecovery,
  notifiedWithoutSendEvidence,
  recoveryEvidenceDamaged
} from './task-event-rules.js';

export {
  DEFAULT_NOTIFICATION_POLICY,
  notificationPermitted,
  notificationContentWanted,
  notificationAllowed,
  validateNotificationSettings
} from './notification-settings.js';

export {
  NOTIFICATION_STATES,
  isNotificationState,
  normalizeNotificationState,
  isNotificationFailureKind,
  classifyNotificationOutcome
} from './notification-delivery.js';

export { createQueryPolicy } from './access-policy.js';

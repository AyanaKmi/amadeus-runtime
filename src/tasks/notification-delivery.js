// Task notification delivery decisions and Sender-result classification.
// DeliveryOutcome translation stays in the single authoritative delivery-result module;
// this module only maps it to bounded task notification states and failure kinds.
import { outcomeFromError, isConfirmed, trustedDeliveryOutcome } from '../capabilities/delivery/outcome.js';
import { notificationPermitted, notificationContentWanted } from './notification-settings.js';
import { DELEGATED_GENERATION, isControlledRecord, isTerminalTaskStatus } from './task-state.js';

export const NOTIFICATION_STATES = Object.freeze({
  notRequired: 'not-required',
  attempting: 'attempting',
  sent: 'sent',
  uncertain: 'uncertain',
});
const notificationStateValues = new Set(Object.values(NOTIFICATION_STATES));

export const NOTIFICATION_FAILURE_KINDS = Object.freeze([
  'owner-unavailable', 'owner-changed', 'send-error', 'send-partial', 'send-unknown', 'send-rejected',
]);
const notificationFailureKindValues = new Set(NOTIFICATION_FAILURE_KINDS);

export const NOTIFICATION_RECOVERY_OUTCOMES = Object.freeze(['sent', 'partial', 'failed', 'unknown', 'pending']);
const notificationRecoveryOutcomeValues = new Set(NOTIFICATION_RECOVERY_OUTCOMES);

export function isNotificationState(value) {
  return notificationStateValues.has(value);
}

// Projection behavior: invalid/missing persisted notification state stays 'unknown'.
export function normalizeNotificationState(value) {
  return isNotificationState(value) ? value : 'unknown';
}

export function isNotificationFailureKind(value) {
  return notificationFailureKindValues.has(value);
}

export function isNotificationRecoveryOutcome(value) {
  return notificationRecoveryOutcomeValues.has(value);
}

function hasBatchResultEvidence(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  const sent = Array.isArray(result.sent) ? result.sent : [];
  const failed = Array.isArray(result.failed) ? result.failed : [];
  return sent.length > 0 || failed.length > 0;
}

// A missing/empty Sender return is never evidence of success; ask the
// authoritative error mapper for an unknown outcome instead of upgrading it.
function missingSenderResult() {
  return { outcome: outcomeFromError(new Error('Sender returned no structured delivery result')), threw: false };
}

// Prefer the structured Sender entry point, but tolerate Senders that only
// implement the legacy { sent, failed } / throw interface. All result -> state
// translation stays in the single authoritative delivery-result module.
export async function sendNotificationBatch(sender, chatKey, messages, options) {
  if (typeof sender?.sendTextBatchWithOutcome === 'function') {
    try {
      const result = await sender.sendTextBatchWithOutcome(chatKey, messages, options);
      if (!result || typeof result !== 'object' || Array.isArray(result)) return missingSenderResult();
      if (result.state === undefined && !hasBatchResultEvidence(result)) return missingSenderResult();
      // 统一边界：规范结果校验计数/矛盾；旧形状归一化；畸形 {state:'sent'} 降级为 unknown。
      return { outcome: trustedDeliveryOutcome(result), threw: false };
    } catch (error) {
      return { outcome: outcomeFromError(error), threw: true };
    }
  }
  try {
    const result = await sender.sendTextBatch(chatKey, messages, options);
    if (!hasBatchResultEvidence(result)) return missingSenderResult();
    return { outcome: trustedDeliveryOutcome(result), threw: false };
  } catch (error) {
    return { outcome: outcomeFromError(error), threw: true };
  }
}

function notificationFailureKind(outcome, threw) {
  if (outcome?.state === 'partial') return 'send-partial';
  if (outcome?.state === 'failed') return 'send-rejected';
  // `unknown`, legacy dedupe (not a new confirmed send) and absent evidence are
  // all uncertain. Only a thrown generic error keeps the historical send-error label.
  if (threw && outcome?.state === 'unknown') return 'send-error';
  return 'send-unknown';
}

// Original task notification attempt projection: only a fully confirmed Sender
// result is 'sent'; everything else is 'uncertain' with a bounded failure kind.
export function classifyNotificationOutcome(outcome, threw = false) {
  if (isConfirmed(outcome)) return { notification: NOTIFICATION_STATES.sent };
  return { notification: NOTIFICATION_STATES.uncertain, failureKind: notificationFailureKind(outcome, threw) };
}

// Manual recovery attempt projection. `partial` is a Sender result, not a
// delivery verdict; unknown/ambiguous results stay 'unknown', never 'sent'.
export function classifyRecoveryOutcome(outcome, threw = false) {
  if (isConfirmed(outcome)) return { outcome: 'sent' };
  if (outcome?.state === 'partial') return { outcome: 'partial' };
  if (outcome?.state === 'failed') return { outcome: 'failed', failureKind: 'send-rejected' };
  return { outcome: 'unknown', failureKind: threw ? 'send-error' : 'send-unknown' };
}

// Replicates TaskBridge.apply's notify gate. Observed cancellations stay silent;
// controlled cancellations are useful. A controlled task always delivers its
// Task ID part, so the result-length/content gate only decides whether the brief
// is included, not whether the notification is sent.
export function decideTaskNotification({ task, record, controlled = false, delegated = false, policy } = {}) {
  const subject = task || record?.task || {};
  const controlledTask = controlled === true || isControlledRecord(record);
  const delegatedTask = delegated === true || record?.deliveryMode === DELEGATED_GENERATION;
  const statusEligible = isTerminalTaskStatus(subject.status)
    && (subject.status !== 'cancelled' || controlledTask);
  const notify = !delegatedTask && statusEligible && notificationPermitted(subject, policy)
    && (controlledTask || notificationContentWanted(subject, policy));
  return { notify, statusEligible, controlled: controlledTask, delegated: delegatedTask };
}

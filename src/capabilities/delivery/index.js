// Public delivery rules entry (`amadeus-runtime/delivery`).
//
// Thin aggregation of the formal platform-neutral delivery facts/rules:
// outcome normalization, attempt disposition, artifact classification, ledger
// read-only projections and run-level fact aggregation. Pure functions and
// constants only: no storage, sender, network, platform code or global state.

export {
  DELIVERY_OUTCOME_STATES,
  CONFIRMED_DELIVERY_PART_STATUSES,
  normalizeDeliveryState,
  isConfirmedDeliveryPartStatus,
  normalizePartDeliveryState,
  deliveryStateFromVisualPayload,
  collectVisualDeliveryParts,
  classifyPendingDeliveryItem
} from './states.js';

export {
  ACTIVE_DELIVERY_ITEM_STATUSES,
  TERMINAL_DELIVERY_ITEM_STATUSES,
  isActiveDeliveryItemStatus,
  isTerminalDeliveryItemStatus,
  deliveryAttemptDisposition
} from './attempt-contract.js';

export {
  DELIVERY_UNCERTAIN_ERROR,
  RECEIPT_FAILED_ERROR,
  UNCERTAIN_ARTIFACT_ERRORS,
  artifactDeliveryState,
  classifyArtifactDeliveryResult
} from './artifact-result.js';

export {
  normalizeSendBatchResult,
  validateDeliveryOutcome,
  isTrustedOutcome,
  trustedDeliveryOutcome,
  outcomeFromError,
  sendTextWithTrustedOutcome,
  isConfirmed,
  isDedupeConfirmed,
  isKnownOutcome,
  confirmedPartCountOf,
  isRetryableFailure,
  describeOutcome
} from './outcome.js';

export {
  summarizeDeliveryFacts,
  deliveryFinishReason,
  terminalDeliveryStatus,
  deliveryOutcomeProjection
} from './facts.js';

export {
  isLedgerStatusResolvedDelivered,
  isLedgerStatusUnresolved,
  ledgerStatusBucket,
  isLedgerItemNewlyDelivered,
  summarizeLedgerOperations
} from './ledger-view.js';

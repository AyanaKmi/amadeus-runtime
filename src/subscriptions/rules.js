// Public subscription rules entry (`amadeus-runtime/subscriptions/rules`).
//
// Thin aggregation of the formal pure rule modules: display-time change
// suppression, event detection/classification, rule scoring and processing
// modes, notification eligibility, source health, deterministic schedule and
// scheduler planning, access and visibility decisions. No SQLite, network,
// platform account, real sender or full subscription engine is loaded or
// executed here.

export {
  splitDisplayTimePrefix,
  semanticTextOf
} from './text-normalize.js';

export {
  evaluateChange,
  dedupeKey,
  isTimeOnlyChange
} from './detect.js';

export {
  EVENT_CLASS,
  classifyEvent,
  isStructural
} from './classify.js';

export {
  evaluateRules,
  normalizeProcessing,
  processingOf,
  modelModeOf
} from './processing.js';

export {
  decideEligibility,
  resolveModelMode,
  decisionRecord
} from './eligibility.js';

export {
  SOURCE_HEALTH,
  sourceHealthOf,
  deriveHealth
} from './health.js';

export {
  MAX_INTERVAL,
  baselineInterval,
  intervalFor,
  nextAt
} from './schedule-policy.js';

export {
  canStart,
  nextDelayMs,
  scanDue,
  startupSpread,
  sourceHosts
} from './scheduler-plan.js';

export {
  parseClock,
  inWindow
} from './time-plan.js';

export {
  ACCESS_CODE,
  normalizeGroupMemberRole,
  subscriptionRole,
  decideAccess
} from './access.js';

export {
  VISIBILITY_CODE,
  decideVisibility
} from './visibility.js';

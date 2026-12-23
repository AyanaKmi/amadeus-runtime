// Declared budgets per migrated purpose. The literals live in models/output-budget.js
// so the ModelTask profiles and the legacy request builders cannot drift apart.
import { PURPOSE_OUTPUT_LIMITS } from '../../models/output-budget.js';

// 与传输层共用同一个硬顶，避免预算预检与响应读取两处漂移。
export { MAX_RESPONSE_BYTES_CEILING } from '../../models/output-budget.js';

export const BUDGET_PROFILES = PURPOSE_OUTPUT_LIMITS;

export function budgetProfileFor(purposeId) {
  return BUDGET_PROFILES[purposeId] || null;
}

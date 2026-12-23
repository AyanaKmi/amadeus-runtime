// Budget resolution: intent > purpose profile > DeepSeek output floor, with an explicit
// response-byte precheck so a 20K-token call is never silently capped at 64 KiB.
import { withDeepSeekOutputFloor, responseByteBudget } from '../../models/output-budget.js';
import { budgetProfileFor } from './budget-profiles.js';

const positive = value => Number.isSafeInteger(value) && value > 0 ? value : null;

export function resolveBudget({ purposeId, model, budgetIntent = {}, profile = null } = {}) {
  const base = profile || budgetProfileFor(purposeId);
  if (!base) throw Object.assign(Error('MODEL_TASK_UNREGISTERED'), { code: 'MODEL_TASK_UNREGISTERED', phase: 'request' });
  const intentTokens = positive(budgetIntent?.maxTokens);
  const intentBytes = positive(budgetIntent?.maxResponseBytes);
  const declaredMaxTokens = intentTokens ?? base.maxTokens;
  const declaredMaxResponseBytes = intentBytes ?? base.maxResponseBytes;
  const sources = [intentTokens ? 'domain-intent' : 'task-profile', intentBytes ? 'domain-response-intent' : 'purpose-response-profile'];
  const effectiveMaxTokens = withDeepSeekOutputFloor(model, declaredMaxTokens);
  if (effectiveMaxTokens !== declaredMaxTokens) sources.push('deepseek-floor');
  const warnings = [];
  // Shared response-byte authority (models/output-budget.js): one formula for
  // 4 bytes/token and the 256 KiB ceiling, also used by the transport layer.
  const byteBudget = responseByteBudget(effectiveMaxTokens, declaredMaxResponseBytes);
  if (byteBudget.exceedsCeiling) {
    throw Object.assign(Error('budget/response-cap'), { code: 'budget/response-cap', phase: 'request' });
  }
  if (byteBudget.raised) warnings.push('response-cap-raised');
  const effectiveMaxResponseBytes = byteBudget.effective;
  return {
    declared: { maxTokens: declaredMaxTokens, maxResponseBytes: declaredMaxResponseBytes },
    effective: { maxTokens: effectiveMaxTokens, maxResponseBytes: effectiveMaxResponseBytes },
    sources, warnings
  };
}

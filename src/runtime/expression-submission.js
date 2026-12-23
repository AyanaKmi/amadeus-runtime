import { AsyncLocalStorage } from 'node:async_hooks';

const current = new AsyncLocalStorage();
export const expressionSubmission = () => current.getStore();
export const withExpressionSubmission = (scope, send) => current.run(scope, send);

export function expressionSubmissionDenied(eligibilitySource) {
  return Object.assign(Error('本轮专属表达设置资格已失效'),
    { code: 'PRIVACY_CHANGED', deliveryPhase: 'pre-send', retryable: false, ...(eligibilitySource && { eligibilitySource }) });
}

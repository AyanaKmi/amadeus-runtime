// Bounded Run fields for the execution binding. References only: never prompt text,
// inputs, provider bodies or keys.
export function boundEventFields(task, prompt) {
  return {
    callSiteId: task.callSite,
    domain: task.domain,
    operation: task.operation,
    adapter: task.adapter,
    promptKey: prompt.snapshot.key,
    promptSource: prompt.snapshot.source,
    promptVersion: prompt.snapshot.version,
    promptFingerprint: prompt.snapshot.fingerprint
  };
}

export function budgetEventFields(budget) {
  return {
    declaredMaxTokens: budget.declared.maxTokens,
    declaredMaxResponseBytes: budget.declared.maxResponseBytes,
    effectiveMaxTokens: budget.effective.maxTokens,
    maxResponseBytes: budget.effective.maxResponseBytes,
    budgetSources: budget.sources,
    warnings: budget.warnings
  };
}

import { REASON_CATEGORIES } from '../../diagnostics/reason-registry.js';

export const RUN_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const SESSION_ID = /^[a-zA-Z0-9_-]{1,100}$/;
export const LIMITS = Object.freeze({ eventBytes: 8192, queueRecords: 256, queueBytes: 1048576,
  runRecords: 2000, fileBytes: 4 * 1048576, directoryBytes: 128 * 1048576,
  files: 1024, retentionMs: 7 * 86400000, describeChars: 262144 });
const events = new Set(['run.started', 'run.finished', 'projection.source', 'projection.prepared', 'projection.failed',
  'projection.started', 'projection.finished', 'prompt.budget', 'prompt.deduplication', 'prompt.contribution', 'connection.observed', 'model.transform', 'memory.authorization',
  'projection.record',
  'model.request.bound', 'model.call.started', 'model.call.finished', 'model.attempt.started', 'model.attempt.finished', 'model.response',
  'tool.started', 'tool.finished', 'tool.disposition', 'tool.result',
  'vision.assembly',
  'vision.task', 'vision.invocation', 'vision.result', 'vision.chat-turn',
  'delivery.decision', 'delivery.queued', 'delivery.part', 'delivery.finished']);
const strings = new Set(['callId', 'attemptId', 'toolExecutionId', 'deliveryId', 'partId', 'projectionId', 'previousRunId',
  'requestId', 'assemblyId', 'initialAssemblyId', 'phase', 'configRevision', 'layerRevision', 'promptVersion', 'promptSnapshotId',
  'configRevisionMissingReason', 'promptVersionMissingReason', 'estimateSource', 'temperatureSource', 'timeoutSource',
  'outputLimitSource', 'configurationSource', 'modelBindingRevision', 'modelBindingConfigRevision', 'modelBindingMissingReason', 'modelBindingId',
  'thinkingStatus', 'thinkingEffort', 'thinkingSource', 'thinkingWireMode', 'toolChoiceMode', 'usageSource',
  'purposeId', 'clientType', 'attemptKind',
  'purpose', 'outcome', 'reasonCode', 'model', 'responseModel', 'tool', 'origin', 'anchorMode', 'sourceKind', 'personaSource',
  'credentialSource', 'bindingRef', 'bindingReason',
  'corpusLevel', 'corpusCandidates', 'corpusDecision', 'corpusBasis', 'moduleId', 'capabilityId', 'configOwner', 'ownerRevision',
  'ownerRevisionMissingReason', 'toolCallId', 'toolResultId', 'continuationOfRequestId', 'deliveryMode',
  'deliverySource', 'receiptState', 'providerId', 'contributionId', 'segmentId', 'layerId', 'snapshotId',
  'templateMode', 'templateScene', 'templateSelection', 'templateRevision', 'budgetStrategy', 'transformId',
  'transformScope', 'priorDecision', 'priorReasonCode', 'messageLineage', 'inputAttemptId',
  'retainedSegmentId', 'omittedSegmentId', 'deliveryKind', 'dataVersion',
  'visionAssemblyId', 'visionRequestId', 'visionAssetId', 'coverageScope',
  'visionTaskId', 'visionInvocationId', 'visionGroupId', 'visionTaskType', 'visionOutputMode', 'visionCapability',
  'route', 'imageOutcome', 'verification', 'corpusOutcome',
  'trust', 'roleStatus', 'roleReasonCode', 'stateStatus', 'personaStatus', 'crossChatStatus', 'relationshipStatus',
  'parentRunId', 'traceId', 'promptKey', 'promptSource', 'promptFingerprint', 'providerCode', 'failureCode', 'failurePhase',
  'callSiteId', 'domain', 'operation', 'adapter']);
const counts = new Set(['durationMs', 'status', 'part', 'count', 'round', 'messageCount', 'toolCount', 'maxTokens', 'corpusRateBp', 'attemptIndex', 'candidateIndex', 'retryIndex',
  'effectiveMaxTokens', 'maxResponseBytes', 'outputRefCount', 'declaredMaxTokens', 'declaredMaxResponseBytes', 'responseBytes',
  'projectionSelectedCount', 'projectionOmittedCount']);
for (const key of ['estimatedInputTokens', 'estimatedToolSchemaTokens', 'estimatedTextAndSchemaTokens', 'unestimatedInputParts',
  'hardInputTokens', 'hardBudgetHistoryDropped',
  'timeoutMs', 'maxCompletionTokens']) counts.add(key);
// W2 精确来源映射：段落区间与装配消息长度都是无内容整数，只用于把文本定位回段落。
for (const key of ['segmentStart', 'segmentEnd', 'systemChars', 'userChars']) counts.add(key);
for (const key of ['providerVersion', 'dataRevision', 'messageIndex', 'inputMessageIndex', 'order', 'inputTokens', 'historyTokens', 'historyDropped',
  'historyBudgetOmitted', 'historyCountOmitted', 'memoryTokens', 'onDemandTokens']) counts.add(key);
for (const key of ['toolCallIndex', 'originalBytes', 'modelBytes', 'mediaCount', 'filteredPartCount', 'inputToolResultCount',
  'confirmedPartCount', 'dedupedPartCount', 'unconfirmedPartCount', 'omittedCount']) counts.add(key);
// V0 视觉输入观测：只投影计数与枚举，不投影图片内容、URL 或 base64。
for (const key of ['mediaPartCount', 'imagePartCount', 'videoPartCount', 'uniqueMediaRefs', 'repeatedMediaParts', 'imageTokens']) counts.add(key);
// V2-A：装配 Trace 只投影计数与覆盖几何，不投影图片内容、区域字节或路径。
for (const key of ['plannedRegionCount', 'includedRegionCount', 'coveredByGlobalCount', 'omittedRegionCount',
  'totalBytes', 'maxImageParts', 'maxTotalBytes', 'coverageRatioBp']) counts.add(key);
// V2：执行链路只投影计数与用量，正文/图片/路径一律不进 Trace。
for (const key of ['imageCount', 'groupCount', 'callIndex', 'latencyMs', 'usageTokens', 'maxVisionCalls',
  'omittedInputCount', 'costAmountBp']) counts.add(key);
for (const key of ['selectMs', 'downloadMs', 'cropMs', 'recognitionMs', 'corpusMs', 'corpusHits', 'transportMs',
  'runnerToFirstReplyMs', 'ingressToFirstReplyMs', 'modelCalls', 'physicalAttempts', 'mediaMeasuredAttempts',
  'repeatMeasuredAttempts', 'imageAttempts', 'submittedImageParts', 'repeatedAcrossAttempts', 'deliveryCount', 'deliveryUnknownCount']) counts.add(key);
const visionEnums = new Set(['mediaPartSource', 'tokenEstimateSource', 'tokenEstimateConfidence', 'visionInputCaptured', 'visionTransformCount']);
const visionEnumsAllowed = new Set(['request-messages', 'none', 'pricing-capped', 'pricing-pixel-size-unknown', 'pricing-unknown',
  'certain', 'estimated', 'unknown', 'yes', 'no']);
const summaries = new Set(['request', 'endpoint', 'content', 'target', 'reference', 'parameters', 'promptFingerprint', 'toolSchemaFingerprint', 'configFingerprint', 'inputRef', 'outputRef']);
const roleNames = ['system', 'developer', 'user', 'assistant', 'tool', 'function'];
const slug = value => typeof value === 'string' && /^[\w./:-]{1,160}$/.test(value);
// Bounded free text for failure labels: Chinese allowed, control characters and
// overlong content rejected so prompts/bodies/provider payloads cannot pass.
const text160 = value => typeof value === 'string' && value.length > 0 && value.length <= 160
  && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
const reasonCategories = new Set(REASON_CATEGORIES);
const refIds = value => Array.isArray(value) && value.slice(0, 48).filter(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(id));
// Unknown fields are dropped. Never copy arbitrary args, errors, request bodies or responses.
export function projectEvent(type, fields) {
  if (!events.has(type)) return null;
  const out = {};
  for (const [key, value] of Object.entries(fields || {})) {
    if (strings.has(key) && slug(value)) out[key] = value;
    else if (['configRevision', 'promptVersion', 'modelBindingRevision', 'modelBindingConfigRevision', 'ownerRevision', 'messageIndex', 'inputTokens'].includes(key) && value === null) out[key] = null;
    else if (['retryable', 'loaded', 'eligible', 'definitionExists', 'suggestionEnabled', 'subscribed', 'lookupCalled',
      'overBudget', 'memoryTrimmed', 'composerAccepted', 'providerLimitsApplied', 'withinBudget', 'fullCoverage',
      'costKnown', 'synthesisPerformed', 'failureRetryable', 'promptIncluded'].includes(key) && typeof value === 'boolean') out[key] = value;
    else if (key === 'failureCategory' && typeof value === 'string' && reasonCategories.has(value)) out[key] = value;
    else if (key === 'failureDetail' && text160(value)) out[key] = value;
    else if (['inputToolResultIds', 'inputToolExecutionIds'].includes(key) && Array.isArray(value)) out[key] = value.slice(0, 48).filter(id => RUN_ID.test(id));
    else if (key === 'outputRefIds' && Array.isArray(value)) {
      const ids = refIds(value);
      out.outputRefIds = ids; out.outputRefCount = ids.length;
    }
    else if (key === 'messageRoles' && Array.isArray(value)) {
      const roles = value.map(role => roleNames.includes(role) ? role : 'other');
      if (!out.messageRoleCounts) {
        out.messageRoleCounts = {};
        for (const role of roles) out.messageRoleCounts[role] = (out.messageRoleCounts[role] || 0) + 1;
      }
      out.messageRoles = roles.slice(0, 96);
    }
    else if (key === 'messageRoleCounts' && value && typeof value === 'object') {
      out.messageRoleCounts = {};
      for (const role of [...roleNames, 'other']) if (Number.isSafeInteger(value[role]) && value[role] > 0) out.messageRoleCounts[role] = value[role];
    }
    else if (key === 'toolNames' && Array.isArray(value)) out.toolNames = value.slice(0, 48).filter(name => typeof name === 'string' && /^[\w-]{1,64}$/.test(name));
    else if (['warnings', 'budgetSources'].includes(key) && Array.isArray(value)) {
      out[key] = value.slice(0, 8).filter(code => typeof code === 'string' && /^[\w.:-]{1,64}$/.test(code));
    }
    else if (key === 'projectionSelectedIds' && Array.isArray(value)) {
      const ids = refIds(value);
      out.projectionSelectedIds = ids; out.projectionSelectedCount = ids.length;
    }
    else if (key === 'projectionOmitted' && Array.isArray(value)) {
      out.projectionOmitted = value.slice(0, 48).filter(row => row && typeof row.id === 'string'
        && /^[A-Za-z0-9_-]{1,100}$/.test(row.id) && typeof row.reason === 'string' && /^[a-z][a-z0-9-]{0,59}$/.test(row.reason))
        .map(row => ({ id: row.id, reason: row.reason }));
      out.projectionOmittedCount = out.projectionOmitted.length;
    }
    else if (key === 'layers' && Array.isArray(value)) {
      out.layers = value.slice(0, 16).filter(layer => typeof layer?.id === 'string' && layer.id.length <= 64 && slug(layer.id)).map(layer => ({
        id: layer.id, ...(roleNames.includes(layer.role) ? { role: layer.role } : {}),
        ...Object.fromEntries(['index', 'chars', 'segmentCount', 'visibleSegmentCount'].filter(k => Number.isSafeInteger(layer[k]) && layer[k] >= 0).map(k => [k, layer[k]]))
      }));
    }
    else if (['jobId', 'taskId'].includes(key) && typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value)) out[key] = value;
    else if (key === 'completionBoundary' && ['response-headers', 'response-body'].includes(value)) out.completionBoundary = value;
    else if (key === 'usageStatus' && value === 'unknown' && !Object.hasOwn(fields, 'usage')) out.usageStatus = 'unknown';
    else if (visionEnums.has(key) && typeof value === 'string' && visionEnumsAllowed.has(value)) out[key] = value;
    else if (key === 'temperature' && typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 10) out[key] = value;
    else if (counts.has(key) && Number.isSafeInteger(value) && value >= 0 && value <= 864000000) out[key] = value;
    else if (key === 'usage') {
      out.usageSource = 'provider-reported';
      out.usage = {};
      for (const token of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
        out.usage[token] = Number.isSafeInteger(value?.[token]) && value[token] >= 0 && value[token] <= 1000000000 ? value[token] : null;
      }
      const known = Object.values(out.usage).filter(v => v !== null).length;
      out.usageStatus = known === 3 ? 'known' : known ? 'partial' : 'unknown';
    }
    else if (summaries.has(key) && value && typeof value === 'object') {
      const summary = {};
      if (Number.isSafeInteger(value.chars) && value.chars >= 0) summary.chars = value.chars;
      if (/^[a-f0-9]{64}$/.test(value.digest || '')) summary.digest = value.digest;
      if (RUN_ID.test(value.keyVersion || '')) summary.keyVersion = value.keyVersion;
      if (['metadata-only', 'unavailable'].includes(value.qualification)) summary.qualification = value.qualification;
      out[key] = summary;
    }
  }
  return out;
}

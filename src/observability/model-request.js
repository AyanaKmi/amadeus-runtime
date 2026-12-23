// Shared observation contract, never a model scheduler or a budget ledger.
// Public contract: docs/design/model-execution.md
import { observeOperation, observationScope, withObservation, describeObservation, noteObservation } from './operation-context.js';
import { modelPurpose } from './model-purposes.js';
import { projectEvent } from './bot-run/schema.js';
import { safeModel } from './diagnostic-policy.js';
import { noteGameImageMediaAttempt } from './game-image-turn.js';

export function observeModelCall(purposeId, fn, { signal, round, requestId, assemblyMetadata } = {}) {
  const descriptor = modelPurpose(purposeId) || modelPurpose('auxiliary'), parent = observationScope();
  if (!parent) return fn(requestId ? { callId: requestId, requestId } : undefined);
  if (parent.kind === 'model.call' && (parent.purposeId || parent.purpose) === descriptor.purposeId) {
    if (parent.modelRequest) return fn({ callId: parent.callId });
    return withObservation({ ...parent, purposeId: descriptor.purposeId, modelRequest: { attempts: 0 } }, () => fn({ callId: parent.callId }));
  }
  return observeOperation('model.call', { purpose: descriptor.purposeId, purposeId: descriptor.purposeId,
    ...(assemblyMetadata ? projectEvent('model.call.started', assemblyMetadata) : {}), clientType: descriptor.clientType, round, signal,
    modelRequest: { attempts: 0, requestId, assemblyId: assemblyMetadata?.assemblyId,
      initialAssemblyId: assemblyMetadata?.initialAssemblyId, promptFingerprint: assemblyMetadata?.promptFingerprint, round } }, fn);
}

export function observeModelAttempt({ model, endpoint, signal, candidateIndex = 0, retryIndex = 0, parameterDegrade = false,
  degradeKind = null, request, temperature, maxTokens, toolCount, parameters, effectiveParameters, completionBoundary = 'response-body', attemptId, timedOut,
  mediaParts }, fn) {
  const scope = observationScope(), context = scope?.modelRequest;
  noteGameImageMediaAttempt(mediaParts);
  let attemptIndex;
  try { if (context) attemptIndex = ++context.attempts; } catch { /* counter unavailable; request still executes */ }
  const kind = degradeKind || (parameterDegrade ? 'parameter-degrade' : null);
  const attemptKind = kind || (retryIndex > 0 ? 'retry' : candidateIndex > 0 ? 'fallback' : 'initial');
  let fields = {};
  try { fields = projectEvent('model.attempt.started', { purposeId: scope?.purposeId,
    model: safeModel(model), endpoint: describeObservation(endpoint), attemptIndex, candidateIndex, retryIndex, attemptKind,
    request, temperature, maxTokens, toolCount, parameters, ...effectiveParameters,
    // V0：本次物理 Attempt 实际提交的媒体部件（由真实 wire messages 统计）。
    ...(mediaParts ? { mediaPartCount: mediaParts.partCount, imagePartCount: mediaParts.imageParts,
      videoPartCount: mediaParts.videoParts, uniqueMediaRefs: mediaParts.uniqueRefs,
      repeatedMediaParts: mediaParts.repeatedParts, mediaPartSource: 'request-messages' } : {}),
    completionBoundary: completionBoundary === 'response-headers' ? completionBoundary : 'response-body',
    reasonCode: { initial: 'initial-request', retry: 'retryable-failure', fallback: 'previous-candidate-failed', 'parameter-degrade': 'gateway-parameter-rejected', 'image-compat': 'gateway-image-rejected' }[attemptKind] }); } catch { /* metadata unavailable */ }
  return observeOperation('model.attempt', { ...fields, ...(attemptId ? { attemptId } : {}), signal, timedOut }, fn);
}

export function noteModelResponse({ attemptId, model, responseModel, usage }) {
  try {
    const fields = projectEvent('model.response', { purposeId: observationScope()?.purposeId,
      attemptId, model: safeModel(model), responseModel: safeModel(responseModel), usage });
    noteObservation('model.response', fields);
  } catch { /* observations cannot affect parsing or business validation */ }
}

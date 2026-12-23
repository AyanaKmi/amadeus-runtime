// Optional observation ports. No business policy, storage or configuration here.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { failureFields } from '../diagnostics/reason-registry.js';

const current = new AsyncLocalStorage();
export const observationScope = () => current.getStore();
export function noteObservation(type, fields = {}, scope = observationScope()) {
  try { scope?.event(type, fields); } catch { /* observations cannot change business behavior */ }
}
export function describeObservation(value, scope = observationScope()) {
  try { return scope?.describe(value); } catch { return undefined; }
}
export function withObservation(scope, fn) {
  return scope ? current.run(scope, fn) : fn();
}
// Background entrypoints must not inherit the chat that happened to enqueue work.
export function withoutObservation(fn) { return current.run(undefined, fn); }
export function withModelInputObserver(observer, fn) {
  if (!observer) return fn();
  const parent = observationScope();
  return withObservation({ purpose: parent?.purpose, purposeId: parent?.purposeId, callId: parent?.callId,
    isActive: parent?.isActive, modelRequest: parent?.modelRequest, kind: parent?.kind, correlation: parent?.correlation,
    gameImageTurn: parent?.gameImageTurn,
    describe: value => describeObservation(value, parent), event: (type, fields) => noteObservation(type, fields, parent),
    onModelInput: observer }, fn);
}
export function noteModelInput(serialized, attemptId) {
  try { observationScope()?.onModelInput?.({ serialized, attemptId }); } catch { /* optional evidence observer */ }
}
function safeTimedOut(timedOut) {
  try { return typeof timedOut === 'function' ? Boolean(timedOut()) : false; } catch { return false; }
}
function safeAborted(signal) {
  try { return Boolean(signal?.aborted); } catch { return false; }
}
function fallbackChild(parent, kind) {
  const read = key => { try { return parent?.[key]; } catch { return undefined; } };
  return {
    kind, isActive: read('isActive'), purpose: read('purpose'), correlation: read('correlation'),
    purposeId: read('purposeId'), callId: read('callId'), modelRequest: read('modelRequest'),
    onModelInput: read('onModelInput'), gameImageTurn: read('gameImageTurn'),
    describe: value => describeObservation(value, parent), event: () => {}
  };
}
export async function observeOperation(kind, fields, fn) {
  const parent = observationScope();
  if (!parent) return fn();
  let input = {};
  try { if (fields && typeof fields === 'object') input = fields; } catch { input = {}; }
  let ids = {};
  let child = null;
  let eventFields = {};
  let signal, timedOut, started;
  const model = kind === 'model.call' || kind === 'model.attempt';
  try {
    const idKey = { 'model.call': 'callId', 'model.attempt': 'attemptId', tool: 'toolExecutionId', projection: 'projectionId' }[kind];
    const { signal: sig, modelRequest, timedOut: timeout, ...rest } = input;
    signal = sig; timedOut = timeout; eventFields = rest;
    const request = kind === 'model.call' ? modelRequest : kind === 'model.attempt' ? parent.modelRequest : null;
    const requestLinks = request?.requestId ? { requestId: request.requestId, assemblyId: request.assemblyId,
      initialAssemblyId: request.initialAssemblyId, round: request.round } : {};
    const toolLinks = kind === 'tool' ? Object.fromEntries(
      ['requestId', 'assemblyId', 'round', 'toolCallId', 'toolCallIndex', 'tool', 'origin', 'moduleId', 'capabilityId',
        'configOwner', 'ownerRevision', 'ownerRevisionMissingReason'].map(key => [key, input[key]])
    ) : {};
    ids = { ...(kind === 'model.attempt' && parent.callId ? { callId: parent.callId } : {}),
      ...(input.callId ? { callId: input.callId } : {}), ...requestLinks,
      ...(idKey ? { [idKey]: kind === 'model.call' && request?.requestId ? request.requestId
        : ['attemptId', 'toolExecutionId'].includes(idKey) && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(input[idKey] || '') ? input[idKey] : randomUUID() } : {}) };
    const purposeId = input.purposeId || parent.purposeId;
    const links = {};
    for (const key of ['sessionId', 'runId', 'jobId', 'taskId']) {
      const value = parent.correlation?.[key];
      if (typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value)) links[key] = value;
    }
    child = {
      kind, isActive: parent.isActive, purpose: input.purpose || parent.purpose, correlation: parent.correlation,
      purposeId, callId: ids.callId || parent.callId, modelRequest: modelRequest || parent.modelRequest,
      onModelInput: parent.onModelInput,
      gameImageTurn: parent.gameImageTurn,
      describe: value => describeObservation(value, parent),
      toolInvocation: kind === 'tool' ? toolLinks : parent.toolInvocation,
      event: (type, data) => {
        try { noteObservation(type, { ...links, ...toolLinks, ...ids, ...(purposeId ? { purposeId } : {}), ...data }, parent); }
        catch { /* observation projection cannot affect business */ }
      }
    };
    started = performance.now();
  } catch {
    // Observation projection failed (for example throwing field/scope getters):
    // keep business execution and error propagation intact.
    ids = {};
    eventFields = {};
    child = fallbackChild(parent, kind);
    started = performance.now();
  }
  try {
    noteObservation(`${kind}.started`, { ...eventFields, ...ids, ...(model ? { usageStatus: 'unknown' } : {}) }, child);
  } catch { /* observations cannot change business behavior */ }
  try {
    const result = await withObservation(child, () => fn(ids));
    try {
      const failure = kind === 'model.attempt' && !result?.ok ? failureFields({ code: 'MODEL_HTTP_ERROR', phase: 'provider' }) : {};
      noteObservation(`${kind}.finished`, { ...ids, outcome: kind === 'model.attempt' ? (result?.ok ? 'response-received' : 'http-error') : 'returned',
        ...(kind === 'model.attempt' ? { ...failure, status: result?.status,
          reasonCode: safeTimedOut(timedOut) ? 'timeout' : safeAborted(signal) ? 'aborted' : result?.bodyRead === false ? 'response-body-unavailable' : !result?.ok ? 'http-error' : undefined } : {}),
        durationMs: Math.round(performance.now() - started) }, child);
    } catch { /* observation cannot change business result */ }
    return result;
  } catch (error) {
    try {
      const aborted = model && (safeAborted(signal) || error?.name === 'AbortError');
      const timeout = safeTimedOut(timedOut);
      const failure = kind === 'model.attempt'
        ? failureFields(timeout ? { code: 'generation-timeout' } : aborted ? { code: 'interrupted-outcome-unknown' } : error)
        : {};
      noteObservation(`${kind}.finished`, { ...ids, outcome: timeout ? 'failed' : aborted ? 'aborted' : 'failed',
        ...(model ? { ...failure, usageStatus: 'unknown', reasonCode: timeout ? 'timeout' : aborted ? 'aborted' : error?.code === 'PRIVACY_CHANGED' ? 'privacy-changed' : 'request-failed' } : {}),
        durationMs: Math.round(performance.now() - started) }, child);
    } catch { /* observation cannot replace the original business error */ }
    throw error;
  }
}

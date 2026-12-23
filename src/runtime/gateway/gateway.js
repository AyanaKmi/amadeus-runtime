// Model Gateway MVP: provider resolution, credential hand-off, bounded retries,
// budget enforcement, Run/Invocation association and Trace/Logger records.
//
// The gateway does not execute tools, does not create Trace roots and does not
// persist prompts, raw request/response bodies, tool arguments or credentials.
import { randomUUID } from 'node:crypto';
import { resolveBudget } from '../model-execution/budget-resolver.js';
import { MAX_RESPONSE_BYTES_CEILING } from '../model-execution/budget-profiles.js';
import { runContextOf } from '../context-identity.js';
import { ModelError, asModelError, RETRYABLE_ERROR_CODES } from './errors.js';
import { isPlainObject, isProviderId, isSignalLike, normalizeModelRequest } from './request.js';
import { normalizeModelResponse, responseByteSize } from './response.js';
import { createProviderRegistry } from './provider-registry.js';

const MAX_OUTPUT_TOKENS_CEILING = Math.floor(MAX_RESPONSE_BYTES_CEILING / 4);
const MAX_RETRIES_HARD_CAP = 5;
const MAX_TIMEOUT_MS = 600000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BASE_DELAY_MS = 100;
const DEFAULT_MAX_DELAY_MS = 2000;
const SAFE_SLUG_RE = /^[\w./:-]{1,64}$/;
const PURPOSE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const RUN_CALL_COUNTERS = new WeakMap();
const CANCEL_REASON_ALLOWLIST = new Set([
  'CANCELLED', 'TIMEOUT', 'GATEWAY_TIMEOUT', 'INVOCATION_DISPOSED',
  'INVOCATION_TIMEOUT', 'RUNTIME_CLOSED', 'RUN_FINISHED', 'RUN_CANCELLED'
]);

function configError(field, providerId = null) {
  throw new ModelError('CONFIG_ERROR', { providerId, field });
}

function invalid(field, providerId = null) {
  throw new ModelError('INVALID_REQUEST', { providerId, field });
}

function safeSlug(value, secret = null) {
  if (typeof value !== 'string' || !SAFE_SLUG_RE.test(value)) return null;
  if (secret && value.includes(secret)) return null;
  return value;
}

function cancelReasonAllowlisted(value, secret = null) {
  const slug = safeSlug(value, secret);
  return slug !== null && CANCEL_REASON_ALLOWLIST.has(slug) ? slug : null;
}

function sanitizeModelErrorSecrets(error, secret) {
  if (!secret || !(error instanceof ModelError)) return error;
  let changed = false;
  if (typeof error.requestId === 'string' && error.requestId.includes(secret)) {
    error.requestId = null;
    changed = true;
  }
  if (typeof error.message === 'string' && error.message.includes(secret)) changed = true;
  if (changed) {
    let message = error.code;
    if (error.providerId) message += ` provider=${error.providerId}`;
    if (error.status !== null && error.status !== undefined) message += ` status=${error.status}`;
    if (error.field) message += ` field=${error.field}`;
    if (error.requestId) message += ` request=${error.requestId}`;
    error.message = message;
  }
  return error;
}

function nextCallNumber(run) {
  const root = runContextOf(run);
  const key = root && typeof root === 'object' ? root : run;
  const next = (RUN_CALL_COUNTERS.get(key) ?? 0) + 1;
  RUN_CALL_COUNTERS.set(key, next);
  return next;
}

function parseRetryConfig(input) {
  const out = { maxRetries: DEFAULT_MAX_RETRIES, baseDelayMs: DEFAULT_BASE_DELAY_MS, maxDelayMs: DEFAULT_MAX_DELAY_MS };
  if (input === undefined || input === null) return out;
  if (typeof input === 'number') input = { maxRetries: input };
  if (!isPlainObject(input)) configError('retry');
  if (input.maxRetries !== undefined && input.maxRetries !== null) {
    if (!Number.isSafeInteger(input.maxRetries) || input.maxRetries < 0) configError('retry.maxRetries');
    out.maxRetries = Math.min(MAX_RETRIES_HARD_CAP, input.maxRetries);
  }
  if (input.baseDelayMs !== undefined && input.baseDelayMs !== null) {
    if (!Number.isSafeInteger(input.baseDelayMs) || input.baseDelayMs < 0 || input.baseDelayMs > 10000) {
      configError('retry.baseDelayMs');
    }
    out.baseDelayMs = input.baseDelayMs;
  }
  if (input.maxDelayMs !== undefined && input.maxDelayMs !== null) {
    if (!Number.isSafeInteger(input.maxDelayMs) || input.maxDelayMs < 0 || input.maxDelayMs > 60000) {
      configError('retry.maxDelayMs');
    }
    out.maxDelayMs = input.maxDelayMs;
  }
  return out;
}

function parseBudgetConfig(input) {
  const out = { purposeId: null, maxOutputTokens: null, maxResponseBytes: null };
  if (input === undefined || input === null) return out;
  if (!isPlainObject(input)) configError('budget');
  if (input.purposeId !== undefined && input.purposeId !== null) {
    if (typeof input.purposeId !== 'string' || !PURPOSE_ID_RE.test(input.purposeId)) {
      configError('budget.purposeId');
    }
    out.purposeId = input.purposeId;
  }
  if (input.maxOutputTokens !== undefined && input.maxOutputTokens !== null) {
    if (!Number.isSafeInteger(input.maxOutputTokens) || input.maxOutputTokens < 1
      || input.maxOutputTokens > MAX_OUTPUT_TOKENS_CEILING) {
      configError('budget.maxOutputTokens');
    }
    out.maxOutputTokens = input.maxOutputTokens;
  }
  if (input.maxResponseBytes !== undefined && input.maxResponseBytes !== null) {
    if (!Number.isSafeInteger(input.maxResponseBytes) || input.maxResponseBytes < 1
      || input.maxResponseBytes > MAX_RESPONSE_BYTES_CEILING) {
      configError('budget.maxResponseBytes');
    }
    out.maxResponseBytes = input.maxResponseBytes;
  }
  return out;
}

function registerProviders(registry, providers) {
  if (providers === undefined || providers === null) return;
  if (Array.isArray(providers)) {
    for (const provider of providers) registry.register(provider?.id, provider);
  } else if (isPlainObject(providers)) {
    for (const [id, provider] of Object.entries(providers)) registry.register(id, provider);
  } else {
    configError('providers');
  }
}

function abortModelError(providerId, signal, timeoutTriggered) {
  const timedOut = timeoutTriggered || signal?.reason?.code === 'GATEWAY_TIMEOUT';
  return new ModelError(timedOut ? 'TIMEOUT' : 'CANCELLED', { providerId });
}

function mergeAbortError(error, providerId, signal, timeoutTriggered) {
  if (!signal?.aborted) return error;
  if (error?.code === 'UNAUTHORIZED' || error?.code === 'INVALID_REQUEST' || error?.code === 'CONFIG_ERROR'
    || error?.code === 'MALFORMED_RESPONSE' || error?.code === 'BUDGET_EXHAUSTED' || error?.code === 'CREDENTIAL_MISSING') {
    return error;
  }
  if (error?.code === 'CANCELLED' || error?.code === 'TIMEOUT' || error?.code === 'NETWORK_ERROR') {
    return abortModelError(providerId, signal, timeoutTriggered);
  }
  return error;
}

function raceWithSignal(promise, signal, abortError) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      if (typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      error => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      }
    );
  });
}

function abortableDelay(ms, signal, abortError) {
  if (signal?.aborted) return Promise.reject(abortError());
  if (!ms) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (typeof signal?.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      if (signal?.aborted) reject(abortError());
    };
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function usageForTrace(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const out = {};
  if (Number.isSafeInteger(usage.inputTokens)) out.prompt_tokens = usage.inputTokens;
  if (Number.isSafeInteger(usage.outputTokens)) out.completion_tokens = usage.outputTokens;
  return Object.keys(out).length > 0 ? out : null;
}

function formatUsage(value) {
  return Number.isSafeInteger(value) ? String(value) : 'null';
}

function cancelReasonSlug(error, signal, secret = null) {
  const fromSignal = cancelReasonAllowlisted(signal?.reason?.code, secret);
  if (fromSignal) return fromSignal;
  return error?.code === 'TIMEOUT' || error?.code === 'CANCELLED' ? error.code : null;
}

/**
 * @param {{
 *   runtime: object,
 *   registry?: object,
 *   providers?: Array<object>|Record<string, object>,
 *   defaultProvider?: string,
 *   retry?: { maxRetries?: number, baseDelayMs?: number, maxDelayMs?: number }|number,
 *   budget?: { purposeId?: string, maxOutputTokens?: number, maxResponseBytes?: number }
 * }} options
 */
export function createModelGateway(options = {}) {
  if (!isPlainObject(options)) configError('options');
  const runtime = options.runtime;
  if (!runtime || typeof runtime !== 'object' || Array.isArray(runtime)
    || !runtime.credentials || typeof runtime.credentials.resolve !== 'function') {
    configError('runtime');
  }
  const clock = typeof runtime.clock === 'function'
    ? () => {
      try {
        const value = Number(runtime.clock());
        return Number.isFinite(value) ? value : Date.now();
      } catch {
        return Date.now();
      }
    }
    : () => Date.now();

  let registry = options.registry;
  let ownsRegistry = false;
  if (registry === undefined || registry === null) {
    registry = createProviderRegistry();
    ownsRegistry = true;
  } else if (typeof registry !== 'object' || typeof registry.get !== 'function' || typeof registry.register !== 'function') {
    configError('registry');
  }
  registerProviders(registry, options.providers);

  const configuredDefault = options.defaultProvider ?? runtime.config?.get?.('provider') ?? 'mock';
  if (!isProviderId(configuredDefault)) configError('defaultProvider');
  const defaultProvider = configuredDefault;
  const retryConfig = parseRetryConfig(options.retry);
  const budgetConfig = parseBudgetConfig(options.budget);
  let closed = false;

  function resolveProvider(providerId) {
    try {
      return registry.get(providerId);
    } catch (error) {
      if (error instanceof ModelError) throw error;
      throw new ModelError('PROVIDER_NOT_FOUND', { providerId });
    }
  }

  async function resolveRuntimeCredential(provider, request) {
    const providerId = provider.id;
    const query = { providerId, model: request.model };
    if (provider.kind === 'mock') {
      query.mode = 'mock';
    } else {
      const baseUrl = request.baseUrl ?? (typeof provider.baseUrl === 'string' ? provider.baseUrl : null);
      if (baseUrl) query.baseUrl = baseUrl;
    }
    try {
      const credential = await runtime.credentials.resolve(query);
      return credential && typeof credential === 'object' ? credential : undefined;
    } catch (error) {
      if (error?.code === 'CREDENTIAL_MISSING') {
        // Let a provider with an explicitly injected credential port resolve it itself.
        return undefined;
      }
      if (error?.code === 'CREDENTIAL_BINDING_MISMATCH' || error?.code === 'CREDENTIAL_INVALID') {
        throw new ModelError('CONFIG_ERROR', { providerId, field: 'credentials' });
      }
      throw new ModelError('CONFIG_ERROR', { providerId, field: 'credentials' });
    }
  }

  function resolveCallBudget(request, model, providerId) {
    const intent = {};
    if (request.maxOutputTokens !== undefined) intent.maxTokens = request.maxOutputTokens;
    if (budgetConfig.maxResponseBytes !== null) intent.maxResponseBytes = budgetConfig.maxResponseBytes;
    if (budgetConfig.maxOutputTokens !== null && request.maxOutputTokens !== undefined
      && request.maxOutputTokens > budgetConfig.maxOutputTokens) {
      throw new ModelError('BUDGET_EXHAUSTED', { providerId, field: 'maxOutputTokens' });
    }
    let resolved;
    try {
      if (budgetConfig.purposeId) {
        resolved = resolveBudget({ purposeId: budgetConfig.purposeId, model, budgetIntent: intent });
      } else {
        const profileMaxTokens = budgetConfig.maxOutputTokens ?? request.maxOutputTokens ?? MAX_OUTPUT_TOKENS_CEILING;
        const profileMaxResponseBytes = budgetConfig.maxResponseBytes ?? MAX_RESPONSE_BYTES_CEILING;
        resolved = resolveBudget({
          purposeId: null,
          model,
          budgetIntent: intent,
          profile: { maxTokens: profileMaxTokens, maxResponseBytes: profileMaxResponseBytes }
        });
      }
    } catch (error) {
      const code = error?.code;
      if (code === 'budget/response-cap' || code === 'budget-response-cap') {
        throw new ModelError('BUDGET_EXHAUSTED', { providerId, field: 'budget' });
      }
      if (code === 'MODEL_TASK_UNREGISTERED' || code === 'model-task-unregistered') {
        throw new ModelError('CONFIG_ERROR', { providerId, field: 'budget.purposeId' });
      }
      throw new ModelError('CONFIG_ERROR', { providerId, field: 'budget' });
    }
    const tokenLimit = budgetConfig.maxOutputTokens !== null
      ? Math.min(resolved.effective.maxTokens, budgetConfig.maxOutputTokens)
      : resolved.effective.maxTokens;
    return {
      tokenLimit,
      maxResponseBytes: resolved.effective.maxResponseBytes,
      sources: resolved.sources,
      warnings: resolved.warnings
    };
  }

  function validateCallOptions(raw) {
    if (raw === undefined || raw === null) return {};
    if (!isPlainObject(raw)) invalid('options');
    if (raw.run !== undefined && raw.run !== null && (typeof raw.run !== 'object' || Array.isArray(raw.run))) {
      invalid('run');
    }
    if (raw.invocation !== undefined && raw.invocation !== null) {
      if (typeof raw.invocation !== 'object' || Array.isArray(raw.invocation)) invalid('invocation');
      if (raw.invocation.signal !== undefined && raw.invocation.signal !== null
        && !isSignalLike(raw.invocation.signal)) {
        invalid('invocation.signal');
      }
    }
    if (raw.timeoutMs !== undefined && raw.timeoutMs !== null) {
      if (!Number.isSafeInteger(raw.timeoutMs) || raw.timeoutMs < 1 || raw.timeoutMs > MAX_TIMEOUT_MS) {
        invalid('timeoutMs');
      }
    }
    return raw;
  }

  async function complete(rawRequest, rawOptions) {
    if (closed) configError('gateway');
    const request = normalizeModelRequest(rawRequest);
    const callOptions = validateCallOptions(rawOptions);
    const requestedProviderId = request.providerId ?? defaultProvider;
    const timeoutMs = callOptions.timeoutMs ?? null;

    let run = callOptions.run ?? null;
    let invocation = callOptions.invocation ?? null;
    if (!run && invocation?.context) run = runContextOf(invocation.context);
    if (run && invocation && run.runId && invocation.runId && run.runId !== invocation.runId) {
      invalid('invocation', requestedProviderId);
    }
    if (run && run.runSignal !== undefined && !isSignalLike(run.runSignal)) {
      invalid('run', requestedProviderId);
    }
    let ownedInvocation = null;
    if (run && !invocation) {
      if (typeof run.invoke !== 'function') invalid('run', requestedProviderId);
      try {
        ownedInvocation = run.invoke({});
      } catch (error) {
        if (error?.code === 'RUNTIME_CLOSED') throw new ModelError('CANCELLED', { providerId: requestedProviderId });
        throw new ModelError('INVALID_REQUEST', { providerId: requestedProviderId, field: 'run' });
      }
      invocation = ownedInvocation;
    }
    if (!run && !invocation) {
      // Stateless call: still valid; no Trace root is created implicitly.
    }

    let timeoutTriggered = false;
    let timer = null;
    const timeoutController = new AbortController();
    if (timeoutMs !== null) {
      timer = setTimeout(() => {
        timeoutTriggered = true;
        timeoutController.abort();
      }, timeoutMs);
    }
    const sources = [];
    if (request.signal) sources.push(request.signal);
    if (run?.runSignal) sources.push(run.runSignal);
    if (invocation?.signal) sources.push(invocation.signal);
    if (timeoutMs !== null) sources.push(timeoutController.signal);
    const signal = sources.length === 0 ? null : sources.length === 1 ? sources[0] : AbortSignal.any(sources);

    const startedAt = clock();
    let attempts = 0;
    let provider = null;
    let callBudget = null;
    let lastResponse = null;
    let finalResponse = null;
    let finalError = null;
    let effectiveProviderId = requestedProviderId;
    let secretValue = '';

    const recordOutcome = () => {
      const durationMs = Math.max(0, Math.round(clock() - startedAt));
      const outcomeProvider = provider?.id ?? effectiveProviderId;
      const outcomeModel = finalResponse?.model ?? lastResponse?.model ?? request.model;
      const outcomeUsage = finalResponse?.usage ?? lastResponse?.usage ?? null;
      const outcomeError = finalError;
      const outcomeRequestId = finalResponse?.id ?? lastResponse?.id ?? finalError?.requestId ?? null;
      const providerSlug = safeSlug(outcomeProvider, secretValue);
      const modelSlug = safeSlug(outcomeModel, secretValue);
      const runIdSlug = safeSlug(run?.runId, secretValue);
      const invocationSlug = safeSlug(invocation?.id, secretValue);
      const requestIdSlug = safeSlug(outcomeRequestId, secretValue);

      if (run && typeof run.modelCall === 'function') {
        const traceUsage = usageForTrace(outcomeUsage);
        const meta = {
          call: nextCallNumber(run),
          ok: outcomeError === null,
          durationMs,
          ...(modelSlug ? { model: modelSlug } : {}),
          ...(providerSlug ? { provider: providerSlug } : {}),
          ...(invocationSlug ? { invocationId: invocationSlug } : {}),
          ...(requestIdSlug ? { requestId: requestIdSlug } : {}),
          ...(traceUsage ? { usage: traceUsage } : {}),
          ...(outcomeError ? { error: { code: outcomeError.code }, errorCode: outcomeError.code } : {}),
          ...(outcomeError && (outcomeError.code === 'TIMEOUT' || outcomeError.code === 'CANCELLED')
            ? { cancelReason: cancelReasonSlug(outcomeError, signal, secretValue) ?? outcomeError.code }
            : {})
        };
        try { run.modelCall(meta); } catch { /* trace failures must not alter model results */ }
      }

      const logger = runtime.logger;
      if (logger && typeof logger.info === 'function') {
        const line = [
          'model_call',
          `provider=${providerSlug ?? 'unknown'}`,
          `model=${modelSlug ?? 'unspecified'}`,
          `run=${runIdSlug ?? 'none'}`,
          `invocation=${invocationSlug ?? 'none'}`,
          `duration_ms=${durationMs}`,
          `ok=${outcomeError === null}`,
          `error=${outcomeError?.code ?? 'none'}`,
          `attempts=${attempts}`,
          `usage_in=${formatUsage(outcomeUsage?.inputTokens)}`,
          `usage_out=${formatUsage(outcomeUsage?.outputTokens)}`,
          `usage_total=${formatUsage(outcomeUsage?.totalTokens)}`,
          `usage_source=${outcomeUsage?.source ?? 'missing'}`
        ].join(' ');
        try { logger.info('gateway', line); } catch { /* logging must not alter model results */ }
      }
    };

    try {
      if (signal?.aborted) throw abortModelError(requestedProviderId, signal, timeoutTriggered);
      provider = resolveProvider(requestedProviderId);
      effectiveProviderId = provider.id;
      if (request.tools.length > 0 && provider.capabilities?.tools !== true) {
        throw new ModelError('INVALID_REQUEST', { providerId: effectiveProviderId, field: 'tools' });
      }
      callBudget = resolveCallBudget(request, request.model, effectiveProviderId);
      const credential = await resolveRuntimeCredential(provider, request);
      try {
        if (typeof credential?.apiKey === 'string') secretValue = credential.apiKey;
      } catch { /* non-enumerable credential access must not fail the call */ }

      let lastError = null;
      while (true) {
        attempts += 1;
        if (signal?.aborted) {
          lastError = abortModelError(provider.id, signal, timeoutTriggered);
          break;
        }
        try {
          const providerRequest = { ...request, providerId: provider.id };
          const providerContext = {};
          if (signal) providerContext.signal = signal;
          if (credential !== undefined) providerContext.credential = credential;
          const pending = Promise.resolve().then(() => provider.complete(providerRequest, providerContext));
          const raw = await raceWithSignal(
            pending,
            signal,
            () => abortModelError(provider.id, signal, timeoutTriggered)
          );
          const response = normalizeModelResponse(raw, {
            providerId: provider.id,
            request,
            mock: provider.kind === 'mock'
          });
          if (secretValue) {
            if (typeof response.id === 'string' && response.id.includes(secretValue)) {
              response.id = `resp-${randomUUID()}`;
            }
            if (typeof response.model === 'string' && response.model.includes(secretValue)) {
              response.model = request.model;
            }
          }
          if (request.tools.length === 0 && response.toolCalls.length > 0 && provider.capabilities?.tools !== true) {
            throw new ModelError('MALFORMED_RESPONSE', { providerId: provider.id });
          }
          lastResponse = response;
          if (response.usage.outputTokens !== null && response.usage.outputTokens > callBudget.tokenLimit) {
            throw new ModelError('BUDGET_EXHAUSTED', { providerId: provider.id, field: 'usage.outputTokens' });
          }
          if (responseByteSize(response) > callBudget.maxResponseBytes) {
            throw new ModelError('BUDGET_EXHAUSTED', { providerId: provider.id, field: 'responseBytes' });
          }
          finalResponse = response;
          lastError = null;
          break;
        } catch (error) {
          let mapped = asModelError(error, { providerId: provider.id });
          mapped = mergeAbortError(mapped, provider.id, signal, timeoutTriggered);
          lastError = mapped;
          const retryable = RETRYABLE_ERROR_CODES.includes(mapped.code)
            && mapped.retryable === true
            && !signal?.aborted
            && attempts <= retryConfig.maxRetries;
          if (!retryable) break;
          let delayMs;
          if (Number.isSafeInteger(mapped.retryAfterMs)) {
            delayMs = Math.min(mapped.retryAfterMs, retryConfig.maxDelayMs);
          } else {
            delayMs = Math.min(retryConfig.maxDelayMs, retryConfig.baseDelayMs * (2 ** (attempts - 1)));
          }
          try {
            await abortableDelay(
              delayMs,
              signal,
              () => abortModelError(provider.id, signal, timeoutTriggered)
            );
          } catch (abortFailure) {
            lastError = mergeAbortError(asModelError(abortFailure, { providerId: provider.id }), provider.id, signal, timeoutTriggered);
            break;
          }
        }
      }
      if (finalResponse === null) throw lastError ?? new ModelError('PROVIDER_ERROR', { providerId: provider.id });
    } catch (error) {
      finalError = sanitizeModelErrorSecrets(
        asModelError(error, { providerId: effectiveProviderId }),
        secretValue
      );
    } finally {
      try { recordOutcome(); } catch { /* observability must not alter results */ }
      if (ownedInvocation) {
        try { ownedInvocation.dispose(); } catch { /* ignore */ }
      }
      if (timer) clearTimeout(timer);
    }

    if (finalError) throw finalError;
    return finalResponse;
  }

  function registerProvider(id, provider, registerOptions) {
    if (closed) configError('gateway');
    return registry.register(id, provider, registerOptions);
  }

  function close() {
    if (closed) return { ok: true };
    closed = true;
    if (ownsRegistry && typeof registry.close === 'function') {
      try { registry.close(); } catch { /* cleanup must not throw */ }
    }
    return { ok: true };
  }

  const gateway = {
    registry,
    get defaultProvider() { return defaultProvider; },
    get closed() { return closed; },
    complete,
    registerProvider,
    close
  };
  return Object.freeze(gateway);
}

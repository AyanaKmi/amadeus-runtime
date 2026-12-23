// Management explanation only. Never consumed by model execution.
import { getCallSiteConfigDescription } from './model-config-catalog.js';
import { resolveThinkingRequest, buildThinkingParams } from './thinking.js';

const own = (v, k) => v != null && Object.hasOwn(v, k);
const presence = (v, k) => !own(v, k) ? 'MISSING' : v[k] === undefined ? 'UNDEFINED' : v[k] === null ? 'NULL'
  : v[k] === '' ? 'EMPTY_STRING' : v[k] === false ? 'FALSE' : v[k] === 0 ? 'ZERO' : 'PRESENT';
const numberInput = v => v == null || ['number', 'boolean', 'string'].includes(typeof v);

/** snapshot is caller supplied, not discovered or authenticated. context contains
 * only phase/evaluationModel (the already selected role policy); caller contains
 * explicit test/scan arguments. No messages, prompts or credentials are inspected. */
export function previewEffectiveConfig({ callSiteId, snapshot, context = {}, caller = {}, inputSource = 'synthetic' } = {}) {
  const description = getCallSiteConfigDescription(callSiteId);
  if (!description) return null;
  const { policy, fields } = description;
  const supplied = snapshot !== null && typeof snapshot === 'object' && !Array.isArray(snapshot);
  const cfg = supplied ? snapshot : {};
  const client = policy.clientId;
  const api = cfg.api || {};
  const memoryKnown = own(cfg.memory, 'useChatModel');
  const dedicated = cfg.memory?.useChatModel === false;
  const result = fields.map(f => {
    const key = f.fieldId.slice(client.length + 1);
    const row = { fieldId: f.fieldId, callSiteId, resolutionStatus: 'DECLARED',
      implementation: 'NOT_IMPLEMENTED', sourceRef: f.sourceRefs, sourceScope: f.configPaths,
      overrideReason: f.preview.overrideReasons, clientConsumption: f.adapterSupport.callSiteConsumption,
      adapterMapping: f.protocolMapping, fixedConstraint: f.fixedConstraints,
      runtimeDependencies: [...f.runtimeDependencies], ignoredReason: f.adapterSupport.callSiteConsumption === 'NOT_CONSUMED' ? f.protocolMapping.rule : null,
      evidenceStatus: f.evidenceStatus, reason: 'field-value-resolver-not-implemented' };
    const resolve = (value, reason, source = f.configPaths) => {
      row.resolutionStatus = 'RESOLVED'; row.implementation = 'IMPLEMENTED'; row.value = value;
      row.reason = reason; row.sourceScope = source; row.runtimeDependencies = [];
    };
    const conditional = (dependencies, reason) => {
      row.resolutionStatus = 'CONDITIONAL'; row.implementation = 'PARTIAL';
      row.runtimeDependencies = dependencies; row.reason = reason;
    };
    if (f.evidenceStatus === 'PROPOSED') return row;
    if (f.valueType === 'credential-reference') {
      row.reason = 'reference-only; credential-resolution-not-run';
      if (client === 'provider-test') row.sourceRef = ['src/models/provider-test-binding.js#resolveProviderTestInput'];
      return row;
    }
    if (f.valueType === 'prompt-reference') {
      row.reason = 'source-reference-only; no-template-or-business-material-read';
      if (policy.parameters.promptSource) row.sourceScope = [policy.parameters.promptSource];
      return row;
    }
    if (row.ignoredReason) { row.implementation = 'IMPLEMENTED'; row.reason = 'not-consumed-by-current-client'; return row; }
    if (f.fixedConstraints.length && own(f.defaultSource, 'literal'))
      resolve(f.defaultSource.literal, 'current-implementation-constant', f.sourceRefs);
    if (client === 'structured') {
      if (key === 'timeout') resolve(policy.parameters.deadlineMs, policy.parameters.deadlineStatus + '; helper-only-forwards-signal', policy.sourceRefs);
      if (key === 'output-limit') {
        const value = policy.parameters.outputLimit ?? policy.parameters.outputLimitByPhase[context.phase];
        if (value !== undefined) resolve(value, 'domain-call-argument', policy.sourceRefs);
        else conditional(['valid-personality-phase'], 'phase-required');
      }
      if (key === 'model') {
        if (!supplied) conditional(['configuration-snapshot'], 'no-snapshot');
        else if (callSiteId === 'personality-phase-generation' && !['digest', 'plan', 'evaluate', 'observe'].includes(context.phase))
          conditional(['valid-personality-phase'], 'phase-required');
        else if (callSiteId === 'personality-phase-generation' && context.phase === 'evaluate' && !own(context, 'evaluationModel'))
          conditional(['selected-role-policy-evaluationModel'], 'role-policy-not-global-config');
        else {
          const override = callSiteId === 'dsh-fallback-risk-review' ? cfg.dshFallback?.reviewModel
            : context.phase === 'evaluate' && callSiteId === 'personality-phase-generation' ? context.evaluationModel : undefined;
          const value = override || api.model;
          if (typeof value === 'string') resolve(value, override ? 'model-only-domain-override; endpoint-and-credential-unchanged' : 'injected-global-api-model', override ? [callSiteId === 'dsh-fallback-risk-review' ? 'dshFallback.reviewModel' : 'context.evaluationModel'] : ['api.model']);
          else conditional(['api.model'], 'missing-or-invalid-model');
        }
      }
    }
    if (client === 'chat' || client === 'memory') {
      const deps = client === 'memory' && memoryKnown && dedicated
        ? ['complete-dedicated-provider-binding', 'skill-transforms', 'parameter-degrade']
        : ['endpoint-pool', 'message-modalities', 'skill-transforms', 'later-attempt-parameter-degrade'];
      if (['model', 'endpoint', 'temperature', 'test-temperature', 'thinking', 'output-limit', 'fallback', 'endpoint-pool', 'request-transforms', 'modality-models'].includes(key)) {
        delete row.value;
        conditional(client === 'memory' && !memoryKnown ? ['memory.useChatModel', ...deps] : deps, 'base-rule-only; final-attempt-unknown');
        if (supplied && (client !== 'memory' || memoryKnown)) {
          if (key === 'temperature' || key === 'test-temperature') {
            const literal = typeof f.defaultSource?.literal === 'number' ? f.defaultSource.literal : undefined;
            const base = client === 'memory'
              ? (literal ?? 0.2)
              : key === 'test-temperature'
                ? (literal ?? 0)
                : api.temperature ?? literal ?? 0.8;
            row.inputPresence = presence(api, 'temperature');
            if (numberInput(base) && Number.isFinite(Number(base))) row.baseValue = Number(base);
          }
          if (key === 'output-limit') {
            row.callerArgumentPresence = presence(caller, 'maxTokens');
            const raw = own(caller, 'maxTokens') && caller.maxTokens !== undefined ? caller.maxTokens : 0;
            if (numberInput(raw) && Number.isFinite(Number(raw))) row.baseValue = Number(raw) > 0 ? Math.floor(Number(raw)) : null;
            row.reason += '; null-base-means-omitted; registered-production-callers-omit-maxTokens';
          }
          if (key === 'model') {
            const declaration = client === 'memory' && dedicated ? cfg.memory?.model : api.model;
            if (typeof declaration === 'string') row.declaredValue = declaration;
          }
          if (key === 'thinking' && typeof api.model === 'string' && typeof api.baseUrl === 'string' && !(client === 'memory' && dedicated)) {
            const req = resolveThinkingRequest({ model: api.model, baseUrl: api.baseUrl,
              thinkingMode: typeof api.thinkingMode === 'string' ? api.thinkingMode : '',
              thinkingEffort: typeof api.thinkingEffort === 'string' ? api.thinkingEffort : '',
              thinkingBudget: numberInput(api.thinkingBudget) ? api.thinkingBudget : 0 });
            row.baseMapping = buildThinkingParams(req); row.reason += '; mapping-is-not-model-capability-verification';
          }
        }
      }
      if (client === 'memory') {
        row.branch = !memoryKnown ? 'UNKNOWN' : dedicated ? 'dedicated-provider' : 'follow-chat';
        if (key === 'dedicated-model') conditional(!memoryKnown ? ['memory.useChatModel'] : dedicated ? ['currentProviders-catalog', 'complete-provider-binding'] : ['chat-runtime-selection'], 'branch-explained; provider-discovery-not-run');
      }
      if (key === 'timeout') {
        const timeoutPolicy = policy.parameters.timeoutPolicy ?? {};
        const timeoutDefault = typeof f.defaultSource?.literal === 'number' ? f.defaultSource.literal : 180000;
        const timeoutMin = Number.isFinite(timeoutPolicy.minMs) ? timeoutPolicy.minMs : 5000;
        if (!supplied || client === 'memory' && !memoryKnown) conditional(['configuration-snapshot', 'memory-branch-if-applicable'], 'timeout-input-unknown');
        else if (numberInput(api.timeoutMs)) resolve(dedicated && client === 'memory' ? timeoutDefault : Math.max(timeoutMin, Number(api.timeoutMs) || timeoutDefault), 'client-timer-budget; caller-abort-can-end-earlier', dedicated ? ['dedicated-memory-override'] : ['api.timeoutMs']);
      }
    }
    if (['notification', 'responses-search'].includes(client) && supplied) {
      const prefix = client === 'notification' ? 'taskBridge.notificationOrganizer' : 'webSearch.deepseek';
      const section = client === 'notification' ? cfg.taskBridge?.notificationOrganizer || {} : cfg.webSearch?.deepseek || {};
      const timeoutPolicy = policy.parameters.timeoutPolicy ?? {};
      if (key === 'model' && (typeof section.model === 'string' || !section.model)) {
        const defaultModel = typeof f.defaultSource?.literal === 'string' ? f.defaultSource.literal : '';
        resolve(section.model || defaultModel, section.model ? 'explicit-dedicated-config' : 'client-falsy-default', [prefix + '.model']);
      }
      if (key === 'timeout' && numberInput(section.timeoutMs)) resolve(timeoutPolicy.mode === 'integer-clamp'
        ? Number.isSafeInteger(section.timeoutMs)
          ? Math.max(timeoutPolicy.minMs, Math.min(timeoutPolicy.maxMs, section.timeoutMs))
          : timeoutPolicy.defaultMs
        : Math.max(timeoutPolicy.minMs, Number(section.timeoutMs) || timeoutPolicy.defaultMs), 'dedicated-client-timeout-rule', [prefix + '.timeoutMs']);
      row.inputPresence = presence(section, key === 'endpoint' ? 'baseUrl' : key === 'timeout' ? 'timeoutMs' : key);
    }
    if (['provider-test', 'vision-probe'].includes(client)) {
      if (key === 'model' && typeof caller.model === 'string') resolve(caller.model, 'explicit-caller-argument', ['caller.model']);
      if (key === 'timeout' && client === 'vision-probe' && own(caller, 'timeoutMs') && typeof caller.timeoutMs === 'number') resolve(caller.timeoutMs, 'explicit-scan-timeout-argument', ['caller.timeoutMs']);
    }
    return row;
  });
  return { schemaVersion: 1, callSiteId, clientId: client,
    inputSource: !supplied ? 'MISSING' : inputSource === 'synthetic' ? 'SYNTHETIC_SIMULATION' : 'CALLER_SUPPLIED_UNVERIFIED',
    authority: 'MANAGEMENT_EXPLANATION_ONLY', prepared: 'NOT_IMPLEMENTED', runtimeVerification: 'NOT_RUN',
    fields: result, counts: Object.fromEntries(['DECLARED', 'RESOLVED', 'CONDITIONAL'].map(s => [s, result.filter(f => f.resolutionStatus === s).length])),
    notImplemented: result.filter(f => f.implementation === 'NOT_IMPLEMENTED').map(f => f.fieldId) };
}

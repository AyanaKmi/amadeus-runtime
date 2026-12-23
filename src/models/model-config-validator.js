// Pure management-side checks. Not an execution schema, authorizer or body builder.
import { getCallSiteConfigDescription } from './model-config-catalog.js';
import { previewEffectiveConfig } from './effective-config-preview.js';
import { modelEndpointPolicy } from './http-policy.js';
import { THINKING_MODES, THINKING_EFFORT_CONFIG_VALUES } from '../../shared/config-enums.js';

const own = (o, k) => Object.hasOwn(o, k);
const object = o => o !== null && typeof o === 'object' && !Array.isArray(o)
  && [Object.prototype, null].includes(Object.getPrototypeOf(o));
const presence = (o, k) => !own(o, k) ? 'MISSING' : o[k] === undefined ? 'UNDEFINED'
  : o[k] === null ? 'NULL' : o[k] === '' ? 'EMPTY_STRING' : o[k] === false ? 'FALSE' : o[k] === 0 ? 'ZERO' : 'PRESENT';
const primitive = v => v == null || ['string', 'number', 'boolean'].includes(typeof v);
const paths = [
  'api.model', 'api.baseUrl', 'api.provider', 'api.temperature', 'api.timeoutMs',
  'api.thinkingMode', 'api.thinkingEffort', 'api.thinkingBudget',
  'memory.useChatModel', 'memory.provider', 'memory.model', 'dshFallback.reviewModel',
  'taskBridge.notificationOrganizer.model', 'taskBridge.notificationOrganizer.baseUrl', 'taskBridge.notificationOrganizer.timeoutMs',
  'webSearch.deepseek.model', 'webSearch.deepseek.baseUrl', 'webSearch.deepseek.timeoutMs'
];
const parameterNames = ['temperature', 'maxTokens', 'timeoutMs', 'protocol', 'responseFormat', 'tools', 'stream',
  'thinkingMode', 'thinkingEffort', 'thinkingBudget'];
// Only known data properties are read. Never traverse credentials, Prompt or messages.
// Invalid input errors are fixed codes: do not copy names, values or exceptions out.
const data = (o, k) => {
  const d = Object.getOwnPropertyDescriptor(o, k);
  if (!d) return { found: false };
  if (!own(d, 'value')) throw Error('data-properties-required');
  return { found: true, value: d.value };
};
function project(source, selected) {
  if (!object(source)) throw Error('object-required');
  const out = {};
  for (const path of selected) {
    const parts = path.split('.'); let from = source, to = out;
    for (let i = 0; i < parts.length; i++) {
      if (!object(from)) throw Error('object-required');
      const entry = data(from, parts[i]);
      if (!entry.found) break;
      if (i === parts.length - 1) {
        if (!primitive(entry.value)) throw Error('scalar-required');
        to[parts[i]] = entry.value;
      } else {
        if (entry.value == null) break;
        if (!object(entry.value)) throw Error('object-required');
        from = entry.value; to = to[parts[i]] ||= {};
      }
    }
  }
  return out;
}
// Shared data-only projection for isolated management adapters. Never discovers config.
export const projectModelConfigSnapshot = source => project(source, paths);
export const projectModelConfigContext = source => project(source, ['phase', 'evaluationModel']);
export const projectModelConfigCaller = source => project(source, ['model', 'baseUrl', 'timeoutMs', 'maxTokens']);
const aggregate = rows => rows.some(r => r.inScope && r.status === 'INVALID') ? 'INVALID'
  : rows.some(r => r.inScope && r.status === 'INDETERMINATE') ? 'INDETERMINATE' : 'VALID';

/** candidate.snapshot is a COMPLETE replacement simulation, never a merge.
 * candidate.parameters are desired parameter assertions, never applied overrides.
 * context.caller contains explicit WP3 caller inputs. scope defaults to complete.
 * No external preview, PREPARED or caller-supplied verification is trusted. */
export function validateModelConfigCombination(input = {}) {
  let callSiteId, snapshot, context, caller, candidate, parameters, scope, description;
  let candidateSnapshot = false, snapshotProvided = false, unknownParameters = false;
  try {
    if (!object(input)) throw Error('object-required');
    callSiteId = data(input, 'callSiteId').value;
    if (typeof callSiteId !== 'string' || !(description = getCallSiteConfigDescription(callSiteId)))
      return failure('UNKNOWN_CALL_SITE');
    scope = data(input, 'scope').value ?? 'complete-combination';
    if (!['complete-combination', 'deterministic-subset'].includes(scope)) return failure('INVALID_CHECK_SCOPE');
    const snap = data(input, 'snapshot');
    snapshotProvided = snap.found && snap.value !== undefined && snap.value !== null;
    snapshot = snapshotProvided ? project(snap.value, paths) : undefined;
    const ctx = data(input, 'context');
    context = ctx.value == null ? {} : project(ctx.value, ['phase', 'evaluationModel']);
    const rawCaller = ctx.value == null ? {} : data(ctx.value, 'caller').value;
    caller = rawCaller == null ? {} : project(rawCaller, ['model', 'baseUrl', 'timeoutMs', 'maxTokens']);
    const rawCandidate = data(input, 'candidate');
    candidate = rawCandidate.value == null ? {} : rawCandidate.value;
    if (!object(candidate)) throw Error('object-required');
    const replacement = data(candidate, 'snapshot');
    if (replacement.found) {
      snapshot = project(replacement.value, paths);
      snapshotProvided = candidateSnapshot = true;
    }
    const rawParameters = data(candidate, 'parameters');
    parameters = rawParameters.found ? project(rawParameters.value, parameterNames) : {};
    // Unknown names are counted only; never reflected (even malicious names).
    unknownParameters = Reflect.ownKeys(candidate).some(k => !['snapshot', 'parameters'].includes(k))
      || rawParameters.found && Reflect.ownKeys(rawParameters.value).some(k => !parameterNames.includes(k));
  } catch { return failure('INVALID_DATA_INPUT'); }

  const preview = previewEffectiveConfig({ callSiteId, snapshot, context, caller, inputSource: 'caller' });
  const policy = description.policy;
  const client = policy.clientId;
  const rows = [];
  const baseSource = description.client.sourceRefs;
  function add(ruleId, layer, fields, status, reason, options = {}) {
    const inScope = options.completeOnly !== true || scope === 'complete-combination';
    rows.push({ ruleId, layer, fields: fields.map(k => `${client}.${k}`), status,
      kind: options.kind || (status === 'INVALID' ? 'ERROR' : status === 'INDETERMINATE' ? 'UNVERIFIED' : status === 'NOT_APPLICABLE' ? 'NOT_APPLICABLE' : 'PASS'),
      reason, sourceRefs: options.sourceRefs || baseSource,
      evidenceType: options.evidenceType || 'SOURCE_CONTRACT', constraintClass: options.constraintClass || 'IMPLEMENTATION_LIMIT',
      checkScope: options.completeOnly ? 'complete-combination' : 'deterministic-subset', inScope,
      blocksCombination: inScope && ['INVALID', 'INDETERMINATE'].includes(status),
      limitations: options.limitations || ['management-only; not runtime or Provider verification'] });
  }
  const f = key => preview.fields.find(row => row.fieldId === `${client}.${key}`);
  const api = snapshot?.api || {};
  const branch = client === 'memory' ? f('model').branch : null;
  add('explicit-snapshot', 'PARAMETER', [], snapshotProvided ? 'VALID' : 'INDETERMINATE',
    snapshotProvided ? candidateSnapshot ? 'complete-replacement-candidate-simulation' : 'explicit-unverified-snapshot' : 'snapshot-missing; no-current-instance-assumed');
  if (unknownParameters) add('unrecognized-candidate', 'CLIENT', [], 'INDETERMINATE', 'unknown-candidate-fields; names-and-values-suppressed', { kind: 'NOT_IMPLEMENTED' });

  if (client === 'memory') {
    add('memory-branch', 'DOMAIN', ['dedicated-model'], branch === 'UNKNOWN' ? 'INDETERMINATE' : 'VALID',
      branch === 'UNKNOWN' ? 'branch-condition-missing' : branch === 'dedicated-provider' ? 'explicit-false-selects-dedicated; no-global-thinking; fixed-180000ms' : 'follow-chat; fixed-temperature-0.2; no-outer-retry',
      { sourceRefs: ['src/bot/chat/orchestrator.js#Orchestrator.#requestMemory'] });
    if (branch === 'dedicated-provider') add('dedicated-provider-binding', 'SECURITY', ['provider', 'credential', 'endpoint'], 'INDETERMINATE',
      'requires-currentProviders-and-complete-binding; credentials-not-inspected', { completeOnly: true, constraintClass: 'SAFETY_BOUNDARY', sourceRefs: ['src/bot/chat/orchestrator.js#Orchestrator.#requestMemory'] });
  }
  if (callSiteId === 'personality-phase-generation') {
    const validPhase = ['digest', 'plan', 'evaluate', 'observe'].includes(context.phase);
    add('personality-phase', 'DOMAIN', ['output-limit', 'model'], !own(context, 'phase') || context.phase === undefined ? 'INDETERMINATE' : validPhase ? 'VALID' : 'INVALID',
      validPhase ? 'phase-has-current-domain-policy' : 'missing-or-unsupported-phase', { sourceRefs: ['src/models/personality-research.js#buildPersonalityPrompt'] });
  }

  const model = f('model');
  if (model?.resolutionStatus === 'RESOLVED') {
    const valid = typeof model.value === 'string' && Boolean(model.value.trim());
    const notification = client !== 'notification' || model.value.length <= 100 && /^deepseek[-/][a-zA-Z0-9/_.-]+$/.test(model.value);
    add('model-input', 'PARAMETER', ['model'], valid && notification ? 'VALID' : 'INVALID',
      valid && notification ? 'resolved-model-input-has-required-form; existence-not-verified' : 'model-missing-empty-or-rejected-by-client', { sourceRefs: model.sourceRef });
  } else add('model-input', 'PARAMETER', ['model'], 'INDETERMINATE', 'model-not-resolved; declarations-are-not-final-models');
  if (client === 'chat' || client === 'memory') {
    const declared = model?.declaredValue;
    add('model-declaration', 'PARAMETER', ['model'], typeof declared === 'string' && declared.trim() ? 'VALID' : 'INDETERMINATE', 'declaration-form-only; dynamic-model-selection-not-validated');
    // A conditional model must not prevent a deliberately scoped check of base
    // parameters; it does prevent complete validation.
    const modelRule = rows.find(r => r.ruleId === 'model-input');
    modelRule.checkScope = 'complete-combination'; modelRule.inScope = scope === 'complete-combination';
    modelRule.blocksCombination = modelRule.inScope;
  }
  if (['structured'].includes(client)) {
    add('model-only-override', 'DOMAIN', ['model', 'endpoint', 'credential'], model.resolutionStatus === 'RESOLVED' ? 'VALID' : 'INDETERMINATE',
      'WP3-model-source-only; domain-model-override-never-rebinds-endpoint-or-credential', { sourceRefs: ['src/runtime/app.js#createApp', 'src/runtime/dsh-fallback.js#createDshFallback'] });
  }

  // Endpoint validation here is format-only for clients with explicit URL guards.
  // No endpoint identity or authorization policy is duplicated.
  const section = client === 'notification' ? snapshot?.taskBridge?.notificationOrganizer || {}
    : client === 'responses-search' ? snapshot?.webSearch?.deepseek || {} : api;
  if (client === 'structured' || client === 'notification') {
    const raw = client === 'notification' ? section.baseUrl || 'https://api.deepseek.com' : api.baseUrl;
    // Reuse the single shared endpoint format/trust policy instead of duplicating lists.
    const valid = modelEndpointPolicy(raw, { requireTrusted: true, maxLength: client === 'notification' ? 1000 : 2048 }).ok;
    add('endpoint-format', 'PARAMETER', ['endpoint'], !snapshotProvided ? 'INDETERMINATE' : valid ? 'VALID' : 'INVALID', 'client-url-format-only; not-credential-binding');
  } else add('endpoint-binding', 'COMBINATION', ['endpoint', 'provider'], 'INDETERMINATE', 'endpoint-binding-or-selection-not-validated', { completeOnly: true });

  for (const field of preview.fields.filter(row => row.clientConsumption === 'NOT_CONSUMED' && !row.fieldId.endsWith('independent-binding'))) {
    add(`ignored-${field.fieldId}`, 'CLIENT', [field.fieldId.slice(client.length + 1)], 'NOT_APPLICABLE', 'saved-field-not-consumed; presence-is-not-effectiveness');
  }
  if (['notification', 'responses-search', 'provider-test', 'vision-probe'].includes(client))
    add('independent-client-config', 'CLIENT', ['temperature', 'thinking', 'timeout'], 'NOT_APPLICABLE', 'global-chat-parameters-are-not-inherited-by-this-client');
  const timeout = f('timeout');
  add('timeout-policy', 'CLIENT', ['timeout'], timeout?.resolutionStatus === 'RESOLVED' && (timeout.value === null || Number.isFinite(timeout.value) && timeout.value >= 0) ? 'VALID' : 'INDETERMINATE',
    client === 'structured' ? 'domain-signal-only; null-means-not-supplied; api.timeoutMs-not-consumed' : 'WP3-client-specific-timeout-rule; no-universal-timeout-default',
    { sourceRefs: timeout?.sourceRef || baseSource });
  if (client === 'vision-probe' && own(caller, 'timeoutMs')) add('vision-timeout-domain', 'PARAMETER', ['timeout'],
    typeof caller.timeoutMs === 'number' && Number.isInteger(caller.timeoutMs) && caller.timeoutMs >= 0 && caller.timeoutMs <= 4294967295 ? 'VALID' : 'INVALID',
    'AbortSignal.timeout-requires-uint32-milliseconds; scan-does-not-clamp-caller-input', { sourceRefs: ['src/models/vision-scan.js#detectModelVisionOnce'] });
  if (client === 'structured' && timeout.value === null) add('private-review-no-signal', 'CLIENT', ['timeout'], 'VALID', 'current-private-review-port-supplies-no-signal', { kind: 'WARNING' });
  const chatLike = ['chat', 'memory'].includes(client);
  if (chatLike) {
    const temp = f(client === 'chat' && callSiteId === 'chat-connectivity-test' ? 'test-temperature' : 'temperature');
    add('temperature-base', 'PARAMETER', ['temperature'], Number.isFinite(temp?.baseValue) ? 'VALID' : 'INDETERMINATE',
      'finite-numeric-conversion-only; no-universal-0..2-range; later-removal-possible');
    if (client === 'chat' && own(api, 'temperature') && !Number.isFinite(Number(api.temperature)))
      add('temperature-omission', 'CLIENT', ['temperature'], 'VALID', 'non-finite-saved-temperature-is-omitted-by-client', { kind: 'WARNING' });
    const mapping = f('thinking')?.baseMapping;
    add('thinking-temperature', 'COMBINATION', ['thinking', 'temperature'], mapping ? 'VALID' : branch === 'dedicated-provider' ? 'NOT_APPLICABLE' : 'INDETERMINATE',
      mapping ? mapping.omitTemperature ? 'built-in-mapping-removes-temperature; not-an-error; degrade-may-restore' : 'built-in-mapping-does-not-remove-temperature'
        : branch === 'dedicated-provider' ? 'dedicated-api-does-not-copy-global-thinking' : 'base-mapping-unavailable', { sourceRefs: ['src/models/thinking.js#buildThinkingParams', 'src/models/llm.js#requestCompletion'] });
    for (const [key, allowed] of [['thinkingMode', THINKING_MODES], ['thinkingEffort', THINKING_EFFORT_CONFIG_VALUES]]) {
      if (own(api, key) && !(client === 'memory' && branch === 'dedicated-provider')) {
        const normalized = String(api[key] ?? '').trim().toLowerCase();
        if (!allowed.includes(normalized)) add(`normalized-${key}`, 'CLIENT', ['thinking'], 'VALID', 'unrecognized-saved-enum-normalizes-to-client-default; not-a-provider-support-claim', { kind: 'WARNING', sourceRefs: ['src/models/thinking.js#resolveThinkingRequest'] });
      }
    }
    add('output-limit-base', 'PARAMETER', ['output-limit'], Number.isFinite(f('output-limit')?.baseValue) || f('output-limit')?.baseValue === null ? 'VALID' : 'INDETERMINATE',
      'caller-maxTokens-positive-floor-otherwise-omit; api.maxTokens-not-consumed');
    add('dynamic-attempt', 'COMBINATION', ['endpoint-pool', 'request-transforms', 'model', 'thinking', 'temperature'], 'INDETERMINATE',
      branch === 'dedicated-provider' ? 'pool-and-modality-bypassed; Skill-and-parameter-degrade-remain' : 'pool-modality-Skill-retry-fallback-and-degrade-not-executed', { completeOnly: true });
  }

  // Candidate assertions are separate from a simulated snapshot. They cannot
  // introduce call-site/purpose/phase override layers or build a request body.
  for (const key of parameterNames.filter(k => own(parameters, k))) {
    const requested = parameters[key];
    const fieldKey = { maxTokens: 'output-limit', timeoutMs: 'timeout', responseFormat: 'json-format', thinkingMode: 'thinking', thinkingEffort: 'thinking', thinkingBudget: 'thinking' }[key] || key;
    const numeric = ['temperature', 'maxTokens', 'timeoutMs', 'thinkingBudget'].includes(key);
    const enumValues = { protocol: ['chat-completions', 'responses'], responseFormat: ['omitted', 'json_object', 'json_schema'], tools: ['omitted', 'tool-calling', 'web_search'], thinkingMode: THINKING_MODES, thinkingEffort: THINKING_EFFORT_CONFIG_VALUES }[key];
    const shape = key === 'timeoutMs' && client === 'structured' && requested === null && f('timeout')?.value === null ? true
      : numeric ? typeof requested === 'number' && Number.isFinite(requested)
      : key === 'stream' ? typeof requested === 'boolean' : enumValues.includes(requested);
    if (!shape) { add(`candidate-${key}`, 'PARAMETER', [fieldKey], 'INVALID', 'desired-parameter-has-unrepresentable-type-or-enum; assertion-is-not-client-coercion',
      { evidenceType: 'MANAGEMENT_ASSERTION_CONTRACT', sourceRefs: ['src/models/model-config-validator.js#parameterNames'] }); continue; }
    if (key === 'temperature' && ['provider-test', 'vision-probe', 'responses-search'].includes(client)
      || key === 'maxTokens' && client === 'responses-search') {
      add(`candidate-${key}`, 'CLIENT', [fieldKey], 'INVALID', 'current-request-builder-omits-this-parameter; no-configurable-port'); continue;
    }
    if (key === 'protocol') { add('candidate-protocol', 'CLIENT', ['protocol'], requested === description.client.protocol ? 'VALID' : 'INVALID', 'current-client-protocol-is-fixed; no-protocol-switch'); continue; }
    if (key === 'responseFormat') {
      const expected = client === 'structured' || client === 'notification' ? 'json_object' : 'omitted';
      add('candidate-response-format', 'COMBINATION', ['json-format'], requested === expected ? 'VALID' : 'INVALID', 'json_object-is-not-json_schema; no-generic-schema-output-port'); continue;
    }
    if (key === 'tools') {
      const expected = client === 'responses-search' ? 'web_search' : 'omitted';
      add('candidate-tools', 'CLIENT', ['tools'], chatLike ? 'INDETERMINATE' : requested === expected ? 'VALID' : 'INVALID', chatLike ? 'tool-definitions-and-authorizations-not-provided-or-executed' : 'only-current-client-tool-shape-is-supported'); continue;
    }
    if (key.startsWith('thinking')) {
      add(`candidate-${key}`, 'CLIENT', ['thinking'], chatLike ? 'INDETERMINATE' : 'INVALID',
        chatLike ? 'desired-thinking-assertion-not-applied; use-explicit-snapshot-for-base-mapping' : 'no-configurable-thinking-port-in-this-client'); continue;
    }
    const catalogField = keyName => description.fields.find(field => field.fieldId === `${client}.${keyName}`);
    const temperatureLiteral = catalogField(key === 'test-temperature' ? 'test-temperature' : 'temperature')?.defaultSource?.literal;
    const fixed = key === 'stream' ? false : key === 'temperature'
      ? client === 'memory'
        ? (typeof temperatureLiteral === 'number' ? temperatureLiteral : 0.2)
        : callSiteId === 'chat-connectivity-test' || client === 'structured' || client === 'notification'
          ? (typeof temperatureLiteral === 'number' ? temperatureLiteral : 0)
          : undefined
      : f(fieldKey)?.resolutionStatus === 'RESOLVED' ? f(fieldKey).value : undefined;
    if (fixed !== undefined) add(`candidate-${key}`, 'CLIENT', [fieldKey], Object.is(requested, fixed) ? 'VALID' : 'INVALID',
      'desired-parameter-must-match-current-fixed-or-resolved-contract; no-override-applied');
    else if (chatLike && key === 'maxTokens' && Object.is(requested, f('output-limit')?.baseValue))
      add(`candidate-${key}`, 'CLIENT', [fieldKey], 'VALID', 'matches-base-caller-output-limit; later-transforms-unknown');
    else if (chatLike && key === 'temperature' && Object.is(requested, f('temperature')?.baseValue))
      add(`candidate-${key}`, 'CLIENT', [fieldKey], 'VALID', 'matches-base-temperature-only; later-transforms-unknown');
    else add(`candidate-${key}`, 'CLIENT', [fieldKey], 'INDETERMINATE', 'desired-parameter-not-resolved-or-not-applied; no-new-override-layer');
  }
  if (client === 'responses-search' && ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'].includes(model?.value)) add('responses-alias-search', 'COMBINATION', ['model', 'tools', 'protocol'], 'VALID',
    'existing-default-or-alias-may-conflict-with-documentation-snapshot-search-scope; no-live-failure-inferred',
    { kind: 'WARNING', sourceRefs: ['src/models/model-config-catalog.js#risks'] });
  add('domain-invariants', 'DOMAIN', [], 'INDETERMINATE', 'applicable-response-source-version-and-commit-invariants-remain-original-domain-owned',
    { completeOnly: true, constraintClass: 'DOMAIN_INVARIANT', sourceRefs: policy.domainValidationRefs });
  add('authorization-boundaries', 'SECURITY', ['credential'], 'INDETERMINATE',
    client === 'provider-test' ? 'credential-send-authorization-not-evaluated; original-exact-endpoint-binding-contract-only'
      : 'Owner-source-tool-Controller-and-external-approval-not-evaluated',
    { completeOnly: true, constraintClass: 'SAFETY_BOUNDARY', sourceRefs: client === 'provider-test'
      ? ['src/models/provider-test-binding.js#resolveProviderTestInput'] : description.constraints.find(c => c.constraintId === 'authorization-boundaries').sourceRefs });
  add('provider-capability', 'COMBINATION', ['model', 'protocol'], 'INDETERMINATE',
    client === 'vision-probe' ? 'image-model-capability-not-verified' : client === 'responses-search' ? 'Responses-and-native-search-support-not-verified' : 'model-existence-and-provider-parameter-support-not-verified', { completeOnly: true });
  add('remaining-rules', 'CLIENT', [], 'INDETERMINATE', 'not-a-complete-schema; unimplemented-catalog-fields-and-business-material-rules-not-evaluated', { completeOnly: true, kind: 'NOT_IMPLEMENTED' });
  const conclusionFor = requestedScope => aggregate(rows.map(r => ({ ...r, inScope: r.checkScope === 'deterministic-subset' || requestedScope === 'complete-combination' })));
  return { schemaVersion: 1, callSiteId, clientId: client, status: aggregate(rows), scope,
    scopeDefinition: 'deterministic-subset checks explicit forms, known base rules and desired assertions; complete-combination additionally requires runtime/domain/Provider facts',
    conclusions: { deterministicSubset: conclusionFor('deterministic-subset'), completeCombination: conclusionFor('complete-combination') },
    candidateMode: candidateSnapshot ? 'COMPLETE_SNAPSHOT_REPLACEMENT_SIMULATION' : 'NO_SNAPSHOT_OVERRIDE',
    parameterMode: 'DESIRED_ASSERTIONS_ONLY_NOT_APPLIED', inputSource: preview.inputSource,
    verification: { provider: 'NOT_RUN', runtime: 'NOT_RUN', wireConfig: 'NOT_RUN', authorization: 'NOT_EVALUATED', prepared: 'NOT_IMPLEMENTED' },
    inputPresence: { snapshot: snapshotProvided ? 'PRESENT' : 'MISSING', parameters: Object.fromEntries(parameterNames.filter(k => own(parameters, k)).map(k => [k, presence(parameters, k)])),
      context: Object.fromEntries(['phase', 'evaluationModel'].map(k => [k, presence(context, k)])),
      caller: Object.fromEntries(['model', 'baseUrl', 'timeoutMs', 'maxTokens'].map(k => [k, presence(caller, k)])),
      consumed: { temperature: presence(api, 'temperature'), timeoutMs: presence(section, 'timeoutMs'), memoryBranch: presence(snapshot?.memory || {}, 'useChatModel') } },
    rules: rows, executedRules: rows.filter(r => ['VALID', 'INVALID'].includes(r.status)).map(r => r.ruleId),
    uncoveredRules: rows.filter(r => r.status === 'INDETERMINATE').map(r => ({ ruleId: r.ruleId, inScope: r.inScope, kind: r.kind })),
    previewSupport: { statuses: preview.counts, notImplementedFieldIds: preview.notImplemented },
    authority: 'MANAGEMENT_VALIDATION_ONLY_NOT_EXECUTION_OR_PERMISSION' };
}
function failure(code) {
  return { schemaVersion: 1, status: 'INVALID', error: code, rules: [{ ruleId: 'input-contract', layer: 'PARAMETER', fields: [],
    status: 'INVALID', kind: 'ERROR', reason: code, sourceRefs: ['src/models/model-config-validator.js#validateModelConfigCombination'],
    evidenceType: 'MANAGEMENT_INPUT_CONTRACT', constraintClass: 'IMPLEMENTATION_LIMIT', checkScope: 'deterministic-subset', inScope: true, blocksCombination: true,
    limitations: ['input-error-only; no-runtime-evaluation'] }],
    verification: { provider: 'NOT_RUN', runtime: 'NOT_RUN', wireConfig: 'NOT_RUN', authorization: 'NOT_EVALUATED', prepared: 'NOT_IMPLEMENTED' },
    authority: 'MANAGEMENT_VALIDATION_ONLY_NOT_EXECUTION_OR_PERMISSION' };
}

// Future management contract only. No config, store, client, credential or runtime imports.
import { getCallSiteConfigDescription } from './model-config-catalog.js';
import { validateModelConfigCombination } from './model-config-validator.js';
import { validNotificationInstructions } from './notification-prompt-fragment.js';
import { THINKING_EFFORTS } from './thinking.js';

const own = (o, k) => Object.hasOwn(o, k);
const plain = o => o !== null && typeof o === 'object' && !Array.isArray(o)
  && [Object.prototype, null].includes(Object.getPrototypeOf(o));
const fail = code => { throw Object.assign(Error('managed-contract-input'), { code }); };
const presence = (o, k) => !own(o, k) ? 'MISSING' : o[k] === undefined ? 'UNDEFINED' : o[k] === null ? 'NULL'
  : o[k] === '' ? 'EMPTY_STRING' : o[k] === false ? 'FALSE' : o[k] === 0 ? 'ZERO' : 'PRESENT';
// Unknown keys are rejected before reading their values; accessors never run.
function record(o, allowed, required = [], code = 'INVALID_STRUCTURE') {
  if (!plain(o)) fail(code);
  const keys = Reflect.ownKeys(o);
  if (keys.length > 32 || keys.some(k => typeof k !== 'string' || !allowed.includes(k))) fail(code);
  const out = {};
  for (const k of keys) {
    const d = Object.getOwnPropertyDescriptor(o, k);
    if (!d || !own(d, 'value')) fail(code);
    out[k] = d.value;
  }
  if (required.some(k => !own(out, k))) fail(code);
  return out;
}
function list(o, max, code) {
  if (!Array.isArray(o) || o.length > max || Reflect.ownKeys(o).some(k => k !== 'length' && (typeof k !== 'string' || !/^(0|[1-9]\d*)$/.test(k) || Number(k) >= o.length))) fail(code);
  const out = [];
  for (let i = 0; i < o.length; i++) {
    const d = Object.getOwnPropertyDescriptor(o, String(i));
    if (!d || !own(d, 'value')) fail(code);
    out.push(d.value);
  }
  return out;
}
const token = v => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,119}$/.test(v);
const protocol = v => ['chat-completions', 'responses'].includes(v);
const aggregate = rows => rows.some(r => r.status === 'INVALID') ? 'INVALID'
  : rows.some(r => r.status === 'INDETERMINATE') ? 'INDETERMINATE' : 'VALID';
const verification = () => ({ publication: 'NOT_IMPLEMENTED', authorization: 'NOT_EVALUATED', runtime: 'NOT_RUN',
  providerCapability: 'NOT_RUN', prepared: 'NOT_IMPLEMENTED', currentReference: 'INDETERMINATE' });

// This whitelist is narrower than WP2 and is never an execution parameter schema.
const numericRules = {
  'chat.output-limit': { type: 'integer', minimum: 1, maximum: null, rangeBasis: 'exact-model-capability-required' },
  'chat.temperature': { type: 'number', minimum: null, maximum: null, rangeBasis: 'finite-only; no-universal-provider-temperature-range' },
  'chat.timeout': { type: 'integer', minimum: 5000, maximum: 2147483647, rangeBasis: 'client-lower-bound-and-management-timer-safety-upper-bound' },
  'notification.timeout': { type: 'integer', minimum: 250, maximum: 10000, rangeBasis: 'dedicated-organizer-integer-clamp-range' },
  'responses-search.timeout': { type: 'integer', minimum: 10000, maximum: 2147483647, rangeBasis: 'client-lower-bound-and-management-timer-safety-upper-bound' }
};
function fieldContract(f) {
  let qualification = 'IMPLEMENTATION_UNSUPPORTED', reason = 'NOT_IN_INITIAL_MANAGEMENT_SET', rule = null;
  if (own(numericRules, f.fieldId)) {
    qualification = f.fieldId === 'chat.output-limit' ? 'CONDITIONAL' : 'MANAGEABLE_CANDIDATE'; reason = f.fieldId === 'chat.output-limit' ? 'EXACT_OUTPUT_LIMIT_CAPABILITY_REQUIRED' : 'FUTURE_TYPED_PARAMETER_ONLY'; rule = numericRules[f.fieldId];
  } else if (f.fieldId === 'notification.instructions') {
    qualification = 'MANAGEABLE_CANDIDATE'; reason = 'STATIC_PRESENTATION_PREFERENCE_ONLY'; rule = { type: 'static-text', maximum: 6000, serializedBytes: 12000 };
  } else if (f.fieldId === 'chat.thinking') {
    qualification = 'CONDITIONAL'; reason = 'ACTUAL_DIALECT_TRANSFORMS_AND_DEGRADE_REQUIRED';
    rule = { type: 'thinking-effort-subset', enum: [...THINKING_EFFORTS], shape: 'SET {effort}; budget/mode-not-opened',
      disableMeaning: 'request-effort-off; adapter-may-not-express-off' };
  } else if (f.evidenceStatus === 'PROPOSED') reason = 'ORIGINAL_PROPOSAL_NOT_IMPLEMENTED';
  else if (['structured.evaluation-model', 'structured.review-model'].includes(f.fieldId)) {
    qualification = 'FIXED_BY_DOMAIN'; reason = 'ORIGINAL_DOMAIN_MODEL_POLICY_NOT_MIGRATED';
  }
  else if (f.valueType === 'credential-reference' || f.valueType === 'endpoint-reference' || f.valueType === 'provider-reference' || f.valueType === 'model-reference') {
    qualification = 'SAFETY_RESTRICTED'; reason = 'USE_CONTROLLED_BINDING_OR_ORIGINAL_DOMAIN_POLICY';
  } else if (f.valueType === 'prompt-reference' || f.valueType === 'extension-reference') {
    qualification = 'SAFETY_RESTRICTED'; reason = 'ORIGINAL_DOMAIN_OR_EXTENSION_AUTHORITY_REQUIRED';
  } else if (f.fixedConstraints.length || ['memory.timeout', 'structured.evaluation-model', 'structured.review-model'].includes(f.fieldId)) {
    qualification = 'FIXED_BY_DOMAIN'; reason = 'CURRENT_DOMAIN_OR_IMPLEMENTATION_AUTHORITY';
  } else if (f.adapterSupport.callSiteConsumption === 'NOT_CONSUMED') reason = 'CLIENT_DOES_NOT_CONSUME_FIELD';
  const operations = rule ? rule.type === 'thinking-effort-subset' ? ['INHERIT', 'SET', 'DISABLE'] : ['INHERIT', 'SET'] : [];
  return { fieldId: f.fieldId, clientId: f.clientId, sourceRefs: f.sourceRefs,
    legacy: { consumption: f.adapterSupport.callSiteConsumption, configurable: f.currentConfigurable, configPaths: f.configPaths },
    qualification, reason, rule, operations, clearAllowed: false,
    constraintIds: f.fixedConstraints, supportedCallSiteIds: f.supportedCallSiteIds,
    implementation: 'FUTURE_CONTRACT_ONLY', writeAuthority: 'NOT_GRANTED' };
}
export function getManagedCallSiteContract(callSiteId) {
  const d = getCallSiteConfigDescription(callSiteId);
  // 非 Managed 消费者的调用点（例如 B 站字幕、AVTool 转写）没有受管字段契约；
  // 返回 null 让调用方跳过，而不是在缺描述时解引用 d.policy。
  if (!d) return null;
  const bindingQualification = d.policy.clientId === 'provider-test' ? 'SAFETY_RESTRICTED'
    : d.policy.clientId === 'vision-probe' ? 'IMPLEMENTATION_UNSUPPORTED'
    : ['personality-phase-generation', 'dsh-fallback-risk-review'].includes(callSiteId) ? 'FIXED_BY_DOMAIN'
    : d.policy.clientId === 'structured' ? 'MANAGEABLE_CANDIDATE' : 'CONDITIONAL';
  return structuredClone({ contractVersion: 1, callSiteId, clientId: d.policy.clientId, protocol: d.client.protocol,
    sourceCatalog: { module: 'src/models/model-config-catalog.js', schemaVersion: d.schemaVersion },
    management: 'FUTURE_CONTRACT_ONLY', publication: 'NOT_IMPLEMENTED', writeAuthority: 'NOT_GRANTED',
    scopes: ['BASELINE', 'CALL_SITE'], clientScope: 'COMPATIBILITY_ONLY', purposeScope: 'QUERY_ONLY',
    baselineCallSiteIds: d.client.callSiteIds,
    fields: d.fields.map(f => { const c = fieldContract(f); return f.fieldId === 'chat.output-limit' && callSiteId !== 'chat-agent-completion' ? { ...c, qualification: 'IMPLEMENTATION_UNSUPPORTED', operations: [], rule: null } : c; }),
    binding: { qualification: bindingQualification, operations: ['INHERIT', 'SET'],
      reason: 'controlled-reference-only; existing-domain-runtime-and-test-authorization-retained',
      authorizationSourceRefs: d.fields.find(f => f.valueType === 'credential-reference')?.sourceRefs || [] },
    constraints: d.constraints.map(c => ({ constraintId: c.constraintId, kind: c.kind, ordinaryOverride: c.ordinaryOverride, sourceRefs: c.sourceRefs })) });
}

function referenceInput(input) {
  const ref = record(input, ['providerId', 'providerRevision', 'modelId', 'protocol', 'bindingRevision'], ['providerId', 'modelId', 'protocol'], 'INVALID_REFERENCE_STRUCTURE');
  if (!token(ref.providerId) || !token(ref.modelId) || !protocol(ref.protocol)
    || ['providerRevision', 'bindingRevision'].some(k => own(ref, k) && !token(ref[k]))) fail('INVALID_REFERENCE_STRUCTURE');
  return ref;
}
function directoryInput(input) {
  const d = record(input, ['contractVersion', 'provenance', 'providers'], ['contractVersion', 'providers'], 'INVALID_DIRECTORY_STRUCTURE');
  if (d.contractVersion !== 1 || own(d, 'provenance') && !['SYNTHETIC_FIXTURE', 'UNVERIFIED_SNAPSHOT'].includes(d.provenance)) fail('INVALID_DIRECTORY_STRUCTURE');
  const providers = list(d.providers, 64, 'INVALID_DIRECTORY_STRUCTURE').map(raw => {
    const p = record(raw, ['providerId', 'revision', 'state', 'modelIds', 'bindings'], ['providerId'], 'INVALID_DIRECTORY_STRUCTURE');
    if (!token(p.providerId) || own(p, 'revision') && !token(p.revision) || own(p, 'state') && !['ACTIVE', 'REVOKED', 'UNKNOWN'].includes(p.state)) fail('INVALID_DIRECTORY_STRUCTURE');
    if (own(p, 'modelIds')) {
      p.modelIds = list(p.modelIds, 128, 'INVALID_DIRECTORY_STRUCTURE');
      if (!p.modelIds.every(token) || new Set(p.modelIds).size !== p.modelIds.length) fail('INVALID_DIRECTORY_STRUCTURE');
    }
    if (own(p, 'bindings')) p.bindings = list(p.bindings, 8, 'INVALID_DIRECTORY_STRUCTURE').map(rawBinding => {
      const b = record(rawBinding, ['revision', 'protocol', 'endpointRef', 'credentialRef', 'state', 'credentialState'], ['protocol'], 'INVALID_DIRECTORY_STRUCTURE');
      if (!protocol(b.protocol) || ['revision', 'endpointRef', 'credentialRef'].some(k => own(b, k) && !token(b[k]))
        || own(b, 'state') && !['ACTIVE', 'REVOKED', 'UNKNOWN'].includes(b.state)
        || own(b, 'credentialState') && !['ASSOCIATED', 'REVOKED', 'UNKNOWN'].includes(b.credentialState)) fail('INVALID_DIRECTORY_STRUCTURE');
      return b;
    });
    return p;
  });
  return { provenance: d.provenance || 'UNVERIFIED_SNAPSHOT', providers };
}

/** All IDs are compared in memory and never reflected or hashed in the result.
 * SYNTHETIC_FIXTURE admits only a simulated declaration check, never trust.
 * No production trust attestor exists in this package. */
export function validateProviderModelReference(input = {}) {
  const checks = [];
  let contract, ref, directory;
  const add = (ruleId, status, reason) => checks.push({ ruleId, status, reason });
  try {
    const args = record(input, ['callSiteId', 'reference', 'directorySnapshot'], ['callSiteId', 'reference']);
    contract = getManagedCallSiteContract(args.callSiteId);
    if (!contract) fail('UNKNOWN_CALL_SITE');
    ref = referenceInput(args.reference);
    add('reference-structure', 'VALID', 'CONTROLLED_REFERENCE_FORM_ONLY');
    add('client-protocol', ref.protocol === contract.protocol ? 'VALID' : 'INVALID', 'PROTOCOL_MUST_MATCH_ORIGINAL_CLIENT');
    if (!own(args, 'directorySnapshot') || args.directorySnapshot === undefined) {
      add('directory-source', 'INDETERMINATE', 'DIRECTORY_SNAPSHOT_MISSING');
    } else {
      directory = directoryInput(args.directorySnapshot);
      add('directory-source', directory.provenance === 'SYNTHETIC_FIXTURE' ? 'VALID' : 'INDETERMINATE',
        directory.provenance === 'SYNTHETIC_FIXTURE' ? 'SYNTHETIC_DECLARATIONS_ONLY' : 'SOURCE_VERSION_REVOCATION_AND_ASSOCIATION_NOT_ATTESTED');
      const matches = directory.providers.filter(p => p.providerId === ref.providerId);
      add('provider-identity', matches.length === 1 ? 'VALID' : 'INVALID', matches.length ? 'PROVIDER_MUST_MATCH_UNIQUELY' : 'PROVIDER_NOT_DECLARED_IN_SNAPSHOT');
      if (matches.length === 1) {
        const p = matches[0];
        add('provider-state', p.state === 'REVOKED' ? 'INVALID' : p.state === 'ACTIVE' ? 'VALID' : 'INDETERMINATE', 'DECLARED_PROVIDER_STATE_ONLY');
        add('provider-revision', !p.revision || !ref.providerRevision ? 'INDETERMINATE' : p.revision === ref.providerRevision ? 'VALID' : 'INVALID', 'EXPECTED_PROVIDER_REVISION_REQUIRED_AND_MUST_MATCH');
        add('model-membership', !p.modelIds ? 'INDETERMINATE' : p.modelIds.includes(ref.modelId) ? 'VALID' : 'INVALID', 'DECLARED_MODEL_MEMBERSHIP_IS_NOT_MODEL_EXISTENCE');
        const bindings = p.bindings?.filter(b => b.protocol === ref.protocol);
        add('protocol-binding', !bindings ? 'INDETERMINATE' : bindings.length === 1 ? 'VALID' : 'INVALID', 'ONE_PROVIDER_OWNED_BINDING_FOR_PROTOCOL_REQUIRED');
        if (bindings?.length === 1) {
          const b = bindings[0];
          add('binding-revision', !b.revision || !ref.bindingRevision ? 'INDETERMINATE' : b.revision === ref.bindingRevision ? 'VALID' : 'INVALID', 'EXPECTED_BINDING_REVISION_REQUIRED_AND_MUST_MATCH');
          add('binding-state', b.state === 'REVOKED' ? 'INVALID' : b.state === 'ACTIVE' ? 'VALID' : 'INDETERMINATE', 'DECLARED_BINDING_STATE_ONLY');
          add('credential-association', b.credentialState === 'REVOKED' ? 'INVALID'
            : b.endpointRef && b.credentialRef && b.credentialState === 'ASSOCIATED' ? 'VALID' : 'INDETERMINATE', 'PROVIDER_METADATA_ASSOCIATION_ONLY_NOT_CREDENTIAL_SEND_AUTHORIZATION');
        }
      }
    }
  } catch (error) { add('input-contract', 'INVALID', safeCode(error)); }
  return { contractVersion: 1, scope: 'DECLARED_REFERENCE_CONTRACT_ONLY', status: aggregate(checks), checks,
    inputSource: directory?.provenance || 'MISSING_OR_INVALID',
    unresolvedRuntimeDependencies: ['trusted-source-authentication', 'current-provider-and-binding-revisions',
      'current-revocation', 'model-protocol-capability', 'credential-send-authorization'],
    verification: verification(), authority: 'NO_CREDENTIAL_OR_REQUEST_AUTHORIZATION' };
}

function safeCode(error) {
  const codes = ['INVALID_STRUCTURE', 'INVALID_REFERENCE_STRUCTURE', 'INVALID_DIRECTORY_STRUCTURE', 'UNKNOWN_CALL_SITE',
    'INVALID_CANDIDATE_STRUCTURE', 'INVALID_SCOPE', 'INVALID_OPERATION_STRUCTURE', 'INVALID_EVALUATION_CONTEXT'];
  return codes.includes(error?.code) ? error.code : 'INVALID_DATA_INPUT';
}
function candidateInput(input) {
  const c = record(input, ['contractVersion', 'callSiteId', 'scope', 'operations', 'binding'], ['contractVersion', 'callSiteId', 'scope', 'operations'], 'INVALID_CANDIDATE_STRUCTURE');
  if (c.contractVersion !== 1) fail('INVALID_CANDIDATE_STRUCTURE');
  c.scope = record(c.scope, ['kind', 'clientId'], ['kind'], 'INVALID_SCOPE');
  if (!['BASELINE', 'CALL_SITE'].includes(c.scope.kind) || c.scope.kind === 'BASELINE' && !own(c.scope, 'clientId')
    || c.scope.kind === 'CALL_SITE' && own(c.scope, 'clientId')) fail('INVALID_SCOPE');
  c.operations = list(c.operations, 16, 'INVALID_OPERATION_STRUCTURE').map(o => record(o, ['fieldId', 'op', 'value'], ['fieldId', 'op'], 'INVALID_OPERATION_STRUCTURE'));
  if (own(c, 'binding')) {
    c.binding = record(c.binding, ['op', 'reference'], ['op'], 'INVALID_REFERENCE_STRUCTURE');
    if (!['INHERIT', 'SET'].includes(c.binding.op) || c.binding.op === 'INHERIT' && own(c.binding, 'reference')
      || c.binding.op === 'SET' && !own(c.binding, 'reference')) fail('INVALID_REFERENCE_STRUCTURE');
    if (c.binding.op === 'SET') c.binding.reference = referenceInput(c.binding.reference);
  }
  return c;
}

/** Does not apply any field operations or merge with legacy configuration.
 * Optional legacySnapshot is evaluated by WP4 as a separate baseline only. */
export function validateManagedCandidate(input = {}) {
  const checks = [], operations = [], affected = new Set();
  let args, candidate, contract, binding = null, baselineValidation = null;
  const add = (ruleId, status, reason, fieldId, valuePresence) => checks.push({ ruleId, status, reason,
    ...(fieldId ? { fieldId } : {}), ...(valuePresence ? { valuePresence } : {}) });
  try {
    args = record(input, ['candidate', 'directorySnapshot', 'context', 'legacySnapshot'], ['candidate']);
    candidate = candidateInput(args.candidate);
    contract = getManagedCallSiteContract(candidate.callSiteId);
    if (!contract) fail('UNKNOWN_CALL_SITE');
    if (candidate.scope.kind === 'BASELINE' && candidate.scope.clientId !== contract.clientId) fail('INVALID_SCOPE');
    if (own(args, 'directorySnapshot') && args.directorySnapshot !== undefined) directoryInput(args.directorySnapshot);
    const context = own(args, 'context') ? record(args.context, ['memoryBranch'], [], 'INVALID_EVALUATION_CONTEXT') : {};
    if (own(context, 'memoryBranch') && !['FOLLOW_CHAT', 'DEDICATED_PROVIDER'].includes(context.memoryBranch)) fail('INVALID_EVALUATION_CONTEXT');
    add('candidate-structure', 'VALID', 'SERIALIZABLE_FUTURE_CONTRACT_NOT_A_LEGACY_PATCH');
    const seen = new Set();
    for (const entry of candidate.operations) {
      const f = contract.fields.find(f => f.fieldId === entry.fieldId);
      if (!f) { add('field-membership', 'INVALID', 'UNKNOWN_OR_OTHER_CALL_SITE_FIELD'); continue; }
      const valuePresence = presence(entry, 'value');
      if (seen.has(f.fieldId)) { add('field-duplicate', 'INVALID', 'DUPLICATE_FIELD_OPERATION', f.fieldId); continue; }
      seen.add(f.fieldId);
      if (!['INHERIT', 'SET', 'DISABLE', 'CLEAR'].includes(entry.op)) { add('operation-enum', 'INVALID', 'UNKNOWN_OPERATION', f.fieldId); continue; }
      if (!f.operations.includes(entry.op)) { add('field-eligibility', 'INVALID', f.qualification + ':' + f.reason, f.fieldId, valuePresence); continue; }
      add('field-eligibility', 'VALID', 'LINKED_FIELD_AND_OPERATION_IN_FUTURE_WHITELIST', f.fieldId);
      if (entry.op !== 'SET' && own(entry, 'value')) { add('operation-value', 'INVALID', 'NON_SET_OPERATION_MUST_NOT_CARRY_VALUE', f.fieldId, valuePresence); continue; }
      if (entry.op === 'SET' && (!own(entry, 'value') || entry.value === undefined)) {
        add('operation-value', 'INVALID', valuePresence === 'UNDEFINED' ? 'VALUE_UNDEFINED' : 'VALUE_REQUIRED', f.fieldId, valuePresence); continue;
      }
      let valid = true;
      if (entry.op === 'SET') {
        if (f.rule.type === 'static-text') { valid = validNotificationInstructions(entry.value);
        } else if (f.rule.type === 'thinking-effort-subset') {
          try { const value = record(entry.value, ['effort'], ['effort']); valid = THINKING_EFFORTS.includes(value.effort); }
          catch { valid = false; }
        } else {
          valid = typeof entry.value === 'number' && Number.isFinite(entry.value)
            && (f.rule.type !== 'integer' || Number.isSafeInteger(entry.value))
            && (f.rule.minimum === null || entry.value >= f.rule.minimum) && (f.rule.maximum === null || entry.value <= f.rule.maximum);
        }
      }
      if (!valid) { add('field-value', 'INVALID', 'TYPE_ENUM_OR_MANAGEMENT_RANGE_CONFLICT', f.fieldId, valuePresence); continue; }
      add('field-value', 'VALID', entry.op === 'INHERIT' ? 'REMOVE_FUTURE_LOCAL_DECLARATION_NOT_A_DEEP_MERGE_DELETE'
        : entry.op === 'DISABLE' ? 'EXPLICIT_OFF_INTENT_NOT_FALSE_NULL_OR_ZERO' : 'TYPED_FUTURE_VALUE_NOT_APPLIED', f.fieldId, valuePresence);
      if (f.qualification === 'CONDITIONAL' && entry.op !== 'INHERIT') add('field-conditions', 'INDETERMINATE', f.reason, f.fieldId);
      operations.push({ fieldId: f.fieldId, op: entry.op, valuePresence });
      for (const id of candidate.scope.kind === 'BASELINE' ? f.supportedCallSiteIds : [contract.callSiteId]) affected.add(id);
    }
    if (candidate.binding) {
      const q = contract.binding.qualification;
      if (['SAFETY_RESTRICTED', 'IMPLEMENTATION_UNSUPPORTED', 'FIXED_BY_DOMAIN'].includes(q)) add('binding-eligibility', 'INVALID', q + ':ORIGINAL_AUTHORITY_NOT_MIGRATED');
      else if (contract.clientId === 'memory' && !own(context, 'memoryBranch')) add('binding-eligibility', 'INDETERMINATE', 'MEMORY_BRANCH_MISSING');
      else if (contract.clientId === 'memory' && context.memoryBranch === 'FOLLOW_CHAT' && candidate.binding.op === 'SET') add('binding-eligibility', 'INVALID', 'FOLLOW_CHAT_BINDING_MUST_INHERIT');
      else if (candidate.binding.op === 'SET' && candidate.scope.kind === 'BASELINE' && contract.clientId === 'structured')
        add('binding-eligibility', 'INVALID', 'STRUCTURED_BASELINE_SPANS_UNMIGRATED_DOMAIN_MODEL_POLICIES');
      else {
        add('binding-eligibility', q === 'CONDITIONAL' && candidate.binding.op === 'SET' ? 'INDETERMINATE' : 'VALID',
          candidate.binding.op === 'INHERIT' ? 'EXPLICIT_BASELINE_INHERITANCE_ONLY' : 'FUTURE_BINDING_ADAPTER_AND_RUNTIME_CONDITIONS_NOT_IMPLEMENTED');
        for (const id of candidate.scope.kind === 'BASELINE' ? contract.baselineCallSiteIds : [contract.callSiteId]) affected.add(id);
        if (candidate.binding.op === 'SET') {
          binding = validateProviderModelReference({ callSiteId: contract.callSiteId, reference: candidate.binding.reference,
            ...(own(args, 'directorySnapshot') ? { directorySnapshot: args.directorySnapshot } : {}) });
          add('binding-reference', binding.status, 'SEE_DECLARED_REFERENCE_CHECKS');
        }
      }
    }
    if (own(args, 'legacySnapshot')) {
      const r = validateModelConfigCombination({ callSiteId: contract.callSiteId, snapshot: args.legacySnapshot });
      baselineValidation = { status: r.status, conclusions: r.conclusions || null,
        scope: 'EXPLICIT_LEGACY_BASELINE_ONLY_NOT_MANAGED_CANDIDATE', verification: r.verification };
    }
  } catch (error) { add('input-contract', 'INVALID', safeCode(error)); }
  const dimension = ids => {
    const rows = checks.filter(c => ids.includes(c.ruleId));
    return { status: rows.length ? aggregate(rows) : 'INDETERMINATE', evaluated: rows.length > 0 };
  };
  return { contractVersion: 1, status: aggregate(checks), scope: 'MANAGEMENT_CANDIDATE_CONTRACT_ONLY',
    callSiteId: contract?.callSiteId || null, clientId: contract?.clientId || null,
    inputSource: 'CALLER_SUPPLIED_UNVERIFIED', checks, operations,
    dimensions: {
      structure: dimension(['candidate-structure', 'input-contract', 'operation-enum', 'field-duplicate']),
      fieldQualification: dimension(['field-membership', 'field-eligibility', 'field-conditions', 'binding-eligibility']),
      fieldValues: dimension(['operation-value', 'field-value']),
      providerReference: { status: binding?.status || 'INDETERMINATE', evaluated: binding !== null }
    },
    affectedCallSiteIds: [...affected], impact: 'DECLARED_SCOPE_ONLY_NO_LEGACY_WRITE_OR_MERGE', binding,
    combination: { status: 'INDETERMINATE', reason: 'PROPOSED_OPERATION_APPLICATION_AND_RUNTIME_COMBINATION_NOT_IMPLEMENTED', baselineValidation },
    verification: verification(), authority: 'NOT_EXECUTION_CONFIGURATION_OR_PUBLICATION_PERMISSION' };
}

// Shape-only history admission: does not reevaluate today's catalog eligibility.
// Publication history must remain readable after a field/call-site policy changes.
export function isManagedCandidateDataShape(input) {
  try {
    const c = candidateInput(input);
    if (!token(c.callSiteId) || c.scope.kind === 'BASELINE' && !token(c.scope.clientId)) return false;
    for (const op of c.operations) {
      if (!token(op.fieldId) || !['SET', 'INHERIT', 'DISABLE', 'CLEAR'].includes(op.op)) return false;
      if (op.op !== 'SET') { if (own(op, 'value')) return false; continue; }
      if (!own(op, 'value')) return false;
      if (op.fieldId === 'notification.instructions' && validNotificationInstructions(op.value)) continue;
      if (typeof op.value === 'number' && Number.isFinite(op.value)) continue;
      const v = record(op.value, ['effort'], ['effort']); if (!THINKING_EFFORTS.includes(v.effort)) return false;
    }
    return true;
  } catch { return false; }
}

// Pure management projection. The caller supplies snapshots; this module never
// imports the registry, computes availability or invokes an executor/getter.
import { types } from 'node:util';
import { BUILTIN_TOOL_DESCRIPTIONS } from './tool-management-descriptions.js';
import { hasSensitiveText } from '../../../shared/redaction.js';

const fail = () => { throw Error('invalid-tool-management-snapshot'); };
const idValid = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id);
const field = (object, key) => {
  if (!object || typeof object !== 'object' || types.isProxy(object)) fail();
  const d = Object.getOwnPropertyDescriptor(object, key);
  if (d && !Object.hasOwn(d, 'value')) fail();
  return d?.value;
};
// Shared credential sensor + boundary-specific private-key/GitHub-token class.
const EXTRA_SENSITIVE_RE = /\bgh[pousr]_[a-zA-Z0-9_]{12,}|-----BEGIN [^-]*PRIVATE KEY-----/i;
const sensitive = text => hasSensitiveText(text) || EXTRA_SENSITIVE_RE.test(text);
// Preserve the supplied Schema exactly or hide it as a whole. Never emit a
// sanitized alternative Schema that could become a second execution authority.
function publicData(value) {
  let nodes = 0, chars = 0;
  const visit = (v, depth) => {
    if (++nodes > 4096 || depth > 16) throw Error();
    if (v === null || typeof v === 'boolean') return v;
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string') { chars += v.length; if (chars > 65536 || sensitive(v)) throw Error(); return v; }
    if (!v || typeof v !== 'object' || types.isProxy(v)) throw Error();
    const proto = Object.getPrototypeOf(v);
    if (!Array.isArray(v) && proto !== null && Object.getPrototypeOf(proto) !== null) throw Error();
    const out = Array.isArray(v) ? [] : {};
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(v))) {
      if (Array.isArray(v) && key === 'length') continue;
      if (!Object.hasOwn(descriptor, 'value') || ['__proto__', 'constructor', 'prototype'].includes(key)) throw Error();
      if (/^(?:apiKey|api_key|token|accessToken|password|secret|cookie|authorization)$/i.test(key) && typeof descriptor.value === 'string') throw Error();
      chars += key.length; if (chars > 65536) throw Error();
      Object.defineProperty(out, key, { value: visit(descriptor.value, depth + 1), enumerable: true, writable: true, configurable: true });
    }
    return out;
  };
  try { return { status: 'provided', value: visit(value, 0), source: 'registry-definition' }; }
  catch { return { status: 'unknown', value: null, source: 'registry-definition', reason: 'missing-unsafe-or-unrepresentable-public-data' }; }
}
const publicField = (def, key) => def && field(def, key) !== undefined ? publicData(field(def, key))
  : { status: 'unknown', value: null, source: 'registry-definition', reason: 'definition-field-not-provided' };

// Defensive read of an optional definition `execution` declaration. This only
// extracts descriptive policy tokens; it does not import the runtime execution
// policy module, authorize execution or create a second registry.
const EXECUTION_KEYS = new Set(['effect', 'parallel', 'dedupe', 'runCache', 'retryEffect']);
const EXECUTION_EFFECTS = new Set(['read', 'write']);
const RETRY_EFFECTS = new Set(['read', 'repeatable', 'non-idempotent', 'external', 'uncertain']);
function publicExecutionPolicy(def) {
  const raw = publicField(def, 'execution');
  if (raw.status !== 'provided') return null;
  const value = raw.value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (Object.keys(value).some(key => !EXECUTION_KEYS.has(key))) return null;
  const effect = value.effect === undefined ? 'write' : value.effect;
  if (!EXECUTION_EFFECTS.has(effect)) return null;
  const boolValue = key => {
    const candidate = value[key] === undefined ? false : value[key];
    return typeof candidate === 'boolean' ? candidate : null;
  };
  const parallel = boolValue('parallel'), dedupe = boolValue('dedupe'), runCache = boolValue('runCache');
  if (parallel === null || dedupe === null || runCache === null) return null;
  const retryEffect = value.retryEffect === undefined ? 'uncertain' : value.retryEffect;
  if (!RETRY_EFFECTS.has(retryEffect)) return null;
  if (effect === 'write' && (parallel || dedupe || runCache)) return null;
  if (dedupe && !parallel) return null;
  return { effect, parallel, dedupe, runCache, retryEffect };
}

// Generic annotation for a new caller-bound builtin definition that has no
// curated row in BUILTIN_TOOL_DESCRIPTIONS. It is derived solely from safe
// public definition fields and is descriptive only: it is not authorization,
// not a second registry, and cannot grant permissions or execution capability.
function deriveBuiltinAnnotation(toolId, def, category) {
  const policy = publicExecutionPolicy(def);
  if (!policy) return null;
  const group = typeof category === 'string' && category ? category.slice(0, 64) : 'unknown';
  const tierResult = publicField(def, 'tier');
  const tier = tierResult.status === 'provided' && typeof tierResult.value === 'string' && tierResult.value
    ? tierResult.value.slice(0, 32) : null;
  const requiresResult = publicField(def, 'requires');
  const requires = requiresResult.status === 'provided' && Array.isArray(requiresResult.value)
    ? requiresResult.value.filter(item => typeof item === 'string' && item).slice(0, 16)
      .map(item => `requires-capability:${item.slice(0, 64)}`) : [];
  const localCapability = publicField(def, 'localCapability');
  const localCapabilityGated = localCapability.status === 'provided' && localCapability.value !== null
    && localCapability.value !== undefined && localCapability.value !== false && localCapability.value !== ''
    && !(Array.isArray(localCapability.value) && !localCapability.value.length);
  const visionRequired = publicField(def, 'requiresVision').value === true;
  const searchRequired = publicField(def, 'requiresSearch').value === true;
  return {
    toolId,
    group,
    annotationSource: 'derived-generic',
    authorizationImpact: 'none',
    sourceModule: 'registry-definition',
    executionOwner: 'registry-definition',
    registrationRefs: ['registry-definition'],
    outputContract: { status: 'unknown', envelopeRef: null, payloadStatus: 'domain-specific-no-unified-output-schema' },
    visibilityConditions: ['registry-getToolAvailability', 'context-builder-final-session-filter', 'before-tool-hook-can-veto'],
    permissionRequirements: ['descriptive-annotation-not-authorization', 'no-universal-tool-approval-gate', `declared-execution-${policy.effect}`],
    resourceBoundaries: [
      `execution-effect-${policy.effect}`, `execution-retry-${policy.retryEffect}`,
      `execution-parallel-${policy.parallel}`, `execution-dedupe-${policy.dedupe}`, `execution-run-cache-${policy.runCache}`,
      ...(tier ? [`tier-${tier}`] : []), ...requires,
      ...(localCapabilityGated ? ['local-capability-gated'] : []),
      ...(visionRequired ? ['requires-vision'] : []), ...(searchRequired ? ['requires-search'] : [])
    ],
    approvalRequirements: ['no-universal-tool-approval-gate', 'descriptive-annotation-not-authorization'],
    sideEffectType: [`declared-effect-${policy.effect}`],
    configSourceRefs: ['tools.enabled', 'tools.categories', 'tools.overrides'],
    timeoutOrLimits: ['not-declared-by-derived-annotation'],
    consumerRefs: ['src/bot/chat/agent-runner.js#runAgent'],
    sourceRefs: ['registry-definition'],
    evidenceStatus: 'derived-generic'
  };
}

/**
 * registryDefinitions: complete listTools() snapshot (null = not supplied).
 * sessionVisibleToolIds: IDs from the actual final context, never availabilityOf().
 * builtinDefinitions: optional references captured at known builtin registration;
 * exact identity is required to bind source annotations to a runtime executor.
 * These inputs are descriptions, not credentials or authorization capabilities.
 */
export function projectToolManagement({ registryDefinitions = null, sessionVisibleToolIds = null, builtinDefinitions = [], toolsConfig = null } = {}) {
  if (registryDefinitions !== null && !Array.isArray(registryDefinitions) || !Array.isArray(builtinDefinitions)
    || sessionVisibleToolIds !== null && !Array.isArray(sessionVisibleToolIds)) fail();
  const switches = toolsConfig === null ? null : Object.fromEntries(['enabled', 'crossChatSend', 'categories', 'overrides'].map(k => [k, field(toolsConfig, k)]));
  const registered = new Map(), originals = new Map(), duplicates = new Map();
  for (const def of registryDefinitions || []) {
    const id = field(def, 'id'); if (!idValid(id)) fail();
    if (registered.has(id)) duplicates.set(id, (duplicates.get(id) || 0) + 1);
    registered.set(id, def); // Match existing Registry Map: last value, first key position.
  }
  for (const def of builtinDefinitions) { const id = field(def, 'id'); if (!idValid(id)) fail(); originals.set(id, def); }
  const visible = sessionVisibleToolIds === null ? null : new Set(sessionVisibleToolIds);
  if (visible && (registryDefinitions === null || visible.size !== sessionVisibleToolIds.length || [...visible].some(id => !idValid(id) || !registered.has(id)))) fail();
  const known = new Map(BUILTIN_TOOL_DESCRIPTIONS.map(d => [d.toolId, d]));
  const ids = [...new Set([...registered.keys(), ...known.keys()])];
  const tools = ids.map(toolId => {
    const def = registered.get(toolId), expected = known.get(toolId);
    const category = def ? field(def, 'category') : undefined;
    // Exact caller-supplied builtin definition identity is required for source
    // binding; Skill/extension definitions never qualify, even if they carry
    // an `execution` field or reuse a builtin ID.
    const boundIdentity = Boolean(def && originals.get(toolId) === def && !field(def, 'skillId'));
    // Normal builtins need no curated row: a caller-bound definition with a
    // trusted-style execution declaration gets a derived generic annotation.
    // Missing/malformed declarations, unbound IDs and extensions keep the
    // prior unknown/not-declared behavior.
    const derived = !expected && boundIdentity ? deriveBuiltinAnnotation(toolId, def, category) : null;
    const declared = Boolean(expected || derived);
    const bound = Boolean(boundIdentity && declared);
    const annotation = expected ? structuredClone(expected) : derived;
    const registryFacts = Object.fromEntries(['category', 'defaultEnabled', 'requiresVision', 'requiresSearch', 'skillId', 'requires', 'localCapability'].map(key => [key, publicField(def, key)]));
    const override = switches?.overrides ? field(switches.overrides, toolId) : undefined;
    const configured = toolsConfig === null ? null : typeof override === 'boolean' ? override : def ? field(def, 'defaultEnabled') !== false : null;
    const reasons = [];
    // Only unconditional configuration vetoes. No synthetic chat, guards or
    // dependency probes: passing these checks never proves AVAILABLE.
    if (def && toolsConfig !== null) {
      if (switches.enabled === false) reasons.push('tools-disabled');
      if (typeof category === 'string' && switches.categories && field(switches.categories, category) === false) reasons.push('category-disabled');
      if (configured === false) reasons.push('tool-disabled');
      if (toolId === 'send_to' && switches.crossChatSend !== true) reasons.push('cross-chat-disabled');
    }
    return {
      staticMatch: declared ? 'DECLARED' : 'NOT_DECLARED',
      configuration: { enabled: configured, source: configured === null ? 'UNKNOWN' : typeof override === 'boolean' ? 'OVERRIDE' : 'REGISTRY_DEFAULT',
        manageable: Boolean(def && toolsConfig !== null), category: registryFacts.category.status === 'provided' && typeof registryFacts.category.value === 'string' ? registryFacts.category.value : null },
      availability: { state: reasons.length ? 'UNAVAILABLE' : 'UNKNOWN', scope: reasons.length ? 'CONFIGURATION_VETO_ONLY' : 'NO_CHAT_CONTEXT',
        reasonCodes: reasons.length ? reasons : [!def ? registryDefinitions === null ? 'registry-unknown' : 'not-registered' : 'chat-context-not-evaluated'] },
      toolId, name: publicField(def, 'name'), description: publicField(def, 'description'), inputSchema: publicField(def, 'parameters'),
      registryFacts,
      states: {
        declared: declared ? 'confirmed' : 'not-declared',
        registered: registryDefinitions === null ? 'unknown' : def ? 'registered' : 'not-registered',
        sessionVisible: visible === null ? 'not-evaluated' : visible.has(toolId) ? 'visible' : 'not-visible',
        executionAuthorized: 'not-evaluated'
      },
      sourceBinding: bound ? 'caller-bound-builtin-definition' : def ? 'unknown' : 'static-declaration-only',
      // Unbound annotations describe expected source, never the current executor.
      declaredBuiltin: annotation,
      sourceModule: bound ? annotation.sourceModule : 'unknown',
      executionOwner: bound ? annotation.executionOwner : 'unknown',
      domainDescription: bound ? annotation : null,
      observationSupport: {
        status: bound ? 'adapted' : 'unknown', requiresScope: true, runtimeVerification: 'not-run',
        sourceRefs: ['src/bot/chat/agent-runner.js#runAgent', 'src/observability/operation-context.js#observeOperation'],
        limitations: ['optional-bounded-metadata', 'toolExecutionId-is-not-toolId', 'no-complete-argument-result-audit', 'tool-returned-is-not-delivery-success', 'business-code-direct-calls-not-inferred']
      },
      duplicateDefinitions: duplicates.get(toolId) || 0,
      evidenceStatus: expected && bound ? 'confirmed' : derived && bound ? 'derived-generic' : 'unknown',
      unknownFields: expected && bound ? ['current-execution-authorization', 'complete-output-schema', 'unified-timeout-cancellation']
        : ['current-execution-authorization', 'runtime-source-and-executor', 'domain-permissions-and-effects', 'output-contract', 'timeout-and-resource-limits']
    };
  });
  const declaredCount = tools.filter(t => t.states.declared === 'confirmed').length;
  return {
    schemaVersion: 1, managementMode: 'read-only', builtinDescriptionCount: declaredCount,
    registrySnapshot: registryDefinitions === null ? 'not-provided' : 'caller-provided-complete-snapshot',
    duplicatePolicy: 'last-definition-wins-preserving-first-id-order', tools,
    summary: { declared: declaredCount, registered: registryDefinitions === null ? null : registered.size,
      knownDisabled: tools.filter(t => t.availability.state === 'UNAVAILABLE').length,
      unknown: tools.filter(t => t.availability.state === 'UNKNOWN').length },
    limitations: ['not-an-authorization-check', 'no-availability-recalculation', 'no-runtime-registration-or-tool-execution',
      'caller-must-supply-current-authenticated-snapshots', 'declared-builtins-not-total-runtime-tool-count', 'public-fields-are-not-a-general-secret-classifier']
  };
}

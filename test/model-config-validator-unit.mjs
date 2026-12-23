import assert from 'node:assert/strict';
import { validateModelConfigCombination as validate } from '../src/models/model-config-validator.js';
import { MODEL_CONFIG_CATALOG, getModelConfigCatalog } from '../src/models/model-config-catalog.js';
import { AI_TASK_CATALOG } from '../src/observability/ai-task-catalog.js';
import { previewEffectiveConfig } from '../src/models/effective-config-preview.js';

let checks = 0;
const check = (name, fn) => { fn(); checks++; console.log('PASS', name); };
const fixture = () => ({ api: { model: 'deepseek-fixture', baseUrl: 'https://api.deepseek.com', temperature: 0, thinkingEffort: 'high', timeoutMs: 8000 },
  memory: { useChatModel: true }, taskBridge: { notificationOrganizer: { model: 'deepseek-flash' } }, dshFallback: { reviewModel: 'review-fixture' } });
const run = (callSiteId = 'growth-synthesis', extra = {}) => validate({ callSiteId, snapshot: fixture(), ...extra });
const subset = (id, extra = {}) => run(id, { scope: 'deterministic-subset', ...extra });
const rule = (r, id) => { const value = r.rules.find(x => x.ruleId === id); assert.ok(value, id); return value; };
const desired = (parameters, extra = {}) => run('growth-synthesis', { candidate: { parameters }, ...extra });

check('27 call sites and eight clients; deterministic repeatability and unknown identity', () => {
  assert.equal(AI_TASK_CATALOG.callSites.length, 27);
  const clients = new Set();
  for (const s of AI_TASK_CATALOG.callSites) {
    const input = { callSiteId: s.callSiteId, snapshot: fixture() };
    const r = validate(input); clients.add(r.clientId);
    assert.ok(['VALID', 'INVALID', 'INDETERMINATE'].includes(r.status));
    assert.deepEqual(validate(input), r);
    assert.equal(r.verification.runtime, 'NOT_RUN'); assert.equal(r.verification.wireConfig, 'NOT_RUN');
  }
  assert.equal(clients.size, 8);
  const bad = validate({ callSiteId: 'SENSITIVE_UNKNOWN_NAME' });
  assert.equal(bad.error, 'UNKNOWN_CALL_SITE'); assert.ok(!JSON.stringify(bad).includes('SENSITIVE_UNKNOWN_NAME'));
});
check('known valid scoped subset is distinct from unknown complete combination', () => {
  const r = subset(); assert.equal(r.status, 'VALID');
  assert.deepEqual(r.conclusions, { deterministicSubset: 'VALID', completeCombination: 'INDETERMINATE' });
  assert.equal(run().status, 'INDETERMINATE');
  assert.equal(rule(r, 'provider-capability').inScope, false);
  assert.ok(r.uncoveredRules.length); assert.ok(r.executedRules.length);
});
check('blocking fixed conflict dominates unknown Provider and other unimplemented checks', () => {
  const r = desired({ temperature: 0.9 }); assert.equal(r.status, 'INVALID');
  assert.equal(rule(r, 'candidate-temperature').kind, 'ERROR');
  assert.equal(rule(r, 'provider-capability').status, 'INDETERMINATE');
  assert.equal(rule(r, 'remaining-rules').kind, 'NOT_IMPLEMENTED');
});
check('candidate snapshots replace completely and never merge with base snapshot', () => {
  const r = run('growth-synthesis', { candidate: { snapshot: { api: { model: 'replacement' } } } });
  assert.equal(r.candidateMode, 'COMPLETE_SNAPSHOT_REPLACEMENT_SIMULATION');
  assert.equal(rule(r, 'endpoint-format').status, 'INVALID');
  assert.equal(rule(run(), 'endpoint-format').status, 'VALID');
});
check('missing snapshots and malformed data are deterministic and cannot become runtime facts', () => {
  assert.equal(validate({ callSiteId: 'growth-synthesis' }).inputSource, 'MISSING');
  assert.equal(validate({ callSiteId: 'growth-synthesis' }).status, 'INDETERMINATE');
  assert.equal(validate({ callSiteId: 'growth-synthesis', snapshot: [] }).error, 'INVALID_DATA_INPUT');
  assert.equal(run('growth-synthesis', { scope: 'SENSITIVE_SCOPE' }).error, 'INVALID_CHECK_SCOPE');
});
check('saved temperature zero, false, empty, null, undefined and missing retain presence', () => {
  const cases = [[0, 'ZERO'], [false, 'FALSE'], ['', 'EMPTY_STRING'], [null, 'NULL'], [undefined, 'UNDEFINED']];
  for (const [value, expected] of cases) {
    const cfg = fixture(); cfg.api.temperature = value;
    const r = subset('chat-agent-completion', { snapshot: cfg });
    assert.equal(r.inputPresence.consumed.temperature, expected);
    assert.equal(rule(r, 'temperature-base').status, 'VALID');
  }
  const cfg = fixture(); delete cfg.api.temperature;
  assert.equal(subset('chat-agent-completion', { snapshot: cfg }).inputPresence.consumed.temperature, 'MISSING');
});
check('desired parameter types have independent presence and do not impersonate saved coercions', () => {
  for (const [value, expected] of [[0, 'ZERO'], [false, 'FALSE'], ['', 'EMPTY_STRING'], [null, 'NULL'], [undefined, 'UNDEFINED']]) {
    const r = desired({ temperature: value });
    assert.equal(r.inputPresence.parameters.temperature, expected);
    assert.equal(r.status, value === 0 ? 'INDETERMINATE' : 'INVALID');
  }
  assert.equal(Object.hasOwn(desired({}).inputPresence.parameters, 'temperature'), false);
});
check('invalid requested numeric and enums fail without inventing a universal temperature range', () => {
  for (const value of [NaN, Infinity, -Infinity, 'not-a-number']) assert.equal(desired({ temperature: value }).status, 'INVALID');
  assert.equal(desired({ protocol: 'bogus' }).status, 'INVALID');
  assert.equal(desired({ stream: 'false' }).status, 'INVALID');
  const cfg = fixture(); cfg.api.temperature = 3;
  assert.equal(subset('chat-agent-completion', { snapshot: cfg }).status, 'VALID');
});
check('thinking temperature exclusion is a handled mapping, not a fabricated invalid combination', () => {
  const r = run('chat-agent-completion');
  assert.equal(rule(r, 'thinking-temperature').status, 'VALID');
  assert.match(rule(r, 'thinking-temperature').reason, /removes-temperature/);
  assert.equal(rule(r, 'dynamic-attempt').status, 'INDETERMINATE');
  assert.equal(r.status, 'INDETERMINATE');
});
check('invalid saved thinking enums warn about normalization instead of inventing rejection', () => {
  const cfg = fixture(); cfg.api.thinkingEffort = 'bogus';
  const r = run('chat-agent-completion', { snapshot: cfg });
  assert.equal(rule(r, 'normalized-thinkingEffort').kind, 'WARNING');
  assert.notEqual(r.status, 'INVALID');
  assert.equal(run('chat-agent-completion', { candidate: { parameters: { thinkingEffort: 'bogus' } } }).status, 'INVALID');
});
check('Memory unknown branch blocks subset; follow and dedicated inherit different rules', () => {
  const cfg = fixture(); delete cfg.memory.useChatModel;
  assert.equal(rule(subset('memory-completion', { snapshot: cfg }), 'memory-branch').status, 'INDETERMINATE');
  const follow = run('memory-completion');
  assert.match(rule(follow, 'memory-branch').reason, /follow-chat/);
  cfg.memory = { useChatModel: false, provider: 'fixture', model: 'fixture-model' };
  const dedicated = run('memory-completion', { snapshot: cfg });
  assert.match(rule(dedicated, 'memory-branch').reason, /180000/);
  assert.equal(rule(dedicated, 'thinking-temperature').status, 'NOT_APPLICABLE');
  assert.match(rule(dedicated, 'dynamic-attempt').reason, /bypassed/);
  assert.equal(rule(dedicated, 'dedicated-provider-binding').status, 'INDETERMINATE');
});
check('Personality phases preserve WP3 model-only sources and require evaluate policy input', () => {
  for (const phase of ['digest', 'plan', 'evaluate', 'observe']) {
    const context = { phase, evaluationModel: 'evaluation-fixture' };
    const r = subset('personality-phase-generation', { context });
    assert.equal(r.status, 'VALID'); assert.equal(rule(r, 'model-only-override').status, 'VALID');
    const p = previewEffectiveConfig({ callSiteId: 'personality-phase-generation', snapshot: fixture(), context });
    assert.equal(p.fields.find(f => f.fieldId === 'structured.model').value, phase === 'evaluate' ? 'evaluation-fixture' : fixture().api.model);
  }
  assert.equal(subset('personality-phase-generation').status, 'INDETERMINATE');
  assert.equal(subset('personality-phase-generation', { context: { phase: 'evaluate' } }).status, 'INDETERMINATE');
  assert.equal(subset('personality-phase-generation', { context: { phase: 'unsupported' } }).status, 'INVALID');
});
check('DSH override and plain structured stages preserve global endpoint and key binding', () => {
  assert.equal(subset('dsh-fallback-risk-review').status, 'VALID');
  assert.match(rule(subset('dsh-fallback-risk-review'), 'model-only-override').reason, /never-rebinds/);
  assert.equal(rule(subset('growth-synthesis'), 'model-only-override').status, 'VALID');
});
check('Structured JSON fixed parameters, output budget and schema distinction', () => {
  for (const parameters of [{ temperature: 0.2 }, { maxTokens: 100 }, { stream: true }, { responseFormat: 'json_schema' }, { tools: 'tool-calling' }, { protocol: 'responses' }, { thinkingEffort: 'high' }])
    assert.equal(desired(parameters).status, 'INVALID');
  assert.equal(desired({ temperature: 0, maxTokens: 8000, stream: false, responseFormat: 'json_object', tools: 'omitted' }, { scope: 'deterministic-subset' }).status, 'VALID');
});
check('Structured saved globals are unconsumed, not overrides or validation failures', () => {
  const cfg = fixture(); cfg.api.temperature = 4; cfg.api.timeoutMs = 5; cfg.api.thinkingEffort = 'bogus';
  const r = subset('growth-synthesis', { snapshot: cfg });
  assert.equal(r.status, 'VALID');
  assert.equal(rule(r, 'ignored-structured.ignored-thinking-effort').status, 'NOT_APPLICABLE');
  assert.equal(rule(r, 'ignored-structured.ignored-timeout-ms').status, 'NOT_APPLICABLE');
});
check('private review missing Signal is warning and never inherits api.timeoutMs', () => {
  for (const id of ['private-setting-review', 'private-setting-security-review']) {
    const r = subset(id, { candidate: { parameters: { timeoutMs: null } } });
    assert.equal(r.status, 'VALID'); assert.equal(rule(r, 'private-review-no-signal').kind, 'WARNING');
    assert.equal(subset(id, { candidate: { parameters: { timeoutMs: 8000 } } }).status, 'INVALID');
  }
});
check('Notification independent config and fixed parameters do not inherit chat values', () => {
  const cfg = fixture(); cfg.api.temperature = 2; cfg.api.timeoutMs = 9; cfg.api.model = 'unrelated';
  const r = subset('notification-summary-generation', { snapshot: cfg, candidate: { parameters: { temperature: 0, maxTokens: 4096, timeoutMs: 4000 } } });
  assert.equal(r.status, 'VALID');
  cfg.taskBridge.notificationOrganizer.model = 'not-a-deepseek-id';
  assert.equal(subset('notification-summary-generation', { snapshot: cfg }).status, 'INVALID');
});
check('timeout clamps/defaults retain source semantics without a universal validation range', () => {
  for (const [raw, expected] of [[0, 250], [-1, 250], [20000, 10000], [false, 4000], ['', 4000], [null, 4000], [undefined, 4000]]) {
    const cfg = fixture(); cfg.taskBridge.notificationOrganizer.timeoutMs = raw;
    const r = subset('notification-summary-generation', { snapshot: cfg, candidate: { parameters: { timeoutMs: expected } } });
    assert.equal(r.status, 'VALID');
  }
  for (const [raw, expected] of [[0, 180000], [-1, 5000], ['9000', 9000], [null, 180000]]) {
    const cfg = fixture(); cfg.api.timeoutMs = raw;
    assert.equal(subset('chat-agent-completion', { snapshot: cfg, candidate: { parameters: { timeoutMs: expected } } }).status, 'VALID');
  }
});
check('explicit caller argument absence and empty forms stay distinct', () => {
  for (const [raw, expected] of [[0, 'ZERO'], [false, 'FALSE'], ['', 'EMPTY_STRING'], [null, 'NULL'], [undefined, 'UNDEFINED']]) {
    const r = run('chat-agent-completion', { context: { caller: { maxTokens: raw } } });
    assert.equal(r.inputPresence.caller.maxTokens, expected);
    assert.equal(rule(r, 'output-limit-base').status, 'VALID');
  }
  assert.equal(run('chat-agent-completion').inputPresence.caller.maxTokens, 'MISSING');
});
check('Provider Test does not claim credential-send authorization', () => {
  const r = subset('provider-connectivity-test', { context: { caller: { model: 'test-fixture' } } });
  assert.equal(r.status, 'VALID');
  assert.deepEqual(rule(r, 'authorization-boundaries').sourceRefs, ['src/models/provider-test-binding.js#resolveProviderTestInput']);
  assert.equal(r.verification.authorization, 'NOT_EVALUATED');
  assert.equal(r.conclusions.completeCombination, 'INDETERMINATE');
});
check('Vision validates caller timeout shape while image capability remains unknown', () => {
  const r = run('vision-capability-probe', { context: { caller: { model: 'fixture', timeoutMs: 0 } } });
  assert.equal(rule(r, 'vision-timeout-domain').status, 'VALID');
  assert.equal(rule(r, 'provider-capability').status, 'INDETERMINATE');
  for (const timeoutMs of [-1, 0.5, 4294967296, Infinity, null, false]) {
    const bad = run('vision-capability-probe', { context: { caller: { model: 'fixture', timeoutMs } } });
    assert.equal(bad.status, 'INVALID');
    assert.throws(() => AbortSignal.timeout(timeoutMs)); // invalid values create no timer
  }
});
check('clients without a temperature or output-limit port reject desired unsupported fields', () => {
  for (const id of ['provider-connectivity-test', 'vision-capability-probe', 'deepseek-native-search']) {
    const r = subset(id, { context: { caller: { model: 'fixture', timeoutMs: 1000 } }, candidate: { parameters: { temperature: 0 } } });
    assert.equal(r.status, 'INVALID');
    assert.match(rule(r, 'candidate-temperature').reason, /omits-this-parameter/);
    assert.equal(rule(r, 'independent-client-config').status, 'NOT_APPLICABLE');
  }
  assert.equal(subset('deepseek-native-search', { candidate: { parameters: { maxTokens: 10 } } }).status, 'INVALID');
});
check('Responses protocol and native search tool are distinct from Chat Completion', () => {
  const good = subset('deepseek-native-search', { candidate: { parameters: { protocol: 'responses', tools: 'web_search', stream: false } } });
  assert.equal(good.status, 'VALID');
  assert.equal(rule(good, 'responses-alias-search').kind, 'WARNING');
  assert.equal(good.conclusions.completeCombination, 'INDETERMINATE');
  for (const parameters of [{ protocol: 'chat-completions' }, { tools: 'tool-calling' }, { responseFormat: 'json_object' }])
    assert.equal(subset('deepseek-native-search', { candidate: { parameters } }).status, 'INVALID');
  const cfg = fixture(); cfg.webSearch = { deepseek: { model: 'deepseek-v4-pro' } };
  assert.equal(subset('deepseek-native-search', { snapshot: cfg }).rules.some(r => r.ruleId === 'responses-alias-search'), false);
});
check('unknown candidate names and fake verification do not become evidence or leak', () => {
  const r = run('growth-synthesis', { candidate: { parameters: { SENSITIVE_FIELD_NAME: 'SECRET_VALUE' } }, runtimeVerified: true,
    preview: { prepared: 'PREPARED', status: 'VALID' }, context: { runtimeVerified: true } });
  assert.equal(rule(r, 'unrecognized-candidate').kind, 'NOT_IMPLEMENTED');
  assert.equal(r.verification.runtime, 'NOT_RUN'); assert.equal(r.verification.prepared, 'NOT_IMPLEMENTED');
  assert.ok(!JSON.stringify(r).includes('SENSITIVE_FIELD_NAME')); assert.ok(!JSON.stringify(r).includes('SECRET_VALUE'));
});
check('all input text including keys, Prompt, messages, model and URLs stays out of results', () => {
  const marker = 'SENSITIVE_SENTINEL';
  for (const s of AI_TASK_CATALOG.callSites) {
    const cfg = fixture(); cfg.api.apiKey = marker; cfg.api.model = marker; cfg.api.baseUrl = `https://${marker}.invalid`;
    cfg.promptOverrides = { growth: marker }; cfg.messages = [{ content: marker }]; cfg[marker] = marker;
    cfg.providers = [{ apiKey: marker }];
    const r = run(s.callSiteId, { snapshot: cfg, context: { evaluationModel: marker, phase: marker, caller: { model: marker } } });
    assert.ok(!JSON.stringify(r).includes(marker));
  }
});
check('endpoint syntax conflicts are deterministic, sanitized and independent of credential authorization', () => {
  for (const endpoint of ['ftp://example.invalid', 'https://user:SECRET@example.invalid', 'https://example.invalid?SECRET', 'https://example.invalid/#SECRET']) {
    const cfg = fixture(); cfg.api.baseUrl = endpoint;
    const r = subset('growth-synthesis', { snapshot: cfg });
    assert.equal(rule(r, 'endpoint-format').status, 'INVALID');
    assert.ok(!JSON.stringify(r).includes('SECRET'));
    assert.equal(r.verification.authorization, 'NOT_EVALUATED');
  }
});
check('sensitive getters and unknown extension values are never read', () => {
  const cfg = fixture(); let reads = 0;
  Object.defineProperty(cfg.api, 'apiKey', { get() { reads++; throw Error('SECRET'); } });
  Object.defineProperty(cfg, 'promptOverrides', { get() { reads++; throw Error('SECRET'); } });
  run('growth-synthesis', { snapshot: cfg }); assert.equal(reads, 0);
  Object.defineProperty(cfg.api, 'temperature', { get() { reads++; throw Error('SECRET'); } });
  const r = run('growth-synthesis', { snapshot: cfg });
  assert.equal(r.error, 'INVALID_DATA_INPUT'); assert.equal(reads, 0);
});
check('inputs and WP2/WP3 authority remain unchanged and outputs are detached', () => {
  const cfg = fixture(); const c = getModelConfigCatalog();
  const before = structuredClone(cfg), catalogBefore = JSON.stringify(MODEL_CONFIG_CATALOG);
  const p = previewEffectiveConfig({ callSiteId: 'growth-synthesis', snapshot: cfg });
  const pBefore = structuredClone(p);
  const r = run('growth-synthesis', { snapshot: cfg }); r.rules[0].reason = 'mutated';
  assert.deepEqual(cfg, before); assert.deepEqual(getModelConfigCatalog(), c);
  assert.equal(JSON.stringify(MODEL_CONFIG_CATALOG), catalogBefore); assert.deepEqual(p, pBefore);
  assert.equal(c.fields.every(f => f.valueSchema.validationMode === 'DESCRIPTION_ONLY'), true);
});
console.log(JSON.stringify({ status: 'PASS', checks, scope: 'offline management rules; no Provider or runtime acceptance' }));

// Offline unit/contract coverage for the migrated private tool runtime.
// No network, no production data, no real LocalChannel/model/MCP servers.
import assert from 'node:assert/strict';
import {
  createToolRegistry
} from '../src/capabilities/extensions/tool-registry.js';
import { projectToolManagement } from '../src/capabilities/extensions/tool-management.js';
import { BUILTIN_TOOL_DESCRIPTIONS } from '../src/capabilities/extensions/tool-management-descriptions.js';
import { SkillManager, MULTI_PROVIDER_CAPABILITIES } from '../src/capabilities/extensions/skills/manager.js';
import { normalizeManifest, kindOfDir, isManifestUsable, SKILL_API_VERSION } from '../src/capabilities/extensions/skills/manifest.js';
import { CapabilityRegistry } from '../src/capabilities/extensions/skills/capabilities.js';
import { SKILL_ERROR, SkillError, skillErrorText } from '../src/capabilities/extensions/skills/errors.js';
import { setRuntimeConfig, resetConfig, updateConfig, getConfig, getConfigValue } from '../src/runtime/public-config.js';
import {
  parseToolArgs, repairToolArgs, fitToolArgs
} from '../src/bot/chat/tool-args.js';
import {
  createToolExecutionPolicyResolver, createToolPolicyResolver, validateToolExecutionDeclaration,
  CONSERVATIVE_TOOL_POLICY, TOOL_RETRY_EFFECT
} from '../src/bot/chat/tool-execution-policy.js';
import {
  planToolBatch, executeToolBatch, createToolExecutionState, clampToolResult,
  toolEffect, toolSideEffect, toolAllowsAutomaticRetry,
  noteBlockingToolAttempt, findBlockingToolSideEffect, TOOL_SIDE_EFFECT
} from '../src/bot/chat/tool-execution.js';
import {
  guardToolInvocation, recheckPreparedToolInvocation, runGuardedInvocation,
  getToolInvocationFacts, GUARD_REASON
} from '../src/bot/chat/tool-invocation-guard.js';
import { repairToolArgs as guardRepair } from '../src/bot/chat/tool-args.js';
import {
  createToolResultCache, cachedToolResultContent, toolResultCacheKey,
  isRunCacheableTool, shouldInvalidateToolCacheResult
} from '../src/bot/chat/tool-result-cache.js';
import { runMemoOf, nextRunSeq } from '../src/bot/chat/tool-run-memo.js';
import { toolTier, isOptionalTool, splitToolDefs, toolSummary, toolParameterLines, toolLimitLines } from '../src/bot/chat/tool-tiers.js';
import { registerControlledTools, CONTROLLED_TOOL_IDS } from '../src/bot/chat/controlled-tools.js';
import { withObservation, observeOperation } from '../src/observability/operation-context.js';

const checks = [];
const check = async (name, fn) => {
  try {
    await fn();
    checks.push({ name, pass: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    checks.push({ name, pass: false, error: String(error?.stack || error) });
    console.log(`FAIL ${name}: ${error?.message || error}`);
    throw error;
  }
};
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const call = (name, args = '{}') => ({ id: `${name}-${Math.random().toString(16).slice(2, 8)}`, function: { name, arguments: args } });
const schema = { type: 'object', properties: {} };
const def = (id, extra = {}) => ({ id, name: id, parameters: schema, async execute() { return { content: 'ok' }; }, ...extra });

// MA-12-04: explicit instance Registry per test section (no module-level global registry).
let registry = createToolRegistry();
const registerTool = (...args) => registry.registerTool(...args);
const getTool = (id) => registry.getTool(id);
const listTools = () => registry.listTools();
const getToolAvailability = (id, context) => registry.getToolAvailability(id, context);
const isTrustedToolDefinition = (definition) => registry.isTrustedToolDefinition(definition);
const unregisterToolsBySkill = (skillId) => registry.unregisterToolsBySkill(skillId);
const resetRegistry = () => { registry.dispose?.(); registry = createToolRegistry(); };

resetConfig();
resetRegistry();

await check('args: strict parse and tolerance repairs', () => {
  const strict = parseToolArgs('{"messages":"你好"}');
  assert.equal(strict.strategy, 'strict');
  assert.deepEqual(strict.value, { messages: '你好' });
  const bad = parseToolArgs('{“messages”: "你好",,}');
  assert.ok(bad.strategy.includes('fullwidth-quote'));
  assert.ok(bad.strategy.includes('stray-comma'));
  assert.equal(bad.value.messages, '你好');
  const bare = parseToolArgs('{messages: hi，咋了}');
  assert.equal(bare.value.messages, 'hi，咋了');
  const inner = parseToolArgs('{"messages": ["他说"你好"，走了"]}');
  assert.equal(inner.value.messages[0], '他说"你好"，走了');
  assert.throws(() => parseToolArgs('{"a":1}{"b":2}'), /多余内容/);
});

await check('args: repair fails closed on truncated input and missing required fields', () => {
  assert.equal(repairToolArgs('{"messages":"未闭合', { type: 'object', properties: { messages: { type: 'string' } }, required: ['messages'] }), null);
  assert.equal(repairToolArgs('{"other":1}', { type: 'object', properties: { messages: { type: 'string' } }, required: ['messages'] }), null);
  const fitted = fitToolArgs({ messages: 42, extra: 'drop' }, { type: 'object', properties: { messages: { type: 'string' } }, required: ['messages'] });
  assert.deepEqual(fitted, { messages: '42' });
  const repaired = repairToolArgs('{messages: hi，咋了}', { type: 'object', properties: { messages: { type: 'string' } }, required: ['messages'] });
  assert.equal(repaired.args.messages, 'hi，咋了');
});

await check('policy: declaration validation and policy resolution boundaries', () => {
  assert.equal(validateToolExecutionDeclaration(undefined, 'x'), null);
  assert.throws(() => validateToolExecutionDeclaration({ effect: 'write', parallel: true }, 'x'), /不得声明并发/);
  assert.throws(() => validateToolExecutionDeclaration({ effect: 'read', dedupe: true }, 'x'), /必须同时声明 parallel/);
  assert.throws(() => validateToolExecutionDeclaration({ effect: 'read', parallel: true, bogus: 1 }, 'x'), /未知字段/);
  assert.throws(() => validateToolExecutionDeclaration({ effect: 'read', retryEffect: 'maybe' }, 'x'), /retryEffect 非法/);
  const valid = validateToolExecutionDeclaration({ effect: 'read', parallel: true, dedupe: true, runCache: true, retryEffect: 'read' }, 'x');
  assert.equal(valid.source, 'definition');
  assert.ok(Object.isFrozen(valid));

  // MA-12: resolver must be constructed with an explicit registry lookup / trust port.
  const resolvePolicy = createToolExecutionPolicyResolver({
    lookup: (id) => getTool(id) ?? null,
    isTrusted: (definition) => isTrustedToolDefinition(definition)
  });

  // Unknown / unregistered tool -> conservative with no ID-only fallback.
  assert.deepEqual(resolvePolicy('never_registered_tool_xyz'), CONSERVATIVE_TOOL_POLICY);
  assert.deepEqual(resolvePolicy('web_search'), CONSERVATIVE_TOOL_POLICY);
  assert.deepEqual(resolvePolicy('send_message'), CONSERVATIVE_TOOL_POLICY);

  // Trusted declaration wins; untrusted definition is ignored even for known ids.
  registerTool(def('legacy_demo', { execution: { effect: 'read', parallel: true, retryEffect: 'read' } }));
  assert.deepEqual(resolvePolicy('legacy_demo'), CONSERVATIVE_TOOL_POLICY);
  registerTool(def('trusted_demo', { execution: { effect: 'read', parallel: true, dedupe: true, retryEffect: 'read' } }), { trustedExecution: true });
  assert.equal(resolvePolicy('trusted_demo').source, 'definition');
  assert.equal(isTrustedToolDefinition(getTool('trusted_demo')), true);
  // Untrusted re-registration of a known id cannot inherit declared policy.
  registerTool(def('web_search'));
  assert.deepEqual(resolvePolicy('web_search'), CONSERVATIVE_TOOL_POLICY);
  // Explicit id spoofing cannot borrow another definition's policy.
  const trustedId = getTool('trusted_demo');
  assert.deepEqual(resolvePolicy('web_search', { definition: trustedId }), CONSERVATIVE_TOOL_POLICY);
  // Invalid trusted declaration falls back to conservative.
  registerTool(def('bad_decl', { execution: { effect: 'write', parallel: true } }), { trustedExecution: true });
  assert.deepEqual(resolvePolicy('bad_decl'), CONSERVATIVE_TOOL_POLICY);
  resetRegistry();
});

await check('registry: validation, availability layers and skill guard veto', () => {
  assert.throws(() => registerTool({ id: 'bad id!', name: 'bad', execute() {} }), /id 不符合/);
  assert.throws(() => registerTool({ id: 'x' }), /必须提供 name/);
  assert.throws(() => registerTool({ id: 'x', name: 'x' }), /必须提供 execute/);
  assert.throws(() => registerTool({ id: 'x', name: 'x', execute() {}, tier: 'weird' }), /tier 只能是/);
  resetConfig();
  // MA-12: SkillManager receives an explicit configProvider instead of reading a global singleton.
  const skills = new SkillManager({
    configProvider: {
      isSkillEnabled: (id, enabledByDefault = true) => {
        const value = getConfig()?.skills?.[id]?.enabled;
        return value === undefined ? enabledByDefault !== false : value !== false;
      }
    }
  });
  registerTool(def('core_tool'));
  registerTool(def('optional_vision', { requiresVision: true }));
  registerTool(def('optional_search', { requiresSearch: true }));
  registerTool(def('needs_cap', { requires: ['demo.cap'] }));
  registerTool(def('local_tool', { localCapability: 'file.read' }));
  registerTool(def('runtime_off', { available: () => false }));
  registerTool(def('runtime_throws', { available: () => { throw new Error('boom'); } }));
  registerTool(def('send_to'));
  registerTool(def('skill_tool', { skillId: 'demo-skill' }));

  assert.equal(getToolAvailability('missing').enabled, false);
  assert.equal(getToolAvailability('core_tool').enabled, true);
  assert.equal(getToolAvailability('optional_vision', { visionEnabled: false }).code, 'no-vision');
  assert.equal(getToolAvailability('optional_search', { searchEnabled: false }).code, 'no-search');
  assert.equal(getToolAvailability('needs_cap', { skills }).code, SKILL_ERROR.CAPABILITY_MISSING);
  assert.equal(getToolAvailability('local_tool', { skills }).code, 'local-capability-denied');
  assert.equal(getToolAvailability('runtime_off').code, 'runtime-disabled');
  assert.equal(getToolAvailability('runtime_throws').code, 'runtime-disabled');
  assert.equal(getToolAvailability('send_to').code, 'tool-disabled');
  assert.equal(getToolAvailability('send_to', { toolsCfg: { crossChatSend: true } }).enabled, true);
  assert.equal(getToolAvailability('core_tool', { toolsCfg: { enabled: false } }).code, 'tools-disabled');
  assert.equal(getToolAvailability('core_tool', { toolsCfg: { categories: { system: false } } }).code, 'category-disabled');
  assert.equal(getToolAvailability('core_tool', { toolsCfg: { overrides: { core_tool: false } } }).code, 'tool-disabled');

  // Skill tool availability follows the skill's loaded/enabled/available chain.
  const manifest = normalizeManifest({ id: 'demo-skill', name: 'Demo', capabilities: ['demo.cap'] }).manifest;
  skills.register({ manifest, providers: { 'demo.cap': () => true } });
  assert.equal(getToolAvailability('skill_tool', { skills }).enabled, true);
  updateConfig({ skills: { 'demo-skill': { enabled: false } } });
  assert.equal(getToolAvailability('skill_tool', { skills }).code, SKILL_ERROR.DISABLED);
  updateConfig({ skills: { 'demo-skill': { enabled: true } } });
  assert.equal(getToolAvailability('needs_cap', { skills }).enabled, true);

  // Skill tool.guard veto and strict async guard denial.
  const guardSkill = {
    manifest: normalizeManifest({ id: 'guard-skill', capabilities: ['tool.guard'] }).manifest,
    providers: { 'tool.guard': ({ toolId }) => (toolId === 'core_tool' ? false : { ok: false, reason: 'denied-by-guard' }) }
  };
  skills.register(guardSkill);
  assert.equal(getToolAvailability('core_tool', { skills }).code, 'skill-guard');
  assert.equal(getToolAvailability('optional_vision', { skills, visionEnabled: false }).code, 'no-vision');
  assert.equal(unregisterToolsBySkill('no-such-skill').length, 0);
  resetRegistry();
});

await check('skills: manifest, lifecycle, capabilities, hooks timeout and secret masking', async () => {
  assert.equal(SKILL_API_VERSION, 1);
  assert.equal(kindOfDir('D:/x/skills'), 'skill');
  assert.equal(kindOfDir('D:/x/plugins'), 'plugin');
  assert.equal(kindOfDir('D:/x/other'), null);
  const normalized = normalizeManifest({ id: 'demo', name: 'Demo', capabilities: ['a', 'b'], requires: ['a', 'c'], prompt: { sections: [{ id: 's', content: 'hi', priority: 500 }] } });
  assert.deepEqual(normalized.manifest.requires, ['c']);
  assert.equal(normalized.manifest.prompt.sections[0].priority, 99);
  assert.equal(isManifestUsable(normalized.manifest, normalized.problems), true);
  assert.equal(normalizeManifest({ id: 'bad id' }).problems.some(p => p.includes('id 只能包含')), true);
  assert.equal(skillErrorText(SKILL_ERROR.TIMEOUT), 'Skill 执行超时');
  assert.throws(() => { throw new SkillError(SKILL_ERROR.NOT_FOUND, 'x'); }, /x/);

  const capReg = new CapabilityRegistry();
  assert.equal(capReg.provide('cap', 'owner', null), true);
  assert.equal(capReg.has('cap'), true);
  assert.equal(capReg.removeOwner('owner'), 1);
  assert.equal(capReg.has('cap'), false);
  assert.ok(MULTI_PROVIDER_CAPABILITIES.has('tool.guard'));

  resetConfig();
  // MA-12: SkillManager settingsView reads config through the explicit configProvider.
  const manager = new SkillManager({
    log: () => {},
    configProvider: {
      isSkillEnabled: (id, enabledByDefault = true) => {
        const value = getConfig()?.skills?.[id]?.enabled;
        return value === undefined ? enabledByDefault !== false : value !== false;
      },
      getSkillConfig: (id, defaults = {}) => ({ ...defaults, ...(getConfig()?.skills?.[id] ?? {}) })
    }
  });
  let activated = 0;
  let deactivated = 0;
  let disposed = 0;
  const skill = {
    manifest: normalizeManifest({ id: 'plug', name: 'Plug', capabilities: ['plug.cap', 'unused.cap'], configSchema: { nested: { type: 'object', secret: true } } }).manifest,
    providers: { 'plug.cap': () => 'value' },
    hooks: { 'before-tool': async () => 'hooked', 'slow-hook': () => new Promise(() => {}) },
    promptSections: () => [{ id: 'dyn', content: 'dynamic', priority: 10 }],
    async activate() { activated += 1; },
    async deactivate() { deactivated += 1; },
    async dispose() { disposed += 1; }
  };
  assert.equal(manager.register(skill).ok, true);
  assert.equal(manager.isLoaded('plug'), true);
  assert.equal(manager.isEnabled('plug'), true);
  assert.equal(manager.isActive('plug').active, true);
  assert.equal(manager.hasCapability('plug.cap'), true);
  assert.equal(manager.hasCapability('unused.cap'), false);
  assert.equal(manager.explainCapability('unused.cap').available, false);
  assert.equal(manager.getCapabilityProviders('plug.cap')[0].fn(), 'value');
  manager.activate('plug');
  assert.equal(activated, 1);
  const hookRes = await manager.runHook('before-tool', {});
  assert.equal(hookRes[0].value, 'hooked');
  assert.equal(manager.hookCount('before-tool'), 1);
  assert.equal(manager.getPromptSections({}).some(s => s.id === 'dyn'), true);
  manager.hookTimeoutMs = 30;
  const slow = await manager.runHook('slow-hook', {});
  assert.equal(slow.length, 0);
  assert.match(manager.status('plug').lastError, /超时/);
  manager.hookTimeoutMs = 5000;

  updateConfig({ skills: { plug: { enabled: true, apiKey: 'synth', nested: { token: 'abc' } } } });
  const view = manager.settingsView('plug');
  assert.equal(view.apiKey, '******');
  assert.equal(view.nested, '******');
  manager.register({
    manifest: normalizeManifest({
      id: 'secret-skill', name: 'Secret',
      configSchema: { nested: { type: 'object', secret: true }, accounts: { type: 'array' } },
      settings: { nested: { token: 'x' } }
    }).manifest,
    providers: { 'x': () => 1 }
  });
  updateConfig({ skills: { 'secret-skill': { accounts: [{ id: 'a', key: 'real-key', model: 'm' }] } } });
  const secretView = manager.settingsView('secret-skill');
  assert.equal(secretView.accounts[0].key, '******');
  assert.equal(secretView.accounts[0].model, 'm');

  // Reload deactivates and disposes the previous instance; prune removes missing ids.
  manager.register({ ...skill, manifest: normalizeManifest({ id: 'plug', name: 'Plug v2', capabilities: ['plug.cap'] }).manifest });
  assert.equal(deactivated, 1);
  assert.equal(disposed, 1);
  assert.equal(manager.pruneMissing(['secret-skill'], {}).includes('plug'), true);
  assert.equal(manager.summary().total, 1);
});

await check('execution: batch planning, concurrency, dedupe, ordering, timeout/cancel', async () => {
  // MA-12: execution policy comes from an explicit resolver (no module-level Registry default).
  const execPolicy = createToolPolicyResolver({
    definitions: [
      { id: 'get_recent_messages', execution: { effect: 'read', parallel: true, dedupe: true, runCache: true, retryEffect: 'read' } },
      { id: 'get_active_members', execution: { effect: 'read', parallel: true, dedupe: true, runCache: true, retryEffect: 'read' } },
      { id: 'web_search', execution: { effect: 'read', parallel: true, dedupe: true, runCache: true, retryEffect: 'read' } },
      { id: 'send_message', execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'external' } },
      { id: 'memory_append', execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'non-idempotent' } },
      { id: 'finish', execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'repeatable' } }
    ]
  });
  const policy = (target) => execPolicy(target);

  assert.equal(toolEffect('get_recent_messages', policy), 'read');
  assert.equal(toolEffect('send_message', policy), 'write');
  assert.equal(toolEffect('unknown_tool_abc', policy), 'write');
  assert.equal(toolEffect('get_recent_messages'), 'write');
  assert.equal(toolSideEffect('send_message', policy), TOOL_SIDE_EFFECT.EXTERNAL);
  assert.equal(toolAllowsAutomaticRetry('web_search', policy), true);
  assert.equal(toolAllowsAutomaticRetry('send_message', policy), false);
  assert.equal(toolAllowsAutomaticRetry('unknown_tool_abc', policy), false);

  const reads = [call('get_recent_messages'), call('get_active_members')];
  assert.equal(planToolBatch(reads, { resolvePolicy: policy }).parallel, true);
  assert.equal(planToolBatch([call('web_search'), call('send_message')], { resolvePolicy: policy }).parallel, false);
  assert.equal(planToolBatch(reads, { resolvePolicy: policy, hooksPresent: true }).parallel, false);
  assert.equal(planToolBatch(reads, { resolvePolicy: policy, parallelReadOnly: false }).parallel, false);
  const dupPlan = planToolBatch([call('web_search', '{"q":"a"}'), call('web_search', '{"q":"a"}'), call('web_search', '{"q":"b"}')], { resolvePolicy: policy });
  assert.deepEqual(dupPlan.dedupeOf, [-1, 0, -1]);

  const state = createToolExecutionState({ maxParallel: 2 });
  let active = 0;
  let maxActive = 0;
  let runs = 0;
  const calls = Array.from({ length: 4 }, (_, i) => call('web_search', JSON.stringify({ q: i })));
  const started = Date.now();
  const results = await executeToolBatch(calls, async (c, index) => {
    runs += 1;
    active += 1;
    maxActive = Math.max(maxActive, active);
    await sleep(30);
    active -= 1;
    return { content: `r${index}` };
  }, { state, maxParallel: 2, resolvePolicy: policy });
  assert.equal(runs, 4);
  assert.ok(maxActive <= 2 && maxActive === 2);
  assert.deepEqual(results.map(r => r.value.content), ['r0', 'r1', 'r2', 'r3']);
  assert.ok(Date.now() - started >= 55);
  assert.equal(state.active, 0);

  // Dedupe exec count and result metadata.
  const dedupeCalls = [call('web_search', '{"q":"same"}'), call('web_search', '{"q":"same"}')];
  const plan = planToolBatch(dedupeCalls, { resolvePolicy: policy });
  let dedupeRuns = 0;
  const dedupeResults = await executeToolBatch(dedupeCalls, async () => { dedupeRuns += 1; return { content: 'x' }; }, { dedupeOf: plan.dedupeOf, resolvePolicy: policy });
  assert.equal(dedupeRuns, 1);
  assert.equal(dedupeResults[1].deduped, true);
  assert.equal(dedupeResults[1].execMs, 0);

  // Partial failure does not cancel siblings.
  const mixed = await executeToolBatch(
    [call('get_recent_messages'), call('get_active_members')],
    async (c, index) => {
      if (index === 0) throw new Error('boom');
      return { content: 'ok' };
    },
    { resolvePolicy: policy }
  );
  assert.equal(mixed[0].value.isError, true);
  assert.equal(mixed[0].error, 'boom');
  assert.equal(mixed[1].value.content, 'ok');

  // Batch-timeout returns timeout result but keeps underlying slot until settle.
  const timeoutState = createToolExecutionState({ maxParallel: 1 });
  let release;
  let lateSettled = false;
  const timeoutBatch = await executeToolBatch([call('web_search', '{"q":"slow"}')], async () => {
    await new Promise(resolve => { release = resolve; });
    lateSettled = true;
    return { content: 'late' };
  }, { state: timeoutState, timeoutMs: 30, resolvePolicy: policy });
  assert.equal(timeoutBatch[0].timedOut, true);
  assert.equal(timeoutBatch[0].value.isError, true);
  assert.equal(timeoutState.active, 1);
  assert.equal(timeoutState.stats.timeouts, 1);
  // A second batch cannot start while the timed-out underlying call still occupies capacity.
  let secondRun = 0;
  const blockedBatch = await executeToolBatch([call('web_search', '{"q":"next"}')], async () => {
    secondRun += 1;
    return { content: 'never' };
  }, { state: timeoutState, maxParallel: 1, resolvePolicy: policy });
  assert.equal(secondRun, 0);
  assert.equal(blockedBatch[0].notStarted, true);
  assert.equal(timeoutState.stats.notStarted, 1);
  release();
  await sleep(10);
  assert.equal(lateSettled, true);
  assert.equal(timeoutState.active, 0);
  assert.equal(timeoutState.stats.lateCompletions, 1);

  // Cancellation: pre-aborted batch never calls run; mid-flight abort marks cancelled.
  const controller = new AbortController();
  controller.abort();
  let abortedRuns = 0;
  const preAborted = await executeToolBatch([call('web_search')], async () => { abortedRuns += 1; return { content: '' }; }, { signal: controller.signal, resolvePolicy: policy });
  assert.equal(abortedRuns, 0);
  assert.equal(preAborted[0].cancelled, true);

  const midController = new AbortController();
  const pending = executeToolBatch([call('web_search', '{"q":"c"}')], async () => {
    await sleep(200);
    return { content: 'late' };
  }, { signal: midController.signal, resolvePolicy: policy });
  await sleep(15);
  midController.abort();
  const midResults = await pending;
  assert.equal(midResults[0].cancelled, true);

  const clamped = clampToolResult('x'.repeat(100), { maxChars: 20, recoverHint: 'file_read(offset=20)' });
  assert.equal(clamped.truncated, true);
  assert.equal(clamped.originalChars, 100);
  assert.match(clamped.content, /结果已截断/);
});

await check('execution: blocking side effects tracked across session messages', () => {
  const blockPolicy = createToolPolicyResolver({
    definitions: [
      { id: 'web_search', execution: { effect: 'read', parallel: true, dedupe: true, runCache: true, retryEffect: 'read' } },
      { id: 'send_message', execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'external' } },
      { id: 'memory_append', execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'non-idempotent' } }
    ]
  });
  const messages = [];
  noteBlockingToolAttempt(messages, 'send_message', blockPolicy);
  noteBlockingToolAttempt(messages, 'web_search', blockPolicy);
  assert.equal(findBlockingToolSideEffect(messages, blockPolicy).name, 'send_message');
  const readOnlyMessages = [{ toolCall: { name: 'web_search', isError: false } }];
  assert.equal(findBlockingToolSideEffect(readOnlyMessages, blockPolicy), null);
  const failedWrite = [{ toolCall: { name: 'memory_append', isError: true } }];
  assert.equal(findBlockingToolSideEffect(failedWrite, blockPolicy).name, 'memory_append');
  assert.equal(findBlockingToolSideEffect(failedWrite, blockPolicy).isError, true);
});

await check('guard: catalog, loaded tier, availability recheck, args repair, privacy, facts', async () => {
  const catalog = [
    { id: 'core_read', name: 'core_read', tier: 'core', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
    { id: 'opt_read', name: 'opt_read', tier: 'optional', parameters: { type: 'object', properties: {} } }
  ];
  const rejectedMissing = guardToolInvocation({ toolName: 'nope', rawArguments: '{}', currentTurnCatalog: catalog });
  assert.equal(rejectedMissing.ok, false);
  assert.equal(rejectedMissing.reasonCode, GUARD_REASON.NOT_IN_ACTIVE_CATALOG);
  assert.match(rejectedMissing.content, /未知工具/);

  // Guard parses/repairs arguments only; schema required is enforced by the handler.
  const zero = guardToolInvocation({ toolName: 'core_read', rawArguments: 'not-json', currentTurnCatalog: catalog });
  assert.equal(zero.ok, false);
  assert.equal(zero.reasonCode, GUARD_REASON.INVALID_ARGUMENTS);
  assert.equal(guardToolInvocation({ toolName: 'core_read', rawArguments: '{}', currentTurnCatalog: catalog }).ok, true);

  const repaired = guardToolInvocation({ toolName: 'core_read', rawArguments: '{text: hi，咋了}', currentTurnCatalog: catalog });
  assert.equal(repaired.ok, true);
  assert.equal(repaired.args.text, 'hi，咋了');
  assert.ok(repaired.argsRepaired.includes('unquoted-value'));
  assert.equal(guardRepair('{text: hi}', { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }).args.text, 'hi');

  const doubleEncoded = guardToolInvocation({ toolName: 'core_read', rawArguments: JSON.stringify('{"text":"inner"}'), currentTurnCatalog: catalog });
  assert.equal(doubleEncoded.ok, true);
  assert.equal(doubleEncoded.args.text, 'inner');
  assert.match(doubleEncoded.argsRepaired, /double-encoded/);

  const notLoaded = guardToolInvocation({ toolName: 'opt_read', rawArguments: '{}', currentTurnCatalog: catalog, loadedTools: new Set() });
  assert.equal(notLoaded.ok, false);
  assert.equal(notLoaded.reasonCode, GUARD_REASON.NOT_LOADED);
  const loaded = guardToolInvocation({
    toolName: 'opt_read', rawArguments: '{}', currentTurnCatalog: catalog,
    loadedTools: new Set(['opt_read']), availabilityResolver: () => ({ enabled: true })
  });
  assert.equal(loaded.ok, true);

  const unavailable = guardToolInvocation({
    toolName: 'core_read', rawArguments: '{"text":"a"}', currentTurnCatalog: catalog,
    loadedTools: new Set(), availabilityResolver: () => ({ enabled: false, reason: 'switch-off' })
  });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.reasonCode, GUARD_REASON.AVAILABILITY_CHANGED);

  const aborted = new AbortController();
  aborted.abort();
  const cancelled = guardToolInvocation({ toolName: 'core_read', rawArguments: '{"text":"a"}', currentTurnCatalog: catalog, cancellationSignal: aborted.signal });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.reasonCode, GUARD_REASON.PRE_HANDLER_GUARD);

  const privacy = guardToolInvocation({ toolName: 'core_read', rawArguments: '{"text":"a"}', currentTurnCatalog: catalog, assertPrivacy: () => { throw new Error('PRIVACY_CHANGED'); } });
  assert.equal(privacy.ok, false);
  assert.equal(privacy.reasonCode, GUARD_REASON.PRE_HANDLER_GUARD);

  // Live recheck: catalog replacement after prepare rejects before handler.
  const mutableCatalog = [...catalog];
  const decision = guardToolInvocation({
    toolName: 'core_read', rawArguments: '{"text":"a"}', currentTurnCatalog: mutableCatalog,
    loadedTools: new Set(), availabilityResolver: () => ({ enabled: true })
  });
  assert.equal(decision.ok, true);
  mutableCatalog.length = 0;
  const rechecked = recheckPreparedToolInvocation(decision);
  assert.equal(rechecked.ok, false);
  assert.equal(rechecked.reasonCode, GUARD_REASON.NOT_IN_ACTIVE_CATALOG);

  // Recheck rejection does not start handler and records started=false fact.
  let handlerRuns = 0;
  const blockedInvocation = await runGuardedInvocation({
    ctx: {}, invoke: () => { handlerRuns += 1; return { content: 'x' }; }, recheck: () => rechecked
  });
  assert.equal(handlerRuns, 0);
  assert.equal(blockedInvocation.isError, true);
  assert.equal(blockedInvocation.reasonCode, GUARD_REASON.NOT_IN_ACTIVE_CATALOG);
  assert.equal(getToolInvocationFacts(blockedInvocation).started, false);

  // Success, argsRepaired echo, handler failure after entry, sender.withPolicy order.
  const order = [];
  const sender = {
    async withPolicy(guard, runHandler) {
      guard();
      order.push('withPolicy');
      return runHandler();
    }
  };
  const observed = [];
  const success = await withObservation({
    event: (type, fields) => observed.push({ type, fields }),
    describe: () => undefined
  }, () => runGuardedInvocation({
    ctx: { sender, runSignal: new AbortController().signal, assertPrivacy: () => order.push('privacy') },
    args: { text: 'a' }, argsRepaired: 'unquoted-value',
    invoke: (signal) => { order.push('invoke'); return { content: `echo:${signal.aborted}` }; }
  }));
  assert.equal(success.content, 'echo:false');
  assert.equal(success.argsRepaired, 'unquoted-value');
  assert.deepEqual(order.slice(0, 2), ['privacy', 'withPolicy']);
  assert.equal(getToolInvocationFacts(success).started, true);

  const thrown = await runGuardedInvocation({ ctx: {}, invoke: () => { throw new Error('handler-fail'); } });
  assert.equal(thrown.isError, true);
  assert.match(thrown.content, /handler-fail/);
  assert.equal(getToolInvocationFacts(thrown).started, true);

  const beforeEntry = await runGuardedInvocation({
    ctx: {
      sender: { withPolicy: (guard, runHandler) => { guard(); return runHandler(); } },
      assertPrivacy: () => { throw new Error('PRIVACY_CHANGED'); }
    },
    invoke: () => ({ content: 'never' })
  });
  assert.equal(beforeEntry.isError, true);
  assert.equal(beforeEntry.reasonCode, GUARD_REASON.PRE_HANDLER_GUARD);
  assert.equal(getToolInvocationFacts(beforeEntry).started, false);
  assert.ok(observed.some(r => r.fields.outcome === 'handler-started'));
});

await check('observation: throwing fields/controls/observers never change business results or original errors', async () => {
  const businessError = new Error('synthetic-business-failure');
  const signal = { get aborted() { throw new Error('synthetic-signal-getter'); } };
  const throwingScope = {
    purpose: 'chat', correlation: { runId: 'run-synthetic' },
    event() { throw new Error('synthetic-observer-failure'); },
    describe() { throw new Error('synthetic-describe-failure'); }
  };
  const throwingFields = { get tool() { throw new Error('synthetic-field-getter'); } };
  const success = await withObservation(throwingScope, () => observeOperation('tool', throwingFields, async (ids) => ({ ok: true, ids })));
  assert.deepEqual(success, { ok: true, ids: {} });
  const attempt = await withObservation({
    purpose: 'chat', event: () => {}, describe: value => value
  }, () => observeOperation('model.attempt', {
    model: 'fixture-model', timedOut: () => { throw new Error('synthetic-timedOut-failure'); }, signal
  }, async () => ({ ok: true, status: 200 })));
  assert.deepEqual(attempt, { ok: true, status: 200 });
  await assert.rejects(
    withObservation(throwingScope, () => observeOperation('model.call', throwingFields, async () => { throw businessError; })),
    error => error === businessError
  );
});

await check('result cache: canonical keys, eviction, revision, invalidation facts', async () => {
  // MA-12: cache/tool policy checks take an explicit resolver (no module-level Registry default).
  const cachePolicy = createToolPolicyResolver({
    definitions: [
      { id: 'web_search', execution: { effect: 'read', parallel: true, dedupe: true, runCache: true, retryEffect: 'read' } },
      { id: 'world_fetch', execution: { effect: 'read', parallel: true, dedupe: true, runCache: false, retryEffect: 'read' } },
      { id: 'finish', execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'repeatable' } },
      { id: 'send_message', execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'non-idempotent' } },
      { id: 'memory_append', execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'non-idempotent' } }
    ]
  });
  assert.equal(toolResultCacheKey('get_recent_messages', '{"limit":5,"day":"d"}'), toolResultCacheKey('get_recent_messages', '{"day":"d","limit":5}'));
  assert.equal(isRunCacheableTool('web_search', cachePolicy), true);
  assert.equal(isRunCacheableTool('world_fetch', cachePolicy), false);
  assert.equal(isRunCacheableTool('send_message', cachePolicy), false);
  assert.equal(isRunCacheableTool('web_search'), false);

  const cache = createToolResultCache({ maxEntries: 2 });
  assert.equal(cache.lookup('web_search', '{"q":"a"}'), null);
  const rev0 = cache.revision;
  const entry = cache.remember('web_search', '{"q":"a"}', 'result-a', { callOrdinal: 2 });
  assert.equal(entry.fromCall, 2);
  assert.equal(cache.lookup('web_search', '{"q":"a"}').chars, 8);
  assert.equal(cache.remember('web_search', '{"q":"a"}', 'ignored'), entry);
  assert.equal(cache.remember('web_search', '{"q":"b"}', 'result-b', { revision: rev0 + 1 }), null);
  cache.remember('web_search', '{"q":"b"}', 'b');
  cache.remember('web_search', '{"q":"c"}', 'c');
  assert.equal(cache.size, 2);
  assert.equal(cache.lookup('web_search', '{"q":"a"}'), null);
  assert.equal(cache.remember('web_search', '{"q":"d"}', 'x'.repeat(300000)), null);
  assert.match(cachedToolResultContent('web_search', 3), /第 3 次/);
  cache.clear();
  assert.equal(cache.revision, rev0 + 1);

  // Invalidation: read tools never invalidate; repeatable write never invalidates.
  assert.equal(shouldInvalidateToolCacheResult('web_search', { content: 'x' }, cachePolicy), false);
  assert.equal(shouldInvalidateToolCacheResult('finish', { content: 'x' }, cachePolicy), false);
  // Guard rejection without invocation facts does not invalidate.
  assert.equal(shouldInvalidateToolCacheResult('memory_append', { isError: true, reasonCode: GUARD_REASON.NOT_IN_ACTIVE_CATALOG }, cachePolicy), false);
  // Handler started (facts) invalidates even when returning a guard-like reasonCode.
  const startedResult = await runGuardedInvocation({
    ctx: {}, invoke: () => ({ content: 'x', reasonCode: GUARD_REASON.INVALID_ARGUMENTS, isError: true })
  });
  assert.equal(shouldInvalidateToolCacheResult('memory_append', startedResult, cachePolicy), true);
  // Handler never started (pre-handler guard failure) does not invalidate.
  const notStartedResult = await runGuardedInvocation({
    ctx: {
      sender: { withPolicy: (guard, runHandler) => { guard(); return runHandler(); } },
      assertPrivacy: () => { throw new Error('PRIVACY_CHANGED'); }
    },
    invoke: () => ({ content: 'x' })
  });
  assert.equal(shouldInvalidateToolCacheResult('memory_append', notStartedResult, cachePolicy), false);
  // Unknown/default write result without facts invalidates.
  assert.equal(shouldInvalidateToolCacheResult('memory_append', { content: 'ok' }, cachePolicy), true);
});

await check('run memo: per-session WeakMap and monotonic sequence', () => {
  const session = {};
  const memo = runMemoOf(session);
  assert.equal(memo, runMemoOf(session));
  assert.equal(nextRunSeq(memo), 1);
  assert.equal(nextRunSeq(memo), 2);
  assert.equal(runMemoOf(null), null);
  assert.equal(nextRunSeq(null), 0);
});

await check('tool management projection: pure snapshots, secret fail-closed, duplicates', () => {
  const defs = [
    { id: 'alpha', name: 'Alpha', description: 'normal', category: 'system', defaultEnabled: true, parameters: { type: 'object' } },
    { id: 'alpha', name: 'Alpha 2', description: 'Bearer short-marker', category: 'system', defaultEnabled: true, parameters: { type: 'object' } },
    { id: 'beta', name: 'Beta', description: 'x', category: 'query', defaultEnabled: true, parameters: { type: 'object' }, apiKey: 'leak' }
  ];
  const projection = projectToolManagement({
    registryDefinitions: defs,
    sessionVisibleToolIds: ['alpha'],
    builtinDefinitions: [defs[0]],
    toolsConfig: { enabled: true, crossChatSend: false, categories: { query: true }, overrides: { alpha: false } }
  });
  assert.equal(projection.schemaVersion, 1);
  assert.equal(projection.managementMode, 'read-only');
  assert.equal(projection.builtinDescriptionCount, 60);
  assert.equal(BUILTIN_TOOL_DESCRIPTIONS.length, 60);
  const alpha = projection.tools.find(t => t.toolId === 'alpha');
  assert.equal(alpha.duplicateDefinitions, 1);
  assert.equal(alpha.availability.state, 'UNAVAILABLE');
  assert.equal(alpha.availability.reasonCodes.includes('tool-disabled'), true);
  assert.equal(alpha.description.status, 'unknown');
  assert.equal(alpha.sourceBinding, 'unknown');
  assert.equal(alpha.states.sessionVisible, 'visible');
  assert.equal(alpha.states.executionAuthorized, 'not-evaluated');
  const beta = projection.tools.find(t => t.toolId === 'beta');
  assert.equal(beta.registryFacts.category.status, 'provided');
  assert.equal(projection.tools.find(t => t.toolId === 'send_message').staticMatch, 'DECLARED');
  assert.throws(() => projectToolManagement({ registryDefinitions: 'bad' }), /invalid-tool-management-snapshot/);
  assert.throws(() => projectToolManagement({ registryDefinitions: [{ id: 'bad id' }] }), /invalid-tool-management-snapshot/);
  assert.throws(() => projectToolManagement({ registryDefinitions: [], sessionVisibleToolIds: ['ghost'] }), /invalid-tool-management-snapshot/);
});

await check('controlled tools: tier projection, tool_load, finish, check_holiday', async () => {
  resetRegistry();
  resetConfig();
  const ids = registerControlledTools({ registry });
  assert.deepEqual(ids, [...CONTROLLED_TOOL_IDS]);
  assert.equal(listTools().length, 3);
  assert.equal(toolTier(getTool('tool_load')), 'core');
  assert.equal(toolTier(getTool('check_holiday')), 'optional');
  assert.equal(isOptionalTool(getTool('finish')), false);
  const split = splitToolDefs(listTools());
  assert.deepEqual(split.optional.map(d => d.id), ['check_holiday']);
  assert.match(toolSummary(getTool('check_holiday')), /节日/);
  assert.ok(toolParameterLines(getTool('check_holiday')).length > 0);
  assert.ok(toolLimitLines(getTool('tool_load')).length > 0);

  const ctx = { loadedTools: new Set(), session: {} };
  const load = await getTool('tool_load').execute(ctx, { id: 'check_holiday' });
  assert.equal(load.isError, undefined);
  assert.equal(JSON.parse(load.content).loaded, 'check_holiday');
  assert.equal(ctx.loadedTools.has('check_holiday'), true);
  const again = await getTool('tool_load').execute(ctx, { ids: ['check_holiday', 'tool_load', 'ghost_tool'] });
  const againJson = JSON.parse(again.content);
  assert.equal(againJson.alreadyLoaded.includes('check_holiday'), true);
  assert.equal(againJson.alreadyCore.includes('tool_load'), true);
  assert.equal(againJson.failed[0].id, 'ghost_tool');
  const unknown = await getTool('tool_load').execute(ctx, { id: 'ghost_tool' });
  assert.equal(unknown.isError, true);
  const tooMany = await getTool('tool_load').execute(ctx, { ids: Array.from({ length: 9 }, (_, i) => `t${i}`) });
  assert.equal(tooMany.isError, true);

  const finish = await getTool('finish').execute(ctx, { summary: '话题结束', activeTopic: 'demo' });
  assert.equal(JSON.parse(finish.content).finished, true);
  assert.equal(ctx.session.finishReason, '话题结束');
  assert.equal(ctx.session.outcome.turn.finish, true);
  assert.equal(ctx.session.outcome.turn.endTopic, true);

  const holiday = await getTool('check_holiday').execute(ctx, { days: 0 });
  const parsed = JSON.parse(holiday.content);
  assert.ok('today' in parsed && 'upcoming' in parsed && typeof parsed.note === 'string');
  assert.equal(holiday.isError, undefined);
  resetRegistry();
});

const failed = checks.filter(c => !c.pass);
console.log(`TOOL-RUNTIME checks: ${checks.length - failed.length}/${checks.length} PASS`);
if (failed.length) process.exitCode = 1;

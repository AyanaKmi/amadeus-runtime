// MA-12-04-B1: public formal tool environment contracts.
// Offline only: in-memory synthetic tools/config; no model, network, QQ, files, or production data.
import assert from 'node:assert/strict';
import {
  createToolEnvironment,
  createToolRegistry,
  CATEGORY_META,
  createToolRegistryPort,
  createToolServicesIssuer,
  createToolServices,
  createToolExecutionPolicyResolver,
  createPublicConfigProvider,
  registerControlledTools,
  CONTROLLED_TOOL_IDS,
  toOpenAiTools,
  prepareToolInvocation,
  executePreparedTool
} from '../src/runtime/tool-environment.js';

const checks = [];
const check = async (name, fn) => {
  await fn();
  checks.push(name);
  console.log(`PASS ${name}`);
};

const schema = { type: 'object', properties: { v: { type: 'string' } } };
const makeConfig = (overrides = {}) => ({
  tools: { enabled: true, crossChatSend: false, categories: {}, overrides: {}, ...(overrides.tools ?? {}) },
  localCapability: { enabled: overrides.localCapabilityEnabled === true },
  skills: {}
});
const makeEnv = (extra = {}) => {
  const config = makeConfig(extra.configOverrides ?? {});
  const configProvider = createPublicConfigProvider({ getConfig: () => config });
  return createToolEnvironment({
    configProvider,
    toolConfig: config.tools,
    visionEnabled: extra.visionEnabled ?? true,
    searchEnabled: extra.searchEnabled ?? true,
    ...(extra.services ? { services: extra.services } : {})
  });
};

await check('environment: instance registry + controlled tools + policy + execution', async () => {
  const env = makeEnv();
  assert.equal(typeof env.registry.registerTool, 'function');
  assert.equal(typeof env.runtime.availability, 'function');
  assert.equal(typeof env.runtime.createRunSnapshot, 'function');
  const ids = registerControlledTools({ registry: env.registry });
  assert.deepEqual(ids, [...CONTROLLED_TOOL_IDS]);
  assert.equal(env.registry.listTools().length, 3);
  assert.equal(env.registry.getTool('tool_load').tier, 'core');
  assert.equal(env.registry.getTool('check_holiday').tier, 'optional');
  assert.equal(env.registry.isTrustedToolDefinition(env.registry.getTool('check_holiday')), true);
  assert.equal(env.registry.isBuiltinToolDefinition(env.registry.getTool('check_holiday')), true);
  assert.equal(env.runtime.resolvePolicy('check_holiday').effect, 'read');
  assert.equal(env.runtime.resolvePolicy('check_holiday').runCache, true);
  assert.equal(env.runtime.resolvePolicy('finish').effect, 'write');
  assert.equal(env.runtime.resolvePolicy('finish').retryEffect, 'repeatable');
  assert.equal(env.runtime.resolvePolicy('tool_load').retryEffect, 'repeatable');
  assert.ok(CATEGORY_META?.system?.name);

  const defs = env.registry.listTools();
  const ctx = { loadedTools: new Set(), session: {}, toolAvailability: (id, def) => env.runtime.availability(def ?? id) };
  const load = await env.registry.getTool('tool_load').execute(ctx, { id: 'check_holiday' });
  assert.equal(load.isError, undefined);
  assert.equal(JSON.parse(load.content).loaded, 'check_holiday');
  assert.equal(ctx.loadedTools.has('check_holiday'), true);
  const unknown = await env.registry.getTool('tool_load').execute(ctx, { id: 'ghost_tool' });
  assert.equal(unknown.isError, true);

  const holiday = await env.registry.getTool('check_holiday').execute(ctx, { days: 0 });
  assert.equal(holiday.isError, undefined);
  const parsedHoliday = JSON.parse(holiday.content);
  assert.ok('today' in parsedHoliday && 'upcoming' in parsedHoliday);

  const finishCtx = { session: {} };
  const finish = await env.registry.getTool('finish').execute(finishCtx, { summary: '话题结束', activeTopic: 'demo' });
  assert.equal(JSON.parse(finish.content).finished, true);
  assert.equal(finishCtx.session.outcome.turn.endTopic, true);

  // Same guard/shared execution path as public tools.js.
  const prepared = prepareToolInvocation(defs, ctx, 'check_holiday', '{}');
  assert.equal(prepared.ok, true);
  const executed = await executePreparedTool(ctx, prepared, {});
  assert.equal(executed.isError, undefined);
  assert.equal(toOpenAiTools(defs).length, 3);
  env.dispose();
  assert.equal(env.disposed, true);
});

await check('instance isolation: definitions, trust and disposal do not leak across instances', async () => {
  const a = makeEnv();
  const b = makeEnv();
  let aCalls = 0;
  let bCalls = 0;
  const aDef = a.registry.registerTool({
    id: 'probe', name: 'probe', parameters: schema,
    execution: { effect: 'read', parallel: true, dedupe: true, runCache: true, retryEffect: 'read' },
    execute: async () => { aCalls += 1; return { content: 'a' }; }
  }, { trustedExecution: true });
  assert.equal(b.registry.getTool('probe'), null);
  const bDef = b.registry.registerTool({
    id: 'probe', name: 'probe', parameters: schema,
    execution: { effect: 'read', parallel: true, dedupe: true, runCache: true, retryEffect: 'read' },
    execute: async () => { bCalls += 1; return { content: 'b' }; }
  }, { trustedExecution: false });
  assert.notEqual(aDef, bDef);
  assert.equal(a.registry.isTrustedToolDefinition(aDef), true);
  assert.equal(b.registry.isTrustedToolDefinition(bDef), false);
  assert.equal(a.registry.isTrustedToolDefinition(bDef), false);
  assert.equal(a.runtime.resolvePolicy('probe').effect, 'read');
  assert.equal(b.runtime.resolvePolicy('probe').effect, 'write');
  assert.equal(b.runtime.resolvePolicy('probe').source, 'unknown');
  const ra = await a.registry.getTool('probe').execute({}, {});
  assert.equal(ra.content, 'a');
  assert.equal(aCalls, 1);
  assert.equal(bCalls, 0);

  // Ownership: stale/wrong expected definition cannot remove the current one.
  assert.equal(a.registry.unregisterTool('probe', bDef), false);
  assert.equal(a.registry.getTool('probe'), aDef);
  const replacement = a.registry.registerTool({ id: 'probe', name: 'probe2', parameters: schema, execute: async () => ({ content: 'a2' }) }, { trustedExecution: true });
  assert.equal(a.registry.unregisterTool('probe', aDef), false);
  assert.equal(a.registry.getTool('probe'), replacement);
  assert.equal(a.registry.unregisterTool('probe', replacement), true);
  assert.equal(a.registry.getTool('probe'), null);

  // Snapshot/revocation: old definition cannot be executed after replacement.
  const c = makeEnv();
  const cDef1 = c.registry.registerTool({ id: 'snap', name: 'snap', parameters: schema, execute: async () => ({ content: 'v1' }) }, { trustedExecution: true });
  const snapshot = c.runtime.createRunSnapshot();
  assert.equal(snapshot.isDefinitionCurrent(cDef1), true);
  const cDef2 = c.registry.registerTool({ id: 'snap', name: 'snap', parameters: schema, execute: async () => ({ content: 'v2' }) }, { trustedExecution: true });
  assert.equal(snapshot.isDefinitionCurrent(cDef1), false);
  assert.equal(snapshot.availability(cDef1).code, 'definition-revoked');
  assert.equal(snapshot.isDefinitionCurrent(cDef2), true);

  a.dispose();
  assert.throws(() => a.registry.registerTool({ id: 'late', name: 'late', execute: async () => ({}) }), /已释放/);
  assert.equal(b.registry.getTool('probe'), bDef);
  assert.equal(await b.registry.getTool('probe').execute({}, {}).then((r) => r.content), 'b');
  assert.equal(bCalls, 1);
  a.dispose(); // idempotent
  b.dispose();
  c.dispose();
});

await check('rejection/cancellation/privacy fail closed before handler and optional loader', async () => {
  const env = makeEnv();
  registerControlledTools({ registry: env.registry });
  let calls = 0;
  const defs = [
    ...env.registry.listTools(),
    env.registry.registerTool({
      id: 'counted', name: 'counted', parameters: schema,
      execute: async () => { calls += 1; return { content: 'ran' }; }
    }, { trustedExecution: true })
  ];
  const baseCtx = { loadedTools: new Set(), toolAvailability: () => ({ enabled: true }) };

  // Optional tool must be loaded before execution.
  const notLoaded = prepareToolInvocation(defs, baseCtx, 'check_holiday', '{}');
  assert.equal(notLoaded.ok, false);
  assert.equal(notLoaded.reasonCode, 'not-loaded');

  // Dynamic availability denial rechecked at prepare.
  const disabled = prepareToolInvocation(defs, { ...baseCtx, toolAvailability: () => ({ enabled: false, code: 'tool-disabled' }) }, 'counted', '{}');
  assert.equal(disabled.ok, false);
  assert.equal(disabled.reasonCode, 'availability-changed');

  // Cancel signal rejects before handler.
  const controller = new AbortController();
  controller.abort(Object.assign(new Error('cancelled'), { code: 'USER_ABORT' }));
  const cancelled = prepareToolInvocation(defs, baseCtx, 'counted', '{}', { signal: controller.signal });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.reasonCode, 'pre-handler-guard');

  // Privacy assertion rejects before handler.
  const privacy = prepareToolInvocation(defs, { ...baseCtx, assertPrivacy() { throw new Error('privacy-denied'); } }, 'counted', '{}');
  assert.equal(privacy.ok, false);
  assert.equal(privacy.reasonCode, 'pre-handler-guard');
  assert.equal(calls, 0);

  // tool_load honours explicit availability resolver denial.
  const ctx = { loadedTools: new Set(), session: {} };
  const loadResult = await env.registry.getTool('tool_load').execute({ ...ctx, toolAvailability: () => ({ enabled: false, code: 'tool-disabled', reason: '已关闭' }) }, { id: 'check_holiday' });
  assert.equal(loadResult.isError, true);
  assert.match(loadResult.content, /工具不可用/);
  assert.equal(ctx.loadedTools.has('check_holiday'), false);
  env.dispose();
});

await check('tool services issuer domain and registry port ownership', async () => {
  const env = makeEnv({
    services: {
      dayDigest: { summary: () => ({ text: 'ok' }) },
      usage: {
        buildSubject: () => 's', buildChat: () => 'c', attributionOf: () => 'a',
        resolvePermission: () => true, audit: () => ({ ok: true })
      },
      invalid: { summary: 'not-a-function' }
    }
  });
  const services = env.runtime.services;
  assert.deepEqual(Object.keys(services).sort(), ['dayDigest', 'usage']);
  assert.equal(services.dayDigest.summary().text, 'ok');
  assert.equal(env.runtime.toolContextFields(services), services);
  const issuer2 = createToolServicesIssuer();
  assert.equal(issuer2.accepts(services), false);
  assert.throws(() => createToolServices({ dayDigest: { summary: () => ({}) } }), /issuer/);
  const foreign = issuer2.create({ dayDigest: { summary: () => ({ text: 'foreign' }) } });
  assert.equal(issuer2.accepts(foreign), true);
  assert.equal(env.runtime.toolContextFields(foreign), null);
  issuer2.dispose();
  assert.equal(issuer2.accepts(foreign), false);
  env.dispose();
  assert.equal(env.runtime.toolContextFields(services), null);

  const regEnv = makeEnv();
  const port = createToolRegistryPort({ registry: regEnv.registry });
  assert.equal(port.source, 'registry-instance');
  assert.equal(port.hasOwnershipLookup, true);
  const def = port.register({ id: 'ported', name: 'ported', execute: async () => ({ content: 'p' }) });
  assert.equal(port.get('ported'), def);
  assert.equal(port.list().length, 1);
  assert.equal(port.unregister('ported', { ...def }), false);
  assert.equal(port.get('ported'), def);
  assert.equal(port.unregister('ported', def), true);
  assert.equal(port.get('ported'), null);
  assert.throws(() => createToolRegistryPort({}), /registerTool/);
  assert.throws(() => registerControlledTools({}), /显式 Tool Registry/);
  regEnv.dispose();
});

await check('localCapability gate remains fail-closed through public adapter', async () => {
  const env = makeEnv();
  env.registry.registerTool({
    id: 'local_probe', name: 'local_probe', localCapability: 'file.read', parameters: schema,
    execute: async () => ({ content: 'never' })
  }, { trustedExecution: true });
  const status = env.runtime.availability('local_probe');
  assert.equal(status.enabled, false);
  assert.equal(status.code, 'local-capability-denied');
  env.dispose();
});

console.log(`MA12-04-B1 TOOL-ENV checks: ${checks.length}/${checks.length} PASS`);

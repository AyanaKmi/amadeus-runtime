// Tool Runtime unit/contract tests. Offline only: synthetic definitions,
// synthetic documents, in-memory task store, and stubbed Runtime ports.
// Run directly with: node test/tools-unit.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createToolRegistry, createToolPolicy, createApprovalPort, createToolExecutor,
  createToolCache, createExampleToolset, registerExampleTools,
  normalizeSchema, parseToolArguments, validateArguments,
  ToolError, TOOL_ERROR_CODE as E, TOOL_SIDE_EFFECT as SE, TOOL_POLICY_DECISION as D
} from '../src/runtime/tools/index.js';
import { createRuntimeContext, runStateOf } from '../src/runtime/context.js';
import { createTracePort } from '../src/runtime/trace-port.js';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createStubRuntime() {
  const spans = [];
  const traceRuns = [];
  const runtime = createRuntimeContext({
    configPort: {
      get(key, fallback) {
        if (key === 'model') return 'mock-model';
        return fallback;
      },
      snapshot() { return { model: 'mock-model' }; }
    },
    pathPort: { root: '/tmp', logs: '/tmp', traces: '/tmp', ensure() {} },
    loggerPort: { debug() {}, info() {}, warn() {}, error() {}, recent() { return []; } },
    credentialPort: { resolve() { return null; }, describe() { return {}; } },
    tracePort: {
      begin(request) {
        const record = { request, spans: [], finished: null };
        traceRuns.push(record);
        return {
          enabled: true,
          sampled: true,
          get finished() { return record.finished !== null; },
          span() { return () => {}; },
          record() {},
          modelCall() {},
          toolCall(meta) {
            record.spans.push({ ...meta });
            spans.push({ runId: request.runId, ...meta });
          },
          finish(status) {
            record.finished = status;
            return record;
          }
        };
      },
      readRuns() { return traceRuns; },
      close() { return { ok: true }; }
    },
    env: {},
    clock: () => Date.now()
  });
  return { runtime, spans, traceRuns };
}

const stubEnv = createStubRuntime();
const runtime = stubEnv.runtime;

let sequence = 0;
function newRun(sessionId = 'session-a') {
  sequence += 1;
  return runtime.createRun({ sessionId, runId: `run-test-${sequence}` });
}

function instrument(definition, counter) {
  const original = definition.handler;
  return {
    ...definition,
    handler(args, ctx) {
      counter.handler += 1;
      return original(args, ctx);
    }
  };
}

const NO_ARGS_SCHEMA = { type: 'object', properties: {}, additionalProperties: false };

function textTool(overrides = {}) {
  const counter = { handler: 0 };
  const definition = instrument({
    name: 'text_tool',
    description: 'test tool',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false
    },
    sideEffect: SE.PURE,
    handler(args) { return `ok:${args.text}`; },
    ...overrides
  }, counter);
  return { definition, counter };
}

try {
  test('1 registry register/get/list/remove/duplicate/trust/projection', async () => {
    const registry = createToolRegistry();
    const def = {
      name: 'echo',
      description: 'Echo text',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', minLength: 1 } },
        required: ['text'],
        additionalProperties: false
      },
      sideEffect: SE.PURE,
      handler: (args) => args.text
    };
    const stored = registry.register(def, { trusted: true });
    assert.equal(stored.trusted, true);
    assert.equal(registry.get('echo'), stored);
    assert.equal(registry.has('echo'), true);
    assert.deepEqual(registry.list().map((item) => item.name), ['echo']);
    assert.equal(Object.isFrozen(stored), true);
    assert.throws(
      () => registry.register({ ...def }, { trusted: true }),
      (error) => error instanceof ToolError && error.code === E.ALREADY_EXISTS
    );
    const replaced = registry.register({ ...def, description: 'Echo v2', handler: () => 'v2' }, { trusted: true, replace: true });
    assert.notEqual(replaced, stored);
    assert.equal(registry.get('echo').description, 'Echo v2');
    assert.equal(registry.remove('echo'), true);
    assert.equal(registry.remove('echo'), false);
    assert.equal(registry.get('echo'), null);
    assert.equal(registry.has('echo'), false);

    assert.throws(() => registry.register({ ...def, name: 'bad name' }), (error) => error.code === E.INVALID_NAME);
    assert.throws(() => registry.register({ ...def, name: 'no_handler', handler: null }), (error) => error.code === E.INVALID_DEFINITION);
    assert.throws(() => registry.register({ ...def, name: 'bad_effect', sideEffect: 'WRITE' }), (error) => error.code === E.INVALID_DEFINITION);
    assert.throws(() => registry.register({ ...def, name: 'bad_timeout', timeoutMs: -1 }), (error) => error.code === E.INVALID_DEFINITION);

    // Untrusted by default; a definition's own trusted field is ignored.
    const untrusted = registry.register({ ...def, name: 'untrusted_echo', trusted: true });
    assert.equal(untrusted.trusted, false);
    // Constructor definitions stay untrusted unless wrapped.
    const constructorRegistry = createToolRegistry({ definitions: [def] });
    assert.equal(constructorRegistry.get('echo').trusted, false);
    const wrappedRegistry = createToolRegistry({ definitions: [{ definition: def, trusted: true }] });
    assert.equal(wrappedRegistry.get('echo').trusted, true);

    // Mutating the caller's object after register cannot change the stored definition.
    const mutable = { ...def, name: 'mutable_echo' };
    registry.register(mutable, { trusted: true });
    mutable.description = 'changed';
    mutable.handler = () => 'hijacked';
    mutable.parameters.properties.text = { type: 'number' };
    const frozen = registry.get('mutable_echo');
    assert.equal(frozen.description, 'Echo text');
    assert.equal(frozen.parameters.properties.text.type, 'string');
    assert.equal(frozen.handler({ text: 'x' }), 'x');

    // Projection: only trusted definitions, only model-facing fields, allow filter.
    const projection = registry.projectModelDefinitions();
    assert.ok(projection.some((item) => item.name === 'mutable_echo'));
    assert.ok(!projection.some((item) => item.name === 'untrusted_echo'));
    const only = registry.projectModelDefinitions({ allow: ['mutable_echo', 'untrusted_echo', 'missing'] });
    assert.deepEqual(only.map((item) => item.name), ['mutable_echo']);
    assert.deepEqual(registry.projectModelDefinitions({ allow: [] }), []);
    for (const item of projection) {
      assert.deepEqual(Object.keys(item).sort(), ['description', 'name', 'parameters']);
      assert.equal('handler' in item, false);
      assert.equal('trusted' in item, false);
      assert.equal(Object.isFrozen(item), true);
    }
  });

  test('2 argument schema validation and parsing boundaries', async () => {
    const schema = normalizeSchema({
      type: 'object',
      additionalProperties: false,
      properties: {
        mode: { type: 'string', enum: ['a', 'b'] },
        count: { type: 'integer', minimum: 1, maximum: 5 },
        name: { type: 'string', minLength: 2, maxLength: 4 },
        tags: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 3 },
        nested: {
          type: 'object',
          properties: { flag: { type: 'boolean' } },
          required: ['flag'],
          additionalProperties: false
        }
      },
      required: ['mode']
    });
    assert.equal(validateArguments(schema, { mode: 'a', count: 1, name: 'ab', tags: ['x'], nested: { flag: true } }).ok, true);
    assert.equal(validateArguments(schema, {}).ok, false);
    assert.equal(validateArguments(schema, { mode: 'c' }).ok, false);
    assert.equal(validateArguments(schema, { mode: 'a', count: 0 }).ok, false);
    assert.equal(validateArguments(schema, { mode: 'a', count: 6 }).ok, false);
    assert.equal(validateArguments(schema, { mode: 'a', count: 1.5 }).ok, false);
    assert.equal(validateArguments(schema, { mode: 'a', name: 'x' }).ok, false);
    assert.equal(validateArguments(schema, { mode: 'a', name: 'abcde' }).ok, false);
    assert.equal(validateArguments(schema, { mode: 'a', tags: [] }).ok, false);
    assert.equal(validateArguments(schema, { mode: 'a', tags: ['x', 2] }).ok, false);
    assert.equal(validateArguments(schema, { mode: 'a', nested: {} }).ok, false);
    assert.equal(validateArguments(schema, { mode: 'a', extra: true }).ok, false);
    assert.equal(validateArguments(schema, { mode: 'a', nested: { flag: true, extra: 1 } }).ok, false);

    assert.throws(() => normalizeSchema({ type: 'object', pattern: 'x' }), (error) => error.code === E.UNSUPPORTED_SCHEMA);
    assert.throws(() => normalizeSchema({ type: 'weird' }), (error) => error.code === E.INVALID_SCHEMA);
    assert.throws(() => normalizeSchema({ type: 'object', properties: [] }), (error) => error.code === E.INVALID_SCHEMA);

    assert.equal(parseToolArguments(undefined).ok, true);
    assert.deepEqual(parseToolArguments('{"a":1}').value, { a: 1 });
    assert.equal(Object.isFrozen(parseToolArguments('{"a":1}').value), true);
    assert.equal(parseToolArguments('{bad').code, E.INVALID_JSON);
    assert.equal(parseToolArguments('[1,2]').code, E.INVALID_ARGUMENTS);
    assert.equal(parseToolArguments('"text"').code, E.INVALID_ARGUMENTS);
    assert.equal(parseToolArguments({ fn: () => {} }).code, E.INVALID_ARGUMENTS);
    assert.equal(parseToolArguments({ n: Number.NaN }).code, E.INVALID_ARGUMENTS);
    assert.equal(parseToolArguments('{"__proto__":{"polluted":true}}').code, E.INVALID_ARGUMENTS);
    assert.equal(({}).polluted, undefined);
    assert.equal(parseToolArguments(JSON.stringify({ text: 'x'.repeat(70 * 1024) })).code, E.ARGUMENTS_TOO_LARGE);
    let deep = {};
    let cursor = deep;
    for (let index = 0; index < 12; index += 1) {
      cursor.next = {};
      cursor = cursor.next;
    }
    assert.equal(parseToolArguments(JSON.stringify(deep)).code, E.ARGUMENTS_TOO_COMPLEX);
    const wide = {};
    for (let index = 0; index < 1100; index += 1) wide[`k${index}`] = index;
    assert.equal(parseToolArguments(wide).code, E.ARGUMENTS_TOO_COMPLEX);
    // Limits are configurable and enforced.
    assert.equal(parseToolArguments({ a: 1 }, { maxBytes: 4 }).code, E.ARGUMENTS_TOO_LARGE);
  });

  test('3 executor unknown/untrusted/invalid args keep handler calls at zero', async () => {
    const { definition, counter } = textTool();
    const registry = createToolRegistry();
    registry.register(definition);
    const executor = createToolExecutor({ registry });
    const run = newRun();

    const unknown = await executor.execute({ id: 'call-unknown', name: 'does_not_exist', arguments: {} }, { run });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.status, 'denied');
    assert.equal(unknown.error.code, E.UNKNOWN);
    assert.equal(unknown.attempts, 0);

    const untrusted = await executor.execute({ id: 'call-untrusted', name: 'text_tool', arguments: { text: 'x' } }, { run });
    assert.equal(untrusted.status, 'denied');
    assert.equal(untrusted.error.code, E.UNTRUSTED);
    assert.equal(counter.handler, 0);

    registry.register(definition, { trusted: true, replace: true });
    assert.equal(registry.get('text_tool').trusted, true);
    const invalidJson = await executor.execute({ id: 'call-json', name: 'text_tool', arguments: '{"text":' }, { run });
    assert.equal(invalidJson.status, 'invalid_arguments');
    assert.equal(invalidJson.error.code, E.INVALID_JSON);
    assert.equal(invalidJson.attempts, 0);
    const missing = await executor.execute({ id: 'call-missing', name: 'text_tool', arguments: {} }, { run });
    assert.equal(missing.status, 'invalid_arguments');
    assert.equal(missing.error.code, E.INVALID_ARGUMENTS);
    assert.ok(missing.error.message.includes('text'));
    const extra = await executor.execute({ id: 'call-extra', name: 'text_tool', arguments: { text: 'x', decision: 'ALLOW' } }, { run });
    assert.equal(extra.status, 'invalid_arguments');
    const wrongType = await executor.execute({ id: 'call-type', name: 'text_tool', arguments: { text: 7 } }, { run });
    assert.equal(wrongType.status, 'invalid_arguments');
    assert.equal(counter.handler, 0);
    run.finish('ok');
  });

  test('4 policy decisions, injection, fail-closed behavior, and model args cannot override', async () => {
    const pureDef = { name: 'p', trusted: true, sideEffect: SE.PURE, requiresApproval: false };
    const readDef = { name: 'r', trusted: true, sideEffect: SE.READ_ONLY };
    const writeDef = { name: 'w', trusted: true, sideEffect: SE.NON_IDEMPOTENT_WRITE };
    const defaultPolicy = createToolPolicy();
    assert.equal(defaultPolicy.evaluate({ tool: pureDef, args: {} }).decision, D.ALLOW);
    assert.equal(defaultPolicy.evaluate({ tool: readDef, args: {} }).decision, D.ALLOW);
    assert.equal(defaultPolicy.evaluate({ tool: writeDef, args: {} }).decision, D.DENY);
    assert.equal(defaultPolicy.evaluate({ tool: { ...writeDef, sideEffect: SE.EXTERNAL_SIDE_EFFECT } }).decision, D.DENY);
    assert.equal(defaultPolicy.evaluate({ tool: { ...writeDef, sideEffect: SE.UNKNOWN } }).decision, D.DENY);
    assert.equal(defaultPolicy.evaluate({ tool: 'w' }).decision, D.DENY);
    assert.equal(defaultPolicy.evaluate({ tool: { ...writeDef, trusted: false } }).decision, D.DENY);

    assert.equal(createToolPolicy({ allow: ['w'] }).evaluate({ tool: writeDef }).decision, D.ALLOW);
    assert.equal(createToolPolicy({ allow: ['w'], deny: ['w'] }).evaluate({ tool: writeDef }).decision, D.DENY);
    assert.equal(createToolPolicy({ allow: ['w'], approval: ['w'] }).evaluate({ tool: writeDef }).decision, D.REQUIRE_APPROVAL);
    assert.equal(createToolPolicy({ approval: ['w'] }).evaluate({ tool: writeDef }).decision, D.REQUIRE_APPROVAL);
    assert.equal(createToolPolicy().evaluate({ tool: { ...writeDef, requiresApproval: true } }).decision, D.DENY);
    assert.equal(createToolPolicy({ allow: ['w'] }).evaluate({ tool: { ...writeDef, requiresApproval: true } }).decision, D.REQUIRE_APPROVAL);
    const rulePolicy = createToolPolicy({
      deny: [],
      rules: [
        { tool: 'w', decision: D.ALLOW, when: ({ args }) => args?.ok === true, reason: 'conditional' },
        { tool: '*', decision: D.DENY }
      ]
    });
    assert.equal(rulePolicy.evaluate({ tool: writeDef, args: { ok: true } }).decision, D.ALLOW);
    assert.equal(rulePolicy.evaluate({ tool: writeDef, args: { ok: false } }).decision, D.DENY);
    assert.equal(rulePolicy.evaluate({ tool: readDef, args: {} }).decision, D.DENY);
    assert.throws(() => createToolPolicy({ allow: ['bad name'] }), (error) => error.code === E.INVALID_POLICY);
    assert.throws(() => createToolPolicy({ rules: [{ tool: 'w', decision: 'MAYBE' }] }), (error) => error.code === E.INVALID_POLICY);
    const throwingRule = createToolPolicy({ rules: [{ tool: 'w', decision: D.ALLOW, when: () => { throw new Error('boom'); } }] });
    assert.equal(throwingRule.evaluate({ tool: writeDef, args: {} }).decision, D.DENY);
    assert.equal(throwingRule.evaluate({ tool: writeDef, args: {} }).code, E.POLICY_ERROR);

    // Injected policy port: sync/async/custom/deny/throw/invalid.
    const { definition, counter } = textTool({
      name: 'custom_echo',
      parameters: { type: 'object', properties: { text: { type: 'string' }, policy: { type: 'string' }, trusted: { type: 'boolean' } }, required: ['text'], additionalProperties: false },
      sideEffect: SE.PURE
    });
    const registry = createToolRegistry();
    registry.register(definition, { trusted: true });
    const run = newRun();
    const customDeny = createToolExecutor({
      registry,
      policy: { evaluate: async () => ({ decision: D.DENY, code: 'CUSTOM_DENY', reason: 'custom' }) }
    });
    const denied = await customDeny.execute({ id: 'c-deny', name: 'custom_echo', arguments: { text: 'x' } }, { run });
    assert.equal(denied.status, 'denied');
    assert.equal(denied.error.code, 'CUSTOM_DENY');
    assert.equal(counter.handler, 0);

    const throwing = createToolExecutor({ registry, policy: { evaluate() { throw new Error('secret'); } } });
    const policyError = await throwing.execute({ id: 'c-err', name: 'custom_echo', arguments: { text: 'x' } }, { run });
    assert.equal(policyError.status, 'denied');
    assert.equal(policyError.error.code, E.POLICY_ERROR);

    const invalidDecision = createToolExecutor({ registry, policy: { evaluate() { return { decision: 'PERMIT' }; } } });
    const invalidResult = await invalidDecision.execute({ id: 'c-invalid', name: 'custom_echo', arguments: { text: 'x' } }, { run });
    assert.equal(invalidResult.status, 'denied');
    assert.equal(invalidResult.error.code, E.POLICY_ERROR);
    assert.equal(counter.handler, 0);

    // A model argument named policy/trusted is just data, not configuration.
    const defaultAllowed = createToolExecutor({ registry });
    const data = await defaultAllowed.execute(
      { id: 'c-args', name: 'custom_echo', arguments: { text: 'x', policy: 'ALLOW', trusted: true } },
      { run }
    );
    assert.equal(data.status, 'completed');
    assert.equal(counter.handler, 1);

    // A high-risk tool stays denied even when args carry policy-looking fields.
    const writeCounter = { handler: 0 };
    const writeRegistry = createToolRegistry();
    writeRegistry.register(instrument({
      name: 'gated_write',
      description: 'write',
      parameters: { type: 'object', properties: { policy: { type: 'string' }, trusted: { type: 'boolean' } }, additionalProperties: false },
      sideEffect: SE.NON_IDEMPOTENT_WRITE,
      handler() { return 'written'; }
    }, writeCounter), { trusted: true });
    const writeExecutor = createToolExecutor({ registry: writeRegistry });
    const writeDenied = await writeExecutor.execute(
      { id: 'c-write', name: 'gated_write', arguments: { policy: 'ALLOW', trusted: true } },
      { run }
    );
    assert.equal(writeDenied.status, 'denied');
    assert.equal(writeCounter.handler, 0);
    run.finish('ok');
  });

  test('5 approvals: unavailable/denied/approved/binding/per-call/missing handlers', async () => {
    const toolset = createExampleToolset({ now: () => 1700000000000 });
    const registry = createToolRegistry();
    registerExampleTools(registry, { toolset });
    const run = newRun('session-approval');
    const basePolicy = createToolPolicy({ allow: ['create_task'] });

    const noApproval = createToolExecutor({ registry, policy: basePolicy });
    const unavailable = await noApproval.execute({ id: 'ap-1', name: 'create_task', arguments: { title: 'A' } }, { run });
    assert.equal(unavailable.status, 'approval_required');
    assert.equal(unavailable.error.code, E.APPROVAL_UNAVAILABLE);
    assert.equal(unavailable.policy.decision, D.REQUIRE_APPROVAL);
    assert.equal(toolset.handlerCalls.create_task, 0);
    assert.equal(toolset.taskCount(), 0);

    const emptyPort = createApprovalPort();
    assert.equal(emptyPort.available, false);
    const emptyPortExecutor = createToolExecutor({ registry, policy: basePolicy, approval: emptyPort });
    const emptyResult = await emptyPortExecutor.execute({ id: 'ap-2', name: 'create_task', arguments: { title: 'A' } }, { run });
    assert.equal(emptyResult.error.code, E.APPROVAL_UNAVAILABLE);

    const deniedPort = createApprovalPort({ decide: () => false });
    const deniedExecutor = createToolExecutor({ registry, policy: basePolicy, approval: deniedPort });
    const denied = await deniedExecutor.execute({ id: 'ap-3', name: 'create_task', arguments: { title: 'A' } }, { run });
    assert.equal(denied.status, 'approval_required');
    assert.equal(denied.error.code, E.APPROVAL_DENIED);
    assert.equal(toolset.handlerCalls.create_task, 0);

    const thrownPort = createApprovalPort({ decide: () => { throw new Error('approval backend down'); } });
    const thrownExecutor = createToolExecutor({ registry, policy: basePolicy, approval: thrownPort });
    const thrown = await thrownExecutor.execute({ id: 'ap-4', name: 'create_task', arguments: { title: 'A' } }, { run });
    assert.equal(thrown.status, 'approval_required');
    assert.equal(thrown.error.code, E.APPROVAL_ERROR);
    assert.equal(toolset.handlerCalls.create_task, 0);

    const requests = [];
    const approvedPort = createApprovalPort({
      decide: async (request) => {
        requests.push(request);
        return true;
      }
    });
    const approvedExecutor = createToolExecutor({ registry, policy: basePolicy, approval: approvedPort });
    const first = await approvedExecutor.execute(
      { id: 'ap-5', name: 'create_task', arguments: { title: 'Task one' } },
      { run }
    );
    assert.equal(first.status, 'completed');
    assert.equal(first.attempts, 1);
    assert.equal(first.ok, true);
    assert.equal(toolset.handlerCalls.create_task, 1);
    assert.equal(toolset.taskCount(), 1);
    assert.equal(requests.length, 1);
    const request = requests[0];
    assert.equal(request.callId, 'ap-5');
    assert.equal(request.tool, 'create_task');
    assert.equal(request.runId, run.runId);
    assert.equal(request.sessionId, 'session-approval');
    assert.equal(request.args.title, 'Task one');
    assert.equal(request.argsHash.length, 64);
    assert.equal(request.sideEffect, SE.NON_IDEMPOTENT_WRITE);
    assert.equal(Object.isFrozen(request), true);
    assert.equal(Object.isFrozen(request.args), true);
    assert.throws(() => { request.args.title = 'mutated'; }, TypeError);

    // Approval is not memoized: the same callId/args asks the port again.
    const second = await approvedExecutor.execute(
      { id: 'ap-5', name: 'create_task', arguments: { title: 'Task one' } },
      { run }
    );
    assert.equal(second.status, 'completed');
    assert.equal(requests.length, 2);
    assert.equal(toolset.taskCount(), 2);

    // Echoed binding mismatch rejects before the handler.
    const mismatchPort = createApprovalPort({
      decide: () => ({ approved: true, callId: 'a-different-call' })
    });
    const mismatchExecutor = createToolExecutor({ registry, policy: basePolicy, approval: mismatchPort });
    const beforeMismatch = toolset.handlerCalls.create_task;
    const mismatch = await mismatchExecutor.execute({ id: 'ap-6', name: 'create_task', arguments: { title: 'X' } }, { run });
    assert.equal(mismatch.status, 'approval_required');
    assert.equal(mismatch.error.code, E.APPROVAL_BINDING_MISMATCH);
    assert.equal(toolset.handlerCalls.create_task, beforeMismatch);

    // One-time approval tokens cannot be reused, even for the same call id.
    let tokenCalls = 0;
    const tokenPort = createApprovalPort({
      decide: (req) => {
        tokenCalls += 1;
        return { approved: true, approvalId: 'approval-token-1', callId: req.callId, tool: req.tool, argsHash: req.argsHash, runId: req.runId, sessionId: req.sessionId };
      }
    });
    const tokenExecutor = createToolExecutor({ registry, policy: basePolicy, approval: tokenPort });
    const firstToken = await tokenExecutor.execute({ id: 'ap-7', name: 'create_task', arguments: { title: 'Token' } }, { run });
    assert.equal(firstToken.status, 'completed');
    const beforeReuse = toolset.handlerCalls.create_task;
    const reuse = await tokenExecutor.execute({ id: 'ap-7', name: 'create_task', arguments: { title: 'Token' } }, { run });
    assert.equal(reuse.status, 'approval_required');
    assert.equal(reuse.error.code, E.APPROVAL_REUSED);
    assert.equal(toolset.handlerCalls.create_task, beforeReuse);
    assert.equal(tokenCalls, 2);

    // Per-call approval overrides the executor default.
    const callOverride = await noApproval.execute(
      { id: 'ap-8', name: 'create_task', arguments: { title: 'Override' } },
      { run, approval: createApprovalPort({ decide: () => true }) }
    );
    assert.equal(callOverride.status, 'completed');
    run.finish('ok');
  });

  test('6 retry matrix: only explicit retryable read-like tools retry', async () => {
    let failOnce = true;
    const { definition, counter } = textTool({
      name: 'flaky_read',
      sideEffect: SE.READ_ONLY,
      retryable: true,
      parallel: true,
      handler(args) {
        if (failOnce) {
          failOnce = false;
          throw Object.assign(new Error('temporary'), { code: 'TEMP_FAILURE', retryable: true });
        }
        return `done:${args.text}`;
      }
    });
    const registry = createToolRegistry();
    registry.register(definition, { trusted: true });
    const run = newRun();
    const executor = createToolExecutor({ registry, maxAttempts: 3 });
    const retried = await executor.execute({ id: 'retry-1', name: 'flaky_read', arguments: { text: 'a' } }, { run });
    assert.equal(retried.status, 'completed');
    assert.equal(retried.ok, true);
    assert.equal(retried.attempts, 2);
    assert.equal(counter.handler, 2);

    let alwaysCounter = 0;
    registry.register(instrument({
      name: 'always_flaky',
      description: 'always fails',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      sideEffect: SE.PURE,
      retryable: true,
      handler() {
        alwaysCounter += 1;
        throw Object.assign(new Error('still failing'), { code: 'TEMP_FAILURE', retryable: true });
      }
    }, { handler: 0 }), { trusted: true });
    const always = await executor.execute({ id: 'retry-2', name: 'always_flaky', arguments: {} }, { run });
    assert.equal(always.status, 'error');
    assert.equal(always.error.code, 'TEMP_FAILURE');
    assert.equal(always.error.retryable, true);
    assert.equal(always.attempts, 3);
    assert.equal(alwaysCounter, 3);

    // Retryable error but the definition did not opt in: no retry.
    let optOutCounter = 0;
    registry.register({
      name: 'no_retry_read',
      description: 'read without retry opt-in',
      parameters: NO_ARGS_SCHEMA,
      sideEffect: SE.READ_ONLY,
      handler() {
        optOutCounter += 1;
        throw Object.assign(new Error('temporary'), { code: 'TEMP_FAILURE', retryable: true });
      }
    }, { trusted: true });
    const optOut = await executor.execute({ id: 'retry-3', name: 'no_retry_read', arguments: {} }, { run });
    assert.equal(optOut.status, 'error');
    assert.equal(optOut.attempts, 1);
    assert.equal(optOutCounter, 1);

    // Writes, external effects, and UNKNOWN never auto-retry even if they declare retryable:true.
    const writeEffects = [
      ['idem_write', SE.IDEMPOTENT_WRITE],
      ['non_idem_write', SE.NON_IDEMPOTENT_WRITE],
      ['external_tool', SE.EXTERNAL_SIDE_EFFECT],
      ['unknown_tool', SE.UNKNOWN]
    ];
    for (const [name, sideEffect] of writeEffects) {
      let calls = 0;
      registry.register({
        name,
        description: 'retry trap',
        parameters: NO_ARGS_SCHEMA,
        sideEffect,
        retryable: true,
        parallel: true,
        dedupe: true,
        cache: true,
        handler() {
          calls += 1;
          throw Object.assign(new Error('should not retry'), { code: 'TEMP_FAILURE', retryable: true });
        }
      }, { trusted: true });
      const policy = createToolPolicy({ allow: [name] });
      const writeExecutor = createToolExecutor({ registry, policy, maxAttempts: 5 });
      const result = await writeExecutor.execute({ id: `retry-${name}`, name, arguments: {} }, { run });
      assert.equal(result.status, 'error', name);
      assert.equal(result.attempts, 1, name);
      assert.equal(calls, 1, name);
    }
    run.finish('ok');
  });

  test('7 timeout marks uncertain writes and never re-runs; reads do not', async () => {
    const { definition, counter } = textTool({
      name: 'slow_write',
      sideEffect: SE.NON_IDEMPOTENT_WRITE,
      timeoutMs: 20,
      maxAttempts: 5,
      retryable: true,
      parallel: true,
      handler() {
        return new Promise((resolve) => {
          setTimeout(() => resolve('late-write'), 80);
        });
      }
    });
    const registry = createToolRegistry();
    registry.register(definition, { trusted: true });
    registry.register({
      name: 'slow_read',
      description: 'slow read',
      parameters: NO_ARGS_SCHEMA,
      sideEffect: SE.READ_ONLY,
      retryable: true,
      timeoutMs: 20,
      handler() {
        return new Promise((resolve) => {
          setTimeout(() => resolve('late-read'), 80);
        });
      }
    }, { trusted: true });
    const executor = createToolExecutor({
      registry,
      policy: createToolPolicy({ allow: ['slow_write'] }),
      maxAttempts: 5
    });
    const run = newRun();
    const startedAt = Date.now();
    const writeTimeout = await executor.execute({ id: 'timeout-write', name: 'slow_write', arguments: { text: 'x' } }, { run });
    const elapsed = Date.now() - startedAt;
    assert.equal(writeTimeout.status, 'timeout');
    assert.equal(writeTimeout.ok, false);
    assert.equal(writeTimeout.error.code, E.TIMEOUT);
    assert.equal(writeTimeout.error.sideEffectUncertain, true);
    assert.equal(writeTimeout.error.retryable, false);
    assert.equal(writeTimeout.attempts, 1);
    assert.ok(elapsed < 75, `timeout should return promptly, elapsed=${elapsed}`);
    assert.equal(counter.handler, 1);
    const readTimeout = await executor.execute({ id: 'timeout-read', name: 'slow_read', arguments: {} }, { run });
    assert.equal(readTimeout.status, 'timeout');
    assert.equal(readTimeout.error.sideEffectUncertain, undefined);
    assert.equal(readTimeout.attempts, 1);
    // Let both underlying handlers settle; no retry and no second handler call.
    await sleep(100);
    assert.equal(counter.handler, 1);
    run.finish('ok');
  });

  test('8 cancellation scopes, handler ctx.abort, and write uncertainty', async () => {
    const { definition, counter } = textTool({
      name: 'cancellable_read',
      sideEffect: SE.READ_ONLY,
      retryable: true,
      parallel: true,
      handler(args, ctx) {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve('done'), 100);
          ctx.runSignal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          }, { once: true });
        });
      }
    });
    const writeCounter = { handler: 0 };
    const writeDefinition = instrument({
      name: 'cancellable_write',
      description: 'cancellable write',
      parameters: NO_ARGS_SCHEMA,
      sideEffect: SE.NON_IDEMPOTENT_WRITE,
      handler(args, ctx) {
        return new Promise((resolve) => {
          const timer = setTimeout(() => resolve('done'), 100);
          ctx.runSignal.addEventListener('abort', () => {
            clearTimeout(timer);
            resolve('early');
          }, { once: true });
        });
      }
    }, writeCounter);
    const registry = createToolRegistry();
    registry.register(definition, { trusted: true });
    registry.register(writeDefinition, { trusted: true });
    const executor = createToolExecutor({
      registry,
      policy: createToolPolicy({ allow: ['cancellable_write'] })
    });
    const run = newRun('session-cancel');

    // Pre-aborted call: no handler, no invocation.
    const pre = new AbortController();
    pre.abort('already');
    const preResult = await executor.execute(
      { id: 'cancel-pre', name: 'cancellable_read', arguments: { text: 'x' } },
      { run, signal: pre.signal }
    );
    assert.equal(preResult.status, 'cancelled');
    assert.equal(preResult.error.code, E.CANCELLED);
    assert.equal(preResult.attempts, 0);
    assert.equal(counter.handler, 0);

    // Abort while running: one handler call, no retry.
    const controller = new AbortController();
    const inFlight = executor.execute(
      { id: 'cancel-mid', name: 'cancellable_read', arguments: { text: 'x' } },
      { run, signal: controller.signal }
    );
    await sleep(10);
    controller.abort('stop');
    const midResult = await inFlight;
    assert.equal(midResult.status, 'cancelled');
    assert.equal(midResult.error.code, E.CANCELLED);
    assert.equal(midResult.error.retryable, false);
    assert.equal(midResult.attempts, 1);
    assert.equal(counter.handler, 1);
    assert.equal(run.runSignal.aborted, false);

    // Write cancelled after the handler started is side-effect uncertain.
    const writeController = new AbortController();
    const writeInFlight = executor.execute(
      { id: 'cancel-write', name: 'cancellable_write', arguments: {} },
      { run, signal: writeController.signal }
    );
    await sleep(10);
    writeController.abort('stop');
    const writeCancelled = await writeInFlight;
    assert.equal(writeCancelled.status, 'cancelled');
    assert.equal(writeCancelled.error.sideEffectUncertain, true);
    assert.equal(writeCancelled.attempts, 1);
    assert.equal(writeCounter.handler, 1);

    // Handler calling ctx.abort only cancels its invocation, never the run.
    registry.register({
      name: 'self_abort',
      description: 'abort itself',
      parameters: NO_ARGS_SCHEMA,
      sideEffect: SE.READ_ONLY,
      handler(args, ctx) {
        ctx.abort('self-stop');
        return 'should-not-win';
      }
    }, { trusted: true });
    const self = await executor.execute({ id: 'self-abort', name: 'self_abort', arguments: {} }, { run });
    assert.equal(self.status, 'cancelled');
    assert.equal(self.attempts, 1);
    assert.equal(run.runSignal.aborted, false);
    assert.equal(runStateOf(run).invocations.size, 0);
    run.finish('ok');
  });

  test('9 invocation isolation, run cancel propagation, run.finish, runtime.abort', async () => {
    let releaseGate = null;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    const registry = createToolRegistry();
    registry.register({
      name: 'gated_read',
      description: 'waits for gate or abort',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      sideEffect: SE.READ_ONLY,
      parallel: true,
      handler(args, ctx) {
        if (args.text === 'gate') {
          return gate.then(() => 'gated');
        }
        if (args.text === 'slow') {
          return new Promise((resolve) => {
            const timer = setTimeout(() => resolve('slow-done'), 100);
            ctx.runSignal.addEventListener('abort', () => {
              clearTimeout(timer);
              resolve('slow-aborted');
            }, { once: true });
          });
        }
        return 'quick';
      }
    }, { trusted: true });
    const executor = createToolExecutor({ registry, concurrency: 4 });
    const run = newRun('session-isolation');
    const state = runStateOf(run);
    const beforeCount = state.invocationCount;

    const firstController = new AbortController();
    const firstPromise = executor.execute(
      { id: 'iso-1', name: 'gated_read', arguments: { text: 'gate' } },
      { run, signal: firstController.signal }
    );
    const secondPromise = executor.execute(
      { id: 'iso-2', name: 'gated_read', arguments: { text: 'quick' } },
      { run }
    );
    await sleep(5);
    const second = await secondPromise;
    assert.equal(second.status, 'completed');
    assert.equal(second.content, 'quick');
    assert.equal(state.invocationCount, beforeCount + 2);
    assert.equal(state.invocations.size, 1);
    const activeInvocationId = [...state.invocations][0].id;
    firstController.abort('only-first');
    const first = await firstPromise;
    assert.equal(first.status, 'cancelled');
    assert.equal(first.invocationId, activeInvocationId);
    assert.equal(first.attempts, 1);
    assert.equal(run.runSignal.aborted, false);
    assert.equal(state.invocations.size, 0);
    releaseGate();

    // Run-level abort propagates to its in-flight invocations.
    const runAbort = executor.execute(
      { id: 'run-abort', name: 'gated_read', arguments: { text: 'slow' } },
      { run }
    );
    await sleep(10);
    run.abort('run-stop');
    const aborted = await runAbort;
    assert.equal(aborted.status, 'cancelled');
    assert.equal(run.runSignal.aborted, true);

    // run.finish disposes pending invocations and also yields a cancelled result.
    const runFinish = newRun('session-finish');
    const finishCall = executor.execute(
      { id: 'finish-call', name: 'gated_read', arguments: { text: 'slow' } },
      { run: runFinish }
    );
    await sleep(10);
    runFinish.finish('cancelled');
    const finishedResult = await finishCall;
    assert.equal(finishedResult.status, 'cancelled');
    assert.equal(runStateOf(runFinish).invocations.size, 0);

    // Runtime abort propagates through runtime -> run -> invocation.
    const secondRuntime = createStubRuntime();
    const rtRun = secondRuntime.runtime.createRun({ sessionId: 'session-runtime-abort', runId: 'run-runtime-abort' });
    const rtExecutor = createToolExecutor({ registry, runtime: secondRuntime.runtime });
    const rtCall = rtExecutor.execute(
      { id: 'rt-abort', name: 'gated_read', arguments: { text: 'slow' } },
      { run: rtRun }
    );
    await sleep(10);
    secondRuntime.runtime.abort('runtime-stop');
    const rtResult = await rtCall;
    assert.equal(rtResult.status, 'cancelled');
    await secondRuntime.runtime.close();
    run.finish('ok');
  });

  test('10 concurrency limit, non-parallel write serialization, queued cancellation', async () => {
    let active = 0;
    let maxActive = 0;
    let calls = 0;
    const registry = createToolRegistry();
    registry.register({
      name: 'parallel_read',
      description: 'slow parallel read',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      sideEffect: SE.READ_ONLY,
      parallel: true,
      handler(args) {
        calls += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        return sleep(25).then(() => {
          active -= 1;
          return `read:${args.text}`;
        });
      }
    }, { trusted: true });

    let writeActive = 0;
    let writeMaxActive = 0;
    registry.register({
      name: 'serial_write',
      description: 'slow write',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      sideEffect: SE.NON_IDEMPOTENT_WRITE,
      parallel: true,
      dedupe: true,
      cache: true,
      handler(args) {
        writeActive += 1;
        writeMaxActive = Math.max(writeMaxActive, writeActive);
        return sleep(25).then(() => {
          writeActive -= 1;
          return `write:${args.text}`;
        });
      }
    }, { trusted: true });
    registry.register({
      name: 'other_write',
      description: 'second slow write',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      sideEffect: SE.NON_IDEMPOTENT_WRITE,
      handler(args) {
        writeActive += 1;
        writeMaxActive = Math.max(writeMaxActive, writeActive);
        return sleep(25).then(() => {
          writeActive -= 1;
          return `other:${args.text}`;
        });
      }
    }, { trusted: true });
    const executor = createToolExecutor({
      registry,
      concurrency: 2,
      policy: createToolPolicy({ allow: ['serial_write', 'other_write'] })
    });
    const run = newRun('session-concurrency');
    const results = await Promise.all([1, 2, 3, 4].map((index) => executor.execute(
      { id: `par-${index}`, name: 'parallel_read', arguments: { text: `t${index}` } },
      { run }
    )));
    assert.ok(results.every((result) => result.status === 'completed'));
    assert.equal(calls, 4);
    assert.equal(maxActive, 2);
    assert.equal(executor.stats.maxActive, 2);

    const writes = await Promise.all([1, 2].map((index) => executor.execute(
      { id: `ser-${index}`, name: 'serial_write', arguments: { text: `w${index}` } },
      { run }
    )));
    assert.ok(writes.every((result) => result.status === 'completed'));
    assert.equal(writeMaxActive, 1);

    // Different non-parallel tools still never overlap (global exclusive lock).
    const mixedWrites = await Promise.all([
      executor.execute({ id: 'mix-1', name: 'serial_write', arguments: { text: 'a' } }, { run }),
      executor.execute({ id: 'mix-2', name: 'other_write', arguments: { text: 'b' } }, { run })
    ]);
    assert.ok(mixedWrites.every((result) => result.status === 'completed'));
    assert.equal(writeMaxActive, 1);

    // Cancellation while waiting for a concurrency slot: handler never starts.
    const oneSlot = createToolExecutor({ registry, concurrency: 1 });
    const runOne = newRun('session-queue');
    const first = oneSlot.execute({ id: 'q-1', name: 'parallel_read', arguments: { text: 'first' } }, { run: runOne });
    await sleep(5);
    const controller = new AbortController();
    const second = oneSlot.execute(
      { id: 'q-2', name: 'parallel_read', arguments: { text: 'second' } },
      { run: runOne, signal: controller.signal }
    );
    controller.abort('leave-queue');
    const queuedResult = await second;
    assert.equal(queuedResult.status, 'cancelled');
    assert.equal(queuedResult.attempts, 0);
    assert.equal((await first).status, 'completed');
    run.finish('ok');
    runOne.finish('ok');
  });

  test('11 cache: explicit opt-in, scope isolation, write invalidation, revision', async () => {
    const toolset = createExampleToolset({ now: () => 1700000000000 });
    const registry = createToolRegistry();
    registerExampleTools(registry, { toolset });
    const executor = createToolExecutor({
      registry,
      policy: createToolPolicy({ allow: ['create_task', 'query_task'] }),
      approval: createApprovalPort({ decide: () => true })
    });
    const runA = newRun('session-cache-a');
    const args = { query: 'approval', limit: 5 };
    const first = await executor.execute({ id: 'cache-1', name: 'search_documents', arguments: args }, { run: runA });
    assert.equal(first.status, 'completed');
    assert.equal(first.cached, undefined);
    assert.equal(toolset.handlerCalls.search_documents, 1);
    const second = await executor.execute({ id: 'cache-2', name: 'search_documents', arguments: args }, { run: runA });
    assert.equal(second.status, 'completed');
    assert.equal(second.cached, true);
    assert.equal(second.attempts, 0);
    assert.equal(second.content, first.content);
    assert.equal(toolset.handlerCalls.search_documents, 1);

    const otherArgs = await executor.execute(
      { id: 'cache-3', name: 'search_documents', arguments: { query: 'cache', limit: 5 } },
      { run: runA }
    );
    assert.equal(otherArgs.cached, undefined);
    assert.equal(toolset.handlerCalls.search_documents, 2);

    // Different Session (and therefore different Run) does not reuse.
    const runB = newRun('session-cache-b');
    const otherSession = await executor.execute({ id: 'cache-4', name: 'search_documents', arguments: args }, { run: runB });
    assert.equal(otherSession.cached, undefined);
    assert.equal(toolset.handlerCalls.search_documents, 3);
    // Same Session but different Run also does not reuse.
    const runA2 = newRun('session-cache-a');
    const otherRun = await executor.execute({ id: 'cache-5', name: 'search_documents', arguments: args }, { run: runA2 });
    assert.equal(otherRun.cached, undefined);
    assert.equal(toolset.handlerCalls.search_documents, 4);

    // Write in the same scope invalidates cached read results.
    const queuedBefore = await executor.execute({ id: 'cache-6', name: 'search_documents', arguments: args }, { run: runA });
    assert.equal(queuedBefore.cached, true);
    const countBeforeWrite = toolset.handlerCalls.search_documents;
    const write = await executor.execute({ id: 'cache-write', name: 'create_task', arguments: { title: 'Invalidate' } }, { run: runA });
    assert.equal(write.status, 'completed');
    const afterWrite = await executor.execute({ id: 'cache-7', name: 'search_documents', arguments: args }, { run: runA });
    assert.equal(afterWrite.cached, undefined);
    assert.equal(toolset.handlerCalls.search_documents, countBeforeWrite + 1);

    // Without a Run there is no scope: no caching.
    const beforeNoRun = toolset.handlerCalls.search_documents;
    await executor.execute({ id: 'cache-norun-1', name: 'search_documents', arguments: args }, {});
    await executor.execute({ id: 'cache-norun-2', name: 'search_documents', arguments: args }, {});
    assert.equal(toolset.handlerCalls.search_documents, beforeNoRun + 2);

    // cache:false disables the cache.
    const noCacheExecutor = createToolExecutor({ registry, cache: false });
    const noCacheRun = newRun('session-no-cache');
    await noCacheExecutor.execute({ id: 'nc-1', name: 'search_documents', arguments: args }, { run: noCacheRun });
    await noCacheExecutor.execute({ id: 'nc-2', name: 'search_documents', arguments: args }, { run: noCacheRun });
    assert.equal(toolset.handlerCalls.search_documents, beforeNoRun + 4);

    // Re-registering a definition changes its revision and invalidates cached entries.
    const cacheRun = newRun('session-cache-revision');
    await executor.execute({ id: 'rev-1', name: 'search_documents', arguments: args }, { run: cacheRun });
    const beforeRevision = toolset.handlerCalls.search_documents;
    registry.register(registry.get('search_documents'), { trusted: true, replace: true });
    const afterRevision = await executor.execute({ id: 'rev-2', name: 'search_documents', arguments: args }, { run: cacheRun });
    assert.equal(afterRevision.cached, undefined);
    assert.equal(toolset.handlerCalls.search_documents, beforeRevision + 1);

    // Write operations are not cached.
    const writeRun = newRun('session-write-cache');
    await executor.execute({ id: 'wc-1', name: 'create_task', arguments: { title: 'repeat' } }, { run: writeRun });
    const countAfterFirstWrite = toolset.handlerCalls.create_task;
    const writeAgain = await executor.execute({ id: 'wc-2', name: 'create_task', arguments: { title: 'repeat' } }, { run: writeRun });
    assert.equal(writeAgain.cached, undefined);
    assert.equal(toolset.handlerCalls.create_task, countAfterFirstWrite + 1);
    assert.equal(toolset.taskCount() >= 3, true);

    // scopeOf adds an explicit identity/permission domain to the scope key.
    let domain = 'tenant-a';
    const scopedExecutor = createToolExecutor({ registry, scopeOf: () => domain });
    const scopeRun = newRun('session-scope-domain');
    const beforeScope = toolset.handlerCalls.search_documents;
    const scopeFirst = await scopedExecutor.execute({ id: 'sd-1', name: 'search_documents', arguments: args }, { run: scopeRun });
    assert.equal(scopeFirst.cached, undefined);
    const scopeCached = await scopedExecutor.execute({ id: 'sd-2', name: 'search_documents', arguments: args }, { run: scopeRun });
    assert.equal(scopeCached.cached, true);
    domain = 'tenant-b';
    const otherDomain = await scopedExecutor.execute({ id: 'sd-3', name: 'search_documents', arguments: args }, { run: scopeRun });
    assert.equal(otherDomain.cached, undefined);
    assert.equal(toolset.handlerCalls.search_documents, beforeScope + 2);
    scopedExecutor.invalidateCache();
    domain = 'tenant-a';
    const afterInvalidate = await scopedExecutor.execute({ id: 'sd-4', name: 'search_documents', arguments: args }, { run: scopeRun });
    assert.equal(afterInvalidate.cached, undefined);
    assert.equal(toolset.handlerCalls.search_documents, beforeScope + 3);
    scopeRun.finish('ok');

    // TTL cache test.
    let clockNow = 1000;
    const ttlCache = createToolCache({ ttlMs: 100, now: () => clockNow });
    ttlCache.set('k', { content: 'v', scope: 's' });
    assert.equal(ttlCache.get('k'), 'v');
    clockNow += 101;
    assert.equal(ttlCache.get('k'), null);
    ttlCache.clearScope('s');
    runA.finish('ok');
    runB.finish('ok');
    runA2.finish('ok');
    noCacheRun.finish('ok');
    cacheRun.finish('ok');
    writeRun.finish('ok');
  });

  test('12 dedupe: in-flight same-scope read only; follower cancel does not cancel leader', async () => {
    let calls = 0;
    const registry = createToolRegistry();
    registry.register({
      name: 'dedupe_read',
      description: 'slow read for dedupe',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      sideEffect: SE.READ_ONLY,
      parallel: true,
      dedupe: true,
      cache: false,
      handler(args) {
        calls += 1;
        return sleep(30).then(() => `deduped:${args.text}`);
      }
    }, { trusted: true });
    const executor = createToolExecutor({ registry, cache: false, concurrency: 4 });
    const run = newRun('session-dedupe');
    const [leader, follower] = await Promise.all([
      executor.execute({ id: 'd-1', name: 'dedupe_read', arguments: { text: 'same' } }, { run }),
      executor.execute({ id: 'd-2', name: 'dedupe_read', arguments: { text: 'same' } }, { run })
    ]);
    assert.equal(calls, 1);
    const states = [leader, follower];
    assert.ok(states.some((item) => item.deduped !== true && item.attempts === 1));
    assert.ok(states.some((item) => item.deduped === true && item.attempts === 0));
    assert.ok(states.every((item) => item.status === 'completed'));
    assert.equal(leader.callId, 'd-1');
    assert.equal(follower.callId, 'd-2');

    // Different scope (new run) does not dedupe.
    const run2 = newRun('session-dedupe');
    const [a, b] = await Promise.all([
      executor.execute({ id: 'd-3', name: 'dedupe_read', arguments: { text: 'same' } }, { run }),
      executor.execute({ id: 'd-4', name: 'dedupe_read', arguments: { text: 'same' } }, { run: run2 })
    ]);
    assert.equal(a.status, 'completed');
    assert.equal(b.status, 'completed');
    assert.equal(calls, 3);

    // Follower cancellation leaves the leader running.
    const callsBefore = calls;
    const leaderPromise = executor.execute({ id: 'd-5', name: 'dedupe_read', arguments: { text: 'leader' } }, { run });
    await sleep(5);
    const followerController = new AbortController();
    const followerPromise = executor.execute(
      { id: 'd-6', name: 'dedupe_read', arguments: { text: 'leader' } },
      { run, signal: followerController.signal }
    );
    await sleep(5);
    followerController.abort('follower-stop');
    const followerResult = await followerPromise;
    const leaderResult = await leaderPromise;
    assert.equal(followerResult.status, 'cancelled');
    assert.equal(followerResult.attempts, 0);
    assert.equal(leaderResult.status, 'completed');
    assert.equal(calls, callsBefore + 1);
    assert.equal(run.runSignal.aborted, false);

    // Non-idempotent writes are never deduped.
    const toolset = createExampleToolset({ now: () => 1700000000000 });
    const writeRegistry = createToolRegistry();
    registerExampleTools(writeRegistry, { toolset });
    const writeExecutor = createToolExecutor({
      registry: writeRegistry,
      policy: createToolPolicy({ allow: ['create_task'] }),
      approval: createApprovalPort({ decide: () => true })
    });
    const writeRun = newRun('session-write-dedupe');
    const [w1, w2] = await Promise.all([
      writeExecutor.execute({ id: 'w-1', name: 'create_task', arguments: { title: 'same' } }, { run: writeRun }),
      writeExecutor.execute({ id: 'w-2', name: 'create_task', arguments: { title: 'same' } }, { run: writeRun })
    ]);
    assert.equal(w1.status, 'completed');
    assert.equal(w2.status, 'completed');
    assert.equal(w1.deduped, undefined);
    assert.equal(w2.deduped, undefined);
    assert.equal(toolset.handlerCalls.create_task, 2);
    assert.equal(toolset.taskCount(), 2);
    run.finish('ok');
    run2.finish('ok');
    writeRun.finish('ok');
  });

  test('13 trace carries no argument/result content and denied calls are sanitized', async () => {
    const secretArg = 'S3CR3T-ARG-TOKEN-9f2';
    const secretResult = 'S3CR3T-RESULT-VALUE-77';
    const registry = createToolRegistry();
    registry.register({
      name: 'secret_echo',
      description: 'echo secret',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      sideEffect: SE.PURE,
      handler: () => secretResult
    }, { trusted: true });
    registry.register({
      name: 'secret_write',
      description: 'denied write',
      parameters: NO_ARGS_SCHEMA,
      sideEffect: SE.NON_IDEMPOTENT_WRITE,
      handler: () => secretResult
    }, { trusted: true });
    const executor = createToolExecutor({ registry });
    const run = newRun('session-trace');
    const result = await executor.execute(
      { id: 'trace-call-1', name: 'secret_echo', arguments: { text: secretArg } },
      { run }
    );
    assert.equal(result.status, 'completed');
    assert.equal(result.content, secretResult);
    const denied = await executor.execute(
      { id: 'trace-call-2', name: 'secret_write', arguments: {} },
      { run }
    );
    assert.equal(denied.status, 'denied');
    const spansForRun = stubEnv.spans.filter((span) => span.runId === run.runId);
    assert.equal(spansForRun.length, 2);
    const serialized = JSON.stringify(spansForRun);
    assert.equal(serialized.includes(secretArg), false);
    assert.equal(serialized.includes(secretResult), false);
    assert.equal(serialized.includes('arguments'), false);
    assert.equal(serialized.includes('content'), false);
    assert.equal(spansForRun[0].tool, 'secret_echo');
    assert.equal(spansForRun[0].callId, 'trace-call-1');
    assert.equal(spansForRun[0].call, undefined);
    assert.equal(spansForRun[0].outcome, 'completed');
    assert.equal(spansForRun[0].ok, true);
    assert.equal(spansForRun[1].tool, 'secret_write');
    assert.equal(spansForRun[1].blocked, true);
    assert.equal(spansForRun[1].ok, false);
    assert.equal(spansForRun[1].reason, 'HIGH_RISK_DEFAULT_DENY');
    run.finish('ok');
  });

  test('14 example tools: calculate/search/create_task/query_task/time', async () => {
    const toolset = createExampleToolset({ now: () => 1700000000000 });
    assert.equal(toolset.definitions.length, 5);
    assert.equal(toolset.documents.length, 5);
    const registry = createToolRegistry();
    const registered = toolset.register(registry);
    assert.equal(registered.length, 5);
    assert.ok(registry.list().every((definition) => definition.trusted === true));
    const projection = registry.projectModelDefinitions();
    assert.equal(projection.length, 5);
    const names = projection.map((item) => item.name).sort();
    assert.deepEqual(names, ['calculate', 'create_task', 'get_current_time', 'query_task', 'search_documents']);

    const executor = createToolExecutor({
      registry,
      policy: createToolPolicy({ allow: ['create_task'] }),
      approval: createApprovalPort({ decide: () => true })
    });
    const run = newRun('session-examples');
    const calc = await executor.execute({ id: 'ex-1', name: 'calculate', arguments: { expression: '(2+3)*4' } }, { run });
    assert.equal(calc.status, 'completed');
    assert.equal(JSON.parse(calc.content).result, 20);
    const prec = await executor.execute({ id: 'ex-2', name: 'calculate', arguments: { expression: '1/3', precision: 2 } }, { run });
    assert.equal(JSON.parse(prec.content).result, 0.33);
    const divZero = await executor.execute({ id: 'ex-3', name: 'calculate', arguments: { expression: '1/0' } }, { run });
    assert.equal(divZero.status, 'error');
    assert.equal(divZero.error.code, 'TOOL_CALCULATION_ERROR');
    assert.equal(divZero.attempts, 1);
    const injection = await executor.execute({ id: 'ex-4', name: 'calculate', arguments: { expression: 'process.exit(1)' } }, { run });
    assert.equal(injection.status, 'error');
    assert.equal(injection.error.code, 'TOOL_CALCULATION_ERROR');
    assert.equal(toolset.handlerCalls.calculate, 4);
    const tooLong = await executor.execute({ id: 'ex-5', name: 'calculate', arguments: { expression: '1+'.repeat(120) } }, { run });
    assert.equal(tooLong.status, 'invalid_arguments');
    assert.equal(toolset.handlerCalls.calculate, 4);

    const search = await executor.execute({ id: 'ex-6', name: 'search_documents', arguments: { query: 'approval', limit: 2 } }, { run });
    assert.equal(search.status, 'completed');
    const searchPayload = JSON.parse(search.content);
    assert.equal(searchPayload.total >= 1, true);
    assert.equal(searchPayload.results.length <= 2, true);
    assert.ok(searchPayload.results.every((doc) => /approval/i.test(`${doc.title} ${doc.content} ${doc.tags.join(' ')}`)));

    const time = await executor.execute({ id: 'ex-7', name: 'get_current_time', arguments: {} }, { run });
    assert.deepEqual(JSON.parse(time.content), { iso: '2023-11-14T22:13:20.000Z', epochMs: 1700000000000 });

    // create_task requires approval; approved calls mutate only the in-memory store.
    const task1 = await executor.execute({ id: 'ex-8', name: 'create_task', arguments: { title: 'First', notes: 'synthetic' } }, { run });
    assert.equal(task1.status, 'completed');
    const payload1 = JSON.parse(task1.content);
    assert.equal(payload1.task.id, 'task-1');
    assert.equal(payload1.total, 1);
    const task2 = await executor.execute({ id: 'ex-9', name: 'create_task', arguments: { title: 'First', notes: 'synthetic' } }, { run });
    assert.equal(JSON.parse(task2.content).task.id, 'task-2');
    assert.equal(toolset.taskCount(), 2);
    assert.equal(toolset.handlerCalls.create_task, 2);
    const query = await executor.execute({ id: 'ex-10', name: 'query_task', arguments: { id: 'task-1' } }, { run });
    assert.equal(query.status, 'completed');
    const queryPayload = JSON.parse(query.content);
    assert.equal(queryPayload.found, true);
    assert.equal(queryPayload.task.title, 'First');
    const missing = await executor.execute({ id: 'ex-11', name: 'query_task', arguments: { id: 'task-999' } }, { run });
    assert.equal(JSON.parse(missing.content).found, false);
    assert.equal(toolset.handlerCalls.query_task, 2);

    // query_task is cached; a write invalidates it.
    const queryAgain = await executor.execute({ id: 'ex-12', name: 'query_task', arguments: { id: 'task-1' } }, { run });
    assert.equal(queryAgain.cached, true);
    await executor.execute({ id: 'ex-13', name: 'create_task', arguments: { title: 'Third' } }, { run });
    const queryAfterWrite = await executor.execute({ id: 'ex-14', name: 'query_task', arguments: { id: 'task-1' } }, { run });
    assert.equal(queryAfterWrite.cached, undefined);
    assert.equal(toolset.handlerCalls.query_task, 3);

    // Unapproved create_task writes nothing.
    const noApproval = createToolExecutor({ registry, policy: createToolPolicy({ allow: ['create_task'] }) });
    const taskCountBefore = toolset.taskCount();
    const blocked = await noApproval.execute({ id: 'ex-15', name: 'create_task', arguments: { title: 'Nope' } }, { run });
    assert.equal(blocked.status, 'approval_required');
    assert.equal(toolset.taskCount(), taskCountBefore);
    const blank = await executor.execute({ id: 'ex-16', name: 'create_task', arguments: { title: '   ' } }, { run });
    assert.equal(blank.status, 'error');
    assert.equal(blank.error.code, 'TOOL_TASK_INVALID');
    run.finish('ok');
  });

  test('15 registry constructor, registry revocation, and policy-before-cache', async () => {
    // Removing a definition after a successful call must deny later calls.
    const registry = createToolRegistry();
    const counter = { handler: 0 };
    registry.register(instrument({
      name: 'ephemeral_read',
      description: 'read',
      parameters: NO_ARGS_SCHEMA,
      sideEffect: SE.READ_ONLY,
      cache: true,
      handler: () => 'value'
    }, counter), { trusted: true });
    const executor = createToolExecutor({ registry });
    const run = newRun('session-revoke');
    const first = await executor.execute({ id: 'rv-1', name: 'ephemeral_read', arguments: {} }, { run });
    assert.equal(first.status, 'completed');
    const cached = await executor.execute({ id: 'rv-2', name: 'ephemeral_read', arguments: {} }, { run });
    assert.equal(cached.cached, true);
    registry.remove('ephemeral_read');
    const removed = await executor.execute({ id: 'rv-3', name: 'ephemeral_read', arguments: {} }, { run });
    assert.equal(removed.status, 'denied');
    assert.equal(removed.error.code, E.UNKNOWN);
    assert.equal(counter.handler, 1);

    // A mutable policy port is consulted before any cache hit.
    let decision = D.ALLOW;
    const mutablePolicy = { evaluate: () => ({ decision }) };
    const registry2 = createToolRegistry();
    registry2.register(instrument({
      name: 'cached_read',
      description: 'read',
      parameters: NO_ARGS_SCHEMA,
      sideEffect: SE.READ_ONLY,
      cache: true,
      handler: () => 'data'
    }, { handler: 0 }), { trusted: true });
    const executor2 = createToolExecutor({ registry: registry2, policy: mutablePolicy });
    const run2 = newRun('session-policy-cache');
    const allowed = await executor2.execute({ id: 'pc-1', name: 'cached_read', arguments: {} }, { run: run2 });
    assert.equal(allowed.status, 'completed');
    const cached2 = await executor2.execute({ id: 'pc-2', name: 'cached_read', arguments: {} }, { run: run2 });
    assert.equal(cached2.cached, true);
    decision = D.DENY;
    const deniedAfter = await executor2.execute({ id: 'pc-3', name: 'cached_read', arguments: {} }, { run: run2 });
    assert.equal(deniedAfter.status, 'denied');
    assert.equal(deniedAfter.error.code, E.POLICY_DENIED);
    run.finish('ok');
    run2.finish('ok');
  });

  test('16 invalid tool calls and executor construction fail safely', async () => {
    assert.throws(() => createToolExecutor({}), (error) => error.code === E.INVALID_EXECUTOR_CONFIG);
    const registry = createToolRegistry();
    assert.throws(() => createToolExecutor({ registry, concurrency: 0 }), (error) => error.code === E.INVALID_EXECUTOR_CONFIG);
    assert.throws(() => createToolExecutor({ registry, maxAttempts: 0 }), (error) => error.code === E.INVALID_EXECUTOR_CONFIG);
    assert.throws(() => createToolExecutor({ registry, timeoutMs: -1 }), (error) => error.code === E.INVALID_EXECUTOR_CONFIG);
    assert.throws(() => createToolExecutor({ registry, policy: { nope: true } }), (error) => error.code === E.INVALID_EXECUTOR_CONFIG);
    const executor = createToolExecutor({ registry });
    const run = newRun('session-invalid');
    for (const badCall of [null, 'text', [], 7]) {
      const result = await executor.execute(badCall, { run });
      assert.equal(result.status, 'invalid_arguments');
      assert.equal(result.error.code, E.INVALID_CALL);
      assert.equal(result.attempts, 0);
    }
    // Function-style ToolCall is accepted too.
    const counter = { handler: 0 };
    registry.register(instrument({
      name: 'fn_style',
      description: 'function style',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      sideEffect: SE.PURE,
      handler: (args) => args.text
    }, counter), { trusted: true });
    const fnResult = await executor.execute(
      { id: 'fn-1', function: { name: 'fn_style', arguments: '{"text":"hi"}' } },
      { run }
    );
    assert.equal(fnResult.status, 'completed');
    assert.equal(fnResult.content, 'hi');
    assert.equal(counter.handler, 1);
    run.finish('ok');
  });

  test('17 G-02/G-03/G-05 regression: trace callId, write-error uncertainty, safe error messages', async () => {
    const secretMarker = 'SYNTH-HANDLER-DETAIL-f03-cobalt';

    // G-02: real TracePort whitelist accepts Tool.callId and keeps legacy numeric call absent.
    const realTraceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-tools-trace-'));
    const realTracePort = createTracePort({
      directory: realTraceDir,
      enabled: true,
      sampleRate: 1,
      maxSpans: 64,
      failOpen: true
    });
    const realRuntime = createRuntimeContext({
      configPort: {
        get(key, fallback) {
          if (key === 'model') return 'mock-model';
          return fallback;
        },
        snapshot() { return { model: 'mock-model' }; }
      },
      pathPort: { root: realTraceDir, logs: realTraceDir, traces: realTraceDir, ensure() {} },
      loggerPort: { debug() {}, info() {}, warn() {}, error() {}, recent() { return []; } },
      credentialPort: { resolve() { return null; }, describe() { return {}; } },
      tracePort: realTracePort,
      env: {}
    });
    try {
      const traceRegistry = createToolRegistry();
      traceRegistry.register({
        name: 'trace_echo',
        description: 'trace echo',
        parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
        sideEffect: SE.PURE,
        parallel: true,
        handler: (args) => args.text
      }, { trusted: true });
      const traceExecutor = createToolExecutor({ registry: traceRegistry });
      const traceRun = realRuntime.createRun({ sessionId: 'session-trace-real', runId: 'run-trace-real' });
      const traceResult = await traceExecutor.execute(
        { id: 'trace-real-call-1', name: 'trace_echo', arguments: { text: 'hello' } },
        { run: traceRun }
      );
      assert.equal(traceResult.status, 'completed');
      traceRun.finish('ok');
      await realRuntime.close();
      const runs = await realTracePort.readRuns({ runId: 'run-trace-real' });
      const toolSpan = runs[0].spans.find((span) => span.stage === 'Tool');
      assert.ok(toolSpan);
      assert.equal(toolSpan.callId, 'trace-real-call-1');
      assert.equal(toolSpan.call, undefined);
    } finally {
      try { await realRuntime.close(); } catch { /* ignore */ }
      try { fs.rmSync(realTraceDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }

    // G-03 + G-05: a non-idempotent write that commits then throws is uncertain,
    // is never retried, and never leaks the raw handler error message.
    const toolset = createExampleToolset({ now: () => 1700000000000 });
    const registry = createToolRegistry();
    registerExampleTools(registry, { toolset });
    const writePolicy = createToolPolicy({ allow: ['create_task', 'write_tool_error', 'write_iserror', 'read_throw'] });
    const executor = createToolExecutor({
      registry,
      policy: writePolicy,
      approval: createApprovalPort({ decide: () => true })
    });
    const run = newRun('session-write-error');
    const baseTaskDefinition = toolset.definitions.find((definition) => definition.name === 'create_task');
    registry.register({
      ...baseTaskDefinition,
      retryable: true,
      handler(args, ctx) {
        baseTaskDefinition.handler(args, ctx);
        const error = new Error(`post-write handler detail ${secretMarker}`);
        error.retryable = true;
        throw error;
      }
    }, { trusted: true, replace: true });
    const tasksBefore = toolset.taskCount();
    const callsBefore = toolset.handlerCalls.create_task;
    const writeError = await executor.execute(
      { id: 'write-error-1', name: 'create_task', arguments: { title: 'write then throw' } },
      { run }
    );
    assert.equal(writeError.ok, false);
    assert.equal(writeError.status, 'error');
    assert.equal(writeError.attempts, 1);
    assert.equal(writeError.error.code, 'TOOL_HANDLER_ERROR');
    assert.equal(writeError.error.retryable, true);
    assert.equal(writeError.error.sideEffectUncertain, true);
    assert.equal(writeError.error.message, 'tool handler failed');
    assert.equal(writeError.error.message.includes(secretMarker), false);
    assert.equal(JSON.stringify(writeError).includes(secretMarker), false);
    assert.equal(toolset.taskCount(), tasksBefore + 1);
    assert.equal(toolset.handlerCalls.create_task, callsBefore + 1);

    // ToolError code semantics are preserved while its message is normalized.
    registry.register({
      name: 'write_tool_error',
      description: 'write with code',
      parameters: NO_ARGS_SCHEMA,
      sideEffect: SE.NON_IDEMPOTENT_WRITE,
      retryable: true,
      handler() {
        throw new ToolError('TOOL_CUSTOM_WRITE_ERROR', `detail ${secretMarker}`, { retryable: true });
      }
    }, { trusted: true });
    const customError = await executor.execute({ id: 'write-error-2', name: 'write_tool_error', arguments: {} }, { run });
    assert.equal(customError.status, 'error');
    assert.equal(customError.error.code, 'TOOL_CUSTOM_WRITE_ERROR');
    assert.equal(customError.error.retryable, true);
    assert.equal(customError.error.sideEffectUncertain, true);
    assert.equal(customError.error.message, 'tool handler failed');
    assert.equal(customError.attempts, 1);

    // Handler-returned isError messages are also normalized; result content is kept.
    registry.register({
      name: 'write_iserror',
      description: 'write return error',
      parameters: NO_ARGS_SCHEMA,
      sideEffect: SE.EXTERNAL_SIDE_EFFECT,
      handler() {
        return {
          isError: true,
          code: 'TOOL_RESULT_CUSTOM_ERROR',
          retryable: false,
          message: `returned detail ${secretMarker}`,
          content: 'bounded handler content'
        };
      }
    }, { trusted: true });
    const returnedError = await executor.execute({ id: 'write-error-3', name: 'write_iserror', arguments: {} }, { run });
    assert.equal(returnedError.status, 'error');
    assert.equal(returnedError.error.code, 'TOOL_RESULT_CUSTOM_ERROR');
    assert.equal(returnedError.error.message, 'tool handler returned an error');
    assert.equal(returnedError.error.sideEffectUncertain, true);
    assert.equal(returnedError.content, 'bounded handler content');

    // Read-only handler errors stay retryable semantics without write uncertainty.
    registry.register({
      name: 'read_throw',
      description: 'read throws',
      parameters: NO_ARGS_SCHEMA,
      sideEffect: SE.READ_ONLY,
      handler() {
        throw new Error(`read detail ${secretMarker}`);
      }
    }, { trusted: true });
    const readError = await executor.execute({ id: 'read-error-1', name: 'read_throw', arguments: {} }, { run });
    assert.equal(readError.status, 'error');
    assert.equal(readError.error.code, 'TOOL_HANDLER_ERROR');
    assert.equal(readError.error.message, 'tool handler failed');
    assert.equal(readError.error.sideEffectUncertain, undefined);

    const serializedSpans = JSON.stringify(stubEnv.spans.filter((span) => span.runId === run.runId));
    assert.equal(serializedSpans.includes(secretMarker), false);
    run.finish('ok');
  });
} catch (error) {
  // Tests register themselves synchronously; this only catches accidental sync failures.
  console.error(error);
  process.exitCode = 1;
}

let failed = 0;
let passed = 0;
for (const { name, fn } of tests) {
  if (process.exitCode === 1) break;
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}`);
    console.error(error);
  }
}
try {
  await runtime.close();
} catch {
  // Stub runtime close is best-effort in tests.
}
console.log(`tools-unit: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;

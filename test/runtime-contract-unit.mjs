// Runtime 公共契约离线单测。
// 来源类型：公开独立实现（测试夹具；Mock Provider 仅存在于本测试内的合成夹具）。
// 仅使用 os.tmpdir() 临时目录、合成凭据与内存夹具；不接入真实模型/QQ/外部服务，
// 不读取私有仓库或生产数据目录，不修改 process.env。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createConfigPort, createPathPort, createCredentialPort, createTracePort, createLoggerPort,
  createRuntimeContext, RUNTIME_CONFIG_DEFAULTS, RUNTIME_CONFIG_ENV,
  ConfigPortError, PathPortError, CredentialError, TracePortError,
  runContextOf, runIdentityOf, runStateOf, normalizeRunStatus
} from '../src/runtime/index.js';
import { TraceStore } from '../src/observability/trace-store.js';
import { traceEnabled } from '../src/observability/trace.js';
import { logger as sharedLogger } from '../src/observability/logger.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-public-batch6a-'));
const testFile = fileURLToPath(import.meta.url);
const publicRoot = path.resolve(path.dirname(testFile), '..');
let checks = 0;
const check = async (name, fn) => { await fn(); checks++; console.log('PASS', name); };

function readTree(dir) {
  const out = [];
  const walk = (current) => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push({ path: full, text: fs.readFileSync(full, 'utf8') });
    }
  };
  walk(dir);
  return out;
}

try {
  await check('1 explicit config wins, env applies, defaults usable, snapshot immutable', async () => {
    assert.equal(RUNTIME_CONFIG_DEFAULTS.provider, 'mock');
    assert.equal(RUNTIME_CONFIG_DEFAULTS.model, 'mock-model');
    assert.equal(RUNTIME_CONFIG_DEFAULTS.trace.enabled, false);
    assert.equal(RUNTIME_CONFIG_ENV.dataDir, 'AMADEUS_DATA_DIR');
    assert.equal(RUNTIME_CONFIG_ENV.model, 'AMADEUS_MODEL');

    const defaults = createConfigPort({ env: {} });
    assert.deepEqual(defaults.snapshot(), RUNTIME_CONFIG_DEFAULTS);
    assert.equal(defaults.get('missing', 'fallback'), 'fallback');
    assert.equal(defaults.get('trace.enabled'), false);

    const fromEnv = createConfigPort({
      env: {
        AMADEUS_MODEL: 'env-model',
        AMADEUS_PROVIDER: 'openai-compatible',
        AMADEUS_TIMEOUT_MS: '9000',
        AMADEUS_TRACE_ENABLED: '1',
        AMADEUS_TRACE_MAX_SPANS: '64'
      }
    });
    assert.equal(fromEnv.get('model'), 'env-model');
    assert.equal(fromEnv.get('provider'), 'openai-compatible');
    assert.equal(fromEnv.get('timeoutMs'), 9000);
    assert.equal(fromEnv.get('trace.enabled'), true);
    assert.equal(fromEnv.get('trace.maxSpans'), 64);
    assert.equal(fromEnv.get('trace.failOpen'), true);
    assert.equal(fromEnv.get('dataDir'), null);

    const explicitWins = createConfigPort({
      config: { model: 'explicit-model', provider: 'mock', maxRounds: 3, trace: { enabled: false, failOpen: false } },
      env: {
        AMADEUS_MODEL: 'env-model', AMADEUS_PROVIDER: 'openai-compatible', AMADEUS_MAX_ROUNDS: '9',
        AMADEUS_TRACE_ENABLED: '1', AMADEUS_TRACE_MAX_SPANS: '64', AMADEUS_TRACE_FAIL_OPEN: '1'
      }
    });
    assert.equal(explicitWins.get('model'), 'explicit-model');
    assert.equal(explicitWins.get('provider'), 'mock');
    assert.equal(explicitWins.get('maxRounds'), 3);
    assert.equal(explicitWins.get('trace.enabled'), false);
    assert.equal(explicitWins.get('trace.failOpen'), false);
    assert.equal(explicitWins.get('trace.maxSpans'), 64);
    assert.equal(explicitWins.get('trace.sampleRate'), 1);

    assert.ok(Object.isFrozen(explicitWins.snapshot()));
    assert.ok(Object.isFrozen(explicitWins.snapshot().trace));
    assert.throws(() => { explicitWins.snapshot().model = 'mutated'; }, TypeError);
    assert.throws(() => { explicitWins.snapshot().trace.enabled = true; }, TypeError);
    assert.equal(explicitWins.get('model'), 'explicit-model');
    assert.equal(explicitWins.revision().startsWith('cfg-'), true);

    const bogusConfigValue = 'synthetic-secret-' + 'config-1';
    const bogusNestedValue = 'synthetic-secret-' + 'config-2';
    assert.throws(
      () => createConfigPort({ config: { apiKey: bogusConfigValue }, env: {} }),
      error => error instanceof ConfigPortError && error.code === 'RUNTIME_CONFIG_SECRET_NOT_ALLOWED'
        && !error.message.includes(bogusConfigValue)
    );
    assert.throws(
      () => createConfigPort({ config: { trace: { password: bogusNestedValue } }, env: {} }),
      error => error.code === 'RUNTIME_CONFIG_SECRET_NOT_ALLOWED' && !error.message.includes(bogusNestedValue)
    );
    assert.throws(
      () => createConfigPort({ config: { unknownField: 1 }, env: {} }),
      error => error.code === 'RUNTIME_CONFIG_INVALID' && error.field === 'unknownField'
    );
    assert.throws(
      () => createConfigPort({ env: { AMADEUS_TRACE_ENABLED: 'maybe' } }),
      error => error.code === 'RUNTIME_CONFIG_INVALID' && !error.message.includes('maybe')
    );
  });

  await check('2 default runtime config works with an explicit temp data dir', async () => {
    const dataDir = path.join(root, 'default-ctx');
    const rt = createRuntimeContext({ env: {}, config: { dataDir } });
    assert.equal(rt.config.get('provider'), 'mock');
    assert.equal(rt.config.get('model'), 'mock-model');
    assert.equal(rt.config.get('maxRounds'), 8);
    assert.equal(rt.config.get('timeoutMs'), 60000);
    assert.equal(rt.config.get('trace.enabled'), false);
    assert.equal(rt.paths.root, path.resolve(dataDir));
    assert.equal(rt.paths.logs, path.join(path.resolve(dataDir), 'logs'));
    assert.equal(rt.paths.traces, path.join(path.resolve(dataDir), 'traces'));
    assert.equal(fs.existsSync(rt.paths.root), true);
    assert.equal(fs.existsSync(rt.paths.logs), true);
    assert.equal(fs.existsSync(rt.paths.traces), true);

    const credential = await rt.credentials.resolve();
    assert.equal(credential.source, 'mock');
    assert.equal(credential.apiKey, undefined);

    const session = { id: 'session-default' };
    const run = rt.createRun({ session });
    assert.match(run.runId, /^run-/);
    assert.equal(run.sessionId, 'session-default');
    assert.equal(run.session, session);
    assert.equal(run.model, 'mock-model');
    assert.equal(run.runSignal.aborted, false);
    assert.equal(run.finish('ok'), null); // 默认 trace 关闭：no-op，不落盘
    assert.equal(run.finish('ok'), null);

    const closed = await rt.close();
    assert.equal(closed.ok, true);
    assert.equal(rt.closed, true);
    assert.equal(fs.existsSync(rt.paths.root), true); // 清理归调用方，runtime 不删除数据目录
  });

  await check('3 two Runtime instances do not pollute each other', async () => {
    const dirA = path.join(root, 'rt-a');
    const dirB = path.join(root, 'rt-b');
    const keyA = 'synthetic-key-instance-a';
    const keyB = 'synthetic-key-instance-b';
    const globalTraceWasEnabled = traceEnabled();
    const globalLoggerCount = sharedLogger.recent(500).length;
    const traceConfig = { enabled: true, sampleRate: 1, maxSpans: 32, failOpen: true };
    const rtA = createRuntimeContext({ env: {}, config: { dataDir: dirA, model: 'model-a', provider: 'openai-compatible', trace: traceConfig }, apiKey: keyA });
    const rtB = createRuntimeContext({ env: {}, config: { dataDir: dirB, model: 'model-b', provider: 'openai-compatible', trace: traceConfig }, apiKey: keyB });
    assert.notEqual(rtA.config, rtB.config);
    assert.notEqual(rtA.logger, rtB.logger);
    assert.notEqual(rtA.trace, rtB.trace);
    assert.equal(rtA.config.get('model'), 'model-a');
    assert.equal(rtB.config.get('model'), 'model-b');
    const credA = await rtA.credentials.resolve();
    const credB = await rtB.credentials.resolve();
    assert.equal(credA.apiKey, keyA);
    assert.equal(credB.apiKey, keyB);

    rtA.logger.info('unit-a', 'only-a');
    rtB.logger.info('unit-b', 'only-b');
    assert.equal(rtA.logger.recent().some(entry => entry.text.includes('only-a')), true);
    assert.equal(rtA.logger.recent().some(entry => entry.text.includes('only-b')), false);
    assert.equal(rtB.logger.recent().some(entry => entry.text.includes('only-b')), true);
    assert.equal(rtB.logger.recent().some(entry => entry.text.includes('only-a')), false);

    const runA = rtA.createRun({ runId: 'shared-run-1', sessionId: 'session-1' });
    const runB = rtB.createRun({ runId: 'shared-run-1', sessionId: 'session-1' });
    runA.modelCall({ call: 1, round: 1, model: 'model-a', usage: { prompt_tokens: 2, completion_tokens: 3 }, ok: true });
    assert.equal(runA.finish('ok').status, 'ok');
    runB.modelCall({ call: 1, round: 1, model: 'model-b', usage: { prompt_tokens: 4, completion_tokens: 5 }, ok: true });
    assert.equal(runB.finish('ok').status, 'ok');
    await rtA.close();
    await rtB.close();

    const runsA = await rtA.trace.readRuns({ runId: 'shared-run-1' });
    const runsB = await rtB.trace.readRuns({ runId: 'shared-run-1' });
    assert.equal(runsA.length, 1);
    assert.equal(runsB.length, 1);
    assert.equal(runsA[0].model, 'model-a');
    assert.equal(runsB[0].model, 'model-b');
    assert.notEqual(rtA.paths.root, rtB.paths.root);
    const filesA = readTree(rtA.paths.root).map(file => file.text).join('\n');
    const filesB = readTree(rtB.paths.root).map(file => file.text).join('\n');
    assert.equal(filesA.includes('only-a'), true);
    assert.equal(filesA.includes('only-b'), false);
    assert.equal(filesB.includes('only-b'), true);
    assert.equal(filesB.includes('only-a'), false);
    // 不修改已有模块的全局状态：trace 单例开关与全局 logger 记忆缓冲保持不变。
    assert.equal(traceEnabled(), globalTraceWasEnabled);
    assert.equal(sharedLogger.recent(500).length, globalLoggerCount);
    assert.equal(sharedLogger.recent(500).some(entry => entry.text.includes('only-a')), false);
  });

  await check('4 two data directories stay isolated and are normalized safely', async () => {
    const pathA = createPathPort({ dataDir: path.join(root, 'paths-a') });
    const pathB = createPathPort({ dataDir: path.join(root, 'paths-b') });
    pathA.ensure();
    pathB.ensure();
    assert.notEqual(pathA.root, pathB.root);
    assert.equal(pathA.logs.startsWith(pathA.root + path.sep), true);
    assert.equal(pathA.traces.startsWith(pathA.root + path.sep), true);
    assert.equal(pathB.logs.startsWith(pathB.root + path.sep), true);
    fs.writeFileSync(path.join(pathA.logs, 'sentinel-a.log'), 'a-only', 'utf8');
    assert.equal(fs.existsSync(path.join(pathB.logs, 'sentinel-a.log')), false);
    assert.equal(pathA.resolveInside('traces', 'x.jsonl').startsWith(pathA.root + path.sep), true);
    assert.throws(() => pathA.resolveInside('..', 'outside'), error => error instanceof PathPortError && error.code === 'PATH_ESCAPE');

    const relative = createPathPort({ dataDir: 'relative-data', cwd: path.join(root, 'cwd-base') });
    assert.equal(relative.root, path.join(path.resolve(root, 'cwd-base'), 'relative-data'));

    assert.throws(() => createPathPort({}), error => error instanceof PathPortError && error.code === 'PATH_DATA_DIR_REQUIRED');
    assert.throws(() => createPathPort({ dataDir: '' }), error => error.code === 'PATH_INVALID');
    assert.throws(() => createPathPort({ dataDir: path.parse(path.resolve(os.tmpdir())).root }), error => error.code === 'PATH_UNSAFE_ROOT');
    assert.throws(
      () => createPathPort({ dataDir: path.join(root, 'paths-c'), logDir: path.parse(path.resolve(os.tmpdir())).root }),
      error => error.code === 'PATH_UNSAFE_ROOT'
    );
    assert.equal(pathA.ensure().root, pathA.root); // 幂等
    assert.throws(
      () => createRuntimeContext({ env: {} }),
      error => error instanceof PathPortError && error.code === 'PATH_DATA_DIR_REQUIRED'
    );
  });

  await check('5 mock provider fixture runs without any credential', async () => {
    const creds = createCredentialPort({ env: {}, providerId: 'mock' });
    const mockCredential = await creds.resolve({ model: 'mock-model' });
    assert.equal(mockCredential.source, 'mock');
    assert.equal(mockCredential.mock, true);
    assert.equal('apiKey' in mockCredential, false);

    const dataDir = path.join(root, 'mock-ctx');
    const rt = createRuntimeContext({
      env: {}, apiKey: null,
      config: { dataDir, provider: 'mock', model: 'mock-model', trace: { enabled: true, sampleRate: 1, maxSpans: 32, failOpen: true } }
    });
    // 仅测试夹具：不是正式 Provider 实现。
    const mockProvider = {
      id: 'mock-fixture',
      async complete(request) {
        const credential = await rt.credentials.resolve({ mode: 'mock' });
        return {
          message: { role: 'assistant', content: `synthetic:${request.messages.at(-1).content}` },
          finishReason: 'stop',
          credentialSource: credential.source
        };
      }
    };
    const run = rt.createRun({ runId: 'run-mock', sessionId: 'session-mock' });
    const response = await mockProvider.complete({ messages: [{ role: 'user', content: 'hello' }] });
    assert.equal(response.message.content, 'synthetic:hello');
    assert.equal(response.credentialSource, 'mock');
    run.modelCall({ call: 1, round: 1, model: 'mock-model', usage: { prompt_tokens: 3, completion_tokens: 2 }, ok: true });
    const record = run.finish('ok');
    assert.equal(record.status, 'ok');
    assert.equal(record.spans.some(span => span.stage === 'LLM'), true);
    await rt.close();
    const stored = await rt.trace.readRuns({ runId: 'run-mock' });
    assert.equal(stored.length, 1);
    assert.equal(stored[0].model, 'mock-model');
  });

  await check('6 missing credential fails safely and bound endpoints cannot be swapped', async () => {
    const creds = createCredentialPort({ env: {}, providerId: 'model' });
    let missing = null;
    try { await creds.resolve({ providerId: 'model' }); } catch (error) { missing = error; }
    assert.ok(missing instanceof CredentialError);
    assert.equal(missing.code, 'CREDENTIAL_MISSING');
    assert.equal(missing.message, 'CREDENTIAL_MISSING');
    assert.equal(missing.providerId, 'model');
    assert.equal(missing.reference, 'env:AMADEUS_API_KEY');
    assert.deepEqual(JSON.parse(JSON.stringify(missing)), {
      name: 'CredentialError', code: 'CREDENTIAL_MISSING', providerId: 'model', reference: 'env:AMADEUS_API_KEY'
    });
    const description = creds.describe({ providerId: 'model' });
    assert.equal(description.configured, false);
    assert.equal(description.source, 'none');
    assert.equal(description.reference, 'env:AMADEUS_API_KEY');

    const blank = createCredentialPort({ env: { AMADEUS_API_KEY: '   ' }, providerId: 'model' });
    await assert.rejects(() => blank.resolve({ providerId: 'model' }), error => error.code === 'CREDENTIAL_MISSING');

    const key = 'synthetic-explicit-key-6a';
    const bound = createCredentialPort({
      apiKey: key, baseUrl: 'https://example.invalid/v1', env: {}, providerId: 'model'
    });
    const resolved = await bound.resolve({ providerId: 'model', baseUrl: 'https://example.invalid/v1/' });
    assert.equal(resolved.apiKey, key);
    assert.equal(resolved.source, 'port');
    assert.equal(JSON.stringify(resolved).includes(key), false);
    assert.equal(Object.keys(resolved).includes('apiKey'), false);
    let mismatch = null;
    try { await bound.resolve({ providerId: 'model', baseUrl: 'https://other.invalid/v1' }); } catch (error) { mismatch = error; }
    assert.equal(mismatch.code, 'CREDENTIAL_BINDING_MISMATCH');
    assert.equal(String(mismatch.message).includes(key), false);
    assert.equal(JSON.stringify(mismatch).includes(key), false);
    await assert.rejects(() => bound.resolve({ providerId: 'model' }), error => error.code === 'CREDENTIAL_BINDING_MISMATCH');

    const invalid = createCredentialPort({ env: { AMADEUS_API_KEY: 'synthetic\nkey' }, providerId: 'model' });
    await assert.rejects(() => invalid.resolve({ providerId: 'model' }), error =>
      error.code === 'CREDENTIAL_INVALID' && !JSON.stringify(error).includes('synthetic'));

    const mockOnReal = await bound.resolve({ mode: 'mock' });
    assert.equal(mockOnReal.source, 'mock');
  });

  await check('7 sensitive values never reach logs (memory or disk)', async () => {
    const syntheticCredential = 'synthetic-credential-' + 'value-6a';
    const logDir = path.join(root, 'logs-secret');
    const logger = createLoggerPort({ directory: logDir, level: 'debug', now: () => 1700000000000 });
    const creds = createCredentialPort({
      env: { AMADEUS_API_KEY: syntheticCredential }, providerId: 'model', onSecret: value => logger.addSecret(value)
    });
    const credential = await creds.resolve({ providerId: 'model' });
    assert.equal(credential.apiKey, syntheticCredential);
    assert.equal(JSON.stringify(credential).includes(syntheticCredential), false);
    assert.equal(JSON.stringify({ ...credential }).includes(syntheticCredential), false);
    assert.equal(Object.keys(credential).includes('apiKey'), false);
    const description = creds.describe({ providerId: 'model' });
    assert.equal(description.configured, true);
    assert.equal(description.source, 'env');
    assert.equal(JSON.stringify(description).includes(syntheticCredential), false);

    logger.info('unit', `raw ${syntheticCredential}`);
    logger.warn('unit', { code: syntheticCredential, status: 'ready', message: syntheticCredential, apiKey: syntheticCredential });
    logger.error('unit', new Error(syntheticCredential));
    logger.debug('unit', { secret: syntheticCredential, nested: { key: syntheticCredential } });
    logger.info('unit', syntheticCredential);

    const memoryText = logger.recent(50).map(entry => entry.text).join('\n');
    assert.equal(memoryText.includes(syntheticCredential), false);
    assert.equal(memoryText.includes('[redacted]'), true);
    assert.equal(logger.writeFailures, 0);
    assert.deepEqual(logger.flush(), { writeFailures: 0 });

    const files = readTree(logDir);
    assert.ok(files.length >= 1);
    const diskText = files.map(file => file.text).join('\n');
    assert.equal(diskText.includes(syntheticCredential), false);
    assert.equal(diskText.includes('[redacted]'), true);
  });

  await check('8 sensitive values never reach traces (memory, record, disk)', async () => {
    const syntheticTraceValue = 'synthetic-secret-' + 'trace-6a';
    const dataDir = path.join(root, 'trace-secret');
    const rt = createRuntimeContext({
      env: {}, apiKey: syntheticTraceValue,
      config: { dataDir, provider: 'mock', model: 'mock-model', trace: { enabled: true, sampleRate: 1, maxSpans: 32, failOpen: true } }
    });
    const run = rt.createRun({ runId: 'run-trace-secret', sessionId: 'session-trace-secret' });
    const endContext = run.span('Context', { sys: 10, user: 5, apiKey: syntheticTraceValue, prompt: syntheticTraceValue, messages: [syntheticTraceValue] });
    endContext(null, { history: 1, apiKey: syntheticTraceValue });
    run.modelCall({
      call: 1, round: 1, model: 'mock-model', usage: { prompt_tokens: 3, completion_tokens: 2 },
      ok: true, apiKey: syntheticTraceValue, prompt: syntheticTraceValue, messages: syntheticTraceValue, raw: syntheticTraceValue
    });
    run.toolCall({ tool: 'echo', call: 1, round: 1, ok: true, apiKey: syntheticTraceValue, args: syntheticTraceValue, result: syntheticTraceValue, secret: syntheticTraceValue });
    const endSend = run.span('Send', { part: 1, first: true });
    endSend(null, { ok: true, text: syntheticTraceValue });
    rt.logger.info('unit', `value=${syntheticTraceValue}`);
    const record = run.finish('ok');
    assert.ok(record);
    assert.equal(JSON.stringify(record).includes(syntheticTraceValue), false);
    for (const span of record.spans) {
      for (const key of ['apiKey', 'prompt', 'messages', 'args', 'result', 'text', 'secret', 'raw']) {
        assert.equal(Object.hasOwn(span, key), false);
      }
    }
    assert.equal(record.spans.map(span => span.stage).join(','), 'Context,LLM,Tool,Send,Total');
    await rt.close();
    const stored = await rt.trace.readRuns({ runId: 'run-trace-secret' });
    assert.equal(JSON.stringify(stored).includes(syntheticTraceValue), false);
    const allFiles = readTree(dataDir);
    assert.ok(allFiles.length >= 2); // trace + log
    for (const file of allFiles) assert.equal(file.text.includes(syntheticTraceValue), false, file.path);
  });

  await check('9 existing TraceStore can read records written through the port', async () => {
    const dataDir = path.join(root, 'trace-existing');
    const rt = createRuntimeContext({
      env: {},
      config: { dataDir, provider: 'mock', model: 'mock-model', trace: { enabled: true, sampleRate: 1, maxSpans: 32, failOpen: true } }
    });
    const run = rt.createRun({ runId: 'run-existing-trace', sessionId: 'session-9' });
    run.modelCall({ call: 1, round: 1, model: 'mock-model', usage: { prompt_tokens: 5, completion_tokens: 2 }, ok: true });
    run.modelCall({ call: 2, round: 2, model: 'mock-model', usage: { prompt_tokens: 7, completion_tokens: 3 }, ok: true });
    run.toolCall({ tool: 'echo', call: 1, round: 1, ok: true });
    run.span('Send', { part: 1, first: true })(null, { ok: true });
    const record = run.finish('ok');
    assert.equal(record.type, 'run');
    assert.equal(record.runId, 'run-existing-trace');
    assert.equal(record.status, 'ok');
    assert.equal(record.usage.in, 12);
    assert.equal(record.usage.out, 5);
    assert.equal(record.usage.calls, 2);
    assert.equal(record.counts.calls, 2);
    assert.equal(record.counts.tools, 1);
    assert.equal(record.counts.sends, 1);
    assert.equal(record.spans.at(-1).stage, 'Total');
    assert.equal(normalizeRunStatus('succeeded'), 'ok');
    assert.equal(normalizeRunStatus('aborted'), 'cancelled');
    assert.equal(normalizeRunStatus('ERROR'), 'error');
    await rt.close();

    const store = new TraceStore({ directory: path.join(dataDir, 'traces') });
    const runs = await store.readRuns({ runId: 'run-existing-trace' });
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'ok');
    assert.equal(runs[0].counts.calls, 2);
    await store.close();
    const viaPort = await rt.trace.readRuns({ runId: 'run-existing-trace' });
    assert.equal(viaPort.length, 1);
    const single = await rt.trace.readRun('run-existing-trace');
    assert.equal(single.runId, 'run-existing-trace');
  });

  await check('10 error, trace-write and cleanup behavior follow the contract', async () => {
    const warnings = [];
    const testLogger = { warn(module, meta) { warnings.push({ module, ...meta }); } };
    const throwingStore = {
      append() { throw new Error('synthetic-store-failure'); },
      readRuns: async () => [],
      close: async () => ({ pending: 0, skipped: 0, writeFailures: 0 })
    };

    const openPort = createTracePort({ store: throwingStore, enabled: true, failOpen: true, logger: testLogger });
    const openRun = openPort.begin({ runId: 'run-fail-open' });
    assert.equal(openRun.finish('ok'), null);
    assert.equal(warnings.some(item => item.code === 'TRACE_WRITE_FAILED' && item.phase === 'append-threw'), true);
    assert.equal((await openPort.close()).ok, true);

    const closedPort = createTracePort({ store: throwingStore, enabled: true, failOpen: false, logger: testLogger });
    const closedRun = closedPort.begin({ runId: 'run-fail-closed' });
    assert.throws(() => closedRun.finish('ok'), error => error instanceof TracePortError && error.code === 'TRACE_WRITE_FAILED');
    assert.equal(closedRun.finish('ok'), null); // 终态已关闭，重复调用无副作用
    assert.equal((await closedPort.close()).ok, true);

    const failingCloseStore = {
      append() { return true; },
      readRuns: async () => [],
      close: async () => ({ pending: 0, skipped: 0, writeFailures: 2 })
    };
    const failOpenClose = createTracePort({ store: failingCloseStore, enabled: true, failOpen: true, logger: testLogger });
    const openCloseResult = await failOpenClose.close();
    assert.equal(openCloseResult.ok, false);
    assert.equal(openCloseResult.code, 'TRACE_WRITE_FAILED');
    assert.equal(openCloseResult.phase, 'close');
    assert.equal(openCloseResult.writeFailures, 2);

    const failingCloseStore2 = {
      append() { return true; },
      readRuns: async () => [],
      close: async () => ({ pending: 0, skipped: 0, writeFailures: 1 })
    };
    const failClosedClose = createTracePort({ store: failingCloseStore2, enabled: true, failOpen: false, logger: testLogger });
    await assert.rejects(() => failClosedClose.close(), error => error.code === 'TRACE_WRITE_FAILED');

    const disabledPort = createTracePort({ enabled: false });
    assert.equal(disabledPort.begin({ runId: 'run-disabled' }).finish('ok'), null);
    assert.equal((await disabledPort.close()).ok, true);
    assert.equal((await disabledPort.readRuns()).length, 0);

    const rt = createRuntimeContext({
      env: {},
      config: { dataDir: path.join(root, 'cleanup-ctx'), trace: { enabled: true, sampleRate: 1, maxSpans: 32, failOpen: true } }
    });
    const runA = rt.createRun({ runId: 'run-cleanup-a' });
    const runB = rt.createRun({ runId: 'run-cleanup-b' });
    const invocation = runA.invoke({ timeoutMs: 60000 });
    assert.equal(invocation.signal.aborted, false);
    const closed = await rt.close();
    assert.equal(closed.ok, true);
    assert.equal(rt.closed, true);
    assert.equal(rt.signal.aborted, true);
    assert.equal(runA.runSignal.aborted, true);
    assert.equal(runB.runSignal.aborted, true);
    assert.equal(invocation.signal.aborted, true);
    assert.equal(invocation.context.runSignal.aborted, true);
    assert.equal(runStateOf(runA).finished, true);
    assert.equal(fs.existsSync(rt.paths.root), true);
    assert.throws(() => rt.createRun(), error => error.code === 'RUNTIME_CLOSED');
    assert.equal((await rt.close()).ok, true); // close 幂等
    const recordsA = await rt.trace.readRuns({ runId: 'run-cleanup-a' });
    const recordsB = await rt.trace.readRuns({ runId: 'run-cleanup-b' });
    assert.equal(recordsA[0].status, 'cancelled');
    assert.equal(recordsB[0].status, 'cancelled');
  });

  await check('11 runtime contract avoids external dependencies and ignores non-whitelisted env', async () => {
    const ownFiles = [
      'src/runtime/config-port.js', 'src/runtime/path-port.js', 'src/runtime/credential-port.js',
      'src/runtime/trace-port.js', 'src/runtime/logger-port.js', 'src/runtime/context.js', 'src/runtime/index.js'
    ];
    for (const relative of ownFiles) {
      const source = fs.readFileSync(path.join(publicRoot, relative), 'utf8');
      const specifiers = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(match => match[1]);
      for (const specifier of specifiers) {
        assert.equal(specifier.startsWith('node:') || specifier.startsWith('./') || specifier.startsWith('../'), true, `${relative} -> ${specifier}`);
        if (specifier.startsWith('./') || specifier.startsWith('../')) {
          const resolved = path.resolve(path.dirname(path.join(publicRoot, relative)), specifier);
          const insidePublic = resolved === publicRoot || resolved.startsWith(publicRoot + path.sep);
          assert.equal(insidePublic && fs.existsSync(resolved), true, `${relative} -> ${specifier}`);
        }
      }
      assert.equal(/node:(http|https|net|dns|tls|dgram)|fetch\s*\(/.test(source), false, relative);
    }

    const dataDir = path.join(root, 'isolated-data');
    const cwdDir = path.join(root, 'isolated-cwd');
    const envDataDir = path.join(root, 'env-data-dir-conflict');
    const unlistedDataDir = path.join(root, 'unlisted-data-dir-must-not-exist');
    const syntheticUnlistedValue = 'synthetic-ignored-unlisted-value';
    const envKeys = {
      dataDir: 'UNLISTED_RUNTIME_DATA_DIR',
      profile: 'UNLISTED_RUNTIME_PROFILE',
      providerKey: 'UNLISTED_PROVIDER_KEY'
    };
    const unlistedEnv = {
      [envKeys.dataDir]: unlistedDataDir,
      [envKeys.profile]: '2',
      [envKeys.providerKey]: syntheticUnlistedValue,
      AMADEUS_MODEL: 'env-model',
      PATH: process.env.PATH || '',
      HOME: process.env.HOME || '',
      USERPROFILE: process.env.USERPROFILE || ''
    };
    const cfg = createConfigPort({ env: unlistedEnv });
    assert.equal(cfg.get('model'), 'env-model');
    assert.equal(cfg.get('dataDir'), null);
    assert.equal(cfg.get('logDir'), null);
    const snapshotText = JSON.stringify(cfg.snapshot());
    assert.equal(snapshotText.includes('unlisted-data-dir-must-not-exist'), false);
    assert.equal(snapshotText.includes(syntheticUnlistedValue), false);
    assert.equal(fs.existsSync(unlistedDataDir), false);

    const explicitWins = createConfigPort({
      config: { dataDir },
      env: { ...unlistedEnv, AMADEUS_DATA_DIR: envDataDir }
    });
    assert.equal(explicitWins.get('dataDir'), dataDir);
    assert.equal(explicitWins.get('model'), 'env-model');

    fs.mkdirSync(cwdDir, { recursive: true });
    const rt = createRuntimeContext({
      env: { ...unlistedEnv, AMADEUS_DATA_DIR: envDataDir }, cwd: cwdDir,
      config: { dataDir, trace: { enabled: true, sampleRate: 1, maxSpans: 32, failOpen: true } }
    });
    const tmpPrefix = path.resolve(os.tmpdir()) + path.sep;
    assert.equal(path.resolve(dataDir).startsWith(tmpPrefix), true);
    assert.equal(rt.paths.root.startsWith(tmpPrefix), true);
    assert.equal(rt.paths.root, path.resolve(dataDir));
    assert.equal(rt.paths.root === path.resolve(envDataDir), false);
    assert.equal(rt.paths.root === path.resolve(unlistedDataDir), false);
    assert.equal(fs.existsSync(envDataDir), false);
    assert.equal(fs.existsSync(unlistedDataDir), false);
    const run = rt.createRun({ runId: 'run-isolated', sessionId: 'session-isolated' });
    assert.equal(run.model, 'env-model');
    run.toolCall({ tool: 'echo', call: 1, round: 1, ok: true });
    assert.equal(run.finish('ok').status, 'ok');
    await rt.close();
    assert.deepEqual(fs.readdirSync(cwdDir), []); // 不在 cwd 隐式创建 data/
  });

  await check('12 runs in one Runtime keep separate state and invocation identity stays stable', async () => {
    const rt = createRuntimeContext({
      env: {},
      config: { dataDir: path.join(root, 'identity-ctx'), trace: { enabled: true, sampleRate: 1, maxSpans: 32, failOpen: true } }
    });
    const session = { id: 'session-shared', marker: { count: 0 } };
    const runA = rt.createRun({ runId: 'run-identity-a', session });
    const runB = rt.createRun({ runId: 'run-identity-b', session });
    assert.equal(runA.session, session);
    assert.equal(runB.session, session);
    assert.equal(runA.sessionId, 'session-shared');
    assert.equal(runContextOf(runA), runA);
    assert.equal(runIdentityOf(runA), runA);
    assert.equal(runStateOf(runA).run, runA);
    assert.equal(runStateOf(runA).session, session);
    assert.notEqual(runStateOf(runA), runStateOf(runB));

    const invA = runA.invoke({ invocationId: 'inv-a', timeoutMs: 60000 });
    const invA2 = runA.invoke({ invocationId: 'inv-a2' });
    const invB = runB.invoke({ invocationId: 'inv-b' });
    assert.equal(invA.id, 'inv-a');
    assert.equal(invA.runId, 'run-identity-a');
    assert.equal(invA.context.runId, 'run-identity-a');
    assert.equal(invA.context.runSignal, invA.signal);
    assert.equal(runContextOf(invA.context), runA);
    assert.equal(runIdentityOf(invA.context), runA);
    assert.equal(runStateOf(invA.context), runStateOf(runA));
    assert.equal(runStateOf(invB.context), runStateOf(runB));
    assert.notEqual(runStateOf(invA.context), runStateOf(runB.context));
    assert.notEqual(invA.signal, runA.runSignal);
    assert.notEqual(invA.signal, invA2.signal);

    // 外部 WeakMap 以稳定 Run 身份对象为键：视图解析回同一 run 键，不分裂状态。
    const callerStates = new WeakMap();
    callerStates.set(runIdentityOf(invA.context), 'state-a');
    assert.equal(callerStates.get(runA), 'state-a');

    invA.abort(Object.assign(new Error('synthetic-invocation-abort'), { code: 'SYNTHETIC_INVOCATION_ABORT' }));
    assert.equal(invA.signal.aborted, true);
    assert.equal(invA.context.runSignal.aborted, true);
    assert.equal(invA2.signal.aborted, false);
    assert.equal(runA.runSignal.aborted, false);
    assert.equal(runB.runSignal.aborted, false);
    assert.equal(invB.signal.aborted, false);
    invA.dispose(); // 幂等
    assert.equal(invA.signal.aborted, true);

    runA.abort(Object.assign(new Error('synthetic-run-abort'), { code: 'SYNTHETIC_RUN_ABORT' }));
    assert.equal(runA.runSignal.aborted, true);
    assert.equal(invA2.signal.aborted, true);
    assert.equal(invA2.context.runSignal.aborted, true);
    assert.equal(runB.runSignal.aborted, false);
    assert.equal(invB.signal.aborted, false);

    runA.modelCall({ call: 1, round: 1, model: 'mock-model', usage: { prompt_tokens: 1, completion_tokens: 1 }, ok: false, error: new Error('synthetic') });
    runA.toolCall({ tool: 'echo', call: 1, round: 1, ok: false, error: new Error('synthetic') });
    const recordA = runA.finish('error', { error: { code: 'SYNTHETIC_RUN_ERROR' } });
    assert.equal(recordA.status, 'error');
    assert.equal(runStateOf(runA).errorCode, 'SYNTHETIC_RUN_ERROR');
    assert.equal(runStateOf(runB).errorCode, null);
    assert.equal(runA.finish('ok'), null); // 终态不可覆盖
    assert.equal(runStateOf(runA).errorCode, 'SYNTHETIC_RUN_ERROR');
    assert.throws(() => runA.invoke(), error => error.code === 'RUN_FINISHED');

    runB.toolCall({ tool: 'echo', call: 1, round: 1, ok: true });
    const recordB = runB.finish('ok');
    assert.equal(recordB.status, 'ok');
    assert.equal(runStateOf(runB).errorCode, null);
    assert.equal(runStateOf(runB).finished, true);
    assert.notEqual(runStateOf(runA), runStateOf(runB));
    assert.equal(invB.signal.aborted, true); // runB.finish 清理其 invocation

    await rt.close();
    const recordsA = await rt.trace.readRuns({ runId: 'run-identity-a' });
    const recordsB = await rt.trace.readRuns({ runId: 'run-identity-b' });
    assert.equal(recordsA.length, 1);
    assert.equal(recordsB.length, 1);
    assert.equal(recordsA[0].status, 'error');
    assert.equal(recordsB[0].status, 'ok');
    assert.equal(recordsA[0].spans.some(span => span.stage === 'LLM' && span.ok === false), true);
    assert.equal(recordsB[0].spans.some(span => span.stage === 'Tool' && span.ok === true), true);
  });

  console.log(JSON.stringify({ status: 'PASS', checks, suite: 'runtime-contract-unit' }));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

// Runtime Context — 公共契约。
// 来源类型：公开独立实现（组合公开端口；Invocation 视图复用 context-identity.js）。
//
// 生命周期分层：
//   Runtime  级：config / paths / credentials / logger / trace / clock / runtimeSignal。
//               由 createRuntimeContext(options) 创建，close() 后不可再创建 Run。
//   Session  级：调用方传入的不透明对象（session），本模块不实现 Session 状态机，
//               只把同一引用挂到同一 Session 的各个 Run 上；Session 生命周期归调用方。
//   Run      级：createRun() 返回稳定根对象（runId + 独立 runSignal + Trace run + runState）；
//               同一 Run 下的 Run 级状态通过 runStateOf(ctx) 取得，键是稳定根对象。
//   Invocation 级：run.invoke() 基于 context-identity 的 createInvocationContext 派生视图：
//               runContextOf(view) 解析回同一个 Run 根（身份不分裂），runSignal 为调用级
//               独立信号，invoke().abort()/dispose() 只影响该调用，不影响兄弟调用或 Run。
//
// 边界：本模块不创建 Provider、不执行模型/工具、不实现完整 Session 状态机；
//       Mock Provider 等仅由测试夹具提供，不宣称为正式运行时功能。
import { randomUUID } from 'node:crypto';
import { createConfigPort } from './config-port.js';
import { createPathPort } from './path-port.js';
import { createCredentialPort } from './credential-port.js';
import { createTracePort, normalizeRunStatus } from './trace-port.js';
import { createLoggerPort } from './logger-port.js';
import { createInvocationContext, runContextOf } from './context-identity.js';

export class RuntimeContextError extends Error {
  constructor(code = 'RUNTIME_INVALID_ARGUMENT', field = null) {
    super(field ? `${code}:${field}` : code);
    this.name = 'RuntimeContextError';
    this.code = code;
    this.field = field;
  }

  toJSON() {
    return { name: this.name, code: this.code, field: this.field };
  }
}

const SLUG_RE = /^[\w./:-]{1,64}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const ERROR_CODE_RE = /^[A-Z0-9_]{1,40}$/;

// Run 级状态：键是稳定 Run 根对象（Invocation 视图经 runContextOf 解析后使用同一键）。
const RUN_STATES = new WeakMap();

/** 返回任意 Run/Invocation 上下文对应的稳定 Run 身份对象；非 Run 输入原样返回。 */
export function runIdentityOf(value) {
  return runContextOf(value);
}

/** 读取 Run 级状态；传入 Invocation 视图时解析到同一 Run 状态，不同 Run 互不共享。 */
export function runStateOf(value) {
  const root = runContextOf(value);
  if (!root || typeof root !== 'object') return null;
  return RUN_STATES.get(root) || null;
}

function validateSignal(signal, field) {
  if (signal === undefined || signal === null) return null;
  if (typeof signal !== 'object' || typeof signal.addEventListener !== 'function'
    || typeof signal.removeEventListener !== 'function' || !('aborted' in signal)) {
    throw new RuntimeContextError('RUNTIME_INVALID_ARGUMENT', field);
  }
  return signal;
}

function codeError(code) {
  return Object.assign(new Error(code), { code });
}

function validatePort(port, methods, field) {
  if (!port || typeof port !== 'object') throw new RuntimeContextError('RUNTIME_INVALID_ARGUMENT', field);
  for (const method of methods) {
    if (typeof port[method] !== 'function') throw new RuntimeContextError('RUNTIME_INVALID_ARGUMENT', `${field}.${method}`);
  }
  return port;
}

/**
 * 创建 Runtime 级组合入口。
 * @param {{
 *   config?: object, env?: object, dataDir?: string, logDir?: string, cwd?: string,
 *   apiKey?: string|null, credentialEnvVar?: string,
 *   clock?: () => number, signal?: AbortSignal, instanceId?: string,
 *   configPort?: object, pathPort?: object, credentialPort?: object,
 *   tracePort?: object, loggerPort?: object,
 *   ensureDirectories?: boolean
 * }} [options]
 */
export function createRuntimeContext(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new RuntimeContextError('RUNTIME_INVALID_ARGUMENT', 'options');
  }
  const clock = options.clock === undefined ? () => Date.now() : options.clock;
  if (typeof clock !== 'function') throw new RuntimeContextError('RUNTIME_INVALID_ARGUMENT', 'clock');
  const env = options.env === undefined ? process.env : options.env;
  if (env === null || typeof env !== 'object') throw new RuntimeContextError('RUNTIME_INVALID_ARGUMENT', 'env');
  const instanceId = options.instanceId === undefined ? `runtime-${randomUUID().slice(0, 8)}` : options.instanceId;
  if (typeof instanceId !== 'string' || !SLUG_RE.test(instanceId)) {
    throw new RuntimeContextError('RUNTIME_INVALID_ARGUMENT', 'instanceId');
  }

  let configPort;
  if (options.configPort !== undefined) {
    configPort = validatePort(options.configPort, ['get', 'snapshot'], 'configPort');
  } else {
    if (options.config !== undefined && (options.config === null || typeof options.config !== 'object' || Array.isArray(options.config))) {
      throw new RuntimeContextError('RUNTIME_INVALID_ARGUMENT', 'config');
    }
    const configInput = { ...(options.config || {}) };
    if (options.dataDir !== undefined) configInput.dataDir = options.dataDir;
    if (options.logDir !== undefined) configInput.logDir = options.logDir;
    configPort = createConfigPort({ config: configInput, env });
  }

  let pathPort;
  if (options.pathPort !== undefined) {
    validatePort(options.pathPort, [], 'pathPort');
    if (typeof options.pathPort.root !== 'string' || typeof options.pathPort.logs !== 'string' || typeof options.pathPort.traces !== 'string') {
      throw new RuntimeContextError('RUNTIME_INVALID_ARGUMENT', 'pathPort');
    }
    pathPort = options.pathPort;
  } else {
    pathPort = createPathPort({
      dataDir: options.dataDir !== undefined ? options.dataDir : configPort.get('dataDir'),
      logDir: options.logDir !== undefined ? options.logDir : configPort.get('logDir'),
      cwd: options.cwd
    });
  }
  if (options.ensureDirectories !== false && typeof pathPort.ensure === 'function') {
    pathPort.ensure();
  }

  let loggerPort;
  if (options.loggerPort !== undefined) {
    loggerPort = validatePort(options.loggerPort, ['debug', 'info', 'warn', 'error', 'recent'], 'loggerPort');
  } else {
    loggerPort = createLoggerPort({
      directory: pathPort.logs,
      level: configPort.get('logLevel'),
      mirrorConsole: configPort.get('logToConsole') === true,
      now: clock
    });
  }

  let credentialPort;
  if (options.credentialPort !== undefined) {
    credentialPort = validatePort(options.credentialPort, ['resolve', 'describe'], 'credentialPort');
  } else {
    let providerId = 'default';
    if (configPort.get('provider') === 'mock') providerId = 'mock';
    else if (configPort.get('provider') === 'openai-compatible') providerId = 'model';
    credentialPort = createCredentialPort({
      apiKey: options.apiKey,
      envVar: options.credentialEnvVar,
      env,
      providerId,
      baseUrl: configPort.get('baseUrl'),
      onSecret: secret => { if (typeof loggerPort.addSecret === 'function') loggerPort.addSecret(secret); }
    });
  }

  let tracePort;
  if (options.tracePort !== undefined) {
    tracePort = validatePort(options.tracePort, ['begin', 'readRuns', 'close'], 'tracePort');
  } else {
    tracePort = createTracePort({
      directory: pathPort.traces,
      enabled: configPort.get('trace.enabled'),
      sampleRate: configPort.get('trace.sampleRate'),
      maxSpans: configPort.get('trace.maxSpans'),
      failOpen: configPort.get('trace.failOpen'),
      logger: loggerPort,
      now: clock
    });
  }

  const runtimeController = new AbortController();
  const externalSignal = validateSignal(options.signal, 'signal');
  const runtimeSignal = externalSignal
    ? AbortSignal.any([externalSignal, runtimeController.signal])
    : runtimeController.signal;
  const activeRuns = new Set();
  let closed = false;
  let closePromise = null;

  function createRun(runOptions = {}) {
    if (closed) throw new RuntimeContextError('RUNTIME_CLOSED');
    if (runtimeSignal.aborted) throw new RuntimeContextError('RUNTIME_ABORTED');
    if (!runOptions || typeof runOptions !== 'object' || Array.isArray(runOptions)) {
      throw new RuntimeContextError('RUNTIME_INVALID_ARGUMENT', 'run');
    }
    const runId = runOptions.runId === undefined ? `run-${randomUUID()}` : runOptions.runId;
    if (typeof runId !== 'string' || !SLUG_RE.test(runId)) throw new RuntimeContextError('RUN_ID_INVALID');
    let session = null;
    if (runOptions.session !== undefined && runOptions.session !== null) {
      if (typeof runOptions.session !== 'object') throw new RuntimeContextError('RUNTIME_INVALID_ARGUMENT', 'session');
      session = runOptions.session;
    }
    const sessionId = runOptions.sessionId !== undefined
      ? runOptions.sessionId
      : (session && session.id !== undefined ? session.id : null);
    if (sessionId !== null && (typeof sessionId !== 'string' || !SLUG_RE.test(sessionId))) {
      throw new RuntimeContextError('SESSION_ID_INVALID');
    }
    const model = runOptions.model === undefined ? configPort.get('model') : runOptions.model;
    if (typeof model !== 'string' || !model.trim() || model.length > 160 || CONTROL.test(model)) {
      throw new RuntimeContextError('RUNTIME_INVALID_ARGUMENT', 'model');
    }
    const externalRunSignal = validateSignal(runOptions.signal, 'run.signal');
    const runController = new AbortController();
    const runSignal = externalRunSignal
      ? AbortSignal.any([runtimeSignal, runController.signal, externalRunSignal])
      : AbortSignal.any([runtimeSignal, runController.signal]);
    const startedAt = clock();
    const traceRun = tracePort.begin({ runId, sessionId, model, startedAt });

    const state = {
      runId,
      sessionId,
      session,
      model,
      startedAt,
      run: null,
      controller: runController,
      signal: runSignal,
      trace: traceRun,
      invocations: new Set(),
      invocationCount: 0,
      finished: false,
      errorCode: null
    };

    function invoke(invokeOptions = {}) {
      if (state.finished) throw new RuntimeContextError('RUN_FINISHED');
      if (!invokeOptions || typeof invokeOptions !== 'object' || Array.isArray(invokeOptions)) {
        throw new RuntimeContextError('RUNTIME_INVALID_ARGUMENT', 'invocation');
      }
      const invocationId = invokeOptions.invocationId === undefined
        ? `inv-${state.invocationCount + 1}`
        : invokeOptions.invocationId;
      if (typeof invocationId !== 'string' || !SLUG_RE.test(invocationId)) {
        throw new RuntimeContextError('INVOCATION_ID_INVALID');
      }
      const externalInvocationSignal = validateSignal(invokeOptions.signal, 'invocation.signal');
      const timeoutMs = invokeOptions.timeoutMs;
      if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600000)) {
        throw new RuntimeContextError('RUNTIME_INVALID_ARGUMENT', 'invocation.timeoutMs');
      }
      state.invocationCount += 1;

      const controller = new AbortController();
      const sources = [runSignal, controller.signal];
      if (externalInvocationSignal) sources.push(externalInvocationSignal);
      const localSignal = AbortSignal.any(sources);
    let timer = null;
    let disposed = false;
      const release = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        state.invocations.delete(handle);
      };
      const abort = reason => {
        release();
        if (!controller.signal.aborted) controller.abort(reason);
      };
      // Call-scoped controls are overlaid on the Invocation context view so
      // `invocation.context.abort()` can never accidentally abort the Run.
      const view = createInvocationContext(run, localSignal, {
        abort,
        cancel: abort,
        finish() {
          throw new RuntimeContextError('INVOCATION_CANNOT_FINISH_RUN');
        }
      });
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          abort(codeError('INVOCATION_TIMEOUT'));
        }, timeoutMs);
        timer.unref?.();
      }
      const handle = {};
      Object.defineProperties(handle, {
        id: { value: invocationId, enumerable: true },
        runId: { value: runId, enumerable: true },
        context: { value: view, enumerable: true },
        signal: { value: localSignal, enumerable: true },
        aborted: { get: () => localSignal.aborted, enumerable: true },
        abort: { value: abort },
        dispose: {
          value() {
            if (disposed) return;
            disposed = true;
            abort(codeError('INVOCATION_DISPOSED'));
          }
        }
      });
      const frozen = Object.freeze(handle);
      state.invocations.add(frozen);
      return frozen;
    }

    function finish(status = 'ok', finishOptions = {}) {
      if (state.finished) return null;
      state.finished = true;
      for (const invocation of [...state.invocations]) {
        try { invocation.dispose(); } catch { /* 清理不掩盖终态 */ }
      }
      state.invocations.clear();
      const normalized = normalizeRunStatus(status);
      if (normalized === 'error') {
        const errorCode = finishOptions?.error?.code ?? finishOptions?.errorCode ?? null;
        state.errorCode = typeof errorCode === 'string' && ERROR_CODE_RE.test(errorCode) ? errorCode : 'operation-failed';
      } else {
        state.errorCode = null;
      }
      activeRuns.delete(state);
      return traceRun.finish(normalized);
    }

    function abortRun(reason) {
      if (!runController.signal.aborted) runController.abort(reason);
    }

    const run = {};
    Object.defineProperties(run, {
      kind: { value: 'run', enumerable: true },
      runId: { value: runId, enumerable: true },
      sessionId: { value: sessionId, enumerable: true },
      // configurable 以便 context-identity 的 Invocation Proxy 覆盖 runSignal（见该模块契约）。
      runSignal: { get: () => runSignal, enumerable: true, configurable: true },
      config: { value: configPort },
      paths: { value: pathPort },
      credentials: { value: credentialPort },
      logger: { value: loggerPort },
      trace: { value: tracePort },
      clock: { value: clock },
      session: { value: session },
      model: { value: model },
      invoke: { value: invoke },
      abort: { value: abortRun, configurable: true },
      abortRun: { value: abortRun },
      cancel: {
        value(reason) {
          abortRun(reason);
          return finish('cancelled');
        },
        configurable: true
      },
      finish: { value: finish, configurable: true },
      span: { value: (stage, meta) => traceRun.span(stage, meta) },
      modelCall: { value: meta => traceRun.modelCall(meta) },
      toolCall: { value: meta => traceRun.toolCall(meta) }
    });
    state.run = run;
    RUN_STATES.set(run, state);
    activeRuns.add(state);
    return run;
  }

  function close() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      closed = true;
      const errors = [];
      if (!runtimeController.signal.aborted) runtimeController.abort(codeError('RUNTIME_CLOSED'));
      for (const state of [...activeRuns]) {
        try { state.run.finish('cancelled'); } catch (error) { errors.push(error); }
      }
      let traceStats = null;
      try { traceStats = await tracePort.close(); } catch (error) { errors.push(error); }
      try {
        if (typeof loggerPort.flush === 'function') loggerPort.flush();
      } catch (error) { errors.push(error); }
      if (errors.length) throw errors[0];
      return { ok: true, trace: traceStats };
    })();
    return closePromise;
  }

  const runtime = {
    kind: 'runtime',
    instanceId,
    config: configPort,
    paths: pathPort,
    credentials: credentialPort,
    logger: loggerPort,
    trace: tracePort,
    clock,
    get signal() { return runtimeSignal; },
    get closed() { return closed; },
    abort(reason) {
      if (!runtimeController.signal.aborted) runtimeController.abort(reason);
    },
    createRun,
    close,
    runStateOf
  };
  return Object.freeze(runtime);
}

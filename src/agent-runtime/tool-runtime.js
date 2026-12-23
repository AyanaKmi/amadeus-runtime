// MA-09-E3：Agent 运行时显式工具运行时（最小封装）。
// 只接收调用方显式传入的工具定义与 run 函数；不读取全局 Registry、配置、环境变量，
// 不自动发现/注册任何工具。执行批次完全复用 MA-07 的 tool-executor / policy core。
import { createToolExecutor, clampToolResult } from '../bot/chat/tool-executor.js';
import { validateToolExecutionDeclaration } from '../bot/chat/tool-policy-core.js';
import { tagToolInvocationResult, getToolInvocationFacts } from '../bot/chat/tool-invocation-facts.js';
import { parseToolArgs, fitToolArgs } from '../bot/chat/tool-args.js';
import {
  normalizeProtocolToolCalls,
  buildToolResultMessage,
  sanitizeToolName
} from './message-protocol.js';

/**
 * @typedef {Object} ToolCall
 * @property {string} id Canonical unique call id within an assistant batch.
 * @property {'function'} type
 * @property {{ name: string, arguments: string }} function
 */

/**
 * @typedef {Object} ToolDefinition
 * @property {string} id
 * @property {string} [name]
 * @property {string} [description]
 * @property {object} [parameters]
 * @property {{ effect?: string, parallel?: boolean, dedupe?: boolean, retryEffect?: string }} [execution]
 * @property {(args: object, context: { signal: AbortSignal|null, callId: string, toolName: string }) => unknown|Promise<unknown>} run
 */

/**
 * @typedef {Object} ToolFact
 * @property {string} callId
 * @property {string} name
 * @property {'ok'|'error'|'rejected'|'cancelled'|'timeout'|'not-started'|'deduped'} status
 * @property {boolean} ok
 * @property {'read'|'write'} effect
 * @property {boolean|undefined} started
 * @property {boolean} deduped
 * @property {boolean} cancelled
 * @property {boolean} timedOut
 * @property {boolean} notStarted
 * @property {number} execMs
 * @property {string} [reason]
 * @property {boolean} [truncated]
 */

/**
 * @typedef {Object} ToolBatchResult
 * @property {Array<{ role: 'tool', tool_call_id: string, content: string, name: string }>} messages
 * @property {ToolFact[]} facts
 */

const TOOL_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_PARAMETERS = Object.freeze({ type: 'object', properties: {} });

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeDefinitions(input) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new TypeError('tools 必须是数组');
  const ids = new Set();
  const definitions = [];
  const byId = new Map();
  for (const def of input) {
    if (!isPlainObject(def)) throw new TypeError('每个工具定义必须是普通对象');
    const rawId = def.id ?? def.name;
    if (typeof rawId !== 'string' || !TOOL_ID_PATTERN.test(rawId)) {
      throw new TypeError('工具 id 必须匹配 /^[A-Za-z0-9_-]{1,64}$/');
    }
    const id = rawId;
    if (ids.has(id)) throw new TypeError(`工具 id 重复：${id}`);
    ids.add(id);

    if (typeof def.run !== 'function') throw new TypeError(`工具 ${id} 必须提供 run 函数`);
    if (def.description !== undefined && typeof def.description !== 'string') {
      throw new TypeError(`工具 ${id} 的 description 必须是字符串`);
    }
    let parameters;
    if (def.parameters === undefined) {
      parameters = { ...DEFAULT_PARAMETERS, properties: {} };
    } else {
      if (!isPlainObject(def.parameters)) throw new TypeError(`工具 ${id} 的 parameters 必须是普通对象`);
      parameters = cloneJson(def.parameters);
    }
    let execution;
    if (def.execution !== undefined) {
      validateToolExecutionDeclaration(def.execution, id);
      execution = { ...def.execution };
    }
    const normalized = {
      id,
      description: def.description ?? '',
      parameters,
      ...(execution !== undefined ? { execution } : {}),
      run: def.run
    };
    definitions.push(normalized);
    byId.set(id, { definition: normalized, run: def.run });
  }
  return { definitions, byId };
}

function errorResult(content, reason, metaByResult) {
  const result = { content, isError: true };
  tagToolInvocationResult(result, false);
  metaByResult.set(result, { status: 'rejected', started: false, reason });
  return result;
}

/**
 * @param {{
 *   tools?: ToolDefinition[],
 *   maxParallel?: number,
 *   timeoutMs?: number,
 *   maxResultChars?: number
 * }} [options]
 */
export function createAgentToolRuntime({
  tools = [],
  maxParallel = 4,
  timeoutMs = 0,
  maxResultChars = 8000
} = {}) {
  const { definitions, byId } = normalizeDefinitions(tools);
  const executor = createToolExecutor({ definitions, maxParallel, timeoutMs });
  const names = definitions.map((def) => def.id);
  const wireTools = definitions.map((def) => ({
    type: 'function',
    function: {
      name: def.id,
      description: def.description,
      parameters: cloneJson(def.parameters)
    }
  }));

  const metaByResult = new WeakMap();

  const runToolCall = async (call, index, ctx = {}) => {
    const name = String(call?.function?.name ?? '');
    const notify = typeof ctx.notify === 'function' ? ctx.notify : null;
    const emitEvent = (event) => {
      if (!notify) return;
      try { notify({ ...event, callId: call.id, name }); } catch { /* observers never break tool execution */ }
    };
    const entry = byId.get(name);
    if (!entry) {
      return errorResult(
        `错误：未知工具或未授权：${sanitizeToolName(name)}`,
        'unknown-tool',
        metaByResult
      );
    }
    let args = null;
    try {
      const parsed = parseToolArgs(call.function.arguments);
      args = fitToolArgs(parsed.value, entry.definition.parameters);
    } catch {
      args = null;
    }
    if (!args) return errorResult('错误：工具参数无效', 'invalid-args', metaByResult);

    emitEvent({ type: 'tool-start', args });
    // 不捕获 handler 异常：交给执行器记录 failure/cancellation。
    const returned = await entry.run(args, {
      signal: ctx.signal ?? null,
      callId: call.id,
      toolName: name
    });

    let result;
    if (typeof returned === 'string') {
      result = { content: returned, isError: false };
    } else if (returned && typeof returned === 'object') {
      const content = typeof returned.content === 'string'
        ? returned.content
        : (returned.content == null ? '' : JSON.stringify(returned.content));
      result = { content, isError: returned.isError === true };
    } else {
      result = { content: String(returned ?? ''), isError: false };
    }
    tagToolInvocationResult(result, true);
    metaByResult.set(result, {
      status: result.isError ? 'error' : 'ok',
      started: true,
      reason: result.isError ? 'tool-error' : undefined
    });
    return result;
  };

  /**
   * @param {ToolCall[]} [calls]
   * @param {{
   *   signal?: AbortSignal|null,
   *   timeoutMs?: number,
   *   maxParallel?: number,
   *   maxResultChars?: number,
   *   maxCalls?: number
   * }} [options]
   * @returns {Promise<ToolBatchResult>}
   */
  async function executeBatch(calls = [], {
    signal = null,
    timeoutMs: callTimeoutMs = undefined,
    maxParallel: callMaxParallel = undefined,
    maxResultChars: callMaxResultChars = undefined,
    maxCalls = Infinity,
    onEvent = null
  } = {}) {
    const list = Array.isArray(calls) ? calls : [];
    const callLimit = Number.isInteger(maxCalls) && maxCalls >= 0 ? maxCalls : Infinity;
    const normalizedCalls = normalizeProtocolToolCalls(list);
    const notify = typeof onEvent === 'function' ? onEvent : null;

    const allowedCalls = normalizedCalls.slice(0, callLimit);
    let allowedResults = [];
    if (allowedCalls.length > 0) {
      const executeOptions = { signal };
      if (callTimeoutMs !== undefined) executeOptions.timeoutMs = callTimeoutMs;
      if (callMaxParallel !== undefined) executeOptions.maxParallel = callMaxParallel;
      allowedResults = await executor.execute(
        allowedCalls,
        (call, index, options = {}) => runToolCall(call, index, { signal: options.signal, notify }),
        executeOptions
      );
    }

    const effectiveMaxCharsRaw = callMaxResultChars !== undefined ? callMaxResultChars : maxResultChars;
    const effectiveMaxChars = Number(effectiveMaxCharsRaw) > 0 ? Number(effectiveMaxCharsRaw) : 0;
    const messages = [];
    const facts = [];

    for (let index = 0; index < normalizedCalls.length; index += 1) {
      const call = normalizedCalls[index];
      const overLimit = index >= callLimit;
      const result = overLimit ? null : allowedResults[index];
      const value = result?.value ?? (overLimit ? { content: '错误：工具调用次数超过限制', isError: true } : {});
      const meta = result?.value && typeof result.value === 'object'
        ? metaByResult.get(result.value)
        : undefined;
      const invocationFacts = result?.value && typeof result.value === 'object'
        ? getToolInvocationFacts(result.value)
        : null;

      let status;
      let reason;
      let started;
      if (overLimit) {
        status = 'rejected';
        reason = 'limit-exceeded';
        started = false;
      } else if (result?.cancelled) {
        status = 'cancelled';
        reason = 'cancelled';
      } else if (result?.timedOut) {
        status = 'timeout';
        reason = 'timeout';
      } else if (result?.notStarted) {
        status = 'not-started';
        reason = 'not-started';
      } else if (result?.deduped) {
        status = 'deduped';
        reason = meta?.reason || 'deduped';
      } else if (meta?.status) {
        status = meta.status;
        reason = meta.reason;
      } else if (result?.error !== undefined) {
        status = 'error';
        reason = 'execution-failed';
      } else {
        status = value.isError === true ? 'error' : 'ok';
      }

      if (!overLimit) {
        if (meta && typeof meta.started === 'boolean') started = meta.started;
        else if (invocationFacts && typeof invocationFacts.started === 'boolean') started = invocationFacts.started;
        else started = result?.started === true;
        if (status === 'cancelled' || status === 'timeout') {
          started = result?.started === true || started === true;
        }
      }

      const cancelled = !overLimit && result?.cancelled === true;
      const timedOut = !overLimit && result?.timedOut === true;
      const notStarted = !overLimit && result?.notStarted === true;
      const deduped = !overLimit && result?.deduped === true;
      const ok = (status === 'ok' || status === 'deduped')
        && value.isError !== true
        && !cancelled && !timedOut && !notStarted;
      const rawEffect = overLimit ? executor.toolEffect(call.function.name) : result?.effect;
      const effect = rawEffect === 'read' ? 'read' : 'write';
      const execMs = !overLimit && typeof result?.execMs === 'number' && result.execMs >= 0
        ? result.execMs
        : 0;

      const rawContent = String(value?.content ?? '');
      const clamped = effectiveMaxChars > 0
        ? clampToolResult(rawContent, { maxChars: effectiveMaxChars })
        : { content: rawContent, truncated: false };

      messages.push(buildToolResultMessage({
        toolCallId: call.id,
        name: call.function.name,
        content: clamped.content
      }));

      const fact = {
        callId: call.id,
        name: call.function.name,
        status,
        ok,
        effect,
        started,
        deduped,
        cancelled,
        timedOut,
        notStarted,
        execMs,
        ...(typeof reason === 'string' && reason ? { reason } : {}),
        ...(clamped.truncated ? { truncated: true } : {})
      };
      facts.push(fact);
    }

    return { messages, facts };
  }

  return {
    wireTools,
    wireDefinitions: wireTools,
    names,
    hasTool: (name) => typeof name === 'string' && byId.has(name),
    executeBatch
  };
}

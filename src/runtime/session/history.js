// Session 历史消息存储。
// 来源类型：公开独立实现（仅本目录错误类型；不持久化、不依赖私有仓库）。
//
// 角色与规范字段（与 Phase 03 CONTRACTS 第 2.3 节一致）：
//   user:      { role:'user', content, name?, metadata? }
//   assistant: { role:'assistant', content, toolCalls?: [{ id, name, arguments }] }
//   tool:      { role:'tool', toolCallId, name?, content }
//   system:    { role:'system', content, internal?: true }
//
// 约束：
//   · 写入即校验并按 JSON 值深拷贝，调用方后续修改输入/输出不会影响已存历史；
//   · tool 消息必须引用当前未完成的 assistant toolCall，名称（若提供）必须匹配；
//     assistant 的工具调用未全部回填前，不允许追加任何非 tool 消息，保证配对不被拆散；
//   · toolCall id 在单个 Session 历史内唯一；
//   · getHistory/read 的 limit 有界（默认 50、上限 500），只从最旧处按完整分组裁剪：
//     assistant(toolCalls) + 紧随其后的 tool 结果为不可拆分的一组；若最新的组本身
//     超过 limit，则返回空数组而不是拆散配对；
//   · internal:true 的 system 消息默认不进入面向模型的读取结果（includeInternal 可读）。
import { SessionError } from './errors.js';

export const HISTORY_ROLES = Object.freeze(['user', 'assistant', 'tool', 'system']);
export const DEFAULT_HISTORY_LIMIT = 50;
export const MAX_HISTORY_LIMIT = 500;
export const DEFAULT_MAX_HISTORY_MESSAGES = 10000;
export const MAX_CONTENT_CHARS = 1000000;

const MAX_NAME_CHARS = 128;
const MAX_TOOL_ID_CHARS = 128;
const MAX_TOOL_CALLS = 64;
const MAX_JSON_DEPTH = 16;
const CONTROL = /[\u0000-\u001f\u007f]/;

const ALLOWED_FIELDS = Object.freeze({
  user: new Set(['role', 'content', 'name', 'metadata']),
  assistant: new Set(['role', 'content', 'toolCalls']),
  tool: new Set(['role', 'content', 'toolCallId', 'name']),
  system: new Set(['role', 'content', 'internal'])
});

function historyError(code, field) {
  return new SessionError(code, field === undefined ? {} : { field });
}

export function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneJson(value, field, depth = 0) {
  if (depth > MAX_JSON_DEPTH) throw historyError('SESSION_HISTORY_INVALID_VALUE', field);
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') {
    if (!Number.isFinite(value)) throw historyError('SESSION_HISTORY_INVALID_VALUE', field);
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => cloneJson(item, `${field}[${index}]`, depth + 1));
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value)) {
      if (key.length > 256) throw historyError('SESSION_HISTORY_INVALID_VALUE', field);
      const child = cloneJson(value[key], `${field}.${key}`, depth + 1);
      // defineProperty 避免 __proto__ 等键触发原型污染。
      Object.defineProperty(out, key, { value: child, enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  throw historyError('SESSION_HISTORY_INVALID_VALUE', field);
}

/** 把 JSON 风格的值深拷贝为普通对象/数组；非法值抛出 SessionError。 */
export function cloneJsonValue(value, field = 'value') {
  return cloneJson(value, field);
}

function readName(value, field) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_NAME_CHARS || CONTROL.test(value)) {
    throw historyError('SESSION_HISTORY_INVALID_NAME', field);
  }
  return value;
}

function readToolId(value, field) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_TOOL_ID_CHARS || CONTROL.test(value)) {
    throw historyError('SESSION_HISTORY_INVALID_TOOL_CALLS', field);
  }
  return value;
}

function normalizeMessage(input) {
  if (!isPlainObject(input)) throw historyError('SESSION_HISTORY_INVALID_MESSAGE', 'message');
  const role = input.role;
  if (typeof role !== 'string' || !HISTORY_ROLES.includes(role)) {
    throw historyError('SESSION_HISTORY_INVALID_ROLE', 'role');
  }
  const allowed = ALLOWED_FIELDS[role];
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw historyError('SESSION_HISTORY_INVALID_FIELD', `message.${key}`);
  }
  if (!Object.hasOwn(input, 'content') || typeof input.content !== 'string') {
    throw historyError('SESSION_HISTORY_INVALID_CONTENT', 'content');
  }
  if (input.content.length > MAX_CONTENT_CHARS) {
    throw historyError('SESSION_HISTORY_INVALID_CONTENT', 'content');
  }

  const out = { role, content: input.content };

  if (role === 'system') {
    if (input.internal !== undefined) {
      if (typeof input.internal !== 'boolean') {
        throw historyError('SESSION_HISTORY_INVALID_FIELD', 'message.internal');
      }
      if (input.internal === true) out.internal = true;
    }
    return out;
  }

  if (role === 'user' || role === 'tool') {
    if (input.name !== undefined) out.name = readName(input.name, 'name');
  }

  if (role === 'user' && input.metadata !== undefined) {
    if (!isPlainObject(input.metadata)) {
      throw historyError('SESSION_HISTORY_INVALID_METADATA', 'metadata');
    }
    out.metadata = cloneJson(input.metadata, 'metadata');
  }

  if (role === 'assistant' && input.toolCalls !== undefined) {
    if (!Array.isArray(input.toolCalls) || input.toolCalls.length > MAX_TOOL_CALLS) {
      throw historyError('SESSION_HISTORY_INVALID_TOOL_CALLS', 'toolCalls');
    }
    const seen = new Set();
    out.toolCalls = input.toolCalls.map((call, index) => {
      const field = `toolCalls[${index}]`;
      if (!isPlainObject(call)) throw historyError('SESSION_HISTORY_INVALID_TOOL_CALLS', field);
      for (const key of Object.keys(call)) {
        if (!['id', 'name', 'arguments'].includes(key)) {
          throw historyError('SESSION_HISTORY_INVALID_TOOL_CALLS', `${field}.${key}`);
        }
      }
      const id = readToolId(call.id, `${field}.id`);
      if (typeof call.name !== 'string' || call.name.length === 0
        || call.name.length > MAX_NAME_CHARS || CONTROL.test(call.name)) {
        throw historyError('SESSION_HISTORY_INVALID_TOOL_CALLS', `${field}.name`);
      }
      if (!isPlainObject(call.arguments)) {
        throw historyError('SESSION_HISTORY_INVALID_TOOL_CALLS', `${field}.arguments`);
      }
      if (seen.has(id)) throw historyError('SESSION_HISTORY_DUPLICATE_TOOL_CALL', `${field}.id`);
      seen.add(id);
      return { id, name: call.name, arguments: cloneJson(call.arguments, `${field}.arguments`) };
    });
  }

  if (role === 'tool') {
    if (typeof input.toolCallId !== 'string' || input.toolCallId.length === 0
      || input.toolCallId.length > MAX_TOOL_ID_CHARS || CONTROL.test(input.toolCallId)) {
      throw historyError('SESSION_HISTORY_INVALID_TOOL_RESULT', 'toolCallId');
    }
    out.toolCallId = input.toolCallId;
  }

  return out;
}

function cloneMessage(message) {
  return cloneJson(message, 'message');
}

/**
 * 创建单个 Session 的历史存储。
 * @param {{ maxMessages?: number }} [options]
 */
export function createHistoryStore(options = {}) {
  const maxMessages = options.maxMessages === undefined
    ? DEFAULT_MAX_HISTORY_MESSAGES : options.maxMessages;
  if (!Number.isSafeInteger(maxMessages) || maxMessages < 1) {
    throw historyError('SESSION_INVALID_ARGUMENT', 'maxHistoryMessages');
  }

  const messages = [];
  const pending = new Map(); // toolCallId -> { name }
  const known = new Set();
  const completed = new Set();

  function append(input) {
    const message = normalizeMessage(input);
    if (messages.length >= maxMessages) throw historyError('SESSION_HISTORY_FULL', 'history');

    if (message.role === 'tool') {
      if (completed.has(message.toolCallId)) {
        throw historyError('SESSION_HISTORY_DUPLICATE_TOOL_RESULT', 'toolCallId');
      }
      const pendingCall = pending.get(message.toolCallId);
      if (!pendingCall) throw historyError('SESSION_HISTORY_UNKNOWN_TOOL_CALL', 'toolCallId');
      if (message.name !== undefined && message.name !== pendingCall.name) {
        throw historyError('SESSION_HISTORY_TOOL_NAME_MISMATCH', 'name');
      }
      pending.delete(message.toolCallId);
      completed.add(message.toolCallId);
    } else {
      if (pending.size > 0) throw historyError('SESSION_HISTORY_UNRESOLVED_TOOL_CALLS', 'toolCalls');
      if (message.role === 'assistant' && Array.isArray(message.toolCalls)) {
        const ids = message.toolCalls.map(call => call.id);
        for (const id of ids) {
          if (known.has(id)) throw historyError('SESSION_HISTORY_DUPLICATE_TOOL_CALL', 'toolCalls');
        }
        for (const call of message.toolCalls) {
          known.add(call.id);
          pending.set(call.id, { name: call.name });
        }
      }
    }

    messages.push(message);
    return cloneMessage(message);
  }

  function read(readOptions = {}) {
    if (!readOptions || typeof readOptions !== 'object' || Array.isArray(readOptions)) {
      throw historyError('SESSION_HISTORY_INVALID_ARGUMENT', 'options');
    }
    const limit = readOptions.limit === undefined ? DEFAULT_HISTORY_LIMIT : readOptions.limit;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_HISTORY_LIMIT) {
      throw historyError('SESSION_HISTORY_INVALID_LIMIT', 'limit');
    }
    const includeInternal = readOptions.includeInternal === undefined ? false : readOptions.includeInternal;
    if (typeof includeInternal !== 'boolean') {
      throw historyError('SESSION_HISTORY_INVALID_ARGUMENT', 'includeInternal');
    }

    const visible = messages.filter(message => includeInternal
      || !(message.role === 'system' && message.internal === true));

    // 分组：assistant(toolCalls) 与其后连续的 tool 结果为一组，其余消息各自成组。
    const groups = [];
    let index = 0;
    while (index < visible.length) {
      const message = visible[index];
      if (message.role === 'assistant' && Array.isArray(message.toolCalls) && message.toolCalls.length > 0) {
        const group = [message];
        index += 1;
        while (index < visible.length && visible[index].role === 'tool') {
          group.push(visible[index]);
          index += 1;
        }
        groups.push(group);
      } else {
        groups.push([message]);
        index += 1;
      }
    }

    const picked = [];
    let count = 0;
    for (let groupIndex = groups.length - 1; groupIndex >= 0; groupIndex -= 1) {
      const group = groups[groupIndex];
      if (count + group.length > limit) break;
      picked.unshift(group);
      count += group.length;
    }

    const out = [];
    for (const group of picked) {
      for (const message of group) out.push(cloneMessage(message));
    }
    return out;
  }

  return Object.freeze({
    get size() { return messages.length; },
    append,
    read,
    hasPendingToolCalls() { return pending.size > 0; }
  });
}

/** 把规范历史消息投影为 Gateway/Prompt 可直接消费的最小结构（去掉 metadata/internal）。 */
export function toPromptMessages(messages) {
  if (!Array.isArray(messages)) throw historyError('SESSION_HISTORY_INVALID_ARGUMENT', 'messages');
  return messages.map(message => {
    const out = { role: message.role, content: message.content };
    if (message.name !== undefined) out.name = message.name;
    if (message.role === 'assistant' && Array.isArray(message.toolCalls)) {
      out.toolCalls = cloneJson(message.toolCalls, 'toolCalls');
    }
    if (message.role === 'tool') out.toolCallId = message.toolCallId;
    return out;
  });
}

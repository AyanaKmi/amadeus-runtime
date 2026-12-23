// Three real, executable example tools (plus two small extras) that use only
// synthetic in-memory data. No files, network, platform APIs, or system commands.
//
// calculate          PURE              restricted arithmetic, no eval/Function
// search_documents   READ_ONLY         fixed synthetic document collection
// create_task        NON_IDEMPOTENT_WRITE  isolated in-memory store (NOT a Task Bridge)
// query_task         READ_ONLY         read the isolated example store
// get_current_time   PURE              injected clock, no real platform
import { ToolError } from './errors.js';
import { TOOL_SIDE_EFFECT } from './policy.js';
import { isPlainObject, deepFreeze } from './util.js';

export const DEFAULT_EXAMPLE_DOCUMENTS = Object.freeze([
  Object.freeze({
    id: 'doc-1',
    title: 'Runtime Tool Registry',
    content: 'A trusted tool definition can be projected to the model, but registration is not authorization. Execution still requires the policy port.',
    tags: Object.freeze(['registry', 'trust', 'policy'])
  }),
  Object.freeze({
    id: 'doc-2',
    title: 'Cancellation Scopes',
    content: 'Each tool call runs in its own invocation. Cancelling one invocation does not cancel its run or sibling invocations.',
    tags: Object.freeze(['cancellation', 'invocation'])
  }),
  Object.freeze({
    id: 'doc-3',
    title: 'Tool Result Cache',
    content: 'Only PURE or READ_ONLY tools that explicitly opt in may cache results. Cache keys are scoped to the run, session, identity domain, tool, definition revision, and arguments.',
    tags: Object.freeze(['cache', 'scope'])
  }),
  Object.freeze({
    id: 'doc-4',
    title: 'Approval Ports',
    content: 'An approval decision is requested for each call and is bound to the call id, arguments hash, tool name, and run identity. Missing approval implementations fail closed.',
    tags: Object.freeze(['approval', 'binding'])
  }),
  Object.freeze({
    id: 'doc-5',
    title: 'Side Effect Matrix',
    content: 'Only PURE or READ_ONLY tools with retryable true can retry automatically. Non-idempotent writes, external side effects, and unknown tools never auto-retry.',
    tags: Object.freeze(['side-effect', 'retry'])
  })
]);

function copyDocuments(documents) {
  const source = documents === undefined ? DEFAULT_EXAMPLE_DOCUMENTS : documents;
  if (!Array.isArray(source)) throw new ToolError('TOOL_INVALID_ARGUMENT', 'documents must be an array');
  return deepFreeze(source.map((doc, index) => {
    if (!isPlainObject(doc) || typeof doc.id !== 'string' || !doc.id
      || typeof doc.title !== 'string' || typeof doc.content !== 'string') {
      throw new ToolError('TOOL_INVALID_ARGUMENT', `documents[${index}] is invalid`);
    }
    return {
      id: doc.id,
      title: doc.title,
      content: doc.content,
      tags: Array.isArray(doc.tags) ? doc.tags.filter((tag) => typeof tag === 'string') : []
    };
  }));
}

function calculateExpression(expression, precision) {
  const fail = (message) => new ToolError('TOOL_CALCULATION_ERROR', message);
  const tokens = [];
  let cursor = 0;
  while (cursor < expression.length) {
    const ch = expression[cursor];
    if (/\s/.test(ch)) {
      cursor += 1;
      continue;
    }
    if ((ch >= '0' && ch <= '9') || ch === '.') {
      const start = cursor;
      let dots = 0;
      while (cursor < expression.length && (
        (expression[cursor] >= '0' && expression[cursor] <= '9') || expression[cursor] === '.'
      )) {
        if (expression[cursor] === '.') dots += 1;
        if (dots > 1) throw fail('invalid number');
        cursor += 1;
      }
      const text = expression.slice(start, cursor);
      if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) throw fail('invalid number');
      const value = Number(text);
      if (!Number.isFinite(value)) throw fail('number out of range');
      tokens.push({ type: 'number', value });
      continue;
    }
    if ('+-*/%()'.includes(ch)) {
      tokens.push({ type: 'op', value: ch });
      cursor += 1;
      continue;
    }
    throw fail('unsupported token');
  }
  if (tokens.length === 0) throw fail('empty expression');

  let pos = 0;
  let depth = 0;
  let nodes = 0;
  const peek = () => tokens[pos];
  const takeOp = (...ops) => {
    const token = peek();
    if (!token || token.type !== 'op' || !ops.includes(token.value)) return null;
    pos += 1;
    return token.value;
  };
  const bumpDepth = () => {
    depth += 1;
    if (depth > 32) throw fail('expression nesting too deep');
  };

  function parseExpression() {
    let value = parseTerm();
    while (true) {
      const op = takeOp('+', '-');
      if (!op) break;
      const right = parseTerm();
      value = op === '+' ? value + right : value - right;
      if (!Number.isFinite(value)) throw fail('numeric overflow');
    }
    return value;
  }
  function parseTerm() {
    let value = parseUnary();
    while (true) {
      const op = takeOp('*', '/', '%');
      if (!op) break;
      const right = parseUnary();
      if (op === '*') {
        value *= right;
      } else if (op === '/') {
        if (right === 0) throw fail('division by zero');
        value /= right;
      } else {
        if (right === 0) throw fail('modulo by zero');
        value %= right;
      }
      if (!Number.isFinite(value)) throw fail('numeric overflow');
    }
    return value;
  }
  function parseUnary() {
    const op = takeOp('+', '-');
    if (op) {
      bumpDepth();
      const value = parseUnary();
      depth -= 1;
      return op === '-' ? -value : value;
    }
    return parsePrimary();
  }
  function parsePrimary() {
    nodes += 1;
    if (nodes > 512) throw fail('expression too complex');
    const token = peek();
    if (!token) throw fail('unexpected end of expression');
    if (token.type === 'number') {
      pos += 1;
      return token.value;
    }
    if (token.type === 'op' && token.value === '(') {
      pos += 1;
      bumpDepth();
      const value = parseExpression();
      depth -= 1;
      if (!takeOp(')')) throw fail('missing closing parenthesis');
      return value;
    }
    throw fail('unexpected token');
  }

  let result = parseExpression();
  if (pos !== tokens.length) throw fail('unexpected token');
  if (!Number.isFinite(result)) throw fail('numeric overflow');
  if (precision !== undefined) {
    try {
      result = Number(result.toFixed(precision));
    } catch {
      throw fail('cannot round result');
    }
    if (!Number.isFinite(result)) throw fail('numeric overflow');
  }
  if (Object.is(result, -0)) result = 0;
  return result;
}

function createTaskStore(now) {
  let sequence = 0;
  const tasks = new Map();
  return {
    create(input) {
      sequence += 1;
      const task = {
        id: `task-${sequence}`,
        title: input.title,
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        createdAt: new Date(now()).toISOString()
      };
      tasks.set(task.id, Object.freeze({ ...task }));
      return { ...task };
    },
    get(id) {
      const task = tasks.get(id);
      return task ? { ...task } : null;
    },
    list() {
      return [...tasks.values()].map((task) => ({ ...task }));
    },
    count() {
      return tasks.size;
    },
    clear() {
      tasks.clear();
      sequence = 0;
    }
  };
}

/**
 * Build the example tool set. Handlers share one isolated task store and one
 * call-count object so integration tests can verify handler invocations and
 * task counts without parsing prose.
 */
export function createExampleToolset(options = {}) {
  const input = options === undefined || options === null ? {} : options;
  if (!isPlainObject(input)) throw new ToolError('TOOL_INVALID_ARGUMENT', 'example toolset options must be an object');
  const now = input.now === undefined ? () => Date.now() : input.now;
  if (typeof now !== 'function') throw new ToolError('TOOL_INVALID_ARGUMENT', 'example now must be a function');
  const documents = copyDocuments(input.documents);
  const taskStore = input.taskStore && typeof input.taskStore === 'object'
    ? input.taskStore
    : createTaskStore(now);
  const handlerCalls = {
    calculate: 0,
    search_documents: 0,
    create_task: 0,
    query_task: 0,
    get_current_time: 0
  };

  const definitions = [
    {
      name: 'calculate',
      description: 'Evaluate a restricted arithmetic expression using numbers, + - * / %, and parentheses. No variables, functions, or code execution.',
      parameters: {
        type: 'object',
        properties: {
          expression: { type: 'string', minLength: 1, maxLength: 200 },
          precision: { type: 'integer', minimum: 0, maximum: 12 }
        },
        required: ['expression'],
        additionalProperties: false
      },
      sideEffect: TOOL_SIDE_EFFECT.PURE,
      parallel: true,
      retryable: true,
      handler(args) {
        handlerCalls.calculate += 1;
        const value = calculateExpression(args.expression, args.precision);
        const payload = { expression: args.expression, result: value };
        if (args.precision !== undefined) payload.precision = args.precision;
        return JSON.stringify(payload);
      }
    },
    {
      name: 'search_documents',
      description: 'Search the built-in synthetic document collection. Read-only and in-memory; no files, network, or external services.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 200 },
          limit: { type: 'integer', minimum: 1, maximum: 10 }
        },
        required: ['query'],
        additionalProperties: false
      },
      sideEffect: TOOL_SIDE_EFFECT.READ_ONLY,
      parallel: true,
      dedupe: true,
      cache: true,
      retryable: true,
      handler(args) {
        handlerCalls.search_documents += 1;
        const rawQuery = args.query;
        const terms = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
        const limit = args.limit === undefined ? 3 : args.limit;
        const matched = documents.filter((doc) => {
          if (terms.length === 0) return true;
          const haystack = `${doc.title} ${doc.content} ${doc.tags.join(' ')}`.toLowerCase();
          return terms.every((term) => haystack.includes(term));
        });
        return JSON.stringify({
          query: rawQuery,
          total: matched.length,
          results: matched.slice(0, limit).map((doc) => ({
            id: doc.id,
            title: doc.title,
            content: doc.content,
            tags: [...doc.tags]
          }))
        });
      }
    },
    {
      name: 'create_task',
      description: 'Create a task in the isolated example in-memory store. This is a NON_IDEMPOTENT_WRITE example, not a production Task Bridge.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 200 },
          notes: { type: 'string', maxLength: 1000 }
        },
        required: ['title'],
        additionalProperties: false
      },
      sideEffect: TOOL_SIDE_EFFECT.NON_IDEMPOTENT_WRITE,
      requiresApproval: true,
      handler(args) {
        handlerCalls.create_task += 1;
        const title = args.title.trim();
        if (!title) throw new ToolError('TOOL_TASK_INVALID', 'task title must not be blank');
        const task = taskStore.create({
          title,
          ...(args.notes !== undefined ? { notes: args.notes } : {})
        });
        return JSON.stringify({ task, total: taskStore.count() });
      }
    },
    {
      name: 'query_task',
      description: 'Read a task from the isolated example in-memory store by id.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 64 }
        },
        required: ['id'],
        additionalProperties: false
      },
      sideEffect: TOOL_SIDE_EFFECT.READ_ONLY,
      parallel: true,
      cache: true,
      handler(args) {
        handlerCalls.query_task += 1;
        const task = taskStore.get(args.id);
        return JSON.stringify({ found: task !== null, task, total: taskStore.count() });
      }
    },
    {
      name: 'get_current_time',
      description: 'Return the current time from the injected clock (ISO string and epoch milliseconds).',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false
      },
      sideEffect: TOOL_SIDE_EFFECT.PURE,
      parallel: true,
      handler() {
        handlerCalls.get_current_time += 1;
        const epochMs = now();
        return JSON.stringify({ iso: new Date(epochMs).toISOString(), epochMs });
      }
    }
  ];

  const toolset = {
    definitions: Object.freeze(definitions),
    documents,
    taskStore,
    handlerCalls,
    taskCount: () => taskStore.count(),
    listTasks: () => taskStore.list(),
    register(registry, registerOptions = {}) {
      if (!registry || typeof registry.register !== 'function') {
        throw new ToolError('TOOL_INVALID_ARGUMENT', 'register requires a tool registry');
      }
      const trusted = registerOptions.trusted !== false;
      const registered = [];
      for (const definition of definitions) {
        registered.push(registry.register(definition, {
          trusted,
          replace: registerOptions.replace === true
        }));
      }
      return registered;
    }
  };
  return toolset;
}

/**
 * Convenience helper: create a toolset and register its definitions. The
 * registry's own default stays untrusted; this helper is trusted fixture code
 * and registers with trusted:true unless the caller passes trusted:false.
 */
export function registerExampleTools(registry, options = {}) {
  const input = options === undefined || options === null ? {} : options;
  if (!isPlainObject(input)) throw new ToolError('TOOL_INVALID_ARGUMENT', 'register options must be an object');
  const toolset = input.toolset && typeof input.toolset === 'object'
    ? input.toolset
    : createExampleToolset({ now: input.now, documents: input.documents });
  toolset.register(registry, { trusted: input.trusted !== false, replace: input.replace === true });
  return toolset;
}

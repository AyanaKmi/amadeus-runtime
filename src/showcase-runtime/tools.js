// 公开演示版本地合成工具：纯本地计算与内存数据，不访问网络、文件或环境变量。
import { searchCorpus, SYNTHETIC_CORPUS } from './corpus.js';

const MAX_EXPRESSION_LENGTH = 200;
const MAX_NOTE_CONTENT_LENGTH = 500;

function createAbortError() {
  const error = new Error('合成工具执行已取消');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason && typeof reason === 'object') throw reason;
  throw createAbortError();
}

function errorResult(message) {
  return { content: message, isError: true };
}

class CalculatorError extends Error {}

function parseArithmetic(expression) {
  let index = 0;
  const length = expression.length;

  const invalid = () => {
    throw new CalculatorError('错误：表达式无效');
  };

  const skipWhitespace = () => {
    while (index < length && /\s/.test(expression[index])) index += 1;
  };

  const parseNumber = () => {
    const start = index;
    let integerDigits = 0;
    while (index < length && expression[index] >= '0' && expression[index] <= '9') {
      index += 1;
      integerDigits += 1;
    }
    if (expression[index] === '.') {
      index += 1;
      let fractionDigits = 0;
      while (index < length && expression[index] >= '0' && expression[index] <= '9') {
        index += 1;
        fractionDigits += 1;
      }
      if (fractionDigits === 0) invalid();
    } else if (integerDigits === 0) {
      invalid();
    }
    const value = Number(expression.slice(start, index));
    if (!Number.isFinite(value)) invalid();
    return value;
  };

  function parsePrimary() {
    skipWhitespace();
    if (index >= length) invalid();
    const ch = expression[index];
    if (ch === '(') {
      index += 1;
      const value = parseExpression();
      skipWhitespace();
      if (expression[index] !== ')') invalid();
      index += 1;
      return value;
    }
    if ((ch >= '0' && ch <= '9') || ch === '.') return parseNumber();
    return invalid();
  }

  function parseUnary() {
    skipWhitespace();
    if (expression[index] === '+') {
      index += 1;
      return parseUnary();
    }
    if (expression[index] === '-') {
      index += 1;
      return -parseUnary();
    }
    return parsePrimary();
  }

  function parseTerm() {
    let value = parseUnary();
    while (true) {
      skipWhitespace();
      const op = expression[index];
      if (op !== '*' && op !== '/') break;
      index += 1;
      const rhs = parseUnary();
      if (op === '*') {
        value *= rhs;
      } else {
        if (rhs === 0) throw new CalculatorError('错误：除数不能为 0');
        value /= rhs;
      }
    }
    return value;
  }

  function parseExpression() {
    let value = parseTerm();
    while (true) {
      skipWhitespace();
      const op = expression[index];
      if (op !== '+' && op !== '-') break;
      index += 1;
      const rhs = parseTerm();
      value = op === '+' ? value + rhs : value - rhs;
    }
    return value;
  }

  skipWhitespace();
  if (index >= length) invalid();
  const value = parseExpression();
  skipWhitespace();
  if (index !== length) invalid();
  if (!Number.isFinite(value)) throw new CalculatorError('错误：计算结果超出范围');
  return value;
}

function normalizeArithmeticValue(value) {
  const rounded = Number(value.toFixed(12));
  return Object.is(rounded, -0) ? 0 : rounded;
}

function runCalculator(args) {
  const expression = args.expression;
  if (typeof expression !== 'string' || !expression.trim()) {
    return errorResult('错误：表达式无效');
  }
  if (expression.length > MAX_EXPRESSION_LENGTH) {
    return errorResult(`错误：表达式过长（最多 ${MAX_EXPRESSION_LENGTH} 个字符）`);
  }
  if (!/^[0-9+\-*/().\s]+$/.test(expression)) {
    return errorResult('错误：表达式包含不支持的字符');
  }
  try {
    const value = normalizeArithmeticValue(parseArithmetic(expression));
    return { content: JSON.stringify({ expression, value }) };
  } catch (error) {
    if (error instanceof CalculatorError) return errorResult(error.message);
    return errorResult('错误：表达式无效');
  }
}

function runReadDocument(args, corpus) {
  const id = args.id;
  if (typeof id !== 'string' || !id.trim()) {
    return errorResult('错误：文档 id 不能为空');
  }
  const list = Array.isArray(corpus) ? corpus : [];
  const doc = list.find(item => item && item.id === id);
  if (!doc) return errorResult(`未找到合成文档：${id}`);
  return {
    content: JSON.stringify({
      id: doc.id,
      title: doc.title,
      source: doc.source,
      text: doc.text
    })
  };
}

function runSearchKnowledge(args, corpus) {
  const query = args.query;
  if (typeof query !== 'string' || !query.trim()) {
    return errorResult('错误：查询内容不能为空');
  }
  let limit = 5;
  if (args.limit !== undefined) {
    if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 10) {
      return errorResult('错误：limit 必须是 1 到 10 之间的整数');
    }
    limit = args.limit;
  }
  const results = searchCorpus(query, { limit, corpus });
  const hits = results.map(({ id, title, source, score, text }) => ({ id, title, source, score, text }));
  return { content: JSON.stringify({ query, hits }) };
}

function runSaveNote(args, notes, now) {
  const rawTitle = args.title;
  const rawContent = args.content;
  if (typeof rawTitle !== 'string' || typeof rawContent !== 'string') {
    return errorResult('错误：title 与 content 必须是字符串');
  }
  const title = rawTitle.trim();
  const content = rawContent.trim();
  if (!title) return errorResult('错误：笔记标题不能为空');
  if (!content) return errorResult('错误：笔记内容不能为空');
  if (content.length > MAX_NOTE_CONTENT_LENGTH) {
    return errorResult(`错误：笔记内容不能超过 ${MAX_NOTE_CONTENT_LENGTH} 个字符`);
  }
  const noteId = `note-${notes.length + 1}`;
  notes.push({ id: noteId, title, content, at: now() });
  return {
    content: JSON.stringify({ ok: true, noteId, title, storage: 'in-memory synthetic' })
  };
}

/**
 * 创建四个合成工具定义：安全计算器、读取合成文档、检索合成知识、保存内存笔记。
 */
export function createSyntheticTools({ corpus = SYNTHETIC_CORPUS, notes = [], now = () => Date.now() } = {}) {
  return [
    {
      id: 'calculator',
      description: '安全算术计算器，支持整数、小数、加减乘除、括号与一元正负号；不使用 eval 或 Function。',
      parameters: {
        type: 'object',
        properties: {
          expression: { type: 'string', description: '只包含数字、小数点、+-*/、括号与空白的算术表达式' }
        },
        required: ['expression'],
        additionalProperties: false
      },
      execution: { effect: 'read', parallel: true, dedupe: true, retryEffect: 'read' },
      run: async (args, context) => {
        throwIfAborted(context?.signal);
        const result = runCalculator(args && typeof args === 'object' ? args : {});
        throwIfAborted(context?.signal);
        return result;
      }
    },
    {
      id: 'read_document',
      description: '按文档 id 读取一篇虚构演示用的合成语料文档。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '合成文档 id，例如 doc-refund' }
        },
        required: ['id'],
        additionalProperties: false
      },
      execution: { effect: 'read', parallel: true, dedupe: true, retryEffect: 'read' },
      run: async (args, context) => {
        throwIfAborted(context?.signal);
        const result = runReadDocument(args && typeof args === 'object' ? args : {}, corpus);
        throwIfAborted(context?.signal);
        return result;
      }
    },
    {
      id: 'search_knowledge',
      description: '在虚构演示用的合成语料中做词法检索，返回最相关的文档片段。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词或问题' },
          limit: { type: 'integer', minimum: 1, maximum: 10, description: '最多返回的命中条数，默认 5' }
        },
        required: ['query'],
        additionalProperties: false
      },
      execution: { effect: 'read', parallel: true, dedupe: true, retryEffect: 'read' },
      run: async (args, context) => {
        throwIfAborted(context?.signal);
        const result = runSearchKnowledge(args && typeof args === 'object' ? args : {}, corpus);
        throwIfAborted(context?.signal);
        return result;
      }
    },
    {
      id: 'save_note',
      description: '把标题和内容保存到进程内的合成演示笔记列表；数据不会写入磁盘。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '笔记标题，不能为空' },
          content: { type: 'string', description: '笔记内容，不能为空且最多 500 字符' }
        },
        required: ['title', 'content'],
        additionalProperties: false
      },
      execution: { effect: 'write', parallel: false, dedupe: false, retryEffect: 'non-idempotent' },
      run: async (args, context) => {
        throwIfAborted(context?.signal);
        const result = runSaveNote(args && typeof args === 'object' ? args : {}, notes, now);
        throwIfAborted(context?.signal);
        return result;
      }
    }
  ];
}

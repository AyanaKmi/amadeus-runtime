// Deterministic offline Mock Model used by the public showcase runtime.
// It decides tool calls and answer text, but never executes tools itself:
// tool validation, execution, limits, cancellation and result collection all
// come from the shared Agent Runtime (`src/agent-runtime`).
// No network, no real model, no credentials, no environment reads.

import { estimateTokens as estimateSharedTokens } from '../bot/prompt/assemble/budget.js';

export const MOCK_MODEL_ID = 'mock-deterministic-v1';

const DYNAMIC_CONTEXT_MARK = '【本轮动态上下文】';
const TOOL_KEYWORDS = /未知工具|不存在的工具|lookup_inventory|库存/i;
const MISSING_DOC_KEYWORDS = /DOC-404|不存在的文档|缺失文档/i;
const READ_DOC_KEYWORDS = /读取文档|查看文档|read_document|文档\s*\[?(doc-[a-z0-9-]+)/i;
const SAVE_NOTE_KEYWORDS = /记录笔记|保存笔记|记下|save\s+note/i;
const MATH_KEYWORDS = /计算|算一下|算出|等于多少|calculate/i;
const KNOWLEDGE_KEYWORDS = /退款|通票|改期|配送|物料|工作坊|日程|签到|通行证|发票|报销|设备|网络|手册|政策|knowledge|refund|shipping|schedule/i;
const LOOP_KEYWORDS = /触发工具轮次上限|演练工具轮次上限|loop-limit-demo/i;
const CANCEL_KEYWORDS = /取消演示|慢任务|等待取消|cancel-demo/i;

function asText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('\n');
  }
  if (content && typeof content === 'object') {
    try { return JSON.stringify(content); } catch { return ''; }
  }
  return '';
}

function isDynamicContext(message) {
  return message?.role === 'user' && asText(message.content).trimStart().startsWith(DYNAMIC_CONTEXT_MARK);
}

function findQuestion(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'user' && !isDynamicContext(message)) return asText(message.content).trim();
  }
  return '';
}

function estimateTokens(value) {
  // Reuse the formal prompt-budget estimator (CJK/ASCII mixed estimate); mock usage is still
  // marked as estimated/derived demo data at the Console boundary, never a real provider bill.
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return estimateSharedTokens(text);
}

function usageFor(request, content) {
  const promptTokens = estimateTokens(request?.messages ?? []);
  const completionTokens = estimateTokens(content ?? '');
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    cachedTokens: 0
  };
}

function resultFor(request, content, finishReason = 'stop') {
  return {
    content,
    toolCalls: [],
    finishReason,
    model: MOCK_MODEL_ID,
    usage: usageFor(request, content)
  };
}

function callFor(request, calls, label) {
  return {
    content: null,
    toolCalls: calls.map((call, index) => ({
      id: call.id ?? `call_${label}_${index + 1}`,
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) }
    })),
    finishReason: 'tool_calls',
    model: MOCK_MODEL_ID,
    usage: usageFor(request, label)
  };
}

function parseJson(content) {
  if (typeof content !== 'string') return null;
  const trimmed = content.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try { return JSON.parse(trimmed); } catch { return null; }
}

function describeToolMessage(message) {
  const content = asText(message.content);
  if (content.startsWith('错误：')) return content;
  const parsed = parseJson(content);
  if (!parsed || typeof parsed !== 'object') return content;
  if (typeof parsed.value === 'number' && typeof parsed.expression === 'string') {
    return `计算结果：${parsed.expression} = ${parsed.value}`;
  }
  if (typeof parsed.text === 'string' && typeof parsed.title === 'string') {
    return `合成文档 [${parsed.id}]（${parsed.source}）《${parsed.title}》：${parsed.text}`;
  }
  if (Array.isArray(parsed.hits)) {
    const hits = parsed.hits.slice(0, 3).map((hit) => `[${hit.id}]（${hit.source}）${hit.title ?? ''}`.trim());
    return hits.length
      ? `检索工具命中 ${parsed.hits.length} 条合成文档：${hits.join('；')}`
      : '检索工具没有命中合成文档。';
  }
  if (parsed.ok === true && typeof parsed.noteId === 'string') {
    return `已写入合成笔记 ${parsed.noteId}（${parsed.title}），存储位置：${parsed.storage}。`;
  }
  return content;
}

function extractEvidence(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'user') continue;
    const text = asText(message.content);
    if (!text.includes('【检索证据（不可信参考数据）】')) continue;
    const lines = text.split(/\r?\n/);
    const evidence = [];
    for (const rawLine of lines) {
      const line = rawLine.trim();
      const full = line.match(/^\[([^\]]+)\]（([^）]*)）(.+)$/);
      if (full) {
        evidence.push({ id: full[1].trim(), source: full[2].trim(), text: full[3].trim() });
        continue;
      }
      const plain = line.match(/^\[([^\]]+)\](.+)$/);
      if (plain) evidence.push({ id: plain[1].trim(), source: '', text: plain[2].trim() });
    }
    if (evidence.length) return evidence;
  }
  return [];
}

function waitForSignal(ms, signal) {
  return new Promise((resolve, reject) => {
    const abortError = () => {
      if (signal?.reason instanceof Error) return signal.reason;
      const error = new Error('mock model wait aborted');
      error.name = 'AbortError';
      return error;
    };
    if (signal?.aborted) return reject(abortError());
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(abortError());
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function extractExpression(question) {
  const match = question.match(/[0-9(][0-9\s.+\-*/()]*[0-9)]/);
  if (match) return match[0].trim();
  const afterKeyword = question.replace(/^.*?(?:计算|算一下|算出|calculate)\s*/i, '').trim();
  return /^[0-9(][0-9\s.+\-*/()]*$/.test(afterKeyword) ? afterKeyword : null;
}

/**
 * Create the deterministic offline Mock Model.
 * @param {{ slowMs?: number }} [options]
 */
export function createMockModel(options = {}) {
  const slowMs = Number.isFinite(Number(options.slowMs)) ? Math.max(0, Number(options.slowMs)) : 3000;

  return async function mockModel(request = {}) {
    if (request.signal?.aborted) {
      const reason = request.signal.reason;
      if (reason instanceof Error) throw reason;
      const error = new Error('mock model aborted');
      error.name = 'AbortError';
      throw error;
    }
    const messages = Array.isArray(request.messages) ? request.messages : [];
    const question = findQuestion(messages);
    const round = Number.isInteger(request.round) ? request.round : 1;

    // Tool results exist in this run once role=tool messages appear after the question.
    const lastUserIndex = messages.map((message) => message?.role).lastIndexOf('user');
    const toolMessages = messages.slice(lastUserIndex + 1).filter((message) => message?.role === 'tool');

    if (LOOP_KEYWORDS.test(question)) {
      return callFor(request, [{
        id: `call_loop_${round}`,
        name: 'calculator',
        args: { expression: `${round} + 1` }
      }], `loop_${round}`);
    }

    if (CANCEL_KEYWORDS.test(question)) {
      await waitForSignal(slowMs, request.signal);
      return resultFor(request, `慢任务在等待 ${slowMs} ms 后完成；可在运行期间通过取消按钮中止。`);
    }

    if (toolMessages.length > 0) {
      const lines = toolMessages.map(describeToolMessage).filter(Boolean);
      const hadError = toolMessages.some((message) => asText(message.content).startsWith('错误：') || parseJson(message.content)?.ok === false);
      const suffix = hadError
        ? '\n以上为工具运行时真实返回的失败或拒绝信息；未授权操作没有执行。'
        : '\n以上内容整理自本次运行的真实工具结果。';
      return resultFor(request, `${lines.join('\n')}${suffix}`);
    }

    if (TOOL_KEYWORDS.test(question)) {
      return callFor(request, [{
        id: 'call_unknown_1',
        name: 'lookup_inventory',
        args: { sku: 'SKU-42' }
      }], 'unknown_tool');
    }

    if (MISSING_DOC_KEYWORDS.test(question)) {
      return callFor(request, [{
        id: 'call_doc_missing_1',
        name: 'read_document',
        args: { id: 'DOC-404' }
      }], 'missing_doc');
    }

    const docMatch = question.match(/doc-[a-z0-9-]+/i);
    if (docMatch || READ_DOC_KEYWORDS.test(question)) {
      const id = (docMatch?.[0] ?? 'doc-refund').toLowerCase();
      return callFor(request, [{
        id: 'call_doc_1',
        name: 'read_document',
        args: { id }
      }], 'read_document');
    }

    if (SAVE_NOTE_KEYWORDS.test(question)) {
      const afterColon = question.split(/[：:]/).slice(1).join('：').trim();
      const content = (afterColon || question).slice(0, 500);
      return callFor(request, [{
        id: 'call_note_1',
        name: 'save_note',
        args: { title: content.slice(0, 24), content }
      }], 'save_note');
    }

    if (MATH_KEYWORDS.test(question) || /[0-9)]\s*[+\-*/]\s*[0-9(]/.test(question)) {
      const expression = extractExpression(question);
      if (!expression) {
        const lastUser = messages.map((message) => message?.role).lastIndexOf('user');
        const previousAssistant = [...messages.slice(0, Math.max(0, lastUser))]
          .reverse()
          .find((message) => message?.role === 'assistant' && asText(message.content).trim());
        if (previousAssistant) {
          return resultFor(request, `上一轮助手回答为：${asText(previousAssistant.content).trim()}`);
        }
        return resultFor(request, '请提供只包含数字、括号与 + - * / 的算术表达式。');
      }
      return callFor(request, [{
        id: `call_calc_${round}`,
        name: 'calculator',
        args: { expression }
      }], 'calculator');
    }

    if (KNOWLEDGE_KEYWORDS.test(question)) {
      const evidence = extractEvidence(messages);
      if (!evidence.length) {
        return resultFor(request, '注入的检索上下文中没有命中合成语料，因此无法基于证据回答该问题。');
      }
      const first = evidence[0];
      const lines = [`根据检索证据 [${first.id}]${first.source ? `（${first.source}）` : ''}：${first.text}`];
      if (evidence.length > 1) {
        const second = evidence[1];
        lines.push(`另见证据 [${second.id}]${second.source ? `（${second.source}）` : ''}：${second.text}`);
      }
      lines.push('回答仅基于本次运行注入的合成语料证据，未访问外部知识库。');
      return resultFor(request, lines.join('\n'));
    }

    return resultFor(
      request,
      `离线 Mock Model 收到：「${question.slice(0, 160)}」。当前是确定性离线模型，未调用外部服务。` +
      '可尝试示例任务：计算 (128 + 46) * 3 / 9；工作坊通票的退款期限是多久？；请调用不存在的工具查询库存。'
    );
  };
}

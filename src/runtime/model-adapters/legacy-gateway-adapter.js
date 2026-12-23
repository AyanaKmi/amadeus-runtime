// Thin adapter from the migrated legacy model-completion call contract to the
// Phase 03 Model Gateway (Mock / OpenAI-compatible providers).
//
// This is an adapter only: retry, budget, provider selection, response
// normalization and credentials stay in the Gateway. Legacy chat callers pass
// OpenAI-style messages/tools and expect `{ message, usage, model, raw }`.
import { normalizeModelRequest } from '../gateway/request.js';

function contentText(content) {
  if (typeof content === 'string') return content;
  if (content === null || content === undefined) return '';
  if (Array.isArray(content)) {
    return content
      .map(part => (typeof part === 'string' ? part : part?.type === 'text' ? String(part.text ?? '') : ''))
      .filter(Boolean)
      .join('\n');
  }
  return String(content);
}

function legacyToolCallsToCanonical(toolCalls) {
  if (!Array.isArray(toolCalls)) return [];
  return toolCalls.map((call, index) => {
    const fn = call?.function ?? call ?? {};
    let args = fn.arguments;
    if (typeof args === 'string') {
      try { args = args.trim() ? JSON.parse(args) : {}; } catch { args = {}; }
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
    return {
      id: typeof call?.id === 'string' && call.id.trim() ? call.id : `call-${index + 1}`,
      name: String(fn.name ?? ''),
      arguments: args
    };
  });
}

export function legacyMessagesToGateway(messages) {
  if (!Array.isArray(messages)) return [];
  return messages.map(message => {
    const role = message?.role;
    const base = { role, content: contentText(message?.content) };
    if (role === 'assistant') {
      const calls = legacyToolCallsToCanonical(message?.tool_calls ?? message?.toolCalls);
      if (calls.length > 0) base.toolCalls = calls;
      return base;
    }
    if (role === 'tool') {
      const callId = message?.tool_call_id ?? message?.toolCallId;
      if (typeof callId === 'string' && callId) base.toolCallId = callId;
      if (typeof message?.name === 'string' && message.name) base.name = message.name;
    }
    return base;
  });
}

export function legacyToolsToGateway(tools) {
  if (!Array.isArray(tools)) return [];
  return tools.map(tool => {
    const fn = tool?.type === 'function' && tool.function ? tool.function : tool;
    return {
      name: fn?.name,
      ...(fn?.description !== undefined ? { description: fn.description } : {}),
      ...(fn?.parameters !== undefined ? { parameters: fn.parameters } : {})
    };
  });
}

export function gatewayResponseToLegacy(response) {
  const toolCalls = (response.toolCalls ?? []).map(call => ({
    id: call.id,
    type: 'function',
    function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) }
  }));
  const message = { role: 'assistant', content: response.content ?? '' };
  if (toolCalls.length > 0) message.tool_calls = toolCalls;
  const usage = response.usage && response.usage.source !== 'missing'
    ? {
        prompt_tokens: response.usage.inputTokens ?? 0,
        completion_tokens: response.usage.outputTokens ?? 0,
        total_tokens: response.usage.totalTokens ?? 0
      }
    : {};
  return {
    message,
    usage,
    model: response.model,
    finish_reason: response.stopReason,
    raw: response
  };
}

/**
 * Create a legacy-compatible `complete(args)` function backed by a Gateway.
 * @param {{
 *   gateway: { complete: Function },
 *   providerId?: string,
 *   model?: string,
 *   run?: object|null,
 *   invocation?: object|null,
 *   timeoutMs?: number,
 *   defaults?: object
 * }} options
 */
export function createLegacyGatewayAdapter(options = {}) {
  const gateway = options.gateway;
  if (!gateway || typeof gateway.complete !== 'function') {
    throw Object.assign(new Error('LEGACY_ADAPTER_INVALID_GATEWAY'), { code: 'LEGACY_ADAPTER_INVALID_GATEWAY' });
  }
  const providerId = options.providerId ?? 'mock';
  const model = options.model ?? 'mock-model';

  async function complete(args = {}) {
    const request = normalizeModelRequest({
      providerId,
      model: args.model ?? model,
      messages: legacyMessagesToGateway(args.messages ?? []),
      tools: legacyToolsToGateway(args.tools ?? []),
      ...(args.tool_choice !== undefined ? { toolChoice: args.tool_choice } : {}),
      ...(args.maxTokens || args.max_tokens ? { maxOutputTokens: args.maxTokens ?? args.max_tokens } : {}),
      ...(typeof args.temperature === 'number' ? { temperature: args.temperature } : {})
    });
    const callOptions = {};
    const run = args.run ?? options.run ?? null;
    const invocation = args.invocation ?? options.invocation ?? null;
    if (run) callOptions.run = run;
    if (invocation) callOptions.invocation = invocation;
    const timeoutMs = args.timeoutMs ?? options.timeoutMs;
    if (timeoutMs !== undefined && timeoutMs !== null) callOptions.timeoutMs = timeoutMs;
    const response = await gateway.complete(request, callOptions);
    return gatewayResponseToLegacy(response);
  }

  return { complete, providerId, model };
}

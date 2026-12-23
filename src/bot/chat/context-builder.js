// L4 public port replacing private src/bot/chat/context-builder.js.
// The 71KB private prompt/memory/corpus pipeline is not part of the Agent Loop
// migration. This port supplies the exact context contract consumed by the
// original turn-runner.js + agent-runner.js so the loop can be exercised offline
// with synthetic messages/tools. No private data, LocalChannel, memory or model calls.
import { randomUUID } from 'node:crypto';
import { getConfig } from '../../runtime/public-config.js';
import { toOpenAiTools } from './tools.js';

export async function buildAgentContext(session, options = {}, services = {}) {
  const cfg = getConfig();
  const chatKey = String(options.chatKey ?? session.chatKey ?? 'group:synthetic');
  const kind = options.kind ?? chatKey.split(':')[0] ?? 'group';
  const chatId = options.chatId ?? chatKey.split(':')[1] ?? 'synthetic';
  const toolDefs = Array.isArray(services.toolDefs) ? services.toolDefs : [];
  const openAiTools = toOpenAiTools(toolDefs);
  const privateTextReply = options.privateTextReply === true;
  const messages = Array.isArray(options.messages)
    ? structuredClone(options.messages)
    : [
        { role: 'system', content: String(options.systemPrompt ?? 'Synthetic system prompt.') },
        { role: 'user', content: String(options.userPrompt ?? session.triggerText ?? 'Synthetic user message.') }
      ];
  const assembly = {
    assemblyId: randomUUID(),
    configRevision: null,
    layerRevision: null,
    promptVersion: null,
    layers: [],
    budget: options.budget ?? null
  };
  const ctx = {
    chatKey,
    kind,
    chatId,
    session,
    store: services.store ?? null,
    sender: services.sender ?? null,
    loadedTools: new Set(),
    toolAvailability: () => ({ enabled: true }),
    assertPrivacy() {},
    emit: services.emit ?? (() => {}),
    ...(privateTextReply ? { privateTextReply: true } : {})
  };
  const skillContext = {
    chatKey,
    kind,
    session
  };
  session.userPrompt ??= messages[1]?.content ?? '';
  session.systemPrompt ??= messages[0]?.content ?? '';
  session.contextTier ??= options.tierInfo?.tier ?? 0;
  session.contextLimit ??= options.tierInfo?.count ?? 0;
  return {
    cfg,
    messages,
    assembly,
    toolDefs,
    optionalToolDefs: [],
    openAiTools,
    ctx,
    skillContext,
    onModelInput: null
  };
}

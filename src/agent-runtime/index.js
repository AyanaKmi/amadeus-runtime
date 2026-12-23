// Independent Agent Runtime public entry.
// Depends only on pure/standalone domain cores: no platform channels, messaging protocols, Electron,
// production SQLite, global config, credentials or runtime application.
// Public contract JSDoc types live beside their boundaries:
// ModelRequest/ModelResult/Usage in model-port.js, ToolCall in message-protocol.js,
// ToolDefinition/ToolFact in tool-runtime.js, AgentRunResult in create-agent.js.
export { createAgent, AGENT_RUNTIME_DEFAULTS } from './create-agent.js';
export { createModelPort, normalizeModelResponse } from './model-port.js';
export { createAgentToolRuntime } from './tool-runtime.js';
export {
  composeAgentPromptBundle,
  buildRuntimeDynamicSegments,
  normalizeHistoryMessages,
  selectHistoryWithinBudget,
  buildAgentMessageList
} from './prompt-context.js';
export {
  collectMemoryContext,
  collectRetrievalContext
} from './context-contributions.js';

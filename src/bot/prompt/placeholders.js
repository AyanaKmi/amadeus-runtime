// 通用 Prompt 占位生成器：公开示例只能生成占位符，不包含真实 Prompt 文本。
import { composePromptLayer, promptLayersText } from './assemble/layers.js';

export const PLACEHOLDER_TOKENS = Object.freeze({
  personaName: '<PERSONA_NAME>',
  personaPrompt: '<PERSONA_PROMPT>',
  systemPrompt: '<SYSTEM_PROMPT>',
  roleCard: '<ROLE_CARD>',
  corpusText: '<CORPUS_TEXT>'
});

export function placeholderPromptLayers() {
  return [
    { id: 'identity', segments: [{ id: 'identity.base', content: `${PLACEHOLDER_TOKENS.personaName}\n${PLACEHOLDER_TOKENS.personaPrompt}` }] },
    { id: 'safety', segments: [{ id: 'safety.core', content: `${PLACEHOLDER_TOKENS.systemPrompt}\n<SAFETY_RULES>` }] },
    { id: 'tools', segments: [{ id: 'tools.manifest', content: '<TOOL_SPECS>' }] },
    { id: 'personal', segments: [{ id: 'personal.set', content: `${PLACEHOLDER_TOKENS.roleCard}\n${PLACEHOLDER_TOKENS.corpusText}` }] },
    { id: 'dynamic', segments: [{ id: 'dynamic.time', content: '<RUNTIME_FACTS>' }] }
  ];
}

export function renderPlaceholderPrompt() {
  return promptLayersText(placeholderPromptLayers().map(({ id, segments }) => composePromptLayer({ id, segments })));
}

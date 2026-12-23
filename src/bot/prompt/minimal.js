// 最小独立 Prompt 入口：不加载 QQ 平台模板/默认文案/Profile 合并/回放。
// 只提供显式身份、安全、工具、个人设定与动态上下文的组合。
import { assembleSystemPromptLayersCore } from './assemble/system-core.js';
import { createPromptComposer } from './compose-core.js';

function assemblyInvalid(detail) {
  return Object.assign(new Error(`prompt assembly: ${detail}`), { code: 'PROMPT_ASSEMBLY_INVALID', status: 500 });
}

/** 最小系统层装配绑定：必须显式关闭平台默认，且不注入平台默认内容。 */
function assembleMinimalSystemPromptLayers(options = {}) {
  if (options?.includePlatformDefaults !== false) {
    throw assemblyInvalid('platform defaults unavailable in minimal prompt entry');
  }
  return assembleSystemPromptLayersCore(options, null);
}

const composer = createPromptComposer({ assembleSystemPromptLayers: assembleMinimalSystemPromptLayers });

const {
  resolveSystemPrompt,
  normalizeDynamicPrompt,
  composePromptParts,
  assemblePromptLayers,
  composePromptBundle
} = composer;

export {
  resolveSystemPrompt,
  normalizeDynamicPrompt,
  composePromptParts,
  assemblePromptLayers,
  composePromptBundle,
  assembleMinimalSystemPromptLayers
};

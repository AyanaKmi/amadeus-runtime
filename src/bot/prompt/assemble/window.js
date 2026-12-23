// Window 模式的系统层与工具白名单规则：只使用显式输入，不读取配置或会话状态。
import { composePromptLayer, promptLayersText } from './layers.js';

// window 模式保留的少量工具（聊天隐私设置下的能力边界）。
export const WINDOW_TOOL_IDS = new Set([
  'send_message', 'send_sticker', 'send_image', 'send_visual', 'artifact_deliver',
  'web_search', 'web_fetch', 'search_images', 'show_image_results', 'render_visual', 'record_need'
]);

export function windowSystemLayers(layers) {
  // Window 保留简洁上下文和原工具白名单，同时提供必要的会话协议。
  const rules = new Set(['tools.protocol', 'behavior.conversation', 'behavior.private']);
  return layers.flatMap(layer => {
    if (layer.id === 'tools') {
      const segments = layer.segments.filter(segment => rules.has(segment.id));
      return segments.length ? [composePromptLayer({ id: 'tools', segments })] : [];
    }
    return ['safety', 'personal', 'override'].includes(layer.id) ? [layer] : [];
  });
}

export function selectSystemPrompt(system, windowMode) {
  if (!windowMode) return system;
  const layers = windowSystemLayers(system.layers);
  return { ...system, layers, text: promptLayersText(layers) };
}

// L3 公开工具入口：工具定义来自显式 Registry 实例；本文件只保留 OpenAI tools
// 投影适配并复用同源 tool-invocation-guard.js 的调用准备/执行协调，不维护第二套
// 调用协调或模块级全局 Registry。
// 独立公开运行不注入宿主交付观测（缺省透传），也不自带 Registry 依赖的内置定义。
import {
  prepareToolInvocation,
  executePreparedTool,
  executeTool
} from './tool-invocation-guard.js';

export { prepareToolInvocation, executePreparedTool, executeTool };
export { registerControlledTools, CONTROLLED_TOOL_IDS } from './controlled-tools.js';

export function toOpenAiTools(defs) {
  return (Array.isArray(defs) ? defs : []).map((d) => ({
    type: 'function',
    function: {
      name: d.id || d.name,
      description: d.description,
      parameters: d.parameters
    }
  }));
}

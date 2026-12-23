// 公开正式工具运行环境入口（MA-12-04-B1）。
//
// 只做同源正式模块的公开导出组合，不创建另一套 Registry / Runtime / 执行器：
//   · Registry 实例：src/capabilities/extensions/tool-registry.js（逐实例隔离）
//   · 运行环境：src/bot/chat/tool-runtime.js 的 createToolEnvironment/createToolRuntime
//   · 工具服务签发域：src/bot/chat/tool-services.js
//   · 调用准备/执行：src/bot/chat/tools.js → 同源 tool-invocation-guard.js
// 公开运行必须显式创建并持有实例；不读取私有配置、不自动启动模型/网络/外部服务。
export {
  createToolEnvironment,
  createToolRuntime
} from '../bot/chat/tool-runtime.js';
export {
  createToolRegistry,
  CATEGORY_META,
  skillErrorText
} from '../capabilities/extensions/tool-registry.js';
export {
  createToolRegistryPort,
  createChangeHub
} from '../capabilities/extensions/registry-port.js';
export {
  createToolServicesIssuer,
  createToolServices,
  toolContextFields,
  TOOL_SERVICE_METHODS
} from '../bot/chat/tool-services.js';
export {
  createToolExecutionPolicyResolver,
  validateToolExecutionDeclaration,
  CONSERVATIVE_TOOL_POLICY
} from '../bot/chat/tool-execution-policy.js';
export {
  registerControlledTools,
  CONTROLLED_TOOL_IDS
} from '../bot/chat/controlled-tools.js';
export {
  toOpenAiTools,
  prepareToolInvocation,
  executePreparedTool,
  executeTool
} from '../bot/chat/tools.js';
export {
  createPublicConfigProvider
} from './public-config.js';

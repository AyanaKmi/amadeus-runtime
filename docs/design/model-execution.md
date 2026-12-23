# 模型配置与执行边界

配置和执行分别验证。配置层确定哪些组合有效，执行层约束一次实际调用。

| 层次 | 检查内容 |
| --- | --- |
| 模型配置 | 目录描述、组合校验、有效配置预览 |
| 模型执行 | 输出预算、失败处理、上下文投影、适配器契约 |

## 模型配置目录与校验

### 目录

`src/models/model-config-catalog.js` 导出：

- `MODEL_CONFIG_CATALOG`：冻结的配置目录，包含客户端、调用点策略、字段描述、固定约束与引用关系；
- `getModelConfigCatalog()`：返回目录的深拷贝，避免调用方修改全局定义；
- `validateModelConfigCatalog()`：校验目录内部引用一致性与唯一性；
- `getCallSiteConfigDescription(callSiteId)`：按调用点查询可用字段与策略；未知输入返回 `null`。

`src/observability/ai-task-catalog.js` 与 `model-purposes.js` 提供任务调用点、用途、领域、客户端类型、配置来源与 Prompt 来源元数据。

### 组合校验

`src/models/model-config-validator.js`：

- `projectModelConfigSnapshot()` / `projectModelConfigContext()` / `projectModelConfigCaller()`：将输入投影为有界字段；
- `validateModelConfigCombination({ callSiteId, snapshot, context, caller, candidate, parameters, scope })`：
  - 聚合结果为 `VALID` / `INVALID` / `INDETERMINATE`；
  - 支持 `complete-combination` 与 `deterministic-subset` 两种校验范围；
  - 未知字段、缺失快照、未实现验证不会变成通过；
  - 错误返回固定错误码，不复制未知名称、值或异常内容到结果；
  - 结果包含检查范围、规则结论与未覆盖规则说明。

`src/models/effective-config-preview.js` 提供 `previewEffectiveConfig()`，从调用点、快照、上下文与调用方输入生成有效配置预览。

`src/models/deepseek-capabilities.js`、`thinking.js` 提供模型能力、文档来源、端点与 Thinking 参数判断。

## 输出预算

`src/models/output-budget.js`：

- `PURPOSE_OUTPUT_LIMITS`：按任务用途声明 `maxTokens` 与 `maxResponseBytes`；
- `withDeepSeekOutputFloor()`：对 DeepSeek 系列模型应用最小输出 token 下限；
- `withResponseByteFloor()`：按 4 bytes/token 的保守估算提高响应字节下限；
- `MAX_RESPONSE_BYTES_CEILING`：响应字节硬上限。

`src/runtime/model-execution/budget-profiles.js` 与 `budget-resolver.js`：

- `budgetProfileFor(purposeId)` 查询用途预算；
- `resolveBudget({ purposeId, model, budgetIntent, profile })` 按 **显式 intent > 用途 profile > 模型输出下限** 解析，并检查响应字节上限；超出上限返回明确错误码 `budget/response-cap`。

## 失败与上下文边界

`src/runtime/model-execution/failure.js`：

- `ModelExecutionError` 统一携带 `code`、`category`、`phase`、`retryable`、有界 `detail` 与可选 `providerCode`/`traceId`；
- 分类、阶段与可重试性来自 `src/diagnostics/reason-registry.js` 的原因注册表，避免两处元数据漂移；
- `toModelExecutionError()` 将未知错误归一化为统一的执行错误。

`src/runtime/model-execution/request-context.js`：

- `boundEventFields(task, prompt)`：仅记录 callSite、domain、operation、adapter、prompt key/source/version/fingerprint 等引用字段；
- `budgetEventFields(budget)`：仅记录声明/生效预算、来源与警告；
- 明确不包含 Prompt 正文、输入、Provider 响应正文或凭据。

## Structured JSON 适配器

`src/models/structured-json.js`：

- 有界、单次尝试、无工具的结构化 JSON 请求通道；
- 校验端点 URL（仅 http/https、禁止用户名/密码/query/hash）；
- 固定 `stream: false`、`temperature: 0`、`response_format: { type: 'json_object' }`；
- 应用输出 token 下限与响应字节预检；
- 诊断正文捕获受策略与字节上限控制。

`src/runtime/model-execution/adapters/structured-json.js`：

- `structuredJsonAdapter` 提供统一适配器契约 `{ id, execute(task, context) }`；
- `adapterNotMigrated(id)` 为尚未适配的适配器返回显式错误对象，调用时抛出 `ADAPTER_NOT_MIGRATED`，不静默降级。

## 当前未包含

- 本层聚焦配置目录/校验与模型执行边界；独立的 Model Gateway（Provider Registry、Mock / OpenAI-compatible Provider、重试/预算/Usage/Trace）位于 `src/runtime/gateway/`，见 [Model Gateway](../runtime/gateway.md)；
- 真实模型/Provider 运行验收；
- 完整运行时装配与调用方业务模块。

离线验证见 `test/model-config-validator-unit.mjs` 与 `examples/smoke.mjs`；当前测试只证明离线规则与契约行为，未覆盖真实 Provider 或运行时验收。

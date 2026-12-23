# Prompt Runtime（L1–L5 装配、Session 历史与模型请求）

Prompt 装配层将 **Session 历史、五层 Prompt 和模型可见的工具定义** 组合为 `ModelRequest`，供 Model Gateway 直接调用。诊断信息不包含正文。

- 入口：`src/runtime/prompt/index.js`
- 实现：`assembler.js`、`layers.js`、`history.js`、`budget.js`、`json-safe.js`、`errors.js`
- 复用：`src/bot/prompt/contract/layers.js`（层 id/标题/角色）、`src/bot/prompt/assemble/layers.js`（`composePromptLayer` / `promptLayersText`）、`src/bot/prompt/postprocess/pipeline.js`（`finalMessagesHash`）、`src/bot/prompt/resolve/hash.js`（`profileContentHash`）
- 边界：不读取工具 handler/业务、不读真实配置/凭据/环境、不调用模型、不持久化完整 Prompt；不包含任何真实人格 Prompt，默认内容全部为公开中性文案。

## 1. 公共 API

```js
import {
  createPromptAssembler, assemblePrompt, buildModelRequest,
  PromptRuntimeError, PROMPT_ERROR_CODES
} from '../src/runtime/prompt/index.js';

const assembler = createPromptAssembler({
  defaults?: { layers?, maxChars?, maxHistoryMessages?, budgetPolicy?,
               includeDefaults?, allowTools?, denyTools?, model?, providerId? },
  maxChars?, maxHistoryMessages?, budgetPolicy?, includeDefaults?,
  allowTools?, denyTools?, model?, providerId?, now?
});

const assembled = assembler.assemble({
  session?, sessionId?, layers?, history?, tools?,
  maxChars?, maxHistoryMessages?, budgetPolicy?, includeDefaults?,
  allowTools?, denyTools?, signal?
});

const request = assembler.buildRequest({
  assembled, model, providerId?, tools?, toolChoice?,
  options?: { maxOutputTokens?, temperature?, signal?, metadata?, baseUrl? }
});
```

便捷函数：`assemblePrompt(input)`、`buildModelRequest(input)`（未传 `assembled` 时先装配；`input` 同时接受装配输入与 `model/providerId/toolChoice/options`）。

### AssembledPrompt

```js
{
  messages,   // Gateway 可消费：[system(L1–L4)] → 历史 → [user(L5 动态数据)]
  text,       // 五层文本（promptLayersText，含被预算裁掉的层时已置空）
  layers: [{ id, slot, index, title, role, text, chars, hidden, hiddenReason,
             sources, trust, segments, ... }],
  tools,      // 模型可见工具定义（仅 {name, description, parameters}）
  diagnostics
}
```

`layers[].id` 复用公开层 id：`identity / safety / tools / personal / dynamic`；`slot` 为 `L1…L5`。空层 `hidden:true, text:''`，不会只剩标题进入请求。

## 2. 五层、默认内容与空层

| 层 | 公开 id | 角色 | 用途 |
|---|---|---|---|
| L1 | `identity` | system | 身份与基础角色 |
| L2 | `safety` | system | 安全与行为约束 |
| L3 | `tools` | system | 工具与工作行为 |
| L4 | `personal` | system | 用户偏好与个性化 |
| L5 | `dynamic` | user | 本轮动态上下文（数据，不是系统指令） |

- 内置中性默认只提供 L1/L2/L3（`NEUTRAL_DEFAULT_LAYER_TEXT`）；L4/L5 默认为空。
- 默认只在**完全没有该层输入条目**时注入（`includeDefaults:true` 时）；`includeDefaults:false` 可关闭全部默认。
- 显式空层（如 `content:''` 或无可见片段）会保留为空层，不注入 L1/L3 默认；**例外**：L2 安全层在没有任何可见内容时仍回落到默认安全内容（除非 `includeDefaults:false` 或调用方提供了自定义安全默认）。
- `defaults.layers`（或 `defaults` 下直接以层号/id 为键）可替换对应层的默认内容。`defaults.layers` 中的字符串会规范为 `source:'default', trust:'trusted'`。

## 3. 层输入与来源边界

```js
{
  layer: 'L1' | 'identity' | ... ,      // L1–L5 或公开层 id
  content?: string,                      // 单段快捷写法
  segments?: [{ id?, content, source?, trust?, hidden?, label? }],
  source: 'runtime' | 'session' | 'user' | 'tool' | 'default',
  trust?: 'trusted' | 'untrusted',
  mode?: 'append' | 'override',          // override:true 等价
}
```

- `content` 与 `segments` 二选一；片段可单独声明 `source/trust`（用于同一层里混入工具结果等异源片段）。
- `trust` 省略时仅按来源推导：`runtime/default → trusted`；`session/user/tool → untrusted`。片段自带不同来源且未声明 trust 时按该来源推导，**不继承外层条目的 trusted 声明**。
- **来源优先级**（低 → 高，高优先级后应用）：`default(0) < tool(1) < session(2) < user(3) < runtime(4)`。
- **覆盖**：`mode:'override'` 清空此前累计内容；之后的更高优先级条目仍可追加或再次覆盖。
- **合并/去重**：同层同来源多条默认追加；完全相同的 `(source, trust, hidden, content)` 片段去重并记 `PROMPT_SEGMENT_DEDUPED`；片段 id 冲突且内容不同则 `PROMPT_LAYER_INVALID`。
- 片段 `id` 可省略（生成 `${layer}.e${entryIndex}.s${segIndex}`）；显式 id 需满足 `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`。

### 系统层的信任策略（`SYSTEM_LAYER_POLICY`）

| 层 | 允许的 source（且必须 `trust:'trusted'`） |
|---|---|
| L1 identity | `runtime` / `session` / `default` |
| L2 safety | **仅** `runtime` / `default` |
| L3 tools | `runtime` / `session` / `default` |
| L4 personal | `runtime` / `session` / `user` / `default` |
| L5 dynamic | 任意 source/trust（user 角色数据层） |

- L1–L4 出现 untrusted 或不在允许集合内的内容 → 直接抛 `PROMPT_LAYER_TRUST_REQUIRED`，不会进入 system 指令。
- L2 永不接受 `user` / `tool` / `session` 内容（即使调用方把 trust 标为 trusted）；用户/工具内容无法覆盖安全策略。
- L5 只要含 `trust !== 'trusted'` 或来源非 `runtime/default` 的可视片段，就会在动态消息最前面附加固定 runtime trusted 边界说明 `NEUTRAL_DYNAMIC_BOUNDARY_TEXT`；`layers[].segments[].provenance` 保留每个片段的 `source/trust`。

## 4. Session 历史消费

- 来源：显式 `history` 优先；否则若有 `session` 则调用 `session.getHistory({ limit: maxHistoryMessages })`（同步）；都没有则空历史。`maxHistoryMessages:0` 时不调用 `getHistory`，直接不包含历史。
- `session` 必须是带 `getHistory` 函数的对象；返回非数组、Promise、抛错 → `PROMPT_SESSION_INVALID`。
- 会话隔离：装配器无状态，不缓存历史；支持 `input.sessionId` 与 `session.id`/`session.sessionId` 校验，不一致抛 `PROMPT_SESSION_MISMATCH`（读取历史之前）。不读取任何其他 Session 数据。

### 消息规范与校验

- 角色仅接受 `user | assistant | tool | system`，`content` 必须是字符串（≤200,000 字符）。
- 规范化输出字段与 Gateway 一致：
  - `user/assistant/tool`：`{ role, content, name? }`
  - `assistant`：`toolCalls?: [{ id, name, arguments }]`（`id` ≤128 且无控制字符；`name` 匹配 `[A-Za-z0-9_-]{1,64}`；`arguments` 为 JSON 安全对象，≤100,000 字符）
  - `tool`：`toolCallId`（同时接受输入的 `tool_call_id`，输出统一为 `toolCallId`）
  - 消息 `name` 不符合 Gateway 标识规则（或非字符串）时：非字符串报错；字符串但格式不合法则省略该字段并记 `PROMPT_HISTORY_NAME_DROPPED`（`role/content/toolCallId` 保留）。
- **Tool Call/Result 配对**：带 `toolCalls` 的 assistant 之后必须紧跟恰好数量的 tool 消息，按 `toolCallId` 一一匹配（顺序可交换）；缺失结果、未知/重复结果、在结果完成前出现其他角色、孤立 tool 消息都抛 `PROMPT_HISTORY_INVALID`。
- **Session 有界窗口的孤立 tool**：仅当 window 返回的数组最前面出现没有前置调用的 tool 消息时，允许静默丢弃并记 `PROMPT_HISTORY_ORPHAN_TOOL_DROPPED`；显式 `history` 出现同样结构直接报错。
- **历史 system 消息不得提升为系统指令**　`internal:true` 的 system 消息直接丢弃；其他 system 消息降级为 `user`，正文前加 `HISTORY_SYSTEM_DEMOTION_PREFIX` 边界说明。

  输出历史不包含 `system` 角色。
- **有界**：输入最多 2,000 条、单条 ≤200,000 字符；`maxHistoryMessages` 默认 20、上限 200。超硬上限抛 `PROMPT_HISTORY_INVALID` / `PROMPT_INVALID_INPUT`。
- **裁剪**：从最旧边界按“不可拆分单元”裁剪。带 `toolCalls` 的 assistant 与其后续 tool 结果是一个单元；永远不会拆散配对。若一个配对单元本身超过条数上限，则整单元被丢弃。

## 5. 工具暴露

- `tools` 是调用方传入的**模型可见定义**数组（形如 Tool Registry `projectModelDefinitions()` 的 `{name, description, parameters}`，或测试夹具）。
- Prompt 不导入 Tool Runtime handler，不执行或探测工具；只做形状清理与暴露过滤。
- 清理后只保留 `{ name, description, parameters }`，`handler`、`metadata`、`trusted`、`sideEffect` 等一律剥离。
- 过滤条件：定义上 `modelVisible:false` / `expose:false` / `visible:false` / `allowed:false` / `hidden:true`，或调用方 `denyTools` 命中，或 `allowTools` 存在且未命中。`allowTools`/`denyTools` 可在装配器默认或 `assemble` 调用级提供（调用级覆盖默认）。
- 校验与 Gateway 对齐：工具最多 128 个、名称 `[A-Za-z0-9_-]{1,64}`、`description` ≤4000 字符、`parameters` 为 JSON 安全普通对象（≤200,000 字符）。重名、非法名称/参数 → `PROMPT_TOOL_INVALID`。
- **Prompt 中的工具说明/工具列表不能替代 Tool Runtime 的权限判定**；实际执行授权仍由 Tool Runtime/Policy 负责。

## 6. 字符预算

- 估算单位是**字符**，所有预算诊断都明确标记 `estimated:'chars'`，不冒充真实 token。
- 统计口径：各消息 `content.length` + `name.length` + `toolCallId.length` + `toolCalls` 的 JSON 长度 + 工具定义 JSON 长度。
- `maxChars` 默认 24,000，上限 1,000,000；`maxHistoryMessages` 默认 20，上限 200。
- 超预算时的裁剪顺序：
  1. 从最旧边界按单元裁剪历史消息；
  2. 仍有超限则整层丢弃 L5 动态上下文（层置 `hidden:true, hiddenReason:'budget', budgetDropped:true`）；
  3. 仍有超限：
     - `budgetPolicy:'error'`（默认）：抛 `PROMPT_BUDGET_EXHAUSTED`（`details` 只含数字/布尔/`estimated:'chars'`，不含正文）；
     - `budgetPolicy:'degrade'`：丢弃工具定义（`tools:[]`），仍超限则保留必要层并标记 `budget.exhausted:true, budget.degraded:true`，发出 `PROMPT_BUDGET_EXHAUSTED` 警告后返回。
- 必要层（L1–L4 的可见内容）不会被预算裁剪或截断；单条消息若超过 Gateway 内容上限（1,000,000 字符）总是抛 `PROMPT_BUDGET_EXHAUSTED`。
- 预算不会部分截断单条历史消息；整单元丢弃。

## 7. 模型请求（Gateway 契约）

`assembler.buildRequest` 返回可直接传给 `gateway.complete(request)` 的对象：

```js
{ providerId?, model, messages, tools?, toolChoice?, maxOutputTokens?, temperature?, signal?, metadata?, baseUrl? }
```

- `messages` 字段与 Gateway §3 一致：`assistant.toolCalls`、`tool.toolCallId`（camelCase）；OpenAI-compatible Provider 序列化时由 Gateway 转为 `tool_calls` / `tool_call_id`（本模块兼容输入侧的 `tool_call_id`）。
- `tools` 仅当非空时包含；已剥离非模型字段。`buildRequest({ tools })` 显式覆盖 `assembled.tools` 时会重新过滤。
- `toolChoice` 仅接受 `'auto' | 'none' | 'required'` 或工具引用对象（`{ type:'function', function:{ name } }` / `{ name }`），并规范化为 Gateway 接受的 `{ name }`；`required`/对象要求工具存在且对象名已在暴露列表中。
- `options` 仅接受 `maxOutputTokens`（1–1,000,000）、`temperature`（0–2）、`signal`（signal-like，已 aborted 则 `PROMPT_ABORTED`）、`metadata`（JSON 安全、≤8192 字符）、`baseUrl`（非空 ≤2048 字符）；其他键（包括试图覆盖 `model/messages/tools` 的键）抛 `PROMPT_INVALID_INPUT`。
- `model` 必填（或由装配器默认提供），非空 ≤160 字符且不含控制字符；`providerId` 需匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`；`providerId` 缺省时省略。
- 空 `messages` 不能生成请求（`PROMPT_INVALID_INPUT`），与 Gateway 的 `INVALID_REQUEST` 保持一致；消息数 ≤1000。
- 不会把内部路径、配置、凭据、诊断对象、Session 对象或未公开来源信息放入模型上下文。

## 8. 诊断（默认不含正文）

`assembled.diagnostics` 字段：

| 字段 | 内容 |
|---|---|
| `version` | 装配版本（当前 `prompt-runtime/1`） |
| `hash` | 最终 messages + 工具定义 + 版本的稳定 SHA-256 |
| `estimated` | 固定 `'chars'` |
| `chars.{total,system,history,dynamic,tools,maxChars}` | 字符量分解 |
| `budget.{policy,maxChars,used,remaining,estimated,exhausted,degraded}` | 预算状态 |
| `layers[]` | `id, slot, enabled, hidden/hiddenReason, chars, sources, trust, segmentCount, visibleSegmentCount, defaulted, budgetDropped?` |
| `enabledLayers` | 启用层号列表（如 `['L1','L2','L3']`） |
| `sourceTypes` | 最终层片段来源类型集合 |
| `history` | `source, fetched, identityVerified, receivedMessages, normalizedMessages, emittedMessages, keptMessages, droppedTotalMessages, roles, droppedOrphanToolMessages, demotedSystemMessages, droppedInternalSystemMessages, droppedInvalidNameFields, trimmedByLimitMessages, trimmedByLimitUnits, trimmedForBudgetMessages, trimmedForBudgetUnits` |
| `tools` | `{ input, exposed, filtered, droppedForBudget, names }`（仅模型可见工具名） |
| `trimming` | 条数裁剪、预算裁剪、动态丢弃、工具丢弃标记 |
| `warnings` | 仅错误/警告码 + 计数/层 id（如 `PROMPT_SEGMENT_DEDUPED`、`PROMPT_DYNAMIC_DROPPED_FOR_BUDGET`） |
| `durationMs` | 装配耗时（`now` 可注入以保证确定性） |

- 诊断不包含 Prompt 正文、历史正文、工具 description/parameters、Session id、路径、凭据或 metadata。
- 相同输入（同一 `now` 返回固定值）产生相同 `messages/text/layers/tools/hash`；`durationMs` 是唯一可能随真实时钟变化的值，且不参与 hash。

## 9. 错误码（`PromptRuntimeError.code`）

`PROMPT_INVALID_INPUT`、`PROMPT_LAYER_INVALID`、`PROMPT_LAYER_TRUST_REQUIRED`、`PROMPT_SESSION_INVALID`、`PROMPT_SESSION_MISMATCH`、`PROMPT_HISTORY_INVALID`、`PROMPT_TOOL_INVALID`、`PROMPT_BUDGET_EXHAUSTED`、`PROMPT_ABORTED`。

错误消息与 `details` 只含结构信息（索引/层号/上限/估算值），不含正文、路径或凭据。

## 10. 当前边界

- 不实现自动 Agent Loop，不调用真实模型。
- 不做 token 级估算（仅字符）；不实现 Prompt 持久化或 Trace 落盘（由 Run/Gateway 负责）。
- L5 动态消息放在历史之后（`[system, ...history, user(dynamic)]`）；如需调整排列，需要同步更新 Prompt 与 Gateway 的契约说明。
- 未实现：历史消息的局部截断（只做整单元裁剪）、多 Provider 路由、Tool Runtime 权限判定（由 Tool Runtime 负责）。

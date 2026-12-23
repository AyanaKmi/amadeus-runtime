# Prompt 分层契约

Prompt 结构契约覆盖从片段输入到文本输出的三个环节。

1. **归类**　确定片段所属层级、桶与允许的内容类型。
2. **装配**　按约定校验和排序片段，渲染模型可读的文本。
3. **追踪**　将渲染后的文本区间映射回来源。

公开示例只使用占位符，不包含真实 Prompt 正文或真实人设。

## 目录

- `src/bot/prompt/contract/layers.js`：L1–L5 分层定义、头部/尾部常量、配置归一化与校验；
- `src/bot/prompt/contract/plan.js`：B0–B5 桶、segment 注册表、作用域/编辑/版本策略与计划校验；
- `src/bot/prompt/contract/provenance.js`：来源字段投影；
- `src/bot/prompt/contract/facts.js`：`RuntimeFacts` 字段与校验；
- `src/bot/prompt/contract/profiles.js`：Profile 契约、套记录、会话绑定与增长字段策略；
- `src/bot/prompt/assemble/layers.js`：层组合、文本渲染与来源区间；
- `src/bot/prompt/assemble/order.js`：层内 segment 顺序解析；
- `src/bot/prompt/resolve/merge.js`、`hash.js`：Profile 多层合并解析与内容哈希；
- `src/bot/prompt/postprocess/pipeline.js`：固定顺序后处理阶段与最终消息哈希；

## L1–L5 分层

`PROMPT_LAYER_DEFS` 定义五个层，按固定顺序排列：

| 层 ID | 序号 | 角色 | 主要职责 |
|---|---:|---|---|
| `identity` | 1 | system | 身份、角色与人格基础 |
| `safety` | 2 | system | 安全、权限与行为边界 |
| `tools` | 3 | system | 工具与能力说明 |
| `personal` | 4 | system | 个人资料与个性化片段 |
| `dynamic` | 5 | user | 动态上下文 |

每层包含可编辑范围、头部文本与间隙规则等元数据；公开仓库只展示结构与元数据，不包含实际 Prompt 文案。

`layers.js` 还提供：

- `normalizePromptLayerConfig()` / `validatePromptLayerInput()`：分层配置归一化与输入校验；
- `validateToolSwitches()`：工具开关与工具 ID/类别的校验；
- `toolSwitchState()` / `toolSwitchStateToken()`：工具开关状态与稳定 token；
- `makePromptLayerSegment()`：规范化 segment 工厂；
- 字符上限常量（用于配置覆盖、安全/表达/协议片段、单个/多个 block）。

## B0–B5 桶与 Segment 契约

`plan.js` 用桶描述 Prompt 片段的缓存与归属：

| 桶 | 键 | 问题 | 归属 | 缓存 |
|---|---|---|---|---|
| B0 | `identity` | 我是谁 | system/owner | 是 |
| B1 | `safety` | 我不能做什么 | system/owner | 是 |
| B2 | `participation` | 怎么参与和表达 | system/config/chat | 是 |
| B3 | `user` | 用户有没有资料 | user | 是 |
| B4 | `tools` | 我有什么工具 | run | 是 |
| B5 | `run` | 这一轮要做什么 | run | 否 |

- `SYSTEM_BUCKETS` 为 B0–B4，`RUN_BUCKETS` 为 B4–B5；
- 每个 segment 契约包含 layer、bucket、owner、stability、order、scope、编辑策略、版本策略等元数据；
- `validatePlan()` 与 `validateContracts()` 校验注册表一致性与顺序约束；
- `resolveSegment()`、`bucketOf()`、`contractOf()`、`sortSegmentIds()`、`planHash()` 为上层提供只读查询与确定性排序/哈希。

## 装配与来源追踪

```text
normalize segments
      │
      ▼
orderPromptLayerSegments(layerId, segments)
      │
      ▼
composePromptLayer({ id, segments })  ──►  promptLayersText(layers)
      │
      └─► promptLayerSegmentRanges(layers, text) ──►  segment → { start, end, chars }
```

- 段顺序由层内固定排序规则解析，未知顺序会明确失败；
- 隐藏或无内容的 segment 不进入渲染文本；
- `promptLayerSegmentRanges` 将每个可见 segment 映射回最终文本中的精确字符区间，支持来源定位与审计；
- `segmentProvenance` 只投影来源字段。

## 占位生成器

`src/bot/prompt/placeholders.js` 提供通用占位生成器：

- `PLACEHOLDER_TOKENS`：`<PERSONA_NAME>`、`<PERSONA_PROMPT>`、`<SYSTEM_PROMPT>`、`<ROLE_CARD>`、`<CORPUS_TEXT>`；
- `placeholderPromptLayers()`：返回 L1–L5 五层的占位 segment 结构；
- `renderPlaceholderPrompt()`：渲染只包含占位符的 Prompt 文本。

生成器不包含任何真实 Prompt 文案，用于示例、测试与本地演示。

## 占位与验证

公开测试与 smoke 使用占位 Prompt，例如：

```js
composePromptLayer({
  id: 'identity',
  segments: [{ id: 'identity.base', content: '<PERSONA_PROMPT>' }]
});
```

规则：

- 不在文档、示例、测试或源码默认值中写入真实人设、真实系统 Prompt 或私人语料；
- 所有身份/聊天示例使用 [占位与隐私规则](../placeholder-policy.md) 中的占位符；
- Profile 解析按 shared → user → owner 顺序合并，并由调用方提供的门禁决定是否启用用户层；只做纯合并，不读配置或存储；
- 后处理管线固定为 expression → skill-hook → review，未接线阶段显式记录 skipped，阶段失败中止后续阶段并抛回原错误；
- 当前模块只覆盖契约、纯解析与结构装配，不包含场景模板正文、真实角色/隐私适配器、Prompt 持久化与完整运行时装配。

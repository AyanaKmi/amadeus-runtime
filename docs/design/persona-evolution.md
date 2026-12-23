# Persona Evolution

Persona Evolution 将角色变化划分为证据、提案、审核和版本管理。自动反思只能产生候选，运行中的人格不会因此自动改变。

**公开版**提供状态契约、审核准入、身份治理基础，以及使用占位数据的角色与人格策略、版本存储和投影。完整人格服务、提案生成与管理界面未公开。

## 当前公开的相关契约

| 模块 | 与 Persona Evolution 的关系 |
|---|---|
| `src/bot/growth/schema.js` | 定义 `roleProfiles`、`roleProposals`、`roleUsages`、`roleReceipts`、`personalityChanges`、`personalitySources`、`personalitySetPolicies`、`personalitySetWithdrawals`、`promptSyncOutbox` 等状态集合及证据撤回清理 |
| `src/bot/review/policy.js` | 定义回顾/反思生成的时间、证据数量、争议与回退准入策略 |
| `src/identity/person.js`、`src/identity/governance.js` | 提供主体/身份引用与治理快照，为“谁的人格/授权范围”提供基础 |
| `src/bot/prompt/` | 提供分层 Prompt 契约、Profile 契约/解析、占位生成器（`placeholders.js`）与通用 revision 存储，人格内容不得以真实 Prompt 形式进入公开仓库 |
| `src/bot/roles/policy.js`、`role-segment.js` | 角色风格策略、配置校验与投影段拼装 |
| `src/bot/roles/personality-policy.js`、`personality-sources.js` | 人格策略/计划/评估/摘要校验（身份常量仅占位符 `<PERSONA_PROMPT>`）与只读证据来源读取 |

## 目标原则

1. **证据来源**　每项变化必须能追溯到材料、经历、认识或行为案例。
2. **提案审核**　候选变化先记录为 proposal/change，经显式审核后才能成为新版本。
3. **版本回退**　角色和人格版本不可变，保留父子关系与回退路径。
4. **来源撤回**　证据被删除或撤回后，按契约标记相关认识、提案与版本，或使其失效。
5. **公开范围**　仅提供通用机制与结构，不包含个人语料、真实人设或真实 Prompt。
6. **生效条件**　自动研究与反思不得绕过审核，直接改写运行中的人格。

## 状态契约与占位模型

`src/bot/growth/schema.js` 中的相关字段用于承载演化流程的持久状态：

```text
evidence / materials
  └─ insights (candidate → supported / contested / rejected / revised / superseded)
       └─ role proposals / personality changelog
            ├─ version + parent + reason + evidenceRefs
            ├─ policy / grants / withdrawals
            └─ sync outbox（投影到后续 Prompt 版本）
```

占位示例（不包含真实人设）：

```json
{
  "roleProfiles": [{ "id": "<PROFILE_ID>", "version": 0, "prompt": "<PERSONA_PROMPT>" }],
  "roleProposals": [{
    "id": "<PROPOSAL_ID>",
    "baseVersion": 0,
    "status": "candidate",
    "evidenceRefs": ["<INSIGHT_ID>"],
    "diff": "<PERSONA_PROPOSAL>"
  }],
  "personalitySources": [{ "id": "<SOURCE_ID>", "status": "active" }]
}
```

说明：上述字段名来自当前状态 schema；具体服务行为与数据结构可能在后续实验版本中调整。

## 与 Prompt 分层的关系

人格/角色演化最终投影到 Prompt 分层中的身份/个人段，但公开仓库要求：

- 不公开真实人设正文、真实 Prompt 或私人语料；
- 文档与示例只使用 `<PERSONA_NAME>`、`<PERSONA_PROMPT>`、`<ROLE_CARD>` 等占位符；
- 角色版本只通过契约描述，不把非公开 Prompt 文本写入公开代码或测试；
- 运行时 Prompt 装配仍以 [Prompt 分层契约](prompt-layers.md) 的结构为准。

## 当前未包含

- 完整 PersonalityService / 人格控制面与状态机接线；
- 人格提案生成、审核 UI、回滚 API；
- Prompt 同步 outbox 的运行时消费者；
- 真实人设、真实 Prompt、成长报告模型生成与观察服务。

已公开的相关服务基础包括：`src/bot/growth/service.js`（GrowthService）、`src/bot/growth/prompt-outbox.js`（跨存储 Prompt 意图 outbox 的幂等入队与错误分类）、`src/bot/review/` 证据 manifest 与审核服务、`src/bot/roles/` 角色/人格策略、`src/bot/prompt/placeholders.js` 占位生成器以及 `src/observability/` 有界 trace/日志基础。

未公开部分不作为当前可用能力承诺，将在保持上述原则与占位规则的前提下逐步补齐实现与离线契约测试。

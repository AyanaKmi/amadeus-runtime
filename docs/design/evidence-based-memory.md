# Evidence-based Memory

Evidence-based Memory 将长期记忆分为四个阶段。

**原始材料 → 经历 → 候选认识 → 审核与使用**

每条认识都需要保留证据来源。撤回原始材料时，依赖该材料的认识也要能随之失效。

公开版提供状态 schema、证据清理规则和审核与生成策略契约。真实语料、真实 Prompt 和完整模型生成服务未公开。

## 当前公开模块

| 文件 | 职责 |
|---|---|
| `src/bot/growth/schema.js` | 成长/记忆状态结构、设置校验、文本脱敏、场景分类、证据撤回清理 |
| `src/bot/review/policy.js` | 表扬/回顾/反思文档的生成设置、指纹与生成准入决策 |
| `src/storage/cognition/schema.js` | Profile / Growth / Memory 认知文档的 SQLite schema 与版本升级契约 |

## 已公开服务与持久化

除状态 schema 与审核策略外，当前还公开了以下可离线运行的服务/存储：

- `src/bot/growth/file-store.js`：`GrowthFileStore` 单进程事务适配器（容量检查、revision 递增、串行事务；持久化后端为 SQLite `cognition_documents[growth]`）；
- `src/bot/growth/service.js`：`GrowthService` 业务层（材料准入、提案/审核、投影断言、证据撤回与概述；个人范围过滤通过显式参数注入）；
- `src/bot/growth/synthesis.js`：`validateSynthesis()` 将模型输出视为候选提案，每条证据必须来自给定材料原文且长度有界；
- `src/bot/review/evidence.js`：`buildEvidence()` / `resolveEvidence()` / `validateReport()`，基于带 stamp 的证据 manifest 做报告校验与证据回溯；
- `src/bot/review/repository.js` / `service.js`：GrowthReviewService 与持久化/生成准入的端口化接线（不直接依赖 HTTP、模型 SDK 或聊天运行时）；
- `src/storage/memory/`：SQLite 记忆存储入口 `openMemoryStorageSync()`、`MemoryRepository` 与 schema（唯一运行时权威）；`src/bot/memory/json-repository.js` 提供行为一致的 JSON 适配器；
- `src/bot/memory/model.js`：成员逻辑键编码（`memberKeyFor`）与旧生成键识别（`legacyMemberKeyFor`）；
- `src/bot/memory/store.js`：`MemoryStore` 的缓存、追加、查询、成员视图与 profile 键统一使用逻辑成员键；
- `src/storage/cognition/repository.js` / `store.js`：认知文档 Repository 与 `SqliteDocumentStore`，支持 revision/CAS、历史压缩/保留与索引重建；
- `src/bot/prompt/placeholders.js`：只输出占位符的 Prompt 骨架生成器。

SQLite 相关模块使用 Node.js 内置 `node:sqlite`，声明要求 Node.js ≥ 22.5（当前仅 Windows / Node.js 24.15.0 实测，其余版本未认证）。

## 成员键与旧数据兼容边界

通用 `MemoryStore` 在同一会话内曾因非数字 `userId` 的归一化方式产生成员键碰撞；当前实现已修复并保留保守的旧数据读取边界：

- **新写入无碰撞**　纯数字 ID（长度 ≤ 200）保留历史裸数字键（`01234` 与 `1234` 仍为不同身份）；非数字 ID 使用可逆无碰撞编码 `u2_` + UTF-8 小写 base32，超过 200 字符时使用域分离 SHA-256 的 `u2h_` 前缀；无 ID 名称键使用 `_n2_` / `_n2h_`。

  旧 `u_` / `_n_` 生成键仅用于兼容读取识别，不与新键命名空间相交。
- **JSON 旧数据**　重新载入旧文件时，原本按原始 `userId` 分开的成员可恢复为不同新成员键；旧 `_meta.json` 的 history/ref 仅在内容摘要唯一匹配成员文件且 `platformUid` 与旧公式一致时重构映射并保留 `pending_review` 等状态。

  无 owner 证据的旧 profile 键保持原样、不归属任何新键；无法证明的旧引用标记为未解析，`identityRefsState` 返回 `complete: false` 使相关召回失败关闭。

  首次正常写入前会将原始 `_meta.json` 备份到 `memory/backups/<chatDir>/_meta.legacy-<摘要前12位>.json`；备份路径不可写时在任何文件变更前失败阻断。
- **SQLite 旧数据**　旧生成键行仅在“单 owner 且 active 投影 `user_id` 与 `member_json` 一致”时可按旧键原位兼容读写（不重写持久键）；混合或不一致旧行判定为 `legacy-ambiguous`，从正常成员投影与列表隐藏，`verify()` 报告 `legacy-member-mixed-users` / `legacy-member-projection-mismatch`，对歧义身份的写入、删除与 profile 写入抛出 `MEMORY_LEGACY_MEMBER_AMBIGUOUS` 并阻断，不覆盖原始行。

  旧 refs 行保留原 `impression_id` 与 `platform_uid`，不猜测迁移到新键。
- **不自动迁移**：当前不执行自动旧库迁移，不承诺生产数据自动升级；旧原始数据保留。若发布对象可能包含旧版 SQLite 碰撞数据，需 Owner 决定迁移、清空或隔离策略后再处理。

## 证据与认识模型

`emptyState()` 定义当前状态骨架，主要集合：

- **证据与摘要**：`materials`、`episodes`、`insights`、`usages`、`tombstones`；
- **建议与报告**：`suggestions`、`reports`、`reviewJobs`、`behaviorCases`；
- **观察与角色**：`observation*`、`role*`；
- **人格与 Prompt 同步**：`personality*`、`promptSyncOutbox`、`promptPersonalityOutbox`。

核心枚举：

- `EPISTEMIC`：`candidate` / `supported` / `contested` / `rejected` / `revised` / `superseded`；
- `ACCESS`：`active` / `dormant` / `archived`；
- `CONTEXTS`：`any` / `casual_chat` / `personal_disclosure` / `explicit_help_request`。

约束要点：

- `settings()` 对批次、间隔、保留天数、投影长度等做上下界夹取；
- `settingsPatch()` 拒绝未知字段和越界值；
- `cleanText()` 只接受有界纯文本，并对疑似凭据（如 `sk-...`、Bearer、`api_key=` 等）和 URL 做脱敏，不声称能识别所有秘密；
- `sceneOf()` 仅作为本地文本场景提示的简单启发式，不是隐私分类器。

## 证据撤回与级联清理

`purgeMaterials(state, ids, now)` 是纯函数，删除指定材料时同步处理派生数据：

```text
materials M
  └─ episodes whose evidence references M
       └─ insights whose evidence/counter-evidence references those episodes
            ├─ supersedesId / replacementId 家族闭包
            └─ usages referencing affected insights
  └─ jobs referencing removed materials → cancelled / evidence-revoked
  └─ tombstones recorded for removed source keys（90 天过期）
```

返回值统计被移除的 `materials`、`episodes`、`insights` 数量；tombstones 超过 4096 条时记录 `captureAfter` 水位。

## 审核与生成准入

`review/policy.js`：

- `KINDS = ['digest', 'review', 'reflection']`；
- `reviewSettings()` 对生成开关、间隔、最少材料/案例、保留天数等做边界夹取；
- `reviewToken()` / `fingerprint()` 使用 SHA-256 生成稳定指纹；
- `generationDecision(snapshot, last, config, now, automatic)`：
  - 无材料/案例 → `no-evidence`；
  - 指纹未变化 → `unchanged`；
  - 手动触发 → `manual`；
  - 自动模式根据新证据、最小间隔、反思所需案例数、争议认识（`contested`）或回退时间窗口判断是否生成；
  - 只返回决策与原因，不调用模型。

## 认知存储 Schema

`storage/cognition/schema.js` 定义认知文档持久化结构：

- 领域：`profiles` / `growth` / `memory`；
- `COGNITION_COLLECTIONS` 列出各领域需要索引的集合；
- 版本记录 `COGNITION_MIGRATIONS`：当前为单一 baseline v1（`cognition:1:baseline`），创建文档、索引与历史表及索引；
- `COGNITION_TABLES` 与历史保留上限 `COGNITION_HISTORY_LIMIT = 50`；
- 文档级快照 + 索引投影，支持历史版本与重建索引；
- `CognitionRepository` 提供文档读写、revision/CAS、修订列表与历史压缩（`compressHistory`）/裁剪（`pruneHistory`）、索引重建与查询；
- `SqliteDocumentStore` 提供 `load/save/importDocument` 文档存储适配，为 `GrowthFileStore` 等文档存储提供统一持久化。

## 占位示例

```json
{
  "materials": [{ "id": "<MATERIAL_ID>", "sourceKey": "<SOURCE_KEY>", "text": "<CHAT_EXCERPT>" }],
  "episodes": [{ "id": "<EPISODE_ID>", "evidence": [{ "materialId": "<MATERIAL_ID>" }] }],
  "insights": [{ "id": "<INSIGHT_ID>", "evidenceIds": ["<EPISODE_ID>"], "counterEvidenceIds": [], "epistemic": "candidate" }]
}
```

## 当前未包含

- 生成模型调用链与真实 Prompt/语料（只保留 `generate` 端口与占位骨架）；
- 完整观察、角色/人格服务控制面与运行时装配；
- 隐私授权 API 路由与控制台界面；
- 真实用户数据升级脚本与生产部署脚本；旧版本数据不做自动迁移或回填，旧 SQLite 碰撞歧义行仅隔离不改写不删除（见上文兼容边界）。

# Identity Continuum

Identity Continuum 将外部账号引用与 Person 身份分开管理。主体与别名记录关联关系，治理快照用于识别冲突。身份关联需要可追溯、可合并、可撤回。

- **公开实现**　身份引用、Person 服务与快照治理契约。
- **未公开**　真实用户数据、默认人设与完整隐私存储后端。

## 当前公开模块

| 文件 | 职责 |
|---|---|
| `src/identity/references.js` | 账号引用、会话引用、临时身份与来源锚点的规范化与比较 |
| `src/identity/person.js` | `PersonService`：基于注入 repository 的 Person/账号/名称/主体/Tag 领域服务 |
| `src/identity/governance.js` | `buildIdentityGovernance`、`personSnapshot`、`subscriptionSnapshot`：只读快照与冲突检测 |
| `src/identity/names.js` | 称呼规范化、作用域解析与显示名投影（只解析 alias/remark） |
| `src/identity/tags.js` | Tag 规范化、提交/确认/撤销与按作用域展开候选 |
| `src/identity/claims.js` | 主体声明队列：claimed / confirmed / revoked 与所有者冲突预检 |
| `src/identity/resolution.js` / `person-handle.js` | 只读身份解析服务与进程内 PersonService 句柄 |

## 身份引用模型

`references.js` 提供纯函数与冻结对象：

- `makeAccountRef({ platform, id, namespace, scope, observedVia })`：
  - `namespace='platform'`：平台稳定账号；`scope` 必须为空；
  - `namespace='connection'`：仅在 `scope.connectionId` 内有效；
  - `namespace='chat'`：仅在 `scope.chatKey` 内有效；
- `tryAccountRef()` / `isAccountRef()` / `accountRefKey()` / `sameAccountRef()`：安全解析与稳定比较键；
- `makeChatRef({ platform, kind, id, connectionId })` / `isChatRef()` / `chatRefKey()`：会话引用；
- `makeProvisionalIdentity({ platform, displayName, connectionId, source })` / `isProvisional()`：缺少稳定账号时的临时身份，只携带来源锚点（`chatKey` + `mid`/`resId`/`nodeIndex`），不猜测 stable 账号。

设计约束：

- ID 保持原值，只做类型/非空校验，不 trim、不转换大小写；
- `accountRefKey`/`chatRefKey` 只用于内存比较，不写入持久化身份；
- 平台 ID 属于外部平台账号引用，不等同于 Person 身份。

## PersonService

`PersonService` 是只依赖 `references.js` 的领域服务，存储通过构造参数注入的 `repository` 访问，不直接依赖 SQLite、渠道或业务模块：

- `resolveAccount(accountRef)`：仅接受 `namespace='platform'` 的稳定平台账号；未确认时返回 `null`；
- `resolveById(personId)`：解析当前 canonical Person，并保留合并前 `sourcePersonId`；
- `listView` / `createPerson` / `listPersons` / `recordName` / `findNamesByName` / `listResolvableNames` / `counts`；
- `confirmAccount`、`transferAccount`、`revokeAccount`、`mergePersons`、`unmergePerson`、`splitAccount`；
- `linkSubject`、`revokeSubject`、`listSubjectClaims`、`subjectOwners`；
- `listTags`、`addTag`、`revokeTag`；
- 写入方法统一通过 `#write` 注入 `now`；`splitAccount` 可通知观察回调但不阻塞业务；
- 固定错误码如 `PERSON_INVALID`、`PERSON_INVALID_ACCOUNT_REF`、`PERSON_UNSTABLE_ACCOUNT_REF`、`PERSON_SERVICE_UNAVAILABLE`。

## 治理快照与冲突检测

`governance.js` 只读**投影**输入快照，不修改数据、不自动修复冲突：

```text
persons + accounts + names + subjectLinks + subjects + aliases
        │
        ▼
buildIdentityGovernance()
        │
        ├─ conflicts[]（severity: conflict / notice）
        └─ persons[] + counts
```

主要冲突码（`GOVERNANCE_CODE`）：

- `SUBJECT_MULTI_OWNER`；
- `ACCOUNT_MULTI_PERSON`；
- `SUBJECT_LINK_MISSING`；
- `SUBJECT_WITHOUT_IDENTITY`；
- `ALIAS_TARGET_MISSING` / `ALIAS_TARGET_AMBIGUOUS`；
- `PERSON_MERGE_TARGET_MISSING` / `PERSON_MERGED`；
- `ACCOUNT_UNCONFIRMED`；
- `SUBSCRIPTIONS_UNAVAILABLE`。

辅助函数：

- `personSnapshot(personService, { limit })`：从服务读取 Person/账号/名称/主体视图；
- `subscriptionSnapshot(handle)`：从可选控制面读取主体/别名快照，未就绪时返回 `subscriptionsAvailable: false`。

## 占位示例

```js
import { makeAccountRef, makeChatRef, makeProvisionalIdentity } from '../src/identity/references.js';
import { buildIdentityGovernance } from '../src/identity/governance.js';

const account = makeAccountRef({ platform: '<PLATFORM>', id: '<PLATFORM_UID>' });
const chat = makeChatRef({ platform: '<PLATFORM>', kind: 'private', id: '<CHAT_ID>' });
const provisional = makeProvisionalIdentity({
  platform: '<PLATFORM>',
  displayName: '<MEMBER_NICKNAME>',
  source: { chatKey: 'local:<OWNER_ID>', mid: '<MESSAGE_ID>' }
});

const governance = buildIdentityGovernance({
  persons: [{ personId: '<PERSON_ID>', mergedInto: null }],
  accounts: [{ personId: '<PERSON_ID>', platform: '<PLATFORM>', platformUid: '<PLATFORM_UID>', state: 'confirmed' }],
  subjects: [{ subjectId: '<SUBJECT_ID>', displayName: '<SUBJECT_NAME>', identities: [{ kind: 'platform', externalId: '<PLATFORM_UID>' }] }],
  subjectLinks: [{ personId: '<PERSON_ID>', subjectId: '<SUBJECT_ID>', relation: 'owns', state: 'confirmed' }]
});
```

## 隐私与资料 schema

- `src/bot/privacy/schema.js`：私密/群组范围设置、用途开关与资料空间校验（个人版模式值已中性化为 `default` / `scoped`）；
- `src/bot/privacy/notes.js` / `message-filter.js`：时间感知附注与忽略前缀过滤；
- `src/bot/profile/schema.js` / `workflow-profile-schema.js`：用户资料与人设历史的格式校验、旧版存档兼容升级，以及工作流 profile 授权/版本/回执校验（使用通用 `SUBJECT_ID` 命名与 `admin` 角色）。

## 当前未包含

- PersonRepository 的持久化实现与数据库升级；
- 账号确认/合并的 HTTP API 或 UI；
- 真实用户身份数据、平台授权、隐私声明与撤回流程；
- 与 Prompt/人设投影的完整运行时装配。

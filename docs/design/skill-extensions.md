# Skill 扩展基础

| 职责 | 公开组件 |
| --- | --- |
| 声明与生命周期 | manifest 规范化、`SkillManager` |
| 注册与查询 | Skill 注册表、能力注册表、Registry 端口 |
| 管理展示 | 只读工具管理投影 |

调用方显式创建实例。组件不扫描仓库或用户目录，不自动加载或执行扩展，不接触真实业务或生产配置。

`skills/config.js` 为公共运行时配置 `src/runtime/public-config.js` 提供读写辅助。调用方应显式决定是否启用写入入口。

## 目录

- `src/capabilities/extensions/skills/manifest.js`：manifest 规范化与可用性判断；
- `src/capabilities/extensions/skills/manager.js`：`SkillManager`（四层状态、能力提供者、hooks、错误隔离/超时、实例 dispose）；
- `src/capabilities/extensions/skills/registry.js`：Skill 注册表；
- `src/capabilities/extensions/skills/capabilities.js`：能力注册表；
- `src/capabilities/extensions/skills/errors.js`：错误类型与错误码；
- `src/capabilities/extensions/skills/config.js`：公共运行时配置（`src/runtime/public-config.js`）读写辅助；未传 `app` 时读取默认公共配置，`setSkillConfig` / `setSkillEnabled` 会更新公共运行时配置；
- `src/capabilities/extensions/tool-registry.js`：实例级 Tool Registry；
- `src/capabilities/extensions/registry-port.js`：工具 Registry 显式实例端口（不做策略/存储/可用性计算）；
- `src/capabilities/extensions/tool-management.js` / `tool-management-descriptions.js`：调用方快照驱动的只读工具管理投影与内置工具说明模型（不含执行器）。

动态 Plugin 宿主（`PluginLoader` / `extension-host`）暂缓发行，不在当前公开入口中；相关扩展加载能力不属于 Alpha1 的公开接口。

## Manifest 规范化

`normalizeManifest(raw, { fallbackId })` 返回 `{ manifest, problems }`：

- `id`：必须以字母/数字开头，只包含字母、数字、点、下划线、短横线；缺失或非法进入 `problems`；
- `name`、`version`、`apiVersion`：提供默认值；`apiVersion` 超过当前 `SKILL_API_VERSION`（当前为 1）进入问题列表；
- `enabledByDefault`：默认开启，`false` 显式关闭；
- `category`：`model | message | knowledge | media | utility`，非法值回落为 `utility` 并记录问题；
- `requires` / `capabilities`：去重，并自动去掉自依赖（依赖自身提供的能力）；
- `configSchema` / `settings` / `prompt`：规范化对象结构；
- `prompt.sections`：过滤空内容，`priority` 默认 50、上限 99；兼容 `prompt.instruction` 单段写法；
- `deprecated`：布尔标记。

`isManifestUsable(manifest, problems)` 在缺少 id 或 id 非法时返回 `false`；其他问题保留给上层决定降级或拒绝。

## SkillManager

`SkillManager` 是实例级管理器，必须显式创建；未注入 `configProvider` 时仅使用 manifest 默认值，不读取进程全局配置。

- 四层状态：loaded / enabled（显式 `configProvider` 或 `manifest.enabledByDefault`）/ available（`requires` 能力 + 同步 `available(ctx)`）/ active；
- `register(skill)` / `unregister(id, { expectedSkill })` / `activate` / `deactivate` / `dispose` / `close()`；
- 能力提供者：`getCapabilityProviders` / `hasCapability` / `explainCapability`；单提供者能力冲突拒绝；
- hooks：默认 5s 超时、父 `AbortSignal`、单个 hook 异常隔离；
- 配置视图：`settingsOf` / `settingsView`（密钥字段掩码）。

## SkillRegistry / CapabilityRegistry

`SkillRegistry` 维护注册顺序、重复 id 原位替换、`forHook(name)` / `forPrompt()` 索引。`CapabilityRegistry` 支持同一 owner 原位覆盖、`null` 占位、`removeOwner(ownerId)` / `clear()`。

## Registry 端口

`createToolRegistryPort({ registry })` 把显式实例 Registry 适配为 `register/get/list/snapshot/unregister(id, expectedDefinition)/subscribeChanged/notify/epoch` 最小端口；`unregister` 带对象身份所有权校验，不能凭 id 删除外来或新定义。端口不调用策略、不计算可用性。

```js
import { createToolRegistry } from './src/capabilities/extensions/tool-registry.js';
import { createToolRegistryPort } from './src/capabilities/extensions/registry-port.js';

const registry = createToolRegistry({ skills: null });
const port = createToolRegistryPort({ registry });
```

`agent-runtime` 仍只执行调用方显式传入的 `tools[]`，不会自动消费全局或实例注册表。

## 信任与安全边界

- 当前公开能力不执行动态扩展加载；Skill 描述与注册表数据应按调用方信任输入处理；
- 若后续提供动态扩展宿主，被加载的扩展会在宿主 Node 进程中运行，属于受信代码，无沙箱隔离；访问 fs/network/process 的能力不受工具策略限制；
- 扩展权限声明只能门控宿主提供的受控 API（如 `api.fetch`），不能限制模块直接访问全局能力；
- 扩展工具不得覆盖受控或外来同 id 工具，冲突应直接拒绝且不继承原定义信任；
- 公开仓库不附带真实业务扩展；示例与测试使用纯本地计算合成扩展与临时目录。

## 当前未包含

- 动态 `PluginLoader` 与 `extension-host`（暂缓）；
- 将扩展工具自动接入 `src/agent-runtime` 模型工具循环的桥接；
- 默认扫描目录、自动启用/自动执行用户目录扩展、安装器或权限审批 UI；
- 进程/容器级沙箱或权限隔离。

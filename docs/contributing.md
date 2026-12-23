# 贡献指南

项目处于实验性 Alpha 阶段，欢迎改进公开核心模块、离线测试、文档与占位示例。

提交前请阅读[占位与隐私规则](placeholder-policy.md)、[安全边界](security.md)和[架构总览](../ARCHITECTURE.md)。

## 欢迎的贡献

- 修复公开模块中的缺陷或补充离线测试；
- 改进文档、架构说明与示例；
- 在不破坏契约边界的前提下补充通用基础能力；
- 提出关于工具治理、本地持久化、检索证据与规则模块的改进建议。

## 硬性规则

提交内容不得包含：

- 真实隐私内容、聊天记录、账号标识、昵称、消息 ID 或本机路径；
- 真实 API Key、Token、Cookie、凭据或配置备份；
- 真实人设、真实 Prompt、私人语料或角色卡原文；
- 第三方协议端、客户端二进制、安装包、便携包或自动下载/执行脚本；
- 指向内部文档、内部证据目录或未公开仓库的链接；
- 未说明用途的重依赖或未经审查的二进制资源。

## 代码与测试约定

- 优先纯函数、纯数据结构和单向依赖；
- 错误返回固定错误码与有界字段，不携带敏感输入或原始响应；
- 新行为附带最小离线测试，并接入 `npm test` 或对应聚焦脚本；
- 测试与示例登记在 `scripts/test-manifest.mjs`，由 `scripts/run-tests.mjs` 按组顺序执行；不要在其他入口重复维护长命令链；
- 不修改与当前改动无关的模块与文档；
- 文档只写当前可验证事实；计划内容明确标注为后续方向；
- 所有示例与测试使用合成数据或占位符，不引入真实网络请求或真实数据。

## 测试入口与环境

- 默认 `npm test` 只运行离线集合（测试与示例）；计划查看可执行 `node scripts/run-tests.mjs --group default --list`，该命令不执行测试。
- 聚焦别名保留独立入口：`npm run smoke`、`npm run test:contracts`、`npm run test:api`、`npm run test:examples`、`npm run test:architecture`、`npm run test:rules`、`npm run test:extensions`、`npm run test:integration`、`npm run test:runtime` 等；组名定义在 `scripts/test-manifest.mjs`。
- `npm run test:examples` 仅运行 `test:api` 对应的 5 个公开 API 示例（tool-environment / retrieval / document-rag / chat-storage / task-rules）；其余示例按各自 `example:*` 入口或默认组运行。
- 运行器遇到失败或启动错误会立即停止，后续项标记为未运行；子进程退出码为 0 只代表进程成功退出，断言数量与子进程内部的跳过分支不会被运行器改写为通过。
- 环境声明为 Node.js ≥ 22.5（根 `package.json` 与 `engines` 未因文档调整而改变）；当前仅 Windows / Node.js 24.15.0 实测，Node.js 22.5–24.14 与其它平台未认证，不宣称 22.5 已通过。CI 使用 Node 24。offline 任务（Node 24）运行 `npm test`、`npm run test:architecture` 与 `npm run check:public`；架构自检只验证清单与运行器契约，不进入默认 62 项集合。部分默认项依赖内置 `node:sqlite`；`test/showcase-display-unit.mjs` 使用 TypeScript 类型剥离，由 Node 24 的 Console 任务单独运行，不在默认链中。
- 真实模型、外部服务、Console 前端依赖测试与可选实验（`test:labs`、`lab:*`、`test:console` 等）不属于默认离线集合。`test/ma12-04-b4-python-tools.mjs` 在缺少本地 Python 时会跳过其中的真实 Python 分支并保留其余检查；`example:document-worker` 与 `example:python-lab` 需要本地 Python，也不在默认链中。
- 源码 ZIP 不含 `.git`：在解压目录内使用 `npm test`、`npm run smoke`、`npm run check:public` 等离线自检。`npm run check:release` / `npm run check:release:full` 面向维护者的 Git 仓库：它从 `HEAD` 建立临时快照与干净克隆后验证，不适用于无 `.git` 的源码 ZIP。

## 提交前检查清单

- [ ] `npm test` 通过；
- [ ] `npm run smoke` 通过；
- [ ] 新增/修改模板或 Runtime 契约时 `npm run test:contracts` 通过；
- [ ] 修改测试清单、运行器或测试入口时 `npm run test:architecture` 通过；
- [ ] 涉及对外示例时 `npm run test:examples`（5 个 API 示例）或 `npm run test:api` 通过；
- [ ] `npm run check:public` 通过（脱敏、内部路径扫描与 Markdown 相对链接）；
- [ ] 修改 `showcase/console/` 时 `npm run build:console` 与 `npm run test:console` 通过，并运行 `node test/showcase-display-unit.mjs`；
- [ ] 涉及工具、存储、交付或订阅规则时运行对应聚焦脚本（如 `npm run test:rules`、`npm run test:extensions`）；
- [ ] 没有真实凭据、个人数据或第三方协议内容；
- [ ] 文档链接有效，且与实现一致。

## 沟通方式

- 功能建议、缺陷与文档改进通过仓库 Issue / Pull Request 讨论；
- 涉及安全问题的内容不要公开提交，请先参考 [安全边界](security.md)。

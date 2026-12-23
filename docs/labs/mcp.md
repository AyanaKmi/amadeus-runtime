# MCP 纯核心与可选协议实验

正式 MCP 核心位于 `src/capabilities/mcp/`。可选实验项目 `labs/mcp/` 独立维护 `package.json` 和 `package-lock.json`。

实验依赖 `@modelcontextprotocol/client` 和 `@modelcontextprotocol/server` 2.5.0。根目录的 `npm ci` 不安装这些依赖。

## 正式 MCP 纯核心（无 SDK 依赖）

本仓库 `src/capabilities/mcp/` 提供正式可独立运行的纯核心：`config.js`（配置规范化，默认关闭且 fail-closed）、`execution.js`（执行规则）、`schema-measurement.js`（Schema 度量）与 `result-governance.js`（结果治理，保留已脱敏 `sources`）。这些模块不导入 MCP SDK，可在根 `npm ci` 后直接通过相对路径使用，默认不连接任何外部服务。

完整 SDK 客户端宿主、连接传输、fixture server 与动态发现尚未发布，不在根 `package.json` 的 `exports` 或依赖中；根 `package.json` 不声明这些 SDK 依赖。`labs/mcp/` 是独立可选实验子项目（需单独安装依赖），与正式纯核心分离。

## 可选实验子项目 `labs/mcp/`

- `labs/mcp/src/client-adapter.mjs`：MCP SDK v2 stdio Client Adapter 实验，支持 legacy/modern 协议握手、工具命名空间、schema 清洗、静态 allowlist、保守策略（`CONSERVATIVE_TOOL_POLICY`）、超时/取消、子进程 PID watcher 与强制清理；
- `server/fixture-server.mjs`、`server/bad-server.mjs`：实验内受控测试服务器；
- `test/run-mcp-lab.mjs` 与 `test/run-mcp-acceptance.mjs`：实验内 stdio 协议测试；
- `labs/mcp/src/markitdown-policy.mjs`、MarkItDown 沙箱 URI/`fileId` 策略与可选 Python 集成说明；二进制 fixture 均为自行构造的合成测试文档。

## 运行

```bash
# 在仓库根目录执行；首次安装该子项目依赖需要网络，或使用可用的本地 npm 缓存
npm ci --prefix labs/mcp
node labs/mcp/test/run-mcp-lab.mjs
node labs/mcp/test/run-mcp-acceptance.mjs
```

- **依赖来源与镜像提示**：`labs/mcp/package-lock.json` 中的依赖解析指向 `registry.npmmirror.com`（非默认 npm 官方 registry），当前**未对该镜像与依赖包作安全认证**；源码包不包含这些第三方依赖，首次安装需要网络，安装前请自行评估来源与风险；
- 安装子项目依赖后，也可在仓库根目录运行 `npm run lab:mcp:test` 与 `npm run lab:mcp:acceptance`。

实验覆盖全部功能与治理断言（需先安装子项目依赖）；SDK 协议握手使用本地 fixture 子进程，不访问真实外部 MCP Server；fetch 被禁用/静态扫描确认无外部调用；残留进程扫描为空。

## 安全边界与未实现

- 只使用仓库内受控 server；不连接真实外部 MCP、不使用生产凭据、不接受模型提供的任意可执行路径、不自动信任远端工具权限声明；
- MarkItDown 实时文档转换当前不可用（缺少可选 Python venv / `markitdown-mcp` 可执行文件；不自动下载）；
- 真实外部 MCP Server 与真实模型工具选择验收为 `NOT_RUN`；协议测试不等同于真实模型调用质量；
- MCP 协议交互是本地真实协议测试，模型调用为 Mock/合成，两者分开说明；
- **合成夹具与许可边界**：`labs/mcp/fixtures/files/sample.xlsx` 是随源码包分发的合成测试夹具，由 `openpyxl` 生成，包含其生成元数据与 Office 主题；其余合成夹具由仓库脚本构造，不包含真实数据；当前不新增形式化 NOTICE，相关来源说明不构成法律结论。

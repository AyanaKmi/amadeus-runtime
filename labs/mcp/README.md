# MCP Client 与 MarkItDown 隔离实验工程

> **边界**：本目录是独立可选实验，不随根 `npm ci` 安装，不自动启动，不注册到公开运行时。`node_modules/`、`.venv*/`、`test-out/` 为本地产物，不提交。正式 MCP 纯核心位于 `src/capabilities/mcp/`，不依赖 SDK。

## 目录

- `./src/client-adapter.mjs`：官方 MCP TypeScript SDK v2（`@modelcontextprotocol/client` 2.5.0）stdio 客户端隔离原型；命名空间/静态 allowlist/schema 映射/重名拒绝/输出上限/超时取消/异常退出/重连/幂等注销与停止；复用正式 `resolveToolExecutionPolicy` 证明非可信工具策略。
- `./src/markitdown-policy.mjs`：模型面沙箱投影，只暴露 `fileId`（白名单映射到固定沙箱根），拒绝 `http/https/data` URI 与根目录外文件。
- `server/fixture-server.mjs`：官方 `@modelcontextprotocol/server` 2.5.0 本地 stdio fixture（支持 legacy 2025-11-25 与 modern 2026-07-28 两种协议时代）。
- `server/bad-server.mjs`：故意返回重名工具、非法 schema、非文本内容、超大输出等异常数据的 raw stdio server。
- `fixtures/files/`：自建合成夹具（TXT 中英日混合换行、Markdown、HTML、文本 PDF、DOCX、XLSX、PPTX、CSV、空文件、损坏 PDF/DOCX、不支持二进制）；不含私人文档或外部资源。
- `scripts/build_fixtures.py`：夹具生成脚本（全合成）。
- `scripts/markitdown_direct.py`：MarkItDown Python 直接调用探针（冷启动一次/热批量 JSONL）。
- `scripts/scan-lab-processes.ps1`：结束后扫描残留子进程。
- `labs/mcp/test/run-mcp-lab.mjs`：全部功能与治理验收脚本，输出 JSON 证据。
- `requirements-markitdown-mcp.txt` / `requirements-full.lock.txt`：完整 MarkItDown MCP 环境声明与锁。
- `requirements-markitdown-base.txt` / `requirements-base.lock.txt`：仅 MarkItDown 核心依赖环境，用于区分附加依赖。

## 复现

```powershell
# 在仓库根目录执行；首次安装该子项目依赖需要网络，或使用可用的本地 npm 缓存
npm ci --prefix labs/mcp
python -m venv labs/mcp/.venv
labs\mcp\.venv\Scripts\python.exe -m pip install -r labs/mcp/requirements-markitdown-mcp.txt
python -m venv labs/mcp/.venv-base
labs\mcp\.venv-base\Scripts\python.exe -m pip install -r labs/mcp/requirements-markitdown-base.txt
node labs/mcp/test/run-mcp-lab.mjs --json labs/mcp/test-out/mcp-lab-results.json
```

夹具已提交；如需重建：`labs\mcp\.venv\Scripts\python.exe labs\mcp\scripts\build_fixtures.py`。

## 实验结论

完整结论与边界见 [MCP 实验文档](../../docs/labs/mcp.md)。本实验不改变默认配置，MCP 仍默认关闭，不连接真实外部 MCP Server，不纳入根 `npm test`。

# Document Worker（Python 文档处理与 Node 接线）

- Worker 目录　`integrations/document-worker/`
- Node.js 客户端　`src/capabilities/files/document-worker-client.js`
- 跨语言示例　`examples/document-worker-cross-language.mjs`

## 能力

- Python 工程结构：`pyproject.toml`、`src/amadeus_document_worker/{converter,segments,worker,cli,validation,capabilities,setup_doctor}.py` 与 `tests/`；
- 协议：stdio JSONL `amadeus-document-worker-1`：`ready/health/capabilities/extract/convert/error/shutdown`；
- 基础层仅标准库；`xlsx` 依赖 `openpyxl`（基础环境可测），`pdf/docx/pptx` 依赖可选 `formats-lite`/MarkItDown；
- 能力检测明确报告缺失依赖；受控转换/分段/结构化返回（segment 含 sheet/row 或 page/paragraph/table/slide 定位，contentSha256 校验）；错误标准化（`INVALID_INPUT`、`UNSUPPORTED_FORMAT`、`EXTENSION_MISMATCH`、`DEPENDENCY_MISSING` 等）；
- Node 客户端：`shell:false`、固定 `-m amadeus_document_worker worker` 参数、受信解释器来源（配置/`AMADEUS_DOCUMENT_PYTHON`）、禁止请求提供相对路径/URL/任意可执行文件，超时/取消/崩溃恢复/关闭生命周期。

## 运行与验证

```bash
PYTHONPATH=integrations/document-worker/src python -m pytest integrations/document-worker/tests -q
node --test test/document-worker-client-unit.mjs
node examples/document-worker-cross-language.mjs --out <temp.json>
```

验证记录：基础环境 Python 测试与 xlsx 跨语言案例 PASS（结构化 extract 6 段、convert 200 chars、受控错误与清理）；完整四格式验证使用外部已安装可选依赖的解释器作为只读 runner（不复制其虚拟环境），pytest 85 passed / 3 skipped。默认环境缺少可选格式依赖时明确返回 `DEPENDENCY_MISSING`，不静默伪造成功。以上为对应隔离环境的既有记录，不构成对当前环境或其它平台的通过承诺。

## 依赖与合成材料边界

- **可选依赖不随源码包分发**：`pyproject.toml` 中 `formats-lite`、`formats`、`dev` 等可选依赖包本身不随源码包分发、未安装、未认证；`python-pptx`、`openpyxl`、MarkItDown 等需在各环境单独准备，缺失时返回明确错误（如 `DEPENDENCY_MISSING`）；
- **临时 PPTX 不提交不分发**：`tests/fixture_factory.py` 只在 pytest 运行时由 `python-pptx` 生成临时 PPTX（及相关临时夹具），生成物位于临时目录，不提交、不进入源码分发包；
- 当前不新增形式化 NOTICE，以上说明不构成法律结论；第三方依赖的许可文本以各上游包声明为准。

## 公共临时文档 RAG 消费模块

`public-document-rag.js` 是正式临时文档 RAG 与统一引用定位的薄消费层，不复制分块/BM25/检索/RRF/引用算法。

- 入口：`createPublicDocumentRag({ limits, now, authorize, embeddingProvider, semantic })`，全部选项透传给正式 `createTemporaryDocumentRag`；不读取文件/目录、不挂载数据目录、不持久化（结果 `persisted:false`），不访问真实文件或用户数据。
- 输入：`addDocument(input)` 直接转发显式 caller scope `{chatKey, sessionId}` 的文档；`addExtractedDocument(extracted, meta)` 接受 Document Worker `extract` 形状或显式 `{segments/text, format, contentSha256}`，由正式模块分块索引。
- 搜索：`search(query, { scope, topK, mode, refIds, signal })` 返回正式 `ok/status/effectiveMode/degraded/results/citations/ran` 等事实；每条命中补充正式 `buildCitationLocator`/`renderCitation` 生成的 `citation` 与 `label`，不臆造缺失定位字段。
- 授权：透传 `authorize` 回调（add/search/inspect/revoke 语义由正式模块决定）；未提供回调时仍需显式 `authorized:true`。`revoke`、`clearScope`、`clear`、`inspectDocument`、`getStatus` 由消费层转发。
- 错误：统一返回 `{ ok:false, error:{ code, message } }`（`INVALID_INPUT`、`INVALID_SCOPE`、`UNAUTHORIZED`、`EXPIRED`、`CANCELLED`、`CAPACITY_EXCEEDED`、`UNSUPPORTED_FORMAT` 及 Document Worker 已知错误码），消息按码固定，不回显底层文本/本地路径。
- 可选桥接：`extractAndAdd(consumer, client, params, meta, extractOptions)` 只转发显式参数给调用方提供的 `DocumentWorkerClient`，再把结果映射为 RAG 文档；不做隐式读取、解释器选择或网络访问。
- 范围边界：FileRef/共享文件收件、本地文本读取、`runtime/document-rag.js` 宿主装配与真实文件读取不在本模块中。

离线合成验证：`node test/document-rag-public-unit.mjs`（不启动 Python、网络或真实文件读取）。

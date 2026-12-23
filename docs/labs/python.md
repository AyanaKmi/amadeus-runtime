# Python Lab

`labs/python/` 要求 Python ≥ 3.11，使用独立的 `pyproject.toml`。根目录的 `npm ci` 不安装 Python 依赖。

## 能力

- 工程结构：`src/amadeus_lab/{api,benchmark,cli,config,errors,inference,metrics,worker}.py` 与 `tests/`；
- CLI：`python -m amadeus_lab similarity --a-vector "[3,4]" --b-vector "[6,8]"`、`doctor`、结构化 `embed`/worker；
- stdio JSONL Worker 协议：`ready / health / embed / similarity / shutdown`，坏 JSON/非法参数返回结构化错误；
- Metrics 真实计算（p50/p95/mean/perSecond 等）；
- 外部 ONNX 推理实现与配置入口保留；默认使用确定性测试后端（明确标注 `NOT_SEMANTIC_DETERMINISTIC_TEST_VECTORS`，不是语义模型效果）。

## 验证命令

```bash
cd labs/python
pip install -e .
PYTHONPATH=src python -m pytest tests -q
python -m amadeus_lab similarity --a-vector "[3,4]" --b-vector "[6,8]"
```

验证记录：离线单元测试 79 passed, 7 skipped（FastAPI 2 项、真实 ONNX 模型 5 项因可选环境/权重缺失跳过）；Node ↔ Python 受控案例 `examples/python-lab-cross-language.mjs` PASS。

## 边界

- 真实模型权重不随仓库分发，默认不下载；无 runtime/model 时返回 `MODEL_RUNTIME_MISSING` / `MODEL_NOT_FOUND`；
- FastAPI 服务为可选依赖 `[api]`；真实 ONNX 推理为可选依赖 `[inference]`；
- 默认 Agent Demo 不依赖 Python；缺少 Python 或可选依赖时相关实验不可用，但不会影响主路径；
- **依赖与验证边界**　Python 可选依赖包不随源码包分发、未安装、未认证；`labs/mcp/requirements-*.txt` 等仅作为可选环境的版本锁定清单保留，当前环境需自行安装与验证。

  以上验证记录（79 passed, 7 skipped 等）为对应隔离环境的既有记录，不承诺其他平台或当前环境通过。

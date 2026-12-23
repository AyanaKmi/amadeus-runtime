# Embedding Lab

实验目录为 `labs/embedding/`，包含独立源码与测试夹具，不附带模型权重或虚拟环境。

## 能力与来源区分

- **真实本地模型路径**：`labs/embedding/src/client.mjs`、`labs/embedding/src/model-runtime.mjs`、`labs/embedding/src/worker.mjs` 提供 ONNX 模型运行时与 Worker 生命周期实现；需要外部本地 `@huggingface/transformers`/`onnxruntime-node` 运行时与模型目录（`AMADEUS_EMBEDDING_RUNTIME_DIR`/`AMADEUS_EMBEDDING_MODEL_DIR`），默认不下载；
- **确定性测试向量**：`labs/embedding/fixtures/fake-worker.mjs` 与确定性哈希向量仅用于 Worker 生命周期/向量检索算法/缓存/性能测试，明确标记 `NOT_SEMANTIC_DETERMINISTIC_TEST_VECTORS`，不能作为语义效果证据；
- **预计算向量资产**：仓库不包含。

## 验证命令

```bash
node --test --test-concurrency=1 --test-reporter=spec test/embedding-lab-worker-lifecycle.mjs
node --test --test-concurrency=1 --test-reporter=spec test/embedding-lab-real-model.mjs
node test/retrieval-lab-vector-index.mjs
node test/retrieval-lab-vector-cache.mjs
```

验证记录：离线 Worker 生命周期 10/10 PASS（初始化、并发去重、非法输入、队列上限、超时取消、崩溃恢复、idle unload、dispose）；无本地模型时真实模型测试标记 `NOT_RUN`/skip；在提供外部只读本地模型/运行时环境时真实 ONNX 推理测试 5/5 PASS（384d、归一化、前缀、多语言相关性、512 token 截断、batch 与失活重载）。实验脚本（verify-model/bench-worker/optimize-experiments/compare-worker-threads）保留在仓库中，不在默认离线验收入口内。

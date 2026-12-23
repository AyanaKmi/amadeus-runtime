# Retrieval Lab 与检索评估

- 检索实验与数据　`labs/retrieval/`、`labs/retrieval/data/`
- 语料模块　`src/bot/corpus/`
- 评估脚本　`scripts/retrieval-eval/`

## 真实实现与流程

包含正式检索算法实现：精确 Float32 向量索引（余弦/点积、过滤、去重、稳定排序）、派生向量缓存、词法/BM25、Hybrid Fusion/RRF、标识符保护、查询重写、admission 诊断、bootstrap 与评估指标（Hit/Recall@K/Precision@K/MRR/NDCG、候选/无结果率/延迟）。

离线复现链：

`合成文档 -> 文档解析 -> 段落/句边界切分（charStart/charEnd） -> BM25 + 向量索引 -> 查询 -> Top-K -> 来源定位 -> 800 字符上下文装配 -> 指标评估`

合成数据是自著小型数据集（7 docs / 13 paragraphs / 17 chunks / 10 queries），带 docId/paragraphId/chunkId/相关性标注，仅用于离线合成评估，不用于生产语料或准确率结论。

```bash
node --test test/retrieval-synthetic-pipeline.mjs
node labs/retrieval/run-synthetic-pipeline.mjs --provider deterministic --out <temp.json>
npm run test:labs
```

## 能力边界

- **Retrieval Pipeline** 是真实实现；**答案生成/Rerank/LLM Query Rewrite 默认 `NOT_RUN`**，不把检索包装成完整 RAG 生成；
- 确定性 fixture 向量只用于算法/缓存/性能测试，不是语义模型效果；真实本地 ONNX 模型在提供本地只读模型目录/运行时后可选验证（`semanticQuality: real local model vectors`），默认无模型时 `NOT_RUN`，不下载权重；
- 实验脚本（`run-experiment.mjs`、`run-dev-ablation.mjs`）依赖旧数据集/本地模型，不在默认离线验收入口内。

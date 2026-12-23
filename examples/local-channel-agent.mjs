#!/usr/bin/env node
// Public local Agent loop example (no external platform / real model / API key).
//
// Flow:
//   Local Channel ingress -> showcase runtime host -> shared Agent Runtime
//   (`createAgent`) -> explicit local tool (shared tool runtime) -> deterministic
//   Mock Model -> Local Channel local receipt -> Run timeline / tool facts.
//
// Synthetic in-memory data only: no network, no files, no credentials.
// Run from the exported repository root: node examples/local-channel-agent.mjs

import assert from 'node:assert/strict';
import { createShowcaseRuntime, MOCK_MODEL_ID } from '../src/showcase-runtime/index.js';

const runtime = createShowcaseRuntime({ version: 'local-example' });

async function runScenario(label, message, check) {
  const conversation = await runtime.createConversation(label);
  const started = await runtime.startRun({ conversationId: conversation.id, message });
  const result = await runtime.waitForRun(started.id);
  check(result);
  console.log(
    `SCENARIO ${label}: status=${result.status} modelCalls=${result.modelCalls} toolCalls=${result.toolCalls} ` +
    `localReceipts=${result.delivery?.receipts ?? 0} text=${JSON.stringify(String(result.finalResponse ?? '').slice(0, 90))}`
  );
  return result;
}

try {
  const toolRun = await runScenario('tool-execution', '请计算 (128 + 46) * 3 / 9，并给出结果。', (run) => {
    assert.equal(run.status, 'success');
    assert.equal(run.dataMode, 'local-runtime');
    assert.equal(run.model, MOCK_MODEL_ID);
    assert.ok(run.finalResponse.includes('58'), 'calculator tool result is in the final answer');
    const toolNode = run.timeline.find((node) => node.kind === 'tool' && node.tool === 'calculator');
    assert.ok(toolNode, 'calculator tool node recorded');
    assert.equal(toolNode.status, 'ok');
    assert.equal(toolNode.detail.args.expression, '(128 + 46) * 3 / 9');
    assert.ok(toolNode.detail.result.value === 58, 'real tool execution result captured');
    assert.ok(run.delivery?.local === true && run.delivery.receipts === 1, 'local channel receipt recorded');
  });

  await runScenario('knowledge-evidence', '工作坊通票的退款期限是多久？', (run) => {
    assert.equal(run.status, 'success');
    const retrieval = run.timeline.find((node) => node.kind === 'retrieval');
    assert.ok(retrieval && retrieval.detail.retrieval.items.length > 0, 'retrieval evidence recorded');
    assert.equal(retrieval.detail.retrieval.items[0].id, 'doc-refund');
    assert.ok(run.finalResponse.includes('[doc-refund]'), 'answer cites injected evidence id');
  });

  await runScenario('governance-unknown-tool', '请调用不存在的工具查询库存。', (run) => {
    assert.equal(run.status, 'success');
    const toolNode = run.timeline.find((node) => node.kind === 'tool');
    assert.equal(toolNode.status, 'denied');
    assert.ok(toolNode.detail.policy.rule.includes('unknown-tool'), 'shared tool runtime rejected unknown tool');
  });

  await runScenario('governance-missing-doc', '请读取不存在的文档 DOC-404。', (run) => {
    const toolNode = run.timeline.find((node) => node.kind === 'tool' && node.tool === 'read_document');
    assert.equal(toolNode.status, 'failed');
    assert.ok(String(toolNode.detail.result).includes('DOC-404'));
  });

  // Cancellation: the Mock Model waits on the real AbortSignal forwarded by createAgent.
  const cancelConversation = await runtime.createConversation('cancel');
  const pending = await runtime.startRun({
    conversationId: cancelConversation.id,
    message: '慢任务取消演示：请等待后回答。'
  });
  setTimeout(() => runtime.cancelRun(pending.id), 40);
  const cancelled = await runtime.waitForRun(pending.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.finalResponse, null);
  assert.ok(cancelled.timeline.some((node) => node.kind === 'cancel'));
  console.log(`SCENARIO cancellation: status=${cancelled.status} error=${cancelled.error?.code}`);

  // Write tool: save_note has effect=write and really updates in-memory notes.
  await runScenario('write-tool', '请记录笔记：周五前整理合成演示材料。', (run) => {
    assert.equal(run.status, 'success');
    const toolNode = run.timeline.find((node) => node.kind === 'tool' && node.tool === 'save_note');
    assert.equal(toolNode.status, 'ok');
    assert.equal(toolNode.detail.result.storage, 'in-memory synthetic');
  });
  assert.equal(runtime.listNotes().length, 1, 'save_note write tool updated in-memory notes');

  console.log('LOCAL CHANNEL AGENT LOOP PASSED');
} finally {
  runtime.close();
}

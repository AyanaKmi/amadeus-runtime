// Public showcase runtime unit test: Local Channel -> shared Agent Runtime ->
// explicit local tools -> shared retrieval context -> deterministic Mock Model.
// Offline only: synthetic corpus, in-memory state, no network/credentials.
import assert from 'node:assert/strict';
import {
  createShowcaseRuntime,
  MOCK_MODEL_ID,
  createSyntheticTools,
  searchCorpus,
  SYNTHETIC_CORPUS
} from '../src/showcase-runtime/index.js';

const results = [];
async function check(name, fn) {
  await fn();
  results.push(name);
  console.log(`PASS ${name}`);
}

const runtime = createShowcaseRuntime({ version: '0.1.0-test' });

try {
  await check('synthetic corpus lexical search returns refund evidence', () => {
    const hits = searchCorpus('工作坊通票退款期限', { limit: 3 });
    assert.ok(hits.length > 0);
    assert.equal(hits[0].id, 'doc-refund');
    assert.equal(hits[0].source, 'handbook/refunds');
    assert.ok(hits[0].score > 0);
    assert.ok(SYNTHETIC_CORPUS.length >= 6);
  });

  await check('explicit local tools validate arguments and execute for real', async () => {
    const notes = [];
    const tools = createSyntheticTools({ notes, now: () => 1234 });
    const byName = new Map(tools.map((tool) => [tool.id, tool]));
    assert.deepEqual([...byName.keys()].sort(), ['calculator', 'read_document', 'save_note', 'search_knowledge']);
    const ctx = { signal: new AbortController().signal, callId: 'call_1', toolName: 'calculator' };
    const calc = await byName.get('calculator').run({ expression: '(2 + 3) * 4 / 5' }, ctx);
    assert.equal(JSON.parse(calc.content).value, 4);
    const divZero = await byName.get('calculator').run({ expression: '1 / 0' }, ctx);
    assert.equal(divZero.isError, true);
    assert.ok(divZero.content.includes('除数不能为 0'));
    const missing = await byName.get('read_document').run({ id: 'DOC-404' }, ctx);
    assert.equal(missing.isError, true);
    const saved = await byName.get('save_note').run({ title: 'T', content: 'C' }, ctx);
    assert.equal(JSON.parse(saved.content).ok, true);
    assert.equal(notes.length, 1);
    assert.equal(notes[0].at, 1234);
  });

  await check('tool execution run records real calculator tool facts and local receipt', async () => {
    const conversation = await runtime.createConversation('tool');
    const started = await runtime.startRun({
      conversationId: conversation.id,
      message: '请计算 (128 + 46) * 3 / 9，并给出结果。'
    });
    assert.equal(started.status, 'running');
    assert.equal(started.dataMode, 'local-runtime');
    const run = await runtime.waitForRun(started.id);
    assert.equal(run.status, 'success');
    assert.equal(run.model, MOCK_MODEL_ID);
    assert.equal(run.modelCalls, 2);
    assert.equal(run.toolCalls, 1);
    assert.ok(run.finalResponse.includes('58'));
    const toolNode = run.timeline.find((node) => node.kind === 'tool');
    assert.equal(toolNode.tool, 'calculator');
    assert.equal(toolNode.status, 'ok');
    assert.deepEqual(toolNode.detail.args, { expression: '(128 + 46) * 3 / 9' });
    assert.equal(toolNode.detail.result.value, 58);
    assert.equal(toolNode.detail.toolFact.status, 'ok');
    assert.equal(toolNode.detail.toolFact.effect, 'read');
    assert.equal(toolNode.detail.toolFact.started, true);
    assert.equal(run.delivery.local, true);
    assert.equal(run.delivery.receipts, 1);
    assert.equal(run.delivery.channel, 'public-local-channel');
    assert.equal(run.delivery.externalConfirmed, false);
    assert.ok(run.stats.rounds >= 2);
    // Token provenance: Mock estimate only, never presented as provider billing.
    assert.equal(run.usage.origin, 'mock-estimate');
    assert.equal(run.usage.calls, 2);
    assert.equal(run.provenance, 'local-mock-runtime');
    assert.equal(run.termination.kind, 'completed');
    // Per-run read-only prompt preview captured from the actual model request.
    assert.equal(run.promptPreview.captured, true);
    assert.equal(run.promptPreview.scope, 'run-request');
    assert.ok(run.promptPreview.layers.some((layer) => layer.id === 'run-system' && layer.chars > 0));
    assert.ok(run.promptPreview.tools.includes('calculator'));
    assert.ok(run.promptPreview.messageCount >= 2);
  });

  await check('retrieval evidence is injected and cited by the Mock Model', async () => {
    const conversation = await runtime.createConversation('knowledge');
    const run = await runtime.waitForRun((await runtime.startRun({
      conversationId: conversation.id,
      message: '工作坊通票的退款期限是多久？'
    })).id);
    assert.equal(run.status, 'success');
    const retrievalNode = run.timeline.find((node) => node.kind === 'retrieval');
    assert.ok(retrievalNode);
    assert.equal(retrievalNode.status, 'ok');
    assert.equal(retrievalNode.detail.retrieval.items[0].id, 'doc-refund');
    assert.ok(retrievalNode.detail.retrieval.items[0].score > 0);
    assert.equal(retrievalNode.detail.retrieval.corpusId, 'synthetic-workshop-handbook');
    assert.ok(retrievalNode.detail.retrieval.strategy.includes('BM25-lite'));
    assert.equal(retrievalNode.detail.retrieval.items[0].locator, 'handbook/refunds · doc-refund');
    assert.equal(retrievalNode.detail.retrieval.items[0].matchedTerms, undefined);
    assert.ok(run.finalResponse.includes('[doc-refund]'));
    assert.ok(run.finalResponse.includes('14 天'));
    assert.equal(run.toolCalls, 0);
    assert.ok(run.promptPreview.layers.some((layer) => layer.id === 'run-dynamic' && layer.content.includes('[doc-refund]')));
  });

  await check('unknown tool is rejected by the shared tool runtime', async () => {
    const conversation = await runtime.createConversation('unknown-tool');
    const run = await runtime.waitForRun((await runtime.startRun({
      conversationId: conversation.id,
      message: '请调用不存在的工具查询库存。'
    })).id);
    assert.equal(run.status, 'success');
    const toolNode = run.timeline.find((node) => node.kind === 'tool');
    assert.equal(toolNode.status, 'denied');
    assert.ok(toolNode.detail.policy.rule.includes('unknown-tool'));
    assert.equal(toolNode.detail.toolFact.status, 'rejected');
    assert.equal(toolNode.detail.toolFact.started, false);
    assert.equal(toolNode.detail.toolFact.reason, 'unknown-tool');
    assert.ok(run.finalResponse.includes('未知工具或未授权'));
  });

  await check('missing synthetic document returns a real tool error', async () => {
    const conversation = await runtime.createConversation('missing-doc');
    const run = await runtime.waitForRun((await runtime.startRun({
      conversationId: conversation.id,
      message: '请读取不存在的文档 DOC-404。'
    })).id);
    const toolNode = run.timeline.find((node) => node.kind === 'tool' && node.tool === 'read_document');
    assert.equal(toolNode.status, 'failed');
    assert.equal(toolNode.detail.error.code, 'TOOL_ERROR');
    assert.equal(toolNode.detail.toolFact.status, 'error');
    assert.equal(toolNode.detail.toolFact.reason, 'tool-error');
    assert.ok(String(toolNode.detail.result).includes('DOC-404'));
  });

  await check('write tool save_note updates in-memory notes', async () => {
    const conversation = await runtime.createConversation('note');
    const run = await runtime.waitForRun((await runtime.startRun({
      conversationId: conversation.id,
      message: '请记录笔记：周五前整理合成演示材料。'
    })).id);
    assert.equal(run.status, 'success');
    const toolNode = run.timeline.find((node) => node.kind === 'tool' && node.tool === 'save_note');
    assert.equal(toolNode.status, 'ok');
    assert.equal(toolNode.detail.result.storage, 'in-memory synthetic');
    assert.equal(runtime.listNotes().length, 1);
  });

  await check('cancellation propagates AbortSignal and never fakes success', async () => {
    const conversation = await runtime.createConversation('cancel');
    const started = await runtime.startRun({
      conversationId: conversation.id,
      message: '慢任务取消演示：请等待后回答。'
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    runtime.cancelRun(started.id);
    const run = await runtime.waitForRun(started.id);
    assert.equal(run.status, 'cancelled');
    assert.equal(run.cancelled, undefined);
    assert.equal(run.finalResponse, null);
    assert.equal(run.error.code, 'AGENT_CANCELLED');
    assert.equal(run.error.kind, 'cancelled');
    assert.equal(run.error.reasonText, undefined);
    assert.equal(run.termination.kind, 'cancelled');
    assert.notEqual(run.usage.origin, 'real-provider');
    assert.ok(run.promptPreview?.captured === true);
    assert.ok(run.timeline.some((node) => node.kind === 'cancel'));
    assert.ok(run.timeline.some((node) => node.kind === 'model' && node.status === 'cancelled'));
    const conversationSnapshot = (await runtime.listConversations()).find((item) => item.id === conversation.id);
    assert.equal(conversationSnapshot.messages.at(-1).outcome, 'cancelled');
  });

  await check('tool round limit is enforced by the shared runtime', async () => {
    const conversation = await runtime.createConversation('limit');
    const run = await runtime.waitForRun((await runtime.startRun({
      conversationId: conversation.id,
      message: '触发工具轮次上限：loop-limit-demo'
    })).id);
    assert.equal(run.status, 'failed');
    assert.equal(run.error.code, 'AGENT_MAX_TOOL_ROUNDS');
    assert.equal(run.termination.kind, 'failed');
    assert.equal(run.termination.code, 'AGENT_MAX_TOOL_ROUNDS');
    assert.ok(run.termination.note.includes('轮次'));
    assert.ok(run.timeline.some((node) => node.kind === 'error'));
    assert.ok(run.timeline.some((node) => node.kind === 'tool' && node.status === 'denied'));
    // Tool calls blocked by the shared maxToolRounds limit are recorded as formal
    // not-started facts, distinct from executed/rejected calls.
    assert.ok(run.timeline.some((node) => node.kind === 'tool' && node.detail?.toolFact?.status === 'not-started'));
  });

  await check('runtime info exposes safe local mode, tools, docs and prompt layers', async () => {
    const info = runtime.getRuntimeInfo();
    assert.equal(info.mode, 'local-mock');
    assert.equal(info.model.online, false);
    assert.equal(info.model.deterministic, true);
    assert.equal(info.core.agentRuntime.includes('createAgent'), true);
    assert.ok(info.promptLayers.length >= 4);
    assert.ok(info.promptLayers.some((layer) => layer.id === 'identity'));
    assert.ok(info.promptLayers.some((layer) => layer.id === 'safety'));
    assert.ok(info.modules.some((module) => module.kind === 'shared-core' && module.status === 'enabled'));
    assert.equal(info.knowledge.docs, SYNTHETIC_CORPUS.length);
    assert.equal(info.knowledge.corpusId, 'synthetic-workshop-handbook');
    assert.equal(info.knowledge.synthetic, true);
    assert.ok(info.knowledge.corpusLabel.includes('合成'));
    const tools = runtime.listTools();
    assert.equal(tools.length, 4);
    assert.ok(tools.every((tool) => tool.registered === true && tool.availability === undefined));
    const docs = runtime.listKnowledge();
    assert.equal(docs.length, SYNTHETIC_CORPUS.length);
    assert.ok(docs.every((doc) => doc.corpusId === 'synthetic-workshop-handbook'));
    const serialized = JSON.stringify(info);
    assert.equal(/api[_-]?key|secret|token"\s*:/i.test(serialized), false);
  });

  await check('multi-turn conversation history reaches the next run', async () => {
    const conversation = await runtime.createConversation('multi');
    const first = await runtime.waitForRun((await runtime.startRun({
      conversationId: conversation.id,
      message: '请计算 6 * 7，并给出结果。'
    })).id);
    assert.equal(first.status, 'success');
    assert.ok(first.finalResponse.includes('42'));
    const second = await runtime.waitForRun((await runtime.startRun({
      conversationId: conversation.id,
      message: '刚才的计算结果是多少？请复述。'
    })).id);
    assert.equal(second.status, 'success');
    const snapshot = (await runtime.listConversations()).find((item) => item.id === conversation.id);
    assert.ok(snapshot.messages.length >= 4);
  });

  console.log(JSON.stringify({ status: 'PASS', checks: results.length }));
} finally {
  runtime.close();
}

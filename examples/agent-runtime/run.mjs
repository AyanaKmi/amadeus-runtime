#!/usr/bin/env node
// Offline portability example for the standalone agent runtime.
// Uses only Node built-ins and the public agent runtime entrypoint.
// Synthetic in-memory fixtures only: no network, no files, no app configuration.
// Runnable from the repo root: node examples/agent-runtime/run.mjs

import assert from 'node:assert/strict';
import { createAgent } from '../../src/agent-runtime/index.js';

function messageText(message) {
  if (!message) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        return '';
      })
      .join('\n');
  }
  if (content && typeof content === 'object') return JSON.stringify(content);
  return '';
}

function transcriptOf(request) {
  return request.messages.map(messageText).join('\n');
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function summarizeText(text, max = 140) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 3)}...`;
}

async function scenarioPlainQa() {
  const model = async request => {
    const user = [...request.messages].reverse().find(message => message.role === 'user');
    assert.ok(user, 'plain-qa model receives the user message');
    const question = messageText(user).trim();
    return {
      content: `Echo(${question.length} chars): ${question.toUpperCase()}`,
      finishReason: 'stop',
      usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20 }
    };
  };

  const agent = createAgent({
    model,
    identity: {
      name: 'Echo',
      text: 'You are a synthetic offline Q&A assistant.',
      lead: 'Repeat the user question in uppercase with its character count.'
    },
    safety: 'Use only the synthetic question supplied by the user.'
  });

  const question = 'what is the synthetic activation code?';
  const result = await agent.run({ messages: [{ role: 'user', content: question }] });

  assert.equal(result.ok, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.text, `Echo(${question.length} chars): ${question.toUpperCase()}`);
  assert.equal(result.usage.calls, 1);
  assert.ok(Array.isArray(result.messages) && result.messages.length >= 2);
  assert.equal(result.messages.some(message => message.role === 'system'), false);

  console.log(
    `SCENARIO 1 plain-qa: status=${result.status} calls=${result.usage.calls} text=${JSON.stringify(summarizeText(result.text))}`
  );
}

async function scenarioToolLoop() {
  const inventory = new Map([
    ['SKU-42', 7],
    ['SKU-17', 0]
  ]);
  const toolInvocations = [];

  const model = async request => {
    const toolMessage = request.messages.find(message => message.role === 'tool');
    if (!toolMessage) {
      return {
        content: '',
        toolCalls: [{
          id: 'call_lookup_1',
          type: 'function',
          function: {
            name: 'lookup_inventory',
            arguments: JSON.stringify({ sku: 'SKU-42' })
          }
        }],
        finishReason: 'tool_calls',
        usage: { promptTokens: 18, completionTokens: 6, totalTokens: 24 }
      };
    }
    const evidence = messageText(toolMessage).trim();
    assert.ok(evidence.includes('SKU-42'), 'tool evidence reaches the model');
    return {
      content: `Inventory report -> ${evidence}`,
      finishReason: 'stop',
      usage: { promptTokens: 26, completionTokens: 9, totalTokens: 35 }
    };
  };

  const agent = createAgent({
    model,
    identity: {
      name: 'Stockkeeper',
      text: 'You are a synthetic inventory assistant.',
      lead: 'Call lookup_inventory before answering stock questions.'
    },
    safety: 'Answer only from the injected inventory tool result.',
    tools: [{
      id: 'lookup_inventory',
      description: 'Read the synthetic in-memory unit count for one SKU.',
      parameters: {
        type: 'object',
        properties: { sku: { type: 'string', description: 'Synthetic SKU identifier.' } },
        required: ['sku'],
        additionalProperties: false
      },
      execution: { effect: 'read', parallel: true, dedupe: true, retryEffect: 'read' },
      run: async (args, context) => {
        toolInvocations.push(context.callId);
        assert.equal(context.toolName, 'lookup_inventory');
        assert.ok(context.signal && typeof context.signal.aborted === 'boolean');
        const sku = String(args.sku);
        const units = inventory.get(sku);
        if (units === undefined) return { content: `Unknown SKU ${sku}`, isError: true };
        return { content: `SKU ${sku} has ${units} units available` };
      }
    }],
    limits: { maxToolRounds: 2, maxToolCallsPerRound: 2, maxTotalToolCalls: 2 }
  });

  const result = await agent.run({
    messages: [{ role: 'user', content: 'How many units of SKU-42 are available?' }]
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, 'completed');
  assert.equal(toolInvocations.length, 1);
  assert.ok(result.text.includes('SKU-42 has 7 units available'));
  assert.equal(result.usage.calls, 2);
  assert.ok(Array.isArray(result.toolCalls) && result.toolCalls.length >= 1);
  const factsJson = JSON.stringify(result.toolCalls);
  assert.ok(factsJson.includes('lookup_inventory'), 'tool facts identify the tool');
  assert.ok(factsJson.includes('read'), 'tool facts carry the read effect');

  console.log(
    `SCENARIO 2 tool-loop: status=${result.status} calls=${result.usage.calls} text=${JSON.stringify(summarizeText(result.text))}`
  );
  console.log(`  tool facts: ${factsJson}`);
}

async function scenarioRetrievalEvidence() {
  const evidenceDocs = [
    {
      id: 'doc-refund',
      text: 'Workshop pass refunds are allowed within 14 days of purchase.',
      source: 'synthetic-handbook/refunds'
    },
    {
      id: 'doc-shipping',
      text: 'Physical orders ship within 3 business days.',
      source: 'synthetic-handbook/shipping'
    }
  ];
  let observedEvidence = '';

  const model = async request => {
    const transcript = transcriptOf(request);
    assert.ok(transcript.includes('doc-refund'), 'retrieval evidence id is injected into model context');
    const sentenceMatch = transcript.match(/[^.\n"{}]*14 days of purchase[^.\n"{}]*\./i);
    assert.ok(sentenceMatch, 'retrieval evidence text is injected into model context');
    observedEvidence = sentenceMatch[0].trim();
    return {
      content: `Per doc-refund: ${observedEvidence}`,
      finishReason: 'stop',
      usage: { promptTokens: 34, completionTokens: 11, totalTokens: 45 }
    };
  };

  const agent = createAgent({
    model,
    identity: {
      name: 'Librarian',
      text: 'You are a synthetic policy lookup assistant.',
      lead: 'Cite the retrieved evidence id and sentence.'
    },
    safety: 'Answer only from injected synthetic retrieval evidence.',
    retrieval: { items: evidenceDocs },
    limits: { maxRetrievalItems: 2 }
  });

  const result = await agent.run({
    messages: [{ role: 'user', content: 'What is the refund window for a workshop pass?' }]
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.usage.calls, 1);
  assert.ok(observedEvidence.includes('14 days of purchase'));
  assert.ok(result.text.includes('doc-refund'));
  assert.ok(result.text.includes(evidenceDocs[0].text));

  console.log(
    `SCENARIO 3 retrieval: status=${result.status} calls=${result.usage.calls} source=doc-refund evidence=${JSON.stringify(observedEvidence)}`
  );
  console.log(`  retrieval evidence: ${JSON.stringify(observedEvidence)}`);
}

async function scenarioMemoryIsolationAndCancellation() {
  const memoryMarker = 'Q3 FY2026';
  let observedMemory = '';

  const memoryAgent = createAgent({
    model: async request => {
      const transcript = transcriptOf(request);
      assert.ok(transcript.includes(memoryMarker), 'memory content is injected into model context');
      observedMemory = (transcript.split(/\r?\n/).find(line => line.includes(memoryMarker)) || memoryMarker).trim();
      return {
        content: `Remembered reporting period: ${observedMemory}`,
        finishReason: 'stop',
        usage: { promptTokens: 16, completionTokens: 7, totalTokens: 23 }
      };
    },
    identity: {
      name: 'Planner',
      text: 'You are a synthetic planning assistant.',
      lead: 'Use the remembered reporting period.'
    },
    safety: 'Use only injected synthetic memory.',
    memory: [`Preferred reporting period is ${memoryMarker}.`]
  });

  const memoryResult = await memoryAgent.run({
    messages: [{ role: 'user', content: 'Which reporting period should I use?' }]
  });
  assert.equal(memoryResult.ok, true);
  assert.equal(memoryResult.status, 'completed');
  assert.ok(observedMemory.includes(memoryMarker));
  assert.ok(memoryResult.text.includes(memoryMarker));
  assert.equal(memoryResult.messages.some(message => message.role === 'system'), false);

  const isolated = {};
  const makeIsolatedModel = (ownMarker, otherMarker) => async request => {
    const transcript = transcriptOf(request);
    const own = transcript.includes(`${ownMarker}-IDENTITY`) && transcript.includes(`${ownMarker}-MEMORY`);
    const leaked = transcript.includes(`${otherMarker}-IDENTITY`) || transcript.includes(`${otherMarker}-MEMORY`);
    isolated[ownMarker] = { own, leaked };
    return {
      content: `${ownMarker} isolated=${own && !leaked}`,
      finishReason: 'stop',
      usage: { promptTokens: 15, completionTokens: 5, totalTokens: 20 }
    };
  };

  const alphaAgent = createAgent({
    model: makeIsolatedModel('ALPHA', 'BETA'),
    identity: 'ALPHA-IDENTITY synthetic assistant',
    safety: 'Use only synthetic facts.',
    memory: ['ALPHA-MEMORY isolated state']
  });
  const betaAgent = createAgent({
    model: makeIsolatedModel('BETA', 'ALPHA'),
    identity: 'BETA-IDENTITY synthetic assistant',
    safety: 'Use only synthetic facts.',
    memory: ['BETA-MEMORY isolated state']
  });

  const alphaResult = await alphaAgent.run({ messages: [{ role: 'user', content: 'alpha question' }] });
  const betaResult = await betaAgent.run({ messages: [{ role: 'user', content: 'beta question' }] });

  assert.deepEqual(isolated.ALPHA, { own: true, leaked: false });
  assert.deepEqual(isolated.BETA, { own: true, leaked: false });
  assert.ok(alphaResult.text.includes('ALPHA isolated=true'));
  assert.ok(betaResult.text.includes('BETA isolated=true'));
  assert.equal(alphaResult.messages.some(message => messageText(message).includes('beta question')), false);
  assert.equal(betaResult.messages.some(message => messageText(message).includes('alpha question')), false);

  let modelStarted = false;
  const cancellingAgent = createAgent({
    model: async request => {
      modelStarted = true;
      const signal = request.signal;
      assert.ok(signal, 'model request carries a cancellation signal');
      return await new Promise((_, reject) => {
        const abortError = () => (signal.reason instanceof Error ? signal.reason : new Error('aborted'));
        if (signal.aborted) {
          reject(abortError());
          return;
        }
        signal.addEventListener('abort', () => reject(abortError()), { once: true });
      });
    },
    identity: 'Cancellation example assistant',
    safety: 'Stop immediately when cancelled.'
  });

  const controller = new AbortController();
  const cancelReason = new Error('synthetic cancellation requested');
  const pending = cancellingAgent.run({
    messages: [{ role: 'user', content: 'Wait until this request is cancelled.' }],
    signal: controller.signal
  });
  setTimeout(() => controller.abort(cancelReason), 5);
  const cancelledResult = await withTimeout(pending, 3000, 'cancellation run');

  assert.equal(modelStarted, true);
  assert.equal(controller.signal.aborted, true);
  assert.equal(cancelledResult.status, 'cancelled');
  assert.equal(cancelledResult.cancelled, true);

  console.log(
    `SCENARIO 4 memory-isolation-cancellation: memory=${JSON.stringify(summarizeText(memoryResult.text))} isolation=ok cancel-status=${cancelledResult.status} cancelled=${cancelledResult.cancelled}`
  );
}

async function main() {
  await scenarioPlainQa();
  await scenarioToolLoop();
  await scenarioRetrievalEvidence();
  await scenarioMemoryIsolationAndCancellation();
  console.log('ALL SCENARIOS PASSED');
}

main().catch(error => {
  console.error('EXAMPLE FAILED:', error && error.stack ? error.stack : error);
  process.exitCode = 1;
});

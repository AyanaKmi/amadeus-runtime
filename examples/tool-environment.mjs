#!/usr/bin/env node
// Independent Tool Environment reuse example.
//
// Uses only the public package subpath `amadeus-runtime/tools`: explicit
// instance registry/runtime, definition listing, OpenAI tool projection,
// invocation preparation/execution and instance isolation. Synthetic
// in-memory tool only: no model, network, storage, credentials or files.
// Run from the repository root: node examples/tool-environment.mjs

import assert from 'node:assert/strict';
import {
  createToolEnvironment,
  toOpenAiTools,
  prepareToolInvocation,
  executePreparedTool
} from 'amadeus-runtime/tools';

const parameters = {
  type: 'object',
  properties: { id: { type: 'string', description: 'Synthetic item id.' } },
  required: ['id'],
  additionalProperties: false
};

function makeEnvironment() {
  return createToolEnvironment({
    toolConfig: { enabled: true, categories: {}, overrides: {} },
    visionEnabled: true,
    searchEnabled: false
  });
}

const first = makeEnvironment();
const second = makeEnvironment();
let firstCalls = 0;
let secondCalls = 0;

try {
  const definition = first.registry.registerTool({
    id: 'lookup_status',
    name: 'lookup_status',
    description: 'Read the synthetic status of one item.',
    category: 'query',
    tier: 'core',
    parameters,
    execution: { effect: 'read', parallel: true, dedupe: true, retryEffect: 'read' },
    execute: async (_ctx, args) => {
      firstCalls += 1;
      return { content: `synthetic:${args.id}` };
    }
  }, { trustedExecution: true });

  assert.equal(first.registry.getTool('lookup_status'), definition);
  assert.equal(second.registry.getTool('lookup_status'), null, 'registries are instance-isolated');
  assert.equal(first.registry.isTrustedToolDefinition(definition), true);
  assert.equal(first.runtime.resolvePolicy('lookup_status').effect, 'read');

  const definitions = first.registry.listTools();
  assert.equal(toOpenAiTools(definitions).length, 1);

  const context = {
    loadedTools: new Set(),
    toolAvailability: (id, def) => first.runtime.availability(def ?? id)
  };
  const prepared = prepareToolInvocation(
    definitions,
    context,
    'lookup_status',
    JSON.stringify({ id: 'ITEM-1' })
  );
  assert.equal(prepared.ok, true);
  const executed = await executePreparedTool(context, prepared, {});
  assert.equal(executed.isError, undefined);
  assert.equal(executed.content, 'synthetic:ITEM-1');
  assert.equal(firstCalls, 1);
  assert.equal(secondCalls, 0);

  const unknown = prepareToolInvocation(definitions, context, 'missing_tool', '{}');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reasonCode, 'not-in-active-catalog');
  assert.equal(firstCalls, 1, 'rejected invocation never reaches the handler');

  second.registry.registerTool({
    id: 'lookup_status',
    name: 'lookup_status',
    description: 'Second isolated synthetic tool.',
    parameters,
    execute: async () => {
      secondCalls += 1;
      return { content: 'second-instance' };
    }
  }, { trustedExecution: true });
  assert.equal(second.registry.listTools().length, 1);
  assert.equal(await second.registry.getTool('lookup_status').execute({}, {}).then((r) => r.content), 'second-instance');
  assert.equal(firstCalls, 1);
  assert.equal(secondCalls, 1);

  console.log('TOOL ENVIRONMENT REUSE OK: registered=lookup_status isolated=true executed=true');
} finally {
  first.dispose();
  second.dispose();
}

assert.equal(first.disposed, true);
assert.equal(second.disposed, true);

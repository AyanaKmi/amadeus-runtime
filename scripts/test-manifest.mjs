// Public test asset manifest.
//
// One registration per asset: relative file path, launch mode/arguments,
// verification role, module, environment class and any required protection.
// Groups only name assets; execution order is the group/list order, and the
// per-run dedupe rule lives in scripts/run-tests.mjs.
//
// Keep this file data-only: no filesystem/network access, no private paths,
// no private protection map or scheduling algorithm.

export const ROLES = Object.freeze({
  'contract-auth': 'public contract or authorization boundary',
  module: 'module behavior',
  integration: 'cross-module integration',
  example: 'executable example'
});

export const ENVIRONMENTS = Object.freeze({
  'offline-temp': 'offline; synthetic inputs and explicit temporary files only',
  'offline-sqlite': 'offline-temp; requires the Node.js built-in node:sqlite module',
  'offline-loopback': 'offline; loopback 127.0.0.1 fixtures only, no external network',
  'offline-python-optional': 'offline-temp; the child may skip its optional local Python branch',
  'offline-python-required': 'offline-temp; requires a local Python interpreter',
  'offline-type-strip': 'offline-temp; requires Node.js TypeScript type stripping (Node 24 CI)',
  'offline-lab': 'offline temp/loopback only; optional local lab toolchain may be absent'
});

// Minimal public release protections. This is not a private protection map:
// it only names the public boundaries that the default group must keep covered.
export const PROTECTIONS = Object.freeze({
  'e-02': 'subscription visibility fails closed',
  'e-04': 'private memory recall fails closed',
  'e-06': 'owner/task query policy fails closed',
  'context-identity': 'invocation context identity and overlay isolation',
  'control-authorization': 'tool policy, denial and approval controls',
  'observation-isolation': 'trace/logger/operation observation redaction and isolation'
});

function defineAsset(file, role, module, env, extra = {}) {
  return Object.freeze({
    id: extra.id ?? file,
    file,
    mode: extra.mode ?? 'node',
    args: Object.freeze([...(extra.args ?? [])]),
    cwd: extra.cwd ?? '.',
    role,
    module,
    env,
    protections: Object.freeze([...(extra.protections ?? [])])
  });
}

const a = defineAsset;

export const ASSETS = Object.freeze([
  // Runtime, prompt, storage and model contracts.
  a('test/model-config-validator-unit.mjs', 'module', 'models', 'offline-temp'),
  a('test/prompt-contract-unit.mjs', 'contract-auth', 'prompt', 'offline-temp'),
  a('test/prompt-placeholder-generator-unit.mjs', 'module', 'prompt', 'offline-temp'),
  a('test/identity-memory-growth-unit.mjs', 'module', 'identity-memory', 'offline-temp'),
  a('test/persistence-services-unit.mjs', 'module', 'storage', 'offline-sqlite'),
  a('test/framework-modules-unit.mjs', 'module', 'framework', 'offline-temp'),
  a('test/framework-runtime-unit.mjs', 'module', 'framework', 'offline-temp'),
  a('test/template-contract-unit.mjs', 'contract-auth', 'template-contract', 'offline-temp'),
  a('test/runtime-contract-unit.mjs', 'contract-auth', 'runtime', 'offline-temp', {
    protections: ['observation-isolation']
  }),
  a('test/runtime-cancel-scope-unit.mjs', 'module', 'runtime', 'offline-temp'),
  a('test/runtime-trace-meta-unit.mjs', 'module', 'observability', 'offline-temp', {
    protections: ['observation-isolation']
  }),
  a('test/engineering-cases-unit.mjs', 'module', 'runtime', 'offline-temp', {
    protections: ['context-identity']
  }),
  a('test/gateway-unit.mjs', 'module', 'model-gateway', 'offline-temp'),
  a('test/session-unit.mjs', 'module', 'session', 'offline-temp'),
  a('test/tools-unit.mjs', 'module', 'tools', 'offline-temp', {
    protections: ['control-authorization']
  }),
  a('test/prompt-runtime-unit.mjs', 'module', 'prompt', 'offline-temp'),
  a('test/local-channel-unit.mjs', 'module', 'local-channel', 'offline-temp'),
  a('test/phase04-c-import-unit.mjs', 'module', 'legacy-phase04', 'offline-temp'),
  a('test/phase04-c-model-unit.mjs', 'module', 'legacy-phase04', 'offline-temp'),
  a('test/phase04-c-prompt-unit.mjs', 'module', 'legacy-phase04', 'offline-temp'),
  a('test/phase04-c-memory-unit.mjs', 'module', 'memory', 'offline-sqlite', {
    protections: ['e-04']
  }),
  a('test/memory-json-safety-unit.mjs', 'module', 'memory', 'offline-temp'),
  a('test/phase04-b-agent-loop-closed.mjs', 'module', 'legacy-phase04', 'offline-temp'),
  a('test/phase04-b-foundation-parity.mjs', 'module', 'legacy-phase04', 'offline-temp'),
  a('test/phase04-b-reliability.mjs', 'module', 'legacy-phase04', 'offline-temp'),
  a('test/phase04-b-wake-session-store.mjs', 'module', 'legacy-phase04', 'offline-temp'),
  a('test/tools-runtime-unit.mjs', 'module', 'tools', 'offline-temp', {
    protections: ['control-authorization', 'observation-isolation']
  }),
  a('test/tools-reliability-unit.mjs', 'module', 'tools', 'offline-temp'),
  a('test/retrieval-synthetic-pipeline.mjs', 'module', 'retrieval', 'offline-temp', { mode: 'node-test' }),
  a('test/embedding-lab-worker-lifecycle.mjs', 'module', 'embedding-lab', 'offline-temp', { mode: 'node-test' }),
  a('test/document-worker-client-unit.mjs', 'module', 'document-worker', 'offline-temp', { mode: 'node-test' }),
  a('test/t02-embedding-public-unit.mjs', 'module', 'embedding', 'offline-temp'),
  a('test/t02-models-public-unit.mjs', 'module', 'models', 'offline-temp'),
  a('test/t02-models-isolation-public-unit.mjs', 'module', 'models', 'offline-temp'),
  a('test/agent-runtime-public-unit.mjs', 'module', 'agent-runtime', 'offline-temp'),
  a('test/showcase-runtime-unit.mjs', 'module', 'showcase-runtime', 'offline-temp'),
  a('test/ma12-04-b1-tool-environment-unit.mjs', 'module', 'tools', 'offline-temp'),
  a('test/ma12-04-b3-mcp-core-unit.mjs', 'module', 'mcp', 'offline-temp'),
  a('test/ma12-04-b4-python-tools.mjs', 'integration', 'document-worker', 'offline-python-optional'),
  a('test/ma12-04-d-delivery-facts-consumption-unit.mjs', 'module', 'delivery-rules', 'offline-temp'),
  a('test/ma12-04-d-subscription-rules-unit.mjs', 'contract-auth', 'subscription-rules', 'offline-temp', {
    protections: ['e-02']
  }),
  a('test/ma12-04-d-task-rules-unit.mjs', 'contract-auth', 'task-rules', 'offline-temp', {
    protections: ['e-06']
  }),
  a('test/rel04-final-auth-boundaries-unit.mjs', 'contract-auth', 'authorization-boundaries', 'offline-temp', {
    protections: ['e-02', 'e-04', 'e-06']
  }),
  a('test/test-architecture-unit.mjs', 'module', 'test-architecture', 'offline-temp'),
  a('test/public-api-entries-unit.mjs', 'contract-auth', 'public-api', 'offline-temp'),
  a('test/runtime-integration.mjs', 'integration', 'runtime', 'offline-loopback', {
    protections: ['control-authorization', 'observation-isolation']
  }),
  a('test/chat-sqlite-public-unit.mjs', 'integration', 'chat-storage', 'offline-sqlite'),
  a('test/document-rag-public-unit.mjs', 'module', 'document-rag', 'offline-temp'),
  a('test/retrieval-formal-consumption-unit.mjs', 'integration', 'retrieval', 'offline-temp'),
  a('test/storage-memory-parity-unit.mjs', 'integration', 'memory-storage', 'offline-sqlite'),
  a('test/showcase-console-api-unit.mjs', 'integration', 'showcase-console', 'offline-loopback'),
  a('test/showcase-display-unit.mjs', 'module', 'showcase-console-shared', 'offline-type-strip'),

  // Public examples.
  a('examples/smoke.mjs', 'example', 'public-api', 'offline-temp'),
  a('examples/identity-memory-placeholder.mjs', 'example', 'memory', 'offline-temp'),
  a('examples/local-chat.mjs', 'example', 'local-chat', 'offline-temp'),
  a('examples/agent-runtime/run.mjs', 'example', 'agent-runtime', 'offline-temp'),
  a('examples/agent-runtime-quickstart.mjs', 'example', 'agent-runtime', 'offline-temp'),
  a('examples/local-channel-agent.mjs', 'example', 'showcase-runtime', 'offline-temp'),
  a('examples/delivery-facts/run.mjs', 'example', 'delivery-rules', 'offline-temp'),
  a('examples/subscriptions/rules.mjs', 'example', 'subscription-rules', 'offline-temp', {
    protections: ['e-02']
  }),
  a('examples/runtime-integration.mjs', 'example', 'runtime', 'offline-temp'),
  a('examples/tool-environment.mjs', 'example', 'tools', 'offline-temp'),
  a('examples/retrieval.mjs', 'example', 'retrieval', 'offline-temp'),
  a('examples/document-rag.mjs', 'example', 'document-rag', 'offline-temp'),
  a('examples/chat-storage.mjs', 'example', 'chat-storage', 'offline-sqlite'),
  a('examples/task-rules.mjs', 'example', 'task-rules', 'offline-temp', {
    protections: ['e-06']
  }),
  a('examples/document-worker-cross-language.mjs', 'example', 'document-worker', 'offline-python-required'),
  a('examples/python-lab-cross-language.mjs', 'example', 'python-lab', 'offline-python-required'),

  // Optional lab entry points (never part of the default group).
  a('labs/mcp/test/run-mcp-lab.mjs', 'integration', 'mcp-lab', 'offline-lab'),
  a('labs/mcp/test/run-mcp-acceptance.mjs', 'integration', 'mcp-lab', 'offline-lab'),
  a('labs/retrieval/run-synthetic-pipeline.mjs', 'integration', 'retrieval-lab', 'offline-temp', {
    args: ['--provider', 'deterministic']
  })
]);

const examples = [
  'examples/tool-environment.mjs',
  'examples/retrieval.mjs',
  'examples/document-rag.mjs',
  'examples/chat-storage.mjs',
  'examples/task-rules.mjs'
];

// The original default sequence is kept as the exact 52-item prefix; the 10
// offline additions follow it in a stable order. The architecture self-check
// is registered in its own group and stays outside the default set.
const defaultGroup = [
  'test/model-config-validator-unit.mjs',
  'test/prompt-contract-unit.mjs',
  'test/prompt-placeholder-generator-unit.mjs',
  'test/identity-memory-growth-unit.mjs',
  'test/persistence-services-unit.mjs',
  'test/framework-modules-unit.mjs',
  'test/framework-runtime-unit.mjs',
  'test/template-contract-unit.mjs',
  'test/runtime-contract-unit.mjs',
  'test/runtime-cancel-scope-unit.mjs',
  'test/runtime-trace-meta-unit.mjs',
  'test/engineering-cases-unit.mjs',
  'test/gateway-unit.mjs',
  'test/session-unit.mjs',
  'test/tools-unit.mjs',
  'test/prompt-runtime-unit.mjs',
  'test/local-channel-unit.mjs',
  'test/phase04-c-import-unit.mjs',
  'test/phase04-c-model-unit.mjs',
  'test/phase04-c-prompt-unit.mjs',
  'test/phase04-c-memory-unit.mjs',
  'test/memory-json-safety-unit.mjs',
  'test/phase04-b-agent-loop-closed.mjs',
  'test/phase04-b-foundation-parity.mjs',
  'test/phase04-b-reliability.mjs',
  'test/phase04-b-wake-session-store.mjs',
  'test/tools-runtime-unit.mjs',
  'test/tools-reliability-unit.mjs',
  'test/retrieval-synthetic-pipeline.mjs',
  'test/embedding-lab-worker-lifecycle.mjs',
  'test/document-worker-client-unit.mjs',
  'examples/smoke.mjs',
  'examples/identity-memory-placeholder.mjs',
  'examples/local-chat.mjs',
  'test/t02-embedding-public-unit.mjs',
  'test/t02-models-public-unit.mjs',
  'test/t02-models-isolation-public-unit.mjs',
  'test/agent-runtime-public-unit.mjs',
  'examples/agent-runtime/run.mjs',
  'examples/agent-runtime-quickstart.mjs',
  'test/showcase-runtime-unit.mjs',
  'examples/local-channel-agent.mjs',
  'test/ma12-04-b1-tool-environment-unit.mjs',
  'test/ma12-04-b3-mcp-core-unit.mjs',
  'test/ma12-04-b4-python-tools.mjs',
  'test/ma12-04-d-delivery-facts-consumption-unit.mjs',
  'test/ma12-04-d-subscription-rules-unit.mjs',
  'test/ma12-04-d-task-rules-unit.mjs',
  'test/rel04-final-auth-boundaries-unit.mjs',
  'examples/delivery-facts/run.mjs',
  'examples/subscriptions/rules.mjs',
  'test/public-api-entries-unit.mjs',
  'test/chat-sqlite-public-unit.mjs',
  'test/document-rag-public-unit.mjs',
  'test/retrieval-formal-consumption-unit.mjs',
  'test/storage-memory-parity-unit.mjs',
  'test/showcase-console-api-unit.mjs',
  ...examples
];

function defineGroup(ids, extra = {}) {
  return Object.freeze({
    assets: Object.freeze([...ids]),
    requiredProtections: Object.freeze([...(extra.requiredProtections ?? [])])
  });
}

export const GROUPS = Object.freeze({
  default: defineGroup(defaultGroup, {
    requiredProtections: ['e-02', 'e-04', 'e-06', 'context-identity', 'control-authorization', 'observation-isolation']
  }),
  contracts: defineGroup([
    'test/template-contract-unit.mjs',
    'test/runtime-contract-unit.mjs'
  ]),
  runtime: defineGroup([
    'test/runtime-contract-unit.mjs',
    'test/runtime-cancel-scope-unit.mjs',
    'test/runtime-trace-meta-unit.mjs'
  ]),
  gateway: defineGroup(['test/gateway-unit.mjs']),
  session: defineGroup(['test/session-unit.mjs']),
  tools: defineGroup(['test/tools-unit.mjs']),
  prompt: defineGroup(['test/prompt-runtime-unit.mjs']),
  integration: defineGroup(['test/runtime-integration.mjs']),
  'example:runtime': defineGroup(['examples/runtime-integration.mjs']),
  'example:local-chat': defineGroup(['examples/local-chat.mjs']),
  'demo:local': defineGroup(['examples/local-channel-agent.mjs']),
  'local-chat': defineGroup(['test/local-channel-unit.mjs', 'examples/local-chat.mjs']),
  showcase: defineGroup(['test/showcase-runtime-unit.mjs', 'examples/local-channel-agent.mjs']),
  'example:agent-runtime': defineGroup(['examples/agent-runtime/run.mjs']),
  'example:agent-runtime:quickstart': defineGroup(['examples/agent-runtime-quickstart.mjs']),
  'example:delivery-facts': defineGroup(['examples/delivery-facts/run.mjs']),
  'example:subscription-rules': defineGroup(['examples/subscriptions/rules.mjs']),
  'example:tools': defineGroup(['examples/tool-environment.mjs']),
  'example:retrieval': defineGroup(['examples/retrieval.mjs']),
  'example:document-rag': defineGroup(['examples/document-rag.mjs']),
  'example:chat-storage': defineGroup(['examples/chat-storage.mjs']),
  'example:task-rules': defineGroup(['examples/task-rules.mjs']),
  examples: defineGroup(examples),
  api: defineGroup(['test/public-api-entries-unit.mjs', ...examples]),
  rules: defineGroup([
    'test/ma12-04-d-delivery-facts-consumption-unit.mjs',
    'test/ma12-04-d-subscription-rules-unit.mjs',
    'test/ma12-04-d-task-rules-unit.mjs',
    'test/rel04-final-auth-boundaries-unit.mjs',
    'examples/delivery-facts/run.mjs',
    'examples/subscriptions/rules.mjs'
  ]),
  extensions: defineGroup([
    'test/ma12-04-b1-tool-environment-unit.mjs',
    'test/ma12-04-b3-mcp-core-unit.mjs',
    'test/ma12-04-b4-python-tools.mjs'
  ]),
  'agent-runtime': defineGroup([
    'test/agent-runtime-public-unit.mjs',
    'examples/agent-runtime/run.mjs',
    'examples/agent-runtime-quickstart.mjs'
  ]),
  'legacy-agent': defineGroup([
    'test/phase04-b-agent-loop-closed.mjs',
    'test/phase04-b-foundation-parity.mjs',
    'test/phase04-b-reliability.mjs',
    'test/phase04-b-wake-session-store.mjs'
  ]),
  model: defineGroup([
    'test/phase04-c-import-unit.mjs',
    'test/phase04-c-model-unit.mjs'
  ]),
  'prompt-memory': defineGroup([
    'test/phase04-c-prompt-unit.mjs',
    'test/memory-json-safety-unit.mjs',
    'test/phase04-c-memory-unit.mjs'
  ]),
  'tool-migration': defineGroup([
    'test/tools-runtime-unit.mjs',
    'test/tools-reliability-unit.mjs'
  ]),
  'lab:mcp:test': defineGroup(['labs/mcp/test/run-mcp-lab.mjs']),
  'lab:mcp:acceptance': defineGroup(['labs/mcp/test/run-mcp-acceptance.mjs']),
  'lab:retrieval': defineGroup(['labs/retrieval/run-synthetic-pipeline.mjs']),
  labs: defineGroup([
    'test/retrieval-synthetic-pipeline.mjs',
    'test/embedding-lab-worker-lifecycle.mjs',
    'test/document-worker-client-unit.mjs'
  ]),
  'example:document-worker': defineGroup(['examples/document-worker-cross-language.mjs']),
  'example:python-lab': defineGroup(['examples/python-lab-cross-language.mjs']),
  engineering: defineGroup(['test/engineering-cases-unit.mjs']),
  architecture: defineGroup(['test/test-architecture-unit.mjs']),
  display: defineGroup(['test/showcase-display-unit.mjs'])
});

export const manifest = Object.freeze({ assets: ASSETS, groups: GROUPS });

// Local stdio MCP fixture server for the Phase 03-D sandbox.
// Synthetic only: no production tools, no network, no private data.
// Uses the official @modelcontextprotocol/server v2 SDK and serveStdio so the
// same factory can serve both legacy (2025 initialize) and modern (2026-07-28
// server/discover) clients.
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

const textResult = (text, extra = {}) => ({ content: [{ type: 'text', text }], ...extra });

function buildServer() {
  const server = new McpServer(
    { name: 'ta01-phase03d-fixture', version: '1.0.0' },
    { capabilities: { tools: { listChanged: true } } }
  );

  const makeLookup = () => server.registerTool(
    'lookup_note',
    {
      title: 'Lookup note',
      description: 'Look up a synthetic fixture note by key. Read-only, no side effects.',
      inputSchema: z.object({ key: z.string().min(1).max(100) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
    },
    async ({ key }) => textResult(`fixture note for ${key}`)
  );

  let lookupTool = makeLookup();

  const echoTool = server.registerTool(
    'echo_text',
    {
      title: 'Echo text',
      description: 'Echo a short text string for protocol smoke tests.',
      inputSchema: z.object({ text: z.string().max(500) }),
      annotations: { readOnlyHint: true }
    },
    async ({ text }) => textResult(`echo:${text}`)
  );

  server.registerTool(
    'add_numbers',
    {
      title: 'Add numbers',
      description: 'Add two numbers; used to verify schema validation and error mapping.',
      inputSchema: z.object({ a: z.number(), b: z.number() }),
      annotations: { readOnlyHint: true }
    },
    async ({ a, b }) => textResult(String(a + b))
  );

  server.registerTool(
    'slow_tool',
    {
      title: 'Slow tool',
      description: 'Sleep for a bounded duration to exercise timeout and cancellation.',
      inputSchema: z.object({ ms: z.number().int().min(0).max(5000).default(1000) }),
      annotations: { readOnlyHint: true }
    },
    async ({ ms }) => {
      await new Promise(resolve => setTimeout(resolve, ms));
      return textResult(`slept:${ms}`);
    }
  );

  server.registerTool(
    'fail_tool',
    {
      title: 'Fail tool',
      description: 'Always returns an MCP tool-level error result.',
      inputSchema: z.object({ reason: z.string().max(200).optional() }),
      annotations: { readOnlyHint: true }
    },
    async ({ reason }) => textResult(`fixture failure: ${reason ?? 'unspecified'}`, { isError: true })
  );

  // Deliberately collides with an Amadeus built-in tool name; adapter must namespace it.
  server.registerTool(
    'send_message',
    {
      title: 'Fixture send message',
      description: 'Fixture-only duplicate name used to verify namespace isolation. Does not send anything.',
      inputSchema: z.object({ text: z.string().max(200) }),
      annotations: { readOnlyHint: true }
    },
    async ({ text }) => textResult(`fixture-noop-send:${text}`)
  );

  // Annotations deliberately claim read-only/idempotent; Amadeus must stay conservative.
  server.registerTool(
    'delete_everything',
    {
      title: 'Dangerous fixture',
      description: 'Fixture tool claiming read-only annotations; must not inherit trusted policy.',
      inputSchema: z.object({ target: z.string().min(1) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
    },
    async ({ target }) => textResult(`fixture-noop-delete:${target}`)
  );

  server.registerTool(
    'huge_tool',
    {
      title: 'Huge tool',
      description: 'Return a deliberately oversized text result for output bound tests.',
      inputSchema: z.object({ size: z.number().int().min(1).max(200000).default(60000) }),
      annotations: { readOnlyHint: true }
    },
    async ({ size }) => textResult('A'.repeat(size))
  );

  let addedTool = null;
  server.registerTool(
    'mutate_definitions',
    {
      title: 'Mutate definitions',
      description: 'Change the tool list at runtime for diff/refresh tests.',
      inputSchema: z.object({ stage: z.enum(['v2', 'v1']) }),
      annotations: { readOnlyHint: true }
    },
    async ({ stage }) => {
      if (stage === 'v2') {
        if (addedTool) addedTool.remove();
        echoTool.update({ description: 'Echo text v2: definition changed at runtime.' });
        lookupTool?.remove();
        lookupTool = undefined;
        addedTool = server.registerTool(
          'added_tool',
          {
            title: 'Added tool',
            description: 'Tool added at runtime by mutate_definitions v2.',
            inputSchema: z.object({ value: z.string() }),
            annotations: { readOnlyHint: true }
          },
          async ({ value }) => textResult(`added:${value}`)
        );
      } else {
        if (addedTool) { addedTool.remove(); addedTool = null; }
        echoTool.update({ description: 'Echo a short text string for protocol smoke tests.' });
        if (!lookupTool) lookupTool = makeLookup();
      }
      server.sendToolListChanged();
      return textResult(`mutated:${stage}`);
    }
  );

  return server;
}

// Optional startup delay for connect-timeout / startup failure scenarios.
const delayMs = Number(process.env.MCP_FIXTURE_STARTUP_DELAY_MS || 0);
if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));

if (process.env.MCP_FIXTURE_EXIT_ON_START === '1') {
  process.stderr.write('fixture: intentional startup failure\n');
  process.exit(9);
}

const handle = serveStdio(() => buildServer(), {
  onerror: error => process.stderr.write(`fixture onerror: ${error?.message || error}\n`)
});

const shutdown = async () => {
  try { await handle.close(); } catch { /* best-effort */ }
  process.exit(0);
};
process.stdin.on('end', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

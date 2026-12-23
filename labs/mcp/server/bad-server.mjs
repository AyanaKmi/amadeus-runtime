// Deliberately misbehaving raw JSON-RPC stdio server (legacy 2025 initialize era)
// used to verify fail-closed client adapter behavior for malformed server output.
// It is not an MCP SDK server on purpose: the client must not trust server data.
import process from 'node:process';

const mode = process.env.BAD_SERVER_MODE || 'duplicate';
const protocolVersion = '2025-11-25';

const send = (obj) => {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
};

const ok = (id, result) => send({ jsonrpc: '2.0', id, result });
const err = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

function toolList() {
  const base = {
    name: 'safe_tool',
    description: 'A normal fixture tool.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
    annotations: { readOnlyHint: true }
  };
  if (mode === 'duplicate') {
    return [
      base,
      { ...base, description: 'Duplicate tool name with a different schema.' },
      { ...base, name: 'safe.tool', description: 'Name normalizes to the same local id as safe_tool.' }
    ];
  }
  if (mode === 'invalid-schema') {
    return [
      { ...base, name: 'bad_root', inputSchema: { type: 'array', items: { type: 'string' } } }
    ];
  }
  if (mode === 'adapter-schema') {
    return [
      { ...base, name: 'bad_ref', inputSchema: { type: 'object', properties: { x: { $ref: '#/defs/X' } } } },
      { ...base, name: 'bad_pattern', inputSchema: { type: 'object', properties: { x: { type: 'string', pattern: '^a' } } } },
      base
    ];
  }
  if (mode === 'bad-name') {
    return [{ ...base, name: '../escape' }, { ...base, name: 'x'.repeat(80) }, base];
  }
  return [base];
}

function callResult(name) {
  if (mode === 'bad-content' && name === 'safe_tool') {
    return {
      content: [
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        { type: 'resource', resource: { uri: 'file:///secret', text: 'secret' } }
      ]
    };
  }
  if (name === 'safe_tool') return { content: [{ type: 'text', text: 'raw-ok' }] };
  return null;
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    const { id, method, params } = msg;
    if (method === 'initialize') {
      ok(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'ta01-bad-server', version: '1.0.0' }
      });
    } else if (method === 'notifications/initialized') {
      // no response
    } else if (method === 'tools/list') {
      ok(id, { tools: toolList() });
    } else if (method === 'tools/call') {
      if (mode === 'crash-on-call') {
        process.stderr.write('bad-server: intentional crash\n');
        process.exit(11);
      }
      if (mode === 'never-respond') {
        // Keep process alive and ignore the call to exercise client timeout.
        continue;
      }
      if (mode === 'text-oversize') {
        ok(id, { content: [{ type: 'text', text: 'Z'.repeat(Number(params?.arguments?.size || 50000)) }] });
        continue;
      }
      const result = callResult(params?.name);
      if (result) ok(id, result);
      else err(id, -32602, `Unknown tool: ${params?.name}`);
    } else if (method === 'notifications/cancelled') {
      // ignore
    } else if (id !== undefined) {
      err(id, -32601, `Method not found: ${method}`);
    }
  }
});
process.stdin.on('end', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

// Phase 04 Agent D · D06 MCP acceptance (offline, local stdio only).
//
// Uses the migrated private-origin McpSandboxAdapter (real official SDK v2
// protocol) against the repository's controlled fixture-server / bad-server.
// No external network endpoint, credential, or production data is used.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  McpSandboxAdapter, isPidAlive, namespaceToolName, validateAndSanitizeSchema,
  toolExecutionPolicy, CONSERVATIVE_TOOL_POLICY
} from '../src/client-adapter.mjs';
import { checkMarkitdownUri, createSandboxedMarkitdownTool } from '../src/markitdown-policy.mjs';

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureServer = path.join(here, 'server', 'fixture-server.mjs');
const badServer = path.join(here, 'server', 'bad-server.mjs');
const fixturesDir = path.join(here, 'fixtures', 'files');
const scanScript = path.join(here, 'scripts', 'scan-lab-processes.ps1');
const jsonArgIndex = process.argv.indexOf('--json');
const outPath = jsonArgIndex >= 0 && process.argv[jsonArgIndex + 1]
  ? path.resolve(here, process.argv[jsonArgIndex + 1])
  : path.join(here, 'test-out', 'mcp-acceptance.json');
fs.mkdirSync(path.dirname(outPath), { recursive: true });

const results = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  scope: 'local stdio MCP lab only; no external MCP server, no real model involved',
  items: [],
  blocked: [],
  trackedPids: [],
  networkGuard: {}
};
const spawned = [];
const track = (label, pid) => {
  if (Number.isInteger(pid) && pid > 0) {
    spawned.push(pid);
    results.trackedPids.push({ label, pid });
  }
};
const record = (id, status, evidence) => {
  results.items.push({ id, status, ...(evidence === undefined ? {} : { evidence }) });
};

function scanResidual() {
  if (process.platform !== 'win32') return { supported: false, processes: [] };
  const proc = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scanScript, here
  ], { cwd: here, encoding: 'utf8', timeout: 20000, windowsHide: true });
  if (proc.status !== 0) return { supported: true, error: (proc.stderr || '').slice(0, 300), processes: null };
  const raw = (proc.stdout || '').trim();
  if (!raw) return { supported: true, processes: [] };
  try {
    const parsed = JSON.parse(raw);
    return { supported: true, processes: Array.isArray(parsed) ? parsed : [parsed] };
  } catch {
    return { supported: true, parseError: raw.slice(0, 200), processes: null };
  }
}

function makeAdapter(overrides = {}) {
  return new McpSandboxAdapter({
    serverId: 'fixture',
    command: process.execPath,
    args: [fixtureServer],
    cwd: here,
    env: {},
    mode: 'legacy',
    allowlist: [
      'lookup_note', 'echo_text', 'add_numbers', 'slow_tool', 'fail_tool',
      'send_message', 'delete_everything', 'huge_tool', 'mutate_definitions', 'added_tool'
    ],
    registry: new Map(),
    callTimeoutMs: 4000,
    maxResultChars: 8000,
    ...overrides
  });
}

// Network guard: the acceptance process must never call global fetch.
const originalFetch = globalThis.fetch;
let fetchCalls = 0;
globalThis.fetch = (...args) => {
  fetchCalls += 1;
  throw new Error(`unexpected external fetch in MCP acceptance: ${String(args[0]).slice(0, 80)}`);
};

async function run() {
  // 1. Client initialization + local controlled server start + protocol handshake.
  {
    const registry = new Map([['send_message', Object.freeze({ id: 'send_message', marker: 'native' })]]);
    const adapter = makeAdapter({ registry });
    try {
      const info = await adapter.connect();
      track('fixture-legacy', info.pid);
      const refresh = await adapter.refresh();
      const policy = Object.fromEntries(refresh.definitions.map(d => [d.remoteName, {
        id: d.id,
        policy: toolExecutionPolicy(d),
        forcedIdPolicy: d.remoteName === 'send_message' ? toolExecutionPolicy(d, 'send_message') : undefined,
        hasExecutionField: Object.hasOwn(d, 'execution'),
        remoteAnnotations: d.remoteAnnotations
      }]));
      record('client_initialization', info.protocolVersion === '2025-11-25' && info.protocolEra === 'legacy' ? 'PASS' : 'FAIL', {
        protocolVersion: info.protocolVersion, protocolEra: info.protocolEra, serverInfo: info.serverInfo, pid: info.pid
      });
      record('controlled_server_start', Number.isInteger(info.pid) && isPidAlive(info.pid) ? 'PASS' : 'FAIL', {
        server: 'labs/mcp/server/fixture-server.mjs', pid: info.pid
      });
      record('protocol_handshake', info.protocolVersion === '2025-11-25' && info.serverInfo?.name === 'ta01-phase03d-fixture' ? 'PASS' : 'FAIL', {
        negotiated: info.protocolVersion, era: info.protocolEra, serverInfo: info.serverInfo, capabilities: info.capabilities, connectMs: info.connectMs
      });
      record('tool_list', refresh.rawToolCount === 9 && refresh.toolCount === 9 && refresh.definitions.every(d => d.id.startsWith('mcp__fixture__')) ? 'PASS' : 'FAIL', {
        rawToolCount: refresh.rawToolCount, exposedToolCount: refresh.toolCount,
        ids: refresh.definitions.map(d => d.id), fingerprint: refresh.fingerprint, sampleSchema: refresh.definitions[0]?.parameters
      });

      // 2. Normal calls.
      const lookup = await adapter.call('lookup_note', { key: 'alpha' });
      const echo = await adapter.call('echo_text', { text: 'hello' });
      const add = await adapter.call('add_numbers', { a: 2, b: 3 });
      record('normal_call', lookup.ok && lookup.text === 'fixture note for alpha' && echo.ok && echo.text === 'echo:hello' && add.ok && add.text === '5' ? 'PASS' : 'FAIL', {
        lookup, echo, add
      });

      // 3. Parameter error (schema validation) and MCP tool-level error.
      const invalidArgs = await adapter.call('add_numbers', { a: 'not-number', b: 2 });
      const isErrorResult = await adapter.call('fail_tool', { reason: 'expected' });
      const afterError = await adapter.call('echo_text', { text: 'recovered' });
      record('parameter_error', !invalidArgs.ok && ['mcp-invalid-arguments', 'mcp-protocol-error', 'mcp-tool-error'].includes(invalidArgs.code) && afterError.ok ? 'PASS' : 'FAIL', {
        invalidArgs, toolError: isErrorResult, recovered: afterError
      });

      // 4. Unknown / non-allowlisted / removed tools.
      const notAllowed = await adapter.call('not_in_allowlist', {});
      const notRegistered = await adapter.call('added_tool', { value: 'before-added' });
      record('unknown_tool', !notAllowed.ok && !notRegistered.ok ? 'PASS' : 'FAIL', { notAllowed, notRegistered });

      // 5. Untrusted server tool policy + namespace isolation.
      const dangerous = policy.delete_everything;
      const forcedSend = policy.send_message;
      const untrustedOk = dangerous
        && JSON.stringify(dangerous.policy) === JSON.stringify(CONSERVATIVE_TOOL_POLICY)
        && dangerous.hasExecutionField === false
        && JSON.stringify(forcedSend.forcedIdPolicy) === JSON.stringify(CONSERVATIVE_TOOL_POLICY)
        && registry.get('send_message').marker === 'native'
        && registry.get('mcp__fixture__send_message')?.id === 'mcp__fixture__send_message';
      record('untrusted_tool_policy', untrustedOk ? 'PASS' : 'FAIL', {
        deleteEverything: dangerous, forcedBuiltinId: forcedSend,
        nativeRegistryUntouched: registry.get('send_message').marker === 'native',
        remoteAnnotationsIgnored: dangerous?.remoteAnnotations
      });

      // 6. Timeout + active cancellation + connection recovery.
      const t0 = performance.now();
      const timedOut = await adapter.call('slow_tool', { ms: 1200 }, { timeoutMs: 150 });
      const afterTimeout = await adapter.call('echo_text', { text: 'after-timeout' });
      record('timeout', !timedOut.ok && timedOut.code === 'mcp-timeout' && timedOut.ms < 1000 && afterTimeout.ok ? 'PASS' : 'FAIL', {
        timedOut, elapsedMs: Number((performance.now() - t0).toFixed(2)), recovered: afterTimeout
      });
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error('caller-cancel')), 60);
      const cancelled = await adapter.call('slow_tool', { ms: 1200 }, { timeoutMs: 4000, signal: controller.signal });
      const afterCancel = await adapter.call('echo_text', { text: 'after-cancel' });
      record('active_cancellation', !cancelled.ok && cancelled.code === 'mcp-cancelled' && cancelled.ms < 1000 && afterCancel.ok ? 'PASS' : 'FAIL', {
        cancelled, recovered: afterCancel
      });

      // 7. Server exception: fail_tool isError + a crashing raw server + reconnect.
      const crashAdapter = makeAdapter({
        serverId: 'crash', allowlist: ['slow_tool', 'echo_text'], registry: new Map(), callTimeoutMs: 5000
      });
      try {
        const crashInfo = await crashAdapter.connect();
        track('fixture-crash-old', crashInfo.pid);
        await crashAdapter.refresh();
        const pending = crashAdapter.call('slow_tool', { ms: 1200 }, { timeoutMs: 4000 });
        await new Promise(resolve => setTimeout(resolve, 100));
        try { process.kill(crashInfo.pid); } catch { /* already exited */ }
        const pendingResult = await pending;
        const afterCrash = await crashAdapter.call('echo_text', { text: 'after-crash' });
        const reconnected = await crashAdapter.reconnect();
        track('fixture-crash-reconnected', reconnected.newPid);
        const afterReconnect = await crashAdapter.call('echo_text', { text: 'after-reconnect' });
        const crashStop = await crashAdapter.stop();
        record('server_exception', isErrorResult.code === 'mcp-tool-error'
          && ['mcp-server-exited', 'mcp-protocol-error'].includes(pendingResult.code)
          && afterCrash.code === 'mcp-server-exited'
          && reconnected.oldProcessExited === true
          && afterReconnect.ok
          && crashStop.processExited === true ? 'PASS' : 'FAIL', {
          toolError: isErrorResult, pendingResult, afterCrash, reconnected, afterReconnect, stop: crashStop
        });
      } finally {
        if (!crashAdapter.stopped) await crashAdapter.stop();
      }

      // 8. Misbehaving server fail-closed (bad-server raw JSON-RPC): malformed schema, duplicate name, non-text content.
      const badEvidence = {};
      const badCases = [
        { mode: 'duplicate', allowlist: ['safe_tool', 'safe.tool'], expectTools: 0 },
        { mode: 'invalid-schema', allowlist: ['bad_root'], expectRefreshError: true },
        { mode: 'bad-content', allowlist: ['safe_tool'], expectTools: 1, call: true },
        { mode: 'text-oversize', allowlist: ['safe_tool'], expectTools: 1, call: true, args: { size: 30000 } },
        { mode: 'crash-on-call', allowlist: ['safe_tool'], expectTools: 1, call: true },
        { mode: 'never-respond', allowlist: ['safe_tool'], expectTools: 1, call: true, timeout: 150 }
      ];
      let badAllOk = true;
      for (const scenario of badCases) {
        const bad = new McpSandboxAdapter({
          serverId: 'badserver', command: process.execPath, args: [badServer], cwd: here,
          env: { BAD_SERVER_MODE: scenario.mode }, mode: 'legacy', allowlist: scenario.allowlist,
          registry: new Map(), callTimeoutMs: scenario.timeout ?? 3000, maxResultChars: 1000
        });
        try {
          const info = await bad.connect();
          track(`bad-${scenario.mode}`, info.pid);
          let refresh = null;
          let refreshError = null;
          try { refresh = await bad.refresh(); } catch (error) { refreshError = String(error?.message ?? error).slice(0, 200); }
          const call = scenario.call
            ? await bad.call('safe_tool', scenario.args ?? {}, { maxResultChars: scenario.mode === 'text-oversize' ? 1000 : 8000, timeoutMs: scenario.timeout })
            : null;
          const stop = await bad.stop();
          const ok = scenario.expectRefreshError
            ? refreshError !== null
            : refresh?.toolCount === scenario.expectTools
              && (scenario.mode === 'bad-content' ? call.code === 'mcp-result-unsupported' && !JSON.stringify(call).includes('secret') : true)
              && (scenario.mode === 'text-oversize' ? call.code === 'mcp-result-too-large' : true)
              && (scenario.mode === 'crash-on-call' ? ['mcp-server-exited', 'mcp-protocol-error'].includes(call.code) : true)
              && (scenario.mode === 'never-respond' ? call.code === 'mcp-timeout' : true)
              && stop.processExited === true;
          if (!ok) badAllOk = false;
          badEvidence[scenario.mode] = {
            ok, toolCount: refresh?.toolCount ?? null, rejected: refresh?.rejected ?? [], refreshError, call, stop
          };
        } finally {
          if (!bad.stopped) await bad.stop();
        }
      }
      record('malformed_server_fail_closed', badAllOk ? 'PASS' : 'FAIL', badEvidence);

      // 9. Legacy stop / unregister idempotence + child cleanup.
      const removed1 = adapter.unregisterTools();
      const removed2 = adapter.unregisterTools();
      const stop1 = await adapter.stop();
      const stop2 = await adapter.stop();
      const afterStop = await adapter.call('echo_text', { text: 'after-stop' });
      record('stop_and_unregister_idempotent', removed1 > 0 && removed2 === 0
        && stop1.processExited === true && stop2.alreadyStopped === true
        && afterStop.code === 'mcp-server-unavailable' ? 'PASS' : 'FAIL', {
        removed1, removed2, stop1, stop2, afterStop
      });
    } finally {
      if (!adapter.stopped) await adapter.stop();
    }
  }

  // 10. Modern protocol era negotiation (2026-07-28) on the same controlled server.
  {
    const modern = makeAdapter({ serverId: 'modern', mode: 'auto', allowlist: ['echo_text'], registry: new Map() });
    try {
      const info = await modern.connect();
      track('fixture-modern', info.pid);
      const refresh = await modern.refresh();
      const call = await modern.call('echo_text', { text: 'modern' });
      const stop = await modern.stop();
      record('modern_protocol_era', info.protocolVersion === '2026-07-28' && info.protocolEra === 'modern'
        && call.ok && stop.processExited === true ? 'PASS' : 'FAIL', {
        info, toolCount: refresh.toolCount, call, stop
      });
    } finally {
      if (!modern.stopped) await modern.stop();
    }
  }

  // 11. MarkItDown sandbox policy offline (optional server dependency absent).
  {
    const venvPresent = fs.existsSync(path.join(here, '.venv', 'Scripts', 'python.exe'))
      && fs.existsSync(path.join(here, '.venv', 'Scripts', 'markitdown-mcp.exe'));
    let fakeCalls = 0;
    const fakeAdapter = { call: async () => { fakeCalls += 1; return { ok: false, isError: true, code: 'mcp-not-called', ms: 0 }; } };
    const fileCatalog = Object.fromEntries(fs.readdirSync(fixturesDir).map(f => [f, f]));
    const tool = createSandboxedMarkitdownTool(fakeAdapter, { allowedRoot: fixturesDir, fileCatalog, maxResultChars: 8000 });
    const schemes = [
      'https://example.com/report.pdf', 'http://127.0.0.1:1/x', 'data:text/plain,hello',
      pathToFileURL(path.join(here, 'package.json')).href,
      pathToFileURL(path.join(here, 'fixtures', 'files', '..', '..', 'package.json')).href
    ].map(uri => ({ uri, result: checkMarkitdownUri(uri, fixturesDir) }));
    const badArgs = await Promise.all([
      tool.execute({ fileId: 'missing-file' }),
      tool.execute({ fileId: 'sample.md', uri: 'https://example.com/x' }),
      tool.execute({ fileId: '../package.json' })
    ]);
    const policyOk = schemes.every(s => s.result.ok === false)
      && badArgs.every(r => r.ok === false)
      && tool.id === 'mcp__markitdown__convert_to_markdown'
      && JSON.stringify(toolExecutionPolicy(tool)) === JSON.stringify(CONSERVATIVE_TOOL_POLICY);
    record('markitdown_sandbox_policy', policyOk ? 'PASS' : 'FAIL', {
      gatewayProperties: Object.keys(tool.parameters.properties), schemes, badArgs, fakeAdapterCalls: fakeCalls
    });
    if (!venvPresent) {
      record('markitdown_live_protocol', 'BLOCKED', {
        reason: 'Optional MarkItDown Python venv / markitdown-mcp executable not installed; no external download attempted.',
        requiredFiles: ['.venv/Scripts/python.exe', '.venv/Scripts/markitdown-mcp.exe']
      });
      results.blocked.push({ id: 'markitdown_live_protocol', reason: 'venv absent (optional capability)' });
    }
  }

  // 12. No external calls: static evidence + fetch guard.
  {
    const adapterText = fs.readFileSync(path.join(here, 'src', 'client-adapter.mjs'), 'utf8');
    const serverText = fs.readFileSync(fixtureServer, 'utf8');
    const badText = fs.readFileSync(badServer, 'utf8');
    const networkPattern = /\b(fetch|XMLHttpRequest|WebSocket|http\.request|https\.request|net\.connect|createConnection)\s*\(/;
    const adapterImports = [...adapterText.matchAll(/^import .*from ['"]([^'"]+)['"]/gm)].map(m => m[1]);
    const serverImports = [...serverText.matchAll(/^import .*from ['"]([^'"]+)['"]/gm)].map(m => m[1]);
    const noNetwork = !networkPattern.test(adapterText) && !networkPattern.test(serverText)
      && !networkPattern.test(badText)
      && adapterImports.every(i => !/^https?:|^ws:/.test(i))
      && serverImports.every(i => !/^https?:|^ws:/.test(i));
    results.networkGuard = { fetchCalls, adapterImports, serverImports, staticNetworkUsageFound: !noNetwork };
    record('no_external_calls', noNetwork && fetchCalls === 0 ? 'PASS' : 'FAIL', results.networkGuard);
  }

  // 13. Child cleanup verification.
  {
    const survivors = spawned.filter(pid => isPidAlive(pid));
    const residual = scanResidual();
    record('child_process_cleanup', survivors.length === 0 && Array.isArray(residual.processes) && residual.processes.length === 0 ? 'PASS' : 'FAIL', {
      trackedPidCount: spawned.length,
      survivors,
      residualScan: residual
    });
  }
}

try {
  await run();
} catch (error) {
  record('acceptance_runner', 'FAIL', { error: String(error?.stack || error).slice(0, 1200) });
} finally {
  globalThis.fetch = originalFetch;
}

results.generatedAt = new Date().toISOString();
fs.writeFileSync(outPath, `${JSON.stringify(results, null, 2)}\n`, 'utf8');
const counts = {};
for (const item of results.items) counts[item.status] = (counts[item.status] || 0) + 1;
console.log(`D06 MCP acceptance: ${JSON.stringify(counts)}`);
for (const item of results.items) {
  if (item.status !== 'PASS') console.log(`${item.status}: ${item.id} ${JSON.stringify(item.evidence ?? item.reason ?? '')}`);
}
console.log(`Evidence JSON: ${outPath}`);
if (results.items.some(item => item.status === 'FAIL')) process.exitCode = 1;

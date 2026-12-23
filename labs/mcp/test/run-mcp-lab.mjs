// TA-01 Phase 03-D isolated MCP Client + MarkItDown sandbox verification.
// Run from labs/mcp: node test/run-mcp-lab.mjs --json test-out/mcp-lab-results.json
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpSandboxAdapter, isPidAlive, namespaceToolName, sanitizeDescription, validateAndSanitizeSchema, toolFingerprint, toolExecutionPolicy, CONSERVATIVE_TOOL_POLICY } from '../src/client-adapter.mjs';
import { checkMarkitdownUri, createSandboxedMarkitdownTool } from '../src/markitdown-policy.mjs';
// L2 migration adaptation: the private SharedFileTextReader is not part of the
// tool-runtime migration; the native comparison matrix is skipped when absent.
let SharedFileTextReader = null;
try {
  const optionalReader = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'src', 'capabilities', 'files', 'shared-file-text-reader.js')).href;
  ({ SharedFileTextReader } = await import(optionalReader));
} catch { /* private native reader not migrated */ }

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixturesDir = path.join(here, 'fixtures', 'files');
const fixtureServer = path.join(here, 'server', 'fixture-server.mjs');
const badServer = path.join(here, 'server', 'bad-server.mjs');
const directScript = path.join(here, 'scripts', 'markitdown_direct.py');
const fullPython = path.join(here, '.venv', 'Scripts', 'python.exe');
const basePython = path.join(here, '.venv-base', 'Scripts', 'python.exe');
const markitdownExe = path.join(here, '.venv', 'Scripts', 'markitdown-mcp.exe');
const scanScript = path.join(here, 'scripts', 'scan-lab-processes.ps1');

const jsonArgIndex = process.argv.indexOf('--json');
const outPath = jsonArgIndex >= 0 && process.argv[jsonArgIndex + 1]
  ? path.resolve(here, process.argv[jsonArgIndex + 1])
  : path.join(here, 'test-out', 'mcp-lab-results.json');
fs.mkdirSync(path.dirname(outPath), { recursive: true });

const results = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  platform: `${process.platform}-${process.arch}`,
  labRoot: here,
  versions: {},
  sdkScenarios: {},
  protocolMatrix: {},
  markitdownMatrix: {},
  nativeMatrix: {},
  policyAndSecurity: {},
  timings: { note: 'Functional-pass preliminary timings only; full benchmark deferred to TA-01 S3.' },
  processCleanup: { spawned: [], checks: [] },
  blocked: [],
  assertions: []
};
const spawned = [];
const trackPid = (label, pid) => {
  if (Number.isInteger(pid) && pid > 0) {
    const entry = { label, pid };
    spawned.push(entry);
    results.processCleanup.spawned.push(entry);
  }
  return pid;
};
const check = (condition, label, detail = null) => {
  results.assertions.push({ label, pass: Boolean(condition), ...(detail === null ? {} : { detail }) });
};
const round = n => Number(Number(n).toFixed(2));
const jsonSafe = value => JSON.parse(JSON.stringify(value));

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

function installVersions() {
  const clientPkg = readJson(path.join(here, 'node_modules/@modelcontextprotocol/client/package.json'));
  const serverPkg = readJson(path.join(here, 'node_modules/@modelcontextprotocol/server/package.json'));
  const coreDir = path.join(here, 'node_modules/@modelcontextprotocol/core/package.json');
  const corePkg = fs.existsSync(coreDir) ? readJson(coreDir) : null;
  const zodPkg = readJson(path.join(here, 'node_modules/zod/package.json'));
  const labPkg = readJson(path.join(here, 'package.json'));
  const npmList = spawnSync('cmd.exe', ['/d', '/c', 'npm ls --depth=0 --json'], { cwd: here, encoding: 'utf8' });
  let npmTree = null;
  try { npmTree = JSON.parse(npmList.stdout); } catch { npmTree = { raw: npmList.stdout.slice(0, 500) }; }
  results.versions.node = {
    node: process.version,
    declared: labPkg.dependencies,
    installed: {
      '@modelcontextprotocol/client': { version: clientPkg.version, license: clientPkg.license, engines: clientPkg.engines },
      '@modelcontextprotocol/server': { version: serverPkg.version, license: serverPkg.license, engines: serverPkg.engines },
      '@modelcontextprotocol/core': corePkg ? { version: corePkg.version, license: corePkg.license } : null,
      zod: { version: zodPkg.version, license: zodPkg.license }
    },
    npmLs: npmTree
  };
  results.versions.python = {
    fullVenvPython: fullPython,
    baseVenvPython: basePython,
    markitdownMcpExe: markitdownExe
  };
  check(clientPkg.version === '2.5.0', 'npm client v2 installed 2.5.0', clientPkg.version);
  check(serverPkg.version === '2.5.0', 'npm server v2 installed 2.5.0', serverPkg.version);
}

function fixtureCatalog() {
  const files = fs.readdirSync(fixturesDir).sort();
  const meta = {
    'cjk_newlines.txt': { terms: ['标题', '中文测试', 'English', '日本語', '结束行'], kind: 'text', expectSupported: true },
    'sample.md': { terms: ['产品周报', 'MCP', '日本語', 'Revenue'], kind: 'markdown', expectHeading: true, expectTable: true },
    'sample.html': { terms: ['季度报告', 'English', '日本語', '华东', '1200'], kind: 'html', expectHeading: true, expectTable: true, noScript: 'script_should_not_appear' },
    'sample.pdf': { terms: ['Quarterly Report 2026', 'Revenue grew 12 percent', 'Region: East 1200', 'Page 1 of 1'], kind: 'pdf-text', expectSupported: true },
    'sample.docx': { terms: ['项目报告', 'English', '日本語', '地区', '销售额', '华东', '结束语'], kind: 'docx', expectHeading: true, expectTable: true },
    'sample.xlsx': { terms: ['销售报告', 'Sales', '华东', '1200', '日本', '日本語メモ', 'Notes', 'Second sheet'], kind: 'xlsx', expectTable: true },
    'sample.pptx': { terms: ['演示标题', 'MCP', 'MarkItDown', '日本語', '数据表', '华东', '1200'], kind: 'pptx', expectHeading: true, expectTable: true },
    'sample.csv': { terms: ['地区', 'Region', 'Score', '华东', 'East', '95', '日本語'], kind: 'csv', expectTable: true },
    'empty.txt': { terms: [], kind: 'empty', expectEmpty: true },
    'corrupt.pdf': { terms: ['%PDF-1.4'], kind: 'corrupt-pdf', expectError: true },
    'corrupt.docx': { terms: [], kind: 'corrupt-docx', expectError: true },
    'unsupported.bin': { terms: [], kind: 'unsupported-binary', expectError: true }
  };
  return { files, meta };
}

const catalog = fixtureCatalog();

function analyzeText(meta, text) {
  const value = typeof text === 'string' ? text : '';
  const lines = value.split(/\r?\n/);
  const hasHeading = lines.some(line => /^#{1,6}\s+\S/.test(line.trim()));
  const hasTable = lines.some((line, i) => line.includes('|') && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] || '') )
    || (value.includes('|') && /\|\s*-{2,}/.test(value));
  const cjk = [...value].filter(ch => /[\u3040-\u30ff\u4e00-\u9fff]/.test(ch)).length;
  return {
    chars: value.length,
    lines: lines.length,
    hasHeading,
    hasTable,
    hasPipe: value.includes('|'),
    cjkChars: cjk,
    hasCR: value.includes('\r'),
    termsFound: Object.fromEntries((meta.terms || []).map(term => [term, value.includes(term)])),
    allTermsFound: (meta.terms || []).every(term => value.includes(term)),
    rawHtmlTags: /<\/?(?:html|body|h1|h2|table|tr|td|th|p|ul|li|a)\b/i.test(value),
    scriptLeak: Boolean(meta.noScript && value.includes(meta.noScript)),
    spreadsheetArtifacts: /(?:Unnamed:|NaN)/.test(value),
    mojibakeSuspect: /[\u0080-\u02ff]{2,}|偋̄|湯琠/.test(value)
  };
}

function classifyMCPResult(result) {
  if (result.ok) return null;
  return result.code || 'mcp-error';
}

function runDirectOnce(python, filePath) {
  const t0 = performance.now();
  const proc = spawnSync(python, [directScript, '--file', filePath], {
    cwd: here,
    timeout: 60000,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
  });
  const wallMs = round(performance.now() - t0);
  if (proc.status !== 0) {
    return { ok: false, wallMs, processError: `exit=${proc.status}`, stderr: (proc.stderr || '').slice(0, 300) };
  }
  let parsed;
  try { parsed = JSON.parse(proc.stdout.trim()); }
  catch { return { ok: false, wallMs, processError: 'json-parse', stdout: String(proc.stdout).slice(0, 200) }; }
  return { ...parsed, wallMs };
}

function runDirectBatch(python, requests) {
  const input = requests.map(r => JSON.stringify(r)).join('\n') + '\n';
  const proc = spawnSync(python, [directScript, '--batch-jsonl'], {
    cwd: here,
    input,
    timeout: 120000,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
  });
  if (proc.status !== 0) {
    return { ok: false, processError: `exit=${proc.status}`, stderr: (proc.stderr || '').slice(0, 500) };
  }
  const lines = proc.stdout.split(/\r?\n/).filter(Boolean);
  const parsed = lines.map(line => JSON.parse(line));
  const map = new Map(parsed.map(item => [path.basename(item.path), item]));
  return { ok: true, firstImportMs: parsed[0]?.importMs ?? null, firstInitMs: parsed[0]?.initMs ?? null, map };
}

function makeAdapter(overrides = {}) {
  return new McpSandboxAdapter({
    serverId: 'fixture',
    command: process.execPath,
    args: [fixtureServer],
    cwd: here,
    env: {},
    mode: 'legacy',
    allowlist: ['lookup_note', 'echo_text', 'add_numbers', 'slow_tool', 'fail_tool', 'send_message', 'delete_everything', 'huge_tool', 'mutate_definitions', 'added_tool'],
    registry: new Map(),
    callTimeoutMs: 4000,
    maxResultChars: 8000,
    ...overrides
  });
}

async function runSdkScenarios() {
  // 1. Legacy initialize + tools/list + schema mapping + static allowlist + policy.
  {
    const registry = new Map([['send_message', Object.freeze({ id: 'send_message', marker: 'native-built-in' })]]);
    const adapter = makeAdapter({ registry });
    try {
      const info = await adapter.connect();
      trackPid('fixture-legacy', info.pid);
      const refresh = await adapter.refresh();
      const policies = Object.fromEntries(refresh.definitions.map(def => [def.remoteName, {
        id: def.id,
        policy: toolExecutionPolicy(def),
        forcedBuiltinIdPolicy: def.remoteName === 'send_message' ? toolExecutionPolicy(def, 'send_message') : undefined,
        hasExecutionField: Object.hasOwn(def, 'execution'),
        hasTrustedField: Object.hasOwn(def, 'trustedExecution'),
        remoteAnnotations: def.remoteAnnotations
      }]));
      const callLookup = await adapter.call('lookup_note', { key: 'alpha' });
      const callEcho = await adapter.call('echo_text', { text: 'hello' });
      results.sdkScenarios.legacyInitialize = {
        connect: info,
        refresh: {
          toolCount: refresh.toolCount,
          rawToolCount: refresh.rawToolCount,
          ids: refresh.definitions.map(d => d.id),
          fingerprint: refresh.fingerprint,
          schemaChars: refresh.schemaChars,
          indexLines: refresh.indexLines,
          listMs: refresh.listMs,
          definitions: refresh.definitions.map(d => ({
            id: d.id, remoteName: d.remoteName, description: d.description,
            parameters: d.parameters, remoteAnnotations: d.remoteAnnotations
          }))
        },
        callLookup,
        callEcho,
        policies,
        nativeSendMessageUntouched: registry.get('send_message')?.marker === 'native-built-in',
        storedSendMessageIsAdapterOwned: registry.get('mcp__fixture__send_message')?.id === 'mcp__fixture__send_message'
      };
      check(info.protocolVersion === '2025-11-25' && info.protocolEra === 'legacy', 'legacy initialize negotiates 2025-11-25', info);
      check(refresh.toolCount === 9, 'fixture tools discovered through official v2 SDK', refresh.toolCount);
      check(callLookup.ok && callLookup.text === 'fixture note for alpha', 'allowed tool call works (lookup_note)');
      check(callEcho.ok && callEcho.text === 'echo:hello', 'allowed tool call works (echo_text)');
      check(results.sdkScenarios.legacyInitialize.nativeSendMessageUntouched, 'native send_message not overwritten');
      check(refresh.definitions.every(d => !d.id.startsWith('send_message')), 'remote send_message namespaced');
      const del = policies.delete_everything;
      check(JSON.stringify(del.policy) === JSON.stringify(CONSERVATIVE_TOOL_POLICY), 'untrusted annotations do not override conservative policy');
      check(del.hasExecutionField === false && del.hasTrustedField === false, 'adapter definition has no execution/trusted fields');
      check(JSON.stringify(policies.send_message.forcedBuiltinIdPolicy) === JSON.stringify(CONSERVATIVE_TOOL_POLICY), 'forced builtin id still conservative');

      // Static allowlist enforcement: call a non-allowlisted tool is rejected before JSON-RPC.
      const beforeNonAllow = await adapter.call('add_numbers', { a: 1, b: 2 });
      // Actually add_numbers is allowlisted in makeAdapter; create second adapter for narrow allowlist below.
      results.sdkScenarios.legacyInitialize.callAdd = beforeNonAllow;

      // Invalid arguments + tool-level error + recovery.
      const invalidArgs = await adapter.call('add_numbers', { a: 'not-number', b: 2 });
      const toolError = await adapter.call('fail_tool', { reason: 'expected' });
      const afterErrors = await adapter.call('echo_text', { text: 'still-alive' });
      results.sdkScenarios.invalidArguments = { invalidArgs, toolError, afterErrors };
      check(!invalidArgs.ok && ['mcp-invalid-arguments', 'mcp-protocol-error', 'mcp-tool-error'].includes(invalidArgs.code), 'invalid arguments rejected', invalidArgs);
      check(!toolError.ok && toolError.code === 'mcp-tool-error' && toolError.isError, 'MCP isError mapped to tool error', toolError);
      check(afterErrors.ok, 'call succeeds after argument/tool errors');

      // Timeout + caller cancellation + recovery.
      const timeoutCall = await adapter.call('slow_tool', { ms: 1200 }, { timeoutMs: 150 });
      const afterTimeout = await adapter.call('echo_text', { text: 'after-timeout' });
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error('caller-cancel')), 80);
      const cancelCall = await adapter.call('slow_tool', { ms: 1200 }, { timeoutMs: 4000, signal: controller.signal });
      const afterCancel = await adapter.call('echo_text', { text: 'after-cancel' });
      results.sdkScenarios.timeoutAndCancel = { timeoutCall, afterTimeout, cancelCall, afterCancel };
      check(!timeoutCall.ok && timeoutCall.code === 'mcp-timeout' && timeoutCall.ms < 1000, 'call timeout returns mcp-timeout', timeoutCall);
      check(afterTimeout.ok, 'connection usable after timeout');
      check(!cancelCall.ok && cancelCall.code === 'mcp-cancelled' && cancelCall.ms < 1000, 'caller cancellation returns mcp-cancelled', cancelCall);
      check(afterCancel.ok, 'connection usable after cancellation');

      // Output too large + unsupported content via bad server later.
      const huge = await adapter.call('huge_tool', { size: 60000 }, { maxResultChars: 8000 });
      const okAfterHuge = await adapter.call('echo_text', { text: 'after-huge' });
      results.sdkScenarios.outputTooLarge = { huge, okAfterHuge };
      check(!huge.ok && huge.code === 'mcp-result-too-large' && huge.text === undefined, 'oversized output rejected with fixed code');
      check(okAfterHuge.ok, 'connection usable after oversized output');

      // Tool definition changes on a live connection.
      const mutateV2 = await adapter.call('mutate_definitions', { stage: 'v2' });
      const refreshV2 = await adapter.refresh();
      const callAdded = await adapter.call('added_tool', { value: 'x' });
      const removedCall = await adapter.call('lookup_note', { key: 'after-removed' });
      const changedEcho = await adapter.call('echo_text', { text: 'v2' });
      const mutateV1 = await adapter.call('mutate_definitions', { stage: 'v1' });
      const refreshV1 = await adapter.refresh();
      results.sdkScenarios.toolDefinitionChange = {
        mutateV2, v2: { count: refreshV2.toolCount, ids: refreshV2.definitions.map(d => d.id), diff: refreshV2.diff, fingerprint: refreshV2.fingerprint },
        callAdded, removedCall, changedEcho,
        mutateV1, v1: { count: refreshV1.toolCount, ids: refreshV1.definitions.map(d => d.id), diff: refreshV1.diff, fingerprint: refreshV1.fingerprint }
      };
      check(refreshV2.diff.removed.includes('mcp__fixture__lookup_note'), 'tool removal detected in diff', refreshV2.diff);
      check(refreshV2.diff.added.includes('mcp__fixture__added_tool'), 'tool addition detected in diff', refreshV2.diff);
      check(refreshV2.diff.changed.includes('mcp__fixture__echo_text'), 'changed tool definition detected in diff', refreshV2.diff);
      check(refreshV2.fingerprint !== refresh.fingerprint, 'tool list fingerprint changes on mutation');
      check(!removedCall.ok && removedCall.code === 'mcp-tool-not-found', 'removed tool stays allowlisted but is not registered -> rejected', removedCall);
      check(callAdded.ok && changedEcho.ok, 'added/changed tools callable after refresh');
      check(refreshV1.diff.added.includes('mcp__fixture__lookup_note') && refreshV1.diff.removed.includes('mcp__fixture__added_tool'), 'revert diff adds/removes as expected', refreshV1.diff);

      // Repeated unregister + stop idempotence.
      const removed1 = adapter.unregisterTools();
      const removed2 = adapter.unregisterTools();
      const registryAfter = { hasBuiltin: registry.has('send_message'), hasNamespaced: registry.has('mcp__fixture__send_message'), size: registry.size };
      const callAfterUnregister = await adapter.call('echo_text', { text: 'after-unregister' });
      results.sdkScenarios.unregisterAndStop = { removed1, removed2, registryAfter, callAfterUnregister };
      check(removed1 > 0 && removed2 === 0, 'unregisterTools is idempotent', { removed1, removed2 });
      check(registryAfter.hasBuiltin && !registryAfter.hasNamespaced, 'unregister preserves built-in and removes only owned ids', registryAfter);
      check(!callAfterUnregister.ok, 'call fails after unregister', callAfterUnregister);
      const stop1 = await adapter.stop();
      const stop2 = await adapter.stop();
      const callAfterStop = await adapter.call('echo_text', { text: 'after-stop' });
      results.sdkScenarios.unregisterAndStop.stop1 = stop1;
      results.sdkScenarios.unregisterAndStop.stop2 = stop2;
      results.sdkScenarios.unregisterAndStop.callAfterStop = callAfterStop;
      check(stop1.processExited === true && isPidAlive(info.pid) === false, 'stop closes child process', stop1);
      check(stop2.alreadyStopped === true, 'repeated stop is idempotent', stop2);
      check(!callAfterStop.ok && callAfterStop.code === 'mcp-server-unavailable', 'call after stop fail-closed', callAfterStop);
    } finally {
      if (!adapter.stopped) await adapter.stop();
    }
  }

  // 2. Modern protocol negotiation (2026-07-28) via auto/pin.
  {
    for (const mode of ['auto', { pin: '2026-07-28' }]) {
      const label = typeof mode === 'string' ? mode : 'pin';
      const adapter = makeAdapter({ serverId: 'modfixture', mode, args: [fixtureServer], allowlist: ['echo_text'], registry: new Map() });
      try {
        const info = await adapter.connect();
        trackPid(`fixture-modern-${label}`, info.pid);
        const refresh = await adapter.refresh();
        const call = await adapter.call('echo_text', { text: 'modern' });
        const stop = await adapter.stop();
        results.sdkScenarios[`modern_${label}`] = { connect: info, toolCount: refresh.toolCount, call, stop };
        check(info.protocolVersion === '2026-07-28' && info.protocolEra === 'modern', `modern ${label} negotiates 2026-07-28`, info);
        check(call.ok && call.text === 'echo:modern', `modern ${label} call works`);
        check(stop.processExited === true, `modern ${label} child exits on stop`);
      } finally {
        if (!adapter.stopped) await adapter.stop();
      }
    }
  }

  // 3. Static allowlist narrowness + invalid server id + description sanitize.
  {
    const adapter = makeAdapter({ serverId: 'narrow', allowlist: ['echo_text'], registry: new Map() });
    try {
      await adapter.connect();
      trackPid('fixture-narrow-allowlist', adapter.pid);
      const refresh = await adapter.refresh();
      const denied = await adapter.call('add_numbers', { a: 1, b: 2 });
      const allowed = await adapter.call('echo_text', { text: 'narrow' });
      results.sdkScenarios.staticAllowlist = {
        rawToolCount: refresh.rawToolCount, toolCount: refresh.toolCount, filteredOut: refresh.filteredOut,
        ids: refresh.definitions.map(d => d.id), denied, allowed
      };
      check(refresh.rawToolCount === 9 && refresh.toolCount === 1 && refresh.filteredOut === 8, 'static allowlist exposes only allowed tool', refresh);
      check(!denied.ok && denied.code === 'mcp-tool-not-allowed', 'non-allowlisted call denied before protocol', denied);
      check(allowed.ok, 'allowlisted call works');
    } finally {
      await adapter.stop();
    }
    let invalidServer = null;
    try { namespaceToolName('Bad Server', 'x'); } catch (error) { invalidServer = error.message; }
    results.policyAndSecurity.namespaceValidation = {
      invalidServer,
      invalidTool: (() => { try { namespaceToolName('fixture', '../escape'); return null; } catch (e) { return e.message; } })(),
      tooLong: (() => { try { namespaceToolName('fixture', 'x'.repeat(49)); return null; } catch (e) { return e.message; } })(),
      valid: namespaceToolName('markitdown', 'convert_to_markdown'),
      longDescriptionExample: sanitizeDescription(`line1\n${'x'.repeat(400)}`)
    };
    check(invalidServer === 'INVALID_SERVER_ID', 'invalid serverId rejected');
    check(results.policyAndSecurity.namespaceValidation.valid === 'mcp__markitdown__convert_to_markdown', 'namespaced markitdown tool id stable');
  }

  // 4. Abnormal exit while call pending, fail-closed, reconnect, cleanup.
  {
    const adapter = makeAdapter({ serverId: 'crash', allowlist: ['slow_tool', 'echo_text'], registry: new Map(), callTimeoutMs: 5000 });
    try {
      const info = await adapter.connect();
      trackPid('fixture-crash-old', info.pid);
      await adapter.refresh();
      const pending = adapter.call('slow_tool', { ms: 1200 }, { timeoutMs: 4000 });
      await new Promise(resolve => setTimeout(resolve, 120));
      try { process.kill(info.pid); } catch { /* ignore */ }
      const pendingResult = await pending;
      const afterCrash = await adapter.call('echo_text', { text: 'after-crash' });
      const oldPidDead = !isPidAlive(info.pid);
      const reconnected = await adapter.reconnect();
      trackPid('fixture-crash-reconnected', reconnected.newPid);
      const afterReconnect = await adapter.call('echo_text', { text: 'after-reconnect' });
      const stop = await adapter.stop();
      results.sdkScenarios.abnormalExitAndReconnect = {
        oldPid: info.pid, pendingResult, afterCrash, oldPidDead, reconnected, afterReconnect, stop
      };
      check(!pendingResult.ok && ['mcp-server-exited', 'mcp-protocol-error'].includes(pendingResult.code), 'pending call fails closed on server exit', pendingResult);
      check(!afterCrash.ok && afterCrash.code === 'mcp-server-exited', 'call after crash reports mcp-server-exited', afterCrash);
      check(oldPidDead, 'crashed child PID no longer alive');
      check(reconnected.newPid !== info.pid && reconnected.oldProcessExited, 'reconnect creates new child and confirms old exited', reconnected);
      check(afterReconnect.ok, 'call works after reconnect');
      check(stop.processExited === true && !isPidAlive(reconnected.newPid), 'stop exits reconnected child');
    } finally {
      if (!adapter.stopped) await adapter.stop();
    }
  }

  // 5. Connect timeout / startup failure cleanup.
  {
    const adapter = makeAdapter({
      serverId: 'delay', allowlist: ['echo_text'], registry: new Map(),
      env: { MCP_FIXTURE_STARTUP_DELAY_MS: '2500' }, connectTimeoutMs: 250
    });
    let connectErr = null;
    try {
      await adapter.connect();
    } catch (error) {
      connectErr = { name: error?.name, code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 200) };
    }
    await new Promise(resolve => setTimeout(resolve, 200));
    const strayPid = adapter.transport?.pid ?? null;
    results.sdkScenarios.connectTimeout = { connectErr, pid: adapter.pid, strayPid, cleanup: adapter.lastConnectFailure ?? null };
    check(connectErr !== null, 'connect timeout rejects', connectErr);
    check(adapter.pid === null && adapter.client === null, 'failed connect leaves adapter unconnected');
    results.sdkScenarios.connectTimeout.postScan = scanResidualProcesses();
  }

  // 6. Misbehaving raw server: duplicate names, invalid schemas, non-text content, oversize clean failure.
  {
    const badScenarios = [
      { mode: 'duplicate', allowlist: ['safe_tool', 'safe.tool'], expectTools: 0 },
      { mode: 'invalid-schema', allowlist: ['bad_root'], expectRefreshError: true },
      { mode: 'adapter-schema', allowlist: ['bad_ref', 'bad_pattern', 'safe_tool'], expectTools: 1 },
      { mode: 'bad-name', allowlist: ['../escape', 'x'.repeat(80), 'safe_tool'], expectTools: 1 },
      { mode: 'bad-content', allowlist: ['safe_tool'], expectTools: 1, call: 'safe_tool' },
      { mode: 'text-oversize', allowlist: ['safe_tool'], expectTools: 1, call: 'safe_tool', args: { size: 30000 }, maxResultChars: 1000 }
    ];
    results.sdkScenarios.misbehavingServer = {};
    for (const scenario of badScenarios) {
      const adapter = new McpSandboxAdapter({
        serverId: 'badserver',
        command: process.execPath,
        args: [badServer],
        cwd: here,
        env: { BAD_SERVER_MODE: scenario.mode },
        mode: 'legacy',
        allowlist: scenario.allowlist,
        registry: new Map(),
        callTimeoutMs: 3000,
        maxResultChars: scenario.maxResultChars ?? 8000
      });
      try {
        const info = await adapter.connect();
        trackPid(`bad-server-${scenario.mode}`, info.pid);
        let refresh = null;
        let refreshError = null;
        try {
          refresh = await adapter.refresh();
        } catch (error) {
          refreshError = { name: error?.name ?? null, message: String(error?.message ?? error).slice(0, 400) };
        }
        const call = scenario.call
          ? await adapter.call(scenario.call, scenario.args ?? {}, { maxResultChars: scenario.maxResultChars ?? 8000 })
          : null;
        const stop = await adapter.stop();
        results.sdkScenarios.misbehavingServer[scenario.mode] = {
          toolCount: refresh?.toolCount ?? 0,
          ids: (refresh?.definitions ?? []).map(d => d.id),
          rejected: refresh?.rejected ?? [],
          refreshError,
          call, stop
        };
        if (scenario.expectRefreshError) {
          check(refreshError !== null, `bad server ${scenario.mode}: malformed tools/list rejected by official SDK`, refreshError);
        } else {
          check(refresh && refresh.toolCount === scenario.expectTools, `bad server ${scenario.mode}: rejected invalid definitions`, refresh?.rejected ?? refreshError);
        }
        if (scenario.mode === 'bad-content') {
          check(!call.ok && call.code === 'mcp-result-unsupported' && !JSON.stringify(call).includes('secret'), 'non-text MCP content rejected without leaking payload', call);
        }
        if (scenario.mode === 'text-oversize') {
          check(!call.ok && call.code === 'mcp-result-too-large', 'bad server oversize result rejected', call);
        }
        check(stop.processExited === true, `bad server ${scenario.mode} stopped cleanly`);
      } finally {
        if (!adapter.stopped) await adapter.stop();
      }
    }
  }
}

async function runNativeMatrix() {
  if (!SharedFileTextReader) {
    results.blocked.push({ section: 'nativeMatrix', status: 'BLOCKED', reason: 'private SharedFileTextReader not migrated (not required for MCP protocol acceptance)' });
    results.nativeMatrix = { status: 'BLOCKED', reason: 'private SharedFileTextReader not migrated' };
    return;
  }
  const reader = new SharedFileTextReader({
    fileIntake: {
      resolve: async (_actor, fileId) => {
        const localPath = path.join(fixturesDir, fileId);
        if (!fs.existsSync(localPath)) throw new Error('not-found');
        const stat = fs.statSync(localPath);
        return { ok: true, localPath, file: { name: fileId, size: stat.size } };
      }
    },
    getConfig: () => ({
      ownerId: '12345',
      allow: { private: ['12345'] },
      allowAllWhenEmpty: false,
      localCapability: {
        enabled: true,
        capabilities: ['file.read_ref'],
        users: { '12345': { capabilities: ['file.read_ref'] } }
      }
    })
  });
  const actor = { kind: 'private', chatId: '12345', chatKey: 'private:12345' };
  for (const file of catalog.files) {
    const meta = catalog.meta[file];
    const t0 = performance.now();
    const result = await reader.read(actor, { fileId: file, maxChars: 8000 });
    const ms = round(performance.now() - t0);
    const text = result.ok ? result.text : '';
    results.nativeMatrix[file] = {
      ok: result.ok,
      error: result.ok ? null : result.error,
      truncated: result.ok ? result.truncated : null,
      chars: result.ok ? result.chars : null,
      ms,
      text: result.ok ? text : null,
      analysis: analyzeText(meta, text)
    };
  }
  check(results.nativeMatrix['sample.pdf'].ok === false && results.nativeMatrix['sample.pdf'].error === 'unsupported', 'native reader rejects PDF as unsupported');
  check(results.nativeMatrix['sample.docx'].error === 'unsupported', 'native reader rejects DOCX as unsupported');
  check(results.nativeMatrix['sample.xlsx'].error === 'unsupported', 'native reader rejects XLSX as unsupported');
  check(results.nativeMatrix['sample.pptx'].error === 'unsupported', 'native reader rejects PPTX as unsupported');
  check(results.nativeMatrix['cjk_newlines.txt'].ok === true, 'native reader accepts TXT');
  check(results.nativeMatrix['empty.txt'].ok === true && results.nativeMatrix['empty.txt'].chars === 0, 'native reader accepts empty TXT');
}

async function runMarkitdownMatrix() {
  // L2 migration adaptation: MarkItDown Python venvs are an optional capability.
  // When absent, validate the pure sandbox policy offline and report BLOCKED.
  if (!fs.existsSync(fullPython) || !fs.existsSync(basePython) || !fs.existsSync(markitdownExe)) {
    results.blocked.push({
      section: 'markitdown',
      status: 'BLOCKED',
      reason: 'Optional MarkItDown Python venvs are not installed in this public tree; no external download attempted.'
    });
    results.markitdownMatrix = { status: 'BLOCKED', reason: 'MarkItDown venvs absent' };
    const fakeAdapter = { call: async () => ({ ok: false, isError: true, code: 'mcp-not-called', ms: 0 }) };
    const fileCatalog = Object.fromEntries(catalog.files.map(file => [file, file]));
    const sandboxTool = createSandboxedMarkitdownTool(fakeAdapter, {
      allowedRoot: fixturesDir, fileCatalog, maxResultChars: 8000
    });
    const schemeResults = {};
    for (const uri of [
      'https://example.com/report.pdf',
      'http://127.0.0.1:1/x',
      'data:text/plain,hello',
      pathToFileURL(path.join(here, 'package.json')).href,
      pathToFileURL(path.join(here, 'fixtures', 'files', '..', '..', 'package.json')).href
    ]) {
      schemeResults[uri] = checkMarkitdownUri(uri, fixturesDir);
    }
    const invalidArg = await sandboxTool.execute({ fileId: 'missing-file' });
    const extraArg = await sandboxTool.execute({ fileId: 'sample.md', uri: 'https://example.com/x' });
    const pathArg = await sandboxTool.execute({ fileId: '../package.json' });
    results.policyAndSecurity.markitdownUriGate = {
      allowedRoot: fixturesDir,
      schemeResults,
      invalidArg,
      extraArg,
      pathArg,
      gatewayOnlyExposesFileId: Object.keys(sandboxTool.parameters.properties)
    };
    check(Object.values(schemeResults).every(r => r.ok === false && ['mcp-uri-scheme-denied', 'mcp-path-outside-root', 'mcp-file-not-allowed'].includes(r.code)), 'http/https/data/outside-root URIs denied before MCP call', schemeResults);
    check(invalidArg.ok === false && extraArg.ok === false && pathArg.ok === false, 'invalid model args rejected by sandboxed tool', { invalidArg, extraArg, pathArg });
    check(sandboxTool.id === 'mcp__markitdown__convert_to_markdown', 'markitdown tool id namespaced');
    return;
  }
  // Base venv (markitdown 0.1.10 core deps only) and full venv (via markitdown-mcp) direct batch.
  const requests = catalog.files.map(file => ({ path: path.join(fixturesDir, file), repeat: 1 }));
  const baseBatch = runDirectBatch(basePython, requests);
  const fullHotBatch = runDirectBatch(fullPython, requests);
  const fullCold = {};
  for (const file of catalog.files) {
    const meta = catalog.meta[file];
    const pathFile = path.join(fixturesDir, file);
    const cold = runDirectOnce(fullPython, pathFile);
    const markdown = cold.ok ? cold.markdown : '';
    const first = cold.runs?.[0] ?? null;
    fullCold[file] = {
      ok: cold.ok === true,
      errorType: first && !first.ok ? first.errorType : null,
      error: first && !first.ok ? first.error : null,
      importMs: cold.importMs ?? null,
      initMs: cold.initMs ?? null,
      convertMs: first?.ms ?? null,
      coldTotalMs: cold.coldTotalMs ?? null,
      wallMs: cold.wallMs ?? null,
      markdown: cold.ok ? markdown : null,
      analysis: analyzeText(meta, markdown)
    };
    if (baseBatch.ok) {
      const item = baseBatch.map.get(file);
      const baseRun = item?.runs?.[0];
      const baseText = baseRun?.ok ? baseRun.markdown : '';
      results.markitdownMatrix[file] = {
        kind: meta.kind,
        basePython: {
          ok: baseRun?.ok === true,
          errorType: baseRun && !baseRun.ok ? baseRun.errorType : null,
          error: baseRun && !baseRun.ok ? baseRun.error : null,
          convertMs: baseRun?.ms ?? null,
          markdown: baseRun?.ok ? baseText : null,
          analysis: analyzeText(meta, baseText)
        },
        fullPythonHot: fullHotBatch.ok ? (() => {
          const hotItem = fullHotBatch.map.get(file);
          const hotRun = hotItem?.runs?.[0];
          return {
            ok: hotRun?.ok === true,
            importMs: hotItem?.importMs ?? null,
            initMs: hotItem?.initMs ?? null,
            convertMs: hotRun?.ms ?? null,
            errorType: hotRun && !hotRun.ok ? hotRun.errorType : null
          };
        })() : { batchError: fullHotBatch.processError },
        fullPythonCold: fullCold[file],
        mcp: null
      };
    } else {
      results.markitdownMatrix[file] = { kind: meta.kind, basePython: { batchError: baseBatch.processError } };
    }
  }
  results.timings.directBaseBatch = { importMs: baseBatch.firstImportMs, initMs: baseBatch.firstInitMs };
  results.timings.directFullBatch = { importMs: fullHotBatch.firstImportMs, initMs: fullHotBatch.firstInitMs };

  // MCP server: full matrix on one legacy connection.
  const adapter = new McpSandboxAdapter({
    serverId: 'markitdown',
    command: markitdownExe,
    args: [],
    cwd: here,
    env: {},
    mode: 'legacy',
    allowlist: ['convert_to_markdown'],
    registry: new Map(),
    connectTimeoutMs: 20000,
    callTimeoutMs: 30000,
    maxResultChars: 8000
  });
  try {
    const info = await adapter.connect();
    trackPid('markitdown-legacy', info.pid);
    const refresh = await adapter.refresh();
    const def = refresh.definitions[0];
    const fileCatalog = Object.fromEntries(catalog.files.map(file => [file, file]));
    const sandboxTool = createSandboxedMarkitdownTool(adapter, {
      allowedRoot: fixturesDir,
      fileCatalog,
      maxResultChars: 8000
    });
    const calls = {};
    for (const file of catalog.files) {
      const meta = catalog.meta[file];
      const res = await sandboxTool.execute({ fileId: file });
      calls[file] = {
        ok: res.ok,
        code: res.code ?? null,
        text: res.ok ? res.text : null,
        chars: res.chars ?? null,
        ms: res.ms,
        hasStructuredContent: res.hasStructuredContent ?? null,
        analysis: analyzeText(meta, res.ok ? res.text : '')
      };
      results.markitdownMatrix[file].mcp = calls[file];
    }
    // Hot call timing sample (3 repeats each for PDF and DOCX; functional-stage only).
    const hotSamples = {};
    for (const file of ['sample.pdf', 'sample.docx', 'sample.xlsx']) {
      const runs = [];
      for (let i = 0; i < 3; i += 1) {
        const res = await sandboxTool.execute({ fileId: file });
        runs.push({ ok: res.ok, ms: res.ms });
      }
      hotSamples[file] = runs;
    }
    // Policy gate: non-file schemes and outside-root paths rejected before server call.
    const schemeResults = {};
    for (const uri of [
      'https://example.com/report.pdf',
      'http://127.0.0.1:1/x',
      'data:text/plain,hello',
      pathToFileURL(path.join(here, 'package.json')).href,
      pathToFileURL(path.join(fixturesDir, '..', '..', 'package.json')).href
    ]) {
      schemeResults[uri] = checkMarkitdownUri(uri, fixturesDir);
    }
    const invalidArg = await sandboxTool.execute({ fileId: 'missing-file' });
    const extraArg = await sandboxTool.execute({ fileId: 'sample.txt', uri: 'https://example.com/x' });
    const pathArg = await sandboxTool.execute({ fileId: '../package.json' });
    results.policyAndSecurity.markitdownUriGate = {
      allowedRoot: fixturesDir,
      schemeResults,
      invalidArg,
      extraArg,
      pathArg,
      gatewayOnlyExposesFileId: Object.keys(sandboxTool.parameters.properties)
    };
    check(Object.values(schemeResults).every(r => r.ok === false && ['mcp-uri-scheme-denied', 'mcp-path-outside-root', 'mcp-file-not-allowed'].includes(r.code)), 'http/https/data/outside-root URIs denied before MCP call', schemeResults);
    check(invalidArg.ok === false && extraArg.ok === false && pathArg.ok === false, 'invalid model args rejected by sandboxed tool', { invalidArg, extraArg, pathArg });
    check(def && def.id === 'mcp__markitdown__convert_to_markdown', 'markitdown MCP tool namespaced', def?.id);
    check(JSON.stringify(toolExecutionPolicy(def)) === JSON.stringify(CONSERVATIVE_TOOL_POLICY), 'markitdown MCP tool remains conservative untrusted policy');

    const stop = await adapter.stop();
    results.sdkScenarios.markitdownLegacy = {
      connect: info,
      listMs: refresh.listMs,
      schemaChars: refresh.schemaChars,
      definition: def ? { id: def.id, description: def.description, parameters: def.parameters } : null,
      callCount: calls.length,
      hotSamples,
      stop
    };
    check(info.protocolVersion === '2025-11-25' && info.protocolEra === 'legacy', 'markitdown-mcp legacy initialize works', info);
    check(refresh.toolCount === 1 && def?.id === 'mcp__markitdown__convert_to_markdown', 'markitdown-mcp exposes allowlisted tool');
    check(stop.processExited === true, 'markitdown-mcp legacy child exits', stop);
  } finally {
    if (!adapter.stopped) await adapter.stop();
  }

  // MCP modern connection smoke (auto -> 2026-07-28): one conversion + stop cleanup.
  {
    const modernAdapter = new McpSandboxAdapter({
      serverId: 'markitdownmod',
      command: markitdownExe,
      args: [],
      cwd: here,
      env: {},
      mode: 'auto',
      allowlist: ['convert_to_markdown'],
      registry: new Map(),
      connectTimeoutMs: 20000,
      callTimeoutMs: 30000,
      maxResultChars: 8000
    });
    try {
      const info = await modernAdapter.connect();
      trackPid('markitdown-modern-auto', info.pid);
      const refresh = await modernAdapter.refresh();
      const sandboxTool = createSandboxedMarkitdownTool(modernAdapter, {
        allowedRoot: fixturesDir,
        fileCatalog: { 'sample.pdf': 'sample.pdf' }
      });
      const call = await sandboxTool.execute({ fileId: 'sample.pdf' });
      const stop = await modernAdapter.stop();
      results.sdkScenarios.markitdownModernAuto = { connect: info, toolCount: refresh.toolCount, call, stop };
      check(info.protocolVersion === '2026-07-28' && info.protocolEra === 'modern', 'markitdown-mcp modern auto negotiates 2026-07-28', info);
      check(call.ok, 'markitdown-mcp modern call works', call);
      check(stop.processExited === true, 'markitdown-mcp modern child exits');
    } finally {
      if (!modernAdapter.stopped) await modernAdapter.stop();
    }
  }
}

function scanResidualProcesses() {
  if (process.platform !== 'win32') return { supported: false, processes: [] };
  const proc = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scanScript, here], {
    cwd: here,
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true
  });
  if (proc.status !== 0) return { supported: true, error: (proc.stderr || '').slice(0, 500), processes: null };
  const raw = (proc.stdout || '').trim();
  if (!raw) return { supported: true, processes: [] };
  try {
    const parsed = JSON.parse(raw);
    return { supported: true, processes: Array.isArray(parsed) ? parsed : [parsed] };
  } catch {
    return { supported: true, parseError: raw.slice(0, 300), processes: null };
  }
}

function finalizeCleanup() {
  const liveness = spawned.map(item => ({
    ...item,
    aliveNow: isPidAlive(item.pid)
  }));
  const residual = scanResidualProcesses();
  results.processCleanup.checks = liveness;
  results.processCleanup.residualScan = residual;
  results.processCleanup.allTrackedPidsExited = liveness.every(item => !item.aliveNow);
  results.processCleanup.residualProcessCount = residual.processes ? residual.processes.length : null;
  check(liveness.every(item => !item.aliveNow), 'all tracked child PIDs exited', liveness.filter(i => i.aliveNow));
  check(residual.processes && residual.processes.length === 0, 'no residual lab stdio server/python processes', residual);
}

async function main() {
  installVersions();
  await runNativeMatrix();
  await runSdkScenarios();
  await runMarkitdownMatrix();
  finalizeCleanup();
  results.generatedAt = new Date().toISOString();
  fs.writeFileSync(outPath, `${JSON.stringify(results, null, 2)}\n`, 'utf8');
  const failed = results.assertions.filter(a => !a.pass);
  console.log(`MCP-lab assertions: ${results.assertions.length - failed.length}/${results.assertions.length} PASS`);
  for (const item of failed) console.log(`FAIL: ${item.label} ${JSON.stringify(item.detail)}`);
  console.log(`Evidence JSON: ${outPath}`);
  if (failed.length > 0) process.exitCode = 1;
}

main().catch(error => {
  console.error(error?.stack || error);
  try { finalizeCleanup(); } catch { /* ignore */ }
  try { fs.writeFileSync(outPath, `${JSON.stringify({ ...results, fatalError: String(error?.stack || error) }, null, 2)}\n`, 'utf8'); } catch { /* ignore */ }
  process.exitCode = 2;
});

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, after } from 'node:test';
import {
  DocumentWorkerClient, DocumentWorkerError, DOCUMENT_WORKER_PROTOCOL, documentWorkerSettings
} from '../src/capabilities/files/document-worker-client.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, 'fixtures', 'document-worker-mock.mjs');
const base = await fs.mkdtemp(path.join(os.tmpdir(), 'doc-worker-client-'));
after(async () => { await fs.rm(base, { recursive: true, force: true }); });
const inputPath = path.join(base, 'input.pdf');
await fs.writeFile(inputPath, '%PDF-1.4 mock');
let serial = 0;

function makeClient({ mode = 'normal', settings = {}, enabled = true, envExtra = null, ...options } = {}) {
  const cfg = {
    sharedFileIntake: {
      documentWorker: {
        enabled, pythonPath: null, startupTimeoutMs: 2000, timeoutMs: 2000, idleTimeoutMs: 60000,
        ...settings
      }
    }
  };
  const spawns = [];
  const children = [];
  const spawnImpl = (command, args, spawnOptions) => {
    spawns.push({ command, args, spawnOptions });
    const child = spawn(process.execPath, [fixture, mode], {
      ...spawnOptions,
      env: { ...spawnOptions.env, ...(envExtra || {}) }
    });
    children.push(child);
    return child;
  };
  const client = new DocumentWorkerClient({
    getConfig: () => cfg, spawnImpl, restartCooldownMs: options.restartCooldownMs ?? 20, ...options
  });
  return { client, cfg, spawns, children };
}

const convertArgs = (overrides = {}) => ({
  inputPath, format: 'pdf', maxChars: 4000, fileName: '测试.pdf', ...overrides
});
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(fn, timeoutMs = 3000, label = 'condition') {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return;
    await wait(15);
  }
  throw new Error(`timeout waiting for ${label}`);
}
const rejectsWith = async (promise, code) => {
  await assert.rejects(promise, error => {
    assert.ok(error instanceof DocumentWorkerError, `expected DocumentWorkerError, got ${error}`);
    assert.equal(error.code, code);
    return true;
  });
};

test('disabled worker never spawns and reports UNAVAILABLE', async () => {
  const { client, spawns } = makeClient({ enabled: false });
  await rejectsWith(client.convert(convertArgs()), 'UNAVAILABLE');
  await rejectsWith(client.health(), 'UNAVAILABLE');
  assert.equal(spawns.length, 0);
  assert.equal(client.spawnCount, 0);
  await client.close();
});

test('config pythonPath wins over AMADEUS_DOCUMENT_PYTHON; env only fills absent config', () => {
  const previous = process.env.AMADEUS_DOCUMENT_PYTHON;
  try {
    process.env.AMADEUS_DOCUMENT_PYTHON = 'env-python';
    assert.equal(documentWorkerSettings({ sharedFileIntake: { documentWorker: { pythonPath: null } } }).pythonPath, 'env-python');
    assert.equal(documentWorkerSettings({ sharedFileIntake: { documentWorker: { pythonPath: '' } } }).pythonPath, 'env-python');
    assert.equal(documentWorkerSettings({ sharedFileIntake: { documentWorker: { pythonPath: 'config-python' } } }).pythonPath, 'config-python');
    delete process.env.AMADEUS_DOCUMENT_PYTHON;
    assert.equal(documentWorkerSettings({ sharedFileIntake: { documentWorker: {} } }).pythonPath, 'python');
    assert.equal(documentWorkerSettings({}).enabled, false);
    assert.equal(documentWorkerSettings({}).timeoutMs, 30000);
    assert.equal(documentWorkerSettings({}).idleTimeoutMs, 300000);
  } finally {
    if (previous === undefined) delete process.env.AMADEUS_DOCUMENT_PYTHON;
    else process.env.AMADEUS_DOCUMENT_PYTHON = previous;
  }
});

test('ready/protocol spawn args/env, health, capabilities and convert', async () => {
  const { client, spawns } = makeClient();
  const info = await client.health();
  assert.equal(info.protocol, DOCUMENT_WORKER_PROTOCOL);
  assert.equal(info.status, 'ready');
  assert.ok(Number.isSafeInteger(info.pid));
  const caps = await client.capabilities();
  assert.equal(caps.capabilities.formats.pdf.available, true);
  const result = await client.convert(convertArgs());
  assert.equal(result.format, 'pdf');
  assert.match(result.text, /MOCK\[pdf\]/);
  assert.equal(result.truncated, false);
  assert.equal(result.metadata.inputExists, true);
  assert.equal(spawns.length, 1);
  assert.deepEqual(spawns[0].args, ['-m', 'amadeus_document_worker', 'worker']);
  assert.equal(spawns[0].spawnOptions.shell, false);
  assert.equal(spawns[0].spawnOptions.windowsHide, true);
  assert.match(spawns[0].spawnOptions.env.PYTHONPATH, /integrations[\\/]document-worker[\\/]src/);
  assert.equal(spawns[0].spawnOptions.env.PYTHONIOENCODING, 'utf-8');
  assert.equal(spawns[0].spawnOptions.env.PYTHONUTF8, '1');
  assert.equal(client.started, true);
  assert.ok(client.pid > 0);
  await client.close();
  assert.equal(client.pid, null);
});

test('startup error event rejects with worker code and cleans process', async () => {
  const { client, children } = makeClient({ mode: 'startup-error' });
  await rejectsWith(client.convert(convertArgs()), 'DEPENDENCY_MISSING');
  await waitFor(() => children[0].exitCode !== null || children[0].signalCode !== null, 2000, 'startup error exit');
  assert.equal(client.pid, null);
  await client.close();
  await client.close();
});

test('startup timeout kills worker and reports WORKER_START_TIMEOUT', async () => {
  const { client, children, spawns } = makeClient({ mode: 'startup-hang', settings: { startupTimeoutMs: 120 } });
  await rejectsWith(client.convert(convertArgs()), 'WORKER_START_TIMEOUT');
  await waitFor(() => children[0].exitCode !== null || children[0].signalCode !== null, 2000, 'startup timeout exit');
  assert.equal(spawns.length, 1);
  assert.equal(client.pid, null);
  await client.close();
});

test('missing python interpreter fails closed without exposing path', async () => {
  const cfg = {
    sharedFileIntake: {
      documentWorker: {
        enabled: true, pythonPath: path.join(base, 'no-such-python.exe'),
        startupTimeoutMs: 2000, timeoutMs: 1000, idleTimeoutMs: 1000
      }
    }
  };
  const client = new DocumentWorkerClient({ getConfig: () => cfg, restartCooldownMs: 10 });
  await assert.rejects(client.convert(convertArgs()), error => {
    assert.equal(error.code, 'WORKER_START_FAILED');
    assert.ok(!String(error.message).includes(base));
    return true;
  });
  await client.close();
});

test('multiple queued requests correlate by id and share one worker', async () => {
  const { client, spawns } = makeClient({ mode: 'slow' });
  const results = await Promise.all([
    client.convert(convertArgs({ fileName: 'one.pdf' })),
    client.convert(convertArgs({ fileName: 'two.pdf', format: 'docx' })),
    client.convert(convertArgs({ fileName: 'three.pdf' }))
  ]);
  assert.deepEqual(results.map(item => item.metadata.title), ['one.pdf', 'two.pdf', 'three.pdf']);
  assert.deepEqual(results.map(item => item.format), ['pdf', 'docx', 'pdf']);
  assert.equal(spawns.length, 1);
  await client.close();
});

test('request timeout terminates worker and next request recovers', async () => {
  const counter = path.join(base, 'timeout-counter.txt');
  const { client, spawns } = makeClient({
    mode: 'timeout-once', settings: { timeoutMs: 120 }, envExtra: { MOCK_COUNTER: counter }
  });
  await rejectsWith(client.convert(convertArgs()), 'WORKER_TIMEOUT');
  await waitFor(() => client.pid === null, 2000, 'timeout worker cleared');
  const result = await client.convert(convertArgs());
  assert.equal(result.format, 'pdf');
  assert.equal(spawns.length, 2);
  await client.close();
});

test('cancelling active convert kills worker while queued request restarts and succeeds', async () => {
  const { client, spawns } = makeClient({ mode: 'slow' });
  const controller = new AbortController();
  const first = client.convert(convertArgs({ fileName: 'first.pdf' }), { signal: controller.signal });
  const second = client.convert(convertArgs({ fileName: 'second.pdf' }));
  await waitFor(() => client.running?.sent && client.pid, 2000, 'first request sent');
  const firstPid = client.pid;
  controller.abort();
  await rejectsWith(first, 'CANCELLED');
  const result = await second;
  assert.match(result.text, /second\.pdf/);
  assert.equal(spawns.length, 2);
  assert.notEqual(client.pid, firstPid);
  await client.close();
});

test('cancelling queued request only cancels that job and keeps active request', async () => {
  const { client, spawns } = makeClient({ mode: 'slow' });
  const controller = new AbortController();
  const first = client.convert(convertArgs({ fileName: 'active.pdf' }));
  const second = client.convert(convertArgs({ fileName: 'queued.pdf' }), { signal: controller.signal });
  await waitFor(() => client.running?.sent, 2000, 'active request sent');
  controller.abort();
  await rejectsWith(second, 'CANCELLED');
  const result = await first;
  assert.match(result.text, /active\.pdf/);
  assert.equal(spawns.length, 1);
  await client.close();
});

test('aborted signal before enqueue rejects CANCELLED without spawning', async () => {
  const { client, spawns } = makeClient();
  const controller = new AbortController();
  controller.abort();
  await rejectsWith(client.convert(convertArgs(), { signal: controller.signal }), 'CANCELLED');
  assert.equal(spawns.length, 0);
  await client.close();
});

test('worker crash fails active and queued requests, then next request recovers', async () => {
  const counter = path.join(base, 'crash-counter.txt');
  const { client, spawns } = makeClient({ mode: 'crash-once', envExtra: { MOCK_COUNTER: counter } });
  const first = client.convert(convertArgs({ fileName: 'crash.pdf' }));
  const second = client.convert(convertArgs({ fileName: 'queued.pdf' }));
  await rejectsWith(first, 'WORKER_EXITED');
  await rejectsWith(second, 'WORKER_EXITED');
  assert.equal(client.pid, null);
  const result = await client.convert(convertArgs({ fileName: 'recovered.pdf' }));
  assert.match(result.text, /recovered\.pdf/);
  assert.equal(spawns.length, 2);
  await client.close();
});

test('protocol violations and malformed frames fail closed', async () => {
  for (const [mode, expected] of [
    ['garbage-startup', 'INVALID_WORKER_OUTPUT'],
    ['invalid-ready', 'INVALID_WORKER_OUTPUT'],
    ['garbage-response', 'INVALID_WORKER_OUTPUT'],
    ['wrong-id', 'INVALID_WORKER_OUTPUT'],
    ['invalid-result', 'INVALID_WORKER_OUTPUT'],
    ['oversize-output', 'INVALID_WORKER_OUTPUT']
  ]) {
    const { client, children } = makeClient({ mode, settings: { startupTimeoutMs: 500, timeoutMs: 1000 } });
    await rejectsWith(client.convert(convertArgs()), expected);
    await waitFor(() => children[0].exitCode !== null || children[0].signalCode !== null, 2000, `${mode} exit`);
    assert.equal(client.pid, null, mode);
    await client.close();
  }
});

test('worker error frames keep worker alive for subsequent requests', async () => {
  const { client, spawns } = makeClient({ mode: 'dependency-error' });
  await rejectsWith(client.convert(convertArgs()), 'DEPENDENCY_MISSING');
  assert.equal(client.pid > 0, true);
  await rejectsWith(client.convert(convertArgs()), 'DEPENDENCY_MISSING');
  assert.equal(spawns.length, 1);
  await client.close();
});

test('stderr is bounded and never included in normal results or errors', async () => {
  const { client } = makeClient({ mode: 'stderr-flood' });
  assert.equal((await client.health()).status, 'ready');
  assert.ok(client.stderrTail().length <= 8192);
  assert.ok(!client.stderrTail().includes(base));
  await client.close();
});

test('idle timeout reclaims worker and a later request starts a new one', async () => {
  const { client, spawns, children } = makeClient({ settings: { idleTimeoutMs: 120 } });
  await client.convert(convertArgs());
  assert.equal(spawns.length, 1);
  await waitFor(() => client.pid === null, 2000, 'idle worker reclaimed');
  await waitFor(() => children[0].exitCode !== null || children[0].signalCode !== null, 2000, 'idle child exit');
  const result = await client.convert(convertArgs());
  assert.equal(result.format, 'pdf');
  assert.equal(spawns.length, 2);
  await client.close();
});

test('close fails active/queued jobs with WORKER_CLOSED and is idempotent', async () => {
  const { client, children, spawns } = makeClient({ mode: 'slow' });
  const first = client.convert(convertArgs());
  const second = client.convert(convertArgs());
  const firstRejected = rejectsWith(first, 'WORKER_CLOSED');
  const secondRejected = rejectsWith(second, 'WORKER_CLOSED');
  await waitFor(() => client.running?.sent, 2000, 'active request sent');
  await client.close();
  await firstRejected;
  await secondRejected;
  await waitFor(() => children[0].exitCode !== null || children[0].signalCode !== null, 2000, 'closed child exit');
  await client.close();
  assert.equal(spawns.length, 1);
  await rejectsWith(client.convert(convertArgs()), 'WORKER_CLOSED');
});

test('bounded queue rejects excess requests with WORKER_BUSY', async () => {
  const { client } = makeClient({ mode: 'slow' });
  const jobs = [];
  for (let index = 0; index < 16; index++) jobs.push(client.convert(convertArgs({ fileName: `q${index}.pdf` })));
  const settled = Promise.allSettled(jobs);
  await rejectsWith(client.convert(convertArgs({ fileName: 'overflow.pdf' })), 'WORKER_BUSY');
  await waitFor(() => client.running?.sent, 2000, 'first started');
  await client.close();
  await settled;
});

// Public Web Console local loopback API test (synthetic in-memory runtime only).
// Spawns the public console server on 127.0.0.1 with an empty temp dist dir and
// verifies the read-only projection + real local run execution endpoints.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONSOLE_SERVER = path.resolve(HERE, '..', 'showcase', 'console', 'server', 'console-server.mjs');
const tempDist = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-console-dist-'));
fs.writeFileSync(path.join(tempDist, 'index.html'), '<!doctype html><title>synthetic console test</title>');

function startServer(extraArgs = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CONSOLE_SERVER, '--port', '0', '--dist', tempDist, ...extraArgs], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NODE_ENV: 'test' }
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`console-server start timeout: ${err || out}`));
    }, 15000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const match = out.match(/AMADEUS_CONSOLE_URL=(http:\/\/127\.0\.0\.1:\d+\/)/);
      if (match) {
        clearTimeout(timer);
        resolve({ child, base: match[1].replace(/\/$/, ''), getOut: () => out, getErr: () => err });
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (!out.includes('AMADEUS_CONSOLE_URL=')) reject(new Error(`console-server exited early (${code}): ${err || out}`));
    });
  });
}

async function json(url, init) {
  const response = await fetch(url, init);
  let body = null;
  try { body = await response.json(); } catch { /* non-JSON */ }
  return { status: response.status, body };
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill(); resolve(); }, 3000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    child.kill('SIGTERM');
  });
}

let server = null;
try {
  server = await startServer(['--no-seed']);
  const base = server.base;
  const health = await json(`${base}/api/console/health`);
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  assert.equal(health.body.service, 'amadeus-runtime-console');

  // --no-seed keeps the in-memory runtime empty and reports it.
  const emptyRuns = await json(`${base}/api/console/runs`);
  assert.equal(emptyRuns.status, 200);
  assert.deepEqual(emptyRuns.body, []);
  assert.ok(server.getOut().includes('seeded=false'));

  const runtime = await json(`${base}/api/console/runtime`);
  assert.equal(runtime.status, 200);
  assert.equal(runtime.body.mode, 'local-mock');
  assert.equal(runtime.body.knowledge.corpusId, 'synthetic-workshop-handbook');
  assert.equal(runtime.body.knowledge.synthetic, true);
  assert.ok(runtime.body.promptLayers.length >= 4);
  assert.equal(runtime.body.model.online, false);

  const tools = await json(`${base}/api/console/tools`);
  assert.equal(tools.status, 200);
  assert.equal(tools.body.length, 4);
  assert.ok(tools.body.every((tool) => tool.registered === true));

  const knowledge = await json(`${base}/api/console/knowledge`);
  assert.equal(knowledge.status, 200);
  assert.ok(knowledge.body.length >= 6);
  assert.ok(knowledge.body.every((doc) => doc.corpusId === 'synthetic-workshop-handbook'));

  const conversations = await json(`${base}/api/console/conversations`);
  assert.equal(conversations.status, 200);
  assert.deepEqual(conversations.body, []);

  // Unknown /api paths are structured read-only errors.
  const missing = await json(`${base}/api/console/nope`);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'API_NOT_FOUND');

  // Start a real local run through Local Channel + shared Agent Runtime + Mock Model.
  const createdConversation = await json(`${base}/api/console/conversations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'synthetic api test' })
  });
  assert.equal(createdConversation.status, 201);
  const started = await json(`${base}/api/console/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversationId: createdConversation.body.id, message: '请计算 (128 + 46) * 3 / 9，并给出结果。' })
  });
  assert.equal(started.status, 201);
  assert.equal(started.body.dataMode, 'local-runtime');
  assert.equal(started.body.provenance, 'local-mock-runtime');

  let run = started.body;
  for (let attempt = 0; attempt < 80 && run.status === 'running'; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const current = await json(`${base}/api/console/runs/${encodeURIComponent(run.id)}`);
    assert.equal(current.status, 200);
    run = current.body;
  }
  assert.equal(run.status, 'success');
  assert.equal(run.usage.origin, 'mock-estimate');
  assert.equal(run.delivery.externalConfirmed, false);
  assert.equal(run.termination.kind, 'completed');
  assert.equal(run.promptPreview.captured, true);
  assert.equal(run.promptPreview.scope, 'run-request');
  const toolNode = run.timeline.find((node) => node.kind === 'tool');
  assert.equal(toolNode.detail.toolFact.status, 'ok');
  assert.equal(toolNode.detail.toolFact.effect, 'read');
  assert.equal(run.timeline.some((node) => node.kind === 'model'), true);

  const statusFiltered = await json(`${base}/api/console/runs?status=success`);
  assert.equal(statusFiltered.status, 200);
  assert.equal(statusFiltered.body.length, 1);
  const runningFiltered = await json(`${base}/api/console/runs?status=running`);
  assert.equal(runningFiltered.status, 200);
  assert.equal(runningFiltered.body.length, 0);

  // Validation errors are structured and never execute.
  const invalid = await json(`${base}/api/console/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversationId: createdConversation.body.id, message: '' })
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, 'RUN_MESSAGE_EMPTY');

  console.log(JSON.stringify({ status: 'PASS', checks: 12 }));
} finally {
  await stopServer(server?.child);
  fs.rmSync(tempDist, { recursive: true, force: true });
}

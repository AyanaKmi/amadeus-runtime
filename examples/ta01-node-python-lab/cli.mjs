#!/usr/bin/env node
// TA-01 Phase 02 · Agent E · 独立 CLI 样例（仅 Node 内置模块）
// 用法示例见 README.md / CONTRACT.md；不接入 Amadeus 正式入口。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  DEFAULT_MODEL_ID, LabError, PROTOCOL_VERSION, checkBenchmarkResult,
} from './protocol.mjs';
import { DEFAULT_BASE_URL, LabHttpClient } from './http-client.mjs';
import { buildLabWorkerOptions, LabWorkerClient } from './worker-client.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(scriptDir, '..', '..');

const HELP = `ta01-node-python-lab CLI (${PROTOCOL_VERSION})

Commands (HTTP transport):
  health                 GET /health
  embed                  POST /embed (--text TEXT repeatable, or positional texts)
  similarity             POST /similarity (--a/--b text mode, or --a-vector/--b-vector JSON)

Commands (Worker stdio JSONL transport, spawn + shutdown):
  worker-health          spawn Python worker, request health, shutdown
  worker-embed           spawn Python worker, embed texts, shutdown
  worker-similarity      spawn Python worker, similarity, shutdown

Options (defaults also read from environment):
  --base-url URL         HTTP base URL (env LAB_BASE_URL; default ${DEFAULT_BASE_URL})
  --python PATH          Python executable (env LAB_PYTHON; default python)
  --lab-src DIR          labs/python/src directory (env LAB_PYTHON_SRC)
  --model FILE           ONNX model file (env LAB_MODEL_PATH)
  --tokenizer FILE       tokenizer.json (env LAB_TOKENIZER_PATH)
  --model-dir DIR        Model directory (env LAB_MODEL_DIR)
  --kind KIND            raw|query|passage (default raw)
  --batch-size N         Batch size 1-128 (default 16)
  --timeout-ms N         Request timeout ms (default 30000)
  --health-timeout-ms N  Health timeout ms (default 5000)
  --ready-timeout-ms N   Worker ready timeout ms (default 30000)
  --shutdown-timeout-ms N Worker shutdown timeout ms (default 5000)
  --a TEXT / --b TEXT    similarity text mode
  --a-vector JSON / --b-vector JSON  similarity vector mode
  --text TEXT            embed text (repeatable)
  --help                 Show this help

Exit codes: 0 success, 1 runtime/model/transport error, 2 argument/input error.
`;

function parseCli(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        'base-url': { type: 'string' },
        python: { type: 'string' },
        'lab-src': { type: 'string' },
        model: { type: 'string' },
        tokenizer: { type: 'string' },
        'model-dir': { type: 'string' },
        kind: { type: 'string' },
        'batch-size': { type: 'string' },
        'timeout-ms': { type: 'string' },
        'health-timeout-ms': { type: 'string' },
        'ready-timeout-ms': { type: 'string' },
        'shutdown-timeout-ms': { type: 'string' },
        text: { type: 'string', multiple: true },
        a: { type: 'string' },
        b: { type: 'string' },
        'a-vector': { type: 'string' },
        'b-vector': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    throw new LabError('INVALID_INPUT', `invalid CLI arguments: ${error?.message ?? error}`, { transport: 'client' });
  }
  return { values: parsed.values, positionals: parsed.positionals };
}

function numberOption(value, name, fallback, { min = 1 } = {}) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number < min) {
    throw new LabError('INVALID_INPUT', `--${name} must be a number >= ${min}`, { transport: 'client' });
  }
  return number;
}

function parseVectorOption(raw, name) {
  if (typeof raw !== 'string' || !raw.trim()) throw new LabError('INVALID_INPUT', `--${name} is required`, { transport: 'client' });
  let values;
  const text = raw.trim();
  if (text.startsWith('[')) {
    try { values = JSON.parse(text); } catch (error) {
      throw new LabError('INVALID_INPUT', `--${name} is not valid JSON: ${error?.message ?? error}`, { transport: 'client' });
    }
  } else {
    values = text.split(',').map(part => part.trim()).filter(Boolean).map(Number);
  }
  if (!Array.isArray(values) || !values.length || values.some(value => typeof value !== 'number' || !Number.isFinite(value))) {
    throw new LabError('INVALID_INPUT', `--${name} must be a non-empty array of finite numbers`, { transport: 'client' });
  }
  return values;
}

function collectTexts(values, positionals) {
  const fromFlag = values.text ?? [];
  const texts = [...(Array.isArray(fromFlag) ? fromFlag : [fromFlag]), ...positionals];
  return texts.filter(text => typeof text === 'string');
}

function makeHttpClient(values) {
  const baseUrl = values['base-url'] ?? process.env.LAB_BASE_URL ?? DEFAULT_BASE_URL;
  return new LabHttpClient({
    baseUrl,
    timeoutMs: numberOption(values['timeout-ms'], 'timeout-ms', Number(process.env.LAB_TIMEOUT_MS || 30000)),
    healthTimeoutMs: numberOption(values['health-timeout-ms'], 'health-timeout-ms', Number(process.env.LAB_HEALTH_TIMEOUT_MS || 5000)),
  });
}

function makeWorkerClient(values) {
  const options = buildLabWorkerOptions({
    python: values.python ?? process.env.LAB_PYTHON ?? 'python',
    labSrc: values['lab-src'] ?? process.env.LAB_PYTHON_SRC ?? path.join(workspaceRoot, 'labs', 'python', 'src'),
    workspaceRoot,
    modelPath: values.model ?? process.env.LAB_MODEL_PATH ?? undefined,
    tokenizerPath: values.tokenizer ?? process.env.LAB_TOKENIZER_PATH ?? undefined,
    modelDir: values['model-dir'] ?? process.env.LAB_MODEL_DIR ?? undefined,
    readyTimeoutMs: numberOption(values['ready-timeout-ms'], 'ready-timeout-ms', Number(process.env.LAB_READY_TIMEOUT_MS || 30000)),
    requestTimeoutMs: numberOption(values['timeout-ms'], 'timeout-ms', Number(process.env.LAB_TIMEOUT_MS || 30000)),
    shutdownTimeoutMs: numberOption(values['shutdown-timeout-ms'], 'shutdown-timeout-ms', Number(process.env.LAB_SHUTDOWN_TIMEOUT_MS || 5000)),
  });
  return new LabWorkerClient(options);
}

async function withWorker(values, action) {
  const client = makeWorkerClient(values);
  let frame;
  try {
    frame = await action(client);
    const shutdown = await client.shutdown({ timeoutMs: client.shutdownTimeoutMs })
      .catch(() => ({ exited: client.exited, killed: false, ack: null }));
    if (!shutdown.exited && !client.exited) {
      throw new LabError('WORKER_SHUTDOWN_FAILED', 'worker did not exit after shutdown', { transport: 'worker', requestId: frame?.id ?? null });
    }
    return frame;
  } finally {
    if (!client.exited) {
      try { await client.terminate({ graceMs: 300 }); } catch { /* best-effort cleanup */ }
    }
  }
}

export async function runCli(argv = process.argv.slice(2)) {
  const { values, positionals } = parseCli(argv);
  if (values.help || positionals.length === 0) return { help: true, text: HELP };
  const command = positionals[0];
  const rest = positionals.slice(1);
  const kind = values.kind ?? 'raw';
  const batchSize = numberOption(values['batch-size'], 'batch-size', 16);
  if (batchSize > 128) throw new LabError('INVALID_INPUT', '--batch-size must be <= 128', { transport: 'client' });
  const model = undefined;

  if (command === 'health') {
    return makeHttpClient(values).health({
      timeoutMs: numberOption(values['health-timeout-ms'], 'health-timeout-ms', Number(process.env.LAB_HEALTH_TIMEOUT_MS || 5000)),
    });
  }
  if (command === 'embed') {
    const texts = collectTexts(values, rest);
    if (!texts.length) throw new LabError('INVALID_INPUT', 'embed requires --text TEXT or positional text values', { transport: 'client' });
    return makeHttpClient(values).embed(texts, {
      kind, batchSize, model,
      timeoutMs: numberOption(values['timeout-ms'], 'timeout-ms', Number(process.env.LAB_TIMEOUT_MS || 30000)),
    });
  }
  if (command === 'similarity') {
    const vectorMode = values['a-vector'] !== undefined || values['b-vector'] !== undefined;
    const request = vectorMode
      ? { aVector: parseVectorOption(values['a-vector'], 'a-vector'), bVector: parseVectorOption(values['b-vector'], 'b-vector') }
      : { a: values.a, b: values.b, kind, model };
    if (!vectorMode && (request.a === undefined || request.b === undefined)) {
      throw new LabError('INVALID_INPUT', 'similarity requires --a and --b, or --a-vector and --b-vector', { transport: 'client' });
    }
    return makeHttpClient(values).similarity({
      ...request,
      timeoutMs: numberOption(values['timeout-ms'], 'timeout-ms', Number(process.env.LAB_TIMEOUT_MS || 30000)),
    });
  }
  if (command === 'worker-health') {
    return withWorker(values, client => client.health({
      timeoutMs: numberOption(values['health-timeout-ms'], 'health-timeout-ms', Number(process.env.LAB_HEALTH_TIMEOUT_MS || 5000)),
    }));
  }
  if (command === 'worker-embed') {
    const texts = collectTexts(values, rest);
    if (!texts.length) throw new LabError('INVALID_INPUT', 'worker-embed requires --text TEXT or positional text values', { transport: 'client' });
    return withWorker(values, client => client.embed(texts, {
      kind, batchSize, model,
      timeoutMs: numberOption(values['timeout-ms'], 'timeout-ms', Number(process.env.LAB_TIMEOUT_MS || 30000)),
    }));
  }
  if (command === 'worker-similarity') {
    const vectorMode = values['a-vector'] !== undefined || values['b-vector'] !== undefined;
    const request = vectorMode
      ? { aVector: parseVectorOption(values['a-vector'], 'a-vector'), bVector: parseVectorOption(values['b-vector'], 'b-vector') }
      : { a: values.a, b: values.b, kind, model };
    if (!vectorMode && (request.a === undefined || request.b === undefined)) {
      throw new LabError('INVALID_INPUT', 'worker-similarity requires --a and --b, or --a-vector and --b-vector', { transport: 'client' });
    }
    return withWorker(values, client => client.similarity({
      ...request,
      timeoutMs: numberOption(values['timeout-ms'], 'timeout-ms', Number(process.env.LAB_TIMEOUT_MS || 30000)),
    }));
  }
  throw new LabError('INVALID_INPUT', `unknown command: ${command}`, { transport: 'client' });
}

async function main() {
  try {
    const result = await runCli();
    if (result && result.help) {
      process.stdout.write(result.text);
      return 0;
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    const payload = error instanceof LabError
      ? error.toJSON()
      : { code: 'UNEXPECTED_ERROR', message: String(error?.message ?? error), transport: 'client', exitCode: 1 };
    process.stderr.write(`${JSON.stringify({ ok: false, error: payload }, null, 2)}\n`);
    return typeof error?.exitCode === 'number' ? error.exitCode : (payload.exitCode ?? 1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => { process.exitCode = code; });
}

export { DEFAULT_MODEL_ID, checkBenchmarkResult };

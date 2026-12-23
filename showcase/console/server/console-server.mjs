#!/usr/bin/env node
// Amadeus Runtime local Web Console server.
//
// Serves the built console (showcase/console/dist) and a loopback-only JSON API
// backed by the public showcase runtime (shared Agent Runtime + Local Channel +
// deterministic Mock Model). Binds 127.0.0.1 only; no external network, no
// credentials, no production database. All state is in memory.
//
// Usage: node showcase/console/server/console-server.mjs [--port 5187] [--dist dist] [--no-seed]

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createShowcaseRuntime, RUNTIME_NAME } from '../../../src/showcase-runtime/index.js';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = path.resolve(SERVER_DIR, '..');
const PUBLIC_ROOT = path.resolve(CONSOLE_DIR, '..', '..');
const LOOPBACK_HOST = '127.0.0.1';
const MAX_BODY_BYTES = 64 * 1024;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8'
};

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === '--help' || item === '-h') {
      args.help = true;
      continue;
    }
    if (!item.startsWith('--')) continue;
    const key = item.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

function readPackageVersion() {
  try {
    const raw = fs.readFileSync(path.join(PUBLIC_ROOT, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function writeJson(response, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders
  });
  response.end(body);
}

function writeError(response, status, code, message) {
  writeJson(response, status, { error: { code, message } });
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('请求体过大'), { status: 413, code: 'BODY_TOO_LARGE' }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('error', (error) => reject(error));
    request.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('请求体必须是 JSON 对象'), { status: 400, code: 'BODY_INVALID' }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400, code: 'BODY_INVALID' }));
      }
    });
  });
}

function errorStatus(error) {
  if (typeof error?.status === 'number') return error.status;
  switch (error?.code) {
    case 'RUN_MESSAGE_EMPTY':
    case 'RUN_MESSAGE_TOO_LONG':
    case 'LOCAL_CHANNEL_INVALID_INPUT':
    case 'LOCAL_CHANNEL_EMPTY_MESSAGE':
    case 'LOCAL_CHANNEL_INVALID_CHAT_KEY':
    case 'LOCAL_CHANNEL_MESSAGE_TOO_LARGE':
      return 400;
    case 'RUN_NOT_FOUND':
    case 'CONVERSATION_NOT_FOUND':
      return 404;
    default:
      return 500;
  }
}

function serveStatic(request, response, distDir) {
  try {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const urlPath = decodeURIComponent(url.pathname);
    const relative = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    let target = path.resolve(distDir, relative);
    if (target !== distDir && !target.startsWith(distDir + path.sep)) {
      response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('forbidden');
      return;
    }
    if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
      target = path.join(distDir, 'index.html');
    }
    if (!fs.existsSync(target)) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('console dist not found; run npm run build first');
      return;
    }
    const extension = path.extname(target).toLowerCase();
    response.writeHead(200, {
      'Content-Type': MIME[extension] ?? 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    fs.createReadStream(target).pipe(response);
  } catch (error) {
    response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end(String(error?.message ?? error));
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function handleApi(request, response, url, runtime, version) {
  const method = request.method ?? 'GET';
  const pathname = url.pathname;
  const segments = pathname.split('/').filter(Boolean).map((part) => decodeURIComponent(part));
  // segments: ['api','console', ...rest]
  const rest = segments.slice(2);

  if (method === 'GET' && rest.length === 1 && rest[0] === 'health') {
    writeJson(response, 200, {
      ok: true,
      service: 'amadeus-runtime-console',
      mode: 'local-mock',
      version,
      name: RUNTIME_NAME
    });
    return;
  }
  if (method === 'GET' && rest.length === 1 && rest[0] === 'runtime') {
    writeJson(response, 200, runtime.getRuntimeInfo());
    return;
  }
  if (method === 'GET' && rest.length === 1 && rest[0] === 'runs') {
    writeJson(response, 200, runtime.listRuns({ status: url.searchParams.get('status') ?? 'all' }));
    return;
  }
  if (method === 'POST' && rest.length === 1 && rest[0] === 'runs') {
    const body = await readJsonBody(request);
    const run = await runtime.startRun({
      conversationId: typeof body.conversationId === 'string' && body.conversationId ? body.conversationId : undefined,
      message: body.message
    });
    writeJson(response, 201, run);
    return;
  }
  if (rest.length >= 2 && rest[0] === 'runs') {
    const runId = rest[1];
    if (method === 'GET' && rest.length === 2) {
      const run = runtime.getRun(runId);
      if (!run) return writeError(response, 404, 'RUN_NOT_FOUND', `运行不存在：${runId}`);
      writeJson(response, 200, run);
      return;
    }
    if (method === 'POST' && rest.length === 3 && rest[2] === 'cancel') {
      runtime.cancelRun(runId);
      const settled = await Promise.race([
        runtime.waitForRun(runId),
        sleep(1500).then(() => runtime.getRun(runId))
      ]);
      writeJson(response, 200, settled);
      return;
    }
  }
  if (method === 'GET' && rest.length === 1 && rest[0] === 'conversations') {
    writeJson(response, 200, runtime.listConversations());
    return;
  }
  if (method === 'POST' && rest.length === 1 && rest[0] === 'conversations') {
    const body = await readJsonBody(request);
    const conversation = await runtime.createConversation(typeof body.title === 'string' ? body.title : undefined);
    writeJson(response, 201, conversation);
    return;
  }
  if (method === 'GET' && rest.length === 1 && rest[0] === 'tools') {
    writeJson(response, 200, runtime.listTools());
    return;
  }
  if (method === 'GET' && rest.length === 1 && rest[0] === 'knowledge') {
    writeJson(response, 200, runtime.listKnowledge());
    return;
  }
  writeError(response, 404, 'API_NOT_FOUND', `未知 API：${method} ${pathname}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      'Usage: node showcase/console/server/console-server.mjs [--port 5187] [--dist dist] [--no-seed]\n' +
      '  Binds 127.0.0.1 only. Requires a built console dist (npm run build).\n'
    );
    return;
  }
  const portRaw = args.port === undefined ? 5187 : Number(args.port);
  if (!Number.isInteger(portRaw) || portRaw < 0 || portRaw > 65535) {
    throw new Error(`invalid --port: ${String(args.port)}`);
  }
  const distDir = path.resolve(typeof args.dist === 'string' ? args.dist : path.join(CONSOLE_DIR, 'dist'));
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    throw new Error(`console dist index.html not found at ${distDir}; run npm --prefix showcase/console run build first`);
  }
  const version = readPackageVersion();
  const runtime = createShowcaseRuntime({ version });
  const seeded = args['no-seed'] !== true && args.seed !== false;
  if (seeded) {
    await runtime.seedDefaultScenarios();
  }
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname.startsWith('/api/')) {
      handleApi(request, response, url, runtime, version).catch((error) => {
        const status = errorStatus(error);
        if (status >= 500) process.stderr.write(`[console-server] ${request.method} ${url.pathname} failed: ${error?.stack ?? error}\n`);
        if (!response.headersSent) {
          writeError(response, status, String(error?.code ?? 'INTERNAL_ERROR'), status >= 500 ? '本地 Runtime API 内部错误' : String(error?.message ?? error));
        } else {
          response.end();
        }
      });
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('method not allowed');
      return;
    }
    serveStatic(request, response, distDir);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(portRaw, LOOPBACK_HOST, resolve);
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : portRaw;
  const url = `http://${LOOPBACK_HOST}:${actualPort}/`;
  process.stdout.write(`Amadeus Runtime Console (Local Mock Mode) listening on ${url}\n`);
  process.stdout.write(`AMADEUS_CONSOLE_URL=${url}\n`);
  if (!seeded) process.stdout.write('seeded=false\n');

  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    runtime.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  process.stderr.write(`[console-server] ${error?.message ?? error}\n`);
  process.exit(1);
});

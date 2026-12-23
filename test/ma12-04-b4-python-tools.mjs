// MA-12-04-B4: focused public-safe checks for the extracted pure media header
// logic and the formal Document Worker protocol (Node client <-> local Python
// worker and offline mock fixture).
//
// No network, no real configuration, no user data. Synthetic buffers and
// temporary files only; the Python worker is the repository's own
// `amadeus_document_worker` source and is optional at test time.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DocumentWorkerClient,
  DocumentWorkerError,
  DOCUMENT_WORKER_PROTOCOL,
  documentWorkerSettings
} from '../src/capabilities/files/document-worker-client.js';
import {
  detectImageType,
  detectMime,
  mimeToExt,
  detectImageExt,
  imageDimensions
} from '../src/capabilities/media/image-type.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const mockFixture = path.join(here, 'fixtures', 'document-worker-mock.mjs');
const xlsxHelper = path.join(here, '..', 'examples', 'make_synthetic_xlsx.py');

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, ok: false });
    console.log(`FAIL ${name}: ${String(error?.message ?? error).slice(0, 500)}`);
  }
}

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

// ── Synthetic image headers (no real image/third-party data) ───────────────
function pngHeader(width, height) {
  const buffer = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.write('IHDR', 12, 'ascii');
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}
function gifHeader(signature, width, height) {
  const buffer = Buffer.alloc(10);
  buffer.write(signature, 0, 'ascii');
  buffer.writeUInt16LE(width, 6);
  buffer.writeUInt16LE(height, 8);
  return buffer;
}
function jpegHeader(width, height) {
  const buffer = Buffer.alloc(36);
  buffer[0] = 0xff; buffer[1] = 0xd8; buffer[2] = 0xff; buffer[3] = 0xe0;
  buffer.writeUInt16BE(16, 4); // APP0 length -> next marker at offset 20
  buffer[20] = 0xff; buffer[21] = 0xc0;
  buffer.writeUInt16BE(17, 22);
  buffer.writeUInt16BE(height, 25);
  buffer.writeUInt16BE(width, 27);
  return buffer;
}
function webpVp8xHeader(width, height) {
  const buffer = Buffer.alloc(32);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(24, 4);
  buffer.write('WEBP', 8, 'ascii');
  buffer.write('VP8X', 12, 'ascii');
  buffer.writeUIntLE(width - 1, 24, 3);
  buffer.writeUIntLE(height - 1, 27, 3);
  return buffer;
}

await check('pure image-type: identifies PNG/JPEG/GIF/WebP and rejects unknown input', () => {
  assert.deepEqual(detectImageType(pngHeader(640, 480)), { mime: 'image/png', ext: '.png' });
  assert.deepEqual(detectImageType(jpegHeader(500, 300)), { mime: 'image/jpeg', ext: '.jpg' });
  assert.deepEqual(detectImageType(gifHeader('GIF89a', 120, 80)), { mime: 'image/gif', ext: '.gif' });
  assert.deepEqual(detectImageType(gifHeader('GIF87a', 10, 20)), { mime: 'image/gif', ext: '.gif' });
  assert.deepEqual(detectImageType(webpVp8xHeader(800, 600)), { mime: 'image/webp', ext: '.webp' });
  assert.equal(detectMime(pngHeader(1, 1)), 'image/png');
  assert.equal(detectImageType(null), null);
  assert.equal(detectImageType(Buffer.alloc(0)), null);
  assert.equal(detectImageType(Buffer.from('not an image payload', 'utf8')), null);
  assert.equal(detectMime(Buffer.from('not an image payload', 'utf8')), null);
  assert.equal(mimeToExt('image/png'), '.png');
  assert.equal(mimeToExt('IMAGE/GIF'), '.gif');
  assert.equal(mimeToExt('image/webp'), '.webp');
  assert.equal(mimeToExt('image/jpeg'), '.jpg');
  assert.equal(mimeToExt('image/jpg'), '.jpg');
  assert.equal(mimeToExt('application/octet-stream'), '.jpg');
  assert.equal(detectImageExt(Buffer.from('unknown', 'utf8')), '.jpg');
});

await check('pure image-type: reads dimensions from synthetic headers and tolerates malformed input', () => {
  assert.deepEqual(imageDimensions(pngHeader(640, 480)), { width: 640, height: 480 });
  assert.deepEqual(imageDimensions(jpegHeader(500, 300)), { width: 500, height: 300 });
  assert.deepEqual(imageDimensions(gifHeader('GIF89a', 120, 80)), { width: 120, height: 80 });
  assert.deepEqual(imageDimensions(webpVp8xHeader(800, 600)), { width: 800, height: 600 });
  assert.deepEqual(imageDimensions(new Uint8Array(pngHeader(32, 16))), { width: 32, height: 16 });
  assert.equal(imageDimensions(null), null);
  assert.equal(imageDimensions(Buffer.from('random', 'utf8')), null);

  const truncatedPng = pngHeader(10, 10).subarray(0, 16);
  assert.deepEqual(detectImageType(truncatedPng), { mime: 'image/png', ext: '.png' });
  assert.equal(imageDimensions(truncatedPng), null);

  const shortJpegLength = Buffer.alloc(12);
  shortJpegLength[0] = 0xff; shortJpegLength[1] = 0xd8; shortJpegLength[2] = 0xff; shortJpegLength[3] = 0xe0;
  shortJpegLength.writeUInt16BE(1, 4);
  assert.equal(imageDimensions(shortJpegLength), null);

  const hugeJpegLength = Buffer.alloc(16);
  hugeJpegLength[0] = 0xff; hugeJpegLength[1] = 0xd8; hugeJpegLength[2] = 0xff; hugeJpegLength[3] = 0xe0;
  hugeJpegLength.writeUInt16BE(0xffff, 4);
  assert.equal(imageDimensions(hugeJpegLength), null);

  // Deterministic pseudo-random buffers: detection must never throw and only
  // return a known image type or null.
  let seed = 0x12345678;
  const nextByte = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 24) & 0xff;
  };
  const knownMimes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
  for (let length = 0; length < 160; length += 1) {
    const buffer = Buffer.alloc(length);
    for (let index = 0; index < length; index += 1) buffer[index] = nextByte();
    const type = detectImageType(buffer);
    assert.ok(type === null || knownMimes.has(type.mime));
    const dimensions = imageDimensions(buffer);
    assert.ok(dimensions === null
      || (Number.isInteger(dimensions.width) && Number.isInteger(dimensions.height)));
  }
});

await check('settings/error contract: default config is disabled and no-spawn; invalid requests fail before spawn', async () => {
  const defaults = documentWorkerSettings({});
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.startupTimeoutMs, 15000);
  assert.equal(defaults.timeoutMs, 30000);
  assert.equal(defaults.idleTimeoutMs, 300000);
  assert.equal(new DocumentWorkerError('NOT_A_REAL_CODE').code, 'INTERNAL_ERROR');
  assert.equal(new DocumentWorkerError('TOO_LARGE').code, 'TOO_LARGE');

  const spawnCalls = [];
  const spawnImpl = (...args) => { spawnCalls.push(args); throw new Error('must not spawn'); };
  const client = new DocumentWorkerClient({ getConfig: () => ({}), spawnImpl });
  try {
    await rejectsWith(client.health(), 'UNAVAILABLE');
    await rejectsWith(client.capabilities(), 'UNAVAILABLE');
    const absolute = path.join(os.tmpdir(), 'synthetic-invalid-input.pdf');
    await rejectsWith(client.convert({
      inputPath: absolute, format: 'pdf', maxChars: 100, fileName: 'nul\u0000.pdf'
    }), 'INVALID_INPUT');
    await rejectsWith(client.convert({
      inputPath: absolute, format: 'pdf', maxChars: 20001
    }), 'INVALID_INPUT');
    await rejectsWith(client.extract({
      inputPath: absolute, format: 'pdf', fileName: 'nul\u0000.pdf'
    }), 'INVALID_INPUT');
    await rejectsWith(client.request('shutdown', {}), 'UNKNOWN_METHOD');
    assert.equal(spawnCalls.length, 0);
    assert.equal(client.spawnCount, 0);
  } finally {
    await client.close();
  }
});

function makeMockClient({ mode = 'normal', settings = {}, enabled = true } = {}) {
  const config = {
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
    const child = spawn(process.execPath, [mockFixture, mode], spawnOptions);
    children.push(child);
    return child;
  };
  const client = new DocumentWorkerClient({
    getConfig: () => config, spawnImpl, restartCooldownMs: 20, ...settings.clientOptions
  });
  return { client, spawns, children };
}

await check('mock protocol: cancel queued/active, close, and bounded framing stay fail-closed', async () => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'ma12-04-b4-mock-'));
  try {
    const inputPath = path.join(base, 'input.pdf');
    await fsp.writeFile(inputPath, '%PDF-1.4 synthetic');
    const convertArgs = (overrides = {}) => ({
      inputPath, format: 'pdf', maxChars: 4000, fileName: '测试.pdf', ...overrides
    });

    const { client, spawns, children } = makeMockClient({ mode: 'slow' });
    const controller = new AbortController();
    const first = client.convert(convertArgs({ fileName: 'first.pdf' }), { signal: controller.signal });
    const second = client.convert(convertArgs({ fileName: 'second.pdf' }));
    await waitFor(() => client.running?.sent && client.pid, 2000, 'mock first request sent');
    const firstPid = client.pid;
    controller.abort();
    await rejectsWith(first, 'CANCELLED');
    const secondResult = await second;
    assert.match(secondResult.text, /second\.pdf/);
    assert.equal(spawns.length, 2);
    assert.notEqual(client.pid, firstPid);

    const firstRejected = rejectsWith(client.convert(convertArgs()), 'WORKER_CLOSED');
    await client.close();
    await firstRejected;
    await client.close();
    await waitFor(
      () => children.every(child => child.exitCode !== null || child.signalCode !== null),
      3000,
      'mock children exit'
    );
    await rejectsWith(client.convert(convertArgs()), 'WORKER_CLOSED');
    assert.equal(spawns.length, 2);

    const bad = makeMockClient({ mode: 'invalid-result' });
    await rejectsWith(bad.client.convert(convertArgs()), 'INVALID_WORKER_OUTPUT');
    assert.equal(bad.client.pid, null);
    await bad.client.close();
  } finally {
    await fsp.rm(base, { recursive: true, force: true });
  }
});

function findPython() {
  const candidates = [];
  const configured = (process.env.AMADEUS_DOCUMENT_PYTHON || '').trim();
  if (configured) candidates.push(configured);
  candidates.push('python', 'python3');
  for (const command of candidates) {
    const probe = spawnSync(
      command,
      ['-B', '-c', 'import sys; sys.exit(0 if sys.version_info[:2] >= (3, 11) else 1)'],
      {
        shell: false,
        windowsHide: true,
        encoding: 'utf8',
        timeout: 15000,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' }
      }
    );
    if (!probe.error && probe.status === 0) return command;
  }
  return null;
}

const pythonCommand = findPython();
if (!pythonCommand) {
  console.log('SKIP real Python worker cross-language (no Python >= 3.11 interpreter found)');
} else {
  await check('real Python worker: ready/health/capabilities/worker error/close through formal Node client', async () => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'ma12-04-b4-python-'));
    const config = {
      sharedFileIntake: {
        documentWorker: {
          enabled: true,
          pythonPath: pythonCommand,
          startupTimeoutMs: 10000,
          timeoutMs: 10000,
          idleTimeoutMs: 30000
        }
      }
    };
    const client = new DocumentWorkerClient({
      getConfig: () => config,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' },
      restartCooldownMs: 20
    });
    try {
      const health = await client.health();
      assert.equal(health.protocol, DOCUMENT_WORKER_PROTOCOL);
      assert.equal(health.status, 'ready');
      assert.ok(Number.isSafeInteger(health.pid) && health.pid > 0);
      assert.equal(typeof health.formats, 'object');
      for (const format of ['pdf', 'docx', 'xlsx', 'pptx']) {
        assert.equal(typeof health.formats[format], 'boolean');
      }
      const capabilitiesResult = await client.capabilities();
      assert.equal(capabilitiesResult.protocol, DOCUMENT_WORKER_PROTOCOL);
      assert.equal(typeof capabilitiesResult.formats, 'object');
      assert.equal(client.started, true);
      assert.ok(client.pid > 0);
      assert.equal(client.spawnCount, 1);
      assert.ok(client.stderrTail().length <= 8192);

      // Worker-side validation error keeps the worker alive and does not leak paths.
      const textPath = path.join(base, 'not-a-pdf.txt');
      await fsp.writeFile(textPath, 'synthetic plain text fixture', 'utf8');
      await assert.rejects(
        client.convert({ inputPath: textPath, format: 'pdf', maxChars: 256 }),
        error => {
          assert.ok(error instanceof DocumentWorkerError);
          assert.equal(error.code, 'EXTENSION_MISMATCH');
          assert.ok(!String(error.message).includes(base));
          return true;
        }
      );
      const healthAfterError = await client.health();
      assert.equal(healthAfterError.status, 'ready');
      assert.equal(healthAfterError.pid, health.pid);
      assert.equal(client.spawnCount, 1);

      const xlsxAvailable = capabilitiesResult.formats?.xlsx?.available === true;
      if (!xlsxAvailable) {
        console.log('SKIP xlsx extract/convert cross-language (worker reports xlsx unavailable)');
      } else if (!fs.existsSync(xlsxHelper)) {
        console.log('SKIP xlsx extract/convert cross-language (synthetic xlsx helper not present)');
      } else {
        const xlsxPath = path.join(base, 'synthetic-cross-language.xlsx');
        const generated = spawnSync(pythonCommand, ['-B', xlsxHelper, xlsxPath], {
          shell: false,
          windowsHide: true,
          encoding: 'utf8',
          timeout: 30000,
          env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' }
        });
        const info = JSON.parse((generated.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '{}');
        assert.equal(generated.status, 0, `synthetic xlsx helper failed: ${info.error || generated.stderr || 'unknown'}`);
        assert.equal(info.ok, true);
        assert.ok(fs.existsSync(xlsxPath));

        const extracted = await client.extract({
          inputPath: xlsxPath, format: 'xlsx', fileName: 'synthetic-cross-language.xlsx'
        });
        assert.equal(extracted.format, 'xlsx');
        assert.equal(typeof extracted.parserVersion, 'string');
        assert.match(extracted.contentSha256, /^[0-9a-f]{64}$/);
        assert.ok(Array.isArray(extracted.segments) && extracted.segments.length > 0);
        assert.ok(Array.isArray(extracted.warnings));
        assert.equal(typeof extracted.structure, 'object');
        assert.equal(typeof extracted.metadata, 'object');
        assert.ok(Number.isSafeInteger(extracted.chars) && extracted.chars >= 0);
        assert.equal(extracted.complete, true);
        const segmentKinds = new Set(['page', 'section', 'paragraph', 'table', 'row', 'slide']);
        extracted.segments.forEach((segment, index) => {
          assert.equal(segment.index, index);
          assert.ok(segmentKinds.has(segment.kind));
          assert.equal(typeof segment.text, 'string');
          assert.equal(typeof segment.locator, 'object');
          assert.equal(typeof segment.locator.sheet, 'string');
          assert.ok(Number.isInteger(segment.locator.row));
          assert.ok(Number.isSafeInteger(segment.chars) && segment.chars >= 0);
          for (const cell of segment.cells || []) {
            assert.match(cell.col, /^[A-Z]{1,3}$/);
            assert.equal(typeof cell.value, 'string');
          }
        });
        const titleRow = extracted.segments.find(segment => segment.text.includes('Synthetic Report'));
        assert.ok(titleRow, 'expected synthetic title row');
        assert.equal(titleRow.kind, 'row');
        assert.equal(extracted.metadata.fileName, 'synthetic-cross-language.xlsx');
        assert.equal(extracted.segments.some(segment => (segment.cells || [])
          .some(cell => cell.value.includes('Growth |'))), true);

        const converted = await client.convert({
          inputPath: xlsxPath, format: 'xlsx', maxChars: 20000, fileName: 'synthetic-cross-language.xlsx'
        });
        assert.equal(converted.format, 'xlsx');
        assert.equal(converted.truncated, false);
        assert.ok(Array.isArray(converted.warnings));
        assert.equal(typeof converted.metadata, 'object');
        assert.equal(converted.metadata.converter, 'openpyxl');
        assert.equal(converted.metadata.fileName, 'synthetic-cross-language.xlsx');
        assert.ok(converted.text.includes('Synthetic Report'));
        assert.ok(converted.text.includes('Unnamed') && converted.text.includes('NaN'));
        assert.ok(!converted.text.includes('Unnamed:'));
        assert.ok(Number.isSafeInteger(converted.chars) && converted.chars >= 0);
        assert.ok(!JSON.stringify(converted).includes(base));
        assert.ok(!JSON.stringify(extracted).includes(base));
      }

      const pidBeforeClose = client.pid;
      await client.close();
      assert.equal(client.closed, true);
      assert.equal(client.pid, null);
      assert.equal(client.started, false);
      assert.equal(client.spawnCount, 1);
      assert.ok(Number.isSafeInteger(pidBeforeClose) && pidBeforeClose > 0);
      await client.close();
      await rejectsWith(client.health(), 'WORKER_CLOSED');
    } finally {
      await client.close().catch(() => {});
      await fsp.rm(base, { recursive: true, force: true });
    }
  });
}

const failed = results.filter(item => !item.ok);
console.log(`MA12-04-B4 checks: ${results.length - failed.length}/${results.length} PASS`);
if (failed.length) process.exitCode = 1;

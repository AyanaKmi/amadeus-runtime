#!/usr/bin/env node
// Executable Node -> Python cross-language case.
//
// Node creates a self-authored synthetic XLSX fixture via a fixed helper script,
// then uses the shared controlled DocumentWorkerClient (shell:false, fixed
// `-m amadeus_document_worker worker` args, trusted configured interpreter) to:
//   health -> capabilities -> extract -> convert -> controlled errors -> close.
// Node validates and consumes the structured results. The interpreter is chosen
// only from trusted operator configuration / AMADEUS_DOCUMENT_PYTHON; requests
// cannot supply executables, URLs, or relative paths.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DocumentWorkerClient,
  DocumentWorkerError,
  DOCUMENT_WORKER_PROTOCOL,
  documentWorkerSettings,
} from '../src/capabilities/files/document-worker-client.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIGRATED_ROOT = path.resolve(HERE, '..');
const HELPER = path.join(HERE, 'make_synthetic_xlsx.py');

function redact(value) {
  if (typeof value === 'string') {
    return value
      .replaceAll(MIGRATED_ROOT, '<migrated-root>')
      .replace(/[A-Za-z]:[\\/][^\s'"<>|,;]+/g, '<local-path>');
  }
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v)]));
  }
  return value;
}

async function expectErrorCode(promise, expected) {
  try {
    await promise;
    return { ok: false, expected, actual: 'NO_ERROR' };
  } catch (error) {
    const code = error instanceof DocumentWorkerError ? error.code : 'NON_WORKER_ERROR';
    return { ok: code === expected, expected, actual: code };
  }
}

async function main() {
  const out = {
    schemaVersion: 'phase04-e-cross-language-1',
    chain: 'Node 22 -> shared DocumentWorkerClient -> controlled stdio JSONL -> Python Document Worker -> structured JSON -> Node validation/consumption',
    protocol: DOCUMENT_WORKER_PROTOCOL,
    ok: false,
  };
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-cross-language-'));
  const xlsxPath = path.join(tempDir, 'synthetic-cross-language.xlsx');
  const config = {
    sharedFileIntake: {
      documentWorker: {
        enabled: true,
        pythonPath: null,
        startupTimeoutMs: 15000,
        timeoutMs: 30000,
        idleTimeoutMs: 60000,
      },
    },
  };
  const settings = documentWorkerSettings(config);
  const client = new DocumentWorkerClient({ getConfig: () => config, restartCooldownMs: 50 });
  try {
    // Generate only a synthetic fixture with the same trusted interpreter.
    const fixture = spawnSync(settings.pythonPath, ['-B', HELPER, xlsxPath], {
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 30000,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
    });
    if (fixture.status !== 0 || !fs.existsSync(xlsxPath)) {
      out.blocked = {
        status: 'BLOCKED_OPTIONAL_DEPENDENCY',
        stage: 'synthetic-xlsx-fixture',
        reason: String(fixture.stdout || fixture.stderr || 'fixture helper failed').slice(0, 300),
      };
      return out;
    }
    const fixtureInfo = JSON.parse(fixture.stdout.trim().split(/\r?\n/).pop());
    out.fixture = { generator: 'examples/make_synthetic_xlsx.py', fileName: fixtureInfo.fileName, openpyxl: fixtureInfo.openpyxl };

    // 1) Health + capabilities (Node validates protocol shape in client; example consumes fields).
    const health = await client.health();
    const caps = await client.capabilities();
    const formats = Object.fromEntries(
      Object.entries(caps.formats || {}).map(([fmt, info]) => [fmt, Boolean(info.available)]),
    );
    out.health = {
      protocol: health.protocol,
      status: health.status,
      pidPositive: Number.isSafeInteger(health.pid) && health.pid > 0,
      formats: health.formats,
    };
    out.worker = {
      protocol: client.started ? DOCUMENT_WORKER_PROTOCOL : null,
      pidReported: Number.isSafeInteger(client.pid) && client.pid > 0,
      spawnCount: client.spawnCount,
      capabilitiesProtocol: caps.protocol,
      formats,
      missingByFormat: Object.fromEntries(
        Object.entries(caps.formats || {}).map(([fmt, info]) => [fmt, info.missing || []]),
      ),
      features: caps.features,
    };

    // 2) Structured extraction: Node validates and consumes segments/locators/cells.
    const extracted = await client.extract({ inputPath: xlsxPath, format: 'xlsx', fileName: 'synthetic-cross-language.xlsx' });
    const rows = extracted.segments;
    const rowWithTitle = rows.find((s) => s.text.includes('Synthetic Report') || s.text.includes('合成报告'));
    const rowWithPipe = rows.find((s) => s.text.includes('Growth | 稳定') || s.cells?.some((c) => c.value.includes('Growth | 稳定')));
    out.extract = {
      format: extracted.format,
      parserVersion: extracted.parserVersion,
      contentSha256Valid: /^[0-9a-f]{64}$/.test(extracted.contentSha256),
      segmentCount: rows.length,
      kinds: [...new Set(rows.map((s) => s.kind))],
      allLocatorsHaveSheetAndRow: rows.every((s) => typeof s.locator?.sheet === 'string' && Number.isInteger(s.locator?.row)),
      allCellsUseColumnLetters: rows.every((s) => (s.cells || []).every((c) => /^[A-Z]{1,3}$/.test(c.col))),
      structure: extracted.structure,
      chars: extracted.chars,
      complete: extracted.complete,
      titleRowLocator: rowWithTitle?.locator ?? null,
      pipeCellPreserved: Boolean(rowWithPipe?.cells?.some((c) => c.value.includes('Growth | 稳定'))),
      fileNamePreserved: extracted.metadata?.fileName === 'synthetic-cross-language.xlsx',
    };

    // 3) Controlled conversion: Node validates and consumes structured text/warnings/metadata.
    const converted = await client.convert({ inputPath: xlsxPath, format: 'xlsx', maxChars: 20000 });
    out.convert = {
      format: converted.format,
      chars: converted.chars,
      truncated: converted.truncated,
      warnings: converted.warnings,
      converter: converted.metadata?.converter,
      containsTitle: converted.text.includes('合成报告') || converted.text.includes('Synthetic Report'),
      combinesSplitBlocks: converted.text.includes('Region 地区 | Units 数量 | Note 备注'),
      preservesLiteralUnnamedAndNaN: converted.text.includes('Unnamed') && converted.text.includes('NaN') && !converted.text.includes('Unnamed:'),
      fullPathLeaked: JSON.stringify(converted).includes(tempDir),
    };

    // 4) Controlled error cases; worker stays alive after worker-side errors.
    const invalidFormat = await expectErrorCode(client.convert({ inputPath: xlsxPath, format: 'exe', maxChars: 100 }), 'INVALID_INPUT');
    const relativePath = await expectErrorCode(client.convert({ inputPath: 'relative.xlsx', format: 'xlsx', maxChars: 100 }), 'INVALID_INPUT');
    const extensionMismatch = await expectErrorCode(client.convert({ inputPath: xlsxPath, format: 'docx', maxChars: 100 }), 'EXTENSION_MISMATCH');
    const afterError = await client.health();
    out.errors = {
      invalidFormatNodeSide: invalidFormat,
      relativePathNodeSide: relativePath,
      extensionMismatchWorkerSide: extensionMismatch,
      workerSurvivedError: afterError.status === 'ready' && afterError.protocol === DOCUMENT_WORKER_PROTOCOL,
    };

    // 5) Lifecycle: close sends shutdown and reaps the child process.
    const pidBeforeClose = client.pid;
    await client.close();
    out.lifecycle = {
      closed: client.closed,
      pidCleared: client.pid === null,
      startedFalseAfterClose: client.started === false,
      spawnCount: client.spawnCount,
      reusedSingleWorker: client.spawnCount === 1,
      pidWasPositive: Number.isSafeInteger(pidBeforeClose) && pidBeforeClose > 0,
    };

    out.checks = {
      protocolReady: out.health.protocol === DOCUMENT_WORKER_PROTOCOL && out.health.status === 'ready',
      xlsxAvailable: formats.xlsx === true,
      extractStructured: out.extract.format === 'xlsx' && out.extract.segmentCount > 0 && out.extract.allLocatorsHaveSheetAndRow && out.extract.complete === true,
      convertStructured: out.convert.format === 'xlsx' && out.convert.converter === 'openpyxl' && out.convert.containsTitle && out.convert.truncated === false,
      errorsControlled: invalidFormat.ok && relativePath.ok && extensionMismatch.ok && out.errors.workerSurvivedError,
      lifecycleClean: out.lifecycle.closed && out.lifecycle.pidCleared && out.lifecycle.reusedSingleWorker,
      noMachinePathLeaked: !JSON.stringify(out).includes(MIGRATED_ROOT) && !JSON.stringify(out).includes(tempDir),
    };
    out.ok = Object.values(out.checks).every(Boolean);
    return out;
  } catch (error) {
    out.error = {
      name: error?.name ?? 'Error',
      code: error?.code ?? null,
      message: String(error?.message ?? error).slice(0, 400),
    };
    return out;
  } finally {
    try { await client.close(); } catch { /* ignore */ }
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().then((result) => {
  const safe = redact(result);
  const text = `${JSON.stringify(safe, null, 2)}\n`;
  const outIdx = process.argv.indexOf('--out');
  if (outIdx >= 0 && process.argv[outIdx + 1]) {
    const target = path.resolve(process.argv[outIdx + 1]);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text, 'utf8');
  }
  process.stdout.write(text);
  process.exitCode = result.ok ? 0 : 1;
}).catch((error) => {
  console.error(JSON.stringify({ ok: false, error: String(error?.stack ?? error).slice(0, 500) }));
  process.exitCode = 1;
});

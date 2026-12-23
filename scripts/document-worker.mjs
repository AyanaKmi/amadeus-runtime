#!/usr/bin/env node
// Node-side entry for Amadeus document-worker setup/doctor/verify.
// Finds a project-local venv or a system Python >= 3.11 and forwards the
// command to `python -m amadeus_document_worker`. Never installs Python.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');
const workerRoot = path.join(repoRoot, 'integrations', 'document-worker');
const workerSrc = path.join(workerRoot, 'src');
const isWin = process.platform === 'win32';
const MIN_PYTHON = '3.11';

const USAGE = `Usage: node scripts/document-worker.mjs <command> [options]

Commands:
  setup     Create/repair the project-local Python environment
            [--formats-lite|--base] [--dev] [--venv-dir PATH] [--json] [--local] [--timeout SEC]
  doctor    Print redacted diagnostics (supports --json, --local, --timeout SEC)
  verify    Start a worker and verify health/capabilities/shutdown
            (supports --json, --local, --timeout SEC)

Environment:
  AMADEUS_DOCUMENT_WORKER_PYTHON  Override the Python interpreter path
`;

function hasJsonFlag(args) {
  return args.includes('--json');
}

function emitFailure(args, code, message, exitCode, extra = {}) {
  if (hasJsonFlag(args)) {
    const payload = {
      ok: false,
      status: 'FAIL',
      error: { code, message, ...extra },
      suggestedFixes: [
        `Install Python ${MIN_PYTHON}+ (or set AMADEUS_DOCUMENT_WORKER_PYTHON) and re-run: node scripts/document-worker.mjs setup --formats-lite`,
      ],
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    process.stderr.write(`document-worker: ${message}\n`);
    if (extra.hint) process.stderr.write(`hint: ${extra.hint}\n`);
  }
  return exitCode;
}

function probePython(executable, prefixArgs = []) {
  const probe = spawnSync(
    executable,
    [
      ...prefixArgs,
      '-c',
      "import sys; print('%d.%d.%d' % sys.version_info[:3]); sys.exit(0 if sys.version_info[:2] >= (3, 11) else 1)",
    ],
    {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1' },
    },
  );
  if (probe.error) {
    const notFound = probe.error.code === 'ENOENT';
    return { ok: false, found: !notFound, reason: notFound ? 'missing' : 'error', version: null };
  }
  const lines = (probe.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  const version = lines.length ? lines[lines.length - 1].trim() : null;
  if (probe.status === 0) return { ok: true, found: true, reason: null, version };
  if (version && /^\d+\.\d+/.test(version)) {
    return { ok: false, found: true, reason: 'too_old', version };
  }
  return { ok: false, found: true, reason: 'error', version: null };
}

function venvPython(venvDir) {
  return isWin ? path.join(venvDir, 'Scripts', 'python.exe') : path.join(venvDir, 'bin', 'python');
}

function resolveVenvDir(args) {
  let venvDir = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--venv-dir' && index + 1 < args.length) {
      venvDir = args[index + 1];
    } else if (arg.startsWith('--venv-dir=')) {
      venvDir = arg.slice('--venv-dir='.length);
    }
  }
  if (!venvDir) return path.join(workerRoot, '.venv');
  return path.isAbsolute(venvDir) ? venvDir : path.resolve(process.cwd(), venvDir);
}

function stripVenvDir(args) {
  const filtered = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--venv-dir') {
      index += 1;
      continue;
    }
    if (arg.startsWith('--venv-dir=')) continue;
    filtered.push(arg);
  }
  return filtered;
}

function systemCandidates() {
  if (isWin) {
    return [
      { cmd: 'py', prefixArgs: ['-3'] },
      { cmd: 'python', prefixArgs: [] },
      { cmd: 'python3', prefixArgs: [] },
    ];
  }
  return [
    { cmd: 'python3', prefixArgs: [] },
    { cmd: 'python', prefixArgs: [] },
  ];
}

function resolveInterpreter(command, args) {
  const override = (process.env.AMADEUS_DOCUMENT_WORKER_PYTHON || '').trim();
  if (override) {
    const probe = probePython(override);
    if (probe.ok) {
      return { ok: true, cmd: override, prefixArgs: [], source: 'env', version: probe.version };
    }
    const code = probe.reason === 'too_old' ? 'PYTHON_TOO_OLD' : 'PYTHON_NOT_FOUND';
    const message = probe.reason === 'too_old'
      ? `AMADEUS_DOCUMENT_WORKER_PYTHON points to Python ${probe.version}, but ${MIN_PYTHON}+ is required.`
      : 'AMADEUS_DOCUMENT_WORKER_PYTHON does not point to a usable Python interpreter.';
    return { ok: false, code, message };
  }

  const venvDir = resolveVenvDir(args);
  const localPython = venvPython(venvDir);
  if (fs.existsSync(localPython)) {
    const probe = probePython(localPython);
    if (probe.ok) {
      return { ok: true, cmd: localPython, prefixArgs: [], source: 'venv', version: probe.version };
    }
    if (command !== 'setup') {
      return {
        ok: false,
        code: 'PROJECT_VENV_UNUSABLE',
        message: `Project virtual environment Python is not usable (${probe.reason || 'launch failure'}).`,
        hint: 'Run: node scripts/document-worker.mjs setup --formats-lite to repair the environment.',
      };
    }
  }

  let tooOld = null;
  for (const candidate of systemCandidates()) {
    const probe = probePython(candidate.cmd, candidate.prefixArgs);
    if (probe.ok) {
      return {
        ok: true,
        cmd: candidate.cmd,
        prefixArgs: candidate.prefixArgs,
        source: 'system',
        version: probe.version,
      };
    }
    if (probe.reason === 'too_old' && probe.version && !tooOld) {
      tooOld = probe.version;
    }
  }
  if (tooOld) {
    return {
      ok: false,
      code: 'PYTHON_TOO_OLD',
      message: `Found Python ${tooOld}, but Python ${MIN_PYTHON}+ is required.`,
      hint: 'Install Python 3.11+ or set AMADEUS_DOCUMENT_WORKER_PYTHON to a newer interpreter.',
    };
  }
  return {
    ok: false,
    code: 'PYTHON_NOT_FOUND',
    message: `No Python >= ${MIN_PYTHON} found on PATH and no project virtual environment at the expected location.`,
    hint: 'Install Python 3.11+ manually or set AMADEUS_DOCUMENT_WORKER_PYTHON; this script never installs Python itself.',
  };
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help' || argv[0] === 'help') {
    process.stdout.write(USAGE);
    return argv.length === 0 ? 2 : 0;
  }
  const command = argv[0];
  const args = argv.slice(1);
  if (!['setup', 'doctor', 'verify'].includes(command)) {
    process.stderr.write(`document-worker: unknown command '${command}'\n${USAGE}`);
    return 2;
  }
  const interpreter = resolveInterpreter(command, args);
  if (!interpreter.ok) {
    return emitFailure(args, interpreter.code, interpreter.message, 3, { hint: interpreter.hint });
  }

  const env = {
    ...process.env,
    PYTHONUTF8: '1',
    PYTHONPATH: [workerSrc, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter),
  };
  const forwardedArgs = command === 'setup' ? args : stripVenvDir(args);
  const child = spawnSync(
    interpreter.cmd,
    [...interpreter.prefixArgs, '-m', 'amadeus_document_worker', command, ...forwardedArgs],
    {
      cwd: process.cwd(),
      env,
      stdio: 'inherit',
      windowsHide: false,
    },
  );
  if (child.error) {
    return emitFailure(
      args,
      'PYTHON_LAUNCH_FAILED',
      `Failed to launch Python interpreter (${child.error.code || child.error.message}).`,
      3,
    );
  }
  if (child.signal) return 1;
  return typeof child.status === 'number' ? child.status : 1;
}

process.exitCode = main();

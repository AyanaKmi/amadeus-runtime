#!/usr/bin/env node
// Amadeus Runtime - candidate clean-snapshot verifier (PUBLIC_ONLY).
//
// Builds a candidate snapshot exclusively through git mechanics:
//   HEAD -> temporary GIT_INDEX_FILE (read-tree HEAD + add -A) -> write-tree
//        -> git archive <tree> -> temp git init/commit (neutral identity)
//        -> git clone -> run verification steps inside the clean clone.
// The real index, HEAD, branch and remotes of the source repository are never modified.
//
// Usage:
//   node scripts/verify-snapshot.mjs [options]
// Options:
//   --repo <dir>        Repository to snapshot (default: current directory)
//   --out <file>        Also write the JSON summary to this file
//   --logs-dir <dir>    Directory for per-step logs (default: <tmp>/amadeus-snapshot-logs-<id>)
//   --steps <a,b,c>     Steps to run. Names: ci, test, smoke, <npm-script-name>.
//                       Default: ci,test,smoke,check:public,test:contracts
//                       (with default steps, check:public / test:contracts are
//                        skipped when not in package.json; explicit --steps
//                        require every named npm script to exist)
//   --full              Also run console build/benchmark npm scripts when present
//   --keep              Keep the temporary snapshot workspace on disk
//   --timeout-ms <n>    Per-step timeout (default: 300000)
//   --help              Show this help
//
// Exit code: 0 when every executed step passes, 1 when any step fails, 2 on usage error.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const NEUTRAL_IDENTITY = { name: 'Amadeus Verification', email: 'verify@example.invalid' };
const DEFAULT_STEPS = ['ci', 'test', 'smoke', 'check:public', 'test:contracts'];
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const GIT = 'git';

const USAGE = `Usage: node scripts/verify-snapshot.mjs [options]

Build a candidate clean snapshot of a repository through git only
(HEAD + temp index + temp commit + clone), then run verification inside the clone.

Options:
  --repo <dir>       Repository to snapshot (default: current directory)
  --out <file>       Also write the JSON summary to this file
  --logs-dir <dir>   Directory for per-step logs (persisted)
  --steps <a,b,c>    Steps to run (default: ${DEFAULT_STEPS.join(',')})
  --full             Also run console build/benchmark scripts when present
  --keep             Keep the temporary snapshot workspace on disk
  --timeout-ms <n>   Per-step timeout in milliseconds (default: 300000)
  --help             Show this help
`;

function parseArgs(argv) {
  const opts = {
    repo: null,
    out: null,
    logsDir: null,
    steps: null,
    full: false,
    keep: false,
    timeoutMs: 300000,
    help: false,
  };
  const takeValue = (i, flag) => {
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`missing value for ${flag}`);
    return next;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--full') opts.full = true;
    else if (arg === '--keep') opts.keep = true;
    else if (arg === '--repo') opts.repo = takeValue(i++, arg);
    else if (arg.startsWith('--repo=')) opts.repo = arg.slice('--repo='.length);
    else if (arg === '--out') opts.out = takeValue(i++, arg);
    else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length);
    else if (arg === '--logs-dir') opts.logsDir = takeValue(i++, arg);
    else if (arg.startsWith('--logs-dir=')) opts.logsDir = arg.slice('--logs-dir='.length);
    else if (arg === '--steps') opts.steps = takeValue(i++, arg);
    else if (arg.startsWith('--steps=')) opts.steps = arg.slice('--steps='.length);
    else if (arg === '--timeout-ms') opts.timeoutMs = Number(takeValue(i++, arg));
    else if (arg.startsWith('--timeout-ms=')) opts.timeoutMs = Number(arg.slice('--timeout-ms='.length));
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) throw new Error('--timeout-ms must be a positive number');
  if (opts.steps !== null) {
    const steps = opts.steps.split(',').map((s) => s.trim()).filter(Boolean);
    if (steps.length === 0) throw new Error('--steps must name at least one step');
    opts.steps = steps;
  }
  return opts;
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  // Ambient git overrides from the caller must not leak into the snapshot commands.
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'NODE_PATH']) {
    delete env[key];
  }
  return Object.assign(env, extra);
}

function run(command, args, { cwd, env, timeoutMs = 300000, shell = false } = {}) {
  const started = Date.now();
  const res = spawnSync(command, args, {
    cwd,
    env: env || cleanEnv(),
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 128 * 1024 * 1024,
    windowsHide: true,
    shell,
  });
  return {
    exitCode: res.status,
    signal: res.signal,
    error: res.error ? String(res.error.message || res.error) : null,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    durationMs: Date.now() - started,
  };
}

function git(repo, args, opts = {}) {
  return run(GIT, ['-C', repo, ...args], opts);
}

function gitOk(repo, args, opts = {}) {
  const res = git(repo, args, opts);
  if (res.exitCode !== 0) {
    const detail = (res.stderr || res.stdout || res.error || '').trim();
    throw new Error(`git ${args.join(' ')} failed (exit ${res.exitCode})${detail ? `: ${detail}` : ''}`);
  }
  return res.stdout;
}

function walkFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
      else out.push(full);
    }
  };
  walk(dir);
  return out;
}

function safeName(id) {
  return String(id).replace(/[^a-zA-Z0-9._-]+/g, '-');
}

function writeLog(logsDir, id, text) {
  const logPath = path.join(logsDir, `${safeName(id)}.log`);
  fs.writeFileSync(logPath, text, 'utf8');
  return logPath;
}

function formatLog(commandLine, res) {
  return [
    `$ ${commandLine}`,
    res.stdout,
    res.stderr ? `\n[stderr]\n${res.stderr}` : '',
    `\n[exitCode] ${res.exitCode}${res.signal ? ` signal=${res.signal}` : ''}${res.error ? ` error=${res.error}` : ''}`,
    `[durationMs] ${res.durationMs}`,
    '',
  ].join('\n');
}

function npmStep(id, npmArgs, { cwd, env, timeoutMs, logsDir, note }) {
  const commandLine = `npm ${npmArgs.join(' ')}`;
  // Prefer running npm's JS entrypoint with the current node (avoids .cmd/shell quirks on Windows).
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  let res;
  if (fs.existsSync(npmCli)) {
    res = run(process.execPath, [npmCli, ...npmArgs], { cwd, env, timeoutMs });
  } else {
    res = run(NPM, npmArgs, { cwd, env, timeoutMs, shell: process.platform === 'win32' });
  }
  const logPath = writeLog(logsDir, id, formatLog(commandLine, res));
  const step = {
    id,
    command: `npm ${npmArgs.join(' ')}`,
    exitCode: res.exitCode,
    durationMs: res.durationMs,
    status: res.exitCode === 0 ? 'PASS' : 'FAIL',
    log: logPath,
  };
  if (res.error) step.error = res.error;
  if (note) step.note = note;
  return step;
}

function checkIgnore(cloneDir, paths, env) {
  if (paths.length === 0) return [];
  const res = git(cloneDir, ['check-ignore', '--no-index', '-v', '--', ...paths], { env });
  // exit 0 = at least one path ignored, exit 1 = none ignored, exit 128 = error
  if (res.exitCode !== 0 && res.exitCode !== 1) {
    return [`[check-ignore error exit=${res.exitCode}] ${(res.stderr || '').trim()}`];
  }
  return res.stdout.split(/\r?\n/).filter(Boolean);
}

export async function main(argv = process.argv.slice(2), { defaultRepo = process.cwd() } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(String(err.message || err));
    console.error(USAGE);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const repo = path.resolve(opts.repo || defaultRepo);
  const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
  const logsDir = opts.logsDir
    ? path.resolve(opts.logsDir)
    : path.join(os.tmpdir(), `amadeus-snapshot-logs-${runId}`);
  fs.mkdirSync(logsDir, { recursive: true });

  const summary = {
    tool: 'scripts/verify-snapshot.mjs',
    version: '1.0.0',
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    repo,
    git: {},
    snapshotChecks: {},
    steps: [],
    overall: 'FAIL',
    failedSteps: [],
    logsDir,
  };

  let tempRoot = null;
  let exitCode = 1;

  try {
    const env = cleanEnv();
    const headCommit = gitOk(repo, ['rev-parse', 'HEAD'], { env }).trim();
    const headTree = gitOk(repo, ['rev-parse', 'HEAD^{tree}'], { env }).trim();
    const topLevel = gitOk(repo, ['rev-parse', '--show-toplevel'], { env }).trim();
    if (path.resolve(topLevel).toLowerCase() !== repo.toLowerCase()) {
      throw new Error(`--repo must be the repository root (got ${repo}, root is ${topLevel})`);
    }
    summary.git.headCommit = headCommit;
    summary.git.headTree = headTree;

    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-snapshot-'));
    const indexFile = path.join(tempRoot, 'candidate.index');
    const gitEnv = cleanEnv({ GIT_INDEX_FILE: indexFile });

    // 1) Candidate tree from HEAD + non-ignored working-tree files, in a throwaway index.
    gitOk(repo, ['read-tree', 'HEAD'], { env: gitEnv });
    gitOk(repo, ['add', '-A'], { env: gitEnv, timeoutMs: opts.timeoutMs });
    const candidateTree = gitOk(repo, ['write-tree'], { env: gitEnv }).trim();
    const candidateFiles = gitOk(repo, ['ls-tree', '-r', '--name-only', '-z', candidateTree], { env })
      .split('\0').filter(Boolean);
    summary.git.candidateTree = candidateTree;
    summary.git.candidateFileCount = candidateFiles.length;

    // 2) Export the candidate tree with git archive and extract it.
    const archivePath = path.join(tempRoot, 'candidate.tar');
    gitOk(repo, ['archive', '--format=tar', candidateTree, '-o', archivePath], { env, timeoutMs: 120000 });
    const sourceDir = path.join(tempRoot, 'source');
    fs.mkdirSync(sourceDir, { recursive: true });
    const untar = run('tar', ['-xf', archivePath, '-C', sourceDir], { env, timeoutMs: 120000 });
    if (untar.exitCode !== 0) {
      throw new Error(`tar extraction failed (exit ${untar.exitCode}): ${(untar.stderr || untar.stdout || '').trim()}`);
    }
    const sourceFiles = walkFiles(sourceDir);
    summary.git.sourceFileCount = sourceFiles.length;

    // 3) Commit the extracted candidate in a brand-new temporary repository with a neutral identity.
    const tempRepo = path.join(tempRoot, 'repo');
    fs.mkdirSync(tempRepo, { recursive: true });
    let init = run(GIT, ['init', '-q', '-b', 'main', tempRepo], { env });
    if (init.exitCode !== 0) {
      init = run(GIT, ['init', '-q', tempRepo], { env });
      if (init.exitCode === 0) {
        gitOk(tempRepo, ['symbolic-ref', 'HEAD', 'refs/heads/main'], { env });
      }
    }
    if (init.exitCode !== 0) {
      throw new Error(`git init failed (exit ${init.exitCode}): ${(init.stderr || '').trim()}`);
    }
    // Copy the extracted candidate tree into the fresh repository and commit it verbatim.
    fs.cpSync(sourceDir, tempRepo, { recursive: true });
    gitOk(tempRepo, ['-c', 'core.autocrlf=false', 'add', '-A', '-f'], { env, timeoutMs: opts.timeoutMs });
    gitOk(tempRepo, [
      '-c', `user.name=${NEUTRAL_IDENTITY.name}`,
      '-c', `user.email=${NEUTRAL_IDENTITY.email}`,
      '-c', 'commit.gpgsign=false',
      '-c', 'core.autocrlf=false',
      'commit', '-q', '-m', `Candidate snapshot ${candidateTree.slice(0, 12)}`,
    ], { env, timeoutMs: opts.timeoutMs });
    const candidateCommit = gitOk(tempRepo, ['rev-parse', 'HEAD'], { env }).trim();
    const committedFiles = gitOk(tempRepo, ['ls-tree', '-r', '--name-only', '-z', 'HEAD'], { env })
      .split('\0').filter(Boolean);
    summary.git.candidateCommit = candidateCommit;
    summary.git.committedFileCount = committedFiles.length;
    summary.git.identity = NEUTRAL_IDENTITY;

    // 4) Clone the temporary repository into a clean directory.
    const cloneDir = path.join(tempRoot, 'clone');
    const clone = run(GIT, ['-c', 'core.autocrlf=false', 'clone', '-q', tempRepo, cloneDir], { env, timeoutMs: 120000 });
    if (clone.exitCode !== 0) {
      throw new Error(`git clone failed (exit ${clone.exitCode}): ${(clone.stderr || clone.stdout || '').trim()}`);
    }
    const cloneHead = gitOk(cloneDir, ['rev-parse', 'HEAD'], { env }).trim();
    const cloneTracked = gitOk(cloneDir, ['ls-files', '-z'], { env }).split('\0').filter(Boolean);
    summary.git.cloneHead = cloneHead;
    summary.git.cloneTrackedFileCount = cloneTracked.length;
    summary.git.cloneMatchesCandidate = cloneHead === candidateCommit
      && cloneTracked.length === committedFiles.length
      && sourceFiles.length === committedFiles.length;

    // 5) Snapshot facts observed inside the isolated clone.
    const trackedSrcRuntime = gitOk(cloneDir, ['ls-files', '-z', '--', 'src/runtime'], { env })
      .split('\0').filter(Boolean);
    const rootRuntimeIgnored = checkIgnore(cloneDir, ['runtime/state.db', 'runtime/portable/runtime.exe'], env);
    const trackedSrcRuntimeIgnored = checkIgnore(cloneDir, trackedSrcRuntime, env);
    const pkgPath = path.join(cloneDir, 'package.json');
    const pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : {};
    const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
    summary.snapshotChecks = {
      cloneDirKind: 'temporary git clone (not the original worktree)',
      nodeModulesPresentBeforeSteps: fs.existsSync(path.join(cloneDir, 'node_modules')),
      trackedSrcRuntime,
      rootRuntimeIgnored,
      trackedSrcRuntimeIgnored,
      packageScripts: Object.keys(scripts),
    };

    // 6) Run verification steps in the clone.
    const stepNames = opts.steps || DEFAULT_STEPS;
    const executed = new Set();
    for (const name of stepNames) {
      if (executed.has(name)) continue;
      executed.add(name);
      if (name === 'ci') {
        const offline = npmStep('ci-offline', ['ci', '--offline'], {
          cwd: cloneDir, env, timeoutMs: opts.timeoutMs, logsDir,
        });
        let chosen = offline;
        const attempts = [offline];
        if (offline.exitCode !== 0) {
          const online = npmStep('ci-online', ['ci'], {
            cwd: cloneDir, env, timeoutMs: opts.timeoutMs, logsDir,
            note: 'fallback after npm ci --offline failed',
          });
          attempts.push(online);
          chosen = online;
        }
        const step = {
          id: 'ci',
          command: chosen.command,
          exitCode: chosen.exitCode,
          durationMs: attempts.reduce((n, a) => n + a.durationMs, 0),
          status: chosen.exitCode === 0 ? 'PASS' : 'FAIL',
          log: chosen.log,
          attempts,
          note: chosen === offline
            ? 'npm ci --offline succeeded'
            : (chosen.exitCode === 0
              ? 'npm ci --offline failed; fallback npm ci succeeded'
              : 'npm ci --offline failed; fallback npm ci failed'),
        };
        if (chosen.error) step.error = chosen.error;
        summary.steps.push(step);
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(scripts, name)) {
        // Explicit --steps are a caller contract: a missing requested script
        // must fail the snapshot, never be silently skipped. Default steps keep
        // the legacy optional check:public/test:contracts behavior.
        const required = opts.steps !== null || name === 'test' || name === 'smoke';
        const step = {
          id: name,
          command: `npm run ${name}`,
          exitCode: null,
          durationMs: 0,
          status: required ? 'FAIL' : 'SKIPPED',
          note: `script "${name}" not defined in package.json`,
          log: null,
        };
        summary.steps.push(step);
        continue;
      }
      const step = npmStep(name, ['run', name], { cwd: cloneDir, env, timeoutMs: opts.timeoutMs, logsDir });
      summary.steps.push(step);
    }

    // 7) Optional full mode: console build / benchmark scripts when they exist.
    if (opts.full) {
      const buildNames = Object.keys(scripts).filter((k) => !executed.has(k)
        && (/console/i.test(k) && /build/i.test(k) || k === 'build'));
      const benchNames = Object.keys(scripts).filter((k) => !executed.has(k)
        && !buildNames.includes(k)
        && (/^bench(mark)?(:|$)/i.test(k) || (/console/i.test(k) && /bench/i.test(k))));
      summary.fullMode = {
        enabled: true,
        buildScriptsFound: buildNames,
        benchmarkScriptsFound: benchNames,
        skipped: [],
      };
      // The standalone console keeps its own package.json/lockfile. Install its
      // dependencies inside the clean clone before running the console build.
      const consoleDir = path.join(cloneDir, 'showcase', 'console');
      const needsConsoleInstall = buildNames.some((k) => /console/i.test(k))
        && fs.existsSync(path.join(consoleDir, 'package-lock.json'));
      if (needsConsoleInstall) {
        const offline = npmStep('console-ci-offline', ['ci', '--offline'], {
          cwd: consoleDir, env, timeoutMs: opts.timeoutMs, logsDir,
        });
        let chosen = offline;
        const attempts = [offline];
        if (offline.exitCode !== 0) {
          const online = npmStep('console-ci-online', ['ci'], {
            cwd: consoleDir, env, timeoutMs: opts.timeoutMs, logsDir,
            note: 'fallback after console npm ci --offline failed',
          });
          attempts.push(online);
          chosen = online;
        }
        summary.steps.push({
          id: 'console-ci',
          command: chosen.command,
          exitCode: chosen.exitCode,
          durationMs: attempts.reduce((n, a) => n + a.durationMs, 0),
          status: chosen.exitCode === 0 ? 'PASS' : 'FAIL',
          log: chosen.log,
          attempts,
          note: 'full mode: install standalone console dependencies in the clean clone',
        });
        summary.fullMode.consoleInstall = needsConsoleInstall;
      }
      for (const name of buildNames) {
        if (executed.has(name)) continue;
        executed.add(name);
        summary.steps.push(npmStep(name, ['run', name], { cwd: cloneDir, env, timeoutMs: opts.timeoutMs, logsDir, note: 'full mode: console build' }));
      }
      for (const name of benchNames) {
        if (executed.has(name)) continue;
        executed.add(name);
        summary.steps.push(npmStep(name, ['run', name], { cwd: cloneDir, env, timeoutMs: opts.timeoutMs, logsDir, note: 'full mode: benchmark' }));
      }
      if (buildNames.length === 0) summary.fullMode.skipped.push('no console build script in package.json');
      if (benchNames.length === 0) summary.fullMode.skipped.push('no benchmark script in package.json');
    }

    summary.failedSteps = summary.steps.filter((s) => s.status === 'FAIL').map((s) => s.id);
    summary.overall = summary.failedSteps.length === 0 ? 'PASS' : 'FAIL';
    exitCode = summary.overall === 'PASS' ? 0 : 1;
  } catch (err) {
    summary.overall = 'FAIL';
    summary.error = String(err && err.stack ? err.stack : err);
    exitCode = 1;
  } finally {
    if (tempRoot && opts.keep) {
      summary.keptWorkDir = tempRoot;
      summary.cleanup = 'kept (--keep)';
    } else if (tempRoot) {
      try {
        fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        summary.cleanup = 'removed';
      } catch (err) {
        summary.cleanup = `failed: ${String(err && err.message ? err.message : err)}`;
        if (exitCode === 0) { exitCode = 1; summary.overall = 'FAIL'; }
      }
    }
  }

  summary.generatedAt = new Date().toISOString();
  const summaryText = JSON.stringify(summary, null, 2) + '\n';
  writeLog(logsDir, 'summary', summaryText);
  if (opts.out) {
    const outPath = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, summaryText, 'utf8');
    summary.out = outPath;
  }

  for (const step of summary.steps) {
    console.error(`[verify-snapshot] ${step.id}: ${step.status}${step.exitCode === null ? '' : ` (exit ${step.exitCode}, ${step.durationMs}ms)`}`);
  }
  console.error(`[verify-snapshot] overall: ${summary.overall}; logs: ${logsDir}`);
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
  return exitCode;
}

const isDirectRun = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  const code = await main(process.argv.slice(2));
  process.exitCode = code;
}

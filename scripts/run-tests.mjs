#!/usr/bin/env node
// Thin public test plan/runner entry.
//
// Usage:
//   node scripts/run-tests.mjs --group default --list
//   node scripts/run-tests.mjs --group default
//   node scripts/run-tests.mjs --group contracts --group examples
//
// The manifest owns asset registration and grouping. This runner only:
//   1. validates the manifest and selects known groups in order;
//   2. checks required files and required protections;
//   3. dedupes identical invocations within one plan;
//   4. executes sequentially with shell:false and short-circuits on failure;
//   5. reports process-level results without claiming assertion counts.
//
// Exit codes: 0 = every selected process exited 0; 1 = a process failed or
// could not start (remaining items are NOT_RUN); 2 = usage or plan rejected.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  manifest as defaultManifest,
  ROLES,
  ENVIRONMENTS,
  PROTECTIONS
} from './test-manifest.mjs';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const USAGE = `Usage: node scripts/run-tests.mjs [options]

Options:
  --group <name[,name...]>  Known manifest group(s) to select in order (default: default)
  --list                    Print the selected plan only; execute nothing
  --help                    Show this help

Exit codes:
  0  every selected child process exited 0
  1  a child failed or could not start (later items are NOT_RUN)
  2  usage error or plan rejected (nothing executed)
`;

export class PlanError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PlanError';
    this.code = code;
  }
}

function isSafeRelative(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value.includes('\\') || value.includes('\0')) return false;
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) return false;
  return value.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..');
}

function isSafeCwd(value) {
  return value === '.' || isSafeRelative(value);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

export function validateManifest(manifest, { requireDefault = false } = {}) {
  if (!manifest || typeof manifest !== 'object') {
    throw new PlanError('MANIFEST_INVALID', 'manifest must be an object');
  }
  if (!Array.isArray(manifest.assets)) {
    throw new PlanError('MANIFEST_INVALID', 'manifest.assets must be an array');
  }
  if (!manifest.groups || typeof manifest.groups !== 'object' || Array.isArray(manifest.groups)) {
    throw new PlanError('MANIFEST_INVALID', 'manifest.groups must be an object');
  }
  const ids = new Set();
  for (const asset of manifest.assets) {
    if (!asset || typeof asset !== 'object') {
      throw new PlanError('MANIFEST_INVALID', 'asset must be an object');
    }
    if (typeof asset.id !== 'string' || asset.id.length === 0) {
      throw new PlanError('MANIFEST_INVALID', 'asset id must be a non-empty string');
    }
    if (ids.has(asset.id)) {
      throw new PlanError('MANIFEST_INVALID', `duplicate asset id: ${asset.id}`);
    }
    ids.add(asset.id);
    if (!isSafeRelative(asset.file)) {
      throw new PlanError('MANIFEST_INVALID', `asset ${asset.id} has an invalid relative file path`);
    }
    if (asset.mode !== 'node' && asset.mode !== 'node-test') {
      throw new PlanError('MANIFEST_INVALID', `asset ${asset.id} has an invalid mode`);
    }
    if (!Array.isArray(asset.args) || asset.args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
      throw new PlanError('MANIFEST_INVALID', `asset ${asset.id} args must be an array of strings`);
    }
    if (!isSafeCwd(asset.cwd)) {
      throw new PlanError('MANIFEST_INVALID', `asset ${asset.id} has an invalid cwd`);
    }
    if (!hasOwn(ROLES, asset.role)) {
      throw new PlanError('MANIFEST_INVALID', `asset ${asset.id} has an unknown role: ${asset.role}`);
    }
    if (typeof asset.module !== 'string' || asset.module.length === 0) {
      throw new PlanError('MANIFEST_INVALID', `asset ${asset.id} has no module label`);
    }
    if (!hasOwn(ENVIRONMENTS, asset.env)) {
      throw new PlanError('MANIFEST_INVALID', `asset ${asset.id} has an unknown environment: ${asset.env}`);
    }
    if (!Array.isArray(asset.protections)) {
      throw new PlanError('MANIFEST_INVALID', `asset ${asset.id} protections must be an array`);
    }
    for (const protection of asset.protections) {
      if (typeof protection !== 'string' || !hasOwn(PROTECTIONS, protection)) {
        throw new PlanError('MANIFEST_INVALID', `asset ${asset.id} has an unknown protection: ${protection}`);
      }
    }
  }
  const groupNames = Object.keys(manifest.groups);
  if (requireDefault && !hasOwn(manifest.groups, 'default')) {
    throw new PlanError('MANIFEST_INVALID', 'manifest.groups.default is required');
  }
  for (const name of groupNames) {
    const group = manifest.groups[name];
    if (!group || typeof group !== 'object' || Array.isArray(group)) {
      throw new PlanError('MANIFEST_INVALID', `group ${name} must be an object`);
    }
    if (!Array.isArray(group.assets) || group.assets.length === 0) {
      throw new PlanError('EMPTY_GROUP', `group ${name} has no assets`);
    }
    for (const id of group.assets) {
      if (typeof id !== 'string' || !ids.has(id)) {
        throw new PlanError('UNKNOWN_ASSET', `group ${name} references unknown asset: ${id}`);
      }
    }
    if (!Array.isArray(group.requiredProtections)) {
      throw new PlanError('MANIFEST_INVALID', `group ${name} requiredProtections must be an array`);
    }
    for (const protection of group.requiredProtections) {
      if (typeof protection !== 'string' || !hasOwn(PROTECTIONS, protection)) {
        throw new PlanError('MANIFEST_INVALID', `group ${name} requires an unknown protection: ${protection}`);
      }
    }
  }
  return manifest;
}

// Dedupe identity is deliberately limited to invocation inputs: relative file,
// launch mode, arguments, environment class and working directory. Role, module
// and protection labels do not affect it, while node vs node --test stay distinct.
export function invocationKey(asset) {
  return JSON.stringify({
    file: asset.file,
    mode: asset.mode,
    args: asset.args,
    env: asset.env,
    cwd: asset.cwd
  });
}

function defaultFileExists(root) {
  return (relativeFile) => {
    try {
      return fs.statSync(path.join(root, relativeFile)).isFile();
    } catch {
      return false;
    }
  };
}

export function selectPlan(manifest, groupNames, options = {}) {
  validateManifest(manifest);
  const names = Array.isArray(groupNames) ? groupNames : [groupNames];
  if (names.length === 0 || names.some((name) => typeof name !== 'string' || name.length === 0)) {
    throw new PlanError('INVALID_GROUP', 'at least one non-empty group name is required');
  }
  const root = options.root ?? REPO_ROOT;
  const fileExists = options.fileExists ?? defaultFileExists(root);
  const assetsById = new Map(manifest.assets.map((asset) => [asset.id, asset]));
  const seenInvocations = new Set();
  const selected = [];

  for (const name of names) {
    if (!hasOwn(manifest.groups, name)) {
      throw new PlanError('UNKNOWN_GROUP', `unknown group: ${name}`);
    }
    const group = manifest.groups[name];
    if (!Array.isArray(group.assets) || group.assets.length === 0) {
      throw new PlanError('EMPTY_GROUP', `group ${name} has no assets`);
    }
    const groupAssets = [];
    for (const id of group.assets) {
      const asset = assetsById.get(id);
      if (!asset) {
        throw new PlanError('UNKNOWN_ASSET', `group ${name} references unknown asset: ${id}`);
      }
      if (!fileExists(asset.file)) {
        throw new PlanError('MISSING_FILE', `group ${name} asset ${id} is missing: ${asset.file}`);
      }
      groupAssets.push(asset);
    }

    const covered = new Set();
    for (const asset of groupAssets) {
      for (const protection of asset.protections) covered.add(protection);
    }
    for (const protection of group.requiredProtections) {
      if (!covered.has(protection)) {
        throw new PlanError('MISSING_PROTECTION', `group ${name} is missing required protection: ${protection}`);
      }
    }

    for (const asset of groupAssets) {
      const key = invocationKey(asset);
      if (seenInvocations.has(key)) continue;
      seenInvocations.add(key);
      selected.push(asset);
    }
  }

  if (selected.length === 0) {
    throw new PlanError('EMPTY_GROUP', 'selected groups resolve to no assets');
  }
  return { groups: [...names], assets: selected };
}

export function formatCommand(asset) {
  const prefix = asset.mode === 'node-test' ? 'node --test' : 'node';
  const args = asset.args.length > 0 ? ` ${asset.args.join(' ')}` : '';
  return `${prefix} ${asset.file}${args}`;
}

export function formatPlan(plan) {
  const lines = [
    `[run-tests] PLAN groups=${plan.groups.join(',')} items=${plan.assets.length}`
  ];
  plan.assets.forEach((asset, index) => {
    const protections = asset.protections.length > 0 ? ` protection=${asset.protections.join(',')}` : '';
    lines.push(
      `  ${String(index + 1).padStart(2, '0')}. ${formatCommand(asset)}` +
      `  [role=${asset.role} module=${asset.module} env=${asset.env}${protections}]`
    );
  });
  lines.push('[run-tests] plan only: nothing executed; no assertions verified');
  return `${lines.join('\n')}\n`;
}

function emit(write, text) {
  if (!text) return;
  write(text.endsWith('\n') ? text : `${text}\n`);
}

function extractChildSkips(stdoutText, stderrText) {
  const skips = [];
  for (const line of `${stdoutText || ''}\n${stderrText || ''}`.split(/\r?\n/)) {
    if (/^\s*(?:#\s*)?SKIP\b/i.test(line)) {
      const trimmed = line.trim();
      if (!skips.includes(trimmed)) skips.push(trimmed);
    }
  }
  return skips;
}

export function runPlan(plan, options = {}) {
  const root = options.root ?? REPO_ROOT;
  const nodePath = options.nodePath ?? process.execPath;
  const baseEnv = options.baseEnv ?? process.env;
  const spawnImpl = options.spawnSyncImpl ?? spawnSync;
  const stdout = options.stdout ?? ((text) => process.stdout.write(text));
  const stderr = options.stderr ?? ((text) => process.stderr.write(text));
  const total = plan.assets.length;

  if (total === 0) {
    return {
      results: [],
      summary: {
        total: 0,
        passed: 0,
        failed: 0,
        spawnErrors: 0,
        notRun: 0,
        childReportedSkips: 0,
        exitCode: 2,
        note: 'empty plan rejected'
      }
    };
  }

  const results = [];
  let halted = false;

  for (let index = 0; index < total; index += 1) {
    const asset = plan.assets[index];
    if (halted) {
      results.push({
        id: asset.id,
        file: asset.file,
        mode: asset.mode,
        status: 'NOT_RUN',
        exitCode: null,
        signal: null,
        error: null,
        childSkips: [],
        durationMs: 0
      });
      emit(stdout, `[run-tests] ${index + 1}/${total} ${formatCommand(asset)}: NOT_RUN`);
      continue;
    }

    const cwd = path.resolve(root, asset.cwd);
    const absoluteFile = path.resolve(root, asset.file);
    const args = asset.mode === 'node-test'
      ? ['--test', absoluteFile, ...asset.args]
      : [absoluteFile, ...asset.args];

    emit(stdout, `[run-tests] ${index + 1}/${total} ${formatCommand(asset)}`);
    const started = Date.now();
    const res = spawnImpl(nodePath, args, {
      cwd,
      env: baseEnv,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024
    });

    emit(stdout, res.stdout);
    emit(stderr, res.stderr);

    let status;
    let error = null;
    if (res.error) {
      status = 'SPAWN_ERROR';
      error = String(res.error.message || res.error);
    } else if (res.status === 0) {
      status = 'PASS';
    } else {
      status = 'FAIL';
      if (res.status === null && res.signal) error = `terminated by signal ${res.signal}`;
    }

    const childSkips = extractChildSkips(res.stdout, res.stderr);
    results.push({
      id: asset.id,
      file: asset.file,
      mode: asset.mode,
      status,
      exitCode: res.status ?? null,
      signal: res.signal ?? null,
      error,
      childSkips,
      durationMs: Date.now() - started
    });

    const exitLabel = res.status === null ? 'none' : String(res.status);
    const skipNote = childSkips.length > 0 ? `; child-reported skips=${childSkips.length} (not counted as verified)` : '';
    emit(stdout, `[run-tests] ${index + 1}/${total} ${formatCommand(asset)}: ${status} (exit=${exitLabel}${error ? `, ${error}` : ''}${skipNote})`);

    if (status === 'FAIL' || status === 'SPAWN_ERROR') halted = true;
  }

  const summary = {
    total: results.length,
    passed: results.filter((item) => item.status === 'PASS').length,
    failed: results.filter((item) => item.status === 'FAIL').length,
    spawnErrors: results.filter((item) => item.status === 'SPAWN_ERROR').length,
    notRun: results.filter((item) => item.status === 'NOT_RUN').length,
    childReportedSkips: results.reduce((count, item) => count + item.childSkips.length, 0),
    exitCode: results.some((item) => item.status === 'FAIL' || item.status === 'SPAWN_ERROR') ? 1 : 0,
    note: 'PASS means the child process exited 0; assertion counts and child-reported skips are not verified by this runner'
  };
  return { results, summary };
}

export function parseArgs(argv) {
  const options = { groups: [], list: false, help: false };
  const addGroups = (value) => {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new PlanError('USAGE', 'missing value for --group');
    }
    const parts = value.split(',').map((part) => part.trim());
    if (parts.some((part) => part.length === 0)) {
      throw new PlanError('USAGE', 'empty group name in --group');
    }
    options.groups.push(...parts);
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--list') {
      options.list = true;
    } else if (arg === '--group') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new PlanError('USAGE', 'missing value for --group');
      }
      addGroups(value);
      index += 1;
    } else if (arg.startsWith('--group=')) {
      addGroups(arg.slice('--group='.length));
    } else {
      throw new PlanError('USAGE', `unknown argument: ${arg}`);
    }
  }
  if (options.groups.length === 0) options.groups.push('default');
  return options;
}

export function main(argv = process.argv.slice(2), options = {}) {
  const manifest = options.manifest ?? defaultManifest;
  const root = options.root ?? REPO_ROOT;
  const stdout = options.stdout ?? ((text) => process.stdout.write(text));
  const stderr = options.stderr ?? ((text) => process.stderr.write(text));

  try {
    const parsed = parseArgs(argv);
    if (parsed.help) {
      stdout(USAGE);
      return 0;
    }
    validateManifest(manifest, { requireDefault: true });
    const plan = selectPlan(manifest, parsed.groups, {
      root,
      fileExists: options.fileExists
    });
    if (parsed.list) {
      stdout(formatPlan(plan));
      return 0;
    }
    emit(stdout, `[run-tests] RUN groups=${plan.groups.join(',')} items=${plan.assets.length}`);
    const run = runPlan(plan, {
      root,
      nodePath: options.nodePath,
      baseEnv: options.baseEnv,
      spawnSyncImpl: options.spawnSyncImpl,
      stdout,
      stderr
    });
    emit(stdout, `[run-tests] summary ${JSON.stringify(run.summary)}`);
    return run.summary.exitCode;
  } catch (error) {
    if (error instanceof PlanError) {
      stderr(`[run-tests] ${error.code}: ${error.message}\n`);
      return 2;
    }
    stderr(`[run-tests] ERROR: ${error?.stack || error}\n`);
    return 2;
  }
}

const isDirectRun = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  process.exitCode = main(process.argv.slice(2));
}

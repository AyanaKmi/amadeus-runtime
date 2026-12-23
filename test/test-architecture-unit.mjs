// Focused synthetic self-check for the public test manifest and thin runner.
// Uses only temporary synthetic scripts; never runs the default group or any
// real integration/example suite.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { manifest } from '../scripts/test-manifest.mjs';
import {
  PlanError,
  validateManifest,
  selectPlan,
  invocationKey,
  runPlan,
  main
} from '../scripts/run-tests.mjs';

const PUBLIC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-test-architecture-'));
const logFile = path.join(tempRoot, 'run.log');

function asset(id, file, extra = {}) {
  return {
    id,
    file,
    mode: extra.mode ?? 'node',
    args: extra.args ?? [],
    cwd: extra.cwd ?? '.',
    role: extra.role ?? 'module',
    module: extra.module ?? 'synthetic',
    env: extra.env ?? 'offline-temp',
    protections: extra.protections ?? []
  };
}

function group(assets, requiredProtections = []) {
  return { assets, requiredProtections };
}

const synthetic = {
  assets: [
    asset('pass', 'pass.mjs', { protections: ['e-02'] }),
    asset('passVariant', 'pass.mjs'),
    asset('passTestMode', 'pass.mjs', { mode: 'node-test' }),
    asset('fail', 'fail.mjs'),
    asset('after', 'after.mjs'),
    asset('missing', 'missing.mjs')
  ],
  groups: {
    default: group(['pass']),
    first: group(['pass', 'fail', 'after']),
    dupA: group(['pass', 'passVariant']),
    dupB: group(['pass', 'after']),
    missingGroup: group(['missing']),
    noProtection: group(['after'], ['e-02']),
    protectedOk: group(['pass'], ['e-02']),
    spawn: group(['pass'])
  }
};

const emptyVariant = {
  assets: synthetic.assets,
  groups: { ...synthetic.groups, empty: group([]) }
};

try {
  fs.writeFileSync(path.join(tempRoot, 'pass.mjs'), [
    "import fs from 'node:fs';",
    "fs.appendFileSync(process.env.SYNTH_TEST_LOG, 'pass\\n');",
    "console.log('PASS synthetic pass');",
    "console.log('SKIP synthetic optional branch');"
  ].join('\n'));
  fs.writeFileSync(path.join(tempRoot, 'fail.mjs'), [
    "import fs from 'node:fs';",
    "fs.appendFileSync(process.env.SYNTH_TEST_LOG, 'fail\\n');",
    "console.error('synthetic failure');",
    'process.exit(3);'
  ].join('\n'));
  fs.writeFileSync(path.join(tempRoot, 'after.mjs'), [
    "import fs from 'node:fs';",
    "fs.appendFileSync(process.env.SYNTH_TEST_LOG, 'after\\n');"
  ].join('\n'));

  check('manifest validates and default group covers required protections', () => {
    validateManifest(manifest, { requireDefault: true });
    const defaultGroup = manifest.groups.default;
    assert.equal(defaultGroup.assets.length, 62);
    assert.equal(new Set(defaultGroup.assets).size, 62);
    assert.equal(defaultGroup.assets[0], 'test/model-config-validator-unit.mjs');
    assert.equal(defaultGroup.assets[51], 'test/public-api-entries-unit.mjs');
    assert.equal(defaultGroup.assets[52], 'test/chat-sqlite-public-unit.mjs');
    assert.equal(defaultGroup.assets[61], 'examples/task-rules.mjs');
    assert.deepEqual(defaultGroup.requiredProtections, [
      'e-02', 'e-04', 'e-06', 'context-identity', 'control-authorization', 'observation-isolation'
    ]);
    const assetsById = new Map(manifest.assets.map((item) => [item.id, item]));
    const covered = new Set(defaultGroup.assets.flatMap((id) => assetsById.get(id).protections));
    for (const protection of defaultGroup.requiredProtections) assert.equal(covered.has(protection), true, protection);
  });

  check('default group includes the ten offline additions and excludes optional groups', () => {
    const defaultIds = manifest.groups.default.assets;
    for (const id of [
      'test/chat-sqlite-public-unit.mjs',
      'test/document-rag-public-unit.mjs',
      'test/retrieval-formal-consumption-unit.mjs',
      'test/storage-memory-parity-unit.mjs',
      'test/showcase-console-api-unit.mjs',
      ...manifest.groups.examples.assets
    ]) assert.ok(defaultIds.includes(id), id);
    for (const excluded of [
      'test/showcase-display-unit.mjs',
      'test/embedding-lab-real-model.mjs',
      'labs/mcp/test/run-mcp-lab.mjs',
      'examples/document-worker-cross-language.mjs',
      'examples/python-lab-cross-language.mjs'
    ]) assert.equal(defaultIds.includes(excluded), false, excluded);
    assert.equal(manifest.groups.examples.assets.length, 5);
    assert.equal(manifest.groups.api.assets.length, 6);
    assert.equal(manifest.groups.api.assets[0], 'test/public-api-entries-unit.mjs');
    assert.deepEqual(manifest.groups.api.assets.slice(1), manifest.groups.examples.assets);
  });

  check('all registered assets are grouped and exist in the public tree', () => {
    const grouped = new Set(Object.values(manifest.groups).flatMap((item) => item.assets));
    for (const item of manifest.assets) {
      assert.equal(grouped.has(item.id), true, item.id);
      assert.equal(fs.statSync(path.join(PUBLIC_ROOT, item.file)).isFile(), true, item.file);
    }
  });

  check('default plan selection is static and does not execute', () => {
    const plan = selectPlan(manifest, ['default'], { root: PUBLIC_ROOT });
    assert.equal(plan.assets.length, 62);
    assert.equal(plan.assets[0].file, 'test/model-config-validator-unit.mjs');
    assert.equal(plan.assets[61].file, 'examples/task-rules.mjs');
    const examplesPlan = selectPlan(manifest, ['examples'], { root: PUBLIC_ROOT });
    assert.equal(examplesPlan.assets.length, 5);
  });

  check('duplicate selection dedupes identical invocations and preserves order', () => {
    const plan = selectPlan(synthetic, ['dupA', 'dupB'], { root: tempRoot });
    assert.deepEqual(plan.assets.map((item) => item.id), ['pass', 'after']);
    const repeated = selectPlan(synthetic, ['dupA', 'dupA'], { root: tempRoot });
    assert.deepEqual(repeated.assets.map((item) => item.id), ['pass']);
  });

  check('dedupe key distinguishes mode, args, env, cwd and file', () => {
    const base = asset('x', 'pass.mjs');
    assert.equal(invocationKey(base), invocationKey({ ...base, role: 'example', module: 'other' }));
    assert.notEqual(invocationKey(base), invocationKey({ ...base, mode: 'node-test' }));
    assert.notEqual(invocationKey(base), invocationKey({ ...base, args: ['--flag'] }));
    assert.notEqual(invocationKey(base), invocationKey({ ...base, env: 'offline-loopback' }));
    assert.notEqual(invocationKey(base), invocationKey({ ...base, cwd: 'sub' }));
    assert.notEqual(invocationKey(base), invocationKey({ ...base, file: 'other.mjs' }));
  });

  check('unknown group, empty group, missing file and missing protection are rejected', () => {
    assert.throws(() => selectPlan(synthetic, ['noSuchGroup'], { root: tempRoot }), (error) => {
      return error instanceof PlanError && error.code === 'UNKNOWN_GROUP';
    });
    assert.throws(() => validateManifest(emptyVariant), (error) => {
      return error instanceof PlanError && error.code === 'EMPTY_GROUP';
    });
    assert.throws(() => selectPlan(synthetic, ['missingGroup'], { root: tempRoot }), (error) => {
      return error instanceof PlanError && error.code === 'MISSING_FILE';
    });
    assert.throws(() => selectPlan(synthetic, ['noProtection'], { root: tempRoot }), (error) => {
      return error instanceof PlanError && error.code === 'MISSING_PROTECTION';
    });
    const okPlan = selectPlan(synthetic, ['protectedOk'], { root: tempRoot });
    assert.equal(okPlan.assets.length, 1);
  });

  check('CLI list mode and plan rejection exit codes', () => {
    const out = [];
    const err = [];
    const listCode = main(['--group', 'dupA', '--list'], {
      manifest: synthetic,
      root: tempRoot,
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text)
    });
    assert.equal(listCode, 0);
    assert.match(out.join(''), /PLAN groups=dupA items=1/);
    assert.match(out.join(''), /plan only: nothing executed; no assertions verified/);

    const outBad = [];
    const errBad = [];
    const badCode = main(['--group', 'noSuchGroup'], {
      manifest: synthetic,
      root: tempRoot,
      stdout: (text) => outBad.push(text),
      stderr: (text) => errBad.push(text)
    });
    assert.equal(badCode, 2);
    assert.match(errBad.join(''), /UNKNOWN_GROUP/);
    assert.equal(fs.existsSync(path.join(tempRoot, 'after.mjs')), true);

    const emptyOut = [];
    const emptyErr = [];
    const emptyCode = main(['--group', 'empty'], {
      manifest: emptyVariant,
      root: tempRoot,
      stdout: (text) => emptyOut.push(text),
      stderr: (text) => emptyErr.push(text)
    });
    assert.equal(emptyCode, 2);
    assert.match(emptyErr.join(''), /EMPTY_GROUP/);

    const missingOut = [];
    const missingErr = [];
    const missingCode = main(['--group', 'missingGroup'], {
      manifest: synthetic,
      root: tempRoot,
      stdout: (text) => missingOut.push(text),
      stderr: (text) => missingErr.push(text)
    });
    assert.equal(missingCode, 2);
    assert.match(missingErr.join(''), /MISSING_FILE/);

    const protectOut = [];
    const protectErr = [];
    const protectCode = main(['--group', 'noProtection'], {
      manifest: synthetic,
      root: tempRoot,
      stdout: (text) => protectOut.push(text),
      stderr: (text) => protectErr.push(text)
    });
    assert.equal(protectCode, 2);
    assert.match(protectErr.join(''), /MISSING_PROTECTION/);
  });

  check('execution preserves order, reports failure/not-run and short-circuits', () => {
    fs.rmSync(logFile, { force: true });
    const out = [];
    const err = [];
    const code = main(['--group', 'first'], {
      manifest: synthetic,
      root: tempRoot,
      baseEnv: { ...process.env, SYNTH_TEST_LOG: logFile },
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text)
    });
    assert.equal(code, 1);
    assert.deepEqual(fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/), ['pass', 'fail']);
    const output = out.join('');
    assert.match(output, /1\/3 node pass\.mjs: PASS/);
    assert.match(output, /2\/3 node fail\.mjs: FAIL \(exit=3/);
    assert.match(output, /3\/3 node after\.mjs: NOT_RUN/);
    assert.match(output, /"passed":1,"failed":1,"spawnErrors":0,"notRun":1/);
    assert.match(output, /child-reported skips=1 \(not counted as verified\)/);
    assert.match(output, /assertion counts and child-reported skips are not verified/);
    assert.equal(out.length > 0, true);
    assert.match(err.join(''), /synthetic failure/);
  });

  check('spawn error is distinct and does not execute later items', () => {
    const plan = selectPlan(synthetic, ['first'], { root: tempRoot });
    const run = runPlan(plan, {
      root: tempRoot,
      nodePath: '__missing_node_executable_for_self_test__',
      baseEnv: { ...process.env, SYNTH_TEST_LOG: logFile },
      stdout: () => {},
      stderr: () => {}
    });
    assert.equal(run.summary.exitCode, 1);
    assert.equal(run.results[0].status, 'SPAWN_ERROR');
    assert.equal(run.results[1].status, 'NOT_RUN');
    assert.equal(run.results[2].status, 'NOT_RUN');
    assert.equal(run.summary.spawnErrors, 1);
    assert.equal(run.summary.notRun, 2);
  });

  check('successful plan reports process exit only and surfaces child skips', () => {
    const out = [];
    const code = main(['--group', 'spawn'], {
      manifest: synthetic,
      root: tempRoot,
      baseEnv: { ...process.env, SYNTH_TEST_LOG: logFile },
      stdout: (text) => out.push(text),
      stderr: () => {}
    });
    assert.equal(code, 0);
    const text = out.join('');
    assert.match(text, /node pass\.mjs: PASS \(exit=0; child-reported skips=1/);
    assert.match(text, /"exitCode":0/);
    assert.match(text, /PASS means the child process exited 0/);
  });

  check('CLI help exits 0', () => {
    const out = [];
    const code = main(['--help'], { stdout: (text) => out.push(text), stderr: () => {} });
    assert.equal(code, 0);
    assert.match(out.join(''), /Usage: node scripts\/run-tests\.mjs/);
  });

  console.log(`[test-architecture-unit] ${passed}/${passed} passed`);
  console.log(JSON.stringify({ status: 'PASS', suite: 'test-architecture-unit', checks: passed }));
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

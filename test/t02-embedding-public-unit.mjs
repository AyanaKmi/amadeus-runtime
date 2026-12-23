#!/usr/bin/env node
/**
 * Public embedding workspace unit test (synthetic only, no model weights, no network).
 *
 * Verifies the public embedding extension stays usable from the candidate tree:
 * - package exports boundary (no arbitrary deep imports);
 * - package-name import when the workspace link is installed (`npm ci`/install);
 * - disabled-by-default provider creates zero workers;
 * - explicit runtime/model/app directories are honored without repo-layout assumptions.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PKG_DIR = path.join(ROOT, 'src', 'capabilities', 'embedding');
const pkg = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8'));
assert.equal(pkg.name, '@amadeus/embedding');
assert.equal(pkg.private, true, 'workspace package must refuse accidental npm publish');
assert.equal(pkg.type, 'module');
assert.deepEqual(Object.keys(pkg.exports).sort(), ['.', './package.json']);

const relativeEntry = path.join(PKG_DIR, 'index.js');
const mod = await import(pathToFileURL(relativeEntry).href);
assert.equal(typeof mod.createEmbeddingProvider, 'function');
assert.equal(typeof mod.resolveEmbeddingPaths, 'function');

// Deep imports by relative path are not a package exports boundary; direct file
// import still works inside the tree, while the package.json exports map is the
// authoritative package-name surface (checked structurally above).
assert.equal('.' in pkg.exports, true);

const linked = fs.existsSync(path.join(ROOT, 'node_modules', '@amadeus', 'embedding'));
let packageNameImported = false;
if (linked) {
  const named = await import('@amadeus/embedding');
  assert.equal(typeof named.createEmbeddingProvider, 'function');
  packageNameImported = true;
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-embedding-public-'));
try {
  const paths = mod.resolveEmbeddingPaths({
    runtimeDir: path.join(temp, 'runtime'),
    modelDir: path.join(temp, 'models', 'synthetic'),
    appRoot: path.join(temp, 'app-dir'),
    env: {}
  });
  assert.equal(paths.runtimeDir, path.join(temp, 'runtime'));
  assert.equal(paths.modelDir, path.join(temp, 'models', 'synthetic'));
  assert.equal(paths.appRoot, path.join(temp, 'app-dir'));

  const provider = mod.createEmbeddingProvider({
    enabled: false,
    runtimeDir: paths.runtimeDir,
    modelDir: paths.modelDir,
    appRoot: path.join(temp, 'app-dir')
  });
  const status = provider.status();
  assert.equal(status.state, 'disabled');
  assert.equal(status.workerAlive, false);
  assert.equal(status.workerStarted, false);
  assert.equal(status.workerSpawns, 0);
  assert.equal(fs.existsSync(paths.runtimeDir), false, 'disabled provider must not create runtime dirs');
  if (typeof provider.dispose === 'function') await provider.dispose();
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

console.log(JSON.stringify({
  status: 'PASS',
  suite: 't02-embedding-public-unit',
  packageNameImport: packageNameImported ? 'verified' : 'not-installed',
  checks: ['exports-boundary', 'package-manifest', 'explicit-paths', 'disabled-zero-worker']
}));

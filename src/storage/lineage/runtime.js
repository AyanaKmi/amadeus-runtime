// L4 public port replacing private src/storage/lineage/runtime.js.
// Lineage database is intentionally absent in the isolated public runtime;
// callers degrade exactly as they do when lineage is unavailable.
import { AsyncLocalStorage } from 'node:async_hooks';

const current = new AsyncLocalStorage();

export function runWithDataContext(context, fn) {
  return current.run(context || {}, fn);
}

export function currentDataContext() {
  return current.getStore() || {};
}

export function lineageDb() {
  return null;
}

export function auditOutput() {
  return null;
}

export function configureLineage() { return { enabled: false }; }
export function closeLineage() { return { ok: true }; }
export function lineageStatus() { return { enabled: false, backend: 'none' }; }
export function lineageEnabled() { return false; }
export function isLineageDb() { return false; }
export function audit() { return null; }
export async function auditAsync() { return null; }
export function auditInTx() { return null; }
export function auditRead(input, options = {}) { return audit(input, options); }
export function auditUse(input, options = {}) { return audit(input, options); }
export function auditDerive(input, options = {}) { return audit(input, options); }
export function auditStore(input, options = {}) { return audit(input, options); }
export function auditUpdate(input, options = {}) { return audit(input, options); }
export function auditDelete(input, options = {}) { return audit(input, options); }
export function auditFail(input, options = {}) { return audit(input, options); }
export function lineageRuntimeStatus() { return { enabled: false }; }
export function lineageHealth() { return { ok: true, backend: 'none' }; }

// Run / Invocation Context identity helper (Phase 02 Batch 04-R / 04.5 / MA-12-04).
//
// A Run has one stable root Context object. Tool invocation guards create a
// lightweight Proxy view per call so `runSignal` and call-scoped control
// functions can be isolated without copying or mutating the shared Context.
// Run-scoped state (WeakMap keyed by Context) must resolve the stable root via
// runContextOf(ctx) before reading or writing, otherwise state splits across
// invocation views.
//
// Property-operation contract for invocation views:
//   · Ordinary keys pass through to the root for get/set/has/delete/define.
//     Enumeration and serialization stay identical to the root (no ownKeys or
//     getOwnPropertyDescriptor trap, no hidden fields).
//   · `runSignal` (from the independent `signal` argument) plus an explicit
//     allowlist of call-scoped overlays (`abort`, `cancel`, `finish` functions
//     and a safe-slug `invocationId` string) are read-only virtual overlays on
//     the view: reads return the call-local value and set/delete/define are
//     suppressed without touching the root, so views and Runs stay isolated.
//   · Security boundary: only the fixed allowlist above may be overlaid. All
//     other overlay keys (trusted Run identity such as runId/sessionId/chatKey,
//     permission/trust/effect/status facts, unknown keys, and `runSignal`
//     passed through overlays) are ignored rather than merged. Overlay values
//     with the wrong type (non-function controls, non-slug invocationId,
//     accessor properties) are ignored. There is no deny list.
//   · The overlay still obeys JS Proxy invariants. A trap never reports success
//     when the root's property invariants forbid it: configurable properties
//     and extensible roots allow reporting a suppressed no-op; a
//     non-configurable/non-writable overlay (e.g. a frozen root) cannot be
//     shadowed on read (Proxy [[Get]] must return the target's actual value),
//     so `get` returns the root value instead of throwing, while writes,
//     deletes and incompatible defines return false (normal strict-mode
//     TypeError at the call site) and never mutate the root.
//   · Nested views resolve their stable Run root through runContextOf(target);
//     overlays are view-local and never leak to the root, nested or sibling
//     views. No signal, no runSignal and no valid overlay keeps the original
//     object (legacy direct calls).
//
// No business dependencies, no public fields on Context, no strong references:
// the view -> root mapping is a WeakMap and disappears with the view.
const invocationRoots = new WeakMap();
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

// Fixed allowlist: only call-level controls and call-local identity may be
// overlaid. Never extend this to Run identity, permissions or business facts.
const CALL_CONTROL_KEYS = ['abort', 'cancel', 'finish'];
const INVOCATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function isObjectLike(value) {
  return Boolean(value) && (typeof value === 'object' || typeof value === 'function');
}

function isValidOverlayValue(key, value) {
  if (key === 'invocationId') return typeof value === 'string' && INVOCATION_ID_PATTERN.test(value);
  return CALL_CONTROL_KEYS.includes(key) && typeof value === 'function';
}

function addAllowedOverlays(overlayMap, overlays) {
  if (!overlays || typeof overlays !== 'object') return;
  for (const key of [...CALL_CONTROL_KEYS, 'invocationId']) {
    if (!hasOwn(overlays, key)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(overlays, key);
    // Ignore accessors so overlay collection has no getter side effects.
    if (!descriptor || !hasOwn(descriptor, 'value')) continue;
    if (!isValidOverlayValue(key, descriptor.value)) continue;
    overlayMap.set(key, descriptor.value);
  }
}

function isCompatibleOverlayDescriptor(descriptor, current) {
  if (!descriptor || typeof descriptor !== 'object') return true;
  if (descriptor.configurable === true) return false;
  if (hasOwn(descriptor, 'enumerable') && descriptor.enumerable !== current.enumerable) return false;
  const descriptorHasAccessor = 'get' in descriptor || 'set' in descriptor;
  const descriptorHasData = 'value' in descriptor || 'writable' in descriptor;
  const currentIsAccessor = !('value' in current) && !('writable' in current);
  if (currentIsAccessor) {
    if (descriptorHasData) return false;
    if ('get' in descriptor && descriptor.get !== current.get) return false;
    if ('set' in descriptor && descriptor.set !== current.set) return false;
    return true;
  }
  if (descriptorHasAccessor) return false;
  // A suppressed define cannot actually lock a writable, non-configurable key.
  if (current.writable && descriptor.writable === false) return false;
  if ('value' in descriptor && current.writable === false && !Object.is(descriptor.value, current.value)) return false;
  if ('writable' in descriptor && descriptor.writable === true && current.writable === false) return false;
  return true;
}

/** Resolve any invocation view to its stable Run Context; direct calls pass through. */
export function runContextOf(ctx) {
  if (!isObjectLike(ctx)) return ctx;
  return invocationRoots.get(ctx) ?? ctx;
}

/**
 * Create the per-call Context view: `runSignal` is readable as the call-local
 * combined signal, and optional `overlays` supplies allowlisted call-scoped
 * values (`abort`, `cancel`, `finish` functions and a safe-slug `invocationId`)
 * that shadow same-named root values without mutating the root. Writes,
 * deletes and defines to any overlay never reach the shared Context; all other
 * operations pass through to the underlying Context. Disallowed overlay keys
 * and invalid values are ignored. No signal, no runSignal and no valid overlay:
 * keep the original object (legacy direct calls).
 */
export function createInvocationContext(ctx, signal, overlays = null) {
  const target = isObjectLike(ctx) ? ctx : {};
  const overlayMap = new Map();
  if (signal || 'runSignal' in target) overlayMap.set('runSignal', signal ?? target.runSignal);
  addAllowedOverlays(overlayMap, overlays);
  if (overlayMap.size === 0) return target;
  const root = runContextOf(target);
  const view = new Proxy(target, {
    get(object, key, receiver) {
      if (!overlayMap.has(key)) return Reflect.get(object, key, receiver);
      // Proxy [[Get]] invariants require returning the target's actual value
      // for non-configurable non-writable data (or getterless accessor) props.
      const desc = Reflect.getOwnPropertyDescriptor(object, key);
      if (desc && desc.configurable === false) {
        if ('value' in desc && desc.writable === false) return desc.value;
        if (!('value' in desc) && typeof desc.get !== 'function') return undefined;
      }
      return overlayMap.get(key);
    },
    set(object, key, value) {
      if (!overlayMap.has(key)) return Reflect.set(object, key, value, object);
      const desc = Reflect.getOwnPropertyDescriptor(object, key);
      if (!desc) return Object.isExtensible(object);
      if (desc.configurable === false) {
        if ('value' in desc) return desc.writable === true;
        return typeof desc.set === 'function';
      }
      return true;
    },
    has(object, key) {
      return overlayMap.has(key) || Reflect.has(object, key);
    },
    deleteProperty(object, key) {
      if (!overlayMap.has(key)) return Reflect.deleteProperty(object, key);
      const desc = Reflect.getOwnPropertyDescriptor(object, key);
      if (desc && (!desc.configurable || !Object.isExtensible(object))) return false;
      return true;
    },
    defineProperty(object, key, descriptor) {
      if (!overlayMap.has(key)) return Reflect.defineProperty(object, key, descriptor);
      const desc = Reflect.getOwnPropertyDescriptor(object, key);
      if (!desc) return Object.isExtensible(object) && descriptor?.configurable !== false;
      if (desc.configurable) return descriptor?.configurable !== false;
      return isCompatibleOverlayDescriptor(descriptor, desc);
    }
  });
  invocationRoots.set(view, root);
  return view;
}

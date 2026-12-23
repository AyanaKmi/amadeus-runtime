import { awaitWithSignal } from '../../runtime/abort.js';

/** Stop waiting on a read or model request. The operation still receives the same signal. */
export async function waitForRun(operation, signal) {
  if (!signal) return operation();
  return awaitWithSignal(() => Promise.resolve().then(() => {
    signal.throwIfAborted();
    return operation();
  }), signal);
}

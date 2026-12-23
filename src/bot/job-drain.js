import { awaitWithSignal, withDeadline } from '../runtime/abort.js';

export async function waitForJobDrain(drain) {
  const deadline = withDeadline({ timeoutMs: 2000, reason: new Error('job drain timeout'), unref: true });
  try {
    await awaitWithSignal(drain, deadline.signal);
  } catch (error) {
    if (!deadline.timedOut()) throw error;
  } finally {
    deadline.cleanup();
  }
}

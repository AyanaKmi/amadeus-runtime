// Pure Codex native turn status mapping. Only explicit native terminal
// statuses become local task terminals; unknown/other values return null and
// must never be guessed into a terminal state.
const NATIVE_STATUS = Object.freeze({
  completed: 'completed',
  failed: 'failed',
  interrupted: 'cancelled',
});

export function isNativeTurnTerminal(value) {
  return typeof value === 'string' && Object.hasOwn(NATIVE_STATUS, value);
}

export function mapTurnStatus(value) {
  if (!isNativeTurnTerminal(value)) return null;
  return { status: NATIVE_STATUS[value] };
}

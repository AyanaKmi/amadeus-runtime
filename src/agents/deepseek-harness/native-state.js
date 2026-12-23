// Pure DSH ACP stopReason -> local task status mapping. Source-specific
// reason and error codes are preserved; unknown stop reasons stay explicit
// failures with UNKNOWN_STOP_REASON rather than being collapsed.
export function mapStopReason(value) {
  switch (value) {
    case 'end_turn': return { status: 'completed', reason: 'completed' };
    case 'max_tokens': return { status: 'failed', reason: 'max-tokens', errorCode: 'MAX_TOKENS' };
    case 'max_turn_requests': return { status: 'failed', reason: 'max-turn-requests', errorCode: 'MAX_TURN_REQUESTS' };
    case 'refusal': return { status: 'failed', reason: 'refusal', errorCode: 'REFUSAL' };
    case 'cancelled': return { status: 'cancelled', reason: 'aborted' };
    default: return { status: 'failed', reason: 'unknown', errorCode: 'UNKNOWN_STOP_REASON' };
  }
}

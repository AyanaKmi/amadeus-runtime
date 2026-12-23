// L2 port for managed chat configuration. The private implementation reads the
// private config storage and sidecar receipts; this migrated subset keeps the
// original LLM call contract but does not activate managed bindings.
export async function resolveManagedChatConfiguration() {
  return Object.assign(Error('MANAGED_CHAT_UNAVAILABLE'), { code: 'MANAGED_CHAT_UNAVAILABLE' });
}

// L3 minimal gate port extracted from private src/bot/chat/vision-execution-bridge.js.
// Vision execution/model calls are out of scope for MIG-02 offline validation; the
// two config gates keep the original decision semantics so runAgent takes the
// ordinary text loop when vision is not explicitly enabled.
export function visionExecutionChatEnabled(cfg) {
  const invocation = cfg?.vision?.invocation ?? {};
  return invocation.enabled === true && invocation.chatPath === true;
}

export function gameImageChatEnabled(cfg, chatKey) {
  const invocation = cfg?.vision?.invocation;
  if (invocation?.enabled !== true) return false;
  const keys = invocation.gameImageChatKeys;
  if (keys === undefined || (Array.isArray(keys) && !keys.length)) return invocation.chatPath === true;
  return Array.isArray(keys) && typeof chatKey === 'string' && keys.includes(chatKey);
}

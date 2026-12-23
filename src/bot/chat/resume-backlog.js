// L3 extracted from private src/bot/chat/orchestrator.js#drainBacklogAfterResume.
// Channel/runtime-free scheduler helper: on resume with skipBacklog=false the
// orchestrator schedules wakes for chats with unread messages; when
// skipBacklog=true the caller must not invoke this function.
export function drainBacklogAfterResume({ store, scheduleWake } = {}) {
  const keys = typeof store?.listChatKeysWithUnread === 'function'
    ? store.listChatKeysWithUnread()
    : store.listChats().filter((chatKey) => store.unreadCount(chatKey) > 0);
  for (const chatKey of keys) scheduleWake(chatKey, 0);
  return keys;
}

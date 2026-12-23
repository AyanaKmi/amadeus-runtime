// Synthetic unread-log fixture for the wake-scan pagination benchmark.
//
// No production data, no storage, no network, no timers. The log is an
// in-memory ordered message list; ids are strictly increasing local ids and
// entries are never mutated by the scan.
//
// The reader mirrors the ordered-local-id cursor reader used by the runtime:
// it binary-searches past the last id <= afterId, walks forward until beforeId,
// skips read/self entries, and stops after collecting `limit` unread entries.

export const SYNTHETIC_BASE_TS = 1_700_000_000_000;

export function createSyntheticUnreadLog({ count = 0, baseTs = SYNTHETIC_BASE_TS } = {}) {
  const messages = [];
  for (let id = 1; id <= count; id += 1) {
    messages.push({
      id,
      mid: 100000 + id,
      ts: baseTs + id * 1000,
      senderId: `member-${id % 9}`,
      senderName: `member-${id % 9}`,
      text: `synthetic message ${id}`,
      self: false,
      read: false,
    });
  }
  return { chatKey: 'group:synthetic', messages };
}

export function createUnreadReader(log) {
  const stats = {
    calls: 0,
    rowsReturned: 0,
    entriesVisited: 0,
    maxPage: 0,
  };

  function resetStats() {
    stats.calls = 0;
    stats.rowsReturned = 0;
    stats.entriesVisited = 0;
    stats.maxPage = 0;
  }

  const store = {
    /** Read unread entries with local id in (afterId, beforeId], ascending. */
    peekUnreadAfter(chatKey, afterId = 0, limit = 500, beforeId = Infinity) {
      stats.calls += 1;
      const messages = log.messages;
      const after = Number(afterId) || 0;
      const max = Math.max(1, Number(limit) || 500);
      const beforeRaw = beforeId == null ? Infinity : Number(beforeId);
      const before = Number.isFinite(beforeRaw) ? beforeRaw : Infinity;

      let lo = 0;
      let hi = messages.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (Number(messages[mid]?.id) <= after) lo = mid + 1;
        else hi = mid;
      }

      const page = [];
      for (let i = lo; i < messages.length; i += 1) {
        const entry = messages[i];
        if (Number(entry.id) > before) break;
        stats.entriesVisited += 1;
        if (entry.read || entry.self) continue;
        page.push(entry);
        if (page.length >= max) break;
      }
      stats.rowsReturned += page.length;
      if (page.length > stats.maxPage) stats.maxPage = page.length;
      return page;
    },

    /** Compatibility reader used by legacy callers. */
    peekUnread(chatKey, limit = 3) {
      const max = Math.max(1, Number(limit) || 3);
      return log.messages.filter((entry) => !entry.read && !entry.self).slice(0, max);
    },

    /** Current high-water local id, read without walking history. */
    peekMaxLocalId() {
      const last = log.messages[log.messages.length - 1];
      const id = Number(last?.id);
      return Number.isFinite(id) && id > 0 ? id : 0;
    },
  };

  return { store, stats, resetStats };
}

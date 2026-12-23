// L4 public port for the single LocalChannel segment helper used by migrated forward-snapshot.js.
// Keeps plain card rendering only; LocalChannel event/segment ingestion is not migrated.
export function jsonCardToText(data) {
  if (data == null) return '';
  if (typeof data === 'string') return data;
  if (typeof data === 'object') {
    if (typeof data.text === 'string') return data.text;
    if (typeof data.prompt === 'string') return data.prompt;
    try { return JSON.stringify(data); } catch { return ''; }
  }
  return String(data);
}

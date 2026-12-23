// L2 port: sticker catalogue formatting is not migrated; synthetic entries are
// rendered only when supplied by the caller/test.
export function buildStickerContext(entries = [], max = 10) {
  const list = Array.isArray(entries) ? entries.slice(0, Math.max(0, Number(max) || 0)) : [];
  if (!list.length) return '';
  return list.map((entry, index) => `- [sticker ${index + 1}] ${String(entry?.name ?? entry?.id ?? 'unknown')}`).join('\n');
}

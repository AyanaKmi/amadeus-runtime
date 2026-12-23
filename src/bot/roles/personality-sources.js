// Read only through the same scoped library/impression APIs used by ordinary chat.
export function personalitySources({ memory, corpus, allowed }) {
  const impression = (chatKey, locator) => memory.query(chatKey, 'memberImpression').memberImpression.find(x => `${x.userId}:${x.createdAt}:${x.content}` === locator);
  const resolve = async (chatKey, source) => {
    if (!allowed(chatKey)) return null;
    if (source.kind === 'impression') {
      const row = impression(chatKey, source.locator); return row ? { ...source, text: `暂定印象（不是已确认事实）：${row.target}：${row.content}` } : null;
    }
    if (source.kind === 'corpus') {
      try { const row = corpus.read({ chatKey, itemId: source.locator, maxChars: 1000 }).item; return { ...source, text: `${row.title || ''}\n${row.body}`, revision: row.revision }; } catch { return null; }
    }
    return null;
  };
  return {
    resolve,
    async collect(chatKey, query) {
      if (!allowed(chatKey)) return [];
      const rows = memory.query(chatKey, 'memberImpression').memberImpression.slice(0, 8).map(row => ({ kind: 'impression', locator: `${row.userId}:${row.createdAt}:${row.content}`, text: `暂定印象（不是已确认事实）：${row.target}：${row.content}` }));
      if (corpus.ready && query) {
        const result = await corpus.search({ chatKey, query: query.slice(0, 500), topK: 3 });
        for (const card of result.results || []) { const source = await resolve(chatKey, { kind: 'corpus', locator: card.itemId }); if (source) rows.push(source); }
      }
      return rows;
    }
  };
}

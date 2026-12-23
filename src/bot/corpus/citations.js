// Internal evidence references stay in tool/run records. QQ receives readable labels.
import { runContextOf } from '../../runtime/context-identity.js';
import { citationLabel } from '../../capabilities/rag/citation-label.js';
export { citationLabel };
const evidenceByRun = new WeakMap();

export function rememberCorpusEvidence(ctx, cards) {
  const root = runContextOf(ctx);
  let references = evidenceByRun.get(root);
  if (!references) { references = new Map(); evidenceByRun.set(root, references); }
  for (const card of cards) if (card?.cite && card.itemId && card.revision) references.set(card.cite, card);
}

export function taskCorpusReferences(ctx, markers) {
  const evidence = evidenceByRun.get(runContextOf(ctx));
  const references = [];
  for (const marker of [...new Set(markers ?? [])].slice(0, 4)) {
    const card = evidence?.get(marker) ?? evidence?.get(`[${marker}]`);
    if (!card) throw new Error('任务资料引用需要本轮已核验的资料标记。');
    const reference = { itemId: card.itemId, revision: card.revision };
    if (!taskCorpusReferenceVisible(ctx, reference)) throw new Error('任务资料引用已失效。');
    references.push(reference);
  }
  return references;
}

export function taskCorpusReferenceVisible(ctx, reference) {
  try {
    const current = ctx.corpus?.read({ chatKey: ctx.chatKey, itemId: reference.itemId, maxChars: 1 });
    return current?.item.revision === reference.revision;
  } catch { return false; }
}

export function assertPersonalReferences(ctx, targetChatKey = ctx.chatKey) {
  const references = evidenceByRun.get(runContextOf(ctx)) ?? new Map();
  // Also guard paraphrases: a revoked personal source must not be sent without a cite marker.
  for (const card of references.values()) {
    if (!/^ps_/.test(card.itemId)) continue;
    const current = ctx.corpus?.read({ chatKey: targetChatKey, itemId: card.itemId, maxChars: 1 });
    if (!current || current.item.revision !== card.revision) throw new Error('私人资料授权或版本已变化，请重新检索后回复');
  }
}

export function renderCorpusMessages(ctx, messages, targetChatKey = ctx.chatKey, { plainText = false, literalIndices } = {}) {
  const references = evidenceByRun.get(runContextOf(ctx)) ?? new Map();
  assertPersonalReferences(ctx, targetChatKey);
  const seen = new Set();
  return messages.map((message, index) => {
    const rendered = String(message).replace(
      /[\[【]?(?:ki_[a-z2-7]{10}|ps_[a-f0-9]{32})@[1-9]\d*[\]】]?|【来源：[^\n】]*｜信息录入时间：[^\n】]*】/g,
      (marker) => {
        const key = marker.startsWith('【来源：') ? null : `[${marker.replace(/^[\[【]|[\]】]$/g, '')}]`;
        const card = key ? references.get(key) : [...references.values()].find((entry) => entry.displayCitation === marker);
        if (!card) throw new Error('引用未经本轮检索核验，请重新检索后引用结果，不要自行填写引用编号或录入时间');
        const current = ctx.corpus?.read({ chatKey: targetChatKey, itemId: card.itemId, maxChars: 1 });
        if (!current || current.item.revision !== card.revision) throw new Error('引用资料已失效，请重新检索后再发送');
        const label = current.item.displayCitation;
        const sourceKey = `${card.source?.docId ?? card.itemId}@${card.revision}`;
        if (seen.has(sourceKey)) return '';
        seen.add(sourceKey);
        return label;
      }
    );
    if (plainText || literalIndices?.includes(index)) return rendered;
    return rendered.replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, '\n\n').trim();
  }).filter(Boolean);
}

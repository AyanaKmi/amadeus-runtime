import { randomUUID } from 'node:crypto';
import { SUBJECT, CONTEXTS, cleanText, hash, invalid } from './schema.js';

// Treat model output as a proposal. Every quote must belong to a supplied utterance.
export function validateSynthesis(result, materials) {
  if (!result || !Array.isArray(result.episodes) || !Array.isArray(result.insights)
    || result.episodes.length > 20 || result.insights.length > 10) throw invalid('invalid-synthesis');
  const source = new Map(materials.map(m => [m.id, m])), episodes = [], keys = new Set();
  for (const item of result.episodes) {
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(item.key || '') || keys.has(item.key) || !SUBJECT.test(item.subjectId || '')
      || !Array.isArray(item.evidence) || !item.evidence.length || item.evidence.length > 10) throw invalid('invalid-episode');
    keys.add(item.key);
    const evidence = item.evidence.map(e => {
      const m = source.get(e.materialId);
      if (!m || m.subjectId !== item.subjectId || typeof e.quote !== 'string' || e.quote.length < 2
        || e.quote.length > 500 || !m.text.includes(e.quote)) throw invalid('invalid-evidence');
      return { materialId: m.id, quote: e.quote };
    });
    episodes.push({ key: item.key, id: randomUUID(), subjectId: item.subjectId, summary: cleanText(item.summary, 500), evidence });
  }
  const insights = result.insights.map(item => {
    const specificity = item.specificity;    if (!SUBJECT.test(item.subjectId || '') || !Array.isArray(item.episodeKeys) || !item.episodeKeys.length
      || item.episodeKeys.length > 10 || !Array.isArray(item.contexts) || !item.contexts.length
      || item.contexts.some(x => !CONTEXTS.includes(x))
      || typeof item.topic !== 'string' || !item.topic.trim() || item.topic.length > 40
      || !['broad', 'medium', 'specific'].includes(specificity)
      || !Array.isArray(item.examples) || item.examples.length > 8) throw invalid('invalid-insight');
    const refs = [...new Set(item.episodeKeys)].map(k => episodes.find(e => e.key === k && e.subjectId === item.subjectId));
    if (refs.some(e => !e)) throw invalid('invalid-insight-evidence');
    if (specificity === 'broad' && refs.length < 2) throw invalid('insufficient-broad-evidence');
    const examples = item.examples.map(example => {
      const label = typeof example === 'string' ? example : example?.label;
      const keys = Array.isArray(example?.episodeKeys) ? example.episodeKeys : [];
      if (typeof label !== 'string' || !label.trim() || label.length > 120 || keys.length > 10) throw invalid('invalid-insight-example');
      const exampleRefs = keys.map(k => episodes.find(e => e.key === k && e.subjectId === item.subjectId));
      if (exampleRefs.some(e => !e)) throw invalid('invalid-insight-example');
      return { label: cleanText(label, 120), evidenceIds: exampleRefs.map(e => e.id) };
    });
    const action = item.action || 'create';
    if (!['create', 'support', 'contest'].includes(action)) throw invalid('invalid-insight-action');
    return { topic: cleanText(item.topic, 40), claim: cleanText(item.claim, 500), specificity,
      examples, subjectId: item.subjectId, contexts: [...new Set(item.contexts)],
      evidenceIds: refs.map(e => e.id), action, targetId: item.targetId, expectedVersion: item.expectedVersion,
      fingerprint: hash(`${item.subjectId}:${[...new Set(item.contexts)].sort().join(',')}:${specificity}:${cleanText(item.claim, 500)}`) };
  });
  // 建议是附属产物：引用不合法的单条建议直接丢弃，不让它整批作废一次昂贵的分析。
  // 认识与经历仍严格校验（无效即整批拒绝）。
  const suggestions = Array.isArray(result.suggestions) ? result.suggestions.slice(0, 6).flatMap(item => {
    const kind = item?.kind;
    if (!['userInfo', 'knowledge'].includes(kind)) return [];
    const title = cleanText(item.title, 120), text = cleanText(item.text, 800);
    const materialIds = Array.isArray(item.materialIds) ? [...new Set(item.materialIds)] : [];
    if (!title || !text || !materialIds.length || materialIds.length > 6 || materialIds.some(mid => !source.has(mid))) return [];
    return [{ kind, title, text, materialIds }];
  }) : [];
  return { episodes, insights, suggestions };
}

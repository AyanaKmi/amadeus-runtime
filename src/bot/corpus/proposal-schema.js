// Optional schema-v1 extension. Only the pure browser-safe lexical base is
// imported (it has no dependencies), so state validation stays acyclic.
import { parseChatKey } from '../../../shared/identity-lexical.js';
export const MAX_PROPOSALS = 200;
export const MAX_PENDING_PROPOSALS = 50;
export const MAX_PROPOSAL_CHARS = 20000;

export function validateProposal(p) {
  const errors = [];
  const require = (condition, field) => { if (!condition) errors.push({ field: `proposals.${field}`, code: 'INVALID_PROPOSAL' }); };
  const time = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));
  require(p && /^cp_[a-z0-9]{20}$/.test(p.proposalId ?? ''), 'proposalId');
  if (!p) return { ok: false, errors };
  require(['new', 'update'].includes(p.mode), 'mode');
  require(['pending', 'approved', 'rejected'].includes(p.status), 'status');
  require(/^tp_[a-z2-7]{10}$/.test(p.topicId ?? ''), 'topicId');
  const parsedChat = parseChatKey(p.chatKey);
  require(parsedChat.ok && parsedChat.shape === 'qq', 'chatKey');
  require(typeof p.title === 'string' && p.title.trim().length > 0 && p.title.length <= 200, 'title');
  require(typeof p.text === 'string' && p.text.trim().length > 0 && p.text.length <= MAX_PROPOSAL_CHARS, 'text');
  require(typeof p.sourceUrl === 'string' && /^https?:\/\//.test(p.sourceUrl) && p.sourceUrl.length <= 2048, 'sourceUrl');
  require(typeof p.sourceHost === 'string' && p.sourceHost.length <= 253, 'sourceHost');
  require(/^[a-f0-9]{64}$/.test(p.sourceHash ?? ''), 'sourceHash');
  require(/^[a-f0-9]{64}$/.test(p.contentHash ?? ''), 'contentHash');
  require(typeof p.sourceExcerpt === 'string' && p.sourceExcerpt.length <= 1000, 'sourceExcerpt');
  require(time(p.fetchedAt) && time(p.submittedAt), 'time');
  require(p.publishedAt === null || time(p.publishedAt), 'publishedAt');
  if (p.mode === 'update') {
    require(/^doc_[a-z2-7]{10}$/.test(p.targetDocId ?? ''), 'targetDocId');
    require(Number.isInteger(p.baseRevision) && p.baseRevision > 0, 'baseRevision');
  }
  if (p.status !== 'pending') require(time(p.reviewedAt) && p.reviewedBy === 'console', 'review');
  if (p.status === 'approved') require(/^doc_[a-z2-7]{10}$/.test(p.result?.docId ?? '') && Number.isInteger(p.result?.revision), 'result');
  return { ok: errors.length === 0, errors };
}

// Time-aware personal notes. Unknown dates stay unknown; ageing never means recovery.
import { parseChatKey } from '../../../shared/identity-lexical.js';

const isQqChatKey = value => {
  const parsed = parseChatKey(value);
  return parsed.ok && parsed.shape === 'qq';
};
export const NOTE_CATEGORIES = ['健康近况', '生活近况', '兴趣偏好', '学习工作', '待完成需求'];
const date = value => value === null || (typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value)));
const str = (value, max) => typeof value === 'string' && value.length <= max && !value.includes('\0');
export function validNote(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && ['manual', 'direct_text', 'ai_summary'].includes(value.origin)
    && ['explicit', 'inferred'].includes(value.basis)
    && ['reported', 'resolved', 'superseded'].includes(value.status)
    && date(value.occurredAt) && date(value.validUntil) && date(value.recordedAt) && value.recordedAt !== null
    && Array.isArray(value.tags) && value.tags.length <= 8 && value.tags.every(t => str(t, 40))
    && Array.isArray(value.relatedIds) && value.relatedIds.length <= 8 && value.relatedIds.every(t => /^ps_[a-f0-9]{32}$/.test(t))
    && value.source && isQqChatKey(value.source.chatKey)
    && str(value.source.messageId, 100) && str(value.source.quote, 12000)
    && (value.source.via === undefined || ['console','app'].includes(value.source.via))
    && (value.validUntil === null || value.occurredAt === null || Date.parse(value.validUntil) >= Date.parse(value.occurredAt));
}
export function makeNote(input = {}, { chatKey, messageId = '', quote = '', now, origin = 'manual', via = 'app' }) {
  const note = { origin, basis: input.basis ?? 'explicit', status: input.status ?? 'reported',
    occurredAt: input.occurredAt ?? null, validUntil: input.validUntil ?? null,
    recordedAt: new Date(now).toISOString(), tags: input.tags ?? [], relatedIds: input.relatedIds ?? [],
    source: { chatKey, messageId: String(messageId ?? ''), quote, via } };
  if (!validNote(note)) throw Object.assign(Error('资料的时间、来源或标签不合法'), { code: 'INVALID_ARGUMENT', status: 400 });
  return note;
}
export function noteContext(note, now) {
  if (!note) return { status: 'unknown', occurredAt: null, validUntil: null, warning: '旧资料未记录发生时间，当前状态未知' };
  return { ...note, ageHours: note.occurredAt ? Math.max(0, Math.floor((now - Date.parse(note.occurredAt)) / 3600000)) : null,
    freshness: note.validUntil && Date.parse(note.validUntil) <= now ? 'past_expected_window' : 'not_established',
    warning: '本人陈述和模型推测均须结合时间及后续消息核对；超过预计有效期不表示已恢复或需求已完成' };
}

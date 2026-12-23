import { deliveryStateFromVisualPayload, isConfirmedDeliveryPartStatus } from '../../capabilities/delivery/states.js';
import { getAssetRegistry, trustedAssetSessionContext } from './asset-registry.js';
import { readVisualReceipt, readSentVisualReceipt } from './delivery-kernel.js';

function parsePayload(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string') return null;
  try { return JSON.parse(value); } catch { return null; }
}

function visualRecords(session) {
  const records = [];
  for (const message of session?.messages || []) {
    const call = message.toolCall;
    if (!call || call.isError) continue;
    const payload = call.visualRecord ?? parsePayload(call.result);
    if (!payload) continue;
    const args = call.args && typeof call.args === 'object' ? call.args : {};
    if (call.name === 'render_visual' && payload.visualId) {
      records.push({ visualId: payload.visualId, title: payload.title ?? args.title ?? '',
        format: payload.format ?? args.format ?? '', pages: payload.pages ?? null,
        availableFiles: Array.isArray(payload.availableFiles) ? payload.availableFiles : [],
        // 源码只留在会话记录里，按请求返回；不随默认历史注入上下文。
        source: typeof args.source === 'string' ? args.source : null,
        metrics: payload.metrics ?? null, layout: payload.layout ?? null, deliveries: [] });
    } else if (call.name === 'send_visual' && args.visualId) {
      let record = records.find(item => item.visualId === args.visualId);
      if (!record && payload.summary?.pages) {
        record = { visualId: args.visualId, title: payload.summary.title, pages: payload.summary.pages, deliveries: [] };
        records.push(record);
      }
      if (record) record.deliveries.push({ summary: payload.summary ?? null, allConfirmed: payload.allConfirmed === true,
        pending: Array.isArray(payload.pending) ? payload.pending : null,
        results: Array.isArray(payload.results) ? payload.results : [] });
    }
  }
  return records;
}

export function getPendingVisualDeliveries(session) {
  return visualRecords(session).flatMap(record => {
    const latest = record.deliveries.at(-1);
    if (deliveryStateFromVisualPayload(latest) === 'sent') return [];
    const parts = (latest?.pending?.map(part => ({ ...part })) ?? Array.from({ length: record.pages || 0 }, (_, index) => {
      const part = `png:${index}`;
      const status = latest?.results?.find(result => result.part === part)?.status ?? 'not_sent';
      return { part, status };
    })).filter(item => !isConfirmedDeliveryPartStatus(item.status));
    if (parts.length) return [{ visualId: record.visualId, title: record.title, parts }];
    // A delivery record whose explicit results confirm every part has no
    // pending remainder; do not invent a phantom delivery-incomplete entry.
    // Render-only records without delivery evidence stay conservatively pending.
    const latestResults = Array.isArray(latest?.results) ? latest.results : null;
    const explicitAllConfirmed = Boolean(latest) && Array.isArray(latest.pending) && latest.pending.length === 0
      && latestResults && latestResults.length > 0
      && latestResults.every(item => isConfirmedDeliveryPartStatus(item?.status));
    return explicitAllConfirmed ? [] : [{ visualId: record.visualId, title: record.title, parts }];
  });
}

export function readVisualHistory(ctx, args = {}) {
  const registry = ctx.sessions;
  const includeSource = args.includeSource === true;
  const currentRecords = visualRecords(ctx.session);
  if (!args.sessionId && currentRecords.length) {
    const record = args.visualId ? currentRecords.find(item => item.visualId === args.visualId) : currentRecords.at(-1);
    if (record) return historyResult(ctx, ctx.session, record, args.verifyDelivery, includeSource);
  }
  if (!registry?.listSummaries || !registry?.get) {
    return { found: false, reason: 'history-unavailable', message: '当前运行没有可读的会话历史服务，不能读取上一轮图表指标。' };
  }
  const read = summary => {
    const data = registry.get(summary.id);
    if (!data || data.chatKey !== ctx.chatKey) return { error: 'not-found' };
    if (data.compacted === true || !Array.isArray(data.messages)) return { error: 'unreadable' };
    const records = visualRecords(data);
    if (!records.length) return { error: 'not-found' };
    const record = args.visualId ? records.find(item => item.visualId === args.visualId) : records.at(-1);
    if (!record) return { error: 'not-found' };
    return { data, record };
  };
  if (args.sessionId) {
    const summary = registry.listSummaries(100).find(item => item.id === args.sessionId);
    if (!summary) return { found: false, reason: 'history-unreadable', message: '指定的会话不存在或没有可读记录。' };
    const result = read(summary);
    if (result.error === 'not-found') return { found: false, reason: 'visual-not-found', message: '指定会话里没有可读取的图表记录。' };
    if (result.error) return { found: false, reason: 'history-unreadable', message: '指定会话的图表记录不可读取。' };
    return historyResult(ctx, result.data, result.record, args.verifyDelivery, includeSource);
  }
  const summaries = registry.listSummaries(100)
    .filter(item => item.chatKey === ctx.chatKey && item.id !== ctx.session?.id);
  for (const summary of summaries.slice(0, 50)) {
    const result = read(summary);
    if (result.error) continue;
    return historyResult(ctx, result.data, result.record, args.verifyDelivery, includeSource);
  }
  return { found: false, reason: args.visualId ? 'visual-not-found' : 'no-history',
    message: args.visualId ? '当前聊天找不到这个图表记录。' : '当前聊天没有可读取的图表历史；本轮不要重新生成替代图。' };
}

const SOURCE_LIMIT = 2000;

function historyResult(ctx, session, record, verifyDelivery = false, includeSource = false) {
  const confirmed = deliveryStateFromVisualPayload(record.deliveries.at(-1)) === 'sent';
  const rawSource = typeof record.source === 'string' ? record.source : '';
  return structuredClone({ found: true, chatKey: session.chatKey, sessionId: session.id, status: session.status,
    startedAt: session.startedAt ?? null, endedAt: session.endedAt ?? null,
    visualId: record.visualId, title: record.title, format: record.format, pages: record.pages,
    availableFiles: record.availableFiles,
    generation: { metrics: record.metrics, layout: record.layout,
      metricsNote: record.metrics ? null : '该历史记录没有保存生成 metrics',
      layoutNote: record.layout ? null : '该历史记录没有保存布局检查' },
    deliveries: record.deliveries,
    deliveryStatus: !record.deliveries.length ? 'not-sent' : confirmed ? 'confirmed' : 'partial-or-unknown',
    confirmed,
    ...(includeSource ? { source: rawSource ? {
      format: record.format || null, chars: rawSource.length, limit: SOURCE_LIMIT,
      truncated: rawSource.length > SOURCE_LIMIT,
      text: rawSource.length > SOURCE_LIMIT ? rawSource.slice(0, SOURCE_LIMIT) : rawSource
    } : null } : {}),
    ...(verifyDelivery ? { pageEvidence: inspectVisualPages(ctx, record) } : {}) });
}

function inspectPageAsset(ctx, item) {
  const proof = { status: item.status, messageId: item.messageId };
  try {
    const asset = getAssetRegistry().readAsset(item.assetId, trustedAssetSessionContext(ctx), { verifyContent: true, touch: false });
    const blank = asset.metadata?.blank;
    return { ...proof, image: blank === true ? 'blank' : blank === false ? 'nonblank' : 'unverified' };
  } catch {
    return { ...proof, image: 'unreadable' };
  }
}

export function inspectSentVisualPage(ctx, messageId) {
  const item = readSentVisualReceipt(ctx.chatKey, messageId);
  return item ? { visualRef: item.logicalRef, ...inspectPageAsset(ctx, item) } : null;
}

function inspectVisualPages(ctx, record) {
  const latest = new Map(record.deliveries.flatMap(delivery => delivery.results).map(result => [result.part, result]));
  return Array.from({ length: record.pages }, (_, index) => {
    const part = `png:${index}`;
    const result = latest.get(part);
    const item = result?.deliveryItemId
      ? readVisualReceipt(ctx.chatKey, record.visualId + ":" + part, result.deliveryItemId) : null;
    if (!item) {
      return { part, status: result?.status ?? 'not_sent', image: 'unverified' };
    }
    return { part, ...inspectPageAsset(ctx, item) };
  });
}

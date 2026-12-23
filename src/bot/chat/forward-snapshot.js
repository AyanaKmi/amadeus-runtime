// 合并转发快照：把 ExternalProtocol get_forward_msg 的节点规范化为可长期保存的结构。
//
// 原则（FINAL SPEC v1.0）：
// - 快照是事实，预览是投影；快照里不保存 LocalChannel UID。
// - 参与者在单条转发内用 speakerRef 标识；同一 UID 同一 ref，不同 UID 即使同名也不合并。
// - 隐私过滤（shouldHide）在规范化阶段执行，被屏蔽节点只计数、不写入快照。
// - 身份判定只做 UID 相等，UID 不可信时返回 unknown，不按昵称猜。
//
// 纯函数模块：不读配置、不访问数据库、不发网络请求。

import { jsonCardToText } from '../../local-channel/message-segments.js';

export const FORWARD_SNAPSHOT_SCHEMA_VERSION = 2;
export const DEFAULT_UNTRUSTED_UIDS = Object.freeze([]);
export const FORWARD_SNAPSHOT_LIMITS = Object.freeze({
  maxNodes: 500,
  maxBytes: 2 * 1024 * 1024,
});

const READABLE_TEXT_TYPES = new Set(['text', 'card']);
const UNSUPPORTED_TYPES = new Set(['voice', 'file', 'forward', 'unknown']);

function toUid(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

export function isTrustedForwardUid(value, untrustedUids = DEFAULT_UNTRUSTED_UIDS) {
  const uid = toUid(value);
  if (uid == null) return false;
  const blocked = new Set((untrustedUids ?? DEFAULT_UNTRUSTED_UIDS).map(String));
  return !blocked.has(String(uid));
}

function stripCq(value) {
  return String(value ?? '').replace(/\[CQ:[^\]]*\]/g, '');
}

/** 节点原始正文（用于隐私匹配）：字符串剥 CQ，数组取 text 段。 */
export function nodePlainText(message) {
  if (typeof message === 'string') return stripCq(message);
  if (!Array.isArray(message)) return '';
  return message.filter((seg) => seg?.type === 'text').map((seg) => String(seg.data?.text ?? '')).join('');
}

function normalizeContent(message) {
  if (typeof message === 'string') return [{ type: 'text', text: stripCq(message) }];
  if (!Array.isArray(message)) return [];
  const out = [];
  for (const seg of message) {
    const data = seg?.data ?? {};
    switch (seg?.type) {
      case 'text': out.push({ type: 'text', text: String(data.text ?? '') }); break;
      // 不保存 @ 目标 LocalChannel：只保留“这里 @ 了人”的语义
      case 'at': out.push({ type: 'at' }); break;
      case 'image': out.push({ type: 'image' }); break;
      case 'record': out.push({ type: 'voice' }); break;
      case 'video': out.push({ type: 'video' }); break;
      case 'file': out.push({ type: 'file', name: String(data.name ?? '') }); break;
      case 'face': out.push({ type: 'face', id: String(data.id ?? '') }); break;
      case 'reply': out.push({ type: 'reply' }); break;
      case 'forward': out.push({ type: 'forward' }); break;
      case 'json': {
        const text = jsonCardToText(data.data ?? data.content ?? data);
        out.push(text ? { type: 'card', text } : { type: 'card' });
        break;
      }
      case 'xml': out.push({ type: 'card' }); break;
      case 'markdown': out.push({ type: 'text', text: String(data.content ?? '') }); break;
      default: out.push({ type: 'unknown', rawType: String(seg?.type ?? '') });
    }
  }
  return out;
}

function contentText(content = []) {
  return content.map((part) => {
    switch (part?.type) {
      case 'text': return String(part.text ?? '');
      case 'card': return part.text ? String(part.text) : '[卡片消息]';
      case 'at': return '@成员';
      case 'image': return '[图片]';
      case 'video': return '[视频]';
      case 'voice': return '[语音]';
      case 'file': return `[文件${part.name ? ` ${part.name}` : ''}]`;
      case 'face': return `[表情${part.id ?? ''}]`;
      case 'reply': return '[引用消息]';
      case 'forward': return '[合并转发聊天记录]';
      default: return part?.rawType ? `[${part.rawType}]` : '[未知]';
    }
  }).join('');
}

function hasReadableText(content = []) {
  return content.some((part) => READABLE_TEXT_TYPES.has(part?.type) && String(part.text ?? '').trim());
}

function hasUnsupportedContent(content = []) {
  return content.some((part) => UNSUPPORTED_TYPES.has(part?.type));
}

function nodeTimeMs(node) {
  const raw = Number(node?.time);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  // ExternalProtocol 节点时间是秒；项目聊天时间是毫秒。统一成毫秒。
  return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
}

/**
 * 规范化节点并做身份判定。
 *
 * @param {Array} nodes get_forward_msg 返回的 messages 数组
 * @param {object} options
 * @param {string|number|null} options.forwarderUid 外层消息发送者 UID
 * @param {string[]} options.untrustedUids 已知不可信 UID 名单
 * @param {number} options.maxNodes 快照节点上限
 * @param {number} options.maxBytes 快照 JSON 字节上限（未压缩）
 * @param {(uid:number|null, text:string)=>boolean} options.shouldHide 隐私过滤
 */
export function buildForwardSnapshot(nodes, {
  forwarderUid = null,
  untrustedUids = DEFAULT_UNTRUSTED_UIDS,
  maxNodes = FORWARD_SNAPSHOT_LIMITS.maxNodes,
  maxBytes = FORWARD_SNAPSHOT_LIMITS.maxBytes,
  shouldHide = () => false,
} = {}) {
  const source = Array.isArray(nodes) ? nodes : [];
  const sourceNodeTotal = source.length;
  const snapshotNodes = [];
  const refByUid = new Map();
  const participants = new Map();
  let refCounter = 0;
  let excludedNodeCount = 0;
  let readableNodeCount = 0;
  let timeStart = null;
  let timeEnd = null;

  const refFor = (uid, displayName) => {
    if (uid == null) return 'speaker_unknown';
    let ref = refByUid.get(uid);
    if (!ref) {
      refCounter += 1;
      ref = `speaker_${String(refCounter).padStart(2, '0')}`;
      refByUid.set(uid, ref);
    }
    if (!participants.has(ref)) participants.set(ref, { name: displayName, count: 0 });
    return ref;
  };

  for (let i = 0; i < source.length; i++) {
    const node = source[i] ?? {};
    const uid = toUid(node?.sender?.user_id ?? node?.user_id);
    const displayName = String(node?.sender?.card || node?.sender?.nickname || '').trim() || '未知发言人';
    const plain = nodePlainText(node?.message ?? node?.content);
    if (shouldHide(uid, plain)) { excludedNodeCount += 1; continue; }
    if (snapshotNodes.length >= Math.max(1, Number(maxNodes) || FORWARD_SNAPSHOT_LIMITS.maxNodes)) break;

    const content = normalizeContent(node?.message ?? node?.content);
    if (hasReadableText(content)) readableNodeCount += 1;
    const time = nodeTimeMs(node);
    const speakerRef = refFor(uid, displayName);
    if (uid != null) {
      const entry = participants.get(speakerRef);
      if (entry) entry.count += 1;
    } else {
      if (!participants.has('speaker_unknown')) participants.set('speaker_unknown', { name: '未知发言人', count: 0 });
      participants.get('speaker_unknown').count += 1;
    }
    if (time > 0) {
      if (timeStart == null || time < timeStart) timeStart = time;
      if (timeEnd == null || time > timeEnd) timeEnd = time;
    }
    snapshotNodes.push({
      index: i,
      time,
      speakerRef,
      displayName,
      content,
      // 来源消息 ID：Run 级读取排除按它判断转发内部是否包含被排除来源。
      // 旧快照（schemaVersion 1）没有该字段，读取时按“无法证明”处理。
      ...((node?.message_id ?? node?.messageId) != null
        ? { sourceMid: String(node.message_id ?? node.messageId) } : {}),
      uid,                      // 仅用于身份判定，序列化前剔除
      unsupported: hasUnsupportedContent(content),
    });

    // 字节上限按节点边界截断；snapshotNodes 的 JSON 近似值足够做保护。
    if (Buffer.byteLength(JSON.stringify({ schemaVersion: FORWARD_SNAPSHOT_SCHEMA_VERSION, nodes: snapshotNodes }), 'utf8') > maxBytes) {
      snapshotNodes.pop();
      readableNodeCount -= hasReadableText(content) ? 1 : 0;
      const p = participants.get(speakerRef);
      if (p) p.count = Math.max(0, p.count - 1);
      break;
    }
  }

  const snapshotNodeCount = snapshotNodes.length;
  const truncatedNodeCount = Math.max(0, sourceNodeTotal - snapshotNodeCount - excludedNodeCount);
  const unsupported = snapshotNodes.some((node) => node.unsupported);
  const contentComplete = snapshotNodeCount === sourceNodeTotal
    && excludedNodeCount === 0
    && truncatedNodeCount === 0
    && !unsupported;
  const snapshotStatus = snapshotNodeCount === 0 ? 'empty' : (contentComplete ? 'complete' : 'partial');

  const identity = analyzeForwardIdentity(snapshotNodes, {
    forwarderUid,
    untrustedUids,
    excludedNodeCount,
  });

  const snapshot = {
    schemaVersion: FORWARD_SNAPSHOT_SCHEMA_VERSION,
    nodes: snapshotNodes.map(({ unsupported: _unsupported, uid: _uid, ...node }) => node),
  };
  const searchText = snapshotNodes
    .map((node) => `${node.displayName}：${contentText(node.content)}`)
    .join('\n');

  const participantStats = [...participants.entries()]
    .map(([ref, value]) => ({ ref, name: value.name, count: value.count }))
    .sort((a, b) => b.count - a.count || a.ref.localeCompare(b.ref));

  return {
    snapshot,
    snapshotJson: JSON.stringify(snapshot),
    stats: {
      sourceNodeTotal,
      snapshotNodeCount,
      readableNodeCount,
      excludedNodeCount,
      truncatedNodeCount,
      contentComplete,
      snapshotStatus,
    },
    identity,
    participants: participantStats,
    searchText,
    timeStart,
    timeEnd,
  };
}

/**
 * 身份判定：只做 UID 相等。
 * - 转发者 UID 不可信/缺失 → unknown
 * - 任意可见节点 UID 不可信/缺失 → unknown
 * - 全部可信：matched == total → self-all；>0 → self-partial；==0 → self-none
 *   存在被隐私屏蔽的节点时，self-none 降级为 unknown（不能断言“不在记录里”）。
 */
export function analyzeForwardIdentity(snapshotNodes, {
  forwarderUid = null,
  untrustedUids = DEFAULT_UNTRUSTED_UIDS,
  excludedNodeCount = 0,
} = {}) {
  const total = Array.isArray(snapshotNodes) ? snapshotNodes.length : 0;
  if (!total) return { state: 'unknown', matched: 0, checked: 0 };
  const forwarder = toUid(forwarderUid);
  if (!isTrustedForwardUid(forwarder, untrustedUids)) return { state: 'unknown', matched: 0, checked: total };

  let matched = 0;
  for (const node of snapshotNodes) {
    const uid = toUid(node?.uid);
    if (!isTrustedForwardUid(uid, untrustedUids)) return { state: 'unknown', matched: 0, checked: total };
    if (uid === forwarder) matched += 1;
  }
  if (matched === total) return { state: 'self-all', matched, checked: total };
  if (matched > 0) return { state: 'self-partial', matched, checked: total };
  if (excludedNodeCount > 0) return { state: 'unknown', matched: 0, checked: total };
  return { state: 'self-none', matched: 0, checked: total };
}

function renderContent(content = []) {
  return contentText(content);
}

/**
 * 小型完整记录的内联文本（Full Inline 模式）：
 * 逐节点一行「昵称：内容」，超出字符预算时返回 truncated=true，由调用方退回卡片。
 */
export function renderForwardSnapshotInline(snapshot, { maxChars = 2000 } = {}) {
  const nodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
  const lines = [];
  let used = 0;
  let truncated = false;
  for (const node of nodes) {
    const body = renderContent(node?.content).replace(/\s+/g, ' ').trim();
    if (!body) continue;
    const line = `${node.displayName ?? '未知发言人'}：${body}`;
    if (used + line.length > Math.max(200, Number(maxChars) || 2000)) { truncated = true; break; }
    lines.push(line);
    used += line.length + 1;
  }
  return { text: lines.join('\n'), truncated };
}

/**
 * 从快照渲染一页文本（read_forward 本地读取用）。
 * 不访问网络；分页单位是快照数组位置。
 */
export function renderForwardSnapshotPage(snapshot, {
  offset = 0,
  limit = 30,
  maxChars = 6000,
  maxNodeChars = 1000,
  identity = null,
  sourceTotal = null,
  contentComplete = false,
} = {}) {
  const nodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
  const start = Math.max(0, Math.min(nodes.length, Number(offset) || 0));
  const pageLimit = Math.max(1, Math.min(50, Number(limit) || 30));
  const total = Number.isFinite(Number(sourceTotal)) && Number(sourceTotal) >= 0 ? Number(sourceTotal) : nodes.length;

  const identityClause = identity?.state === 'self-all'
    ? ' · 全部为转发者本人发言（UID 匹配）'
    : identity?.state === 'self-partial'
      ? ` · 转发者本人在记录中 ${identity.matched}/${identity.checked}（UID 匹配）`
      : '';
  const completenessClause = contentComplete ? '' : ' · 内容不完整';
  const head = `[合并转发 共${total}条${identityClause}${completenessClause}]`;

  const lines = [];
  let used = 0;
  let nextOffset = null;
  for (let i = start; i < nodes.length; i++) {
    if (lines.length >= pageLimit) { nextOffset = i; break; }
    const node = nodes[i] ?? {};
    let body = renderContent(node.content).replace(/\s+/g, ' ').trim();
    if (!body) body = '[空]';
    body = body.slice(0, Math.max(1, Number(maxNodeChars) || 1000));
    const line = `${node.displayName ?? '未知发言人'}：${body}`;
    if (used + line.length > maxChars && lines.length > 0) { nextOffset = i; break; }
    lines.push(line);
    used += line.length + 1;
  }
  if (nextOffset === null && start + lines.length < nodes.length) nextOffset = start + lines.length;

  const text = lines.length ? `${head}\n${lines.join('\n')}` : head;
  return {
    text,
    offset: start,
    nextOffset,
    total: nodes.length,
    sourceTotal: total,
    shown: lines.length,
    identityState: identity?.state ?? 'unknown',
    complete: Boolean(contentComplete),
  };
}

/**
 * 读取期按 Run 级资格过滤快照节点。
 *
 * 返回 `unverifiable` 时不展开：调用方（read_forward / 内联卡片）无法证明
 * 内容不含被排除来源。旧快照没有 `sourceMid`，在 ID 排除下天然不可验证。
 */
export function filterForwardSnapshotForRead(snapshot, eligibility, chatKey) {
  const nodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
  if (!eligibility) return { snapshot: { ...snapshot, nodes }, withheld: 0, unverifiable: null };
  const kept = [];
  let withheld = 0;
  let unverifiable = null;
  for (const node of nodes) {
    const status = eligibility.forwardNodeStatus(chatKey, node);
    if (status.status === 'visible') { kept.push(node); continue; }
    if (status.status === 'hidden') { withheld += 1; continue; }
    unverifiable ??= { reason: status.reason ?? 'unknown-source' };
  }
  return { snapshot: { ...snapshot, nodes: kept }, withheld, unverifiable };
}

/** 同一套规则用于实时 get_forward_msg 节点（尚未存入快照）。 */
export function filterForwardNodesForRead(nodes, eligibility, chatKey) {
  const source = Array.isArray(nodes) ? nodes : [];
  if (!eligibility) return { nodes: source, withheld: 0, unverifiable: null };
  const kept = [];
  let withheld = 0;
  let unverifiable = null;
  for (const node of source) {
    const status = eligibility.forwardNodeStatus(chatKey, node);
    if (status.status === 'visible') { kept.push(node); continue; }
    if (status.status === 'hidden') { withheld += 1; continue; }
    unverifiable ??= { reason: status.reason ?? 'unknown-source' };
  }
  return { nodes: kept, withheld, unverifiable };
}

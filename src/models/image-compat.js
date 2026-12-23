// 图片兼容降级：供应商拒收 GIF 时，把请求里的 GIF 部件换成首帧 PNG 重试一次。
//
// 背景（2026-11-20）：`resolveGifRoute` 在没配视频模型时把 GIF 当 `image_url` 原样发。
// 有些 OpenAI 兼容网关/模型不接受 `image/gif`，回 400/415/422；此前这一轮直接失败，
// 用户发了动图、Bot 什么都没回。`gifFirstFrameDataUrl` 早就写好但没人调用——现在接在这里。
//
// 边界：
//   · 只处理 `data:image/gif[...]` 部件；http(s) 图片 URL 不动（不替用户下载/转存）；
//   · 只有错误文本确实指向图片/媒体格式时才尝试，避免把"模型名写错"也重试一遍；
//   · 任一 GIF 提取首帧失败就整体放弃（不发出一个注定再失败的请求），保留原始错误；
//   · 同一进程内按「模型端点 + 内容哈希」缓存转换结果，后续轮次预替换，避免每轮撞 400；
//   · 换帧后同步改写模型可见的提交说明（否则模型被告知是 GIF、实际收到 PNG，反馈又错一次）。
import { createHash } from 'node:crypto';
import { gifFirstFrameDataUrl } from '../capabilities/media/gif-to-video.js';
import { cloneJsonBody, collectMessageMediaParts } from './model-request.js';

export { looksLikeImageRejection } from './model-request.js';

export const MAX_COMPAT_GIF_PARTS = 8;
export const MAX_COMPAT_GIF_BYTES = 64 * 1024 * 1024;
export const IMAGE_COMPAT_CACHE_TTL_MS = 30 * 60 * 1000;
export const IMAGE_COMPAT_CACHE_MAX = 64;

const firstFrameCache = new Map();
let defaultConvert = gifFirstFrameDataUrl;

/** 测试用：清空首帧缓存。 */
export function __resetImageCompatCache() {
  firstFrameCache.clear();
}

/** 测试用：替换首帧转换实现（传 null 恢复真实 ffmpeg 路径）。 */
export function __setImageCompatConverter(convert) {
  defaultConvert = typeof convert === 'function' ? convert : gifFirstFrameDataUrl;
}

function sha256(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex');
}

/** 缓存/降级的作用域：同一模型 id 换端点时行为可能不同，因此端点也进 key。 */
export function imageCompatScope(api = {}, model = '') {
  return `${String(api?.baseUrl ?? '')}::${String(model || api?.model || '')}`;
}

export function isGifDataUrl(url) {
  return /^data:image\/gif[;,]/i.test(String(url ?? ''));
}

/** data URL → Buffer；不是合法 base64 返回 null。 */
export function dataUrlToBuffer(url) {
  const raw = String(url ?? '');
  const comma = raw.indexOf(',');
  if (!raw.startsWith('data:') || comma < 0) return null;
  if (!/;base64/i.test(raw.slice(0, comma))) return null;
  try { return Buffer.from(raw.slice(comma + 1), 'base64'); } catch { return null; }
}

/** 找出请求 messages 里的 GIF 部件（只认 data URL，不读 base64 内容）。 */
export function findGifParts(messages = []) {
  const parts = [];
  for (const { messageIndex, partIndex, url } of collectMessageMediaParts(messages, { types: ['image_url'] })) {
    if (!isGifDataUrl(url)) continue;
    parts.push({ messageIndex, partIndex, url, hash: sha256(url) });
  }
  return parts;
}

/**
 * 把「GIF 原图…无法验证 / 不会换首帧」的说明改写成「已改用首帧」。
 * 只作用于我们自己生成的固定措辞；返回 { text, changed }。
 */
export function rewriteGifTextForFirstFrame(value) {
  const raw = String(value ?? '');
  if (!raw.includes('GIF') && !raw.includes('首帧')) return { text: raw, changed: false };
  let text = raw
    .replace(/作为图片部件提交；模型实际能解出几帧无法验证（供应商拒收 GIF 时会改用首帧重试）/g,
      '已改用首帧静态图（供应商拒收 GIF）')
    .replace(/按原图作为图片部件提交；模型实际能解出几帧无法验证（供应商拒收 GIF 时会改用首帧重试）/g,
      '已改用首帧静态图（供应商拒收 GIF）')
    .replace(/模型实际能解出几帧无法验证（供应商拒收 GIF 时会改用首帧重试）/g,
      '已改用首帧静态图（供应商拒收 GIF）')
    // 兼容旧措辞：曾经承诺"不会自动换首帧"，换帧后必须反过来。
    .replace(/模型实际能解出几帧无法验证，本链路不会自动换成首帧/g, '已改用首帧静态图（供应商拒收 GIF）')
    .replace(/本链路不会自动换成首帧/g, '供应商拒收后已改用首帧静态图')
    .replace(/GIF 原图（([^）]*)）/g, 'GIF 首帧（原动图 $1）')
    .replace(/GIF 原图/g, 'GIF 首帧');
  return { text, changed: text !== raw };
}

/** 改写 messages 里所有文本部件（含 tool 消息的纯字符串正文）；返回改写条数。 */
export function rewriteGifTexts(messages = []) {
  let changed = 0;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (typeof message?.content === 'string') {
      const result = rewriteGifTextForFirstFrame(message.content);
      if (result.changed) { message.content = result.text; changed += 1; }
      continue;
    }
    if (!Array.isArray(message?.content)) continue;
    for (const part of message.content) {
      if (part?.type !== 'text' || typeof part.text !== 'string') continue;
      const result = rewriteGifTextForFirstFrame(part.text);
      if (!result.changed) continue;
      part.text = result.text;
      changed += 1;
    }
  }
  return changed;
}

function cacheKey(scope, hash) {
  return `${scope}\u0000${hash}`;
}

function rememberFirstFrame(scope, hash, pngUrl) {
  const now = Date.now();
  firstFrameCache.set(cacheKey(scope, hash), { pngUrl, at: now });
  for (const [key, entry] of firstFrameCache) {
    if (now - entry.at > IMAGE_COMPAT_CACHE_TTL_MS) firstFrameCache.delete(key);
  }
  while (firstFrameCache.size > IMAGE_COMPAT_CACHE_MAX) {
    firstFrameCache.delete(firstFrameCache.keys().next().value);
  }
}

function firstFrameFor(scope, hash) {
  const entry = firstFrameCache.get(cacheKey(scope, hash));
  if (!entry) return null;
  if (Date.now() - entry.at > IMAGE_COMPAT_CACHE_TTL_MS) {
    firstFrameCache.delete(cacheKey(scope, hash));
    return null;
  }
  return entry.pngUrl;
}

/**
 * 同一进程里已经确认过这个模型拒收这张 GIF：下次请求直接预替换，不再撞一次 400。
 *
 * @returns {{body:object, replaced:number, rewritten:number}}
 */
export function preflightImageCompat(body, { scope = '' } = {}) {
  const parts = findGifParts(body?.messages);
  if (!parts.length) return { body, replaced: 0, rewritten: 0 };
  const cached = parts.map(part => ({ ...part, pngUrl: firstFrameFor(scope, part.hash) })).filter(part => part.pngUrl);
  if (!cached.length) return { body, replaced: 0, rewritten: 0 };
  const next = cloneJsonBody(body);
  for (const part of cached) {
    next.messages[part.messageIndex].content[part.partIndex] = { type: 'image_url', image_url: { url: part.pngUrl } };
  }
  const rewritten = rewriteGifTexts(next.messages);
  return { body: next, replaced: cached.length, rewritten };
}

/**
 * 供应商拒收 GIF 后构造一次降级请求：所有 GIF 部件换首帧 PNG + 改写说明。
 *
 * @param {object} body     即将发送的请求体
 * @param {object} options
 * @param {string} [options.scope]     imageCompatScope() 的结果
 * @param {number} [options.status]    触发的 HTTP 状态（写进 reason）
 * @param {Function} [options.convert] 测试注入；默认 gifFirstFrameDataUrl
 * @returns {Promise<{body:object, replaced:number, reason:string}|null>} 不可降级时 null
 */
export async function applyImageCompat(body, { scope = '', status = 0, convert = defaultConvert } = {}) {
  const parts = findGifParts(body?.messages);
  if (!parts.length) return null;
  if (parts.length > MAX_COMPAT_GIF_PARTS) return null;
  const buffers = [];
  let totalBytes = 0;
  for (const part of parts) {
    const buffer = dataUrlToBuffer(part.url);
    if (!buffer || !buffer.length) return null;
    totalBytes += buffer.length;
    if (totalBytes > MAX_COMPAT_GIF_BYTES) return null;
    buffers.push(buffer);
  }
  const next = cloneJsonBody(body);
  let replaced = 0;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    let pngUrl = firstFrameFor(scope, part.hash);
    if (!pngUrl) {
      pngUrl = await convert(buffers[index]).catch(() => null);
      if (!pngUrl) return null;          // 任一帧提取失败：整体放弃，保留原始错误
      rememberFirstFrame(scope, part.hash, pngUrl);
    }
    next.messages[part.messageIndex].content[part.partIndex] = { type: 'image_url', image_url: { url: pngUrl } };
    replaced += 1;
  }
  rewriteGifTexts(next.messages);
  return {
    body: next,
    replaced,
    reason: `供应商拒收 GIF（HTTP ${status || '未知'}），已把 ${replaced} 个 GIF 部件换成首帧静态图后重试`
  };
}

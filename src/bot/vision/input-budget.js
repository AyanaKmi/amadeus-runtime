// 请求级图片/视频部件预算（V1.5）。
//
// 问题：模型一次请求里能塞多少图片部件，此前没有上限。一条消息里的所有图片、
// 多轮工具调用叠加的图片、视频抽帧，都会原样留在 messages 里；Provider 可能 400，
// 成本也会随轮次重复计费。这里只做**请求级**的确定性截断：先到先得、超出部分
// 显式告知模型，不静默丢弃。
//
// 预算口径：image_url + video_url 都算一个媒体部件；`vision.maxImagePartsPerRequest`
// 是 Owner 可配上限（系统不超过 32）。运行时没有配置时用 7（与 V2-A 默认一致）。
export const DEFAULT_MAX_MEDIA_PARTS = 7;
export const HARD_MAX_MEDIA_PARTS = 32;

/** 读取请求级媒体部件上限；非法/缺失回落默认值，绝不返回 0。 */
export function resolveMediaPartLimit(config = {}) {
  const raw = Number(config?.vision?.maxImagePartsPerRequest);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_MAX_MEDIA_PARTS;
  return Math.max(1, Math.min(HARD_MAX_MEDIA_PARTS, Math.trunc(raw)));
}

/** 统计一组 messages 里的媒体部件数（只看类型，不读内容）。 */
export function countMediaParts(messages = []) {
  let count = 0;
  for (const message of Array.isArray(messages) ? messages : []) {
    const content = message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part?.type === 'image_url' || part?.type === 'video_url') count += 1;
    }
  }
  return count;
}

/**
 * 选出本批要保留的部件位置。
 *
 * policy:
 *   prefix   先到先得（其他工具的默认）
 *   uniform  均匀取样（含首尾），用于“一次发来很多张图”的图库场景
 *   auto     本批超过上限 2 倍时才均匀取样，否则前缀
 *
 * @returns {number[]} 0 起的位置数组，升序
 */
export function selectMediaPositions(count, limit, policy = 'prefix') {
  const n = Math.max(0, Math.trunc(Number(count) || 0));
  const keep = Math.max(0, Math.min(n, Math.trunc(Number(limit) || 0)));
  if (keep >= n) return [...Array(n).keys()];
  if (keep <= 0) return [];
  const uniform = policy === 'uniform' || (policy === 'auto' && n > keep * 2);
  if (!uniform || keep === 1) return [...Array(keep).keys()];
  const picked = [];
  for (let k = 0; k < keep; k += 1) picked.push(Math.round((k * (n - 1)) / (keep - 1)));
  return [...new Set(picked)];
}

/**
 * 按剩余预算截断本批新媒体。
 *
 * @param {object} input
 * @param {Array} input.messages     当前请求已有的 messages（含前几轮）
 * @param {Array} input.media        本批工具返回的媒体 parts
 * @param {Array} [input.queued]     本批已排队但尚未并入 messages 的 imageUserMessages
 * @param {number} [input.maxParts]  上限；缺省由调用方解析
 * @param {string} [input.policy]    见 selectMediaPositions
 * @param {number[]} [input.indices] 与 media 一一对应的原始序号（1 起，图库场景）
 * @returns {{media:Array, omitted:number, usedBefore:number, remaining:number, maxParts:number,
 *            positions:number[], keptIndices:number[], omittedIndices:number[]}}
 */
export function applyMediaPartBudget({ messages = [], media = [], queued = [], maxParts = DEFAULT_MAX_MEDIA_PARTS,
  policy = 'prefix', indices = [] } = {}) {
  const limit = Math.max(1, Math.min(HARD_MAX_MEDIA_PARTS, Math.trunc(Number(maxParts) || DEFAULT_MAX_MEDIA_PARTS)));
  const usedBefore = countMediaParts(messages) + countMediaParts(queued);
  const remaining = Math.max(0, limit - usedBefore);
  const all = Array.isArray(media) ? media : [];
  const positions = selectMediaPositions(all.length, remaining, policy);
  const keep = positions.map(position => all[position]);
  const keptIndices = positions.map(position => Number(indices?.[position])).filter(value => Number.isFinite(value) && value > 0);
  const keptSet = new Set(positions);
  const omittedIndices = all.map((_part, position) => position).filter(position => !keptSet.has(position))
    .map(position => Number(indices?.[position])).filter(value => Number.isFinite(value) && value > 0);
  return { media: keep, omitted: Math.max(0, all.length - keep.length),
    usedBefore, remaining, maxParts: limit, positions, keptIndices, omittedIndices };
}

/** 给模型看的中文说明；不含图片内容，只说明截断事实。 */
export function mediaBudgetNote({ omitted = 0, kept = 0, maxParts = DEFAULT_MAX_MEDIA_PARTS } = {}) {
  if (!omitted) return '';
  return `\n（本次请求图片部件上限 ${maxParts}，已保留 ${kept} 个，另有 ${omitted} 个未送入；如需查看，请在下一轮明确指定少量图片。）`;
}

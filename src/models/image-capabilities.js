// Existing image-input pricing/token calculations.
// Price-table `image` presence is a billing-rule fact, not a vision capability
// verdict; runtime vision gates use model-capabilities/vision-routing.
function imagePricingRule(price) {
  return price?.image ?? null;
}

/**
 * 计算一张图片折算成多少输入 token。
 *
 * 各厂商规则差异极大 —— 有的按张封顶，有的按像素算，差可达 40 倍：
 *   - DeepSeek 视觉版：缩放到约 800×800 后**按张封顶 384 token**（与原图尺寸无关）
 *   - 千问（百炼）：**按像素** h×w/1024 + 2，上限 1600 万像素/图
 *     4096×4096 的图 → 15627 token，是 DeepSeek 的 40 倍
 *
 * @param {object} price 价格条目（取其 image 字段）
 * @param {number} width  图片宽（像素），可省略（capped 模式不需要）
 * @param {number} height 图片高（像素），可省略
 * @returns {number|null} token 数；该模型不支持图片则返回 null
 */
export function imageTokens(price, width, height) {
  const img = imagePricingRule(price);
  if (!img) return null;

  // 按张封顶：无论原图多大，都是固定值（内部已缩放）
  if (img.mode === 'capped') return Number(img.maxTokensPerImage) || 0;

  // 按像素：h × w / divisor + base，像素数先按上限截断
  if (img.mode === 'pixel') {
    const divisor = Number(img.divisor) || 1024;
    const base = Number(img.base) || 0;
    const maxPx = Number(img.maxPixels) || 0;
    if (!width || !height) return null;   // 没给尺寸算不了
    let px = Number(width) * Number(height);
    if (maxPx) px = Math.min(px, maxPx);
    return Math.floor(px / divisor) + base;
  }

  // 只知道"有图片计费"但没给公式：给个保守提示值
  if (img.maxTokensPerImage) return Number(img.maxTokensPerImage) || 0;
  return null;
}

/** 该模型是否有图片计费规则（仅价格表语义，不等同视觉能力判定）。 */
export function supportsImage(price) {
  return Boolean(imagePricingRule(price));
}

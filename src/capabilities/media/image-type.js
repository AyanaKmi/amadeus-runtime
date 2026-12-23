// 图片类型嗅探：**唯一的实现**。
//
// 为什么单独抽一个模块：此前 tools.js / image-compress.js / sticker-manager.js
// 各写了一份几乎相同的魔数判断，其中 sticker-manager 那份还漏了 JPEG 分支
// （靠"默认返回 .jpg"歪打正着）。三份实现各自演化，加一种格式就要改三处，
// 很容易出现"同一条图片在看图工具和收藏转存里被识别成不同类型"。
//
// 纯函数、零依赖，可被任何模块安全引入。

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIG = [0xff, 0xd8, 0xff];

/**
 * 按魔数识别图片类型。
 * @param {Buffer|Uint8Array} buf
 * @returns {{ mime: string, ext: string } | null} 识别不出返回 null
 */
export function detectImageType(buf) {
  if (!buf || typeof buf.length !== 'number' || buf.length < 3) return null;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length >= PNG_SIG.length && PNG_SIG.every((byte, index) => b[index] === byte)) {
    return { mime: 'image/png', ext: '.png' };
  }
  if (b.length >= JPEG_SIG.length && b[0] === JPEG_SIG[0] && b[1] === JPEG_SIG[1] && b[2] === JPEG_SIG[2]) {
    return { mime: 'image/jpeg', ext: '.jpg' };
  }
  if (b.length >= 6) {
    const head6 = b.toString('ascii', 0, 6);
    if (head6 === 'GIF87a' || head6 === 'GIF89a') return { mime: 'image/gif', ext: '.gif' };
  }
  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    return { mime: 'image/webp', ext: '.webp' };
  }
  return null;
}

/** 只取 MIME（识别不出返回 null）。 */
export function detectMime(buf) {
  return detectImageType(buf)?.mime ?? null;
}

/** MIME → 扩展名；未知一律回落 .jpg（与历史行为一致）。 */
export function mimeToExt(mime) {
  switch (String(mime || '').toLowerCase()) {
    case 'image/png': return '.png';
    case 'image/gif': return '.gif';
    case 'image/webp': return '.webp';
    case 'image/jpeg':
    case 'image/jpg': return '.jpg';
    default: return '.jpg';
  }
}

/** 只取扩展名；识别不出按 .jpg 处理（表情转存的历史默认值）。 */
export function detectImageExt(buf) {
  return detectImageType(buf)?.ext ?? mimeToExt('');
}

// ── 尺寸读取（判断"竖版累计长度"用，不依赖任何图像库）──────────────────

function pngSize(b) {
  if (b.length < 24) return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

function gifSize(b) {
  if (b.length < 10) return null;
  return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
}

function jpegSize(b) {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) { i++; continue; }
    const marker = b[i + 1];
    if (marker === 0xff) { i++; continue; }
    // 无长度的标记：SOI/RSTn/TEM
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    const length = b.readUInt16BE(i + 2);
    if (length < 2) return null;
    // SOF0–SOF15（排除 C4 DHT / C8 JPG / CC DAC）
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    }
    i += 2 + length;
  }
  return null;
}

function webpSize(b) {
  if (b.length < 30) return null;
  const chunk = b.toString('ascii', 12, 16);
  if (chunk === 'VP8X') {
    return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
  }
  if (chunk === 'VP8L') {
    if (b[20] !== 0x2f) return null;
    const width = 1 + (b[21] | ((b[22] & 0x3f) << 8));
    const height = 1 + ((b[22] >> 6) | (b[23] << 2) | ((b[24] & 0x0f) << 10));
    return { width, height };
  }
  if (chunk === 'VP8 ') {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  return null;
}

/** 读取图片像素尺寸；识别不了返回 null（不抛错，调用方按"未知"处理）。 */
export function imageDimensions(buf) {
  const type = detectImageType(buf);
  if (!type) return null;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  try {
    if (type.mime === 'image/png') return pngSize(b);
    if (type.mime === 'image/gif') return gifSize(b);
    if (type.mime === 'image/jpeg') return jpegSize(b);
    if (type.mime === 'image/webp') return webpSize(b);
  } catch { /* 头部残缺：按未知尺寸处理 */ }
  return null;
}

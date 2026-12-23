// L2 media port. The real implementation spawns ffmpeg; the migrated subset
// exposes an injectable converter and otherwise declines conversion (null).
let converter = null;

export function setGifFirstFrameConverter(fn) {
  converter = typeof fn === 'function' ? fn : null;
}

export async function gifFirstFrameDataUrl(buffer) {
  if (!converter) return null;
  return converter(buffer);
}

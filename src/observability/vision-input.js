// L2 observation port for media-part telemetry. Mirrors the public shape used by
// llm.js / request-assembler.js without reading private config or storing media.
export function visionTelemetrySettings() {
  return { enabled: false, recordRequestParts: false, recordRepeatedSubmission: false };
}

export function repeatedSubmissionStats(messages = []) {
  let partCount = 0;
  let imageParts = 0;
  let videoParts = 0;
  const refs = new Map();
  for (const message of Array.isArray(messages) ? messages : []) {
    const content = message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part?.type !== 'image_url' && part?.type !== 'video_url') continue;
      partCount += 1;
      if (part.type === 'video_url') videoParts += 1;
      else imageParts += 1;
      const url = String(part?.[part.type]?.url ?? '');
      const key = url.startsWith('data:') ? `data:${url.length}:${url.slice(-32)}` : url;
      refs.set(key, (refs.get(key) || 0) + 1);
    }
  }
  const repeatedParts = [...refs.values()].reduce((sum, count) => sum + Math.max(0, count - 1), 0);
  return { partCount, imageParts, videoParts, uniqueRefs: refs.size, repeatedParts };
}

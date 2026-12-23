import { noteObservation, observationScope, withObservation } from './operation-context.js';

export async function withGameImageTurn({ selectMs, ingressAt, selected }, fn) {
  const parent = observationScope();
  if (typeof parent?.event !== 'function') return fn();
  const startedAt = Date.now();
  const started = performance.now();
  const turn = { selectMs, route: selected ? 'direct-reference' : 'tool-selection',
    modelCalls: 0, physicalAttempts: 0, mediaMeasuredAttempts: 0, repeatMeasuredAttempts: 0,
    imageAttempts: 0, submittedImageParts: 0, repeatedAcrossAttempts: 0, deliveryCount: 0, deliveryUnknownCount: 0,
    imageRefs: new Set(), firstAcceptedAt: null };
  let outcome = 'failed';
  try {
    const result = await withObservation({ ...parent, gameImageTurn: turn, event(type, fields) {
      if (type === 'model.call.started') turn.modelCalls += 1;
      if (type === 'model.attempt.started') turn.physicalAttempts += 1;
      if (type === 'delivery.part' && fields?.outcome === 'transport-accepted') {
        turn.deliveryCount += 1;
        turn.firstAcceptedAt ??= Date.now();
      }
      if (type === 'delivery.part' && fields?.outcome === 'unknown') turn.deliveryUnknownCount += 1;
      if (type === 'delivery.part' && ['transport-accepted', 'transport-rejected', 'unknown'].includes(fields?.outcome)
        && Number.isSafeInteger(fields.durationMs)) turn.transportMs = (turn.transportMs ?? 0) + fields.durationMs;
      noteObservation(type, fields, parent);
    } }, fn);
    outcome = result?.status ?? 'returned';
    return result;
  } finally {
    const { imageRefs, firstAcceptedAt, ...counts } = turn;
    // 部件身份仅用于当前运行内比较，从不写进事件。
    if (turn.mediaMeasuredAttempts !== turn.physicalAttempts) {
      delete counts.imageAttempts;
      delete counts.submittedImageParts;
    }
    if (turn.repeatMeasuredAttempts !== turn.physicalAttempts) delete counts.repeatedAcrossAttempts;
    noteObservation('vision.chat-turn', { ...counts, moduleId: 'tools.runtime', outcome, durationMs: Math.round(performance.now() - started),
      ...(firstAcceptedAt !== null ? { runnerToFirstReplyMs: Math.max(0, firstAcceptedAt - startedAt) } : {}),
      ...(firstAcceptedAt !== null && Number.isSafeInteger(ingressAt)
        ? { ingressToFirstReplyMs: Math.max(0, firstAcceptedAt - ingressAt) } : {}),
    }, parent);
  }
}

export function noteGameImageMediaAttempt(media) {
  const turn = observationScope()?.gameImageTurn;
  if (!turn || !media) return;
  turn.mediaMeasuredAttempts += 1;
  turn.imageAttempts += Number(media.imageParts > 0);
  turn.submittedImageParts += media.imageParts;
  if (!Array.isArray(media.parts)) return;
  turn.repeatMeasuredAttempts += 1;
  const refs = media.parts.filter(part => part.kind === 'image').map(part => part.refHash);
  turn.repeatedAcrossAttempts += refs.filter(ref => turn.imageRefs.has(ref)).length;
  for (const ref of refs) turn.imageRefs.add(ref);
}

export function noteGameImageStage(fields) {
  const turn = observationScope()?.gameImageTurn;
  if (!turn) return;
  for (const [key, value] of Object.entries(fields)) {
    turn[key] = key.endsWith('Ms') ? (turn[key] ?? 0) + value : value;
  }
}

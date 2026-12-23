// Only the existing presentation preference is managed; never the fixed protocol.
import { createHash } from 'node:crypto';
import { DEFAULT_NOTIFICATION_INSTRUCTIONS } from '../tasks/notification-settings.js';
export const NOTIFICATION_FRAGMENT_ID = 'notification.editor-instructions';
export function validNotificationInstructions(text) {
  return typeof text === 'string' && text.trim().length > 0 && text.length <= 6000
    && text.isWellFormed() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)
    && Buffer.byteLength(JSON.stringify(text)) <= 12000;
}
export function legacyNotificationInstructions(cfg) {
  return (typeof cfg?.instructions === 'string' && cfg.instructions ? cfg.instructions : DEFAULT_NOTIFICATION_INSTRUCTIONS).slice(0, 6000);
}
export function notificationFragmentMetadata(text, versionId = null) {
  return { fragmentId: NOTIFICATION_FRAGMENT_ID, promptContentVersion: 'sha256-' + createHash('sha256').update(text).digest('hex'),
    promptVersionId: versionId, promptLength: text.length, promptSource: versionId ? 'MANAGED' : 'LEGACY' };
}

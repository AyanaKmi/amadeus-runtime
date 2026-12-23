import { DEFAULT_NOTIFICATION_SOURCES, TASK_SOURCE_IDS } from './task-sources.js';
import { TERMINAL_TASK_STATUSES } from './task-state.js';

export const DEFAULT_NOTIFICATION_POLICY = Object.freeze({ enabled: true, sources: [...DEFAULT_NOTIFICATION_SOURCES],
  statuses: [...TERMINAL_TASK_STATUSES], minResultChars: 0, notifyWithoutResult: true });
export const DEFAULT_NOTIFICATION_INSTRUCTIONS = '<NOTIFICATION_INSTRUCTIONS>';
// Master gates: whether this task may produce any notification at all.
export function notificationPermitted(task, input = {}) {
  const p = { ...DEFAULT_NOTIFICATION_POLICY, ...input };
  return p.enabled === true && Array.isArray(p.sources) && p.sources.includes(task.source)
    && Array.isArray(p.statuses) && p.statuses.includes(task.status);
}
// Content gate: whether the completed result is substantial enough for a brief.
// It never controls delivery of a controlled task's ID (see TaskBridge).
export function notificationContentWanted(task, input = {}) {
  const p = { ...DEFAULT_NOTIFICATION_POLICY, ...input };
  // Length filtering only suppresses completed results; failures/cancellation remain explicit choices above.
  if (task.status !== 'completed') return true;
  if (!task.resultSummary) return p.notifyWithoutResult !== false;
  const min = Number.isSafeInteger(p.minResultChars) ? Math.max(0, Math.min(4000, p.minResultChars)) : 0;
  return Array.from(task.resultSummary.trim()).length >= min;
}
export function notificationAllowed(task, input = {}) {
  return notificationPermitted(task, input) && notificationContentWanted(task, input);
}
export function validateNotificationSettings(bridge) {
  const bad = () => { throw Object.assign(Error('通知配置格式或范围无效'), { expose: true, status: 400 }); };
  for (const [name, value] of Object.entries(bridge || {})) {
    if (!['notificationPolicy', 'notificationOrganizer'].includes(name)) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) bad();
    for (const [key, v] of Object.entries(value)) {
      const booleans = name === 'notificationPolicy' ? ['enabled', 'notifyWithoutResult'] : ['enabled', 'includeSummary', 'includeNextSteps', 'includeArtifacts'];
      if (booleans.includes(key)) { if (typeof v !== 'boolean') bad(); continue; }
      if (key === 'minResultChars') { if (!Number.isSafeInteger(v) || v < (name === 'notificationPolicy' ? 0 : 1) || v > 4000) bad(); continue; }
      if (name === 'notificationPolicy' && ['sources', 'statuses'].includes(key)) {
        const allowed = key === 'sources' ? TASK_SOURCE_IDS : TERMINAL_TASK_STATUSES;
        if (!Array.isArray(v) || v.length > allowed.length || v.some(x => !allowed.includes(x)) || new Set(v).size !== v.length) bad();
        continue;
      }
      if (name === 'notificationOrganizer' && key === 'timeoutMs') { if (!Number.isSafeInteger(v) || v < 250 || v > 10000) bad(); continue; }
      if (name === 'notificationOrganizer' && ['baseUrl', 'model', 'apiKey', 'instructions'].includes(key)) {
        if (typeof v !== 'string' || v.length > (key === 'instructions' ? 6000 : key === 'apiKey' ? 512 : 1000)) bad();
        if (key === 'baseUrl') {
          try { const u = new URL(v); if (u.username || u.password || u.search || u.hash
            || (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)))) bad(); }
          catch { bad(); }
        }
        if (key === 'model' && !/^deepseek[-/][a-zA-Z0-9/_.-]{1,95}$/.test(v)) bad();
        continue;
      }
      bad();
    }
  }
}

// Task source registry. One place owns source ids, labels, task-id prefixes and
// default notification eligibility; consumers must not grow their own lists.
//
// `controlled` means the source participates in the v2 ExternalAgentControl
// path (Codex App Server / DSH ACP). Observation-only sources are never
// created or mutated as controlled records.
export const TASK_SOURCES = Object.freeze({
  codex: Object.freeze({
    id: 'codex', label: 'Codex', taskIdPrefix: 'codex-', controlled: true, defaultNotification: true,
    commands: Object.freeze(['codex']), queryListHeading: '最近 Codex 外部任务（北京时间）：',
  }),
  'deepseek-harness': Object.freeze({
    id: 'deepseek-harness', label: 'Harness', taskIdPrefix: 'dsh-', controlled: true, defaultNotification: true,
    commands: Object.freeze(['dsh']), queryListHeading: '最近 DSH 外部任务（北京时间）：',
  }),
  kimi: Object.freeze({
    id: 'kimi', label: 'Kimi', taskIdPrefix: 'kimi-', controlled: false, defaultNotification: false,
    commands: Object.freeze([]),
  }),
  opencode: Object.freeze({
    id: 'opencode', label: 'OpenCode', taskIdPrefix: 'opencode-', controlled: false, defaultNotification: false,
    commands: Object.freeze([]),
  }),
});

export const TASK_SOURCE_IDS = Object.freeze(Object.keys(TASK_SOURCES));
export const CONTROLLED_SOURCE_IDS = Object.freeze(
  TASK_SOURCE_IDS.filter(id => TASK_SOURCES[id].controlled));
export const DEFAULT_NOTIFICATION_SOURCES = Object.freeze(
  TASK_SOURCE_IDS.filter(id => TASK_SOURCES[id].defaultNotification));
export const TASK_SOURCE_LABELS = Object.freeze(
  Object.fromEntries(TASK_SOURCE_IDS.map(id => [id, TASK_SOURCES[id].label])));
export const GENERIC_QUERY_COMMAND = 'agent';
export const QUERY_SOURCE_COMMANDS = Object.freeze(
  TASK_SOURCE_IDS.flatMap(id => TASK_SOURCES[id].commands || []));
// Order matters only for readability of generated command regexes.
export const QUERY_COMMANDS = Object.freeze([GENERIC_QUERY_COMMAND, ...QUERY_SOURCE_COMMANDS]);

const escapedLabel = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const TITLE_PREFIX = new RegExp(
  `^(?:${TASK_SOURCE_IDS.map(id => escapedLabel(TASK_SOURCES[id].label)).join('|')}):\\s*`, 'i');

export function isTaskSource(value) {
  return typeof value === 'string' && Object.hasOwn(TASK_SOURCES, value);
}

export function isControlledSource(value) {
  return isTaskSource(value) && TASK_SOURCES[value].controlled === true;
}

export function sourceLabel(value) {
  return isTaskSource(value) ? TASK_SOURCES[value].label : 'Unknown';
}

export function sourceTaskIdPrefix(value) {
  return isTaskSource(value) ? TASK_SOURCES[value].taskIdPrefix : '';
}

/** Strip the known source prefix from a task id for short display/query. */
export function stripSourceTaskIdPrefix(taskId) {
  if (typeof taskId !== 'string') return '';
  for (const id of TASK_SOURCE_IDS) {
    const prefix = TASK_SOURCES[id].taskIdPrefix;
    if (taskId.startsWith(prefix)) return taskId.slice(prefix.length);
  }
  return taskId;
}

/** Strip a deterministic "Codex: "/"OpenCode: " style title prefix. */
export function stripSourceTitle(title) {
  return typeof title === 'string' ? title.replace(TITLE_PREFIX, '') : '';
}

/** Resolve a query command to its source id; the generic `agent` command and unknown commands return undefined. */
export function resolveQuerySource(command) {
  if (typeof command !== 'string') return undefined;
  for (const id of TASK_SOURCE_IDS) {
    if ((TASK_SOURCES[id].commands || []).includes(command)) return id;
  }
  return undefined;
}

/** Heading for a query list; unknown/unspecified source means the cross-source heading. */
export function queryListHeading(source) {
  if (isTaskSource(source)) {
    const descriptor = TASK_SOURCES[source];
    if (typeof descriptor.queryListHeading === 'string' && descriptor.queryListHeading) return descriptor.queryListHeading;
    return `最近 ${descriptor.label} 外部任务（北京时间）：`;
  }
  return '最近外部任务（北京时间）：';
}

// Cross-store Prompt store intents. Growth transactions persist only intent records;
// prompt-store writes happen after commit and are idempotent on the intent key, so a
// failed growth commit never leaves a half-written profiles.json and a post-commit
// prompt-store failure can be retried without appending duplicate versions.
export const SYNC_OUTBOX_KEY = 'promptSyncOutbox';
export const PERSONALITY_OUTBOX_KEY = 'promptPersonalityOutbox';

export function enqueuePromptOutbox(state, key, item) {
  if (!Array.isArray(state[key])) state[key] = [];
  const list = state[key];
  const existing = list.find((entry) => entry?.id === item.id);
  if (existing) return existing;
  const record = {
    id: String(item.id),
    kind: String(item.kind),
    payload: item.payload && typeof item.payload === 'object' ? item.payload : {},
    meta: item.meta && typeof item.meta === 'object' ? item.meta : {},
    createdAt: Number.isFinite(Number(item.createdAt)) ? Number(item.createdAt) : 0,
    attempts: 0,
    lastError: ''
  };
  list.push(record);
  return record;
}

export function promptOutboxErrorCode(error) {
  return String(error?.code ?? error?.message ?? error ?? 'unknown').slice(0, 80);
}

export function promptOutboxError(error) {
  return `prompt-store-failed:${promptOutboxErrorCode(error)}`;
}

// Errors that cannot become successful by retrying the same payload; callers still
// surface them through the owning group/member/entry lastError, then drop the intent.
export function isTerminalPromptOutboxError(error) {
  const code = String(error?.code ?? '');
  return [
    'PROMPT_PROFILE_VERSION_WITHDRAWN',
    'PROMPT_PROFILE_VERSION_NOT_FOUND',
    'PROMPT_PROFILE_SET_NOT_FOUND',
    'PROMPT_PROFILE_NOT_FOUND',
    'PROMPT_PROFILE_INVALID',
    'PROMPT_PROFILE_SET_EXISTS',
    'GROWTH_DISABLED',
    'GROWTH_FIELD_DENIED',
    'GROWTH_PURPOSE_DENIED',
    'GROWTH_APPROVAL_REQUIRED'
  ].includes(code);
}

export function applyPromptOutboxIntent(promptSets, item) {
  if (!promptSets) throw Object.assign(Error('prompt-sets-unavailable'), { code: 'PROMPT_SETS_UNAVAILABLE' });
  const payload = item?.payload && typeof item.payload === 'object' ? item.payload : {};
  switch (item?.kind) {
    case 'appendSyncedVersion': return promptSets.appendSyncedVersion(payload);
    case 'withdrawSyncedCopies': return promptSets.withdrawSyncedCopies(payload);
    case 'stripSyncedPrivateFields': return promptSets.stripSyncedPrivateFields(payload);
    case 'syncSyncedPinnedVersion': return promptSets.syncSyncedPinnedVersion(payload);
    case 'withdrawChange': return promptSets.withdrawChange(payload);
    case 'activateTrusted': return promptSets.activateTrusted(payload);
    case 'applyGrowthSurface': return promptSets.applyGrowthSurface(payload);
    default: throw Object.assign(Error(`unknown-prompt-outbox-kind:${item?.kind}`), { code: 'UNKNOWN_PROMPT_OUTBOX_KIND' });
  }
}

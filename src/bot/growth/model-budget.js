// Shared model-job accounting. Ordinary chat and legacy impression consolidation are separate.
export const modelJobs = state => [...state.jobs, ...(state.reviewJobs || []), ...(state.observationJobs || []), ...(state.roleJobs || []), ...(state.personalityCalls || [])];
export const reservedInDay = (state, now) => modelJobs(state).filter(j => j.requiresModel !== false && j.createdAt > now - 86400000
  && (j.status !== 'cancelled' || Number.isFinite(j.startedAt))).length;
export const startedInDay = (state, now) => modelJobs(state).filter(j => j.requiresModel !== false && Number.isFinite(j.startedAt) && j.startedAt > now - 86400000).length;

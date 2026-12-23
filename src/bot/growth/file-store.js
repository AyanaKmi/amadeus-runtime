// Growth SQLite 文档存储适配器：单进程串行事务。历史 JSON 文件后端已退出。
import { emptyState, invalid } from './schema.js';

/** 结构校验 + 兼容默认值（只补缺失的集合键，不改写既有字段）。 */
function normalizeState(parsed) {
  const state = parsed;
  if (state.schemaVersion !== 1 || !Number.isSafeInteger(state.revision)
    || ['materials', 'episodes', 'insights', 'jobs', 'tombstones', 'usages'].some(k => !Array.isArray(state[k]))) throw Error('invalid-growth-state');
  if (state.personalitySchemaVersion !== undefined && state.personalitySchemaVersion !== 1) throw Error('invalid-personality-schema');
  state.personalitySchemaVersion = 1;
  for (const key of ['reports', 'reviewJobs', 'behaviorCases', 'observationPlans', 'observationJobs', 'observationThreads', 'observationDemands', 'roleProfiles', 'roleGrants', 'roleJobs', 'roleProposals', 'roleUsages', 'roleReceipts', 'roleSyncGroups', 'personalityChanges', 'personalityCalls', 'personalityNotes', 'personalityObservations', 'personalitySources', 'personalitySetPolicies', 'personalitySetWithdrawals', 'promptSyncOutbox', 'promptPersonalityOutbox']) {
    if (state[key] === undefined) state[key] = [];
    else if (!Array.isArray(state[key])) throw Error('invalid-growth-state');
  }
  return state;
}

export class GrowthFileStore {
  constructor({ directory = null, maxBytes = 8 * 1048576, stateBackend = null } = {}) {
    if (!stateBackend) throw new Error('GrowthFileStore requires SQLite stateBackend');
    this.directory = directory ?? null;
    this.maxBytes = maxBytes;
    this.tail = Promise.resolve();
    this.generation = 0;
    this.stateBackend = stateBackend;
    this.backend = 'sqlite';
    this.writeMetrics = { commits: 0, payloadBytes: 0, queueMs: 0, transactionMs: 0, last: null };
  }

  async verify() { return undefined; }

  async load() {
    return normalizeState(this.stateBackend.load());
  }

  exclusive(fn) {
    if ((this.pendingCount || 0) >= 128) return Promise.reject(invalid('growth-queue-capacity', 503));
    this.pendingCount = (this.pendingCount || 0) + 1;
    const next = this.tail.then(fn).finally(() => { this.pendingCount--; });
    this.tail = next.catch(() => {});
    return next;
  }

  read() { return this.exclusive(() => this.load()); }

  readSnapshot() {
    return this.exclusive(async () => ({ state: await this.load(), generation: this.generation }));
  }

  readCommittedSyncGroups() { return this.readCommittedSyncState().roleSyncGroups; }

  readCommittedSyncState() {
    if (!this.stateBackend.supportsCommittedRead) throw Error('sync-membership-unavailable');
    return normalizeState(this.stateBackend.readPersisted() ?? emptyState());
  }

  transact(change, { commitGuard, reason = 'growth-transaction' } = {}) {
    const queuedAt = performance.now();
    return this.exclusive(async () => {
      const startedAt = performance.now();
      const recordWrite = (payloadBytes, walSizeChangeBytes = null) => {
        const queueMs = Math.round(startedAt - queuedAt);
        const transactionMs = Math.round(performance.now() - startedAt);
        const metrics = this.writeMetrics;
        metrics.commits++;
        metrics.payloadBytes += payloadBytes;
        metrics.queueMs += queueMs;
        metrics.transactionMs += transactionMs;
        metrics.last = { at: Date.now(), reason, queueMs, transactionMs, payloadBytes, walSizeChangeBytes };
      };
      commitGuard?.(() => {});
      const state = await this.load();
      commitGuard?.(() => {});
      const result = await change(state);
      if (result?.unchanged) { commitGuard?.(() => {}); return result.value; }
      state.revision++;
      if (state.materials.length > 1000 || state.episodes.length > 1000 || state.insights.length > 300
        || state.jobs.length > 100 || state.tombstones.length > 4096 || state.usages.length > 1000
        || (state.reports?.length || 0) > 100 || (state.reviewJobs?.length || 0) > 100 || (state.behaviorCases?.length || 0) > 200
        || (state.observationPlans?.length || 0) > 30 || (state.observationJobs?.length || 0) > 100
        || (state.observationThreads?.length || 0) > 30 || (state.observationDemands?.length || 0) > 200
        || (state.roleProfiles?.length || 0) > 30 || (state.roleGrants?.length || 0) > 100
        || (state.roleJobs?.length || 0) > 100 || (state.roleProposals?.length || 0) > 100
        || (state.roleUsages?.length || 0) > 1000 || (state.roleReceipts?.length || 0) > 1000
        || (state.roleSyncGroups?.length || 0) > 20) throw invalid('growth-capacity', 409);
      const text = JSON.stringify(state);
      if (state.personalityChanges.length > 100 || state.personalityCalls.length > 1000
        || state.personalityNotes.length > 1000 || state.personalityObservations.length > 300
        || state.personalitySources.length > 330) throw invalid('personality-capacity', 409);
      const bytes = Buffer.byteLength(text);
      if (bytes > this.maxBytes) throw invalid('growth-capacity', 409);
      try {
        const saved = this.stateBackend.save(state, { commitGuard, reason });
        if (saved?.changed !== false) recordWrite(saved?.persistedPayloadBytes ?? bytes);
      } catch (error) {
        if (error?.code === 'CONFLICT') throw invalid(`growth-state-${error.detail?.reason ?? 'conflict'}`, 409);
        if (error?.code === 'CAPACITY') throw invalid('growth-capacity', 409);
        throw error;
      }
      this.generation++;
      return result;
    });
  }
}

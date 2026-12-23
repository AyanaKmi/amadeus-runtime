import { randomUUID } from 'node:crypto';
import { CHAT, SUBJECT, ID, CONTEXTS, ACCESS, GROWTH_SUGGESTIONS_ENABLED, settings, settingsToken, cleanText, hash, invalid, sceneOf, purgeMaterials } from './schema.js';
import { validateSynthesis } from './synthesis.js';
import { applyProvenance, combineProvenance, provenanceFields, provenanceKey, provenanceOf, scopeFilterMatch, visibleInScope } from './provenance.js';
import { assertInsightChanges, projectionReason, readyMaterialGroups, retryHold, selectKnownInsights } from './decision.js';
import { normalizeProvenance } from '../context-scope/core/provenance.js';
import { reservedInDay, startedInDay } from './model-budget.js';
import { normalizeModelMetadata } from './model-result.js';
import { waitForJobDrain } from '../job-drain.js';
import { evidenceRetention } from '../../storage/lifecycle/retention.js';
import { describeReason, failureReasonOf } from '../../diagnostics/reason-registry.js';
import { isQqIdString } from '../../../shared/identity-lexical.js';
import { registerEpisode, registerInsight, cognitionLineageEnabled } from '../../storage/lineage/cognition-adapter.js';

const terminal = j => ['done', 'failed', 'cancelled'].includes(j.status);
// Read-only projection: failed rows carry registry metadata; stored schema keeps only `reason`.
const withFailure = row => row.status === 'failed' ? { ...row, failure: describeReason(row.reason) } : row;
// 8000 输出上限实测：40 条材料会让 JSON 被截断（finish_reason=length），单批最多 20 条。
const MAX_MATERIALS_PER_ANALYSIS = 20;
const renderInsight = i => JSON.stringify({ id: i.id, version: i.version, subjectId: i.subjectId, contexts: i.contexts, topic: i.topic, specificity: i.specificity, claim: i.claim });
export class GrowthService {
  constructor({ store, analyze, getSettings = () => ({}), now = Date.now, onChange = () => {}, isSourceDeleted = () => false, onEvidenceRevoked = () => {}, traceStore = null, subjectAllowed = () => true, subjectToken = null, getTracePolicy = () => ({}), getTraceOwner = () => '', observeJob = (_id, fn) => fn(), lineage = null }) {
    this.onEvidenceRevoked = onEvidenceRevoked; this.observeJob = observeJob; this.lineage = lineage;
    this.isSourceDeleted = isSourceDeleted;
    this.subjectAllowed = subjectAllowed;
    this.subjectToken = subjectToken || (id => this.subjectAllowed(id));
    this.store = store; this.analyze = analyze; this.getSettings = getSettings; this.now = now; this.onChange = onChange;
    this.traceStore = traceStore;
    this.getTracePolicy = getTracePolicy; this.getTraceOwner = getTraceOwner;
    this.health = { captureFailures: 0, analysisFailures: 0, projectionFailures: 0, diagnosticFailures: 0, lastError: null };
    this.closed = false;
    this.revocations = new Map();
  }
  config() { return settings(this.getSettings()); }
  allowed(chatKey) { const c = this.config(); return !this.closed && !this.revocations.has(chatKey) && c.enabled && c.allowedChats.includes(chatKey); }
  materialAllowed(m) {
    return Boolean(m) && this.allowed(m.chatKey) && this.subjectAllowed(m.subjectId)
      && !this.isSourceDeleted(m) && m.createdAt >= this.now() - this.config().retentionDays * 86400000;
  }
  insightAllowed(state, i) {
    if (!this.allowed(i.chatKey) || !this.subjectAllowed(i.subjectId)) return false;
    const refs = [...i.evidenceIds, ...i.counterEvidenceIds];
    return i.evidenceIds.length > 0 && refs.every(id => {
      const e = state.episodes.find(e => e.id === id);
      return e && e.chatKey === i.chatKey && e.subjectId === i.subjectId && e.evidence.length > 0
        && e.evidence.every(ref => {
          const m = state.materials.find(m => m.id === ref.materialId);
          return this.materialAllowed(m) && m.chatKey === i.chatKey && m.subjectId === i.subjectId;
        });
    });
  }
  async useSnapshot() {
    return this.store.readSnapshot ? this.store.readSnapshot() : { state: await this.store.read(), generation: this.store.generation };
  }
  async assertProjection(projection) {
    if (!projection?.selected.length) return;
    const { state, generation } = await this.useSnapshot();
    for (const selected of projection.selected) {
      const i = state.insights.find(i => i.id === selected.id);
      if (!i || i.version !== selected.version || i.access !== 'active' || i.epistemic !== 'supported'
        || !this.insightAllowed(state, i) || !visibleInScope(i, projection.readSet) || renderInsight(i) !== selected.segment
        || this.subjectToken(i.subjectId) !== selected.consentToken) {
        throw Object.assign(Error('成长授权或来源已变化，本轮停止使用旧上下文'), { code: 'PRIVACY_CHANGED' });
      }
    }
    // Synchronous final check closes the await/observer-to-fetch gap without holding a transaction over network IO.
    return () => {
      if (this.store.generation !== generation || projection.selected.some(selected => {
        const i = state.insights.find(i => i.id === selected.id);
        return !this.insightAllowed(state, i) || !visibleInScope(i, projection.readSet)
          || this.subjectToken(i.subjectId) !== selected.consentToken;
      })) throw Object.assign(Error('成长请求发送前授权或状态已变化'), { code: 'PRIVACY_CHANGED' });
    };
  }
  notify(chatKey) { try { this.onChange(chatKey); } catch { /* presentation is optional */ } }
  async maintain() {
    return this.store.transact(s => {
      const cutoff = this.now() - this.config().retentionDays * 86400000;
      const ids = new Set(s.materials.filter(m => m.createdAt < cutoff || this.isSourceDeleted(m)).map(m => m.id));
      const old = s.tombstones.length;
      s.tombstones = s.tombstones.filter(t => t.expiresAt > this.now());
      if (!ids.size && old === s.tombstones.length) return { unchanged: true };
      return this.purge(s, ids);
    });
  }
  async start() {
    await this.maintain();
    await this.store.transact(s => {
      const interrupted = s.jobs.filter(j => j.status === 'running');
      let changed = interrupted.length > 0;
      for (const j of interrupted) { j.status = 'failed'; j.reason = 'interrupted-outcome-unknown'; j.endedAt = this.now(); }
      // 旧版本把失败批次永久标 analysisHold；现在改由 job 时间退避重试，只保留“证据被撤回”的持有。
      for (const m of s.materials) if (m.analysisHold) {
        const revoked = s.jobs.some(j => j.evidenceRevoked && j.materialIds?.includes(m.id));
        if (!revoked) { delete m.analysisHold; changed = true; }
      }
      if (!changed) return { unchanged: true };
    });
    this.timer = setInterval(() => this.tick().catch(() => { this.health.lastError = 'scheduler-unavailable'; }), 60000);
    this.timer.unref?.();
    this.kick();
  }
  async capture({ chatKey, subjectId, messageId, localId, timestamp, text, scopeId = null }) {
    if (!this.allowed(chatKey)) return { captured: false, reason: 'disabled' };
    // 新写入的来源域：非法值直接拒绝（抛出 SCOPE_INVALID），不做猜测/截断（空字符串亦非法）。
    const captureFields = provenanceFields(normalizeProvenance(scopeId == null ? null : { scopeId }));
    // 本人未授权成长复盘：不采集新材料；已有材料仍留待维护期处理，不在此处删除。
    if (!this.subjectAllowed(subjectId)) { this.health.consentSkips = (this.health.consentSkips || 0) + 1; return { captured: false, reason: 'consent' }; }
    const consentToken = this.subjectToken(subjectId);
    try {
      if (!CHAT.test(chatKey) || !SUBJECT.test(subjectId) || !Number.isSafeInteger(localId) || localId < 1
        || !Number.isFinite(timestamp) || timestamp < this.now() - this.config().retentionDays * 86400000
        || timestamp > this.now() + 300000) throw invalid();
      const clean = cleanText(text);
      if (!clean) return { captured: false };
      const sourceKey = hash(`${chatKey}:${subjectId}:${messageId == null ? `local-${localId}` : String(messageId)}`);
      const result = await this.store.transact(s => {
        if (!this.allowed(chatKey) || !this.subjectAllowed(subjectId)) return { unchanged: true, value: { captured: false } };
        if (timestamp <= (s.captureAfter || 0) || s.tombstones.some(t => t.sourceKey === sourceKey)) return { unchanged: true, value: { captured: false, reason: 'deleted-source' } };
        const found = s.materials.find(m => m.sourceKey === sourceKey);
        if (found) {
          const aliases = found.localIds || [found.localId];
          if (aliases.includes(localId) || aliases.length >= 20) return { unchanged: true, value: { captured: false, duplicate: true } };
          found.localIds = [...aliases, localId]; return { captured: false, duplicate: true };
        }
        const material = { id: randomUUID(), chatKey, subjectId, sourceKey, localId, messageId: messageId == null ? null : String(messageId).slice(0, 64),
          timestamp, createdAt: this.now(), text: clean, redacted: clean !== text, processedBy: null, localIds: [localId],
          ...captureFields };
        s.materials.push(material); return { captured: true, materialId: material.id };
      }, { commitGuard: commit => {
        if (!this.allowed(chatKey) || !this.subjectAllowed(subjectId) || this.subjectToken(subjectId) !== consentToken
          || this.isSourceDeleted({ chatKey, localId, localIds: [localId] })) throw invalid('consent-or-source-revoked', 409);
        commit();
      } });
      this.notify(chatKey);
      if (result.captured && this.config().autoAnalyze) {
        const conflict = /你记错|不是这样|别再|不要再|纠正一下/.test(clean);
        await this.enqueue(chatKey, { reason: conflict ? 'conflict' : 'material', automatic: true });
      }
      return result;
    } catch (error) {
      if (error.message === 'consent-or-source-revoked') return { captured: false, reason: 'consent-or-source-revoked' };
      this.health.captureFailures++; this.health.lastError = ['growth-capacity', 'growth-queue-capacity'].includes(error.message) ? 'capacity' : 'capture-unavailable';
      return { captured: false, reason: this.health.lastError };
    }
  }
  async enqueue(chatKey, { reason = 'manual', automatic = false, commitGuard } = {}) {
    if (!CHAT.test(chatKey)) throw invalid();
    if (!this.allowed(chatKey)) throw invalid('growth-not-enabled-for-chat', 409);
    const c = this.config(), now = this.now();
    const result = await this.store.transact(s => {
      if (!this.allowed(chatKey)) throw invalid('growth-not-enabled-for-chat', 409);
      const existing = s.jobs.find(j => j.chatKey === chatKey && !terminal(j));
      if (existing) {
        if (!automatic && existing.status === 'queued' && existing.automatic) {
          existing.automatic = false; existing.reason = 'manual'; return { job: existing, duplicate: true };
        }
        return { unchanged: true, value: { job: existing, duplicate: true } };
      }
      // 失败批次不再永久扣住：同一材料按 1h/4h/12h/24h 退避，4 次后停止自动重试。
      const heldFor = retryHold(s.jobs, now);
      let materials = s.materials.filter(m => m.chatKey === chatKey && !m.processedBy && this.materialAllowed(m) && (!automatic || (!m.analysisHold && !heldFor(m.id))));
      materials.sort((a, b) => a.createdAt - b.createdAt);
      if (!materials.length) return { unchanged: true, value: { skipped: 'no-materials' } };
      if (automatic) {
        if (!c.autoAnalyze) return { unchanged: true, value: { skipped: 'automatic-disabled' } };
        const latest = Math.max(0, ...s.jobs.filter(j => j.chatKey === chatKey).map(j => j.createdAt));
        if (now - latest < c.minIntervalMinutes * 60000) return { unchanged: true, value: { skipped: 'waiting-for-window' } };
      }
      // P4.6：按来源域拆批。每个域单独组批、单独生成，避免混合输入的模型把 A 域
      // 内容带进 B 域认识；旧材料/群材料作为 legacy 批次。
      const readyGroups = readyMaterialGroups(materials, { automatic, reason, minMaterials: c.minMaterials, fallbackHours: c.fallbackHours, now });
      if (!readyGroups.length) return { unchanged: true, value: { skipped: 'waiting-for-window' } };
      let remaining = c.maxJobsPerDay - reservedInDay(s, now);
      if (remaining <= 0) {
        if (automatic) return { unchanged: true, value: { skipped: 'budget' } };
        throw invalid('growth-24h-budget-exhausted', 409);
      }
      // 保留窗口与审计端共用 retention.js 的声明：报告按 30 天保留并引用这些 job，
      // 裁剪端和引用检查读同一份数字，避免「代码里 24h、审计里不知道」。
      const jobRetention = evidenceRetention('job');
      s.jobs = s.jobs.filter(j => !terminal(j) || j.createdAt > now - jobRetention.maxAgeMs || s.jobs.length < jobRetention.maxCount);
      const jobs = [];
      for (const group of readyGroups) {
        if (remaining <= 0) break;
        const provenance = provenanceOf(group[0]) ?? null;
        const job = { id: randomUUID(), chatKey, status: 'queued', reason, automatic,
          materialIds: group.slice(0, Math.min(c.batchSize, MAX_MATERIALS_PER_ANALYSIS)).map(m => m.id), createdAt: now,
          ...provenanceFields(provenance) };
        s.jobs.push(job); jobs.push(job); remaining -= 1;
      }
      if (!jobs.length) return { unchanged: true, value: { skipped: 'budget' } };
      return { job: jobs[0], jobs };
    }, {commitGuard});
    this.notify(chatKey); this.kick(); return result;
  }
  kick() {
    if (this.closed) return;
    if (this.worker) { this.again = true; return; }
    this.again = false;
    this.worker = Promise.resolve().then(() => this.process()).catch(() => { this.health.lastError = 'worker-unavailable'; })
      .finally(() => { this.worker = null; if (this.again) this.kick(); });
  }
  async process() {
    while (!this.closed) {
      const snapshot = await this.store.read();
      const queued = snapshot.jobs.find(j => j.status === 'queued' && this.allowed(j.chatKey) && (!j.automatic || this.config().autoAnalyze));
      if (!queued) return;
      if (!await this.runJob(queued.id)) return;
    }
  }
  async setRunId(id, runId) {
    return this.store.transact(s => {
      const job = s.jobs.find(j => j.id === id);
      if (!job || !runId || job.runId === runId) return { unchanged: true };
      job.runId = runId;
      return { value: true };
    });
  }
  async runJob(id) {
    const input = await this.store.transact(s => {
      const job = s.jobs.find(j => j.id === id);
      if (!job || job.status !== 'queued' || !this.allowed(job.chatKey) || (job.automatic && !this.config().autoAnalyze)) return { unchanged: true };
      if (startedInDay(s, this.now()) >= this.config().maxJobsPerDay) {
        if (job.waitReason === 'budget') return { unchanged: true };
        job.waitReason = 'budget'; return { blocked: true };
      }
      const materials = job.materialIds.map(id => s.materials.find(m => m.id === id));
      if (materials.some(m => !m)) { job.status = 'cancelled'; job.reason = 'evidence-deleted'; return null; }
      if (materials.some(m => !this.materialAllowed(m))) { job.status = 'cancelled'; job.reason = 'consent-revoked'; job.endedAt = this.now(); return null; }
      job.status = 'running'; job.startedAt = this.now(); delete job.waitReason;
      const subjects = new Set(materials.map(m => m.subjectId));
      // 本批材料的来源域决定分析能看到哪些旧认识：单域/多域 = 对应集合，legacy = 仅旧认识。
      const batchProvenance = combineProvenance(materials);
      const knownInsights = selectKnownInsights({ insights: s.insights, chatKey: job.chatKey, subjects, batchProvenance,
        allowed: i => this.insightAllowed(s, i) });
      return { job: structuredClone(job), materials: structuredClone(materials), knownInsights, consentTokens: materials.map(m => this.subjectToken(m.subjectId)), diagnosticRevision: s.revision + 1 };
    });
    if (!input || input.blocked) return false;
    const assertInput = async () => {
      const { state, generation } = await this.useSnapshot();
      const job = state.jobs.find(j => j.id === id);
      if (!job || job.status !== 'running' || !this.allowed(input.job.chatKey)
        || (job.automatic && !this.config().autoAnalyze)
        || input.materials.some((m, n) => !this.materialAllowed(state.materials.find(x => x.id === m.id))
          || this.subjectToken(m.subjectId) !== input.consentTokens[n])
        || input.knownInsights.some(old => { const i = state.insights.find(i => i.id === old.id); return !i || i.version !== old.version || !this.insightAllowed(state, i); }))
        throw Object.assign(Error('成长分析授权或来源已变化'), { code: 'PRIVACY_CHANGED' });
      return () => {
        if (this.store.generation !== generation || !this.allowed(input.job.chatKey)
          || (input.job.automatic && !this.config().autoAnalyze)
          || input.materials.some((m, n) => !this.materialAllowed(m) || this.subjectToken(m.subjectId) !== input.consentTokens[n]))
          throw Object.assign(Error('成长分析发送前授权或状态已变化'), { code: 'PRIVACY_CHANGED' });
      };
    };
    const controller = new AbortController(); this.controller = controller;
    const timeout = setTimeout(() => controller.abort(), 180000); timeout.unref?.();
    let traceCaptureOwner = '', analysisTrace, traceWriteRevision = null;
    try {
      if (!this.allowed(input.job.chatKey) || (input.job.automatic && !this.config().autoAnalyze)) {
        await this.store.transact(s => {
          const job = s.jobs.find(j => j.id === id);
          if (!job || job.status !== 'running') return { unchanged: true };
          job.status = 'cancelled'; job.reason = 'scope-or-evidence-revoked'; job.endedAt = this.now();
        });
        return true;
      }
      let diagnosticBody = false;
      try {
        const traceOwner = this.getTraceOwner();
        diagnosticBody = this.getTracePolicy()?.body === true && isQqIdString(traceOwner)
          && (!input.job.chatKey.startsWith('private:') || input.job.chatKey === `private:${traceOwner}`);
        if (diagnosticBody) traceCaptureOwner = traceOwner;
      } catch { this.health.diagnosticFailures++; }
      await assertInput();
      const result = await this.observeJob(id, async () => { await assertInput(); return this.analyze({ chatKey: input.job.chatKey, materials: structuredClone(input.materials), knownInsights: structuredClone(input.knownInsights), signal: controller.signal, diagnosticBody, beforeRequest: assertInput }); });
      analysisTrace = result.trace;
      const plan = validateSynthesis(result, input.materials);
      const { model: analysisModel, usage: analysisUsage } = normalizeModelMetadata(result);
      const createdIds = [];
      let lineageContext = null;
      await this.store.transact(s => {
        const job = s.jobs.find(j => j.id === id);
        if (!job || job.status !== 'running') return { unchanged: true };
        if (!this.allowed(job.chatKey) || (job.automatic && !this.config().autoAnalyze) || job.materialIds.some(id => !s.materials.some(m => m.id === id))
          || job.materialIds.some(id => { const m = s.materials.find(m => m.id === id); return !this.materialAllowed(m) || this.subjectToken(m.subjectId) !== input.consentTokens[job.materialIds.indexOf(id)]; })) {
          job.status = 'cancelled'; job.reason = 'consent-or-scope-revoked'; job.endedAt = this.now();
          for (const m of s.materials) if (job.materialIds.includes(m.id)) m.analysisHold = true;
          return;
        }
        // Validate all target versions and scopes before any change is committed.
        assertInsightChanges(plan.insights, { insights: s.insights, knownInsights: input.knownInsights, chatKey: job.chatKey });
        // P4.6：本批材料（按域拆批）= 生成来源。群聊不写域，保持原行为。
        const batchInputs = job.materialIds.map(id => s.materials.find(m => m.id === id)).filter(Boolean);
        const batchProvenance = String(job.chatKey).startsWith('private:') ? combineProvenance(batchInputs) : null;
        for (const e of plan.episodes) s.episodes.push({ ...e, key: undefined, chatKey: job.chatKey, createdAt: this.now(), jobId: id, analysisModel, synthesisVersion: 1, ...provenanceFields(batchProvenance) });
        let created = 0;
        for (const change of plan.insights) {
          if (change.action === 'create') {
            const batchKey = provenanceKey(batchProvenance);
            if (s.insights.some(i => i.chatKey === job.chatKey && i.fingerprint === change.fingerprint
              && provenanceKey(i) === batchKey)) continue;
            const insight = { id: randomUUID(), version: 1, chatKey: job.chatKey, subjectId: change.subjectId,
              topic: change.topic, specificity: change.specificity, examples: change.examples,
              claim: change.claim, contexts: change.contexts, fingerprint: change.fingerprint, evidenceIds: change.evidenceIds,
              counterEvidenceIds: [], access: 'active', epistemic: 'candidate', history: [], createdAt: this.now(), updatedAt: this.now(), jobId: id, analysisModel, synthesisVersion: 1,
              ...provenanceFields(batchProvenance) };
            s.insights.push(insight);
            createdIds.push(insight.id);
            created++;
          } else {
            const target = s.insights.find(i => i.id === change.targetId);
            this.history(target, 'model', change.action);
            const field = change.action === 'contest' ? 'counterEvidenceIds' : 'evidenceIds';
            target[field] = [...new Set([...target[field], ...change.evidenceIds])];
            if (change.action === 'contest') target.epistemic = 'contested';
            applyProvenance(target, combineProvenance([target, ...batchInputs]));
          }
        }
        for (const m of s.materials) if (job.materialIds.includes(m.id)) { m.processedBy = id; delete m.analysisHold; }
        // 建议写入已冻结；历史建议仍通过 view 只读返回。
        if (GROWTH_SUGGESTIONS_ENABLED) {
          s.suggestions ??= [];
          for (const sug of plan.suggestions || []) {
            if (s.suggestions.some(x => x.chatKey === job.chatKey && x.kind === sug.kind && x.title === sug.title && x.text === sug.text)) continue;
            s.suggestions.push({ id: randomUUID(), chatKey: job.chatKey, jobId: id, kind: sug.kind, title: sug.title, text: sug.text, materialIds: sug.materialIds, status: 'pending', createdAt: this.now() });
          }
          if (s.suggestions.length > 200) s.suggestions = s.suggestions.slice(-200);
        }
        job.status = 'done'; job.endedAt = this.now(); job.createdInsights = created;
        job.result = plan.insights.length ? 'candidates-or-revisions' : 'no-candidates';
        job.model = analysisModel;
        job.usage = analysisUsage;
        if (s.revision === input.diagnosticRevision) traceWriteRevision = s.revision + 1;
        // 谱系只在本次新创建的对象上登记；support/contest 的旧 insight 不重复登记。
        if (this.lineage) {
          if (!cognitionLineageEnabled()) job.lineageWarning = 'lineage-unavailable';
          lineageContext = {
            documentRevision: s.revision + 1,
            episodes: plan.episodes.map(e => s.episodes.find(x => x.id === e.id)).filter(Boolean),
            insights: createdIds.map(id => s.insights.find(x => x.id === id)).filter(Boolean),
            materials: s.materials,
          };
        }
      }, { commitGuard: (commit, tx) => {
        if (!this.allowed(input.job.chatKey) || (input.job.automatic && !this.config().autoAnalyze)
          || input.materials.some((m, n) => !this.materialAllowed(m) || this.subjectToken(m.subjectId) !== input.consentTokens[n]))
          throw Object.assign(Error('成长提交授权或来源已变化'), { code: 'PRIVACY_CHANGED' });
        if (tx && this.lineage && lineageContext) {
          const { documentRevision, episodes, insights, materials } = lineageContext;
          for (const episode of episodes) registerEpisode(tx, episode, materials, { documentRevision });
          for (const insight of insights) {
            const refs = insight.evidenceIds.map(id => episodes.find(e => e.id === id) ?? { type: 'episode', id });
            registerInsight(tx, insight, refs, { documentRevision });
          }
        }
        commit();
      } });
      await this.#writeTrace(id, {
        ...(result.trace || {}), chatKey: input.job.chatKey, materialIds: input.job.materialIds,
        validation: { ok: true, episodes: plan.episodes.length, insights: plan.insights.length },
        commits: { episodeIds: plan.episodes.map(e => e.id), insightIds: createdIds }
      }, traceCaptureOwner, traceWriteRevision);
    } catch (error) {
      this.health.analysisFailures++;
      this.health.lastError = error.code === 'LINEAGE_WRITE_FAILED' ? 'lineage-write-failed'
        : error.message === 'insight-version-conflict' ? 'version-conflict'
        : ['growth-capacity', 'growth-queue-capacity', 'insight-history-capacity'].includes(error.message) ? 'capacity'
        : error.message === 'growth-model-length' ? 'batch-too-large' : 'analysis-failed';
      await this.store.transact(s => {
        const job = s.jobs.find(j => j.id === id);
        if (!job || job.status !== 'running') return { unchanged: true };
        job.status = error.code === 'PRIVACY_CHANGED' ? 'cancelled' : 'failed'; job.reason = error.code === 'PRIVACY_CHANGED' ? 'consent-or-scope-revoked' : controller.signal.aborted ? 'interrupted-outcome-unknown' : failureReasonOf(error, this.health.lastError); job.endedAt = this.now();
        // 不再永久 analysisHold：失败批次交给 job-retry 退避重试，避免一次失败锁死全部材料。
        if (s.revision === input.diagnosticRevision) traceWriteRevision = s.revision + 1;
      }).catch(() => { this.health.lastError = 'job-state-save-failed'; });
      await this.#writeTrace(id, { ...(error.trace || analysisTrace || {}), chatKey: input.job.chatKey, materialIds: input.job.materialIds,
        validation: { ok: false, error: 'analysis-failed' } }, traceCaptureOwner, traceWriteRevision);
    } finally { clearTimeout(timeout); this.controller = null; this.notify(input.job.chatKey); }
    return true;
  }
  async #writeTrace(jobId, trace, captureOwner = '', captureRevision = null) {
    if (!this.traceStore) return null;
    try {
      const policy = this.getTracePolicy() || {}, state = await this.store.read();
      const job = state.jobs.find(j => j.id === jobId), owner = this.getTraceOwner();
      const body = policy.body === true && captureOwner === owner && state.revision === captureRevision
        && isQqIdString(owner) && ['done', 'failed'].includes(job?.status) && !job.evidenceRevoked
        && job.materialIds.length > 0 && this.allowed(job.chatKey)
        && (!job.chatKey.startsWith('private:') || job.chatKey === `private:${owner}`)
        && job.materialIds.every(id => { const m = state.materials.find(m => m.id === id); return m && !this.isSourceDeleted(m) && this.subjectAllowed(m.subjectId); });
      await this.traceStore.record(jobId, trace, { body, owner, stateRevision: state.revision,
        chatKey: job?.chatKey, materialIds: job?.materialIds || [], now: this.now(), policy }); return true;
    } catch { this.health.diagnosticFailures++; return null; }
  }

  async trace(jobId, { metadataOnly = false, pruneExpired = true } = {}) {
    if (!ID.test(String(jobId || '')) || !this.traceStore) return null;
    try {
      await this.traceStore.tail;
      const policy = this.getTracePolicy() || {};
      const record = await this.traceStore.read(jobId, policy, this.now(), { pruneExpired }), state = await this.store.read();
      if (!record) return null;
      const job = state.jobs.find(j => j.id === jobId);
      if (!job || !this.allowed(job.chatKey) || job.evidenceRevoked || !job.materialIds.length
        || job.materialIds.some(id => { const m = state.materials.find(m => m.id === id); return !m || this.isSourceDeleted(m) || !this.subjectAllowed(m.subjectId); })) return null;
      // The separate metadata reader requires explicit version-2 source identity.
      if (metadataOnly && (record.version !== 2 || !Number.isFinite(Date.parse(record.writtenAt)) || record.jobId !== jobId || record.chatKey !== job.chatKey
        || !['done', 'failed'].includes(job.status) || !Array.isArray(record.materialIds)
        || record.materialIds.length !== job.materialIds.length || record.materialIds.some((id, i) => id !== job.materialIds[i]))) return null;
      // Legacy records never expose body; keeping a disk copy is not permission to read it.
      const body = !metadataOnly && record.version === 2 && record.bodyRecorded && policy.body === true && record.bodyOwner === this.getTraceOwner()
        && isQqIdString(record.bodyOwner || '') && state.revision === record.stateRevision
        && (!job.chatKey.startsWith('private:') || job.chatKey === `private:${record.bodyOwner}`);
      return { ...this.traceStore.project(record, body), jobId, chatKey: job.chatKey };
    }
    catch (error) { if (metadataOnly) throw error; return null; }
  }

  history(i, actor, reason) {
    if (i.history.length >= 20) throw invalid('insight-history-capacity', 409);
    const { history, ...snapshot } = i;
    i.history.push({ ...snapshot, actor, reason, recordedAt: this.now() });
    i.version++; i.updatedAt = this.now();
  }
  async changeInsight(id, change, {authorizeScope, commitGuard} = {}) {
    if (!ID.test(id || '')) throw invalid();
    if (typeof change.note !== 'string' || !change.note.trim() || change.note.length > 300) throw invalid('review-note-required');
    return this.store.transact(s => {
      const i = s.insights.find(i => i.id === id); if (!i) throw invalid('insight-not-found', 404);
      authorizeScope?.(i.chatKey);
      if (i.version !== change.expectedVersion) throw invalid('insight-version-conflict', 409);
      this.history(i, 'local-console', cleanText(change.note, 300));
      if (change.action === 'access' && ACCESS.includes(change.value)) i.access = change.value;
      else if (change.action === 'epistemic' && ['candidate', 'supported', 'contested', 'rejected'].includes(change.value)) {
        if (['revised', 'superseded'].includes(i.epistemic)) throw invalid('terminal-insight');
        i.epistemic = change.value;
      } else if (change.action === 'revise') {
        const claim = cleanText(change.claim, 500), contexts = change.contexts || i.contexts;
        if (!Array.isArray(contexts) || !contexts.length || contexts.some(c => !CONTEXTS.includes(c))) throw invalid();
        i.epistemic = 'revised';
        const next = { ...structuredClone(i), id: randomUUID(), version: 1, history: [], claim, contexts: [...new Set(contexts)],
          epistemic: 'candidate', supersedesId: i.id, createdAt: this.now(), updatedAt: this.now() };
        next.fingerprint = hash(`${next.subjectId}:${[...next.contexts].sort().join(',')}:${claim}`); s.insights.push(next);
        return next;
      } else if (change.action === 'supersede') {
        const replacement = s.insights.find(x => x.id === change.replacementId);
        if (!replacement || replacement.id === i.id || replacement.chatKey !== i.chatKey || replacement.subjectId !== i.subjectId
          || replacement.epistemic !== 'supported') throw invalid('invalid-replacement');
        i.epistemic = 'superseded'; i.replacementId = replacement.id;
      } else throw invalid();
      return structuredClone(i);
    }, {commitGuard});
  }
  async erase({ chatKey, materialId, subjectId, localIds, insightId, all = false }, { commitGuard } = {}) {
    if (!CHAT.test(chatKey)) throw invalid();
    if (materialId && !ID.test(materialId)) throw invalid();
    if (subjectId && !SUBJECT.test(subjectId)) throw invalid();
    if (localIds && (!Array.isArray(localIds) || localIds.some(id => !Number.isSafeInteger(id) || id < 1))) throw invalid();
    if (!materialId && !subjectId && !localIds && !insightId && all !== true) throw invalid('explicit-delete-scope-required');
    commitGuard?.(() => {});
    const revocation = this.revocations.get(chatKey) || { pending: 0, failed: false };
    revocation.pending++; this.revocations.set(chatKey, revocation);
    try {
    const result = await this.store.transact(s => {
      if (insightId) {
        if (!ID.test(insightId)) throw invalid();
        if (!s.insights.some(i => i.id === insightId && i.chatKey === chatKey)) throw invalid('insight-not-found', 404);
        const ids = new Set([insightId]); let size;
        do { size = ids.size; for (const i of s.insights) if (ids.has(i.supersedesId) || ids.has(i.replacementId)) ids.add(i.id); } while (size !== ids.size);
        s.insights = s.insights.filter(i => i.chatKey !== chatKey || !ids.has(i.id)); s.usages = s.usages.filter(u => !ids.has(u.insightId));
        this.onEvidenceRevoked(s, { insightIds: [...ids] });
        return { insights: ids.size };
      }
      const ids = new Set(s.materials.filter(m => m.chatKey === chatKey && (!materialId || m.id === materialId)
        && (!subjectId || m.subjectId === subjectId) && (!localIds || (m.localIds || [m.localId]).some(id => localIds.includes(id)))).map(m => m.id));
      if (!ids.size) return { unchanged: true, value: { materials: 0, episodes: 0, insights: 0 } };
      return this.purge(s, ids);
    }, {commitGuard});
    if (all === true) revocation.failed = false;
    this.notify(chatKey); return result;
    } catch (error) {
      if (![400,403,404].includes(error.status) && error.code !== 'OWNER_WRITE_STALE') {
        revocation.failed = true; this.health.lastError = 'evidence-delete-failed';
        error.code = 'EVIDENCE_DELETE_INCOMPLETE';
      }
      throw error;
    }
    finally {
      revocation.pending--;
      if (!revocation.pending && !revocation.failed) this.revocations.delete(chatKey);
    }
  }
  async project({ chatKey, subjectIds, text }, { onOutcome, readSet = null } = {}) {
    const omit = reasonCode => {
      onOutcome?.(reasonCode);
      return null;
    };
    if (!this.allowed(chatKey)) return omit('relationship-scope-disabled');
    try {
      await this.maintain(); const state = await this.store.read(), scene = sceneOf(text || '');
      if (!this.allowed(chatKey)) return omit('relationship-scope-changed');
      const c = this.config(), subjects = new Set(subjectIds), selected = [], decisions = []; let chars = 0;
      for (const i of state.insights.filter(i => i.chatKey === chatKey).sort((a, b) => b.updatedAt - a.updatedAt)) {
        const segment = renderInsight(i);
        const reason = projectionReason(i, { allowed: this.insightAllowed(state, i), readSet, subjects, scene,
          segmentLength: segment.length, selectedCount: selected.length, chars, max: c.projectionMax, maxChars: c.projectionChars });
        decisions.push({ id: i.id, version: i.version, reason: reason || 'selected' });
        if (!reason) { selected.push({ id: i.id, version: i.version, segment, consentToken: this.subjectToken(i.subjectId) }); chars += segment.length; }
      }
      return { chatKey, scene, revision: state.revision, projectionId: randomUUID(), readSet, selected, decisions,
        text: selected.length ? selected.map(i => i.segment).join('\n') : '' };
    } catch { this.health.projectionFailures++; this.health.lastError = 'projection-unavailable'; return omit('relationship-read-failed'); }
  }
  purge(state, ids) {
    const before = new Set(state.insights.map(i => i.id));
    const jobIds = state.jobs.filter(j => j.materialIds.some(id => ids.has(id))).map(j => j.id);
    const result = purgeMaterials(state, ids, this.now());
    const after = new Set(state.insights.map(i => i.id));
    this.onEvidenceRevoked(state, { materialIds: [...ids], insightIds: [...before].filter(id => !after.has(id)), jobIds });
    return result;
  }
  inputObserver(projection, sessionId) {
    if (!projection || !projection.decisions.length) return null;
    return ({ serialized, attemptId }) => {
      if (this.closed) return;
      const decisions = projection.decisions.map(d => {
        const selected = projection.selected.find(i => i.id === d.id);
        const present = selected && serialized.includes(JSON.stringify(selected.segment).slice(1, -1));
        return { ...d, outcome: selected ? (present ? 'present-in-request' : 'removed-before-request') : d.reason };
      });
      this.store.transact(s => {
        for (const d of decisions) {
          if (!s.insights.some(i => i.id === d.id)) continue;
          s.usages.push({ insightId: d.id, version: d.version, sessionId, attemptId, outcome: d.outcome, createdAt: this.now() });
        }
        s.usages = s.usages.slice(-1000);
      }).catch(() => { this.health.projectionFailures++; this.health.lastError = 'usage-save-failed'; });
    };
  }
  // 只读运行总览：跨会话计数，不含 chatKey、claim、材料正文或 Prompt。
  // 他人私聊不进入计数：私聊仅当 chatKey 属于当前 Owner 时可见。
  async overview({ ownerId = '' } = {}) {
    const s = await this.store.read();
    const visible = row => {
      const key = String(row?.chatKey ?? '');
      return !key.startsWith('private:') || key === `private:${String(ownerId)}`;
    };
    const pick = rows => (rows || []).filter(visible);
    const countBy = (rows, key) => {
      const out = {};
      for (const row of rows || []) {
        const value = typeof row?.[key] === 'string' && row[key] ? row[key] : 'unknown';
        out[value] = (out[value] || 0) + 1;
      }
      return out;
    };
    const materials = pick(s.materials), episodes = pick(s.episodes), insights = pick(s.insights);
    return {
      revision: s.revision,
      counts: { materials: materials.length, episodes: episodes.length,
        insights: insights.length, suggestions: pick(s.suggestions).length },
      insights: { byEpistemic: countBy(insights, 'epistemic'), byAccess: countBy(insights, 'access'),
        active: insights.filter(i => i.access === 'active' && i.epistemic === 'supported').length },
      reports: { total: pick(s.reports).length, byStatus: countBy(pick(s.reports), 'status') },
      jobs: { total: pick(s.jobs).length, byStatus: countBy(pick(s.jobs), 'status'), byResult: countBy(pick(s.jobs), 'result') },
      reviewJobs: { total: pick(s.reviewJobs).length, byStatus: countBy(pick(s.reviewJobs), 'status') },
      observationJobs: { total: pick(s.observationJobs).length, byStatus: countBy(pick(s.observationJobs), 'status') },
      roleJobs: { total: pick(s.roleJobs).length, byStatus: countBy(pick(s.roleJobs), 'status') },
      personalityChanges: { total: pick(s.personalityChanges).length, byStatus: countBy(pick(s.personalityChanges), 'status') },
      personalityCalls: { total: pick(s.personalityCalls).length, byStatus: countBy(pick(s.personalityCalls), 'status') }
    };
  }
  async view(chatKey, query = null) {
    if (!CHAT.test(chatKey)) throw invalid();
    await this.maintain(); const s = await this.store.read();
    const scopeFilter = String(query?.scope || '');
    const materials = s.materials.filter(m => m.chatKey === chatKey && scopeFilterMatch(m, scopeFilter));
    // Filter inside the selected scope, before paging. Legacy callers retain their bounded view.
    const select = rows => rows.filter(row => (!query?.subject || row.subjectId === query.subject)
      && (!query?.status || [row.epistemic, row.access, ...('text' in row ? [row.processedBy ? 'processed' : 'pending'] : [])].includes(query.status))
      && (!query?.q || [row.claim, row.text, row.topic].some(value => String(value || '').toLowerCase().includes(query.q.toLowerCase()))));
    const insights = s.insights.filter(i => i.chatKey === chatKey && scopeFilterMatch(i, scopeFilter));
    const materialRows = select(materials).reverse(), insightRows = select(insights).reverse();
    const offset = query?.offset || 0, limit = query?.limit || 20;
    return { config: this.config(), settingsToken: settingsToken(this.getSettings()), health: { ...this.health, running: Boolean(this.worker),
      storageWrites: this.store.writeMetrics ? { ...this.store.writeMetrics } : null }, revision: s.revision,
      counts: { materials: materials.length, pending: materials.filter(m => !m.processedBy).length, insights: insights.length },
      ...(query ? {subjects:[...new Set([...materials,...insights].map(row=>row.subjectId))],paging:{offset,limit,materials:materialRows.length,insights:insightRows.length},distribution:{candidate:insights.filter(i=>i.epistemic==='candidate').length,supported:insights.filter(i=>i.epistemic==='supported').length,active:insights.filter(i=>i.epistemic==='supported'&&i.access==='active').length}} : {}),
      materials: query ? materialRows.slice(offset,offset+limit) : materials.slice(-20).reverse(), jobs: s.jobs.filter(j => j.chatKey === chatKey).slice(-10).reverse().map(withFailure),
      suggestions: (s.suggestions || []).filter(x => x.chatKey === chatKey).slice(-20).reverse(),
      insights: query ? insightRows.slice(offset,offset+limit) : insights.slice(-50).reverse() };
  }
  async detail(id) {
    if (!ID.test(id || '')) throw invalid(); await this.maintain(); const s = await this.store.read();
    const insight = s.insights.find(i => i.id === id); if (!insight) throw invalid('insight-not-found', 404);
    const episodes = s.episodes.filter(e => [...insight.evidenceIds, ...insight.counterEvidenceIds].includes(e.id));
    const ids = new Set(episodes.flatMap(e => e.evidence.map(x => x.materialId)));
    return { insight, episodes, materials: s.materials.filter(m => ids.has(m.id)), usages: s.usages.filter(u => u.insightId === id).slice(-20).reverse() };
  }
  // L2 重放材料只读口：与运行同口径的授权、保留期与来源删除检查；不写任何状态。
  async replayCandidates(chatKey, { limit = 20 } = {}) {
    if (!CHAT.test(chatKey || '')) throw invalid();
    await this.maintain();
    const s = await this.store.read();
    const materials = s.materials.filter(m => m.chatKey === chatKey && this.materialAllowed(m))
      .sort((a, b) => b.createdAt - a.createdAt).slice(0, Math.min(20, Math.max(1, limit)))
      .map(m => ({ id: m.id, subjectId: m.subjectId, timestamp: m.createdAt,
        sourceType: m.sourceType || m.source || null, chatKey: m.chatKey, text: m.text, chars: String(m.text || '').length }));
    return { chatKey, limit: 20, materials };
  }
  async replayMaterials({ chatKey, materialIds } = {}) {
    if (!CHAT.test(chatKey || '')) throw invalid();
    const ids = Array.isArray(materialIds) ? [...new Set(materialIds.map(String))] : [];
    if (!ids.length || ids.length > 20) throw Object.assign(Error('请选择 1–20 条材料'), { status: 400, code: 'INVALID_MATERIAL_SELECTION' });
    await this.maintain();
    const s = await this.store.read();
    const materials = ids.map(id => s.materials.find(m => m.id === id && m.chatKey === chatKey));
    if (materials.some(m => !m)) throw Object.assign(Error('材料不存在或不属于该会话'), { status: 404, code: 'MATERIAL_NOT_FOUND' });
    if (materials.some(m => !this.materialAllowed(m))) {
      throw Object.assign(Error('材料已删除、超出保留期或授权已撤销'), { status: 403, code: 'MATERIAL_NOT_READABLE' });
    }
    materials.sort((a, b) => a.createdAt - b.createdAt);
    return { chatKey, materials: structuredClone(materials) };
  }
  async tick() {
    await this.maintain();
    for (const chatKey of this.config().allowedChats) if (this.allowed(chatKey) && this.config().autoAnalyze) await this.enqueue(chatKey, { automatic: true, reason: 'calendar' });
    this.kick();
  }
  async drain() { while (this.worker) await this.worker; await this.store.tail; }
  async close() {
    this.closed = true; clearInterval(this.timer); this.controller?.abort();
    await waitForJobDrain(() => this.drain());
  }
}


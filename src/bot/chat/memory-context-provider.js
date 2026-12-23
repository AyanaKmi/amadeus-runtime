import { noteObservation } from '../../observability/operation-context.js';
import { contextContribution } from '../prompt/adapters/context-contribution.js';
import { projectionSource } from '../prompt/adapters/projection-record.js';
import { createMemoryIdentityLookup } from './memory-identity-lookup.js';
import {
  createMemoryRecallGateway, recallCrossChat, verifySharedMemoryReferences,
} from '../memory/recall.js';

const sharedSegment = 'dynamic.cross-chat-memory';

/** Collect scoped projections for one run. History selection supplies member IDs after budgeting. */
export function createMemoryProvider(snapshot, { chatId, memory, profiles, profilesEnabled, growth }, {
  observe = true, assemblyId, paused = false, readSet = null, identityLookup
} = {}) {
  const startedAt = performance.now();
  const resolveIdentityLookup = () => (identityLookup !== undefined ? identityLookup : createMemoryIdentityLookup());
  // `/不看`、生效域失败关闭或空历史：印象没有逐条来源可证明，整段不注入。
  // 普通非 all 生效域改用条目级来源过滤（readSet），不再整段暂停。
  if (paused) {
    const contribution = contextContribution(snapshot, 'context.memory', 'memory', startedAt, {
      status: 'no_match', reasonCode: 'read-scope-derived-paused', items: [],
      metadata: { assemblyId, count: 0, crossChatStatus: 'read-scope-paused', relationshipStatus: 'read-scope-paused' }
    }, observe);
    return {
      crossChatMemory: '',
      sharedMemoryGuard: () => null,
      async readRelationships() { return null; },
      readMembers() { return ''; },
      contribution() { return contribution; },
    };
  }
  const gateway = createMemoryRecallGateway({ memory, profiles });
  const crossChat = recallCrossChat({
    kind: snapshot.kind, chatKey: snapshot.chatKey, chatId, triggers: snapshot.triggers,
    profilesEnabled, profilesReady: profiles?.ready, readSet, gateway
  });
  const items = [];
  if (crossChat.text) items.push({ segmentId: sharedSegment, text: crossChat.text });
  let count = crossChat.count;
  let growthProjection;
  let relationshipStatus = growth ? 'unread' : 'unavailable';
  const finish = (status, reasonCode) => contextContribution(snapshot, 'context.memory', 'memory', startedAt, {
    status, reasonCode, items: [...items],
    metadata: { assemblyId, count, crossChatStatus: crossChat.reason, relationshipStatus,
      dataRevision: growthProjection?.revision }
  }, observe);
  return {
    crossChatMemory: crossChat.text,
    sharedMemoryGuard(contribution, plan, retainedChars) {
      const selected = crossChat.references ?? [];
      if (!selected.length) return null;
      const included = plan.segments.some(segment => segment.segmentId === sharedSegment
        && segment.contributionIds.includes(contribution.contributionId) && segment.messageIndex !== null);
      const references = included ? selected.filter(ref => ref.offset < (retainedChars ?? Infinity)) : [];
      const fields = { moduleId: 'context.memory', contributionId: contribution.contributionId,
        initialAssemblyId: assemblyId, segmentId: sharedSegment, count: references.length };
      // 私聊跨会话印象不等于群分享授权：只复核本人 QQ 身份引用与来源印象，
      // 不要求、也不套用 shareMemoryToGroup 群分享许可。
      const privateCrossSession = snapshot.kind === 'private';
      noteObservation('memory.authorization', { ...fields, phase: 'projection', dataRevision: selected[0].revision,
        omittedCount: selected.length - references.length,
        outcome: references.length ? 'allowed' : 'omitted',
        reasonCode: references.length
          ? (privateCrossSession ? 'private-cross-session-enabled' : 'group-share-enabled')
          : 'shared-segment-omitted' });
      if (!references.length) return null;
      // After composition, a Skill may copy or transform this segment opaquely.
      // Retain the dependency for all later inputs and results in the run.
      let rejection;
      return (targetChatKey, phase, links) => {
        if (rejection) throw rejection;
        const verification = verifySharedMemoryReferences({
          kind: snapshot.kind, chatKey: snapshot.chatKey, targetChatKey, references, gateway
        });
        const reason = verification.reason;
        const version = verification.version;
        if (reason) rejection = Object.assign(Error('跨会话印象授权已失效或无法确认，本轮中止'),
          { code: 'PRIVACY_CHANGED', deliveryPhase: 'pre-send', retryable: false, sharedMemory: true,
            reasonCode: reason, phase });
        if (phase !== 'tool' || rejection) noteObservation('memory.authorization', {
          ...fields, ...links, phase, dataRevision: Number.isSafeInteger(version) ? version : undefined,
          outcome: rejection ? 'guard-rejected' : 'allowed',
          reasonCode: reason ?? (privateCrossSession ? 'private-memory-confirmed' : 'group-share-confirmed')
        });
        if (rejection) throw rejection;
      };
    },
    async readRelationships() {
      const triggers = snapshot.triggers;
      try {
        growthProjection = await growth?.project({ chatKey: snapshot.chatKey,
          subjectIds: triggers.filter(entry => entry.role !== 'assistant').map(entry => String(entry.senderRef)),
          text: triggers.map(entry => entry.projectionText ?? entry.text).join('\n')
        }, { onOutcome: reasonCode => { relationshipStatus = reasonCode; }, readSet });
      } catch (error) {
        relationshipStatus = 'relationship-read-failed';
        finish('error', relationshipStatus);
        throw error;
      }
      if (growthProjection) relationshipStatus = growthProjection.text ? 'selected' : 'absent';
      for (const insight of growthProjection?.selected || []) {
        if (observe) projectionSource('relationship-insight', insight.segment, { id: insight.id, version: insight.version });
        count++;
      }
      if (growthProjection?.text) items.push({ segmentId: 'dynamic.growth', text: growthProjection.text });
      return growthProjection;
    },
    readMembers(userIds, { segmentId, onSource }) {
      let text;
      try {
        // 旧印象没有 S8 引用时，用当前 confirmed 账号→Person 读时派生；
        // 派生项在 onSource 里带 derived=true，不写库、不跨群。
        text = memory.formatForPrompt(snapshot.chatKey, {
          userIds, byPerson: true, identityLookup: resolveIdentityLookup(), readSet, onSource(line, ref) {
            count++;
            onSource?.(line, ref);
          }
        });
      } catch (error) {
        finish('error', 'member-impressions-read-failed');
        throw error;
      }
      if (text) items.push({ segmentId, text });
      return text;
    },
    /**
     * v3：stable / recent 分段投影。没有 profile 的旧会话返回 null，
     * 调用方回退 readMembers 的扁平视图（行为不变）。
     */
    readMemberSections(userIds, { onSource } = {}) {
      let sections = null;
      try {
        sections = memory.profileSections?.(snapshot.chatKey, {
          userIds, byPerson: true, identityLookup: resolveIdentityLookup(), readSet
        }) ?? null;
      } catch {
        return null;
      }
      if (!sections) return null;
      const emit = line => {
        count++;
        onSource?.(line.text, {
          chatKey: snapshot.chatKey, userId: line.userId, memberKey: line.memberKey, digest: line.digest,
          createdAt: line.createdAt, personId: line.personId,
          derived: line.derived === true, source: line.kind === 'recent' ? 'current-state' : 'profile',
          kind: line.kind, profileRevision: line.profileRevision,
        });
      };
      for (const group of sections.stable) for (const line of group.lines) emit(line);
      for (const line of sections.recent) emit(line);
      if (sections.stableText) items.push({ segmentId: 'dynamic.memory', text: sections.stableText });
      if (sections.recentText) items.push({ segmentId: 'dynamic.memory-recent', text: sections.recentText });
      return sections;
    },
    contribution() {
      const failed = crossChat.reason === 'cross-chat-read-failed' || relationshipStatus === 'relationship-read-failed';
      if (items.length) return finish(failed ? 'partial' : 'ok', 'projections-selected');
      return failed ? finish('error', 'optional-memory-read-failed') : finish('no_match', 'no-memory-projection');
    }
  };
}

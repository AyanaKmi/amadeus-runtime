import { modelVisibilityFor } from './store.js';
import { githubReader } from './github-tool.js';
import { bilibiliReader } from './bilibili-tool.js';
import { githubTarget } from '../../capabilities/network/github-target.js';

// S2a validates delivered excerpts and their scope. It does not infer entailment.
const PRIMARY = new Set(['official', 'first_party']);
const RAW_TOOLS = new Set(['corpus_search', 'corpus_read', 'github_read', 'bilibili_read', 'web_fetch', 'get_recent_messages', 'get_message_detail']);
const BILIBILI_LABELS = { bilibili_description: 'UP 主简介', bilibili_subtitle: '字幕', bilibili_comment: '观众评论',
  bilibili_danmaku: '观众弹幕', bilibili_chapter: '视频章节' };
const ALL_VERSIONS = /^(?:all|所有版本|全版本)$/iu;
const VERSION_IN_LINE = /(?:版本\s*|\bv)(\d+(?:\.\d+){1,3})(?![\d.])/giu;
const NO_EVIDENCE = '我手头的资料还不足以确认这个问题。';
const CONFLICT = '查到的资料有冲突，目前还无法确认哪条适用。';
const HOT_SAMPLE_LIMIT = '本次只读到有限热评样本，无法据此判断整个评论区的意见。';
const SUBTITLE_LOGIN_LIMIT = '本次匿名读取字幕时，B 站返回需要登录，因此未取得字幕正文。';
const RELEASE_REQUIRED = '还没有核验到所问版本的原始发布说明。';
const SCOPE_CONFLICT = '以上来源对同一范围给出的原文不同，两方都保留，暂不裁定哪一条正确。';

const isLimitedHotComment = source => source.source?.type === 'bilibili_comment'
  && source.coverage?.sort === 'mode_3_hot' && source.coverage.complete === false;

// Two records describe the same cue only when video, part and time window all match. That is the
// narrowest scope this Gate can compare without inferring meaning, so it is the only one it uses.
const cueScope = source => {
  if (source?.source?.type !== 'bilibili_subtitle') return null;
  const { cid, part, from, to } = source.locator ?? {};
  if ([cid, part, from, to].some(value => value == null)) return null;
  return `${cid}:${part}:${from}-${to}`;
};

export function createEvidenceGate(resolution) {
  if (!['external', 'history', 'corpus'].includes(resolution.intent)) return null;
  const focus = resolution.focus;
  return { sources: new Map(), finalRound: false, version: focus?.version ?? null, topicId: focus?.topicId,
    releaseRequired: focus?.releaseRequired, releaseTag: focus?.releaseTag,
    ...(focus?.kind === 'github' ? { repository: focus.repository, versions: focus.versions,
      commitSha: /^[a-f0-9]{40}$/iu.test(focus.ref ?? '') ? focus.ref.toLowerCase() : null } : {}),
    ...(focus?.kind === 'bilibili' ? { videoId: focus.id, videoPart: focus.part,
      subtitleRequested: focus.subtitleRequested } : {}),
    versionSensitive: Boolean(focus?.version || focus?.kind === 'game') };
}

export function evidenceSendTool(def) {
  if (def.id !== 'send_message') return def;
  return { ...def,
    description: '资料核验轮：quote 复制已读原文完整一行，程序据 evidence 生成消息，messages 传空串。比较 Release 时，对每个版本各提交至少一条相关 Finding，使用各自的 cite。只比较发布说明能支持的内容，未提及不能证明不存在。历史原话、B 站评论和弹幕一律用 Observation 逐条归属，不能作 Finding；问整体态度时也提交样本原话，范围由实际 coverage 生成。Inference 暂缓。若原句明确表达相反内容，分别提交直接回答同一问题的原句并保留各自来源与范围；counter 关系暂缓核验。无关或未表态的内容省略，缺少反证不能推出全体支持。缺证时定向补读，仍无法核验时用空 evidence。',
    parameters: { ...def.parameters, required: [...def.parameters.required, 'evidence'],
      properties: { ...def.parameters.properties, evidence: {
        type: 'array', maxItems: 8, items: { type: 'object',
          properties: {
            kind: { type: 'string', enum: ['Observation', 'Finding', 'Inference'] },
            ref: { type: 'string', description: '原样复制原文结果的 cite。只保留 cite 本身已有的方括号，或使用网页 URL、历史 #messageId。B 站评论和弹幕用 Observation。' },
            quote: { type: 'string', description: '复制原文完整一行（最多 600 字）。两行用两条 evidence，可重复同一 cite。只提交直接相关的行。' },
            stance: { type: 'string', enum: ['support', 'counter'] },
            against: { type: 'integer', description: '仅 counter 使用，指向被反驳的 evidence 数组下标（从 0 开始）' }
          }, required: ['kind', 'ref', 'quote']
        }
      } }
    }
  };
}

// Called only after a subsequent completion accepted the request containing this tool result.
export function acceptEvidenceDelivery(gate, { name, callId, content, retrieval, resultDelivery }) {
  if (!gate || !RAW_TOOLS.has(name) || resultDelivery.modelTruncated) return;
  let value;
  try { value = JSON.parse(content); } catch { return; }
  if (!value || typeof value !== 'object') return;
  if (name === 'bilibili_read' && gate.subtitleRequested && value.kind === 'subtitle'
      && [value.video?.bvid, value.video?.aid && 'av' + value.video.aid].includes(gate.videoId)
      && value.coverage?.requested?.part === (gate.videoPart ?? 1)) {
    gate.subtitleLoginRequired = value.outcome === 'empty' && value.coverage.reason === 'LOGIN_REQUIRED'
      && value.records?.length === 0;
  }
  if (name.startsWith('corpus_')) {
    for (const ref of retrieval?.evidence ?? []) {
      const raw = name === 'corpus_read' ? value.item : value.results?.find(card => card.cite === ref.cite);
      if (!raw || raw.cite !== ref.cite || raw.itemId !== ref.itemId || raw.revision !== ref.revision) continue;
      const previous = gate.sources.get(ref.cite);
      if (previous?.extent === 'item_body' && ref.extent !== 'item_body') continue;
      gate.sources.set(ref.cite, { ...ref, callId, text: raw.body, truncated: value.truncated,
        originUrl: name === 'corpus_read' ? value.source?.url : undefined,
        invalidTime: value.metrics?.expired || value.metrics?.notYetEffective });
    }
  } else if (name === 'github_read' || name === 'bilibili_read') {
    for (const ref of retrieval?.evidence ?? []) {
      const raw = value.records?.find(record => record.source?.cite === ref.cite);
      if (!raw || typeof raw.body !== 'string' || raw.source.snapshot !== ref.source.snapshot
        || raw.startLine !== ref.locator.startLine || raw.endLine !== ref.locator.endLine) continue;
      gate.sources.set(ref.cite, { ...ref, callId, text: raw.body, scope: ref.source.scope,
        ...(name === 'bilibili_read' && { coverage: retrieval.coverage }) });
    }
  } else if (name === 'web_fetch') {
    if (typeof value.url === 'string' && /^https?:\/\//i.test(value.url)
        && value.statusCode >= 200 && value.statusCode < 300) {
      gate.sources.set(value.url, { callId, extent: 'web_body', text: value.content, truncated: value.truncated });
    }
  } else {
    for (const row of name === 'get_recent_messages' ? value.messages ?? [] : [value]) {
      if (row.messageId == null) continue;
      gate.sources.set(`#${row.messageId}`, { callId, extent: 'chat_message', text: row.text,
        truncated: row.truncated || row.offset > 0, sender: row.sender, time: row.time });
    }
  }
}

function currentCorpus(ctx, source) {
  try {
    const current = ctx.corpus?.read({ chatKey: ctx.chatKey, itemId: source.itemId, maxChars: 1 });
    return current?.item?.revision === source.revision ? current : null;
  } catch { return null; }
}

function versionApplies(gate, source, quote) {
  const versions = [source.scope?.version].flat().filter(Boolean).map(String);
  const explicit = [...quote.matchAll(VERSION_IN_LINE)].map(match => match[1]);
  if (!gate.versionSensitive && !versions.length && !explicit.length) return true;
  if (explicit.some(version => version !== gate.version)) return false;
  if (versions.some(version => ALL_VERSIONS.test(version))) return true;
  if (versions.length) return Boolean(gate.version && versions.includes(gate.version));
  if (explicit.length) return Boolean(gate.version && explicit.includes(gate.version));
  return /^(?:所有版本|全版本|All versions)\s*[:：]/iu.test(quote);
}

function assess(ctx, entry, source) {
  if (!source) return ['REJECTED', 'not_delivered'];
  // A Corpus excerpt never stands in for the release the user asked to re-check.
  // Non-Corpus sources keep their own scope rules, so a versioned file quote in a
  // Release comparison is still judged by version_scope rather than refused outright.
  if (ctx.evidenceGate.releaseRequired && source.itemId) {
    return ['REFERENCE_ONLY', 'release_original_required'];
  }
  if (source.extent === 'chat_message') {
    if (entry.kind !== 'Observation') return ['REFERENCE_ONLY', 'chat_proves_attribution_only'];
    const current = ctx.store?.findByMid(ctx.chatKey, entry.ref.slice(1));
    const modelVisible = modelVisibilityFor(ctx.store, ctx.chatKey);
    if (!current || current.recalled || current.deleted || !modelVisible(current) || current.text?.trim() !== source.text?.trim()) {
      return ['REJECTED', 'chat_unavailable_or_changed'];
    }
  } else if (Object.hasOwn(BILIBILI_LABELS, source.source?.type ?? '')) {
    const raw = source.source;
    const { videoId, videoPart, repository } = ctx.evidenceGate;
    const audience = raw.type === 'bilibili_comment' || raw.type === 'bilibili_danmaku';
    if (audience && entry.kind !== 'Observation') return ['REFERENCE_ONLY', 'audience_attribution_only'];
    if (!audience && entry.kind === 'Observation') return ['REJECTED', 'wrong_source_kind'];
    if (!(ctx.bilibiliReader ?? bilibiliReader).current(raw)) return ['REJECTED', 'bilibili_unavailable_or_changed'];
    if (repository || videoId && videoId !== raw.bvid && videoId !== 'av' + raw.aid
      || videoPart && raw.part && videoPart !== raw.part) return ['NEEDS_VERIFICATION', 'bilibili_scope'];
  } else {
    if (entry.kind === 'Observation') return ['REJECTED', 'wrong_source_kind'];
    if (ctx.evidenceGate.videoId) return ['REFERENCE_ONLY', 'bilibili_snapshot_required'];
    if (ctx.evidenceGate.repository && source.extent === 'web_body') return ['REFERENCE_ONLY', 'github_snapshot_required'];
    if (source.extent === 'external_body') {
      const { repository, commitSha, releaseTag } = ctx.evidenceGate;
      const sourceTag = githubTarget(source.locator?.url)?.ref;
      if (!(ctx.githubReader ?? githubReader).current(source.source)) return ['REJECTED', 'github_unavailable_or_changed'];
      if (repository && repository !== source.source.repository || commitSha && commitSha !== source.source.commitSha
          || releaseTag && releaseTag !== sourceTag) {
        return ['NEEDS_VERIFICATION', 'github_scope'];
      }
      if (ctx.evidenceGate.releaseRequired && ctx.evidenceGate.topicId) {
        const matchingPointer = [...ctx.evidenceGate.sources.values()].some(candidate => {
          if (candidate.extent !== 'item_body' || candidate.source.topicId !== ctx.evidenceGate.topicId) return false;
          const target = githubTarget(candidate.originUrl);
          return target?.kind === 'release' && target.repository === source.source.repository
            && target.ref === sourceTag && currentCorpus(ctx, candidate)?.source?.url === candidate.originUrl;
        });
        if (!matchingPointer) return ['NEEDS_VERIFICATION', 'release_pointer_mismatch'];
      }
    }
    if (source.itemId) {
      const current = currentCorpus(ctx, source);
      if (!current) return ['REJECTED', 'corpus_unavailable_or_changed'];
      if (source.identity !== 'primary' || !PRIMARY.has(source.source.authority)) return ['REFERENCE_ONLY', 'corpus_not_primary'];
      if (source.extent !== 'item_body') return ['REFERENCE_ONLY', 'snippet_only'];
      if (ctx.evidenceGate.topicId && source.source.topicId !== ctx.evidenceGate.topicId) {
        return ['NEEDS_VERIFICATION', 'topic_scope'];
      }
      if (source.corroboration === 'conflict' || current.metrics?.corroboration === 'conflict') {
        return ['NEEDS_VERIFICATION', 'source_conflict'];
      }
      if (source.invalidTime || current.metrics?.expired || current.metrics?.notYetEffective) {
        return ['NEEDS_VERIFICATION', 'time_scope'];
      }
    }
  }
  if (source.truncated || typeof source.text !== 'string' || !source.text.trim()) {
    return ['NEEDS_VERIFICATION', 'body_incomplete'];
  }
  if (/[\r\n]/u.test(entry.quote)) return ['REJECTED', 'quote_not_single_line'];
  const quote = entry.quote.trim();
  if (!source.text.split(/\r?\n/u).some(line => line.trim() === quote)) return ['REJECTED', 'quote_not_delivered'];
  if (entry.kind === 'Inference') return ['NEEDS_VERIFICATION', 'inference_unchecked'];
  const versionContext = source.extent === 'external_body' && source.scope?.version
    && (!ctx.evidenceGate.versionSensitive || ctx.evidenceGate.versions?.includes(source.scope.version))
    ? { ...ctx.evidenceGate, version: source.scope.version } : ctx.evidenceGate;
  if (entry.kind === 'Finding' && !versionApplies(versionContext, source, quote)) {
    return ['NEEDS_VERIFICATION', 'version_scope'];
  }
  return ['USABLE', 'delivered_excerpt'];
}

function canonicalEntry(gate, entry) {
  if (typeof entry?.ref !== 'string' || gate.sources.has(entry.ref)) return entry;
  if (entry.ref.startsWith('[') && entry.ref.endsWith(']')) {
    const ref = entry.ref.slice(1, -1);
    if (gate.sources.get(ref)?.extent === 'external_body') return { ...entry, ref };
  }
  const match = entry.ref.match(/^(ki_[a-z2-7]{10}|ps_[a-f0-9]{32})@([1-9]\d*)$/u);
  if (!match) return entry;
  const ref = '[' + entry.ref + ']';
  const source = gate.sources.get(ref);
  if (source?.extent !== 'item_body' || source.itemId !== match[1] || String(source.revision) !== match[2]) return entry;
  return { ...entry, ref };
}

export function prepareEvidenceReply(ctx, submitted) {
  const gate = ctx.evidenceGate;
  const entries = Array.isArray(submitted) && submitted.length <= 8 ? submitted.map(entry => canonicalEntry(gate, entry)) : submitted;
  const valid = Array.isArray(entries) && entries.length <= 8 && entries.every(entry =>
    entry && ['Observation', 'Finding', 'Inference'].includes(entry.kind)
    && typeof entry.ref === 'string' && entry.ref.length > 0 && entry.ref.length <= 2048
    && typeof entry.quote === 'string' && entry.quote.trim().length > 0 && entry.quote.length <= 600
    && (entry.stance === 'counter'
      ? Number.isInteger(entry.against) && entry.against >= 0 && entry.against < entries.length
        && entries[entry.against]?.kind === entry.kind && entries[entry.against]?.stance !== 'counter'
        && entries[entry.against]?.ref !== entry.ref
      : entry.against === undefined && (entry.stance === undefined || entry.stance === 'support')));
  const checks = valid ? entries.map((entry, index) => {
    const source = gate.sources.get(entry.ref);
    const [status, reason] = assess(ctx, entry, source);
    // Excerpt eligibility does not establish a relation between two propositions.
    const unverifiedRelation = status === 'USABLE' && entry.stance === 'counter';
    return { entry, source, record: { kind: entry.kind, ref: entry.ref,
      ...(entry.ref !== submitted[index].ref && { submittedRef: submitted[index].ref }), stance: entry.stance ?? 'support',
      ...(entry.stance === 'counter' ? { against: entry.against } : {}),
       status: unverifiedRelation ? 'NEEDS_VERIFICATION' : status,
       reason: unverifiedRelation ? 'counter_relation_unverified' : reason,
       callId: source?.callId, locator: source?.locator, extent: source?.extent } };
  }) : [];
  const excerptEligible = record => record.status === 'USABLE' || record.reason === 'counter_relation_unverified';
  // A declared counter never carries the relation on its own. The one relation this Gate can
  // verify without reading meaning is a same-cue disagreement: one subtitle cue (same video,
  // part and time window) delivered from two tracks with different text. Every other pairing
  // stays UNRESOLVED and is reported as counter_relation_unverified.
  const scopeConflicts = [];
  for (let i = 0; i < checks.length; i++) {
    const scope = cueScope(checks[i].source);
    if (!scope || !excerptEligible(checks[i].record)) continue;
    for (let j = i + 1; j < checks.length; j++) {
      if (cueScope(checks[j].source) !== scope || !excerptEligible(checks[j].record)) continue;
      if (checks[i].entry.quote.trim() === checks[j].entry.quote.trim()) continue;
      scopeConflicts.push([i, j]);
    }
  }
  const conflicted = new Set(scopeConflicts.flat());
  for (const [i, j] of scopeConflicts) {
    Object.assign(checks[i].record, { status: 'NEEDS_VERIFICATION', reason: 'source_conflict', conflictWith: j });
    Object.assign(checks[j].record, { status: 'NEEDS_VERIFICATION', reason: 'source_conflict', conflictWith: i });
  }
  const conflict = checks.some(({ record }) => record.reason === 'source_conflict');
  const usable = checks.filter(({ record }) => record.status === 'USABLE');
  // Conflicting excerpts are still delivered, attributed, with the disagreement stated.
  // Repeating one excerpt never adds weight, so identical ref+quote pairs are delivered once.
  const seenExcerpts = new Set();
  const delivered = checks.filter(({ record, entry }, index) => {
    if (conflicted.has(index)) return true;
    if (record.status !== 'USABLE') return false;
    const key = entry.ref + '\u0000' + entry.quote.trim();
    if (seenExcerpts.has(key)) return false;
    seenExcerpts.add(key);
    return true;
  });
  const releaseVersions = gate.versions?.length > 1
    && [...gate.sources.values()].some(source => source.source?.type === 'github_release') ? gate.versions : [];
  const submittedVersions = new Set(usable.filter(({ source }) => source.source?.type === 'github_release')
    .map(({ source }) => source.scope?.version));
  const missingReleaseVersions = releaseVersions.filter(version => !submittedVersions.has(version));
  const insufficient = !valid || usable.length !== checks.length || checks.length === 0 || missingReleaseVersions.length > 0;
  const records = checks.map(({ record }) => record);
  const audit = { records, outcome: conflict ? 'conflict' : !valid ? 'invalid_protocol' : insufficient ? 'insufficient' : 'supported',
    ...(missingReleaseVersions.length && { missingReleaseVersions }) };
  if (!conflict && !gate.finalRound && (!valid || (checks.length && insufficient))) {
    return { audit, retry: true };
  }
  const literalIndices = [];
  let sampleScopeShown = false;
  const messages = delivered.map(({ entry, source }, index) => {
    const raw = source.source;
    if (Object.hasOwn(BILIBILI_LABELS, raw?.type ?? '')) {
      const location = raw.part ? ` P${raw.part} ${raw.from}–${raw.to}s` : '';
      const attribution = [raw.author, raw.publishedAt, raw.language].filter(Boolean).join('，');
      const author = attribution ? `（${attribution}）` : '';
      const showSampleScope = !sampleScopeShown && isLimitedHotComment(source);
      if (showSampleScope) sampleScopeShown = true;
      const sampleScope = showSampleScope ? '\n' + HOT_SAMPLE_LIMIT : '';
      return `${BILIBILI_LABELS[raw.type]}${location}${author}：「${entry.quote}」\n${source.locator.url}${sampleScope}`;
    }
    if (entry.kind === 'Observation') return `${source.sender}${source.time ? `（${source.time}）` : ''}说过：「${entry.quote}」`;
    if (source.extent === 'external_body') {
      if (raw.type === 'github_source') literalIndices.push(index);
      const tag = raw.type === 'github_release' && githubTarget(source.locator.url)?.ref;
      if (tag) {
        return `GitHub 发布说明（${tag}）：「${entry.quote.trim()}」\n${source.locator.url}`;
      }
      return `GitHub 原文：「${entry.quote.trim()}」\n${source.locator.url}`;
    }
    if (!source.itemId) return `网页原文：「${entry.quote}」\n${entry.ref}`;
    const scope = Object.entries(source.scope ?? {}).map(([key, value]) => `${key}=${value}`).join('，');
    const current = currentCorpus(ctx, source);
    const url = current?.source?.url;
    const release = typeof url === 'string' && !/\s/u.test(url) ? githubTarget(url) : null;
    const origin = source.source.visibility === 'public' && release?.kind === 'release' && release.ref
      ? `\n资料库摘录（修订 ${source.revision}），所登记的原始发布说明：${url}` : '';
    return `${scope ? `（${scope}）` : ''}${entry.quote.trim()} ${entry.ref}${origin}`;
  });
  const currentHotSample = () => gate.videoId && [...gate.sources.values()].some(source =>
    isLimitedHotComment(source) && [source.source.bvid, 'av' + source.source.aid].includes(gate.videoId)
    && (ctx.bilibiliReader ?? bilibiliReader).current(source.source));
  const sampleOnly = insufficient && !conflict && !sampleScopeShown && currentHotSample();
  const relationOnly = usable.length > 0 && checks.every(({ record }) =>
    record.status === 'USABLE' || record.reason === 'counter_relation_unverified');
  if (insufficient && !(sampleScopeShown && relationOnly && !missingReleaseVersions.length)) messages.push(conflict
    ? (scopeConflicts.length ? SCOPE_CONFLICT : CONFLICT)
    : missingReleaseVersions.length
    ? `缺少版本 ${missingReleaseVersions.join('、')} 的已核验发布说明，暂不能完成版本比较。`
    : gate.releaseRequired ? RELEASE_REQUIRED
    : gate.subtitleLoginRequired ? SUBTITLE_LOGIN_LIMIT
    : sampleOnly ? HOT_SAMPLE_LIMIT : NO_EVIDENCE);
  return { audit, messages, literalIndices, beforeSend: () => {
    if (sampleOnly && !currentHotSample()) throw new Error('热评样本在发送前已变化，请重新核验');
    for (const { entry, source } of delivered) {
      if (assess(ctx, entry, source)[0] !== 'USABLE') throw new Error('证据在发送前已变化，请重新核验');
    }
  } };
}

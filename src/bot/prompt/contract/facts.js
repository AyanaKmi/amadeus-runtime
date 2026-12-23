// RuntimeFacts 契约：动态层“已选好的事实”。
// 只定义字段与校验；不读 store/memory/config，不做 I/O。
export const RUNTIME_FACTS_VERSION = 1;

export function factsInvalid(message) {
  return Object.assign(new Error(`runtime facts: ${message}`), {
    code: 'PROMPT_FACTS_INVALID',
    status: 500
  });
}

export function emptyRuntimeFacts() {
  return {
    version: RUNTIME_FACTS_VERSION,
    scene: 'group',
    now: 0,
    clockText: '',
    role: { context: null, persona: { roleText: '', trustedRoleText: '', overlay: null, layered: true } },
    stickers: { directory: null },
    memory: { stable: null, crossChat: null, recent: null, newMembers: null },
    history: { anchored: false, readBody: null, readEmpty: true, readEmptyText: null, readNotice: null, newReadBody: null, newReadNotice: null, quotedBody: null, dropped: 0 },
    identity: { block: null },
    unread: { block: '' },
    participation: { activeTopic: null, personality: null, growth: null },
    retrieval: { corpus: null, contextHint: null, sourcePriority: false, coverage: null, sources: null },
    guide: { taskStartGuidance: null },
    proactive: false,
    budget: {},
    decisions: {},
    anchor: null,
    messageSources: {}
  };
}

const isText = (value) => typeof value === 'string';
const isNullableText = (value) => value === null || isText(value);

export function validateRuntimeFacts(facts) {
  if (!facts || typeof facts !== 'object' || Array.isArray(facts)) throw factsInvalid('object required');
  if (facts.version !== RUNTIME_FACTS_VERSION) throw factsInvalid('unsupported version');
  if (!['group', 'private'].includes(facts.scene)) throw factsInvalid('scene must be group/private');
  if (!Number.isFinite(facts.now)) throw factsInvalid('now must be a finite number');
  if (!isText(facts.clockText) || !facts.clockText) throw factsInvalid('clockText required');

  const persona = facts.role?.persona;
  if (!persona || typeof persona !== 'object') throw factsInvalid('role.persona required');
  if (!isText(persona.roleText)) throw factsInvalid('role.persona.roleText must be text');
  if (!isText(persona.trustedRoleText)) throw factsInvalid('role.persona.trustedRoleText must be text');
  if (persona.overlay !== null && (typeof persona.overlay !== 'object' || Array.isArray(persona.overlay))) {
    throw factsInvalid('role.persona.overlay must be object/null');
  }

  for (const key of ['stable', 'crossChat', 'recent', 'newMembers']) {
    if (!isNullableText(facts.memory?.[key])) throw factsInvalid(`memory.${key} must be text/null`);
  }
  for (const key of ['readBody', 'readEmptyText', 'readNotice', 'newReadBody', 'newReadNotice', 'quotedBody']) {
    if (!isNullableText(facts.history?.[key])) throw factsInvalid(`history.${key} must be text/null`);
  }
  if (typeof facts.history?.readEmpty !== 'boolean') throw factsInvalid('history.readEmpty must be boolean');
  if (!Number.isFinite(facts.history?.dropped) || facts.history.dropped < 0) throw factsInvalid('history.dropped must be >= 0');

  if (!isNullableText(facts.identity?.block)) throw factsInvalid('identity.block must be text/null');
  if (!isText(facts.unread?.block)) throw factsInvalid('unread.block must be text');
  if (!isText(facts.clockText)) throw factsInvalid('clockText must be text');
  if (typeof facts.proactive !== 'boolean') throw factsInvalid('proactive must be boolean');
  if (!facts.budget || typeof facts.budget !== 'object') throw factsInvalid('budget required');
  if (!facts.decisions || typeof facts.decisions !== 'object') throw factsInvalid('decisions required');
  return facts;
}

// Read-only documentation snapshot. Consumed by static admission/catalog/preview
// code; never read or rewritten by network clients, credential selection or config writes.
const verifiedOn = '2026-10-30';
const sourcePaths = {
  pricing: 'quick_start/pricing/', models: 'api/list-models/', chat: 'api/create-chat-completion/',
  responses: 'api/create-response/', thinking: 'guides/thinking_mode/', tools: 'guides/tool_calls/', vision: 'guides/vision/'
};
const fact = (status, sourceRefs = [], note = '') => ({ status, sourceRefs, note });
const yes = source => fact('supported', [source]);
const no = source => fact('unsupported', [source]);
const unknown = note => fact('unknown', [], note);
const parameter = (name, type, source, constraints, note = '') => ({ name, type, sourceRefs: [source], constraints, note });
const protocol = (id, flash) => {
  const chat = id === 'chat-completions', ref = chat ? 'chat' : 'responses';
  return {
    id, endpoint: chat ? '/chat/completions' : '/responses', support: yes(ref),
    capabilities: {
      inputText: yes(ref), outputText: yes(ref), vision: flash ? yes('vision') : no('pricing'),
      jsonOutput: yes(ref), jsonSchema: chat ? no('chat') : yes('responses'),
      toolCalls: yes(ref), streaming: yes(ref), thinking: yes('thinking'), reasoningEffort: yes('thinking'),
      webSearch: chat ? no('chat') : flash ? no('responses') : yes('responses'),
      prefixCompletion: chat ? { ...yes('pricing'), note: 'Beta; requires the beta endpoint.' } : unknown('Not verified for this protocol.')
    },
    parameters: [
      parameter(chat ? 'max_tokens' : 'max_output_tokens', 'integer', ref, chat ? { min: 1, max: 393216 } : { max: 393216 },
        chat ? 'Input plus output must fit context. Defaults vary with thinking mode/effort.' : 'Includes reasoning tokens; ceiling follows model maximum, lower bound not verified.'),
      parameter(chat ? 'reasoning_effort' : 'reasoning.effort', 'enum', 'thinking', { values: ['none', 'low', 'high', 'max'] }, 'Canonical levels only; none disables thinking; default high. Compatibility aliases not duplicated here.'),
      ...(chat ? [parameter('thinking.type', 'enum', 'chat', { values: ['enabled', 'disabled'] }, 'Default enabled.')] : []),
      parameter('temperature', 'number', ref, { min: 0, max: 2 }, 'No effect in thinking mode.'),
      parameter(chat ? 'response_format.type' : 'text.format.type', 'enum', ref,
        { values: chat ? ['text', 'json_object'] : ['text', 'json_object', 'json_schema'] }, 'JSON output still requires suitable instructions and application validation.')
    ].map(p => !chat && p.name === 'max_output_tokens' ? { ...p, sourceRefs: ['responses', 'pricing', 'chat'] } : p),
    notes: chat ? 'Function tools; no built-in web_search. Streaming uses data chunks and DONE.' : 'Stateless; full input history required. Streaming uses semantic events. web_search only for Pro.'
  };
};
const local = (clientType, protocolId, features, evidence, note) => ({ clientType, protocolId,
  transport: 'supported', modelVerification: 'unknown', features, evidence, note });
const snapshot = {
  schemaVersion: 1, provider: { id: 'deepseek', name: 'DeepSeek' }, verifiedOn,
  basis: 'official-documentation-snapshot',
  sources: Object.entries(sourcePaths).map(([id, p]) => ({ id, url: 'https://api-docs.deepseek.com/' + p, verifiedOn })),
  discovery: { performed: false, method: 'documentation-only',
    schemaFields: ['id', 'object', 'owned_by', 'name', 'context_window', 'max_output_tokens', 'input_modalities', 'output_modalities', 'effort', 'api_capabilities'],
    note: 'GET /models documents optional metadata, including protocol-specific Anthropic system-prompt behavior. Examples are not live results; missing optional fields remain unknown. Current fetchModelsFrom retains IDs only.' },
  models: [true, false].map(flash => ({
    id: flash ? 'deepseek-flash' : 'deepseek-v4-pro', name: flash ? 'DeepSeek-V4.1-Flash-1017' : 'DeepSeek-V4-Pro-0813',
    version: { ...yes('pricing'), value: flash ? 'DeepSeek-V4.1-Flash-1017' : 'DeepSeek-V4-Pro-0813' },
    aliases: flash ? ['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'].map(id => ({ id, state: 'retired-model-compatible-alias', replacement: 'deepseek-flash', sourceRefs: ['pricing'] })) : [],
    limits: { contextWindow: { ...yes('pricing'), value: '1M', unit: 'documentation-label' },
      contextWindowTokens: unknown('Exact integer not inferred from a /models example.'),
      maxOutputTokens: { ...fact('supported', ['pricing', 'chat']), value: 393216, unit: 'tokens' } },
    protocols: ['chat-completions', 'responses'].map(id => protocol(id, flash))
  })),
  localCompatibility: [
    local('chat-completions', 'chat-completions', { toolCalls: 'supported', streaming: 'unsupported', jsonOutput: 'unknown', vision: 'unknown', thinking: 'supported', reasoningEffort: 'unsupported' },
      ['src/models/llm.js#requestCompletion', 'src/models/thinking.js#buildThinkingParams', 'src/bot/chat/agent-runner.js#runAgent'], 'Core DeepSeek mapping toggles thinking only; plugins remain unknown. No current-model live verification.'),
    local('structured-json', 'chat-completions', { toolCalls: 'unsupported', streaming: 'unsupported', jsonOutput: 'supported', vision: 'unsupported', thinking: 'unknown', reasoningEffort: 'unsupported' },
      ['src/models/structured-json.js#requestStructuredJson'], 'Text/JSON, single attempt, no tools; preserves original response and domain bounds.'),
    local('notification-summary', 'chat-completions', { toolCalls: 'unsupported', streaming: 'unsupported', jsonOutput: 'supported', vision: 'unsupported', thinking: 'supported', reasoningEffort: 'unsupported' },
      ['src/models/notification-summary.js#requestNotificationSummary'], 'Dedicated client disables thinking, non-streaming and bounded response.'),
    local('responses-search', 'responses', { toolCalls: 'unsupported', streaming: 'unsupported', jsonOutput: 'unsupported', vision: 'unsupported', thinking: 'unsupported', reasoningEffort: 'unsupported', webSearch: 'supported' },
      ['src/capabilities/network/web-search.js#deepSeekSearchOnce'], 'Only text input + web_search and final text parsing; not a generic Responses adapter. Existing default legacy Flash alias conflicts with current official Pro-only web_search; runtime unchanged.'),
    local('provider-test', 'chat-completions', { toolCalls: 'unsupported', streaming: 'unsupported', vision: 'unsupported' },
      ['src/models/providers.js#testModelChatOnce'], 'Connectivity test path; not general capability verification.'),
    local('vision-probe', 'chat-completions', { vision: 'supported', streaming: 'unsupported', toolCalls: 'unsupported' },
      ['src/models/vision-scan.js#detectModelVisionOnce'], 'Image probe implementation exists; no probe executed in this work package.')
  ]
};

const states = ['supported', 'unsupported', 'unknown'];
const capKeys = ['inputText', 'outputText', 'vision', 'jsonOutput', 'jsonSchema', 'toolCalls', 'streaming', 'thinking', 'reasoningEffort', 'webSearch', 'prefixCompletion'];
const ensure = value => { if (!value) throw Error('invalid-capability-catalog'); };
const text = v => typeof v === 'string' && v.length <= 1200;
const keys = (o, allowed, required = allowed) => { ensure(o && Object.getPrototypeOf(o) === Object.prototype); ensure(Object.keys(o).every(k => allowed.includes(k))); ensure(required.every(k => Object.hasOwn(o, k))); };
export function validateDeepSeekCatalog(c) {
  ensure(Buffer.byteLength(JSON.stringify(c)) <= 65536);
  keys(c, ['schemaVersion', 'provider', 'verifiedOn', 'basis', 'sources', 'discovery', 'models', 'localCompatibility']);
  ensure(c.schemaVersion === 1 && c.basis === 'official-documentation-snapshot' && /^\d{4}-\d\d-\d\d$/.test(c.verifiedOn)
    && Number.isFinite(Date.parse(c.verifiedOn)) && new Date(c.verifiedOn).toISOString().slice(0, 10) === c.verifiedOn);
  keys(c.provider, ['id', 'name']); ensure(c.provider.id === 'deepseek' && text(c.provider.name) && c.provider.name.length > 0);
  ensure(Array.isArray(c.sources) && c.sources.length <= 12);
  const refs = new Set(c.sources.map(s => s.id)); ensure(refs.size === c.sources.length);
  for (const s of c.sources) { keys(s, ['id', 'url', 'verifiedOn']); ensure(/^[a-z-]{1,40}$/.test(s.id) && /^https:\/\/api-docs\.deepseek\.com\/[a-z0-9_/-]+\/$/.test(s.url) && s.verifiedOn === c.verifiedOn); }
  const references = a => ensure(Array.isArray(a) && a.every(v => refs.has(v)));
  const claim = f => { keys(f, ['status', 'sourceRefs', 'note', 'value', 'unit'], ['status', 'sourceRefs', 'note']);
    ensure(states.includes(f.status) && text(f.note)); references(f.sourceRefs);
    ensure(f.status === 'unknown' ? !Object.hasOwn(f, 'value') && f.note.length > 0 : f.sourceRefs.length > 0);
    if (f.status === 'unsupported') ensure(!Object.hasOwn(f, 'value'));
    if (Object.hasOwn(f, 'value')) ensure(text(f.value) && f.value.length > 0 || Number.isSafeInteger(f.value) && f.value > 0);
    if (Object.hasOwn(f, 'unit')) ensure(['documentation-label', 'tokens'].includes(f.unit)); };
  keys(c.discovery, ['performed', 'method', 'schemaFields', 'note']);
  ensure(c.discovery.performed === false && c.discovery.method === 'documentation-only' && text(c.discovery.note));
  ensure(Array.isArray(c.discovery.schemaFields) && c.discovery.schemaFields.length <= 16 && c.discovery.schemaFields.every(text));
  ensure(Array.isArray(c.models) && c.models.length <= 8 && new Set(c.models.map(m => m.id)).size === c.models.length);
  for (const m of c.models) {
    keys(m, ['id', 'name', 'version', 'aliases', 'limits', 'protocols']); ensure(/^deepseek-[a-z0-9-]+$/.test(m.id) && text(m.name) && m.name.length > 0); claim(m.version);
    ensure(Array.isArray(m.aliases) && m.aliases.length <= 8);
    for (const a of m.aliases) { keys(a, ['id', 'state', 'replacement', 'sourceRefs']); ensure(/^deepseek-[a-z0-9-]+$/.test(a.id) && a.state === 'retired-model-compatible-alias' && a.replacement === m.id); references(a.sourceRefs); }
    keys(m.limits, ['contextWindow', 'contextWindowTokens', 'maxOutputTokens']); Object.values(m.limits).forEach(claim);
    ensure(Array.isArray(m.protocols) && m.protocols.length <= 4 && new Set(m.protocols.map(p => p.id)).size === m.protocols.length);
    for (const p of m.protocols) {
      keys(p, ['id', 'endpoint', 'support', 'capabilities', 'parameters', 'notes']);
      ensure(['chat-completions', 'responses'].includes(p.id) && p.endpoint === (p.id === 'responses' ? '/responses' : '/chat/completions') && text(p.notes)); claim(p.support);
      keys(p.capabilities, capKeys, []); Object.values(p.capabilities).forEach(claim);
      ensure(Array.isArray(p.parameters) && p.parameters.length <= 16 && new Set(p.parameters.map(x => x.name)).size === p.parameters.length);
      for (const a of p.parameters) {
        keys(a, ['name', 'type', 'sourceRefs', 'constraints', 'note']); ensure(/^[a-z_.]+$/.test(a.name) && ['integer', 'number', 'enum'].includes(a.type) && text(a.note)); references(a.sourceRefs); ensure(a.sourceRefs.length > 0);
        keys(a.constraints, ['min', 'max', 'values'], []);
        if (a.type === 'enum') ensure(Array.isArray(a.constraints.values) && a.constraints.values.length > 0 && a.constraints.values.every(text) && !Object.hasOwn(a.constraints, 'min') && !Object.hasOwn(a.constraints, 'max'));
        else { ensure(!Object.hasOwn(a.constraints, 'values') && Object.keys(a.constraints).length > 0); for (const v of Object.values(a.constraints)) ensure(Number.isFinite(v) && v >= 0 && (a.type !== 'integer' || Number.isSafeInteger(v) && v >= 1)); ensure(!(a.constraints.min > a.constraints.max)); }
      }
    }
  }
  ensure(Array.isArray(c.localCompatibility) && c.localCompatibility.length <= 12);
  for (const l of c.localCompatibility) {
    keys(l, ['clientType', 'protocolId', 'transport', 'modelVerification', 'features', 'evidence', 'note']);
    ensure(/^[a-z-]+$/.test(l.clientType) && ['chat-completions', 'responses'].includes(l.protocolId) && states.includes(l.transport) && l.modelVerification === 'unknown' && text(l.note));
    keys(l.features, capKeys, []); ensure(Object.values(l.features).every(s => states.includes(s)));
    ensure(Array.isArray(l.evidence) && l.evidence.length > 0 && l.evidence.every(s => /^src\/[a-z0-9/.-]+\.js#[A-Za-z0-9_]+$/.test(s)));
  }
  return true;
}
validateDeepSeekCatalog(snapshot);
const freeze = o => { if (o && typeof o === 'object') { Object.values(o).forEach(freeze); Object.freeze(o); } return o; };
freeze(snapshot);
export function getDeepSeekCatalog() { return structuredClone(snapshot); }

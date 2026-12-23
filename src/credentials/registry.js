// 实例级凭据登记表：纯声明，不做 IO、不执行、不读取配置实例。
//
// 写入语义归这里；外部集成目录保持“只描述”。每次新增可写凭据，必须同时
// 在 credential registry tests 的目录一致性检查里能对上 impact 目标。

const freeze = value => {
  if (Array.isArray(value)) return Object.freeze(value.map(freeze));
  if (value && typeof value === 'object') return Object.freeze(Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, freeze(item)])));
  return value;
};

const MODEL_KEY_SITES = [
  'chat-agent-completion', 'memory-completion', 'growth-synthesis', 'growth-report-generation',
  'observation-generation', 'role-reflection-generation', 'prompt-sample-run', 'personality-phase-generation',
  'privacy-persona-generation', 'privacy-notes-generation', 'private-setting-review', 'private-setting-security-review',
  'greeting-generation', 'day-summary-generation', 'forward-summary', 'subscription-analysis', 'image-judge',
  'vision-execution', 'expression-pilot', 'dsh-fallback-risk-review', 'bilibili-subtitle-summary',
  'avtool-transcript-summary', 'chat-connectivity-test', 'provider-connectivity-test', 'vision-capability-probe'
];

const entries = [
  {
    credentialId: 'model.provider-key',
    label: '模型 Provider Key',
    ownerDomain: 'models',
    authorityRef: 'docs/design/model-execution.md · Provider 凭据解析',
    kind: 'provider-key',
    secretType: 'api-key',
    envFallback: [],
    impact: {
      integrationIds: ['model-chat-completions', 'model-structured-json', 'model-provider-chat-test', 'model-vision-probe', 'model-provider-catalog'],
      callSiteIds: MODEL_KEY_SITES
    },
    managedDependents: ['chat-agent-completion'],
    writable: true,
    verification: 'runtime-health'
  },
  {
    credentialId: 'model.legacy-key',
    label: 'Legacy 模型 API Key',
    ownerDomain: 'models',
    authorityRef: 'docs/design/model-execution.md · Legacy 凭据',
    kind: 'config-path',
    path: 'api.apiKey',
    secretType: 'api-key',
    envFallback: [],
    impact: {
      integrationIds: ['model-chat-completions', 'model-structured-json', 'model-provider-chat-test', 'model-vision-probe', 'model-provider-catalog'],
      callSiteIds: MODEL_KEY_SITES
    },
    managedDependents: ['chat-agent-completion'],
    writable: true,
    verification: 'runtime-health',
    // 选中 Provider 时实际凭据是 dshProviderKeys[id]；此时不展示 legacy 行，避免写被遮蔽的字段。
    visible: cfg => !String(cfg?.api?.provider || '').trim()
  },
  {
    credentialId: 'search.deepseek',
    label: 'DeepSeek 搜索 API Key',
    ownerDomain: 'search',
    authorityRef: 'docs/module-map.md · 联网搜索',
    kind: 'config-path',
    path: 'webSearch.deepseek.apiKey',
    secretType: 'api-key',
    envFallback: ['DEEPSEEK_API_KEY'],
    impact: { integrationIds: ['deepseek-search-api', 'deepseek-responses-search'], callSiteIds: ['deepseek-native-search'] },
    managedDependents: [],
    writable: true,
    verification: 'runtime-health'
  },
  {
    credentialId: 'notification.organizer',
    label: '通知整理器 API Key',
    ownerDomain: 'notifications',
    authorityRef: 'docs/module-map.md · 模型配置',
    kind: 'config-path',
    path: 'taskBridge.notificationOrganizer.apiKey',
    secretType: 'api-key',
    envFallback: ['DEEPSEEK_API_KEY'],
    impact: { integrationIds: ['model-notification-summary'], callSiteIds: ['notification-summary-generation'] },
    managedDependents: ['notification-summary-generation'],
    writable: true,
    verification: 'runtime-health'
  },
  {
    credentialId: 'image.saucenao',
    label: 'SauceNAO API Key',
    ownerDomain: 'media',
    authorityRef: 'docs/module-map.md · 以图搜图',
    kind: 'config-path',
    path: 'imageSearch.saucenao.apiKey',
    secretType: 'api-key',
    envFallback: ['SAUCENAO_API_KEY'],
    impact: { integrationIds: ['image-search-saucenao'], callSiteIds: [] },
    managedDependents: [],
    writable: true,
    verification: 'runtime-health'
  },
  {
    credentialId: 'bilibili.summary',
    label: 'B 站字幕总结 API Key',
    ownerDomain: 'capabilities',
    authorityRef: 'docs/module-map.md · 字幕总结',
    kind: 'config-path',
    path: 'tools.bilibili.summary.apiKey',
    secretType: 'api-key',
    envFallback: [],
    impact: { integrationIds: ['model-chat-completions'], callSiteIds: ['bilibili-subtitle-summary'] },
    managedDependents: [],
    writable: true,
    verification: 'runtime-health'
  }
];

export const CREDENTIAL_REGISTRY = freeze(entries);
const byId = new Map(CREDENTIAL_REGISTRY.map(entry => [entry.credentialId, entry]));

export function credentialEntry(credentialId) {
  return byId.get(String(credentialId || '')) || null;
}

export function valueAt(root, pathText) {
  let node = root;
  for (const key of String(pathText || '').split('.')) {
    if (!node || typeof node !== 'object') return undefined;
    node = node[key];
  }
  return node;
}

const usable = value => typeof value === 'string' ? value.trim() !== '' : Boolean(value);

function hasRef(cfg, credentialId, instanceId = null) {
  const refs = cfg?.credentials?.sealed === true && Array.isArray(cfg.credentials.refs) ? cfg.credentials.refs : [];
  const base = instanceId ? `instance:${credentialId}:${instanceId}` : `instance:${credentialId}`;
  return refs.some(ref => ref === base || (typeof ref === 'string' && ref.startsWith(base + '@')));
}

function configPathPresence(cfg, entry, env) {
  if (usable(valueAt(cfg, entry.path))) return { presence: 'present', source: 'config' };
  for (const name of entry.envFallback) if (String(env?.[name] ?? '').trim()) return { presence: 'present', source: 'env' };
  if (hasRef(cfg, entry.credentialId)) return { presence: 'unavailable', source: 'sealed' };
  return { presence: 'absent', source: null };
}

function providerPresence(cfg, providerId) {
  if (usable(cfg?.dshProviderKeys?.[providerId])) return { presence: 'present', source: 'config' };
  const provider = (Array.isArray(cfg?.providers) ? cfg.providers : []).find(item => String(item?.id) === providerId);
  if (usable(provider?.apiKey)) return { presence: 'present', source: 'legacy' };
  if (hasRef(cfg, 'model.provider-key', providerId)) return { presence: 'unavailable', source: 'sealed' };
  return { presence: 'absent', source: null };
}

function row(entry, extra) {
  return {
    credentialId: entry.credentialId,
    instanceId: extra.instanceId || null,
    label: extra.instanceLabel ? `${entry.label} · ${extra.instanceLabel}` : entry.label,
    ownerDomain: entry.ownerDomain,
    authorityRef: entry.authorityRef,
    kind: entry.kind,
    secretType: entry.secretType,
    writable: entry.writable === true,
    reason: extra.reason || null,
    presence: extra.presence,
    source: extra.source,
    envFallback: entry.envFallback,
    impact: {
      integrationIds: entry.impact.integrationIds,
      callSiteIds: entry.impact.callSiteIds,
      callSiteCount: entry.impact.callSiteIds.length
    },
    managedDependents: entry.managedDependents,
    requiresRepublish: entry.managedDependents.length > 0
  };
}

// 只读投影。模型 Provider 凭据按现有 Provider 逐条实例化；Provider 目录是权威，
// 不在目录里的 dshProviderKeys 条目不在这里猜端点，也不提供写入。
export function listCredentialReadModel(cfg, env = process.env) {
  const rows = [];
  for (const entry of CREDENTIAL_REGISTRY) {
    if (entry.visible && !entry.visible(cfg)) continue;
    if (entry.kind === 'provider-key') {
      const providers = Array.isArray(cfg?.providers) ? cfg.providers : [];
      for (const provider of providers) {
        const providerId = String(provider?.id || '').trim();
        if (!providerId) continue;
        const state = providerPresence(cfg, providerId);
        rows.push(row(entry, {
          instanceId: providerId,
          instanceLabel: String(provider?.name || provider?.displayName || providerId),
          presence: state.presence,
          source: state.source
        }));
      }
      continue;
    }
    const state = configPathPresence(cfg, entry, env);
    rows.push(row(entry, { presence: state.presence, source: state.source }));
  }
  return rows;
}

export function findCredentialRow(cfg, credentialId, instanceId = null, env = process.env) {
  return listCredentialReadModel(cfg, env).find(item =>
    item.credentialId === credentialId && String(item.instanceId || '') === String(instanceId || '')) || null;
}

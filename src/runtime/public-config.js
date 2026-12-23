// Public configuration adapter (L3): in-memory synthetic configuration only.
//
// Unifies the configuration contract needed by the migrated original chat loop,
// model/prompt/memory core and tool runtime. It never reads private repository
// config files, credentials or production data directories.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Default temp location for the public chat adapter. Path only: importing this
// module (or any public API entry that depends on it) must not read
// AMADEUS_DATA_DIR or create directories as an import side effect.
export const DATA_DIR = path.join(os.tmpdir(), 'amadeus-phase04-public-data');

const BASE_DEFAULTS = {
  ownerId: '',
  allow: { groups: [], private: [] },
  deny: { groups: [], private: [] },
  allowAllWhenEmpty: false,
  blocklist: {},
  globalBlocklist: [],
  api: {
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: '',
    model: 'synthetic-model',
    provider: '',
    fallbackModels: [],
    maxRounds: 12,
    temperature: 0.7,
    timeoutMs: 15000,
    responseHeadersTimeoutMs: 60000,
    responseBodyTimeoutMs: 30000
  },
  providers: [],
  dshProviderKeys: {},
  persona: { botName: 'Assistant', roleText: '', trustedRoleText: '', userOverlay: null },
  personaByChat: {},
  store: {
    contextTier: 4,
    historyCount: 40,
    allCount: 40,
    keywords: [],
    randomPercent: 0,
    promptMessageMaxChars: 4000,
    contextBudget: {},
    promptAnchor: { enabled: false },
    logicalDayGapMinutes: 90,
    logicalDayTimeZone: 'Asia/Shanghai',
    toolExecution: {}
  },
  chatActive: { enabled: false, ttlMinutes: 30 },
  trace: { enabled: false, maxSpans: 128, sampleRate: 1 },
  vision: { maxImagePartsPerRequest: 7, invocation: { enabled: false, chatPath: false } },
  tools: { enabled: true, crossChatSend: false, categories: {}, overrides: {}, execution: {} },
  skills: {},
  localCapability: { enabled: false },
  forward: {
    context: { untrustedNotice: true, maxInlineTokens: 2000 },
    read: { allowRefetch: false }
  },
  sticker: { enabled: true, encourage: 1, promptMaxStickers: 10 },
  webSearch: { enabled: true },
  memory: { consolidateEnabled: false, impressionUpdate: {} }
};

export const DEFAULT_CONFIG = Object.freeze(structuredClone(BASE_DEFAULTS));

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function deepMerge(base, patch) {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch === undefined ? base : patch;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, '__replace__')) {
      out[key] = structuredClone(value.__replace__);
    } else {
      out[key] = isPlainObject(value) && isPlainObject(base[key])
        ? deepMerge(base[key], value)
        : (isPlainObject(value) ? deepMerge({}, value) : (Array.isArray(value) ? structuredClone(value) : value));
    }
  }
  return out;
}

let runtimeConfig = structuredClone(BASE_DEFAULTS);
let revision = 1;

export function setRuntimeConfig(next) {
  runtimeConfig = isPlainObject(next)
    ? deepMerge(structuredClone(BASE_DEFAULTS), structuredClone(next))
    : structuredClone(BASE_DEFAULTS);
  revision += 1;
  return runtimeConfig;
}

export function setConfig(next = {}) {
  return setRuntimeConfig(next);
}

export function resetConfig() {
  runtimeConfig = structuredClone(BASE_DEFAULTS);
  revision += 1;
  return runtimeConfig;
}

export function getConfig() {
  return runtimeConfig;
}

function readConfigPath(root, dottedPath, fallback = undefined) {
  const parts = String(dottedPath ?? '').split('.').filter(Boolean);
  let cursor = root;
  for (const part of parts) {
    if (cursor === null || cursor === undefined || typeof cursor !== 'object' || !(part in cursor)) return fallback;
    cursor = cursor[part];
  }
  return cursor === undefined ? fallback : cursor;
}

export function getConfigValue(dottedPath, fallback = undefined) {
  return readConfigPath(runtimeConfig, dottedPath, fallback);
}

/**
 * 把公开内存配置适配成显式 configProvider/app/live 端口，供正式实例 Registry、
 * ToolRuntime 与 SkillManager 显式注入；不读私有配置/环境/磁盘。
 * @param {{getConfig?: () => object}} [options]
 */
export function createPublicConfigProvider(options = {}) {
  const source = typeof options?.getConfig === 'function' ? options.getConfig : getConfig;
  const snapshot = () => {
    const value = source();
    return value && typeof value === 'object' ? value : {};
  };
  const read = (dottedPath, fallback = undefined) => readConfigPath(snapshot(), dottedPath, fallback);
  const app = Object.freeze({
    read: (dottedPath, fallback = undefined) => read(dottedPath, fallback),
    snapshot
  });
  const live = Object.freeze({
    read: (dottedPath, fallback = undefined) => read(dottedPath, fallback)
  });
  return Object.freeze({ app, live });
}

export function updateConfig(patch) {
  runtimeConfig = deepMerge(runtimeConfig, patch);
  revision += 1;
  return runtimeConfig;
}

export function getConfigState() {
  return { backend: 'memory', versionScope: 'process', revision, ready: true };
}

export async function getManagedConsumptionStore() {
  return null;
}

export function getDataDir() {
  const dir = process.env.AMADEUS_DATA_DIR || DATA_DIR;
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function personaForChat(chatKey, { config = null } = {}) {
  const cfg = config || runtimeConfig;
  const base = cfg.persona || {};
  const scoped = cfg.personaByChat?.[String(chatKey ?? '')];
  const merged = scoped && typeof scoped === 'object' ? { ...base, ...scoped } : { ...base };
  if (!merged.botName) merged.botName = 'Assistant';
  return merged;
}

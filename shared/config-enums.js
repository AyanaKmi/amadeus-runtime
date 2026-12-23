// Single source for cross-end configuration/UI enums and persisted defaults.
// Pure declarations only: no I/O, no Electron/DOM/runtime imports.

export const THINKING_MODES = Object.freeze(['off', 'auto', 'on']);
export const THINKING_EFFORTS = Object.freeze(['off', 'low', 'medium', 'high', 'xhigh', 'max']);
// The global settings field also accepts '' (default), as validated by
// src/models/model-config-validator.js and defaulted in src/runtime/config.js.
export const THINKING_EFFORT_CONFIG_VALUES = Object.freeze(['', ...THINKING_EFFORTS]);
export const THINKING_EFFORT_OPTIONS = Object.freeze([
  Object.freeze({ value: '', label: '默认' }),
  ...THINKING_EFFORTS.map(value => Object.freeze({ value, label: value }))
]);

export const SEARCH_PROVIDER_BUILTINS = Object.freeze([
  'bing', 'deepseek', 'deepseek-search', 'zhipu', 'bocha', 'baidu', 'metaso'
]);
export const SEARCH_PROVIDER_CUSTOM_PREFIX = 'custom:';
export const SEARCH_PROVIDER_CUSTOM_LEGACY = 'custom';
export function searchProviderCustomValue(id) {
  return `${SEARCH_PROVIDER_CUSTOM_PREFIX}${String(id ?? '')}`;
}
export function isSearchProviderValue(value) {
  if (typeof value !== 'string') return false;
  if (SEARCH_PROVIDER_BUILTINS.includes(value)) return true;
  if (value === SEARCH_PROVIDER_CUSTOM_LEGACY) return true;
  return value.startsWith(SEARCH_PROVIDER_CUSTOM_PREFIX)
    && value.length > SEARCH_PROVIDER_CUSTOM_PREFIX.length;
}

export const CONTEXT_BUDGET_STRATEGIES = Object.freeze(['budget', 'count']);
// Single context budget default table shared by the persisted store config
// domain and the pure prompt budget resolver. hardInputTokens = 0 disables the
// optional hard input cap.
export const CONTEXT_BUDGET_DEFAULTS = Object.freeze({
  strategy: 'budget',
  totalTokens: 20000,
  reserveOutputTokens: 1200,
  hardInputTokens: 0,
  historyRatio: 0.6,
  memoryRatio: 0.15,
  minRecentMessages: 4
});

// Single persisted model request/config defaults table shared by the models
// config domain and the pure model request defaults module.
export const MODELS_DEFAULTS = {
  api: {
    baseUrl: '',
    apiKey: '',
    model: '',
    provider: '',
    fallbackModels: [],
    visionModel: '',
    videoModel: '',
    videoMode: 'auto',
    vision: true,
    video: false,
    temperature: 0.8,
    maxRounds: 12,
    timeoutMs: 180000,
    responseHeadersTimeoutMs: 60000,
    responseBodyTimeoutMs: 30000,
    thinkingMode: 'auto',
    thinkingEffort: '',
    thinkingBudget: 0,
    priceInputPerM: 0,
    priceOutputPerM: 0,
    priceCachedPerM: 0,
    useOfficialPrice: true,
    modelPrices: {}
  },
  providers: [],
  dshProviderKeys: {},
  providersSourceYaml: ''
};

// UI preferences persisted contract (shared by electron/ui-preferences-schema.js
// and shared appearance schema). Preview-only UI fields are not
// part of this persisted contract.
export const UI_PREFERENCES_VERSION = 2;
export const UI_PREFERENCES_MAX_BYTES = 16 * 1024;
export const APPEARANCE_SCALE_STEPS = Object.freeze(['100', '110', '120']);
export const APPEARANCE_THEME_VALUES = Object.freeze(['teal', 'sky', 'coral', 'amber']);
export const APPEARANCE_FONT_VALUES = Object.freeze(['system', 'sans', 'mono']);
export const APPEARANCE_DENSITY_VALUES = Object.freeze(['comfortable', 'compact']);
export const APPEARANCE_PERSISTED_DEFAULTS = Object.freeze({
  scale: '100',
  theme: 'sky',
  font: 'system',
  density: 'comfortable',
  spacing: 12
});
export const APPEARANCE_PERSISTED_KEYS = Object.freeze(['scale', 'theme', 'font', 'density', 'spacing']);
export const APPEARANCE_SPACING_RANGE = Object.freeze({ min: 8, max: 20 });

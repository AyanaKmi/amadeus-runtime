// Pure configuration domain spec: models, providers, provider keys, provider source YAML.
import { MODELS_DEFAULTS, THINKING_MODES } from '../../../shared/config-enums.js';
import { buildFields } from './spec-helpers.js';

export { MODELS_DEFAULTS };

export const MODELS_SPEC = Object.freeze({
  name: 'models',
  roots: ['api', 'providers', 'dshProviderKeys', 'providersSourceYaml'],
  valueMode: 'slice',
  source: 'src/runtime/config-domains/models.js',
  defaults: MODELS_DEFAULTS,
  fields: buildFields(MODELS_DEFAULTS, {
    overrides: {
      'api.fallbackModels': { type: 'list' },
      'api.videoMode': { type: 'enum', values: ['auto', 'native', 'frames', 'off'] },
      'api.thinkingMode': { type: 'enum', values: [...THINKING_MODES] },
      'api.modelPrices': { type: 'object' },
      'api.maxRounds': { type: 'integer', min: 1, max: 200 },
      'api.timeoutMs': { type: 'integer', min: 1 },
      'api.apiKey': { type: 'string', trim: false },
      'api.baseUrl': { type: 'string', trim: false },
      'api.model': { type: 'string', trim: false },
      providers: { type: 'list' },
      dshProviderKeys: { type: 'object' },
      providersSourceYaml: { type: 'string', trim: false }
    }
  }),
  extensionNamespaces: ['models root objects unknown keys (preserved); array/map entry shapes are dynamic instance data']
});

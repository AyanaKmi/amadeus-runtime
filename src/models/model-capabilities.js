import { isPositiveSafeInteger } from '../kernel/numbers.js';
// Pure model capability judgments: no configuration reads, I/O, timers or
// network. Capability facts have three distinct sources:
//   - probe: observed runtime result (e.g. persisted config.modelVision verdict);
//   - declared: explicit provider/model capability declaration (e.g. provider
//     config modelCapabilities or a provider catalog descriptor);
//   - docs: built-in static documentation defaults (model-vision-docs).
// Precedence for a decisive verdict is probe > declared > docs > unknown.
// Unknown never equals unsupported and never closes vision routing.

export const VISION_VERDICTS = Object.freeze(['vision', 'no-vision', 'unknown']);

export function normalizeVisionModelId(model) {
  return String(model ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Model ID lookup keys with slash-prefix suffixes removed from left to right,
 * e.g. nvidia/deepseek-ai/model -> [nvidia/deepseek-ai/model, deepseek-ai/model, model].
 */
export function modelIdKeys(model) {
  const normalized = normalizeVisionModelId(model).replace(/^\/+|\/+$/g, '');
  if (!normalized) return [];
  const parts = normalized.split('/').filter(Boolean);
  const keys = [];
  for (let index = 0; index < parts.length; index += 1) keys.push(parts.slice(index).join('/'));
  return [...new Set(keys)];
}

export function normalizeVisionVerdict(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : value;
  return normalized === 'vision' || normalized === 'no-vision' ? normalized : 'unknown';
}

/** Decode the vision verdict from a flat or nested capability declaration. */
export function declaredVisionVerdict(declaration) {
  if (declaration === true || declaration === false) return declaration ? 'vision' : 'no-vision';
  if (typeof declaration === 'string') return normalizeVisionVerdict(declaration);
  if (!declaration || typeof declaration !== 'object') return 'unknown';
  const nested = declaration.capabilities && typeof declaration.capabilities === 'object'
    ? declaration.capabilities : null;
  const raw = declaration.visionVerdict ?? declaration.verdict ?? declaration.vision
    ?? nested?.visionVerdict ?? nested?.verdict ?? nested?.vision;
  if (raw === true || raw === false) return raw ? 'vision' : 'no-vision';
  return typeof raw === 'string' ? normalizeVisionVerdict(raw) : 'unknown';
}

/**
 * Find an explicit provider-level model capability declaration. Declarations
 * for models absent from provider.models are ignored so stale/removed models
 * never inherit capability facts.
 */
function findDeclaredModelCapability(provider, modelId) {
  const capabilities = provider?.modelCapabilities;
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) return null;
  const targetKeys = modelIdKeys(modelId);
  if (!targetKeys.length) return null;
  const models = Array.isArray(provider?.models) ? provider.models : null;
  if (models && !models.some(model => modelIdKeys(model).some(key => targetKeys.includes(key)))) return null;
  const entries = Object.entries(capabilities);
  const exactId = normalizeVisionModelId(modelId);
  const found = entries.find(([key]) => normalizeVisionModelId(key) === exactId)
    ?? entries.find(([key]) => modelIdKeys(key).some(key => targetKeys.includes(key)));
  return found ? found[1] : null;
}

export function declaredProviderVisionVerdict(provider, modelId) {
  return declaredVisionVerdict(findDeclaredModelCapability(provider, modelId));
}

const capabilityStatus = value => value === true ? 'supported' : value === false ? 'unsupported'
  : value === 'supported' || value === 'unsupported' ? value : 'unknown';

/**
 * Normalize an explicit provider model capability declaration. Returns null when
 * no declaration exists (distinct from a declaration containing only unknowns).
 */
export function declaredProviderModelCapability(provider, modelId) {
  const raw = findDeclaredModelCapability(provider, modelId);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const nested = raw.capabilities && typeof raw.capabilities === 'object' && !Array.isArray(raw.capabilities)
    ? raw.capabilities : {};
  const status = (...values) => capabilityStatus(values.find(value => value !== undefined && value !== null));
  const integer = (...values) => {
    const value = values.find(v => v != null);
    return isPositiveSafeInteger(value) ? value : null;
  };
  return {
    vision: declaredVisionVerdict(raw),
    text: status(raw.text, raw.inputText, nested.text, nested.inputText),
    toolCalls: status(raw.toolCalls, raw.tools, nested.toolCalls, nested.tools),
    jsonOutput: status(raw.jsonOutput, raw.structuredOutput, nested.jsonOutput, nested.structuredOutput),
    contextWindowTokens: integer(raw.contextWindowTokens, raw.contextWindow, nested.contextWindowTokens, nested.contextWindow),
    maxOutputTokens: integer(raw.maxOutputTokens, nested.maxOutputTokens)
  };
}

/** Merge explicit/probe/static sources into one verdict plus its evidence source. */
export function resolveVisionCapability({ probeVerdict, declaredVerdict, docsVerdict } = {}) {
  const probe = normalizeVisionVerdict(probeVerdict);
  if (probe !== 'unknown') return { verdict: probe, source: 'probe' };
  const declared = normalizeVisionVerdict(declaredVerdict);
  if (declared !== 'unknown') return { verdict: declared, source: 'declared' };
  const docs = normalizeVisionVerdict(docsVerdict);
  if (docs !== 'unknown') return { verdict: docs, source: 'docs' };
  return { verdict: 'unknown', source: 'unknown' };
}

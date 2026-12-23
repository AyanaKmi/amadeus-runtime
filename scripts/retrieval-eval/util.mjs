export function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

export const SOURCE_LAYERS = ['L1', 'L2', 'L3', 'L4'];

export const SOURCE_LAYER_DESCRIPTIONS = Object.freeze({
  L1: 'Owner/human manually annotated gold queries',
  L2: 'Real query with directly verifiable evidence (authorized, desensitized)',
  L3: 'Machine-assisted, grounded self-authored public-domain corpus queries with independent structural review (not human gold)',
  L4: 'Synthetic regression fixture queries',
});

/**
 * Resolve a query's provenance layer (L1-L4).
 * Explicit query.layer/sourceLayer wins; otherwise inferred from sourceKind.
 * Legacy synthetic fixtures resolve to L4.
 */
export function resolveSourceLayer(query) {
  const explicit = query?.sourceLayer ?? query?.layer;
  if (SOURCE_LAYERS.includes(explicit)) return explicit;
  switch (query?.sourceKind) {
    case 'human_confirmed':
      return 'L1';
    case 'real_desensitized':
      return 'L2';
    case 'machine_assisted':
      return 'L3';
    case 'synthetic':
    default:
      return 'L4';
  }
}

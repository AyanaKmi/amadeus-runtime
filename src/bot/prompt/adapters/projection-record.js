import { noteObservation, describeObservation, observationScope } from '../../../observability/operation-context.js';

// Optional collector; callers pass exactly the content they already rendered.
export function projectionSource(sourceKind, value, reference) {
  if (!observationScope()) return;
  noteObservation('projection.source', { sourceKind, content: describeObservation(value), reference: describeObservation(reference) });
}

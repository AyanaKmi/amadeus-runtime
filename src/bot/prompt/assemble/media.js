// Public neutral platform adapter for media visibility descriptions.
// Shared algorithm lives in media-core.js; only the platform label is public-specific.
import { createMediaAssembly } from './media-core.js';
import { normalizePositiveIntegerTrunc } from '../../../kernel/numbers.js';

const core = createMediaAssembly({
  platformLabel: 'LocalChannel',
  normalizePositiveInteger: value => normalizePositiveIntegerTrunc(value)
});

export const {
  MEDIA_STATES,
  GIF_UNVERIFIED,
  FORWARD_SOURCES,
  describePreparedMedia,
  summarizeMediaStates,
  describeImagePlan,
  describePreparedResults,
  describeSubmittedMedia,
  describeForwardRead,
  forwardCardProvenance
} = core;

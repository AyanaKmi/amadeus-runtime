// Public neutral platform adapter for prompt identity projection.
// Shared algorithm: identity-core.js (same-source formal core). Only the
// platform label bundle is public-specific.
import { createPromptIdentity as createPromptIdentityCore } from './identity-core.js';

export { promptDisplayName } from './identity-core.js';

export const PUBLIC_PROMPT_PLATFORM_LABEL = 'LocalChannel';

export function createPromptIdentity(input = {}) {
  return createPromptIdentityCore({ platformLabel: PUBLIC_PROMPT_PLATFORM_LABEL, ...input });
}

// Pure configuration domain spec: local event subscriptions.
import { buildFields } from './spec-helpers.js';

// Persisted digest schedule/delivery defaults. Shared with
// the private subscriptions delivery module so the consumer and config domain cannot drift.
export const SUBSCRIPTIONS_DIGEST_DEFAULTS = {
  enabled: true, atLocal: '09:00', eveningAtLocal: '18:00', maxEvents: 20, maxChars: 1500,
  retryMinutes: 30, image: 'auto', imageMinEntries: 3
};

export const SUBSCRIPTIONS_DEFAULTS = {
  subscriptions: {
    enabled: false,
    delivery: {
      enabled: false, intervalSec: 60, maxPerTick: 5, maxAttempts: 3, quietHours: null,
      messageBudget: { owner: 20, group: 20 },
      digest: { ...SUBSCRIPTIONS_DIGEST_DEFAULTS }
    },
    network: { profiles: {} },
    scope: { limits: { perGroup: 80, perActor: 20, perActorPerDay: 20 }, groupNetworks: ['direct'] },
    budget: { maxBytesPerDay: 0, maxChecksPerDay: 0 },
    credentials: {},
    analysis: { enabled: false, intervalSec: 120, maxPerTick: 3, maxPerDay: 30, minScore: 50, suppressKeepFalse: true }
  }
};

export const SUBSCRIPTIONS_SPEC = Object.freeze({
  name: 'subscriptions',
  roots: ['subscriptions'],
  valueMode: 'slice',
  source: 'src/runtime/config-domains/subscriptions.js',
  defaults: SUBSCRIPTIONS_DEFAULTS,
  fields: buildFields(SUBSCRIPTIONS_DEFAULTS, {
    overrides: {
      'subscriptions.delivery.quietHours': { type: 'list', nullable: true },
      'subscriptions.network.profiles': { type: 'object' },
      'subscriptions.scope.groupNetworks': { type: 'list' },
      'subscriptions.credentials': { type: 'object' },
      'subscriptions.delivery.intervalSec': { type: 'integer', min: 1 },
      'subscriptions.delivery.maxPerTick': { type: 'integer', min: 1 },
      'subscriptions.delivery.maxAttempts': { type: 'integer', min: 1 },
      'subscriptions.analysis.intervalSec': { type: 'integer', min: 1 }
    }
  }),
  extensionNamespaces: ['subscriptions root objects unknown keys (preserved); profiles/credentials entry contents are dynamic instance data']
});

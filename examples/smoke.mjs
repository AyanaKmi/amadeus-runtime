import assert from 'node:assert/strict';
import { validateModelConfigCombination } from '../src/models/model-config-validator.js';
import { PROMPT_LAYER_DEFS } from '../src/bot/prompt/contract/layers.js';
import { composePromptLayer, promptLayersText } from '../src/bot/prompt/assemble/layers.js';
import { SkillRegistry } from '../src/capabilities/extensions/skills/registry.js';
import { resolveBudget } from '../src/runtime/model-execution/budget-resolver.js';

const snapshot = {
  api: { model: 'deepseek-fixture', baseUrl: 'https://api.deepseek.com', temperature: 0, thinkingEffort: 'high', timeoutMs: 8000 },
  memory: { useChatModel: true },
  taskBridge: { notificationOrganizer: { model: 'deepseek-flash' } },
  dshFallback: { reviewModel: 'review-fixture' }
};
const validation = validateModelConfigCombination({
  callSiteId: 'growth-synthesis',
  scope: 'deterministic-subset',
  snapshot
});
assert.equal(validation.status, 'VALID');
assert.deepEqual(PROMPT_LAYER_DEFS.map((layer) => layer.id), ['identity', 'safety', 'tools', 'personal', 'dynamic']);

const text = promptLayersText([
  composePromptLayer({
    id: 'identity',
    segments: [{ id: 'identity.base', content: '<PERSONA_PROMPT>' }]
  })
]);
assert.ok(text.includes('<PERSONA_PROMPT>'));

const registry = new SkillRegistry();
const registered = registry.register({ manifest: { id: 'placeholder-skill' } });
assert.equal(registered.ok, true);
assert.ok(registry.has('placeholder-skill'));

const budget = resolveBudget({ purposeId: 'growth', model: 'deepseek-v4-flash' });
assert.ok(budget.effective.maxTokens >= budget.declared.maxTokens);

console.log('SMOKE OK');

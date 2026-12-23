import assert from 'node:assert/strict';
import {
  PROMPT_BUCKETS, SYSTEM_BUCKETS, validatePlan, validateContracts, contractOf, isLastSystemBucket
} from '../src/bot/prompt/contract/plan.js';
import { PROMPT_LAYER_DEFS } from '../src/bot/prompt/contract/layers.js';
import { composePromptLayer, promptLayersText } from '../src/bot/prompt/assemble/layers.js';

assert.deepEqual(PROMPT_BUCKETS.map((bucket) => bucket.id), ['B0', 'B1', 'B2', 'B3', 'B4', 'B5']);
assert.deepEqual(SYSTEM_BUCKETS, ['B0', 'B1', 'B2', 'B3', 'B4']);
assert.equal(isLastSystemBucket('B4'), true);
assert.equal(isLastSystemBucket('B3'), false);
assert.deepEqual(validatePlan(), []);
assert.deepEqual(validateContracts(), []);
assert.equal(contractOf('identity.base').runtimeFact, true);
assert.equal(contractOf('not.a.segment'), null);
assert.deepEqual(PROMPT_LAYER_DEFS.map((layer) => layer.id), ['identity', 'safety', 'tools', 'personal', 'dynamic']);

const text = promptLayersText([
  composePromptLayer({ id: 'identity', segments: [{ id: 'identity.base', content: '<PERSONA_PROMPT>' }] })
]);
assert.ok(text.includes('<PERSONA_PROMPT>'));
console.log('PASS prompt contract and placeholder layer composition');

import assert from 'node:assert/strict';
import { PLACEHOLDER_TOKENS, placeholderPromptLayers, renderPlaceholderPrompt } from '../src/bot/prompt/placeholders.js';

for (const token of Object.values(PLACEHOLDER_TOKENS)) {
  assert.ok(token.startsWith('<') && token.endsWith('>'), `token must be a placeholder: ${token}`);
}
const layers = placeholderPromptLayers();
assert.deepEqual(layers.map((layer) => layer.id), ['identity', 'safety', 'tools', 'personal', 'dynamic']);
const text = renderPlaceholderPrompt();
for (const token of Object.values(PLACEHOLDER_TOKENS)) {
  assert.ok(text.includes(token), `rendered prompt missing ${token}`);
}
console.log('PASS placeholder prompt generator only emits placeholders');

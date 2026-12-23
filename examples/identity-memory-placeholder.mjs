import assert from 'node:assert/strict';
import { makeAccountRef, makeProvisionalIdentity } from '../src/identity/references.js';
import { emptyState, cleanText, purgeMaterials } from '../src/bot/growth/schema.js';
import { generationDecision, reviewSettings } from '../src/bot/review/policy.js';

// 最小占位示例：只使用合成标识和占位内容，不代表真实用户或人设。
const account = makeAccountRef({ platform: 'example', id: '<PLATFORM_UID>' });
const provisional = makeProvisionalIdentity({
  platform: 'example',
  displayName: '<MEMBER_NICKNAME>',
  source: { chatKey: 'local:<OWNER_ID>', mid: '<MESSAGE_ID>' }
});
assert.equal(account.id, '<PLATFORM_UID>');
assert.equal(provisional.displayName, '<MEMBER_NICKNAME>');

const state = emptyState();
state.materials.push({ id: '<MATERIAL_ID>', sourceKey: '<SOURCE_KEY>', timestamp: 1 });
state.episodes.push({ id: '<EPISODE_ID>', evidence: [{ materialId: '<MATERIAL_ID>' }] });
state.insights.push({ id: '<INSIGHT_ID>', evidenceIds: ['<EPISODE_ID>'], counterEvidenceIds: [], supersedesId: null, replacementId: null });
assert.ok(cleanText('<CHAT_EXCERPT>').length > 0);
assert.deepEqual(purgeMaterials(state, new Set(['<MATERIAL_ID>']), 2), { materials: 1, episodes: 1, insights: 1 });

const snapshot = {
  kind: 'digest',
  fingerprint: '<FINGERPRINT>',
  items: [{ type: 'material', ref: '<MATERIAL_ID>', stamp: '<STAMP>', time: 1 }],
  manifest: { entries: [{ type: 'material', ref: '<MATERIAL_ID>', stamp: '<STAMP>', time: 1 }] }
};
assert.equal(generationDecision(snapshot, null, reviewSettings({ enabled: true, minMaterials: 2 }), 2, false).reason, 'manual');

console.log('IDENTITY/MEMORY PLACEHOLDER OK');

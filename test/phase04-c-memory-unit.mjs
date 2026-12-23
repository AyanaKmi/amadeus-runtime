// C04 Memory migration offline validation.
// Isolated temporary SQLite/JSON stores and synthetic impressions only; no real
// persona data, no real data/ directory, no remote model.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setConfig, resetConfig } from '../src/runtime/public-config.js';
import {
  normalizeProfileEntry, normalizeProfileList, profileScopeFields, profileScopeKey,
  deriveProfileFromMember, activeRecent, staleStable, parseProfileJson,
  validateRecentOutput, validateStableOutput, profileLines, ageLabel, normKey
} from '../src/bot/memory/profile.js';
import { MemoryImpressionUpdater, MEMORY_UPDATE_DEFAULTS } from '../src/bot/memory/updater.js';
import { MemoryStore } from '../src/bot/memory/memory.js';
import { MemoryStore as CoreMemoryStore } from '../src/bot/memory/store.js';
import { createMemoryIdentityLookup } from '../src/bot/chat/memory-identity-lookup.js';
import { createMemoryProvider } from '../src/bot/chat/memory-context-provider.js';
import { openMemoryStorageSync, MEMORY_TABLES } from '../src/storage/memory/index.js';

let checks = 0;
const check = async (name, fn) => {
  await fn();
  checks += 1;
  console.log('PASS', name);
};

const T0 = Date.UTC(2026, 11, 18, 9, 0, 0);
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-c-memory-'));

try {
  await check('1 profile normalization, scopes, recency and evidence validation (pure)', () => {
    const entry = normalizeProfileEntry({ content: '  likes   synthetic tea  ', evidence: [{ mid: '10', at: T0 }, { mid: '', at: 0 }], confidence: 2 }, { now: T0, kind: 'stable' });
    assert.equal(entry.content, 'likes synthetic tea');
    assert.equal(entry.kind, 'stable');
    assert.equal(entry.confidence, 1);
    assert.equal(entry.evidence[0].mid, '10');
    assert.equal(entry.pinned, false);
    assert.equal(normalizeProfileEntry({ content: '   ' }), null);
    const list = normalizeProfileList([
      { content: 'same' }, { content: 'SAME' }, { content: 'other', scopeId: 'scope_a' }, { content: 'other', scopeId: 'scope_b' }
    ], { now: T0, max: 5 });
    assert.equal(list.length, 3);
    assert.deepEqual(profileScopeFields({ scopeId: 'scope_a' }), { scopeId: 'scope_a' });
    assert.deepEqual(profileScopeFields({ scopeIds: ['scope_b', 'scope_a', 'scope_a'] }), { scopeIds: ['scope_a', 'scope_b'] });
    assert.deepEqual(profileScopeFields({ crossScope: true }), { crossScope: true });
    assert.equal(profileScopeKey({ scopeIds: ['scope_b', 'scope_a'] }), 'multi:scope_a,scope_b');
    assert.equal(profileScopeKey({ crossScope: true }), 'cross');
    assert.equal(profileScopeKey({}), 'legacy');
    const derived = deriveProfileFromMember({ impressions: [{ content: 'derived note', scopeId: 'scope_a' }] }, { now: T0 });
    assert.equal(derived.stable.length, 1);
    assert.deepEqual(derived.recent, []);
    const active = activeRecent([{ content: 'fresh', createdAt: T0 }, { content: 'old', expiresAt: T0 - 1 }], { now: T0 });
    assert.deepEqual(active.map(e => e.content), ['fresh']);
    const stale = staleStable([{ content: 'stale', lastConfirmedAt: T0 - 100 * 24 * 3600 * 1000 }, { content: 'pinned', pinned: true }], { now: T0 });
    assert.deepEqual(stale.map(e => e.content), ['stale']);
    assert.match(ageLabel({ createdAt: T0 - 3600 * 1000 }, T0), /小时|Сʱ/);
    assert.ok(profileLines([{ content: 'line' }], { now: T0 }).join('\n').includes('line'));
    const parsed = parseProfileJson('```json\n{"recent":[{"content":"x","evidenceMid":"10"}]}\n```');
    assert.equal(parsed.recent[0].content, 'x');
    const valid = validateRecentOutput(
      { recent: [{ content: 'evidenced', evidenceMid: '10' }, { content: 'no evidence', evidenceMid: '99' }], stableCandidates: [{ content: 'candidate', evidenceMid: '10' }] },
      { now: T0, evidenceMids: new Set(['10']) }
    );
    assert.deepEqual(valid.recent.map(e => e.content), ['evidenced']);
    assert.deepEqual(valid.candidates.map(e => e.content), ['candidate']);
    const stable = validateStableOutput({ stable: ['known', 'unknown'] }, { now: T0, known: new Set([normKey('known')]) });
    assert.deepEqual(stable.map(e => e.content), ['known']);
    assert.equal(validateStableOutput({}, { now: T0, known: new Set() }), null);
  });

  await check('2 SQLite memory storage in temp dir: members, impressions, profiles, update state', () => {
    const dir = path.join(tmpRoot, 'sqlite');
    fs.mkdirSync(dir, { recursive: true });
    const handle = openMemoryStorageSync({ dataDir: dir, file: path.join(dir, 'memory.db') });
    try {
      assert.equal(handle.backend, 'sqlite');
      assert.ok(Array.isArray(MEMORY_TABLES));
      const chatKey = 'group:100';
      const put1 = handle.repo.putMember({
        chatKey, userId: '20001', name: 'Alice',
        impressions: [{ content: 'likes synthetic tea', createdAt: T0 }]
      });
      assert.ok(put1.revision >= 1);
      const put2 = handle.repo.putMember({
        chatKey, userId: '20001', name: 'Alice',
        impressions: [{ content: 'likes synthetic tea', createdAt: T0 }, { content: 'prefers short replies', createdAt: T0 + 1 }]
      });
      assert.ok(put2.added >= 1);
      const member = handle.repo.getMember(chatKey, '20001');
      assert.equal(member.impressions.length, 2);
      assert.equal(member.impressions[1].content, 'prefers short replies');
      const cross = handle.repo.userImpressions('20001', { excludeChatKey: 'private:20001' });
      assert.ok(cross.some(item => item.content === 'likes synthetic tea'));
      assert.equal(cross.every(item => item.impressionId.includes(chatKey)), true);
      const history = handle.repo.impressionHistory({ chatKey, userId: '20001' });
      assert.ok(history.length >= 2);
      const profile = handle.repo.putProfile({
        chatKey, memberKey: '20001',
        stable: [{ content: 'stable synthetic fact', kind: 'stable', createdAt: T0, source: 'owner' }],
        recent: [{ content: 'recent synthetic shift', kind: 'recent', createdAt: T0, source: 'refresh' }],
        candidates: [], source: 'owner'
      });
      assert.equal(profile.revision, 1);
      const loadedProfile = handle.repo.getProfile(chatKey, '20001');
      assert.equal(loadedProfile.stable[0].content, 'stable synthetic fact');
      assert.equal(loadedProfile.recent[0].content, 'recent synthetic shift');
      assert.equal(handle.repo.listProfiles(chatKey).length, 1);
      handle.repo.putUpdateState(chatKey, { lastUpdateAt: T0, lastStatus: 'ok', dailyDate: '2026-12-18', dailyCount: 1, watermarks: { '20001': 10 } });
      const state = handle.repo.getUpdateState(chatKey);
      assert.equal(state.lastStatus, 'ok');
      assert.equal(state.watermarks['20001'], 10);
      assert.equal(handle.repo.counts().members, 1);
      assert.equal(handle.repo.memberCount(chatKey), 1);
      assert.deepEqual(handle.repo.listChats(), [chatKey]);
      assert.deepEqual(handle.repo.deleteMember('group:999', '20001'), { deleted: false, memberKey: '20001' });
    } finally { handle.close(); }
    // Reopen same temp db and confirm persistence through the public entry.
    const reopened = openMemoryStorageSync({ dataDir: dir, file: path.join(dir, 'memory.db') });
    try {
      assert.equal(reopened.repo.getMember('group:100', '20001').impressions.length, 2);
      assert.equal(reopened.repo.getProfile('group:100', '20001').stable[0].content, 'stable synthetic fact');
    } finally { reopened.close(); }
  });

  await check('3 MemoryStore with isolated SQLite repository: append/query/format/profile sections', () => {
    const dir = path.join(tmpRoot, 'store');
    fs.mkdirSync(dir, { recursive: true });
    const handle = openMemoryStorageSync({ dataDir: dir, file: path.join(dir, 'memory.db') });
    try {
      resetConfig();
      const memory = new MemoryStore({ repository: handle.repo });
      assert.ok(memory instanceof CoreMemoryStore);
      assert.equal(memory.backend, 'sqlite');
      const chatKey = 'group:100';
      const appended = memory.append(chatKey, 'memberImpression', 'likes synthetic tea', { userId: '20001', target: 'Alice' });
      assert.equal(appended.content, 'likes synthetic tea');
      const other = memory.append('group:200', 'memberImpression', 'other chat only', { userId: '20002', target: 'Bob' });
      assert.equal(other.content, 'other chat only');
      const queried = memory.query(chatKey);
      assert.equal(queried.memberImpression.length, 1);
      assert.equal(queried.memberImpression[0].content, 'likes synthetic tea');
      assert.ok(memory.members(chatKey).some(m => m.userId === '20001' && m.name === 'Alice'));
      assert.ok(memory.formatForPrompt(chatKey, { userIds: ['20001'] }).includes('likes synthetic tea'));
      assert.ok(!memory.formatForPrompt(chatKey).includes('other chat only'));
      const sourceLines = [];
      memory.formatForPrompt(chatKey, { userIds: ['20001'], onSource: (line, ref) => sourceLines.push({ line, ref }) });
      assert.ok(sourceLines.length >= 1);
      assert.equal(sourceLines[0].ref.userId, '20001');
      memory.saveProfile(chatKey, '20001', {
        stable: [{ content: 'stable synthetic fact', kind: 'stable', createdAt: T0, source: 'owner', pinned: true }],
        recent: [{ content: 'recent synthetic fact', kind: 'recent', createdAt: T0, source: 'refresh' }],
        candidates: [], source: 'owner'
      });
      const sections = memory.profileSections(chatKey, { userIds: ['20001'] });
      assert.ok(sections);
      assert.ok(sections.stableText.includes('stable synthetic fact'));
      assert.ok(sections.recentText.includes('recent synthetic fact'));
      assert.ok(memory.profileFor(chatKey, '20001').stable.length === 1);
      memory.markConsolidated(chatKey, T0, ['20001']);
      assert.ok(memory.consolidationState(chatKey).lastConsolidatedAt >= T0);
      const removed = memory.removeMember(chatKey, '20001');
      assert.equal(removed, true);
      assert.equal(memory.query(chatKey).memberImpression.length, 0);
    } finally { handle.close(); }
  });

  await check('4 updater.js uses injected complete + repository, validates evidence and writes profile', async () => {
    const dir = path.join(tmpRoot, 'updater');
    fs.mkdirSync(dir, { recursive: true });
    const handle = openMemoryStorageSync({ dataDir: dir, file: path.join(dir, 'memory.db') });
    try {
      const memory = new MemoryStore({ repository: handle.repo });
      const chatKey = 'group:100';
      memory.append(chatKey, 'memberImpression', 'initial synthetic impression', { userId: '20001', target: 'Alice' });
      const messages = [
        { id: 9, senderId: '20001', text: 'older synthetic message', ts: T0 - 1000 },
        { id: 10, senderId: '20001', text: 'i like synthetic tea', ts: T0 }
      ];
      const store = { recent() { return messages; } };
      const calls = [];
      const complete = async (msgs, meta) => {
        calls.push({ msgs, meta });
        return { message: { content: JSON.stringify({
          recent: [
            { content: 'likes synthetic tea', evidenceMid: '10' },
            { content: 'unverified claim', evidenceMid: '99' }
          ],
          stableCandidates: []
        }) } };
      };
      const config = {
        api: { model: 'synthetic-model', baseUrl: 'http://127.0.0.1:9/v1' },
        memory: { impressionUpdate: { ...MEMORY_UPDATE_DEFAULTS } }
      };
      const updater = new MemoryImpressionUpdater({
        memory, store, complete, getConfig: () => config, now: () => T0,
        isChatBusy: () => false, isScopeManaged: () => false
      });
      handle.repo.putUpdateState(chatKey, { lastStableAt: T0 });
      const result = await updater.runChat(chatKey, { force: true });
      assert.equal(result.status, 'ok', JSON.stringify(result));
      assert.equal(result.updated, 1);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].meta.purpose, 'memory-impression-update');
      assert.ok(calls[0].msgs[1].content.includes('i like synthetic tea'));
      const profile = handle.repo.getProfile(chatKey, '20001');
      assert.equal(profile.recent.length, 1);
      assert.equal(profile.recent[0].content, 'likes synthetic tea');
      assert.equal(profile.recent[0].evidence[0].mid, '10');
      const state = handle.repo.getUpdateState(chatKey);
      assert.equal(state.lastStatus, 'ok');
      assert.equal(state.watermarks['20001'], 10);
      assert.ok(state.dailyCount >= 1);
      // no-model and disabled paths
      const noModel = new MemoryImpressionUpdater({ memory, store, complete: null, getConfig: () => config });
      assert.equal((await noModel.runChat(chatKey, { force: true })).reason, 'no-model');
      const disabled = new MemoryImpressionUpdater({ memory, store, complete, getConfig: () => ({ ...config, memory: { impressionUpdate: { enabled: false } } }) });
      assert.equal((await disabled.runChat(chatKey, { force: true })).reason, 'disabled');
    } finally { handle.close(); }
  });

  await check('5 memory-context-provider controlled recall, pause, scope and member projection', async () => {
    const snapshot = { runId: 'run-1', configRevision: 1, chatKey: 'group:10001', kind: 'group', chatId: '10001', messages: [], triggers: [{ senderRef: '20001', role: 'user', text: 'synthetic trigger' }] };
    const sharedImpression = { id: 'imp-1', sourceChatKey: 'private:20001', content: 'synthetic shared preference', createdAt: T0 };
    const memory = {
      identityRefs() { return []; },
      userImpressions() { return []; },
      formatForPrompt(chatKey, { userIds }) { return `- Alice：synthetic member impression for ${userIds.join(',')}`; },
      profileSections() { return null; },
      readSharedImpressionSource() { return [sharedImpression]; }
    };
    const profiles = {
      ready: true,
      readGroupMemoryShare() { return { allowed: true, version: 3, impressions: [sharedImpression] }; },
      get() { return { globalImpressions: [{ content: 'synthetic private global impression' }] }; }
    };
    const provider = createMemoryProvider(snapshot, { chatId: '10001', memory, profiles, profilesEnabled: true, growth: null }, { observe: false, assemblyId: 'asm-1' });
    assert.ok(provider.crossChatMemory.includes('synthetic shared preference'));
    const contribution = provider.contribution();
    assert.equal(contribution.status, 'ok');
    assert.equal(contribution.reasonCode, 'projections-selected');
    assert.ok(contribution.items.some(i => i.segmentId === 'dynamic.cross-chat-memory'));
    const text = provider.readMembers(['20001'], { segmentId: 'dynamic.memory', onSource: () => {} });
    assert.ok(text.includes('synthetic member impression'));
    assert.equal(provider.readMemberSections(['20001']), null);
    const guard = provider.sharedMemoryGuard({ contributionId: contribution.contributionId }, { segments: [{ segmentId: 'dynamic.cross-chat-memory', contributionIds: [contribution.contributionId], messageIndex: 1 }] }, 1000);
    assert.equal(typeof guard, 'function');
    guard('group:10001', 'send', {});
    assert.throws(() => guard('group:99999', 'send', {}), e => e.code === 'PRIVACY_CHANGED');
    // Revoked share blocks recall.
    const revoked = createMemoryProvider(snapshot, {
      chatId: '10001', memory,
      profiles: { ...profiles, readGroupMemoryShare() { return { allowed: false, version: 4, impressions: [] }; } },
      profilesEnabled: true, growth: null
    }, { observe: false, assemblyId: 'asm-2' });
    assert.equal(revoked.crossChatMemory, '');
    // paused read scope
    const paused = createMemoryProvider(snapshot, { chatId: '10001', memory, profiles, profilesEnabled: true, growth: null }, { observe: false, assemblyId: 'asm-3', paused: true });
    assert.equal(paused.crossChatMemory, '');
    assert.equal(paused.contribution().reasonCode, 'read-scope-derived-paused');
    // profiles disabled
    const disabled = createMemoryProvider(snapshot, { chatId: '10001', memory, profiles, profilesEnabled: false, growth: null }, { observe: false, assemblyId: 'asm-4' });
    assert.equal(disabled.crossChatMemory, '');
    assert.equal(disabled.contribution().status, 'no_match');
    // private chat read: global impressions + group impression visibility
    const privateSnapshot = { runId: 'run-2', configRevision: 1, chatKey: 'private:20001', kind: 'private', chatId: '20001', messages: [], triggers: [] };
    const groupImpression = { id: 'imp-2', sourceChatKey: 'group:10001', content: 'synthetic group impression', createdAt: T0 };
    const privateMemory = {
      ...memory,
      userImpressions() { return [{ chatKey: 'group:10001', impressionId: 'imp-2', content: 'synthetic group impression', createdAt: T0 }]; },
      readSharedImpressionSource() { return [sharedImpression, groupImpression]; }
    };
    const priv = createMemoryProvider(privateSnapshot, { chatId: '20001', memory: privateMemory, profiles, profilesEnabled: true, growth: null }, { observe: false, assemblyId: 'asm-5' });
    assert.ok(priv.crossChatMemory.includes('synthetic private global impression'));
    assert.ok(priv.crossChatMemory.includes('synthetic group impression'));
  });

  await check('6 memory-identity-lookup port injection only, no private identity database', () => {
    // Default port has no PersonService injected.
    assert.equal(createMemoryIdentityLookup(), null);
    const service = {
      resolveAccount(input) {
        return input.id === '20001' ? { personId: 'person-1' } : null;
      }
    };
    const lookup = createMemoryIdentityLookup(service);
    assert.equal(lookup('20001'), 'person-1');
    assert.equal(lookup('not-a-qq'), null);
    assert.equal(lookup('99999'), null);
  });

  await check('7 MemoryStore JSON backend isolated temp data dir (synthetic only)', async () => {
    const dir = path.join(tmpRoot, 'json-data');
    fs.mkdirSync(dir, { recursive: true });
    process.env.AMADEUS_DATA_DIR = dir;
    try {
      const mod = await import(`../src/bot/memory/memory.js?json-test=${Date.now()}`);
      const memory = new mod.MemoryStore();
      assert.ok(memory instanceof CoreMemoryStore);
      assert.equal(memory.backend, 'json');
      const chatKey = 'group:100';
      memory.append(chatKey, 'memberImpression', 'synthetic json memory', { userId: '20001', target: 'Alice' });
      assert.ok(fs.existsSync(path.join(dir, 'memory', 'group_100')));
      assert.equal(memory.query(chatKey).memberImpression[0].content, 'synthetic json memory');
      const loaded = new mod.MemoryStore();
      assert.equal(loaded.query(chatKey).memberImpression[0].content, 'synthetic json memory');
      assert.ok(memory.formatForPrompt(chatKey, { userIds: ['20001'] }).includes('synthetic json memory'));
      memory.replaceMember(chatKey, '20001', 'Alice', ['synthetic json memory']);
      assert.ok(fs.existsSync(path.join(dir, 'memory', 'backups', 'group_100', '20001.json')));
      memory.removeMember(chatKey, '20001');
      assert.equal(memory.query(chatKey).memberImpression.length, 0);
      // Legacy single-file layout migrates into per-member JSON and keeps a backup.
      fs.writeFileSync(path.join(dir, 'memory', 'group_300.json'), JSON.stringify({
        memberImpression: [{ target: 'Alice', content: 'legacy synthetic note', createdAt: T0 }],
      }));
      const migrated = new mod.MemoryStore();
      assert.equal(migrated.query('group:300').memberImpression[0].content, 'legacy synthetic note');
      assert.ok(fs.existsSync(path.join(dir, 'memory', 'backups', 'group_300.json')));
      assert.ok(!fs.existsSync(path.join(dir, 'memory', 'group_300.json')));
    } finally { delete process.env.AMADEUS_DATA_DIR; }
  });

  console.log(JSON.stringify({ status: 'PASS', suite: 'memory', checks }));
} finally {
  resetConfig();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

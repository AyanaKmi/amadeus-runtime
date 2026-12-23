// Public Memory JSON adapter vs SQLite MemoryRepository parity.
// Uses isolated temporary directories and synthetic impressions/profiles only;
// never touches a real data directory, private configuration or network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resetConfig } from '../src/runtime/public-config.js';
import { MemoryStore, JsonMemoryRepository } from '../src/bot/memory/memory.js';
import { contentDigest, memberKeyFor } from '../src/bot/memory/model.js';
import { openMemoryStorageSync, MemoryRepository } from '../src/storage/memory/index.js';

let checks = 0;
const check = async (name, fn) => {
  await fn();
  checks += 1;
  console.log('PASS', name);
};

const T0 = Date.UTC(2026, 11, 18, 9, 0, 0);
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-memory-parity-'));
const jsonDir = path.join(tmpRoot, 'json-data');
const sqliteDir = path.join(tmpRoot, 'sqlite-data');
fs.mkdirSync(jsonDir, { recursive: true });
fs.mkdirSync(sqliteDir, { recursive: true });
const sqliteFile = path.join(sqliteDir, 'memory.db');

let clock = T0;
const now = () => clock;
const preferredName = (id) => ({ '20001': 'Alice', '20002': 'Bob' }[String(id)] || '');
const memberNotes = () => {
  let value = {};
  return { read: () => value, write: (next) => { value = next; } };
};

const jsonRepo = new JsonMemoryRepository({ dataDir: jsonDir, now });
let sqliteHandle = openMemoryStorageSync({ dataDir: sqliteDir, file: sqliteFile });
// Construct the SQLite repository with the same deterministic clock for exact
// parity assertions; the opener's own handle still owns close/reopen.
let sqliteRepo = new MemoryRepository(sqliteHandle.db, { now });
const jsonMemory = new MemoryStore({ repository: jsonRepo, now, preferredName, memberNotes: memberNotes() });
const sqliteMemory = new MemoryStore({ repository: sqliteRepo, now, preferredName, memberNotes: memberNotes() });

const chatKey = 'group:100';
const otherChat = 'group:200';
const identityChat = 'group:400';

try {
  await check('1 JSON and SQLite MemoryStore append/query/members/formatForPrompt/onSource/userImpressions/history', () => {
    clock = T0;
    const appendedJson = jsonMemory.append(chatKey, 'memberImpression', 'likes synthetic tea', { userId: '20001', target: 'Alice' });
    const appendedSql = sqliteMemory.append(chatKey, 'memberImpression', 'likes synthetic tea', { userId: '20001', target: 'Alice' });
    assert.deepEqual(appendedJson, appendedSql);
    clock = T0 + 100;
    const secondJson = jsonMemory.append(chatKey, 'memberImpression', 'prefers short replies', { userId: '20001', target: 'Alice' });
    const secondSql = sqliteMemory.append(chatKey, 'memberImpression', 'prefers short replies', { userId: '20001', target: 'Alice' });
    assert.deepEqual(secondJson, secondSql);
    clock = T0 + 200;
    const otherJson = jsonMemory.append(otherChat, 'memberImpression', 'other chat only', { userId: '20002', target: 'Bob' });
    const otherSql = sqliteMemory.append(otherChat, 'memberImpression', 'other chat only', { userId: '20002', target: 'Bob' });
    assert.deepEqual(otherJson, otherSql);

    const queryJson = jsonMemory.query(chatKey);
    const querySql = sqliteMemory.query(chatKey);
    assert.deepEqual(queryJson, querySql);
    assert.deepEqual(queryJson.memberImpression.map((item) => item.content), ['prefers short replies', 'likes synthetic tea']);

    assert.deepEqual(jsonMemory.members(chatKey), sqliteMemory.members(chatKey));
    assert.deepEqual(jsonMemory.listChats(), sqliteMemory.listChats());

    const linesJson = [];
    const linesSql = [];
    const textJson = jsonMemory.formatForPrompt(chatKey, { userIds: ['20001'], onSource: (line, ref) => linesJson.push({ line, ref }) });
    const textSql = sqliteMemory.formatForPrompt(chatKey, { userIds: ['20001'], onSource: (line, ref) => linesSql.push({ line, ref }) });
    assert.equal(textJson, textSql);
    assert.ok(textJson.includes('likes synthetic tea'));
    assert.ok(!textJson.includes('other chat only'));
    assert.deepEqual(linesJson, linesSql);
    assert.ok(linesJson.length >= 2);
    assert.equal(linesJson[0].ref.userId, '20001');
    assert.equal(jsonMemory.formatForPrompt(chatKey), sqliteMemory.formatForPrompt(chatKey));

    assert.deepEqual(
      jsonMemory.userImpressions('20001', { excludeChatKey: 'private:20001' }),
      sqliteMemory.userImpressions('20001', { excludeChatKey: 'private:20001' })
    );
    const historyJson = jsonRepo.impressionHistory({ chatKey, userId: '20001' });
    const historySql = sqliteRepo.impressionHistory({ chatKey, userId: '20001' });
    assert.deepEqual(historyJson, historySql);
    assert.equal(historyJson.length, 2);
    assert.ok(historyJson.every((row) => row.active === true));
    assert.deepEqual(jsonRepo.verify(), sqliteRepo.verify());
    assert.deepEqual(jsonRepo.counts(), sqliteRepo.counts());
  });

  await check('2 JSON and SQLite profile save/profileFor/profileSections and append projection', () => {
    clock = T0 + 500;
    const savedJson = jsonMemory.saveProfile(chatKey, '20001', {
      stable: [{ content: 'stable synthetic fact', kind: 'stable', createdAt: T0, source: 'owner', pinned: true }],
      recent: [{ content: 'recent synthetic fact', kind: 'recent', createdAt: T0 + 200, source: 'refresh' }],
      candidates: [],
      source: 'owner',
    });
    const savedSql = sqliteMemory.saveProfile(chatKey, '20001', {
      stable: [{ content: 'stable synthetic fact', kind: 'stable', createdAt: T0, source: 'owner', pinned: true }],
      recent: [{ content: 'recent synthetic fact', kind: 'recent', createdAt: T0 + 200, source: 'refresh' }],
      candidates: [],
      source: 'owner',
    });
    assert.deepEqual(savedJson, savedSql);
    assert.equal(savedJson.revision, 1);
    assert.deepEqual(jsonMemory.profileFor(chatKey, '20001'), sqliteMemory.profileFor(chatKey, '20001'));
    assert.deepEqual(jsonRepo.listProfiles(chatKey), sqliteRepo.listProfiles(chatKey));

    const sectionsJson = jsonMemory.profileSections(chatKey, { userIds: ['20001'], now: T0 + 1000 });
    const sectionsSql = sqliteMemory.profileSections(chatKey, { userIds: ['20001'], now: T0 + 1000 });
    assert.deepEqual(sectionsJson, sectionsSql);
    assert.ok(sectionsJson.stableText.includes('stable synthetic fact'));
    assert.ok(sectionsJson.recentText.includes('recent synthetic fact'));

    clock = T0 + 600;
    jsonMemory.append(chatKey, 'memberImpression', 'append updates profile', { userId: '20001', target: 'Alice' });
    sqliteMemory.append(chatKey, 'memberImpression', 'append updates profile', { userId: '20001', target: 'Alice' });
    const profileJson = jsonMemory.profileFor(chatKey, '20001');
    const profileSql = sqliteMemory.profileFor(chatKey, '20001');
    assert.deepEqual(profileJson, profileSql);
    assert.equal(profileJson.revision, 2);
    assert.ok(profileJson.stable.some((entry) => entry.content === 'append updates profile'));
  });

  await check('3 JSON and SQLite update state defaults, patch merge and listUpdateStates', () => {
    clock = T0 + 700;
    assert.deepEqual(jsonMemory.updateState(chatKey), sqliteMemory.updateState(chatKey));
    const patch = {
      lastUpdateAt: T0 + 700, lastStatus: 'ok', dailyDate: '2026-12-18',
      dailyCount: 1, watermarks: { '20001': 10 },
    };
    const savedJson = jsonMemory.saveUpdateState(chatKey, patch);
    const savedSql = sqliteMemory.saveUpdateState(chatKey, patch);
    assert.deepEqual(savedJson, savedSql);
    assert.equal(savedJson.lastStatus, 'ok');
    assert.equal(savedJson.watermarks['20001'], 10);
    assert.deepEqual(jsonMemory.updateState(chatKey), sqliteMemory.updateState(chatKey));

    const mergedJson = jsonMemory.saveUpdateState(chatKey, { lastStatus: 'error', lastError: 'synthetic failure', nextEligibleAt: T0 + 900 });
    const mergedSql = sqliteMemory.saveUpdateState(chatKey, { lastStatus: 'error', lastError: 'synthetic failure', nextEligibleAt: T0 + 900 });
    assert.deepEqual(mergedJson, mergedSql);
    assert.equal(mergedJson.watermarks['20001'], 10);
    assert.equal(mergedJson.lastError, 'synthetic failure');
    assert.deepEqual(jsonMemory.listUpdateStates(), sqliteMemory.listUpdateStates());
  });

  await check('4 JSON and SQLite consolidationState and markConsolidated', () => {
    clock = T0 + 800;
    jsonMemory.markConsolidated(chatKey, T0 + 800, ['20001']);
    sqliteMemory.markConsolidated(chatKey, T0 + 800, ['20001']);
    const stateJson = jsonMemory.consolidationState(chatKey);
    const stateSql = sqliteMemory.consolidationState(chatKey);
    assert.equal(stateJson.lastConsolidatedAt, stateSql.lastConsolidatedAt);
    assert.equal(stateJson.lastConsolidatedAt >= T0 + 800, true);
    assert.deepEqual(stateJson.counts, stateSql.counts);
    const byUser = (list) => [...list].sort((a, b) => String(a.userId).localeCompare(String(b.userId)));
    assert.deepEqual(byUser(stateJson.members), byUser(stateSql.members));
  });

  await check('5 JSON and SQLite identityRefsState with injected resolver and pending review', () => {
    clock = T0 + 900;
    const resolveAccount = ({ id }) => (id === '20001' ? { personId: 'person-1', link: { id: 7 } } : null);
    assert.equal(jsonMemory.bindIdentityResolver({ resolveAccount }), true);
    assert.equal(sqliteMemory.bindIdentityResolver({ resolveAccount }), true);
    const appendedJson = jsonMemory.append(identityChat, 'memberImpression', 'identity linked impression', { userId: '20001', target: 'Alice' });
    const appendedSql = sqliteMemory.append(identityChat, 'memberImpression', 'identity linked impression', { userId: '20001', target: 'Alice' });
    assert.deepEqual(appendedJson, appendedSql);

    const rawRefsJson = jsonRepo.impressionRefs({ chatKey: identityChat });
    const rawRefsSql = sqliteRepo.impressionRefs({ chatKey: identityChat });
    assert.deepEqual(rawRefsJson, rawRefsSql);
    assert.equal(rawRefsJson.length, 1);
    assert.equal(rawRefsJson[0].personId, 'person-1');
    assert.equal(rawRefsJson[0].platformUid, '20001');
    assert.deepEqual(rawRefsJson[0].scope, { kind: 'group', id: '400' });
    assert.equal(rawRefsJson[0].linkRevision, 7);
    assert.equal(rawRefsJson[0].state, 'active');

    // identityRefsState relies on the repository default platform; both repos
    // must agree (the public export currently splits default platform literals;
    // see the C3 handoff note, so assert parity rather than a hardcoded value).
    const refsStateJson = jsonMemory.identityRefsState('20001', { chatKey: identityChat });
    const refsStateSql = sqliteMemory.identityRefsState('20001', { chatKey: identityChat });
    assert.equal(refsStateJson.status, 'ok');
    assert.deepEqual(refsStateJson, refsStateSql);
    assert.equal(jsonMemory.identityRefsState('', {}).status, sqliteMemory.identityRefsState('', {}).status);

    const storedPlatform = rawRefsJson[0].platform;
    assert.equal(rawRefsSql[0].platform, storedPlatform);
    assert.deepEqual(
      jsonRepo.impressionRefs({ platform: storedPlatform, platformUid: '20001', chatKey: identityChat }),
      sqliteRepo.impressionRefs({ platform: storedPlatform, platformUid: '20001', chatKey: identityChat })
    );
    const markedJson = jsonMemory.markAccountSplitPendingReview({ platform: storedPlatform, platformUid: '20001', linkRevision: 7 });
    const markedSql = sqliteMemory.markAccountSplitPendingReview({ platform: storedPlatform, platformUid: '20001', linkRevision: 7 });
    assert.equal(markedJson, 1);
    assert.equal(markedSql, 1);
    const pendingJson = jsonRepo.impressionRefs({ platform: storedPlatform, platformUid: '20001', chatKey: identityChat, state: 'pending_review' });
    const pendingSql = sqliteRepo.impressionRefs({ platform: storedPlatform, platformUid: '20001', chatKey: identityChat, state: 'pending_review' });
    assert.deepEqual(pendingJson, pendingSql);
    assert.equal(pendingJson.length, 1);
    assert.equal(pendingJson[0].state, 'pending_review');
    assert.deepEqual(
      jsonMemory.identityRefsState('20001', { chatKey: identityChat, state: 'pending_review' }),
      sqliteMemory.identityRefsState('20001', { chatKey: identityChat, state: 'pending_review' })
    );

    assert.equal(jsonMemory.bindIdentityResolver(null), false);
    assert.equal(sqliteMemory.bindIdentityResolver(null), false);
  });

  await check('6 JSON and SQLite removeMember/removeChat parity and ended history', () => {
    clock = T0 + 1000;
    assert.equal(jsonMemory.removeMember(chatKey, '20001'), true);
    assert.equal(sqliteMemory.removeMember(chatKey, '20001'), true);
    assert.deepEqual(jsonMemory.query(chatKey), sqliteMemory.query(chatKey));
    assert.equal(jsonMemory.query(chatKey).memberImpression.length, 0);
    assert.deepEqual(jsonMemory.members(chatKey), sqliteMemory.members(chatKey));
    assert.equal(jsonMemory.profileFor(chatKey, '20001'), null);
    assert.equal(sqliteMemory.profileFor(chatKey, '20001'), null);
    const endedJson = jsonRepo.impressionHistory({ chatKey, userId: '20001' });
    const endedSql = sqliteRepo.impressionHistory({ chatKey, userId: '20001' });
    assert.deepEqual(endedJson, endedSql);
    assert.ok(endedJson.length >= 3);
    assert.ok(endedJson.every((row) => row.active === false && row.endedAt === T0 + 1000));
    assert.deepEqual(jsonRepo.counts(), sqliteRepo.counts());

    assert.equal(jsonMemory.removeChat(otherChat), true);
    assert.equal(sqliteMemory.removeChat(otherChat), true);
    assert.equal(jsonMemory.removeChat(otherChat), false);
    assert.equal(sqliteMemory.removeChat(otherChat), false);
    assert.deepEqual(jsonMemory.query(otherChat), sqliteMemory.query(otherChat));
    assert.deepEqual(jsonMemory.listChats(), sqliteMemory.listChats());
  });

  await check('7 reopen recovery: JSON files persist like SQLite temp db; backend differences documented', () => {
    // Prepare a surviving profile for the surviving identity chat before reopen.
    clock = T0 + 1100;
    jsonMemory.saveProfile(identityChat, '20001', {
      stable: [{ content: 'persisted profile fact', kind: 'stable', createdAt: T0 + 1100, source: 'owner', pinned: true }],
      recent: [], candidates: [], source: 'owner',
    });
    sqliteMemory.saveProfile(identityChat, '20001', {
      stable: [{ content: 'persisted profile fact', kind: 'stable', createdAt: T0 + 1100, source: 'owner', pinned: true }],
      recent: [], candidates: [], source: 'owner',
    });

    assert.ok(fs.existsSync(path.join(jsonDir, 'memory', 'group_400', '20001.json')));
    assert.ok(fs.existsSync(path.join(jsonDir, 'memory', 'group_400', '_meta.json')));
    assert.ok(fs.existsSync(sqliteFile));

    // JSON: per-chat JSON files under dataDir/memory survive a new store/repo instance.
    const reopenedJsonRepo = new JsonMemoryRepository({ dataDir: jsonDir, now });
    const reopenedJson = new MemoryStore({ repository: reopenedJsonRepo, now, preferredName, memberNotes: memberNotes() });
    // SQLite: the temporary db file must be closed and reopened (and requires
    // an explicit SQLite repository/handle; the default public MemoryStore stays JSON).
    sqliteHandle.close();
    sqliteHandle = openMemoryStorageSync({ dataDir: sqliteDir, file: sqliteFile });
    sqliteRepo = new MemoryRepository(sqliteHandle.db, { now });
    const reopenedSqlite = new MemoryStore({ repository: sqliteRepo, now, preferredName, memberNotes: memberNotes() });

    assert.deepEqual(reopenedJson.query(identityChat), reopenedSqlite.query(identityChat));
    assert.ok(reopenedJson.query(identityChat).memberImpression.some((item) => item.content === 'identity linked impression'));
    assert.deepEqual(reopenedJson.profileFor(identityChat, '20001'), reopenedSqlite.profileFor(identityChat, '20001'));
    assert.equal(reopenedJson.profileFor(identityChat, '20001').stable[0].content, 'persisted profile fact');
    assert.deepEqual(reopenedJson.updateState(chatKey), reopenedSqlite.updateState(chatKey));
    assert.equal(reopenedJson.updateState(chatKey).lastStatus, 'error');
    assert.deepEqual(
      reopenedJson.consolidationState(chatKey).lastConsolidatedAt,
      reopenedSqlite.consolidationState(chatKey).lastConsolidatedAt
    );
    assert.equal(reopenedJsonRepo.backend, 'json');
    assert.equal(reopenedSqlite.backend, 'sqlite');
  });

  await check('8 JSON and SQLite colliding non-numeric ids isolate projections/profiles/refs across reopen, append, modify and delete', async () => {
    const openBackend = (kind, dir) => {
      let repo;
      let handle = null;
      if (kind === 'json') {
        repo = new JsonMemoryRepository({ dataDir: dir, now });
      } else {
        handle = openMemoryStorageSync({ dataDir: dir, file: path.join(dir, 'memory.db') });
        repo = new MemoryRepository(handle.db, { now });
      }
      const store = new MemoryStore({ repository: repo, now, preferredName: () => '', memberNotes: memberNotes() });
      return { repo, store, close: () => { try { handle?.close(); } catch { /* already closed */ } } };
    };
    for (const kind of ['json', 'sqlite']) {
      const dir = path.join(tmpRoot, `collision-${kind}`);
      fs.mkdirSync(dir, { recursive: true });
      const chatKey = 'group:500';
      const identities = [
        { userId: 'local-user', name: 'Dash', content: `${kind}_DASH`, personId: `p-${kind}-dash`, rev: 4 },
        { userId: 'local_user', name: 'Underscore', content: `${kind}_UNDERSCORE`, personId: `p-${kind}-under`, rev: 5 },
        { userId: 'local.user', name: 'Dot', content: `${kind}_DOT`, personId: `p-${kind}-dot`, rev: 6 },
      ];
      const byUser = new Map(identities.map((item) => [item.userId, item]));
      const expected = Object.fromEntries(identities.map((item) => [item.userId, memberKeyFor(item.userId)]));
      assert.equal(new Set(Object.values(expected)).size, 3);
      const bindResolver = (repo) => repo.setIdentityResolver(({ userId }) => {
        const item = byUser.get(String(userId).trim());
        return item ? { personId: item.personId, platform: 'example', platformUid: item.userId, linkRevision: item.rev } : null;
      });
      let ctx = openBackend(kind, dir);
      bindResolver(ctx.repo);
      for (const item of identities) {
        ctx.store.append(chatKey, 'memberImpression', item.content, { userId: item.userId, target: item.name });
      }
      const listed = ctx.repo.listMembers(chatKey);
      assert.equal(listed.length, 3, kind);
      assert.deepEqual(listed.map((m) => m.memberKey).sort(), Object.values(expected).sort(), kind);
      for (const item of identities) {
        const member = ctx.repo.getMember(chatKey, item.userId);
        assert.equal(member.memberKey, expected[item.userId], kind);
        assert.deepEqual(member.impressions.map((e) => e.content), [item.content], kind);
      }
      assert.equal(ctx.store.query(chatKey).memberImpression.length, 3, kind);
      const memberView = ctx.store.members(chatKey);
      assert.equal(memberView.length, 3, kind);
      assert.deepEqual(memberView.map((m) => m.memberKey).sort(), Object.values(expected).sort(), kind);

      for (const item of identities) {
        ctx.store.saveProfile(chatKey, expected[item.userId], {
          stable: [{ content: `PROFILE_${kind}_${item.name}`, kind: 'stable', createdAt: T0, source: 'owner', pinned: true }],
          recent: [], candidates: [], source: 'owner',
        });
      }
      ctx.store.append(chatKey, 'memberImpression', `${kind}_DASH_APPENDED`, { userId: 'local-user', target: 'Dash' });
      assert.deepEqual(ctx.repo.getProfile(chatKey, expected['local-user']).stable.map((e) => e.content).sort(),
        [`PROFILE_${kind}_Dash`, `${kind}_DASH_APPENDED`].sort(), kind);
      assert.deepEqual(ctx.repo.getProfile(chatKey, expected.local_user).stable.map((e) => e.content),
        [`PROFILE_${kind}_Underscore`], kind);
      assert.deepEqual(ctx.repo.getProfile(chatKey, expected['local.user']).stable.map((e) => e.content),
        [`PROFILE_${kind}_Dot`], kind);

      const refs = ctx.repo.impressionRefs({ chatKey, limit: 100 });
      assert.equal(refs.length, 4, kind);
      for (const ref of refs) {
        const owner = identities.find((item) => item.userId === ref.platformUid);
        assert.ok(owner, kind);
        assert.ok(ref.impressionId.startsWith(`${chatKey}:${expected[owner.userId]}:`), kind);
      }
      assert.ok(ctx.store.markAccountSplitPendingReview({ platform: 'example', platformUid: 'local-user', linkRevision: 4 }) >= 1);
      const pendingDash = ctx.store.identityRefsState('local-user', { chatKey, state: 'pending_review' });
      assert.equal(pendingDash.status, 'ok', kind);
      assert.ok(pendingDash.refs.length >= 1, kind);
      assert.ok(pendingDash.refs.every((ref) => ref.platformUid === 'local-user' && ref.impressionId.includes(expected['local-user'])), kind);
      assert.equal(ctx.store.identityRefsState('local_user', { chatKey, state: 'pending_review' }).refs.length, 0, kind);
      assert.ok(ctx.repo.impressionRefs({ chatKey, platformUid: 'local_user', limit: 100 })
        .every((ref) => ref.state === 'active' && ref.platformUid === 'local_user'), kind);
      ctx.close();

      ctx = openBackend(kind, dir);
      bindResolver(ctx.repo);
      assert.equal(ctx.store.query(chatKey).memberImpression.length, 4, kind);
      assert.equal(ctx.store.members(chatKey).length, 3, kind);
      for (const item of identities) {
        assert.equal(ctx.repo.getMember(chatKey, item.userId).memberKey, expected[item.userId], kind);
      }
      assert.deepEqual(ctx.repo.getMember(chatKey, 'local.user').impressions.map((e) => e.content), [`${kind}_DOT`], kind);
      assert.ok(ctx.repo.getProfile(chatKey, expected['local-user']).stable.some((e) => e.content === `${kind}_DASH_APPENDED`), kind);
      assert.deepEqual(ctx.repo.getProfile(chatKey, expected.local_user).stable.map((e) => e.content),
        [`PROFILE_${kind}_Underscore`], kind);
      ctx.store.append(chatKey, 'memberImpression', `${kind}_UNDERSCORE_AFTER_REOPEN`, { userId: 'local_user', target: 'Underscore' });
      assert.equal(ctx.store.query(chatKey).memberImpression.length, 5, kind);
      assert.deepEqual(ctx.repo.getMember(chatKey, 'local-user').impressions.map((e) => e.content),
        [`${kind}_DASH`, `${kind}_DASH_APPENDED`], kind);
      assert.deepEqual(ctx.repo.getMember(chatKey, 'local_user').impressions.map((e) => e.content),
        [`${kind}_UNDERSCORE`, `${kind}_UNDERSCORE_AFTER_REOPEN`], kind);
      assert.deepEqual(ctx.repo.getMember(chatKey, 'local.user').impressions.map((e) => e.content), [`${kind}_DOT`], kind);

      ctx.repo.putMember({
        chatKey, userId: 'local.user', name: 'Dot', memberKey: expected['local.user'],
        impressions: [{ content: `${kind}_DOT_MODIFIED`, createdAt: T0 + 20 }],
      });
      assert.deepEqual(ctx.repo.getMember(chatKey, 'local.user').impressions.map((e) => e.content), [`${kind}_DOT_MODIFIED`], kind);
      assert.deepEqual(ctx.repo.getMember(chatKey, 'local-user').impressions.map((e) => e.content),
        [`${kind}_DASH`, `${kind}_DASH_APPENDED`], kind);
      assert.deepEqual(ctx.repo.getMember(chatKey, 'local_user').impressions.map((e) => e.content),
        [`${kind}_UNDERSCORE`, `${kind}_UNDERSCORE_AFTER_REOPEN`], kind);

      ctx.repo.deleteMember(chatKey, 'local-user');
      assert.equal(ctx.repo.listMembers(chatKey).length, 2, kind);
      assert.equal(ctx.repo.getProfile(chatKey, expected['local-user']), null, kind);
      assert.ok(ctx.repo.getProfile(chatKey, expected.local_user), kind);
      assert.ok(ctx.repo.getProfile(chatKey, expected['local.user']), kind);
      ctx.close();

      ctx = openBackend(kind, dir);
      assert.deepEqual(ctx.store.query(chatKey).memberImpression.map((e) => e.content).sort(),
        [`${kind}_DOT_MODIFIED`, `${kind}_UNDERSCORE`, `${kind}_UNDERSCORE_AFTER_REOPEN`].sort(), kind);
      assert.equal(ctx.store.members(chatKey).length, 2, kind);
      ctx.close();
    }
  });

  await check('9 numeric identity, connection keys and cross-chat isolation match across JSON and SQLite', () => {
    for (const kind of ['json', 'sqlite']) {
      const dir = path.join(tmpRoot, `identity-${kind}`);
      fs.mkdirSync(dir, { recursive: true });
      let repo;
      let handle = null;
      if (kind === 'json') {
        repo = new JsonMemoryRepository({ dataDir: dir, now });
      } else {
        handle = openMemoryStorageSync({ dataDir: dir, file: path.join(dir, 'memory.db') });
        repo = new MemoryRepository(handle.db, { now });
      }
      const memory = new MemoryStore({ repository: repo, now, preferredName: () => '', memberNotes: memberNotes() });
      try {
        const canonical = 'group:10001';
        const connectionGroup = 'group:local_10001';
        const connectionPrivate = 'private:local_10001';
        memory.append(canonical, 'memberImpression', `${kind}_CANONICAL_GROUP`, { userId: '12345', target: 'User' });
        memory.append(connectionGroup, 'memberImpression', `${kind}_CONNECTION_GROUP`, { userId: '12345', target: 'Local' });
        memory.append(connectionPrivate, 'memberImpression', `${kind}_CONNECTION_PRIVATE`, { userId: '12345', target: 'Local' });
        for (const [chatKey, expectedContent] of [
          [canonical, `${kind}_CANONICAL_GROUP`],
          [connectionGroup, `${kind}_CONNECTION_GROUP`],
          [connectionPrivate, `${kind}_CONNECTION_PRIVATE`],
        ]) {
          const members = repo.listMembers(chatKey);
          assert.equal(members.length, 1, kind);
          assert.equal(members[0].memberKey, '12345', kind);
          assert.deepEqual(members[0].impressions.map((e) => e.content), [expectedContent], kind);
        }
        const numericRows = repo.userImpressions('12345', { limit: 20 });
        assert.equal(numericRows.length, 3, kind);
        assert.deepEqual([...new Set(numericRows.map((r) => r.chatKey))].sort(), [canonical, connectionGroup, connectionPrivate].sort(), kind);

        const chatDash = 'private:local_conn-a';
        const chatUnder = 'private:local_conn_b';
        memory.append(chatDash, 'memberImpression', `${kind}_LINKED_DASH`, { userId: 'local-user', target: 'Dash' });
        memory.append(chatUnder, 'memberImpression', `${kind}_LINKED_UNDER`, { userId: 'local_user', target: 'Underscore' });
        assert.deepEqual(memory.query(chatDash).memberImpression.map((e) => e.content), [`${kind}_LINKED_DASH`], kind);
        assert.deepEqual(memory.query(chatUnder).memberImpression.map((e) => e.content), [`${kind}_LINKED_UNDER`], kind);
        assert.notEqual(memberKeyFor('local-user'), memberKeyFor('local_user'));
      } finally {
        try { handle?.close(); } catch { /* already closed */ }
      }
    }
  });

  await check('10 SQLite legacy collision row is quarantined and ambiguous writes are blocked; consistent legacy row stays recoverable', () => {
    const dir = path.join(tmpRoot, 'legacy-sqlite');
    fs.mkdirSync(dir, { recursive: true });
    const handle = openMemoryStorageSync({ dataDir: dir, file: path.join(dir, 'memory.db') });
    try {
      const db = handle.db;
      const insertMember = db.prepare(`insert into memory_members
        (chat_key, member_key, user_id, name, revision, updated_at, last_consolidated_at, member_json)
        values (?, ?, ?, ?, ?, ?, ?, ?)`);
      const insertImpression = db.prepare(`insert into memory_impressions
        (chat_key, member_key, user_id, digest, seq, content, created_at, first_seen_at, active)
        values (?, ?, ?, ?, ?, ?, ?, ?, 1)`);
      const ambiguousChat = 'group:legacy-ambiguous';
      const ambiguousContents = [
        ['local-user', 'LEGACY_DASH'],
        ['local_user', 'LEGACY_UNDERSCORE'],
        ['local.user', 'LEGACY_DOT'],
      ];
      insertMember.run(ambiguousChat, 'u_local_user', 'local.user', 'Dot', 3, T0, 0, JSON.stringify({
        userId: 'local.user', name: 'Dot',
        impressions: ambiguousContents.map(([, content]) => ({ content, createdAt: T0 })),
        updatedAt: T0, lastConsolidatedAt: 0,
      }));
      ambiguousContents.forEach(([userId, content], index) => {
        insertImpression.run(ambiguousChat, 'u_local_user', userId, contentDigest(content), index + 1, content, T0, T0);
      });
      const okChat = 'group:legacy-ok';
      insertMember.run(okChat, 'u_local_user', 'local-user', 'Dash', 1, T0, 0, JSON.stringify({
        userId: 'local-user', name: 'Dash',
        impressions: [{ content: 'LEGACY_OK_DASH', createdAt: T0 }],
        updatedAt: T0, lastConsolidatedAt: 0,
      }));
      insertImpression.run(okChat, 'u_local_user', 'local-user', contentDigest('LEGACY_OK_DASH'), 1, 'LEGACY_OK_DASH', T0, T0);

      const repo = handle.repo;
      assert.deepEqual(repo.listMembers(ambiguousChat), []);
      assert.equal(repo.getMember(ambiguousChat, 'local.user').impressions.length, 0);
      const verified = repo.verify();
      assert.equal(verified.ok, false);
      assert.ok(verified.problems.some((problem) => problem.reason === 'legacy-member-mixed-users'
        && problem.chatKey === ambiguousChat && problem.memberKey === 'u_local_user'));
      assert.throws(() => repo.putMember({
        chatKey: ambiguousChat, userId: 'local.user', name: 'Dot',
        impressions: [{ content: 'SHOULD_NOT_WRITE', createdAt: T0 + 1 }],
      }), (error) => error?.code === 'MEMORY_LEGACY_MEMBER_AMBIGUOUS');
      assert.throws(() => repo.deleteMember(ambiguousChat, 'local.user'),
        (error) => error?.code === 'MEMORY_LEGACY_MEMBER_AMBIGUOUS');
      assert.equal(Number(db.prepare('select count(*) as c from memory_members where chat_key = ?').get(ambiguousChat).c), 1);
      assert.equal(Number(db.prepare('select count(*) as c from memory_impressions where chat_key = ? and active = 1').get(ambiguousChat).c), 3);

      const okMembers = repo.listMembers(okChat);
      assert.equal(okMembers.length, 1);
      assert.equal(okMembers[0].memberKey, 'u_local_user');
      assert.deepEqual(okMembers[0].impressions.map((e) => e.content), ['LEGACY_OK_DASH']);
      const updated = repo.putMember({
        chatKey: okChat, userId: 'local-user', name: 'Dash',
        impressions: [{ content: 'LEGACY_OK_DASH', createdAt: T0 }, { content: 'LEGACY_OK_NEW', createdAt: T0 + 2 }],
      });
      assert.equal(updated.memberKey, 'u_local_user');
      assert.equal(Number(db.prepare('select count(*) as c from memory_members where chat_key = ?').get(okChat).c), 1);
      assert.deepEqual(repo.getMember(okChat, 'local-user').impressions.map((e) => e.content),
        ['LEGACY_OK_DASH', 'LEGACY_OK_NEW']);
    } finally {
      handle.close();
    }
  });

  console.log(JSON.stringify({ status: 'PASS', suite: 'storage-memory-parity', checks }));
} finally {
  try { sqliteHandle.close(); } catch { /* already closed */ }
  resetConfig();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

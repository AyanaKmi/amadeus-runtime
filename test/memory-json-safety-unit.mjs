// Public JSON memory repository scope/path safety focused unit test.
// Uses isolated temporary directories and synthetic data only; never touches a
// real data directory, real accounts, configuration or network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resetConfig } from '../src/runtime/public-config.js';
import { MemoryStore, JsonMemoryRepository } from '../src/bot/memory/memory.js';
import { contentDigest, memberKeyFor, legacyMemberKeyFor } from '../src/bot/memory/model.js';

let checks = 0;
const check = async (name, fn) => {
  await fn();
  checks += 1;
  console.log('PASS', name);
};

const T0 = Date.UTC(2026, 11, 18, 9, 0, 0);
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-memory-json-safety-'));
const now = () => T0;
const memberNotes = () => {
  let value = {};
  return { read: () => value, write: (next) => { value = next; } };
};

function walkFiles(root) {
  const out = [];
  const visit = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) visit(full);
      else if (stat.isFile()) out.push(full);
    }
  };
  visit(root);
  return out;
}

function assertWithinMemory(memoryRoot, files) {
  const root = path.resolve(memoryRoot);
  for (const file of files) {
    const relative = path.relative(root, path.resolve(file));
    assert.ok(relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative),
      `path escaped memory root: ${file}`);
  }
}

try {
  await check('1 connection ChatKeys with colliding legacy names stay isolated across store/repository ops', () => {
    const dataDir = path.join(tmpRoot, 'conn-data');
    fs.mkdirSync(dataDir, { recursive: true });
    const repo = new JsonMemoryRepository({ dataDir, now });
    const memory = new MemoryStore({ repository: repo, now, preferredName: () => '', memberNotes: memberNotes() });
    const chatKeys = [
      'private:local_local-user',
      'private:local_local_user',
      'private:conn_a-b',
      'private:conn_a_b',
    ];
    const contents = chatKeys.map((_, index) => `synthetic connection note ${index}`);
    chatKeys.forEach((chatKey, index) => {
      const saved = repo.putMember({
        chatKey, userId: '30001', name: 'Alice',
        impressions: [{ content: contents[index], createdAt: T0 + index }],
      });
      assert.equal(saved.revision, 1);
      const appended = memory.append(chatKey, 'memberImpression', `synthetic append ${index}`, {
        userId: '30002', target: 'Bob',
      });
      assert.equal(appended.content, `synthetic append ${index}`);
    });

    const memoryRoot = path.join(dataDir, 'memory');
    const dirNames = fs.readdirSync(memoryRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name !== 'backups')
      .map(entry => entry.name);
    assert.equal(dirNames.length, 4);
    assert.equal(new Set(dirNames.map(name => name.toLowerCase())).size, 4);
    for (const name of dirNames) assert.ok(name.startsWith('ck_'));
    assert.deepEqual([...repo.listChats()].sort(), [...chatKeys].sort());

    for (let index = 0; index < chatKeys.length; index += 1) {
      const chatKey = chatKeys[index];
      const members = repo.listMembers(chatKey);
      assert.equal(members.length, 2);
      const rows = repo.impressionContents({ chatKey }).map(row => row.content).sort();
      assert.deepEqual(rows, [contents[index], `synthetic append ${index}`].sort());
      assert.equal(repo.getMember(chatKey, '30001').impressions[0].content, contents[index]);
    }

    const userRows = repo.userImpressions('30001', { limit: 200 });
    assert.equal(userRows.length, 4);
    assert.deepEqual([...new Set(userRows.map(row => row.chatKey))].sort(), [...chatKeys].sort());
    assert.equal(repo.impressionHistory({ userId: '30001', limit: 200 }).length, 4);
    assert.equal(repo.impressionContents({ chatKey: chatKeys[0] }).length, 2);

    assert.equal(repo.putProfile({
      chatKey: chatKeys[0], memberKey: '30001',
      stable: [{ content: 'stable synthetic', kind: 'stable', createdAt: T0, source: 'owner' }],
      recent: [], candidates: [], source: 'owner',
    }).revision, 1);
    assert.equal(repo.getProfile(chatKeys[0], '30001').stable[0].content, 'stable synthetic');
    assert.equal(repo.getProfile(chatKeys[1], '30001'), null);
    assert.equal(repo.listProfiles(chatKeys[0]).length, 1);
    assert.equal(repo.listProfiles(chatKeys[1]).length, 0);

    repo.putUpdateState(chatKeys[0], { lastStatus: 'ok', lastUpdateAt: T0 + 10 });
    assert.equal(repo.getUpdateState(chatKeys[0]).lastStatus, 'ok');
    assert.equal(repo.getUpdateState(chatKeys[1]).lastStatus, 'idle');
    assert.deepEqual(repo.listUpdateStates().map(state => state.chatKey), [chatKeys[0]]);

    const counts = repo.counts();
    assert.equal(counts.chats, 4);
    assert.equal(counts.members, 8);
    assert.equal(counts.activeImpressions, 8);
    assert.equal(counts.impressionRows, 8);
    assert.deepEqual(repo.verify(), { ok: true, members: 8, problems: [] });

    const reopened = new JsonMemoryRepository({ dataDir, now: () => T0 + 100 });
    assert.deepEqual([...reopened.listChats()].sort(), [...chatKeys].sort());
    for (let index = 0; index < chatKeys.length; index += 1) {
      const rows = reopened.impressionContents({ chatKey: chatKeys[index] }).map(row => row.content).sort();
      assert.deepEqual(rows, [contents[index], `synthetic append ${index}`].sort());
    }
    assert.equal(reopened.getProfile(chatKeys[0], '30001').stable[0].content, 'stable synthetic');
    assert.equal(reopened.getUpdateState(chatKeys[0]).lastStatus, 'ok');
    assert.deepEqual(reopened.counts(), counts);
    assert.equal(reopened.verify().ok, true);
    assertWithinMemory(memoryRoot, walkFiles(memoryRoot));
  });

  await check('2 connection-level create/append/get/list/verify works with non-numeric member identity', () => {
    const dataDir = path.join(tmpRoot, 'conn-create');
    fs.mkdirSync(dataDir, { recursive: true });
    const repo = new JsonMemoryRepository({ dataDir, now });
    const memory = new MemoryStore({ repository: repo, now, preferredName: () => '', memberNotes: memberNotes() });
    const chatKey = 'private:local_local-user';
    const appended = memory.append(chatKey, 'memberImpression', 'synthetic dash identity note', {
      userId: 'local-user', target: 'Local User',
    });
    assert.equal(appended.content, 'synthetic dash identity note');
    assert.ok(repo.listChats().includes(chatKey));
    assert.equal(memory.query(chatKey).memberImpression[0].content, 'synthetic dash identity note');
    const member = repo.getMember(chatKey, 'local-user');
    assert.equal(member.memberKey, memberKeyFor('local-user'));
    assert.notEqual(member.memberKey, legacyMemberKeyFor('local-user'));
    assert.notEqual(member.memberKey, 'u_local_user');
    assert.equal(member.impressions[0].content, 'synthetic dash identity note');
    const listed = repo.listMembers(chatKey);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].userId, 'local-user');
    assert.equal(repo.verify().ok, true);
    const memoryRoot = path.join(dataDir, 'memory');
    assertWithinMemory(memoryRoot, walkFiles(memoryRoot));
  });

  await check('3 legacy connection dir/single-file migration and ambiguous legacy entries', () => {
    const dataDir = path.join(tmpRoot, 'legacy-data');
    const memoryRoot = path.join(dataDir, 'memory');
    fs.mkdirSync(memoryRoot, { recursive: true });
    const sentinel = path.join(tmpRoot, 'legacy-sentinel.txt');
    fs.writeFileSync(sentinel, 'keep-legacy-sentinel', 'utf8');

    const migratedKey = 'private:legacy_a-b';
    const oldDir = path.join(memoryRoot, 'private_legacy_a_b');
    fs.mkdirSync(oldDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, '_meta.json'), JSON.stringify({
      updateState: { chatKey: migratedKey, lastStatus: 'ok', lastUpdateAt: T0, updatedAt: T0, watermarks: {} },
      profiles: {
        '30001': {
          chatKey: migratedKey, memberKey: '30001', revision: 1,
          stable: [{ content: 'legacy profile', kind: 'stable', createdAt: T0, source: 'owner' }],
          recent: [], candidates: [], updatedAt: T0, lastConfirmedAt: T0, source: 'owner',
        },
      },
    }));
    fs.writeFileSync(path.join(oldDir, 'u_local_user.json'), JSON.stringify({
      userId: 'local-user', name: 'Local User',
      impressions: [{ content: 'legacy migrated impression', createdAt: T0 }],
      updatedAt: T0, lastConsolidatedAt: 0,
    }));

    const repo = new JsonMemoryRepository({ dataDir, now });
    assert.ok(repo.listChats().includes(migratedKey));
    assert.ok(!fs.existsSync(oldDir), 'legacy connection dir should be moved to encoded dir');
    assert.equal(repo.getMember(migratedKey, 'local-user').impressions[0].content, 'legacy migrated impression');
    assert.equal(repo.getUpdateState(migratedKey).lastStatus, 'ok');
    assert.equal(repo.getProfile(migratedKey, '30001').stable[0].content, 'legacy profile');
    const encodedDirs = fs.readdirSync(memoryRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name !== 'backups')
      .map(entry => entry.name);
    assert.ok(encodedDirs.some(name => name.startsWith('ck_')));

    // Numeric legacy single-file keeps the existing migration + backup behavior.
    fs.writeFileSync(path.join(memoryRoot, 'group_301.json'), JSON.stringify({
      memberImpression: [{ target: 'Alice', content: 'numeric legacy single file', createdAt: T0 }],
    }));
    const numericMembers = repo.listMembers('group:301');
    assert.equal(numericMembers.length, 1);
    assert.equal(numericMembers[0].impressions[0].content, 'numeric legacy single file');
    assert.ok(fs.existsSync(path.join(memoryRoot, 'backups', 'group_301.json')));
    assert.ok(!fs.existsSync(path.join(memoryRoot, 'group_301.json')));

    // Ambiguous legacy connection dir without a chatKey is not guessed/listed/deleted.
    const ambiguousDir = path.join(memoryRoot, 'private_ambig_a_b');
    fs.mkdirSync(ambiguousDir, { recursive: true });
    fs.writeFileSync(path.join(ambiguousDir, '_meta.json'), JSON.stringify({ updateState: { lastStatus: 'ok' } }));
    fs.writeFileSync(path.join(ambiguousDir, 'u_local_user.json'), JSON.stringify({
      userId: 'local-user', name: 'Ambiguous',
      impressions: [{ content: 'ambiguous dir data', createdAt: T0 }], updatedAt: T0,
    }));
    const ambiguousSingle = path.join(memoryRoot, 'private_single_a_b.json');
    fs.writeFileSync(ambiguousSingle, JSON.stringify({
      memberImpression: [{ target: 'Alice', content: 'ambiguous single data', createdAt: T0 }],
    }));

    const chats = repo.listChats();
    assert.ok(!chats.includes('private:ambig_a-b'));
    assert.ok(!chats.includes('private_single_a_b'));
    assert.equal(repo.getMember('private:ambig_a-b', 'local-user').impressions.length, 0);
    assert.equal(repo.getMember('private:single_a-b', '30001').impressions.length, 0);
    assert.ok(fs.existsSync(ambiguousDir));
    assert.ok(fs.existsSync(path.join(ambiguousDir, 'u_local_user.json')));
    assert.ok(fs.existsSync(ambiguousSingle));

    const verified = repo.verify();
    assert.equal(verified.ok, false);
    assert.ok(verified.problems.some(problem => problem.reason === 'legacy-chat-key-ambiguous'
      && problem.dirName === 'private_ambig_a_b'));
    assert.ok(verified.problems.some(problem => problem.reason === 'legacy-chat-key-ambiguous'
      && problem.fileName === 'private_single_a_b.json'));

    repo.deleteChat('private:ambig_a-b');
    repo.deleteChat('private:single_a-b');
    assert.ok(fs.existsSync(ambiguousDir));
    assert.ok(fs.existsSync(ambiguousSingle));
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep-legacy-sentinel');
    assertWithinMemory(memoryRoot, walkFiles(memoryRoot));
  });

  await check('4 memberKey traversal rejected, weird userIds stay inside chat dir, corrupt member reported', () => {
    const dataDir = path.join(tmpRoot, 'safety-data');
    fs.mkdirSync(dataDir, { recursive: true });
    const memoryRoot = path.join(dataDir, 'memory');
    const sentinelInData = path.join(dataDir, 'sentinel.json');
    fs.writeFileSync(sentinelInData, 'keep-data-sentinel', 'utf8');
    const sentinelOutside = path.join(tmpRoot, 'outside-sentinel.json');
    fs.writeFileSync(sentinelOutside, 'keep-outside-sentinel', 'utf8');
    const repo = new JsonMemoryRepository({ dataDir, now });

    const badKeys = [
      '../../sentinel', '../', '..', '/abs.json', '\\\\server\\share', 'C:\\temp\\x',
      'sub/dir', 'sub\\dir', 'con', 'CON', 'aux', 'nul', 'com1', 'lpt1',
      'trailing.', 'trailing ', 'a'.repeat(201), 'x..y',
    ];
    for (const badKey of badKeys) {
      assert.throws(
        () => repo.putMember({ chatKey: 'group:100', memberKey: badKey, impressions: [{ content: 'bad' }] }),
        error => error?.code === 'JSON_MEMORY_INVALID_MEMBER_KEY',
        `putMember should reject ${JSON.stringify(badKey)}`,
      );
      assert.throws(
        () => repo.getMember('group:100', '', '', badKey),
        error => error?.code === 'JSON_MEMORY_INVALID_MEMBER_KEY',
        `getMember should reject ${JSON.stringify(badKey)}`,
      );
    }

    repo.putMember({
      chatKey: 'group:100', userId: '../x', name: 'Weird',
      impressions: [{ content: 'weird user note', createdAt: T0 }],
    });
    const weird = repo.getMember('group:100', '../x');
    assert.equal(weird.impressions[0].content, 'weird user note');
    assert.ok(!weird.memberKey.includes('/') && !weird.memberKey.includes('..'));

    repo.putMember({
      chatKey: 'group:100', userId: 'local-user', name: 'Dash',
      impressions: [{ content: 'dash identity', createdAt: T0 + 1 }],
    });
    repo.putMember({
      chatKey: 'group:100', userId: 'local_user', name: 'Underscore',
      impressions: [{ content: 'underscore identity', createdAt: T0 + 2 }],
    });
    assert.equal(repo.getMember('group:100', 'local-user').impressions[0].content, 'dash identity');
    assert.equal(repo.getMember('group:100', 'local_user').impressions[0].content, 'underscore identity');

    const chatDir = path.join(memoryRoot, 'group_100');
    const chatRecords = fs.readdirSync(chatDir)
      .filter(file => file.endsWith('.json') && file !== '_meta.json')
      .map(file => ({
        file,
        raw: JSON.parse(fs.readFileSync(path.join(chatDir, file), 'utf8')),
      }));
    const dashFile = chatRecords.find(record => record.raw.userId === 'local-user');
    const underscoreFile = chatRecords.find(record => record.raw.userId === 'local_user');
    const weirdFile = chatRecords.find(record => record.raw.userId === '../x');
    assert.ok(dashFile && underscoreFile && weirdFile);
    assert.notEqual(dashFile.file, underscoreFile.file);
    assert.notEqual(dashFile.file, weirdFile.file);
    for (const record of [dashFile, underscoreFile, weirdFile]) {
      assert.equal(path.basename(record.file), record.file);
      assert.ok(!record.file.includes('..'));
    }
    assert.equal(fs.readFileSync(sentinelInData, 'utf8'), 'keep-data-sentinel');
    assert.equal(fs.readFileSync(sentinelOutside, 'utf8'), 'keep-outside-sentinel');

    repo.putMember({
      chatKey: 'group:200', userId: '40001', name: 'Good',
      impressions: [{ content: 'good member note', createdAt: T0 }],
    });
    repo.putMember({
      chatKey: 'group:200', userId: '40002', name: 'Bad',
      impressions: [{ content: 'corrupt target note', createdAt: T0 }],
    });
    const badChatDir = path.join(memoryRoot, 'group_200');
    const badFile = fs.readdirSync(badChatDir).find(file => {
      if (!file.endsWith('.json') || file === '_meta.json') return false;
      try { return JSON.parse(fs.readFileSync(path.join(badChatDir, file), 'utf8')).userId === '40002'; } catch { return false; }
    });
    assert.ok(badFile);
    const corruptPath = path.join(badChatDir, badFile);
    fs.writeFileSync(corruptPath, '{not valid json', 'utf8');
    const verified = repo.verify();
    assert.equal(verified.ok, false);
    assert.ok(verified.problems.some(problem => problem.reason === 'member-json-invalid'
      && problem.chatKey === 'group:200'));
    assert.ok(fs.existsSync(corruptPath));
    assert.equal(repo.getMember('group:200', '40001').impressions[0].content, 'good member note');
    assert.equal(repo.listMembers('group:200').length, 1);
    assertWithinMemory(memoryRoot, walkFiles(memoryRoot));
  });

  await check('5 overlong ChatKey uses hash directory with _meta chatKey integrity checks', () => {
    const dataDir = path.join(tmpRoot, 'long-key-data');
    fs.mkdirSync(dataDir, { recursive: true });
    const chatKey = `private:${'long-connection-segment-'.repeat(12)}`;
    const repo = new JsonMemoryRepository({ dataDir, now });
    repo.putMember({
      chatKey, userId: '50001', name: 'Long',
      impressions: [{ content: 'long key note', createdAt: T0 }],
    });
    const memoryRoot = path.join(dataDir, 'memory');
    const dirNames = fs.readdirSync(memoryRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name);
    assert.equal(dirNames.length, 1);
    assert.match(dirNames[0], /^ckh_[0-9a-f]{64}$/);
    const metaPath = path.join(memoryRoot, dirNames[0], '_meta.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    assert.equal(meta.chatKey, chatKey);
    assert.deepEqual(repo.listChats(), [chatKey]);
    assert.equal(repo.getMember(chatKey, '50001').impressions[0].content, 'long key note');
    assert.equal(repo.verify().ok, true);

    const { chatKey: _removed, ...withoutChatKey } = meta;
    fs.writeFileSync(metaPath, JSON.stringify(withoutChatKey), 'utf8');
    assert.ok(repo.verify().problems.some(problem => problem.reason === 'chat-key-meta-missing'));
    assert.ok(!repo.listChats().includes(chatKey));

    fs.writeFileSync(metaPath, JSON.stringify({ ...meta, chatKey: 'private:other-long-key' }), 'utf8');
    assert.ok(repo.verify().problems.some(problem => problem.reason === 'chat-key-meta-mismatch'));
    assert.ok(!repo.listChats().includes(chatKey));
    assertWithinMemory(memoryRoot, walkFiles(memoryRoot));
  });

  await check('6 memberKeyFor is stable and injective across collision, unicode, case, whitespace, long and name keys', () => {
    const ids = [
      'local-user', 'local_user', 'local.user', 'Local_User', 'local user', 'local\u00a0user',
      '用户-甲', '用户_甲', 'a-b', 'a_b', 'a.b', 'A', 'a',
      'a'.repeat(123), 'a'.repeat(124), 'a'.repeat(400),
      '12345', '012345', '12345678901234567890', 'x'.repeat(199), 'x'.repeat(200),
    ];
    const keys = ids.map((id) => memberKeyFor(id));
    assert.equal(new Set(keys).size, ids.length);
    assert.equal(memberKeyFor('  local-user  '), memberKeyFor('local-user'));
    assert.equal(memberKeyFor('12345'), '12345');
    assert.equal(memberKeyFor('012345'), '012345');
    assert.notEqual(memberKeyFor('12345'), memberKeyFor('012345'));
    for (let index = 0; index < ids.length; index += 1) {
      const key = keys[index];
      assert.ok(key.length <= 200);
      assert.ok(!/[\s/\\]/.test(key));
      if (!/^\d+$/.test(ids[index])) {
        assert.ok(key.startsWith('u2_') || key.startsWith('u2h_'));
        assert.notEqual(key, legacyMemberKeyFor(ids[index]));
      }
    }
    const names = ['a-b', 'a_b', 'A', 'a', '张三', '张 三', 'x'.repeat(40), 'x'.repeat(41), 'x'.repeat(200)];
    const nameKeys = names.map((name) => memberKeyFor('', name));
    assert.equal(new Set(nameKeys).size, names.length);
    assert.equal(memberKeyFor('', ' 张三 '), memberKeyFor('', '张三'));
    for (const key of nameKeys) {
      assert.ok(key.startsWith('_n2_') || key.startsWith('_n2h_'));
      assert.ok(key.length <= 200);
    }
  });

  await check('7 JSON three colliding ids stay isolated across reopen, append, profile, refs, modify and delete', () => {
    const dataDir = path.join(tmpRoot, 'collision-data');
    fs.mkdirSync(dataDir, { recursive: true });
    const chatKey = 'private:local_members';
    const identities = [
      { userId: 'local-user', name: 'Dash', content: 'JSON_DASH', personId: 'p-dash', rev: 4 },
      { userId: 'local_user', name: 'Underscore', content: 'JSON_UNDERSCORE', personId: 'p-under', rev: 5 },
      { userId: 'local.user', name: 'Dot', content: 'JSON_DOT', personId: 'p-dot', rev: 6 },
    ];
    const byUser = new Map(identities.map((item) => [item.userId, item]));
    const repo = new JsonMemoryRepository({ dataDir, now });
    repo.setIdentityResolver(({ userId }) => {
      const item = byUser.get(String(userId).trim());
      return item ? { personId: item.personId, platform: 'example', platformUid: item.userId, linkRevision: item.rev } : null;
    });
    const memory = new MemoryStore({ repository: repo, now, preferredName: () => '', memberNotes: memberNotes() });
    for (const item of identities) {
      memory.append(chatKey, 'memberImpression', item.content, { userId: item.userId, target: item.name });
    }
    const expected = Object.fromEntries(identities.map((item) => [item.userId, memberKeyFor(item.userId)]));
    assert.equal(Object.values(expected).length, 3);
    assert.equal(new Set(Object.values(expected)).size, 3);

    const listed = repo.listMembers(chatKey);
    assert.equal(listed.length, 3);
    assert.deepEqual(listed.map((m) => m.memberKey).sort(), Object.values(expected).sort());
    for (const item of identities) {
      const found = listed.find((m) => m.userId === item.userId);
      assert.ok(found);
      assert.equal(found.memberKey, expected[item.userId]);
      assert.deepEqual(found.impressions.map((entry) => entry.content), [item.content]);
      assert.deepEqual(repo.getMember(chatKey, item.userId).impressions.map((entry) => entry.content), [item.content]);
    }
    assert.equal(memory.query(chatKey).memberImpression.length, 3);
    const view = memory.members(chatKey);
    assert.equal(view.length, 3);
    assert.deepEqual(view.map((m) => m.memberKey).sort(), Object.values(expected).sort());

    for (const item of identities) {
      memory.saveProfile(chatKey, expected[item.userId], {
        stable: [{ content: `PROFILE_${item.name}`, kind: 'stable', createdAt: T0, source: 'owner', pinned: true }],
        recent: [], candidates: [], source: 'owner',
      });
    }
    memory.append(chatKey, 'memberImpression', 'JSON_DASH_APPENDED', { userId: 'local-user', target: 'Dash' });
    assert.deepEqual(repo.getProfile(chatKey, expected['local-user']).stable.map((e) => e.content).sort(),
      ['JSON_DASH_APPENDED', 'PROFILE_Dash'].sort());
    assert.deepEqual(repo.getProfile(chatKey, expected.local_user).stable.map((e) => e.content), ['PROFILE_Underscore']);
    assert.deepEqual(repo.getProfile(chatKey, expected['local.user']).stable.map((e) => e.content), ['PROFILE_Dot']);

    const refs = repo.impressionRefs({ chatKey, limit: 100 });
    assert.equal(refs.length, 4);
    for (const ref of refs) {
      const owner = identities.find((item) => item.userId === ref.platformUid);
      assert.ok(owner);
      assert.ok(ref.impressionId.startsWith(`${chatKey}:${expected[owner.userId]}:`));
    }
    assert.ok(memory.markAccountSplitPendingReview({ platform: 'example', platformUid: 'local-user', linkRevision: 4 }) >= 1);
    const pendingDash = memory.identityRefsState('local-user', { chatKey, state: 'pending_review' });
    assert.equal(pendingDash.status, 'ok');
    assert.equal(pendingDash.complete, true);
    assert.ok(pendingDash.refs.length >= 1);
    assert.ok(pendingDash.refs.every((ref) => ref.platformUid === 'local-user' && ref.impressionId.includes(expected['local-user'])));
    assert.equal(memory.identityRefsState('local_user', { chatKey, state: 'pending_review' }).refs.length, 0);
    assert.ok(repo.impressionRefs({ chatKey, platformUid: 'local_user', limit: 100 })
      .every((ref) => ref.state === 'active' && ref.platformUid === 'local_user'));

    const reopenedRepo = new JsonMemoryRepository({ dataDir, now: () => T0 + 10 });
    const reopened = new MemoryStore({ repository: reopenedRepo, now: () => T0 + 10, preferredName: () => '', memberNotes: memberNotes() });
    assert.equal(reopened.query(chatKey).memberImpression.length, 4);
    assert.equal(reopened.members(chatKey).length, 3);
    assert.deepEqual(reopenedRepo.getMember(chatKey, 'local.user').impressions.map((e) => e.content), ['JSON_DOT']);
    assert.ok(reopenedRepo.getProfile(chatKey, expected['local-user']).stable.some((e) => e.content === 'JSON_DASH_APPENDED'));
    assert.deepEqual(reopenedRepo.getProfile(chatKey, expected.local_user).stable.map((e) => e.content), ['PROFILE_Underscore']);
    reopened.append(chatKey, 'memberImpression', 'JSON_UNDERSCORE_AFTER_REOPEN', { userId: 'local_user', target: 'Underscore' });
    assert.equal(reopened.query(chatKey).memberImpression.length, 5);
    assert.deepEqual(reopenedRepo.getMember(chatKey, 'local-user').impressions.map((e) => e.content),
      ['JSON_DASH', 'JSON_DASH_APPENDED']);
    assert.deepEqual(reopenedRepo.getMember(chatKey, 'local_user').impressions.map((e) => e.content),
      ['JSON_UNDERSCORE', 'JSON_UNDERSCORE_AFTER_REOPEN']);
    assert.deepEqual(reopenedRepo.getMember(chatKey, 'local.user').impressions.map((e) => e.content), ['JSON_DOT']);

    reopenedRepo.putMember({
      chatKey, userId: 'local.user', name: 'Dot', memberKey: expected['local.user'],
      impressions: [{ content: 'JSON_DOT_MODIFIED', createdAt: T0 + 20 }],
    });
    assert.deepEqual(reopenedRepo.getMember(chatKey, 'local.user').impressions.map((e) => e.content), ['JSON_DOT_MODIFIED']);
    assert.deepEqual(reopenedRepo.getMember(chatKey, 'local-user').impressions.map((e) => e.content),
      ['JSON_DASH', 'JSON_DASH_APPENDED']);
    assert.deepEqual(reopenedRepo.getMember(chatKey, 'local_user').impressions.map((e) => e.content),
      ['JSON_UNDERSCORE', 'JSON_UNDERSCORE_AFTER_REOPEN']);

    reopenedRepo.deleteMember(chatKey, 'local-user');
    const afterDelete = reopenedRepo.listMembers(chatKey);
    assert.equal(afterDelete.length, 2);
    assert.deepEqual(afterDelete.map((m) => m.userId).sort(), ['local.user', 'local_user']);
    assert.equal(reopenedRepo.getProfile(chatKey, expected['local-user']), null);
    assert.ok(reopenedRepo.getProfile(chatKey, expected.local_user));
    const finalStore = new MemoryStore({ repository: new JsonMemoryRepository({ dataDir, now }), now, preferredName: () => '', memberNotes: memberNotes() });
    assert.deepEqual(finalStore.query(chatKey).memberImpression.map((e) => e.content).sort(),
      ['JSON_DOT_MODIFIED', 'JSON_UNDERSCORE', 'JSON_UNDERSCORE_AFTER_REOPEN'].sort());
  });

  await check('8 JSON legacy colliding files load distinctly; ambiguous profile stays unattached; refs/history recover by explicit evidence', () => {
    const dataDir = path.join(tmpRoot, 'legacy-collision-data');
    const chatKey = 'group:100';
    const chatDir = path.join(dataDir, 'memory', 'group_100');
    fs.mkdirSync(chatDir, { recursive: true });
    const dashDigest = contentDigest('OLD_JSON_DASH');
    const underDigest = contentDigest('OLD_JSON_UNDERSCORE');
    fs.writeFileSync(path.join(chatDir, 'local-user.json'), JSON.stringify({
      userId: 'local-user', name: 'Dash',
      impressions: [{ content: 'OLD_JSON_DASH', createdAt: T0 }], updatedAt: T0, lastConsolidatedAt: 0,
    }), 'utf8');
    fs.writeFileSync(path.join(chatDir, 'local_user.json'), JSON.stringify({
      userId: 'local_user', name: 'Underscore',
      impressions: [{ content: 'OLD_JSON_UNDERSCORE', createdAt: T0 }], updatedAt: T0, lastConsolidatedAt: 0,
    }), 'utf8');
    fs.writeFileSync(path.join(chatDir, '_meta.json'), JSON.stringify({
      chatKey,
      history: [
        { chatKey, memberKey: 'u_local_user', userId: 'local.user', seq: 1, digest: dashDigest, content: 'OLD_JSON_DASH', createdAt: T0, firstSeenAt: T0, endedAt: T0, active: false },
        { chatKey, memberKey: 'u_local_user', userId: 'local.user', seq: 2, digest: underDigest, content: 'OLD_JSON_UNDERSCORE', createdAt: T0, firstSeenAt: T0, endedAt: null, active: true },
      ],
      refs: [{
        impressionId: `${chatKey}:u_local_user:${dashDigest}`, personId: 'p-dash', platform: 'example', platformUid: 'local-user',
        chatKey, scope: { kind: 'group', id: '100' }, evidenceRef: `memory:${chatKey}:u_local_user:${dashDigest}`,
        linkRevision: 4, state: 'pending_review', createdAt: T0,
      }],
      profiles: {
        u_local_user: {
          chatKey, memberKey: 'u_local_user', revision: 1,
          stable: [{ content: 'UNATTRIBUTED_LEGACY_PROFILE', kind: 'stable', createdAt: T0, source: 'owner' }],
          recent: [], candidates: [], updatedAt: T0, lastConfirmedAt: T0, source: 'owner',
        },
      },
    }), 'utf8');
    const repo = new JsonMemoryRepository({ dataDir, now });
    const members = repo.listMembers(chatKey);
    assert.equal(members.length, 2);
    assert.deepEqual(members.map((m) => m.memberKey).sort(), [memberKeyFor('local-user'), memberKeyFor('local_user')].sort());
    assert.deepEqual(repo.getMember(chatKey, 'local-user').impressions.map((e) => e.content), ['OLD_JSON_DASH']);
    assert.deepEqual(repo.getMember(chatKey, 'local_user').impressions.map((e) => e.content), ['OLD_JSON_UNDERSCORE']);
    assert.equal(repo.getProfile(chatKey, memberKeyFor('local-user')), null);
    assert.equal(repo.getProfile(chatKey, memberKeyFor('local_user')), null);
    assert.equal(repo.getProfile(chatKey, 'u_local_user').stable[0].content, 'UNATTRIBUTED_LEGACY_PROFILE');
    const refs = repo.impressionRefs({ chatKey, platformUid: 'local-user', state: 'pending_review' });
    assert.equal(refs.length, 1);
    assert.equal(refs[0].impressionId, `${chatKey}:${memberKeyFor('local-user')}:${dashDigest}`);
    const history = repo.impressionHistory({ chatKey, limit: 20 });
    assert.equal(history.length, 2);
    for (const row of history) {
      const owner = row.content === 'OLD_JSON_DASH' ? 'local-user' : 'local_user';
      assert.equal(row.memberKey, memberKeyFor(owner));
      assert.equal(row.userId, owner);
      assert.equal(row.active, true);
    }
    assert.deepEqual(repo.verify(), { ok: true, members: 2, problems: [] });
  });

  console.log(JSON.stringify({ status: 'PASS', suite: 'memory-json-safety', checks }));
} finally {
  resetConfig();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

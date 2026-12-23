// Local Channel + legacy Gateway adapter unit test (public adapter, synthetic data).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createLocalChannel } from '../src/local-channel/index.js';
import { createLocalSender } from '../src/local-channel/sender.js';
import { localChatKey, isLocalChatKey, localUserIdOf } from '../src/local-channel/identity.js';
import { parseChatKey } from '../src/identity/chat-key.js';
import { validateDeliveryOutcome } from '../src/capabilities/delivery/outcome.js';
import { createRuntimeContext, createModelGateway, createMockProvider } from '../src/runtime/index.js';
import { createLegacyGatewayAdapter } from '../src/runtime/model-adapters/legacy-gateway-adapter.js';

test('local channel: synthetic ingress and explicit local delivery receipts', async () => {
  const seen = [];
  const channel = createLocalChannel({ now: () => 1700000000000, onMessage: (chatKey, entry) => seen.push([chatKey, entry]) });
  try {
    assert.equal(channel.platform, 'local');
    assert.equal(channel.local, true);
    const key = localChatKey('local-user');
    assert.ok(isLocalChatKey(key));
    assert.equal(parseChatKey(key).ok, true);
    assert.equal(parseChatKey(key).shape, 'connection');
    const received = await channel.ingress.submit({ text: 'hello local runtime' });
    assert.equal(received.chatKey, key);
    assert.equal(received.entry.text, 'hello local runtime');
    assert.equal(received.entry.local, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0][1].mid, received.entry.mid);

    const result = await channel.sender.sendTextBatch(key, ['first line', 'second line']);
    assert.equal(result.failed.length, 0);
    assert.equal(result.sent.length, 2);
    assert.equal(result.sent[0].local, true);
    assert.equal(result.sent[0].chatKey, key);
    assert.match(result.sent[0].messageId, /^local-/);

    const dup = await channel.sender.sendTextBatch(key, ['first line']);
    assert.equal(dup.sent[0].deduped, true);
    const outcome = await channel.sender.sendTextBatchWithOutcome(key, ['fresh text']);
    assert.equal(outcome.outcome, 'sent');
    assert.equal(outcome.state, 'sent');
    assert.equal(outcome.confirmedPartCount, 1);
    assert.equal(outcome.unconfirmedPartCount, 0);
    assert.match(outcome.sent[0].messageId, /^local-/);

    const dedupedOutcome = await channel.sender.sendTextBatchWithOutcome(key, ['first line']);
    assert.equal(dedupedOutcome.state, 'deduped');
    assert.equal(dedupedOutcome.outcome, 'deduped');
    assert.equal(dedupedOutcome.dedupeSource, 'confirmed');

    await assert.rejects(() => channel.sender.sendImage(key, {}), { code: 'LOCAL_CHANNEL_METHOD_UNSUPPORTED' });
    assert.equal(channel.sender.outbox.every(item => item.local === true), true);
    const drained = channel.sender.drainOutbox();
    assert.ok(drained.length >= 3);
  } finally {
    channel.close();
  }
  await assert.rejects(() => channel.ingress.submit({ text: 'after close' }), { code: 'LOCAL_CHANNEL_CLOSED' });
});

test('local channel: validates input and supports abort signal', async () => {
  const channel = createLocalChannel({ now: () => 1700000000000 });
  try {
    await assert.rejects(() => channel.ingress.submit({ text: '   ' }), { code: 'LOCAL_CHANNEL_EMPTY_MESSAGE' });
    await assert.rejects(() => channel.ingress.submit({ text: 'x', chatKey: 'bad key with spaces' }), { code: 'LOCAL_CHANNEL_INVALID_CHAT_KEY' });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () => channel.sender.sendTextBatch(localChatKey(), ['text'], { signal: controller.signal }),
      { code: 'LOCAL_DELIVERY_ABORTED' }
    );
    let beforeSendAwaited = false;
    const blocked = await channel.sender.sendTextBatchWithOutcome(localChatKey(), ['blocked'], {
      beforeSend: async () => { beforeSendAwaited = true; return false; }
    });
    assert.equal(beforeSendAwaited, true);
    assert.equal(blocked.state, 'failed');
    assert.equal(blocked.outcome, 'failed');
    assert.equal(blocked.errorCode, 'SEND_BLOCKED');
    assert.equal(blocked.retryable, false);
  } finally {
    channel.close();
  }
});

test('local channel: canonical identity and formal DeliveryOutcome boundaries', async () => {
  const channel = createLocalChannel({ now: () => 1_800_000_000_000 });
  try {
    const key = localChatKey('local-user');
    assert.equal(key, 'private:local_local-user');
    assert.equal(isLocalChatKey(key), true);
    const parsed = parseChatKey(key);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.kind, 'private');
    assert.equal(parsed.shape, 'connection');
    assert.equal(parsed.connTag, 'local');
    assert.equal(localUserIdOf(key), 'local-user');
    assert.equal(isLocalChatKey('private:local-user'), false);
    assert.equal(localUserIdOf('private:local-user'), '');
    assert.equal(isLocalChatKey('local:local-user'), false);
    assert.equal(localUserIdOf('local:local-user'), '');
    assert.equal(localChatKey('12345'), 'private:local_12345');
    assert.equal(isLocalChatKey('private:12345'), false);
    assert.equal(localUserIdOf('private:12345'), '');

    const sent = await channel.sender.sendTextBatchWithOutcome(key, ['first synthetic line', 'second synthetic line']);
    assert.equal(sent.state, 'sent');
    assert.equal(sent.outcome, 'sent');
    assert.equal(sent.confirmedPartCount, 2);
    assert.equal(sent.unconfirmedPartCount, 0);
    assert.equal(validateDeliveryOutcome(sent).ok, true);

    const deduped = await channel.sender.sendTextBatchWithOutcome(key, ['first synthetic line']);
    assert.equal(deduped.state, 'deduped');
    assert.equal(deduped.outcome, 'deduped');
    assert.equal(deduped.dedupeSource, 'confirmed');
    assert.equal(deduped.confirmedPartCount, 0);
    assert.equal(deduped.dedupedPartCount, 1);
    assert.equal(validateDeliveryOutcome(deduped).ok, true);

    const outboxBeforePreSend = channel.sender.outbox.length;
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    let beforeSendAwaited = false;
    let settled = false;
    const pending = channel.sender.sendTextBatchWithOutcome(key, ['blocked synthetic line'], {
      beforeSend: async () => {
        beforeSendAwaited = true;
        await gate;
        return false;
      }
    }).then(result => { settled = true; return result; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(beforeSendAwaited, true);
    assert.equal(settled, false);
    releaseGate();
    const blocked = await pending;
    assert.equal(blocked.state, 'failed');
    assert.equal(blocked.outcome, 'failed');
    assert.equal(blocked.errorCode, 'SEND_BLOCKED');
    assert.equal(blocked.retryable, false);
    assert.equal(blocked.cause, 'pre-send');
    assert.equal(validateDeliveryOutcome(blocked).ok, true);

    const rejected = await channel.sender.sendTextBatchWithOutcome(key, ['rejected synthetic line'], {
      beforeSend: async () => { throw Object.assign(new Error('gate unavailable'), { code: 'SEND_RATE_LIMITED' }); }
    });
    assert.equal(rejected.state, 'failed');
    assert.equal(rejected.outcome, 'failed');
    assert.equal(rejected.errorCode, 'SEND_RATE_LIMITED');
    assert.equal(rejected.retryable, false);
    assert.equal(rejected.cause, 'pre-send-retryable');
    assert.equal(validateDeliveryOutcome(rejected).ok, true);

    const rejectedWithoutCode = await channel.sender.sendTextBatchWithOutcome(key, ['rejected without code'], {
      beforeSend: async () => { throw new Error('gate unavailable'); }
    });
    assert.equal(rejectedWithoutCode.state, 'failed');
    assert.equal(rejectedWithoutCode.errorCode, 'SEND_BLOCKED');
    assert.equal(rejectedWithoutCode.retryable, false);
    assert.equal(rejectedWithoutCode.cause, 'pre-send');
    assert.equal(validateDeliveryOutcome(rejectedWithoutCode).ok, true);

    assert.equal(channel.sender.outbox.length, outboxBeforePreSend);
  } finally {
    channel.close();
  }
});

test('local channel: invalid or mismatched synthetic identity is rejected', async () => {
  assert.throws(() => createLocalChannel({ userId: 123 }), { code: 'LOCAL_CHANNEL_INVALID_ID' });
  assert.throws(() => createLocalChannel({ userId: '' }), { code: 'LOCAL_CHANNEL_INVALID_ID' });
  assert.throws(() => createLocalChannel({ userId: 'bad id!' }), { code: 'LOCAL_CHANNEL_INVALID_ID' });
  assert.throws(() => createLocalChannel({ userId: null }), { code: 'LOCAL_CHANNEL_INVALID_ID' });
  assert.throws(() => createLocalChannel({ chatKey: 'private:local-user' }), { code: 'LOCAL_CHANNEL_INVALID_CHAT_KEY' });
  assert.throws(() => createLocalChannel({ chatKey: 'private:12345' }), { code: 'LOCAL_CHANNEL_INVALID_CHAT_KEY' });
  assert.throws(() => createLocalChannel({ chatKey: null }), { code: 'LOCAL_CHANNEL_INVALID_CHAT_KEY' });
  assert.throws(
    () => createLocalChannel({ userId: 'alice', chatKey: localChatKey('bob') }),
    { code: 'LOCAL_CHANNEL_IDENTITY_MISMATCH' }
  );
  const channel = createLocalChannel({ now: () => 1_800_000_000_000 });
  try {
    await assert.rejects(() => channel.ingress.submit({ text: 'x', userId: 42 }), { code: 'LOCAL_CHANNEL_INVALID_ID' });
    await assert.rejects(() => channel.ingress.submit({ text: 'x', userId: 'bad user' }), { code: 'LOCAL_CHANNEL_INVALID_ID' });
    await assert.rejects(() => channel.ingress.submit({ text: 'x', userId: '' }), { code: 'LOCAL_CHANNEL_INVALID_ID' });
    await assert.rejects(() => channel.ingress.submit({ text: 'x', chatKey: 'private:12345' }), { code: 'LOCAL_CHANNEL_INVALID_CHAT_KEY' });
    await assert.rejects(() => channel.ingress.submit({ text: 'x', chatKey: 'private:wx1_alice' }), { code: 'LOCAL_CHANNEL_INVALID_CHAT_KEY' });
    await assert.rejects(
      () => channel.ingress.submit({ text: 'x', chatKey: ` ${localChatKey('alice')} ` }),
      { code: 'LOCAL_CHANNEL_INVALID_CHAT_KEY' }
    );
    await assert.rejects(
      () => channel.ingress.submit({ text: 'x', userId: 'alice', chatKey: localChatKey('bob') }),
      { code: 'LOCAL_CHANNEL_IDENTITY_MISMATCH' }
    );
    await assert.rejects(
      () => channel.ingress.submit({
        text: 'x', userId: 'conv-local-001', chatKey: localChatKey('conv-local-001'), senderId: 'local-user'
      }),
      { code: 'LOCAL_CHANNEL_INVALID_SENDER' }
    );
    await assert.rejects(() => channel.ingress.submit({ text: 'x', senderId: 42 }), { code: 'LOCAL_CHANNEL_INVALID_SENDER' });
    await assert.rejects(() => channel.ingress.submit({ text: 'x', senderId: 'other-user' }), { code: 'LOCAL_CHANNEL_INVALID_SENDER' });
    // None of the rejected inputs bound or changed the channel identity.
    assert.deepEqual(channel.syntheticIdentity, {
      userId: 'local-user', userName: 'Local User', chatKey: localChatKey('local-user')
    });
    const valid = await channel.ingress.submit({
      text: 'canonical local message', userId: 'local-user', chatKey: localChatKey('local-user'), senderId: 'local-user'
    });
    assert.equal(valid.entry.senderId, 'local-user');
  } finally {
    channel.close();
  }
});

test('local channel: binds one synthetic identity per channel and isolates state', async () => {
  const now = () => 1_800_000_000_000;
  const convKey = localChatKey('conv-local-001');
  const channel = createLocalChannel({ now });
  try {
    const submitted = await channel.ingress.submit({ chatKey: convKey, text: 'conversation message' });
    assert.equal(submitted.chatKey, convKey);
    assert.equal(submitted.entry.senderId, 'conv-local-001');
    assert.deepEqual(channel.syntheticIdentity, {
      userId: 'conv-local-001', userName: 'Local User', chatKey: convKey
    });
    assert.equal(Object.isFrozen(channel.syntheticIdentity), true);
    assert.equal(channel.platform, 'local');
    assert.equal(channel.local, true);
    assert.equal(channel.capabilities.externalNetwork, false);

    const sent = await channel.sender.sendTextBatch(convKey, ['local reply']);
    assert.equal(sent.sent[0].local, true);
    assert.equal(sent.sent[0].chatKey, convKey);

    const otherKey = localChatKey('conv-local-002');
    await assert.rejects(() => channel.ingress.submit({ text: 'other', chatKey: otherKey }), { code: 'LOCAL_CHANNEL_IDENTITY_MISMATCH' });
    await assert.rejects(() => channel.ingress.submit({ text: 'default' }), { code: 'LOCAL_CHANNEL_IDENTITY_MISMATCH' });
    await assert.rejects(
      () => channel.ingress.submit({ text: 'spoof', chatKey: convKey, senderId: 'local-user' }),
      { code: 'LOCAL_CHANNEL_INVALID_SENDER' }
    );
    assert.throws(
      () => channel.ingress.bindChat(otherKey, async () => {}),
      { code: 'LOCAL_CHANNEL_IDENTITY_MISMATCH' }
    );
    await assert.rejects(() => channel.sender.sendTextBatch(otherKey, ['cross-chat']), { code: 'LOCAL_CHANNEL_IDENTITY_MISMATCH' });
    const crossOutcome = await channel.sender.sendTextBatchWithOutcome(otherKey, ['cross-chat']);
    assert.equal(crossOutcome.errorCode, 'LOCAL_CHANNEL_IDENTITY_MISMATCH');
    assert.equal(crossOutcome.sent.length, 0);
    assert.equal(channel.ingress.entries.length, 1);
    assert.equal(channel.sender.outbox.filter(item => item.text === 'local reply').length, 1);
  } finally {
    channel.close();
  }

  // Lazy default local-user binding through bindChat + omitted userId.
  const defaultChannel = createLocalChannel({ now });
  try {
    const defaultKey = localChatKey('local-user');
    const detach = defaultChannel.ingress.bindChat(defaultKey, async () => {});
    const received = await defaultChannel.ingress.submit({ text: 'default flow' });
    assert.equal(received.chatKey, defaultKey);
    assert.deepEqual(defaultChannel.syntheticIdentity, {
      userId: 'local-user', userName: 'Local User', chatKey: defaultKey
    });
    detach();
  } finally {
    defaultChannel.close();
  }

  // Lazy binding through a sender target, then lock to that identity.
  const senderBound = createLocalChannel({ now });
  try {
    await senderBound.sender.sendTextBatch(localChatKey('alice'), ['first']);
    assert.deepEqual(senderBound.syntheticIdentity, {
      userId: 'alice', userName: 'Local User', chatKey: localChatKey('alice')
    });
    await assert.rejects(() => senderBound.ingress.submit({ text: 'x' }), { code: 'LOCAL_CHANNEL_IDENTITY_MISMATCH' });
    await assert.rejects(
      () => senderBound.sender.sendTextBatch(localChatKey('bob'), ['x']),
      { code: 'LOCAL_CHANNEL_IDENTITY_MISMATCH' }
    );
  } finally {
    senderBound.close();
  }

  // Different channels stay isolated even when they use the same synthetic user.
  const alice = createLocalChannel({ chatKey: localChatKey('alice'), now });
  const bob = createLocalChannel({ chatKey: localChatKey('bob'), now });
  try {
    await alice.ingress.submit({ chatKey: localChatKey('alice'), text: 'alice only' });
    await bob.ingress.submit({ chatKey: localChatKey('bob'), text: 'bob only' });
    assert.equal(alice.ingress.entries.length, 1);
    assert.equal(alice.ingress.entries[0].text, 'alice only');
    assert.equal(bob.ingress.entries[0].text, 'bob only');
    const aliceSent = await alice.sender.sendTextBatch(localChatKey('alice'), ['hello']);
    assert.equal(aliceSent.sent[0].deduped, false);
    assert.equal(alice.sender.outbox.length, 1);
    assert.equal(bob.sender.outbox.length, 0);
    await assert.rejects(() => bob.sender.sendTextBatch(localChatKey('alice'), ['spoof']), { code: 'LOCAL_CHANNEL_IDENTITY_MISMATCH' });
  } finally {
    alice.close();
    bob.close();
  }
  const first = createLocalChannel({ chatKey: localChatKey('local-user'), now });
  const second = createLocalChannel({ chatKey: localChatKey('local-user'), now });
  try {
    const firstSent = await first.sender.sendTextBatch(localChatKey('local-user'), ['same text']);
    assert.equal(firstSent.sent[0].deduped, false);
    const secondSent = await second.sender.sendTextBatch(localChatKey('local-user'), ['same text']);
    assert.equal(secondSent.sent[0].deduped, false);
    const firstDup = await first.sender.sendTextBatch(localChatKey('local-user'), ['same text']);
    assert.equal(firstDup.sent[0].deduped, true);
    assert.equal(second.sender.outbox.length, 1);
  } finally {
    first.close();
    second.close();
  }
});

test('local sender: rejects non-local targets and enforces optional target scope', async () => {
  const now = () => 1_800_000_000_000;
  assert.throws(() => createLocalSender({ chatKey: 'private:12345' }), { code: 'LOCAL_CHANNEL_INVALID_CHAT_KEY' });
  const standalone = createLocalSender({ now });
  try {
    const badKeys = [
      'private:12345', 'private:wx1_alice', 'private:local-user', 'local:local-user',
      ` ${localChatKey('alice')} `, '', 123, null
    ];
    for (const bad of badKeys) {
      await assert.rejects(() => standalone.sendTextBatch(bad, ['x']), { code: 'LOCAL_CHANNEL_INVALID_CHAT_KEY' });
    }
    const alice = await standalone.sendTextBatch(localChatKey('alice'), ['ok']);
    assert.equal(alice.failed.length, 0);
    assert.equal(alice.sent[0].local, true);
    const bob = await standalone.sendTextBatch(localChatKey('bob'), ['ok']);
    assert.equal(bob.sent[0].local, true);
    const badOutcome = await standalone.sendTextBatchWithOutcome('private:12345', ['x']);
    assert.equal(badOutcome.errorCode, 'LOCAL_CHANNEL_INVALID_CHAT_KEY');
    assert.equal(badOutcome.sent.length, 0);
    assert.equal(standalone.outbox.length, 2);
  } finally {
    standalone.close();
  }

  const scoped = createLocalSender({ chatKey: localChatKey('alice'), now });
  try {
    const ok = await scoped.sendTextBatchWithOutcome(localChatKey('alice'), ['scoped']);
    assert.equal(ok.state, 'sent');
    assert.equal(ok.confirmedPartCount, 1);
    await assert.rejects(() => scoped.sendTextBatch(localChatKey('bob'), ['cross']), { code: 'LOCAL_CHANNEL_IDENTITY_MISMATCH' });
    const cross = await scoped.sendTextBatchWithOutcome(localChatKey('bob'), ['cross']);
    assert.equal(cross.errorCode, 'LOCAL_CHANNEL_IDENTITY_MISMATCH');
    assert.equal(scoped.outbox.length, 1);
  } finally {
    scoped.close();
  }
});

test('legacy gateway adapter: Mock Provider tool call and tool result roundtrip', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-local-adapter-'));
  const runtime = createRuntimeContext({
    config: { dataDir: tmp, logDir: tmp, provider: 'mock', model: 'mock-model' },
    env: {}
  });
  const gateway = createModelGateway({
    runtime,
    providers: [createMockProvider({ id: 'mock', scenario: 'auto' })],
    defaultProvider: 'mock'
  });
  try {
    const adapter = createLegacyGatewayAdapter({ gateway, providerId: 'mock', model: 'mock-model' });
    const first = await adapter.complete({
      messages: [
        { role: 'system', content: 'You are a test assistant.' },
        { role: 'user', content: 'Search for registry [[tool:search_documents {"query":"registry"}]]' }
      ],
      tools: [{
        type: 'function',
        function: {
          name: 'search_documents',
          description: 'Search synthetic docs.',
          parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }
        }
      }]
    });
    assert.equal(first.message.role, 'assistant');
    assert.equal(first.message.tool_calls.length, 1);
    assert.equal(first.message.tool_calls[0].function.name, 'search_documents');
    assert.equal(first.finish_reason, 'tool_calls');
    assert.equal(first.raw.mock, true);

    const call = first.message.tool_calls[0];
    const second = await adapter.complete({
      messages: [
        { role: 'system', content: 'You are a test assistant.' },
        { role: 'user', content: 'Search for registry [[tool:search_documents {"query":"registry"}]]' },
        { role: 'assistant', content: first.message.content, tool_calls: first.message.tool_calls },
        { role: 'tool', tool_call_id: call.id, name: 'search_documents', content: '{"ok":true,"results":["registry entry"]}' }
      ],
      tools: [{
        type: 'function',
        function: {
          name: 'search_documents',
          description: 'Search synthetic docs.',
          parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }
        }
      }]
    });
    assert.equal(second.message.tool_calls, undefined);
    assert.match(second.message.content, /tool results/);
    assert.match(second.message.content, /search_documents/);
  } finally {
    gateway.close();
    runtime.close?.();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


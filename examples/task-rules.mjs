#!/usr/bin/env node
// Independent task rules reuse example.
//
// Uses only the public package subpath `amadeus-runtime/tasks/rules` with
// synthetic task events: no TaskBridge host, storage, sender, network or
// external agent process. Run from the repository root:
// node examples/task-rules.mjs

import assert from 'node:assert/strict';
import {
  validateTaskEvent,
  decideTaskTransition,
  formatTaskNotification,
  notificationPermitted,
  isControlledSource,
  createQueryPolicy
} from 'amadeus-runtime/tasks/rules';

const started = validateTaskEvent({
  version: 1,
  event: 'task.started',
  taskId: 'synthetic-task-1',
  source: 'codex',
  title: 'Codex: Synthetic task',
  status: 'started',
  timestamp: '2026-12-22T09:00:00.000Z'
});
assert.equal(started.taskId, 'synthetic-task-1');
assert.equal(started.status, 'started');

const completed = validateTaskEvent({
  version: 1,
  event: 'task.completed',
  taskId: 'synthetic-task-1',
  source: 'codex',
  title: 'Codex: Synthetic task',
  status: 'completed',
  timestamp: '2026-12-22T09:01:05.000Z',
  startedAt: '2026-12-22T09:00:00.000Z',
  finishedAt: '2026-12-22T09:01:05.000Z',
  resultSummary: 'Synthetic task finished and recorded a bounded summary.'
});
assert.equal(completed.status, 'completed');

const controlled = isControlledSource(completed.source);
const accepted = decideTaskTransition(
  { task: started },
  completed,
  { controlled }
);
assert.equal(accepted.action, 'accept');

const duplicate = decideTaskTransition(
  { task: completed },
  completed,
  { controlled }
);
assert.equal(duplicate.action, 'duplicate');

assert.throws(
  () => validateTaskEvent({ ...started, unexpectedField: true }),
  (error) => error.status === 400 && error.expose === true
);

assert.equal(notificationPermitted(completed), true);
assert.equal(notificationPermitted(completed, { enabled: false }), false);

const brief = formatTaskNotification(completed);
assert.ok(brief.includes('Codex'));
assert.ok(brief.includes('Synthetic task'));
assert.ok(brief.includes('Synthetic task finished'));

// Task query access requires a trusted platform identity and canonical private
// ChatKey. Empty allow lists stay closed unless the caller explicitly opts in.
const ownerActor = {
  platform: 'example',
  kind: 'private',
  chatKey: 'private:10001',
  chatId: '10001',
  senderId: '10001'
};
const ownerPolicy = createQueryPolicy(
  { ownerId: '10001', allow: { private: ['10001'] }, deny: { private: [] } },
  ownerActor
);
assert.equal(ownerPolicy.isOwner, true);
assert.equal(ownerPolicy.canQuery, true);
assert.equal(ownerPolicy.canReadTask({ requesterQQ: '20002' }), true);

const closedPolicy = createQueryPolicy({ ownerId: '10001', allow: { private: [] } }, ownerActor);
assert.equal(closedPolicy.canQuery, false);
const explicitPolicy = createQueryPolicy(
  { ownerId: '10001', allow: { private: [] }, allowAllWhenEmpty: true },
  { ...ownerActor, chatKey: 'private:20002', chatId: '20002', senderId: '20002' }
);
assert.equal(explicitPolicy.isOwner, false);
assert.equal(explicitPolicy.canQuery, true);
assert.equal(explicitPolicy.canReadTask({ requesterQQ: '10001' }), false);
const localPolicy = createQueryPolicy(
  { ownerId: '10001', allow: { private: [] }, allowAllWhenEmpty: true },
  { platform: 'local', kind: 'private', chatKey: 'private:local_10001', chatId: '10001', senderId: '10001' }
);
assert.equal(localPolicy.isOwner, false);
assert.equal(localPolicy.canQuery, false);

console.log('TASK RULES REUSE OK: validated=started/completed transition=accept duplicate=duplicate queryPolicy=trusted-identity');

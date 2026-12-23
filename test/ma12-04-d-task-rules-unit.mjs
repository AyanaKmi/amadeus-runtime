// MA-12-04-D focused checks: task notification/query rules extracted from
// TaskBridge are independently importable (no QQ/Electron/config/storage/Sender),
// and existing pure task policy modules remain the single formal source.
import assert from 'node:assert/strict';
import {
  TASK_EVENT_LIMIT, RESULT_SUMMARY_LIMIT, RESULT_PREVIEW_LIMIT,
  bridgeError, validateTaskEvent, formatTaskNotification, buildTaskNotification,
  controllerHintsAllowed, delegatedGenerationTaskId, queryTask, normalizeRecovery,
  notifiedWithoutSendEvidence, recoveryEvidenceDamaged
} from '../src/tasks/task-event-rules.js';
import { createQueryPolicy } from '../src/tasks/access-policy.js';
import { sanitizeText, boundText, extractResultSummary, boundedDisplay } from '../src/agents/control/text.js';
import { isNativeTurnTerminal, mapTurnStatus } from '../src/agents/codex/native-state.js';
import { mapStopReason } from '../src/agents/deepseek-harness/native-state.js';

let passed = 0;
const check = (name, fn) => { fn(); passed += 1; console.log(`PASS ${name}`); };

const startedEvent = {
  version: 1, event: 'task.started', taskId: 'codex-abc', source: 'codex',
  title: 'Codex: 示例任务', status: 'started', timestamp: '2026-12-22T09:00:00.000Z',
  startedAt: '2026-12-22T09:00:00.000Z'
};

check('task event validation/normalization keeps identity and bounded redaction', () => {
  const out = validateTaskEvent({ ...startedEvent, metadata: { apiKey: 'hidden', note: 'ok' } });
  assert.equal(out.version, 1);
  assert.equal(out.taskId, 'codex-abc');
  assert.equal(out.metadata.apiKey, '[redacted]');
  assert.equal(out.metadata.note, 'ok');
  assert.throws(() => validateTaskEvent({ ...startedEvent, status: 'completed', event: 'task.completed', exitCode: 2 }),
    { status: 400 });
  assert.throws(() => validateTaskEvent({ ...startedEvent, unknownField: true }), { status: 400 });
  assert.throws(() => validateTaskEvent({ ...startedEvent, source: 'other' }), { status: 400 });
  assert.ok(TASK_EVENT_LIMIT === 16 * 1024);
  assert.ok(RESULT_SUMMARY_LIMIT === 4000);
  assert.ok(RESULT_PREVIEW_LIMIT === 800);
  assert.equal(bridgeError(409, 'conflict').expose, true);
});

check('task notification text composition and controller hints', () => {
  const failed = {
    taskId: 'codex-abc', source: 'codex', title: 'Codex: 示例任务', status: 'failed',
    error: 'boom', resultSummary: '已记录的结果',
    metadata: { externalReasonKind: 'blocked', externalErrorCode: 'E_TEST' },
    startedAt: '2026-12-22T09:00:00.000Z', finishedAt: '2026-12-22T09:01:05.000Z'
  };
  const brief = formatTaskNotification(failed);
  assert.match(brief, /Codex 失败 · 示例任务/);
  assert.match(brief, /原因：被阻塞/);
  assert.match(brief, /错误码：E_TEST/);
  assert.match(brief, /耗时：1m 5s/);
  const record = { version: 2, control: { cwd: 'C:/synthetic/project' }, task: { ...failed, taskId: 'codex-control-1' } };
  assert.equal(controllerHintsAllowed(record, { externalAgentControl: { enabled: true, projects: { a: 'c:/synthetic/project' } } }), true);
  assert.equal(controllerHintsAllowed(record, { externalAgentControl: { enabled: false, projects: { a: 'c:/synthetic/project' } } }), false);
  const parts = buildTaskNotification(record, {
    includeBrief: true, hints: true
  });
  assert.ok(parts[0].includes('Codex 失败'));
  assert.equal(parts[1], 'codex-control-1');
  assert.match(parts[2], /\/codex send/);
  assert.equal(delegatedGenerationTaskId('req-1'), 'dsh-control-req-1');
});

check('task query projection enforces identity, policy and result control', () => {
  const record = {
    version: 1,
    notification: 'sent',
    notificationDetail: { attempts: 1, lastAttemptAt: '2026-12-22T09:02:00.000Z', failureKind: 'send-partial' },
    notificationRecovery: { entries: [{ at: '2026-12-22T09:03:00.000Z', outcome: 'unknown', failureKind: 'send-unknown' }] },
    task: {
      taskId: 'codex-abc', source: 'codex', status: 'completed', title: 'Codex: 示例任务',
      resultSummary: '已完成的结果', requesterQQ: '10001', timestamp: '2026-12-22T09:00:00.000Z',
      startedAt: '2026-12-22T09:00:00.000Z', finishedAt: '2026-12-22T09:00:10.000Z',
      project: 'C:/private/project'
    }
  };
  assert.equal(queryTask(record, { key: 'codex-abc' }, () => false, false), false);
  assert.equal(queryTask(record, { key: 'wrong' }, () => true, false), null);
  const projected = queryTask(record, { key: 'codex-abc' }, identity => identity.requesterQQ === '10001', true);
  assert.equal(projected.taskId, 'codex-abc');
  assert.equal(projected.status, 'completed');
  assert.equal(projected.resultSummary, '已完成的结果');
  assert.equal(projected.title, 'Codex: 示例任务');
  assert.equal(projected.project, 'project');
  assert.equal(projected.notification, 'sent');
  assert.equal(projected.notificationDetail.attempts, 1);
  assert.equal(projected.notificationDetail.failureKind, 'send-partial');
  assert.equal(projected.notificationRecovery.entries[0].outcome, 'unknown');
  assert.ok(record.task.resultSummary);
  const hidden = queryTask({ ...record, task: { ...record.task, resultSummary: 'token=secret' } },
    { key: 'codex-abc' }, () => true, true);
  assert.equal(hidden.resultSummary.includes('secret'), false);
});

check('recovery evidence parsing stays bounded and conservative', () => {
  assert.deepEqual(normalizeRecovery({ entries: [
    { at: '2026-12-22T09:00:00.000Z', outcome: 'sent' },
    { at: 'bad-time', outcome: 'failed' },
    { at: '2026-12-22T09:01:00.000Z', outcome: 'failed', failureKind: 'send-rejected' }
  ] }).entries, [
    { at: '2026-12-22T09:00:00.000Z', outcome: 'sent' },
    { at: '2026-12-22T09:01:00.000Z', outcome: 'failed', failureKind: 'send-rejected' }
  ]);
  assert.equal(notifiedWithoutSendEvidence({ attempts: 0, failureKind: 'owner-unavailable' }), true);
  assert.equal(notifiedWithoutSendEvidence({ attempts: 1, failureKind: 'owner-changed' }), false);
  assert.equal(notifiedWithoutSendEvidence({ attempts: 1, failureKind: 'send-unknown' }), false);
  assert.equal(recoveryEvidenceDamaged({ entries: [{ at: 'bad', outcome: 'sent' }] }), true);
  assert.equal(recoveryEvidenceDamaged({ entries: [{ at: '2026-12-22T09:00:00.000Z', outcome: 'sent' }] }), false);
});

check('pure query policy, control text and native-state mappings stay importable', () => {
  const policy = createQueryPolicy({
    ownerId: '10001', allow: { private: ['10001'] }
  }, { platform: 'example', kind: 'private', chatKey: 'private:10001', chatId: '10001', senderId: '10001' });
  assert.equal(policy.isOwner, true);
  assert.equal(policy.canQuery, true);
  assert.equal(policy.canReadTask({ requesterQQ: '10001' }), true);
  const denied = createQueryPolicy({ ownerId: '10001' },
    { platform: 'example', kind: 'group', chatKey: 'group:20001', chatId: '20001', senderId: '20001' });
  assert.equal(denied.canQuery, false);
  const redacted = sanitizeText('token=abcdef123456');
  assert.ok(redacted.includes('[redacted]'));
  assert.equal(redacted.includes('abcdef123456'), false);
  assert.equal(extractResultSummary('ok').length, 2);
  assert.equal(boundText('x'.repeat(5000)).length <= 4050, true);
  assert.equal(boundedDisplay('x'.repeat(2000), 100).length <= 100, true);
  assert.equal(isNativeTurnTerminal('completed'), true);
  assert.equal(isNativeTurnTerminal('mystery'), false);
  assert.deepEqual(mapTurnStatus('failed'), { status: 'failed' });
  assert.equal(mapTurnStatus('mystery'), null);
  assert.equal(mapStopReason('cancelled').status, 'cancelled');
});

console.log(`ma12-04-d task rules: ${passed} checks passed`);

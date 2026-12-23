// Prompt Runtime 单元测试（Phase 03 / Batch 7-B，离线、无真实模型/无外部服务）。
// 来源类型：公开独立实现（测试夹具仅使用合成内容与占位信息）。
// 运行：node test/prompt-runtime-unit.mjs
import assert from 'node:assert/strict';
import {
  createPromptAssembler,
  assemblePrompt,
  buildModelRequest,
  PromptRuntimeError,
  NEUTRAL_DEFAULT_LAYER_TEXT,
  NEUTRAL_DYNAMIC_BOUNDARY_TEXT,
  estimateChars,
  MAX_CHARS_CAP
} from '../src/runtime/prompt/index.js';

let checks = 0;
const check = async (name, fn) => {
  await fn();
  checks += 1;
  console.log('PASS', name);
};

function expectCode(fn, code) {
  let thrown = null;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, `expected ${code}`);
  assert.equal(thrown.code, code, `expected ${code}, got ${thrown.code}: ${thrown.message}`);
  assert.ok(thrown instanceof PromptRuntimeError);
  return thrown;
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

const layer = (layerKey, content, source = 'runtime', trust = 'trusted', extra = {}) => ({
  layer: layerKey,
  content,
  source,
  trust,
  ...extra
});

function createSession({ id, messages }) {
  const calls = [];
  return {
    id,
    calls,
    getHistory(options = {}) {
      calls.push(options);
      const list = Array.isArray(messages) ? messages : [];
      const limit = options.limit;
      const sliced = limit === undefined ? list : (limit <= 0 ? [] : list.slice(-limit));
      return JSON.parse(JSON.stringify(sliced));
    }
  };
}

try {
  await check('1 L1-L5 explicit layers assemble in order with public layer ids and roles', async () => {
    const assembler = createPromptAssembler({ now: () => 0 });
    const assembled = assembler.assemble({
      layers: [
        layer('L1', 'IDENTITY_ALPHA'),
        layer('L2', 'SAFETY_BETA'),
        layer('L3', 'TOOLS_GAMMA'),
        layer('L4', 'PERSONAL_DELTA'),
        layer('L5', 'DYNAMIC_EPSILON', 'user', 'untrusted')
      ]
    });
    assert.equal(assembled.messages.length, 2);
    const system = assembled.messages[0];
    assert.equal(system.role, 'system');
    const positions = ['IDENTITY_ALPHA', 'SAFETY_BETA', 'TOOLS_GAMMA', 'PERSONAL_DELTA']
      .map((text) => system.content.indexOf(text));
    assert.ok(positions.every((index) => index >= 0));
    assert.deepEqual([...positions].sort((a, b) => a - b), positions);
    assert.ok(!system.content.includes('DYNAMIC_EPSILON'));
    assert.ok(system.content.includes('【身份介绍】'));
    assert.ok(system.content.includes('【安全与权限】'));
    assert.ok(system.content.includes('【工具与行为规则】'));
    assert.ok(system.content.includes('【专属人设】'));
    assert.equal(assembled.messages[1].role, 'user');
    assert.ok(assembled.messages[1].content.includes('DYNAMIC_EPSILON'));
    assert.ok(assembled.messages[1].content.includes(NEUTRAL_DYNAMIC_BOUNDARY_TEXT));
    assert.ok(assembled.messages[1].content.includes('【本轮动态上下文】'));

    assert.deepEqual(assembled.layers.map((entry) => entry.id), ['identity', 'safety', 'tools', 'personal', 'dynamic']);
    assert.deepEqual(assembled.layers.map((entry) => entry.slot), ['L1', 'L2', 'L3', 'L4', 'L5']);
    assert.deepEqual(assembled.layers.map((entry) => entry.role), ['system', 'system', 'system', 'system', 'user']);
    assert.ok(assembled.layers.every((entry) => entry.hidden === false && entry.chars > 0));
    assert.ok(assembled.layers.every((entry) => Array.isArray(entry.segments)));
    assert.ok(assembled.text.includes('IDENTITY_ALPHA') && assembled.text.includes('DYNAMIC_EPSILON'));

    assert.equal(assembled.diagnostics.version, 'prompt-runtime/1');
    assert.equal(assembled.diagnostics.estimated, 'chars');
    assert.match(assembled.diagnostics.hash, /^[a-f0-9]{64}$/);
    assert.deepEqual(assembled.diagnostics.enabledLayers, ['L1', 'L2', 'L3', 'L4', 'L5']);
    assert.ok(assembled.diagnostics.sourceTypes.includes('runtime'));
    assert.ok(assembled.diagnostics.sourceTypes.includes('user'));
    assert.equal(assembled.diagnostics.chars.total, estimateChars(assembled.messages, assembled.tools));
    assert.equal(assembled.diagnostics.tools.exposed, 0);
    // L5 含 untrusted 用户数据 + trusted 边界说明，层信任汇总为 mixed
    assert.equal(assembled.diagnostics.layers[4].trust, 'mixed');
    assert.equal(assembled.diagnostics.layers[0].trust, 'trusted');

    for (const text of Object.values(NEUTRAL_DEFAULT_LAYER_TEXT)) {
      assert.ok(!system.content.includes(text));
    }
  });

  await check('2 neutral defaults, empty layers and includeDefaults', async () => {
    const assembler = createPromptAssembler({ now: () => 0 });
    const defaults = assembler.assemble({});
    assert.equal(defaults.messages.length, 1);
    assert.equal(defaults.messages[0].role, 'system');
    for (const key of ['identity', 'safety', 'tools']) {
      assert.ok(defaults.messages[0].content.includes(NEUTRAL_DEFAULT_LAYER_TEXT[key]));
    }
    assert.ok(!defaults.messages[0].content.includes('【专属人设】'));
    assert.ok(!defaults.messages[0].content.includes('【本轮动态上下文】'));
    assert.equal(defaults.layers.find((entry) => entry.id === 'personal').hidden, true);
    assert.equal(defaults.layers.find((entry) => entry.id === 'dynamic').hidden, true);
    assert.equal(defaults.layers.find((entry) => entry.id === 'personal').text, '');
    assert.equal(defaults.layers.find((entry) => entry.id === 'dynamic').text, '');
    assert.deepEqual(defaults.diagnostics.enabledLayers, ['L1', 'L2', 'L3']);
    assert.ok(defaults.layers.filter((entry) => ['identity', 'safety', 'tools'].includes(entry.id))
      .every((entry) => entry.defaulted === true));

    const noDefaults = createPromptAssembler({ includeDefaults: false, now: () => 0 }).assemble({});
    assert.equal(noDefaults.messages.length, 0);
    assert.equal(noDefaults.text, '');
    assert.deepEqual(noDefaults.diagnostics.enabledLayers, []);

    const mixed = assembler.assemble({
      layers: [
        layer('L4', ''),
        layer('L5', '   '),
        layer('L1', '')
      ]
    });
    assert.equal(mixed.layers.find((entry) => entry.id === 'personal').hidden, true);
    assert.equal(mixed.layers.find((entry) => entry.id === 'dynamic').hidden, true);
    // 显式空 L1 抑制默认身份；L2 安全层仍回落默认安全内容
    assert.equal(mixed.layers.find((entry) => entry.id === 'identity').hidden, true);
    assert.equal(mixed.layers.find((entry) => entry.id === 'safety').hidden, false);
    assert.equal(mixed.layers.find((entry) => entry.id === 'safety').defaulted, true);
    assert.ok(!mixed.messages[0].content.includes(NEUTRAL_DEFAULT_LAYER_TEXT.identity));
    assert.ok(mixed.messages[0].content.includes(NEUTRAL_DEFAULT_LAYER_TEXT.safety));
    assert.deepEqual(mixed.diagnostics.enabledLayers, ['L2', 'L3']);
  });

  await check('3 source priority, override, merge and duplicate handling', async () => {
    const assembler = createPromptAssembler({ includeDefaults: false, now: () => 0 });

    const ordered = assembler.assemble({
      layers: [
        layer('L4', 'USER_PREF', 'user', 'trusted'),
        layer('L4', 'RUNTIME_PREF', 'runtime', 'trusted')
      ]
    });
    const personalText = ordered.layers.find((entry) => entry.id === 'personal').text;
    assert.ok(personalText.indexOf('USER_PREF') >= 0);
    assert.ok(personalText.indexOf('RUNTIME_PREF') > personalText.indexOf('USER_PREF'));

    const overridden = assembler.assemble({
      layers: [
        layer('L1', 'OLD_SESSION', 'session', 'trusted'),
        layer('L1', 'FINAL_IDENTITY', 'runtime', 'trusted', { override: true })
      ]
    });
    const identityText = overridden.layers.find((entry) => entry.id === 'identity').text;
    assert.ok(identityText.includes('FINAL_IDENTITY'));
    assert.ok(!identityText.includes('OLD_SESSION'));

    const merged = assembler.assemble({
      layers: [
        layer('L3', 'TOOL_A', 'runtime'),
        layer('L3', 'TOOL_B', 'runtime')
      ]
    });
    const toolsText = merged.layers.find((entry) => entry.id === 'tools').text;
    assert.ok(toolsText.indexOf('TOOL_A') >= 0);
    assert.ok(toolsText.indexOf('TOOL_B') > toolsText.indexOf('TOOL_A'));

    const deduped = assembler.assemble({
      layers: [
        layer('L3', 'TOOL_DUP', 'runtime'),
        layer('L3', 'TOOL_DUP', 'runtime')
      ]
    });
    const dedupedText = deduped.layers.find((entry) => entry.id === 'tools').text;
    assert.equal(dedupedText.split('TOOL_DUP').length - 1, 1);
    assert.ok(deduped.diagnostics.warnings.some((warning) => (
      warning.code === 'PROMPT_SEGMENT_DEDUPED' && warning.layer === 'tools'
    )));

    expectCode(() => assembler.assemble({
      layers: [
        { layer: 'L3', source: 'runtime', trust: 'trusted', segments: [{ id: 'dup.seg', content: 'ONE' }] },
        { layer: 'L3', source: 'runtime', trust: 'trusted', segments: [{ id: 'dup.seg', content: 'TWO' }] }
      ]
    }), 'PROMPT_LAYER_INVALID');

    const custom = createPromptAssembler({
      includeDefaults: true,
      now: () => 0,
      defaults: { layers: { L1: 'CUSTOM_DEFAULT_L1' } }
    });
    const fromDefault = custom.assemble({});
    assert.ok(fromDefault.messages[0].content.includes('CUSTOM_DEFAULT_L1'));
    assert.ok(!fromDefault.messages[0].content.includes(NEUTRAL_DEFAULT_LAYER_TEXT.identity));
    const fromExplicit = custom.assemble({ layers: [layer('L1', 'EXPLICIT_L1')] });
    assert.ok(fromExplicit.messages[0].content.includes('EXPLICIT_L1'));
    assert.ok(!fromExplicit.messages[0].content.includes('CUSTOM_DEFAULT_L1'));
  });

  await check('4 L2 safety layer rejects untrusted/user/tool/session content', async () => {
    const assembler = createPromptAssembler({ now: () => 0 });
    const forbidden = [
      ['user', 'trusted'],
      ['tool', 'untrusted'],
      ['session', 'trusted'],
      ['user', 'untrusted']
    ];
    for (const [source, trust] of forbidden) {
      expectCode(() => assembler.assemble({
        layers: [layer('L2', 'ATTACK_SAFETY', source, trust)]
      }), 'PROMPT_LAYER_TRUST_REQUIRED');
    }
    expectCode(() => assembler.assemble({
      layers: [{
        layer: 'L2',
        source: 'runtime',
        trust: 'trusted',
        segments: [{ content: 'ATTACK', source: 'tool', trust: 'untrusted' }]
      }]
    }), 'PROMPT_LAYER_TRUST_REQUIRED');
    expectCode(() => assembler.assemble({ layers: [layer('L1', 'USER_ID', 'user', 'trusted')] }), 'PROMPT_LAYER_TRUST_REQUIRED');
    expectCode(() => assembler.assemble({ layers: [layer('L3', 'USER_TOOL', 'user', 'trusted')] }), 'PROMPT_LAYER_TRUST_REQUIRED');
    expectCode(() => assembler.assemble({ layers: [{ layer: 'L4', content: 'UNT', source: 'user' }] }), 'PROMPT_LAYER_TRUST_REQUIRED');

    const runtime = assembler.assemble({ layers: [layer('L2', 'RUNTIME_SAFE_RULE', 'runtime', 'trusted')] });
    assert.ok(runtime.messages[0].content.includes('RUNTIME_SAFE_RULE'));
    assert.ok(!runtime.messages[0].content.includes(NEUTRAL_DEFAULT_LAYER_TEXT.safety));
    assert.ok(!runtime.messages[0].content.includes('ATTACK_SAFETY'));

    const emptySafety = assembler.assemble({ layers: [layer('L2', '')] });
    assert.ok(emptySafety.messages[0].content.includes(NEUTRAL_DEFAULT_LAYER_TEXT.safety));
    assert.equal(emptySafety.layers.find((entry) => entry.id === 'safety').defaulted, true);
  });

  await check('5 session.getHistory({limit}) and explicit history consumption', async () => {
    const session = createSession({
      id: 'sess-1',
      messages: [
        { role: 'user', content: 'Q1' },
        { role: 'assistant', content: 'A1' },
        { role: 'user', content: 'Q2' }
      ]
    });
    const assembler = createPromptAssembler({ includeDefaults: false, maxHistoryMessages: 2, now: () => 0 });
    const assembled = assembler.assemble({ session, sessionId: 'sess-1' });
    assert.deepEqual(session.calls, [{ limit: 2 }]);
    assert.deepEqual(assembled.messages.map((message) => message.role), ['assistant', 'user']);
    assert.deepEqual(assembled.messages.map((message) => message.content), ['A1', 'Q2']);
    assert.equal(assembled.diagnostics.history.source, 'session');
    assert.equal(assembled.diagnostics.history.fetched, true);
    assert.equal(assembled.diagnostics.history.identityVerified, true);
    // session.getHistory({limit:2}) 自身返回有界窗口（2 条），本层不再重复裁剪
    assert.equal(assembled.diagnostics.history.receivedMessages, 2);
    assert.equal(assembled.diagnostics.history.keptMessages, 2);
    assert.equal(assembled.diagnostics.history.trimmedByLimitMessages, 0);

    const explicit = assembler.assemble({ session, history: [{ role: 'user', content: 'EXPLICIT_ONLY' }] });
    assert.ok(explicit.messages.some((message) => message.content === 'EXPLICIT_ONLY'));
    assert.ok(!explicit.messages.some((message) => message.content === 'Q2'));
    assert.equal(session.calls.length, 1);
    assert.equal(explicit.diagnostics.history.source, 'explicit');

    const fromSystem = createPromptAssembler({ includeDefaults: false, now: () => 0 }).assemble({
      history: [
        { role: 'system', content: 'SYS_NOTE' },
        { role: 'system', content: 'INTERNAL_NOTE', internal: true },
        { role: 'user', content: 'USER_MSG' }
      ]
    });
    assert.deepEqual(fromSystem.messages.map((message) => message.role), ['user', 'user']);
    assert.ok(fromSystem.messages[0].content.includes('SYS_NOTE'));
    assert.ok(fromSystem.messages[0].content.includes('历史系统记录'));
    assert.ok(!fromSystem.messages.some((message) => message.role === 'system'));
    assert.equal(fromSystem.diagnostics.history.demotedSystemMessages, 1);
    assert.equal(fromSystem.diagnostics.history.droppedInternalSystemMessages, 1);
    assert.ok(fromSystem.diagnostics.warnings.some((warning) => warning.code === 'PROMPT_HISTORY_SYSTEM_DEMOTED'));
  });

  await check('6 tool call/result pairing preserved and invalid structures rejected', async () => {
    const assembler = createPromptAssembler({ includeDefaults: false, now: () => 0 });
    const history = [
      { role: 'user', content: 'compute' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'calculate', arguments: { expr: '1+1' } }] },
      { role: 'tool', tool_call_id: 'c1', name: 'calculate', content: '2' },
      { role: 'assistant', content: 'answer is 2' }
    ];
    const assembled = assembler.assemble({ history });
    assert.deepEqual(assembled.messages.map((message) => message.role), ['user', 'assistant', 'tool', 'assistant']);
    const call = assembled.messages[1];
    assert.equal(call.toolCalls[0].id, 'c1');
    assert.deepEqual(call.toolCalls[0].arguments, { expr: '1+1' });
    assert.equal(assembled.messages[2].toolCallId, 'c1');
    assert.equal(assembled.messages[2].name, 'calculate');
    assert.equal(assembled.messages[3].content, 'answer is 2');
    assert.ok(!('tool_call_id' in assembled.messages[2]));
    assert.equal(assembled.diagnostics.history.receivedMessages, 4);
    assert.equal(assembled.diagnostics.history.keptMessages, 4);

    const missingResult = [
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'calculate', arguments: {} }] }
    ];
    expectCode(() => assembler.assemble({ history: missingResult }), 'PROMPT_HISTORY_INVALID');
    expectCode(() => assembler.assemble({
      history: [{ role: 'tool', toolCallId: 'c1', content: 'x' }]
    }), 'PROMPT_HISTORY_INVALID');
    expectCode(() => assembler.assemble({
      history: [
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'calculate', arguments: {} }] },
        { role: 'tool', toolCallId: 'c2', content: 'x' }
      ]
    }), 'PROMPT_HISTORY_INVALID');
    expectCode(() => assembler.assemble({
      history: [
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'calculate', arguments: {} }] },
        { role: 'tool', toolCallId: 'c1', content: 'x' },
        { role: 'tool', toolCallId: 'c1', content: 'dup' }
      ]
    }), 'PROMPT_HISTORY_INVALID');
    expectCode(() => assembler.assemble({ history: [{ role: 'robot', content: 'x' }] }), 'PROMPT_HISTORY_INVALID');
    expectCode(() => assembler.assemble({ history: [{ role: 'user', content: 42 }] }), 'PROMPT_HISTORY_INVALID');
    expectCode(() => assembler.assemble({ history: 'not-array' }), 'PROMPT_HISTORY_INVALID');
    expectCode(() => assembler.assemble({
      history: [
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'calculate', arguments: 'not-object' }] }
      ]
    }), 'PROMPT_HISTORY_INVALID');
    const longId = 'x'.repeat(129);
    expectCode(() => assembler.assemble({
      history: [
        { role: 'assistant', content: '', toolCalls: [{ id: longId, name: 'calculate', arguments: {} }] },
        { role: 'tool', toolCallId: longId, content: 'x' }
      ]
    }), 'PROMPT_HISTORY_INVALID');
  });

  await check('7 history trimming respects count limit and keeps tool pairs intact', async () => {
    const history = [
      { role: 'user', content: 'OLD' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'calculate', arguments: { expr: '2+2' } }] },
      { role: 'tool', toolCallId: 'c1', content: '4' }
    ];
    const assembled = createPromptAssembler({ includeDefaults: false, maxHistoryMessages: 2, now: () => 0 })
      .assemble({ history });
    assert.deepEqual(assembled.messages.map((message) => message.role), ['assistant', 'tool']);
    assert.equal(assembled.messages[0].toolCalls[0].id, 'c1');
    assert.equal(assembled.messages[1].toolCallId, 'c1');
    assert.equal(assembled.diagnostics.history.receivedMessages, 3);
    assert.equal(assembled.diagnostics.history.keptMessages, 2);
    assert.equal(assembled.diagnostics.history.trimmedByLimitMessages, 1);
    assert.equal(assembled.diagnostics.history.trimmedByLimitUnits, 1);

    const one = createPromptAssembler({ includeDefaults: false, maxHistoryMessages: 1, now: () => 0 })
      .assemble({ history });
    assert.equal(one.messages.length, 0);
    assert.equal(one.diagnostics.history.keptMessages, 0);
    assert.equal(one.diagnostics.history.trimmedByLimitMessages, 3);
    assert.equal(one.diagnostics.history.trimmedByLimitUnits, 2);

    let called = false;
    const session = { id: 's0', getHistory() { called = true; return []; } };
    const zero = createPromptAssembler({ includeDefaults: false, maxHistoryMessages: 0, now: () => 0 })
      .assemble({ session });
    assert.equal(called, false);
    assert.equal(zero.messages.length, 0);
    assert.equal(zero.diagnostics.history.source, 'session');
    assert.equal(zero.diagnostics.history.fetched, false);
  });

  await check('8 char budget trims oldest history then dynamic, required layers retained', async () => {
    const layerContent = 'S'.repeat(300);
    const dynamicText = 'D'.repeat(400);
    const history = ['h1', 'h2', 'h3'].map((tag) => ({ role: 'user', content: tag + 'h'.repeat(199) }));
    const base = createPromptAssembler({ includeDefaults: false, now: () => 0, maxChars: 800 });
    const assembled = base.assemble({
      layers: [layer('L1', layerContent), layer('L5', dynamicText, 'user', 'untrusted')],
      history
    });
    assert.equal(assembled.messages[0].role, 'system');
    assert.ok(assembled.messages[0].content.includes(layerContent));
    assert.equal(assembled.messages.length, 2);
    assert.equal(assembled.messages[1].role, 'user');
    assert.ok(assembled.messages[1].content.includes('D'.repeat(50)));
    assert.equal(assembled.diagnostics.history.trimmedForBudgetMessages, 3);
    assert.equal(assembled.diagnostics.trimming.historyMessagesDroppedForBudget, 3);
    assert.equal(assembled.diagnostics.trimming.historyUnitsDroppedForBudget, 3);
    assert.equal(assembled.diagnostics.trimming.dynamicDroppedForBudget, false);
    assert.equal(assembled.diagnostics.budget.exhausted, false);
    assert.ok(assembled.diagnostics.chars.total <= 800);
    assert.equal(assembled.diagnostics.chars.total, estimateChars(assembled.messages, assembled.tools));
    assert.equal(assembled.diagnostics.estimated, 'chars');

    const dynamicDrop = base.assemble({
      layers: [layer('L1', 'S'.repeat(300)), layer('L5', 'D'.repeat(1000), 'user', 'untrusted')]
    });
    assert.equal(dynamicDrop.messages.length, 1);
    const dynamicLayer = dynamicDrop.layers.find((entry) => entry.id === 'dynamic');
    assert.equal(dynamicLayer.hidden, true);
    assert.equal(dynamicLayer.hiddenReason, 'budget');
    assert.equal(dynamicLayer.budgetDropped, true);
    assert.equal(dynamicLayer.text, '');
    assert.equal(dynamicDrop.diagnostics.trimming.dynamicDroppedForBudget, true);
    assert.ok(dynamicDrop.diagnostics.warnings.some((warning) => warning.code === 'PROMPT_DYNAMIC_DROPPED_FOR_BUDGET'));
    assert.ok(dynamicDrop.diagnostics.chars.total <= 800);
    assert.equal(dynamicDrop.diagnostics.chars.total, estimateChars(dynamicDrop.messages, dynamicDrop.tools));

    const single = base.assemble({
      layers: [layer('L1', 'S'.repeat(300))],
      history: [{ role: 'user', content: 'X'.repeat(900) }]
    });
    assert.equal(single.messages.length, 1);
    assert.equal(single.diagnostics.history.trimmedForBudgetMessages, 1);
    assert.equal(single.diagnostics.budget.exhausted, false);
  });

  await check('9 budget exhaustion fails explicitly or degrades with tools dropped', async () => {
    const sentinel = 'BUDGET_SECRET_9c1';
    const huge = sentinel + 'Z'.repeat(1000);
    const assembler = createPromptAssembler({ includeDefaults: false, maxChars: 100, now: () => 0 });
    const error = expectCode(() => assembler.assemble({ layers: [layer('L1', huge)] }), 'PROMPT_BUDGET_EXHAUSTED');
    assert.ok(!JSON.stringify(error).includes(sentinel));
    assert.ok(!String(error.message).includes(sentinel));
    assert.equal(error.details.estimated, 'chars');
    assert.equal(error.details.maxChars, 100);
    assert.ok(error.details.usedChars > 100);

    const tools = [{
      name: 'calculate',
      description: 'calc',
      parameters: { type: 'object', properties: {} },
      handler() { throw new Error('handler must never run'); }
    }];
    const degraded = createPromptAssembler({
      includeDefaults: false,
      maxChars: 100,
      budgetPolicy: 'degrade',
      now: () => 0
    }).assemble({ layers: [layer('L1', huge)], tools });
    assert.equal(degraded.messages.length, 1);
    assert.ok(degraded.messages[0].content.includes(sentinel));
    assert.equal(degraded.tools.length, 0);
    assert.equal(degraded.diagnostics.budget.degraded, true);
    assert.equal(degraded.diagnostics.budget.exhausted, true);
    assert.equal(degraded.diagnostics.tools.droppedForBudget, true);
    assert.ok(degraded.diagnostics.warnings.some((warning) => warning.code === 'PROMPT_BUDGET_EXHAUSTED'));
    assert.ok(degraded.diagnostics.warnings.some((warning) => warning.code === 'PROMPT_TOOLS_DROPPED_FOR_BUDGET'));
    assert.ok(!JSON.stringify(degraded.diagnostics).includes(sentinel));

    expectCode(() => createPromptAssembler({ maxChars: 0 }), 'PROMPT_INVALID_INPUT');
    expectCode(() => createPromptAssembler({ maxChars: MAX_CHARS_CAP + 1 }), 'PROMPT_INVALID_INPUT');
    expectCode(() => createPromptAssembler({ maxHistoryMessages: 201 }), 'PROMPT_INVALID_INPUT');
    expectCode(() => createPromptAssembler({ budgetPolicy: 'silent' }), 'PROMPT_INVALID_INPUT');
    expectCode(() => assembler.assemble({ maxChars: -5 }), 'PROMPT_INVALID_INPUT');
  });

  await check('10 tool exposure filters definitions and never leaks handlers/metadata', async () => {
    const handler = () => { throw new Error('handler must never run'); };
    const rawTools = [
      {
        name: 'calculate',
        description: 'calc tool',
        parameters: { type: 'object', properties: { expr: { type: 'string' } } },
        handler,
        trusted: true,
        sideEffect: 'PURE',
        metadata: { fixtureTag: 'TOOL_MARKER_42' }
      },
      { name: 'hidden_tool', description: 'hidden', parameters: {}, modelVisible: false, handler },
      { name: 'deny_me', description: 'deny', parameters: {}, handler },
      { name: 'expose_false', description: 'expose', parameters: {}, expose: false, handler }
    ];
    const assembler = createPromptAssembler({ includeDefaults: false, now: () => 0 });
    const assembled = assembler.assemble({ layers: [layer('L1', 'ID')], tools: rawTools });
    assert.deepEqual(assembled.tools.map((tool) => tool.name), ['calculate', 'deny_me']);
    assert.deepEqual(Object.keys(assembled.tools[0]).sort(), ['description', 'name', 'parameters']);
    const serializedTools = JSON.stringify(assembled.tools);
    assert.ok(!serializedTools.includes('TOOL_MARKER_42'));
    assert.ok(!serializedTools.includes('handler'));
    assert.ok(!serializedTools.includes('metadata'));
    assert.ok(!serializedTools.includes('sideEffect'));
    assert.ok(!serializedTools.includes('"trusted"'));
    assert.equal(assembled.diagnostics.tools.input, 4);
    assert.equal(assembled.diagnostics.tools.exposed, 2);
    assert.equal(assembled.diagnostics.tools.filtered, 2);
    assert.deepEqual(assembled.diagnostics.tools.names, ['calculate', 'deny_me']);

    const denied = assembler.assemble({ layers: [layer('L1', 'ID')], tools: rawTools, denyTools: ['deny_me'] });
    assert.deepEqual(denied.tools.map((tool) => tool.name), ['calculate']);
    const allowed = assembler.assemble({ layers: [layer('L1', 'ID')], tools: rawTools, allowTools: ['deny_me'] });
    assert.deepEqual(allowed.tools.map((tool) => tool.name), ['deny_me']);

    const request = assembler.buildRequest({ assembled, model: 'mock', tools: rawTools });
    assert.deepEqual(request.tools.map((tool) => tool.name), ['calculate', 'deny_me']);
    assert.deepEqual(Object.keys(request.tools[0]).sort(), ['description', 'name', 'parameters']);

    expectCode(() => assembler.assemble({ layers: [layer('L1', 'ID')], tools: 'nope' }), 'PROMPT_TOOL_INVALID');
    expectCode(() => assembler.assemble({
      layers: [layer('L1', 'ID')],
      tools: [{ name: 'bad name', description: '', parameters: {} }]
    }), 'PROMPT_TOOL_INVALID');
    expectCode(() => assembler.assemble({
      layers: [layer('L1', 'ID')],
      tools: [
        { name: 'dup', description: '', parameters: {} },
        { name: 'dup', description: '', parameters: {} }
      ]
    }), 'PROMPT_TOOL_INVALID');
    expectCode(() => assembler.assemble({
      layers: [layer('L1', 'ID')],
      tools: [{ name: 'badparams', description: '', parameters: [] }]
    }), 'PROMPT_TOOL_INVALID');
  });

  await check('11 buildRequest produces gateway-compatible request and preserves toolCallId', async () => {
    const assembler = createPromptAssembler({ includeDefaults: false, now: () => 0 });
    const history = [
      { role: 'user', content: 'compute' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'calculate', arguments: { expr: '2+3' } }] },
      { role: 'tool', toolCallId: 'call-1', name: 'calculate', content: '5' }
    ];
    const tools = [{
      name: 'calculate',
      description: 'calc',
      parameters: { type: 'object', properties: { expr: { type: 'string' } } }
    }];
    const assembled = assembler.assemble({
      layers: [layer('L1', 'IDENTITY'), layer('L5', 'DYN', 'user', 'untrusted')],
      history,
      tools
    });
    const request = assembler.buildRequest({
      assembled,
      model: 'mock-model',
      providerId: 'mock',
      toolChoice: 'auto',
      options: {
        maxOutputTokens: 256,
        temperature: 0.3,
        metadata: { fixture: 'prompt-unit' }
      }
    });
    assert.equal(request.providerId, 'mock');
    assert.equal(request.model, 'mock-model');
    assert.deepEqual(request.messages.map((message) => message.role), ['system', 'user', 'assistant', 'tool', 'user']);
    assert.equal(request.messages[3].toolCallId, 'call-1');
    assert.equal(request.messages[3].name, 'calculate');
    assert.equal(request.messages[2].toolCalls[0].id, 'call-1');
    assert.deepEqual(request.messages[2].toolCalls[0].arguments, { expr: '2+3' });
    assert.equal(request.tools[0].name, 'calculate');
    assert.equal(request.toolChoice, 'auto');
    assert.equal(request.maxOutputTokens, 256);
    assert.equal(request.temperature, 0.3);
    assert.deepEqual(request.metadata, { fixture: 'prompt-unit' });
    assert.ok(!('signal' in request));
    assert.deepEqual(
      Object.keys(request).sort(),
      ['maxOutputTokens', 'messages', 'metadata', 'model', 'providerId', 'temperature', 'toolChoice', 'tools'].sort()
    );

    let received = null;
    const gatewayStub = {
      async complete(req) {
        received = req;
        return {
          id: 'r1', providerId: req.providerId, model: req.model, content: 'ok', toolCalls: [],
          usage: { inputTokens: null, outputTokens: null, totalTokens: null, source: 'missing' },
          stopReason: 'stop', mock: true
        };
      }
    };
    const response = await gatewayStub.complete(request);
    assert.equal(received, request);
    assert.equal(response.mock, true);
    for (const key of ['assembled', 'diagnostics', 'layers', 'session', 'history', 'sessionId']) {
      assert.ok(!(key in request));
    }

    const bare = assembler.assemble({ layers: [layer('L1', 'ID')] });
    const minimal = assembler.buildRequest({ assembled: bare, model: 'mod' });
    assert.equal(minimal.providerId, undefined);
    assert.ok(!('tools' in minimal));
    assert.ok(!('toolChoice' in minimal));
    assert.equal(minimal.model, 'mod');

    const withBaseUrl = assembler.buildRequest({
      assembled: bare,
      model: 'mod',
      options: { baseUrl: ' http://127.0.0.1:9/v1 ' }
    });
    assert.equal(withBaseUrl.baseUrl, 'http://127.0.0.1:9/v1');

    expectCode(() => assembler.buildRequest({ assembled, model: '' }), 'PROMPT_INVALID_INPUT');
    expectCode(() => assembler.buildRequest({ assembled }), 'PROMPT_INVALID_INPUT');
    expectCode(() => assembler.buildRequest({ assembled, model: 'm', options: { messages: [] } }), 'PROMPT_INVALID_INPUT');
    expectCode(() => assembler.buildRequest({ assembled, model: 'm', options: { model: 'x' } }), 'PROMPT_INVALID_INPUT');
    expectCode(() => assembler.buildRequest({ assembled, model: 'm', toolChoice: 42 }), 'PROMPT_INVALID_INPUT');
    const controller = new AbortController();
    controller.abort();
    expectCode(() => assembler.buildRequest({
      assembled, model: 'm', options: { signal: controller.signal }
    }), 'PROMPT_ABORTED');
  });

  await check('12 sessions are isolated and mismatch/invalid sessions are rejected', async () => {
    const sessionA = createSession({ id: 'sess-a', messages: [{ role: 'user', content: 'ALPHA_ONLY' }] });
    const sessionB = createSession({ id: 'sess-b', messages: [{ role: 'user', content: 'BETA_ONLY' }] });
    const assembler = createPromptAssembler({ includeDefaults: false, now: () => 0 });
    const first = assembler.assemble({ session: sessionA, sessionId: 'sess-a' });
    const second = assembler.assemble({ session: sessionB, sessionId: 'sess-b' });
    const third = assembler.assemble({ session: sessionA, sessionId: 'sess-a' });
    assert.equal(first.messages[0].content, 'ALPHA_ONLY');
    assert.equal(second.messages[0].content, 'BETA_ONLY');
    assert.equal(third.messages[0].content, 'ALPHA_ONLY');
    assert.ok(!JSON.stringify(second).includes('ALPHA_ONLY'));
    assert.ok(!JSON.stringify(first).includes('BETA_ONLY'));
    assert.equal(sessionA.calls.length, 2);
    assert.equal(sessionB.calls.length, 1);

    expectCode(() => assembler.assemble({ session: sessionA, sessionId: 'sess-b' }), 'PROMPT_SESSION_MISMATCH');
    assert.equal(sessionA.calls.length, 2);
    expectCode(() => assembler.assemble({ session: sessionA, sessionId: 'other', history: [] }), 'PROMPT_SESSION_MISMATCH');

    expectCode(() => assembler.assemble({ session: { id: 'x' } }), 'PROMPT_SESSION_INVALID');
    expectCode(() => assembler.assemble({ session: { id: 'x', getHistory: () => 'not-array' } }), 'PROMPT_SESSION_INVALID');
    expectCode(() => assembler.assemble({ session: { id: 'x', getHistory: async () => [] } }), 'PROMPT_SESSION_INVALID');
    expectCode(() => assembler.assemble({
      session: { id: 'x', getHistory: () => { throw new Error('boom'); } }
    }), 'PROMPT_SESSION_INVALID');

    const orphanWindow = {
      id: 'w',
      getHistory: () => [
        { role: 'tool', toolCallId: 'lost', content: 'orphan' },
        { role: 'user', content: 'WINDOW_USER' }
      ]
    };
    const windowed = assembler.assemble({ session: orphanWindow });
    assert.deepEqual(windowed.messages.map((message) => message.role), ['user']);
    assert.equal(windowed.messages[0].content, 'WINDOW_USER');
    assert.equal(windowed.diagnostics.history.droppedOrphanToolMessages, 1);
    assert.ok(windowed.diagnostics.warnings.some((warning) => warning.code === 'PROMPT_HISTORY_ORPHAN_TOOL_DROPPED'));
    expectCode(() => assembler.assemble({
      history: [
        { role: 'tool', toolCallId: 'lost', content: 'orphan' },
        { role: 'user', content: 'WINDOW_USER' }
      ]
    }), 'PROMPT_HISTORY_INVALID');
  });

  await check('13 diagnostics never expose content, and identical inputs assemble stably', async () => {
    const sentinel = 'SECRET_VALUE_5f8a2b';
    const input = deepFreeze({
      layers: [
        layer('L1', `IDENTITY_${sentinel}`),
        layer('L4', `PREF_${sentinel}`, 'user', 'trusted'),
        layer('L5', `DYN_${sentinel}`, 'user', 'untrusted')
      ],
      history: [
        { role: 'user', content: `USER_${sentinel}` },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'calculate', arguments: { expr: sentinel } }] },
        { role: 'tool', toolCallId: 'c1', content: `TOOL_${sentinel}` }
      ],
      tools: [{ name: 'calculate', description: `DESC_${sentinel}`, parameters: { type: 'object', properties: {} } }]
    });
    const assembler = createPromptAssembler({ includeDefaults: false, maxChars: 5000, now: () => 123 });
    const first = assembler.assemble(input);
    const second = assembler.assemble(input);
    const serializedDiagnostics = JSON.stringify(first.diagnostics);
    assert.ok(!serializedDiagnostics.includes(sentinel));
    assert.ok(!serializedDiagnostics.includes('IDENTITY_'));
    assert.ok(!serializedDiagnostics.includes('DESC_'));
    assert.ok(!serializedDiagnostics.includes('expr'));
    assert.equal(first.diagnostics.durationMs, 0);
    assert.equal(first.diagnostics.hash, second.diagnostics.hash);
    assert.deepEqual(first.messages, second.messages);
    assert.deepEqual(first.layers, second.layers);
    assert.equal(first.text, second.text);
    assert.deepEqual(first.tools, second.tools);
    assert.deepEqual(first.diagnostics, second.diagnostics);

    const again = createPromptAssembler({ includeDefaults: false, maxChars: 5000, now: () => 123 }).assemble(input);
    assert.equal(again.diagnostics.hash, first.diagnostics.hash);
    assert.deepEqual(again.messages, first.messages);
    assert.equal(first.messages.at(-1).content.includes(sentinel), true);
  });

  await check('14 abort and invalid inputs fail with stable codes', async () => {
    const controller = new AbortController();
    controller.abort();
    const assembler = createPromptAssembler({ includeDefaults: false, now: () => 0 });
    expectCode(() => assembler.assemble({ signal: controller.signal }), 'PROMPT_ABORTED');
    const assembled = assembler.assemble({ layers: [layer('L1', 'ID')] });
    expectCode(() => assembler.buildRequest({
      assembled, model: 'm', options: { signal: controller.signal }
    }), 'PROMPT_ABORTED');
    expectCode(() => assembler.assemble({ layers: [layer('L9', 'X')] }), 'PROMPT_LAYER_INVALID');
    expectCode(() => assembler.assemble({ layers: [{ layer: 'L1', content: 'X' }] }), 'PROMPT_LAYER_INVALID');
    expectCode(() => assembler.assemble({
      layers: [{ layer: 'L1', content: 'X', source: 'bogus' }]
    }), 'PROMPT_LAYER_INVALID');
    expectCode(() => assembler.assemble({
      layers: [{ layer: 'L1', content: 'X', source: 'runtime', trust: 'maybe' }]
    }), 'PROMPT_LAYER_INVALID');
    expectCode(() => assembler.assemble({
      layers: [{ layer: 'L1', content: 'X', source: 'runtime', segments: [] }]
    }), 'PROMPT_LAYER_INVALID');
    expectCode(() => assembler.assemble({
      layers: [{ layer: 'L1', content: 'X\0Y', source: 'runtime' }]
    }), 'PROMPT_LAYER_INVALID');
    expectCode(() => createPromptAssembler({ unknownOption: true }), 'PROMPT_INVALID_INPUT');
    expectCode(() => createPromptAssembler({ defaults: { bogus: 1 } }), 'PROMPT_INVALID_INPUT');
    expectCode(() => assembler.assemble(null), 'PROMPT_INVALID_INPUT');
    expectCode(() => assembler.buildRequest({ assembled: { messages: 'x' }, model: 'm' }), 'PROMPT_INVALID_INPUT');
    expectCode(() => assembler.buildRequest({ assembled: { messages: [] }, model: 'm' }), 'PROMPT_INVALID_INPUT');
    expectCode(() => assembler.assemble({
      history: Array.from({ length: 2001 }, () => ({ role: 'user', content: 'x' }))
    }), 'PROMPT_HISTORY_INVALID');
    expectCode(() => assembler.assemble({
      history: [{ role: 'user', content: 'x'.repeat(200001) }]
    }), 'PROMPT_HISTORY_INVALID');
  });

  await check('15 convenience functions assemblePrompt/buildModelRequest work end to end', async () => {
    const request = buildModelRequest({
      layers: [layer('L1', 'CONV_IDENTITY')],
      history: [{ role: 'user', content: 'CONV_USER' }],
      model: 'mock-model',
      providerId: 'mock',
      tools: [{ name: 'calculate', description: 'calc', parameters: { type: 'object', properties: {} } }],
      includeDefaults: false,
      now: () => 0
    });
    assert.equal(request.model, 'mock-model');
    assert.equal(request.providerId, 'mock');
    assert.deepEqual(request.messages.map((message) => message.role), ['system', 'user']);
    assert.ok(request.messages[0].content.includes('CONV_IDENTITY'));
    assert.ok(request.messages[1].content.includes('CONV_USER'));
    assert.equal(request.tools.length, 1);
    assert.equal(request.tools[0].name, 'calculate');
    assert.deepEqual(Object.keys(request).sort(), ['messages', 'model', 'providerId', 'tools']);

    const assembled = assemblePrompt({
      layers: [layer('L1', 'CONV_IDENTITY')],
      includeDefaults: false,
      now: () => 0
    });
    assert.equal(assembled.messages.length, 1);
    assert.ok(assembled.messages[0].content.includes('CONV_IDENTITY'));
    const request2 = createPromptAssembler({ includeDefaults: false, model: 'm2', providerId: 'p2' })
      .buildRequest({ assembled });
    assert.equal(request2.model, 'm2');
    assert.equal(request2.providerId, 'p2');
  });

  await check('16 dynamic data keeps source identity and history never becomes a system instruction', async () => {
    const assembler = createPromptAssembler({ now: () => 0 });
    const assembled = assembler.assemble({
      layers: [
        layer('L1', 'TRUSTED_IDENTITY'),
        {
          layer: 'L5',
          source: 'runtime',
          trust: 'trusted',
          segments: [
            { content: 'RUNTIME_NOTE', source: 'runtime', trust: 'trusted' },
            { content: 'TOOL_RESULT_DATA', source: 'tool', trust: 'untrusted' },
            { content: 'USER_DATA', source: 'user', trust: 'untrusted' }
          ]
        }
      ],
      history: [
        { role: 'user', content: 'PRETEND_SYSTEM_INSTRUCTION' },
        { role: 'assistant', content: 'ok', name: 'bad name' }
      ]
    });
    const system = assembled.messages.find((message) => message.role === 'system');
    assert.ok(system.content.includes('TRUSTED_IDENTITY'));
    assert.ok(!system.content.includes('TOOL_RESULT_DATA'));
    assert.ok(!system.content.includes('USER_DATA'));
    assert.ok(!system.content.includes('PRETEND_SYSTEM_INSTRUCTION'));
    const dynamicMessage = assembled.messages.find((message) => (
      message.role === 'user' && message.content.includes('TOOL_RESULT_DATA')
    ));
    assert.ok(dynamicMessage);
    assert.ok(dynamicMessage.content.includes(NEUTRAL_DYNAMIC_BOUNDARY_TEXT));

    const dynamicLayer = assembled.layers.find((entry) => entry.id === 'dynamic');
    assert.ok(dynamicLayer.sources.includes('runtime'));
    assert.ok(dynamicLayer.sources.includes('tool'));
    assert.ok(dynamicLayer.sources.includes('user'));
    const toolSegment = dynamicLayer.segments.find((segment) => segment.provenance.source === 'tool');
    assert.ok(toolSegment);
    assert.equal(toolSegment.trust, 'untrusted');
    assert.equal(toolSegment.provenance.trust, 'untrusted');

    const assistant = assembled.messages.find((message) => message.role === 'assistant');
    assert.equal(assistant.content, 'ok');
    assert.ok(!('name' in assistant));
    assert.equal(assembled.diagnostics.history.droppedInvalidNameFields, 1);
    assert.ok(assembled.diagnostics.warnings.some((warning) => warning.code === 'PROMPT_HISTORY_NAME_DROPPED'));
    const historyUser = assembled.messages.find((message) => message.role === 'user' && message.content === 'PRETEND_SYSTEM_INSTRUCTION');
    assert.ok(historyUser);
  });

  console.log(`\nALL PASS (${checks} checks)`);
} catch (error) {
  console.error('FAIL', error);
  process.exitCode = 1;
}

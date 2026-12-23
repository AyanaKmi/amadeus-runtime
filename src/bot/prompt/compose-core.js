// Prompt 组合共享实现：全量 core.js 与最小独立入口 minimal.js 共用同一份逻辑，
// 仅注入不同的系统层装配绑定。只依赖纯契约、预算/层/动态模块与共享纯模块。
import { selectSystemPrompt } from './assemble/window.js';
import { estimateTokens, resolveContextBudget } from './assemble/budget.js';
import { composeOrderedLayer, promptLayersText } from './assemble/layers.js';
import { renderDynamicLayers } from './assemble/dynamic.js';
import { resolveSegmentOrder } from './assemble/order.js';
import { PERSONAL_BOUNDARY_TEXT } from './contract/layers.js';
import { validateRuntimeFacts } from './contract/facts.js';

/**
 * 创建一组 Prompt 组合函数，系统层装配由 assembleSystemPromptLayers 注入。
 */
export function createPromptComposer({ assembleSystemPromptLayers } = {}) {
  if (typeof assembleSystemPromptLayers !== 'function') {
    throw new TypeError('prompt composer: assembleSystemPromptLayers function required');
  }

  function assemblyInvalid(detail) {
    return Object.assign(new Error(`prompt assembly: ${detail}`), { code: 'PROMPT_ASSEMBLY_INVALID', status: 500 });
  }

  function isPreparedSystem(system) {
    return Boolean(system) && typeof system === 'object' && Array.isArray(system.layers) && typeof system.text === 'string';
  }

  /** 解析系统层：已装配对象直接复用，否则按现有 L1–L4 纯装配规则生成。 */
  function resolveSystemPrompt({ system = {}, windowMode = false } = {}) {
    const assembledSystem = isPreparedSystem(system) ? system : assembleSystemPromptLayers(system);
    const selectedSystem = selectSystemPrompt(assembledSystem, windowMode);
    return { system: assembledSystem, selectedSystem };
  }

  function normalizeLayerSegments(layerId, segments) {
    return (Array.isArray(segments) ? segments : []).filter(Boolean).map((segment, index) => {
      if (Number.isFinite(segment.order)) return segment;
      const id = String(segment.id ?? '');
      return resolveSegmentOrder(layerId, id) === null
        ? { ...segment, order: 1000 + index * 10 }
        : segment;
    });
  }

  function emptyDynamicPrompt() {
    return { layers: [], layer: null, text: '', budget: {}, decisions: {} };
  }

  function dynamicFromSegments(segments) {
    const layer = composeOrderedLayer({
      id: 'dynamic',
      segments: normalizeLayerSegments('dynamic', segments),
      extra: { editable: false, editMode: 'readonly' }
    });
    return { layers: [layer], layer, text: layer.text, budget: {}, decisions: {} };
  }

  /**
   * 把显式动态上下文整理为 L5 层结果。支持已装配层、RuntimeFacts、或显式 segments。
   * 不读取运行时会话状态；缺省为空动态层。
   */
  function normalizeDynamicPrompt(dynamic) {
    if (dynamic === null || dynamic === undefined) return emptyDynamicPrompt();
    if (Array.isArray(dynamic)) return dynamicFromSegments(dynamic);
    if (typeof dynamic !== 'object') throw assemblyInvalid('dynamic input must be an object or segments');
    if (Array.isArray(dynamic.layers)) {
      const layers = dynamic.layers.filter(Boolean);
      const text = typeof dynamic.text === 'string' ? dynamic.text : promptLayersText(layers);
      return {
        ...dynamic,
        layers,
        layer: dynamic.layer ?? layers.at(-1) ?? null,
        text,
        budget: dynamic.budget && typeof dynamic.budget === 'object' ? dynamic.budget : {},
        decisions: dynamic.decisions && typeof dynamic.decisions === 'object' ? dynamic.decisions : {}
      };
    }
    if (dynamic.facts !== undefined && dynamic.facts !== null) {
      const facts = validateRuntimeFacts(dynamic.facts);
      const layer = composeOrderedLayer({
        id: 'dynamic',
        segments: renderDynamicLayers(facts),
        extra: { editable: false, editMode: 'readonly' }
      });
      return {
        layers: [layer],
        layer,
        text: layer.text,
        budget: facts.budget && typeof facts.budget === 'object' ? facts.budget : {},
        decisions: facts.decisions && typeof facts.decisions === 'object' ? facts.decisions : {},
        facts
      };
    }
    if (Array.isArray(dynamic.segments)) return dynamicFromSegments(dynamic.segments);
    if (Object.keys(dynamic).length === 0) return emptyDynamicPrompt();
    throw assemblyInvalid('dynamic input requires layers, facts, or segments');
  }

  /**
   * 汇总已解析系统层与动态层。系统文本只取一次，消息与区间共用同一份字节。
   */
  function composePromptParts({ system = {}, selectedSystem = null, dynamic = null, windowMode = false } = {}) {
    const resolvedSystem = isPreparedSystem(system) ? system : assembleSystemPromptLayers(system);
    const selected = selectedSystem ?? selectSystemPrompt(resolvedSystem, windowMode);
    const dynamicPrompt = normalizeDynamicPrompt(dynamic);
    const layers = [...(selected.layers ?? []), ...(dynamicPrompt.layers ?? [])];
    const systemMessage = { role: 'system', content: selected.text };
    const userMessage = { role: 'user', content: dynamicPrompt.text };
    return {
      system: resolvedSystem,
      selectedSystem: selected,
      dynamic: dynamicPrompt,
      layers,
      messages: [systemMessage, userMessage]
    };
  }

  /** 唯一纯装配入口：显式 system 输入 + 显式动态上下文/层。 */
  function assemblePromptLayers({ system = {}, dynamic = null, windowMode = false } = {}) {
    const { system: assembledSystem, selectedSystem } = resolveSystemPrompt({ system, windowMode });
    return composePromptParts({ system: assembledSystem, selectedSystem, dynamic, windowMode });
  }

  function textValue(value) {
    if (Array.isArray(value)) return value.map(textValue).filter(Boolean).join('\n\n');
    return value === null || value === undefined ? '' : String(value);
  }

  function externalPersonalSegment(text, options = {}) {
    const body = String(text ?? '');
    if (!body.trim()) return null;
    return {
      id: options.id || 'personal.profile',
      label: options.label || '个人设定',
      source: options.source || 'profile',
      visibility: options.visibility || 'owner',
      kind: 'personal',
      editable: true,
      ...(Number.isFinite(options.order) ? { order: options.order } : {}),
      content: body
    };
  }

  function normalizePersonalList(items) {
    const list = [];
    for (const [index, item] of (Array.isArray(items) ? items : []).entries()) {
      if (typeof item === 'string') {
        const segment = externalPersonalSegment(item, { order: 1000 + index * 10 });
        if (segment) list.push(segment);
      } else if (item && typeof item === 'object') list.push(item);
    }
    return normalizeLayerSegments('personal', list);
  }

  function normalizePersonalSegments(personal) {
    if (personal === null || personal === undefined || personal === '') return [];
    if (typeof personal === 'string') {
      return [externalPersonalSegment(personal)].filter(Boolean);
    }
    if (Array.isArray(personal)) return normalizePersonalList(personal);
    if (typeof personal === 'object') {
      const list = normalizePersonalList(personal.segments).slice();
      const extra = externalPersonalSegment(personal.text, personal);
      if (extra) list.push(extra);
      return normalizeLayerSegments('personal', list);
    }
    throw assemblyInvalid('personal input must be text, segments, or object');
  }

  function normalizeIdentity(identity) {
    const value = typeof identity === 'string' ? { text: identity } : (identity && typeof identity === 'object' ? identity : {});
    const roleText = textValue(value.text ?? value.roleText ?? '');
    const name = String(value.name ?? value.botName ?? '助手');
    const lead = String(value.lead ?? value.line ?? '').trim() || `你是「${name}」。`;
    const meta = {
      ...(value.meta && typeof value.meta === 'object' ? value.meta : {}),
      source: String(value.source || value.meta?.source || 'profile'),
      ...(value.visibility || value.meta?.visibility ? { visibility: value.visibility || value.meta.visibility } : {}),
      ...(value.scope || value.meta?.scope ? { scope: value.scope || value.meta.scope } : {}),
      ...(value.scopeLabel || value.meta?.scopeLabel ? { scopeLabel: value.scopeLabel || value.meta.scopeLabel } : {}),
      ...(Array.isArray(value.inheritance || value.meta?.inheritance)
        ? { inheritance: value.inheritance || value.meta.inheritance }
        : {})
    };
    return { roleText, name, lead, meta };
  }

  function normalizeSafety(safety) {
    if (typeof safety === 'string') return { core: safety, additional: '' };
    const value = safety && typeof safety === 'object' ? safety : {};
    return {
      core: textValue(value.text ?? value.core ?? ''),
      additional: textValue(value.additional ?? value.additionalRules ?? '')
    };
  }

  function normalizeTools(tools) {
    if (typeof tools === 'string') return { expression: '', protocol: tools, usageNotes: '' };
    const value = tools && typeof tools === 'object' ? tools : {};
    const protocol = textValue(value.protocol ?? value.text ?? value.rules ?? value.taskRules ?? '');
    return {
      expression: textValue(value.expression ?? value.expressionProtocol ?? ''),
      protocol,
      usageNotes: textValue(value.usageNotes ?? value.notes ?? '')
    };
  }

  /**
   * 面向外部调用方的纯 Prompt 组合：一次性显式提供 L1–L5 输入与预算，
   * 不依赖 Amadeus Runtime Runtime。安全层缺失会明确抛出 PROMPT_ASSEMBLY_INVALID。
   */
  function composePromptBundle({
    identity = {},
    safety = {},
    tools = {},
    personal = [],
    dynamic = null,
    policy = {},
    windowMode = policy?.windowMode === true,
    scene = policy?.scene || 'group',
    budget = null,
    skillSections = [],
    extraSections = [],
    sceneDeclaration = null,
    provenance = null
  } = {}) {
    const identityInput = normalizeIdentity(identity);
    const safetyInput = normalizeSafety(safety);
    const toolsInput = normalizeTools(tools);
    const personalBody = normalizePersonalSegments(personal);
    const personalSegments = personalBody.length && !personalBody.some((segment) => segment.id === 'personal.boundary')
      ? [{
        id: 'personal.boundary', label: '个人设定数据边界', source: 'prompt.personal-boundary',
        visibility: 'global', kind: 'personal-boundary', editable: false,
        order: 10, content: PERSONAL_BOUNDARY_TEXT
      }, ...personalBody]
      : personalBody;
    const includePlatformDefaults = policy?.includePlatformDefaults === true;
    const assembledSystem = assembleSystemPromptLayers({
      includePlatformDefaults,
      identityLead: identityInput.lead,
      identityContext: identityInput.roleText,
      identityMeta: identityInput.meta,
      persona: { botName: identityInput.name },
      layerConfig: {
        safety: { core: safetyInput.core, additionalRules: safetyInput.additional },
        tools: toolsInput,
        blocks: {}
      },
      personalSegments,
      scene,
      sceneDeclaration,
      skillSections,
      extraSections,
      provenance
    });
    const selectedSystem = selectSystemPrompt(assembledSystem, windowMode);
    const dynamicPrompt = normalizeDynamicPrompt(dynamic);
    const result = composePromptParts({
      system: assembledSystem,
      selectedSystem,
      dynamic: dynamicPrompt,
      windowMode
    });
    const systemTokens = estimateTokens(selectedSystem.text);
    const userTokens = estimateTokens(dynamicPrompt.text);
    const toolsTokens = Number.isFinite(Number(policy?.toolsTokens)) && Number(policy.toolsTokens) > 0
      ? Number(policy.toolsTokens) : 0;
    let budgetResult = null;
    if (budget && typeof budget === 'object') {
      const resolvedBudget = resolveContextBudget(budget, { systemTokens, toolsTokens });
      const estimatedInputTokens = systemTokens + userTokens + toolsTokens;
      budgetResult = {
        ...resolvedBudget,
        strategy: resolvedBudget.strategy,
        systemTokens,
        userTokens,
        toolsTokens,
        estimatedInputTokens,
        overBudget: resolvedBudget.strategy === 'budget' && estimatedInputTokens > resolvedBudget.inputTokens
      };
    }
    const sourceIndex = result.layers.flatMap((layer) => (layer.segments ?? []).map((segment) => ({
      layer: layer.id,
      id: segment.id,
      source: segment.source,
      visibility: segment.visibility,
      editable: segment.editable === true,
      hidden: segment.hidden === true
    })));
    return {
      ...result,
      budget: budgetResult,
      sources: sourceIndex,
      policy: { includePlatformDefaults, windowMode, scene }
    };
  }

  return {
    resolveSystemPrompt,
    normalizeDynamicPrompt,
    composePromptParts,
    assemblePromptLayers,
    composePromptBundle
  };
}

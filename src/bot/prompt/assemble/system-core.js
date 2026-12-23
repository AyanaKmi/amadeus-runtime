// L1–L4 系统层装配共享核心：纯渲染，不读配置、不读磁盘、不调 Skill Manager。
// 平台默认内容（QQ 场景模板、行为块、身份/安全默认文案）由调用方以显式 bundle 注入；
// 关闭平台默认时核心不要求也不调用这些平台内容函数。
import { composeOrderedLayer, promptLayersText } from './layers.js';
import { promptLayerDef, normalizePromptLayerConfig, PROMPT_TAIL_HEADER } from '../contract/layers.js';
import { segmentProvenance } from '../contract/provenance.js';
import { bucketOf } from '../contract/plan.js';
import { CONVERSATION_RULES_VERSION, selectPromptTemplate } from './scene-contract.js';
import { orderPromptSections } from './order.js';

function baselineInvalid(detail) {
  return Object.assign(new Error(`prompt baseline: ${detail}`), { code: 'PROMPT_ASSEMBLY_INVALID', status: 500 });
}

function assemblyInvalid(detail) {
  return Object.assign(new Error(`prompt assembly: ${detail}`), { code: 'PROMPT_ASSEMBLY_INVALID', status: 500 });
}

/** 把 Skill 片段渲染成提示词块。 */
export function renderSkillSections(sections) {
  if (!sections.length) return [];
  const out = ['', '【可用技能】', '你已学会以下技能，在合适的场景下主动使用：'];
  for (const s of sections) {
    if (s.title) out.push(`▸ ${s.title}`);
    out.push(s.content);
  }
  return out;
}

/**
 * 共享系统层装配实现。
 * platformBundle 提供平台默认内容函数；全量装配与最小独立装配共用这一份逻辑。
 */
export function assembleSystemPromptLayersCore({
  persona = {}, extraSections = [], personalSegments = null,
  identityContext = '', identityMeta = null, layerConfig = null, toolMetadata = null, personalityEnabled = false,
  scene = 'group', sceneDeclaration = null,
  skillSections = [], templateOverrides = null, provenance = null, runtimeContent = {}, baseline = null,
  sendMessageAvailable = null, conditionIdentityGuidance = null,
  identityLead = null, includePlatformDefaults = true
} = {}, platformBundle = null) {
  const cfg = persona;
  const layersCfg = normalizePromptLayerConfig(layerConfig);
  const platformDefaults = includePlatformDefaults !== false;
  if (platformDefaults && !platformBundle) {
    throw assemblyInvalid('platform defaults bundle required');
  }
  const explicitIdentityLead = identityLead === null || identityLead === undefined ? '' : String(identityLead).trim();
  if (!platformDefaults && !explicitIdentityLead) {
    throw assemblyInvalid('identityLead required when platform defaults are disabled');
  }
  // 字段级来源：装配时算好并贴在段上；检查器只读，不重算。
  const provenanceOf = field => segmentProvenance(provenance, field);
  const { resolvedScene, effectiveMode, sceneText } = selectPromptTemplate({ scene });
  // extraSections：调用方在**运行时**算出来的片段（如主人身份说明）。
  // 与 Skill 自己声明的 prompt.sections 走同一条渲染路径 —— 都排在核心规则之后，
  // 且不参与 skillManager 的开关判断（调用方已经判断过了）。
  //
  // ⚠️ 前缀缓存：skillSections 含"随会话变化"的动态内容时（conversation-memory
  //    的每轮注入、knowledge-memes 的脑内闪过），必须**追加到系统提示末尾**而不是
  //    插在中间 —— 插在中间会把后面所有核心规则的字节位置推来推去，系统提示的
  //    缓存前缀（通常占 token 大头）直接归零。核心静态段全部在前，动态段殿后。
  const orderedSkillSections = orderPromptSections(
    Array.isArray(skillSections) ? skillSections : [],
    extraSections
  );
  const skillText = (() => {
    const rendered = renderSkillSections(orderedSkillSections);
    // renderSkillSections 用首项空串制造段前空行；结构化层的段间距由 compose 负责，
    // 这里去掉首项，保持实际文本与旧实现一致（不会多出两行空行）。
    return rendered.length ? rendered.filter((line, i) => !(i === 0 && line === '')).join('\n') : '';
  })();

  // ── 身份层 ──
  // Stage 5（2026-12-07）：`persona.systemPromptOverride` 已删除；身份正文只来自
  // 角色正文 / 角色版本投影。整段覆盖由 Owner 套 / Owner Experiment 在 L4 处理。
  const identitySegments = [];
  {
    const rawIdentityText = identityContext || String(cfg.trustedRoleText ?? cfg.roleText ?? '').trim();
    const identityText = sendMessageAvailable === false && conditionIdentityGuidance !== false && platformBundle
      ? platformBundle.conditionDefaultSendMessageGuidance(rawIdentityText)
      : rawIdentityText;
    // 身份行按场景分支：群聊保持原句（前缀缓存不变），私聊明确一对一、不再自称群友。
    // 外部调用方可用 identityLead 显式提供基础身份行；关闭平台默认时不再注入 QQ 身份。
    const defaultIdentityLead = platformDefaults
      ? platformBundle.defaultIdentityLead({ botName: cfg.botName, sceneText })
      : '';
    const identityBaseContent = explicitIdentityLead || (platformDefaults ? defaultIdentityLead : '');
    // runtime 公共身份与可改角色拆成两段：前半句冻结，后半句按 Owner/角色投影可改。
    identitySegments.push({
      id: 'identity.base', label: '公共身份', source: 'runtime.identity',
      visibility: 'global', kind: 'identity', content: identityBaseContent, editable: false
    });
    if (identityText) {
      identitySegments.push({
        id: 'identity.role', label: '当前角色', source: identityMeta?.source || 'persona.roleText',
        visibility: identityMeta?.visibility || 'global', kind: 'identity',
        ...(provenanceOf('identity') ? { provenance: provenanceOf('identity') } : {}),
        content: identityText, editable: true
      });
    }
  }
  const identityLayer = composeOrderedLayer({
    id: 'identity', segments: identitySegments,
    extra: {
      editable: true, editMode: 'existing', editTarget: 'persona',
      inheritance: identityMeta?.inheritance || [],
      scope: identityMeta?.scope || 'global',
      scopeLabel: identityMeta?.scopeLabel || promptLayerDef('identity').scopeLabel,
      override: false
    }
  });

  // 核心安全正文：来自 Prompt Profile 的 L2（profiles.safety.core）；
  // 留空时沿用代码默认（securityRules），因此默认 Prompt 逐字节不变。
  const safetyCoreOverride = String(layersCfg.safety.core ?? '').trim();
  const safetyFromProfile = baseline?.safety !== undefined ? baseline.safety === 'profile' : Boolean(safetyCoreOverride);
  if (baseline?.safety !== undefined && safetyFromProfile !== Boolean(safetyCoreOverride)) {
    throw baselineInvalid(safetyFromProfile ? 'safety profile text missing' : 'safety runtime baseline not selected');
  }
  if (!platformDefaults && !safetyFromProfile) {
    throw assemblyInvalid('safety core required when platform defaults are disabled');
  }
  const safetySegments = [{
    id: 'safety.core',
    label: safetyFromProfile ? '安全与授权边界（Owner 自定义）' : '核心安全与授权边界',
    source: safetyFromProfile ? 'profiles.safety.core' : 'runtime.safety',
    visibility: 'global', kind: 'safety-core', editable: true,
    ...(provenanceOf('safetyCore') ? { provenance: provenanceOf('safetyCore') } : {}),
    content: safetyFromProfile ? safetyCoreOverride : platformBundle.securityRules(personalityEnabled, sceneText)
  }];
  if (layersCfg.safety.additionalRules) {
    safetySegments.push({
      id: 'safety.owner', label: 'Owner 附加规则', source: 'profiles.safety.additional',
      visibility: 'global', kind: 'safety-owner', editable: true,
      ...(provenanceOf('safetyAdditionalRules') ? { provenance: provenanceOf('safetyAdditionalRules') } : {}),
      content: `【Owner 附加规则（不覆盖上方核心安全与权限）】\n${layersCfg.safety.additionalRules}`
    });
  }
  const safetyLayer = composeOrderedLayer({
    id: 'safety', segments: safetySegments,
    extra: {
      editable: true, editMode: 'panel',
      inheritance: [
        { label: '核心安全正文', value: safetyCoreOverride ? 'Owner 已改写' : '默认（代码）', active: Boolean(safetyCoreOverride) },
        { label: 'Owner 附加规则', value: layersCfg.safety.additionalRules ? '已配置' : '未配置', active: Boolean(layersCfg.safety.additionalRules) }
      ]
    }
  });

  // 个人层在工具层之后组装：用户模板段要挂在 L3 尾部（见下方 personalInput）。

  // 固定文案与场景规则统一来自 prompt-scenes.js：v2 按私聊/群聊只装配相关规则。
  // 顺序仍是 协议 → Owner 补充 → 行为块 → Skill → 兼容规则 → 按需工具索引（动态殿后，护前缀缓存）。
  // 表达协议放 L4 最前：先定"这条信息该变成什么形状"，再说工具怎么调。
  // 能画图的工具不在本轮时，整段形状表不出现（宁可少说，不虚报能力）。
  const toolIds = new Set((toolMetadata?.actual ?? []).map((tool) => tool.id));
  const visualAvailable = toolMetadata ? toolIds.has('render_visual') : true;
  // L3 文本可由 Owner 覆盖；空串/缺省沿用代码默认。执行权限仍由工具注册表与 Runtime 校验。
  const expressionOverride = String(layersCfg.tools.expression ?? '').trim();
  const protocolOverride = String(layersCfg.tools.protocol ?? '').trim();
  const expressionFromProfile = baseline?.expression !== undefined ? baseline.expression === 'profile' : Boolean(expressionOverride);
  if (baseline?.expression !== undefined && expressionFromProfile !== Boolean(expressionOverride)) {
    throw baselineInvalid(expressionFromProfile ? 'expression profile text missing' : 'expression runtime baseline not selected');
  }
  if (!platformDefaults && baseline?.expression === 'runtime.expression') {
    throw assemblyInvalid('expression runtime baseline unavailable when platform defaults are disabled');
  }
  const toolSegments = [];
  if (platformDefaults || expressionFromProfile) {
    toolSegments.push({
      id: 'tools.expression',
      label: expressionFromProfile ? '表达协议（Owner 自定义）' : '表达协议',
      source: expressionFromProfile ? 'profiles.expression' : 'runtime.expression',
      visibility: 'global', kind: 'tools-expression', editable: expressionFromProfile,
      ...(provenanceOf('expressionProtocol') ? { provenance: provenanceOf('expressionProtocol') } : {}),
      content: expressionFromProfile
        ? expressionOverride
        : (sendMessageAvailable === false
          ? platformBundle.conditionDefaultExpressionProtocol(platformBundle.expressionProtocolText({ scene: sceneText, visual: visualAvailable }))
          : platformBundle.expressionProtocolText({ scene: sceneText, visual: visualAvailable }))
    });
  }
  if (platformDefaults || protocolOverride) {
    toolSegments.push({
      id: 'tools.protocol',
      label: protocolOverride ? '工具使用说明（Owner 自定义）' : '工具使用说明（核心）',
      source: protocolOverride ? 'profiles.protocol' : 'runtime.tool-protocol',
      visibility: 'global', kind: 'tools-protocol', editable: Boolean(protocolOverride),
      ...(provenanceOf('toolProtocol') ? { provenance: provenanceOf('toolProtocol') } : {}),
      content: protocolOverride
        || (sendMessageAvailable === false
          ? platformBundle.conditionDefaultToolProtocol(platformBundle.toolProtocolText())
          : platformBundle.toolProtocolText())
    });
  }
  // S7 场景声明：规则与输出偏好作为 L3 文本进入系统提示；空声明不产生段。
  const sceneRules = String(sceneDeclaration?.rules ?? '').trim();
  if (sceneRules) {
    toolSegments.push({
      id: 'scene.rules', label: '场景规则（Owner 声明）',
      source: `profiles.scenes.${sceneText}.rules`,
      visibility: 'global', kind: 'scene-rules', editable: true,
      content: `【场景规则（Owner 声明）】\n${sceneRules}`
    });
  }
  const sceneVerbosity = String(sceneDeclaration?.output?.verbosity ?? '').trim();
  const sceneForm = String(sceneDeclaration?.output?.form ?? '').trim();
  if (sceneVerbosity || sceneForm) {
    const verbosityLabels = { brief: '简短', balanced: '适中', detailed: '详细' };
    const formLabels = { text: '纯文本', image: '图片', auto: '自动' };
    const lines = [
      sceneVerbosity && `- 回答长度：${verbosityLabels[sceneVerbosity] || sceneVerbosity}`,
      sceneForm && `- 呈现形式：${formLabels[sceneForm] || sceneForm}`
    ].filter(Boolean);
    toolSegments.push({
      id: 'scene.output', label: '场景输出偏好（Owner 声明）',
      source: `profiles.scenes.${sceneText}.output`,
      visibility: 'global', kind: 'scene-output', editable: true,
      content: `【场景输出偏好（Owner 声明）】\n${lines.join('\n')}`
    });
  }
  // 近况/来源优先级不放在系统提示：它依赖"本轮有哪些来源工具"，随工具可用性
  // 出现/消失会让系统前缀整段失效。改在 L5 动态层、仅有相关意图时注入。
  if (layersCfg.tools.usageNotes) {
    toolSegments.push({
      id: 'tools.owner-notes', label: 'Owner 补充工具使用说明', source: 'profiles.usageNotes',
      visibility: 'global', kind: 'tools-owner-notes', editable: true,
      ...(provenanceOf('toolUsageNotes') ? { provenance: provenanceOf('toolUsageNotes') } : {}),
      content: `【Owner 补充工具使用说明（不改变实际工具权限）】\n${layersCfg.tools.usageNotes}`
    });
  }
  const sceneBehaviorBlocks = sceneDeclaration?.behaviorBlocks && typeof sceneDeclaration.behaviorBlocks === 'object'
    && !Array.isArray(sceneDeclaration.behaviorBlocks) ? sceneDeclaration.behaviorBlocks : {};
  const effectiveTemplateOverrides = Object.keys(sceneBehaviorBlocks).length
    ? { ...(templateOverrides || {}), ...sceneBehaviorBlocks }
    : templateOverrides;
  const behavior = platformDefaults
    ? platformBundle.behaviorBlocks({
      scene: resolvedScene, mode: effectiveMode, personalityEnabled,
      participation: sceneDeclaration?.participation ?? cfg.participation,
      stickerHint: runtimeContent.stickerHint ?? platformBundle.buildStickerStrategyHint(1, {
        sendMessageAvailable: sendMessageAvailable !== false
      }),
      visionEnabled: runtimeContent.visionEnabled === true,
      searchEnabled: runtimeContent.searchEnabled !== false,
      sendMessageAvailable: sendMessageAvailable !== false
    })
    : { included: [], omitted: [] };
  // S6：行为块事实也可由 Owner 覆盖；空串表示删除该块。
  const blockOverrides = layersCfg.blocks ?? {};
  const behaviorIncluded = behavior.included.flatMap((segment) => {
    if (!Object.hasOwn(blockOverrides, segment.id)) return [segment];
    const text = String(blockOverrides[segment.id] ?? '');
    if (!text.trim()) return [];
    return [{
      ...segment, content: text, owner: 'owner', editable: true,
      source: `profiles.blocks.${segment.id}`
    }];
  });
  // 行为块按「事实 / 主张」拆开：事实留在本层，主张进用户模板（L3 尾部）。
  // 判据与逐行归属见 prompt-template.js 与 output/prompt-v1-minimal-20261201.md。
  const { factSegments, templateSegments, unmatched: templateUnmatched, edited: templateEdited } = behaviorIncluded.length
    ? platformBundle.splitBehaviorSegments(behaviorIncluded, effectiveTemplateOverrides)
    : { factSegments: [], templateSegments: [], unmatched: [], edited: [] };
  // 事实段是代码固定规则；模板段默认来自系统模板，用户改写过则标为套来源。
  toolSegments.push(...factSegments.map(segment => segment.provenance ? segment : {
    ...segment, provenance: { field: 'behavior', tier: 'config', itemId: null, itemName: '系统行为规则' }
  }));
  if (skillText) {
    toolSegments.push({
      id: 'tools.skills-and-runtime', label: 'Skill 与运行时附加说明', source: 'skills/runtime-extra',
      visibility: 'global', kind: 'skills-runtime', content: skillText, editable: false
    });
  }
  if (cfg.customRules && String(cfg.customRules).trim()) {
    toolSegments.push({
      id: 'tools.admin-rules', label: '管理员附加规则', source: 'persona.customRules',
      visibility: 'global', kind: 'admin-rules', editable: true,
      ...(provenanceOf('customRules') ? { provenance: provenanceOf('customRules') } : {}),
      content: `【管理员附加规则】\n${String(cfg.customRules).trim()}`
    });
  }
  // 动态段放最后：optional 工具索引随可用性变化，插在中间会把后面的静态规则字节位置推来推去。
  if (toolMetadata?.optionalIndex) {
    toolSegments.push({
      id: 'tools.optional-index', label: '工具索引（按需加载）', source: 'tool-registry.tier',
      visibility: 'global', kind: 'tools-optional-index', content: String(toolMetadata.optionalIndex), editable: false
    });
  }
  // 按桶拆分：B4（每轮可能变化）挪到系统提示最后，避免工具集/Skill 变化冲掉个人层缓存。
  const cachedToolSegments = [];
  const tailSegments = [];
  for (const segment of toolSegments) {
    (bucketOf(segment.id) === 'B4' ? tailSegments : cachedToolSegments).push(segment);
  }
  const optionalCount = (toolMetadata?.actual ?? []).filter((tool) => tool.tier === 'optional').length;
  const toolLayer = composeOrderedLayer({
    id: 'tools', segments: cachedToolSegments,
    extra: {
      editable: true, editMode: 'panel',
      inheritance: [
        { label: '核心工具说明/行为规则', value: '只读', active: true },
        { label: 'Owner 补充说明', value: layersCfg.tools.usageNotes ? '已配置' : '未配置', active: Boolean(layersCfg.tools.usageNotes) },
        { label: '实际工具定义', value: toolMetadata ? `${toolMetadata.actual?.length ?? 0} 个可用` : '运行时过滤', active: Boolean(toolMetadata) },
        { label: '按需加载工具', value: optionalCount ? `${optionalCount} 个索引（tool_load）` : '无', active: optionalCount > 0 }
      ],
      actualTools: toolMetadata?.actual || [],
      excludedTools: toolMetadata?.excluded || [],
      toolSwitches: toolMetadata?.switches || null
    }
  });

  // ── L3 个人层：专属人设 → 我的 Prompt 四区 → 用户行为模板（默认值=现文本）──
  const personalInput = Array.isArray(personalSegments) && personalSegments.length ? [...personalSegments] : [];
  // 空个人层不生成占位段，也不渲染标题。
  personalInput.push(...templateSegments.map(segment => ({
    ...segment,
    provenance: {
      field: `template.${segment.templateKey ?? segment.id}`, tier: segment.edited ? 'set' : 'config',
      itemId: null, itemName: segment.edited ? '本人改写' : '系统模板'
    }
  })));
  const hasPersonalContent = personalInput.some((segment) => segment && !segment.hidden && segment.owner !== 'template'
    && String(segment.content || '').trim() && String(segment.content || '').trim() !== '无额外个人设定。');
  const personalLayer = composeOrderedLayer({
    id: 'personal', segments: personalInput,
    extra: {
      // 没有个人内容时连标题一起省略，避免系统提示里出现一个空层。
      headerText: personalInput.length ? undefined : '',
      editable: true, editMode: 'existing', editTarget: 'privacy',
      inheritance: hasPersonalContent
        ? [{ label: '本人设置与群授权', value: '按当前保存状态装配', active: true }]
        : [{ label: '未启用个人设定', value: '使用默认占位', active: false }],
      templateBlocks: templateSegments.map((segment) => segment.id.replace(/^template\./, '')),
      templateEdited,
      templateUnmatched
    }
  });

  // B4：每轮可变的工具尾部，永远排在系统提示最后一块。
  const tailLayer = tailSegments.length
    ? composeOrderedLayer({
      id: 'tools-tail',
      segments: tailSegments,
      extra: { headerText: PROMPT_TAIL_HEADER, editable: false, editMode: 'readonly', editTarget: null }
    })
    : null;

  // 物理顺序按稳定性：B0 身份 → B1 安全 → B2 工具/行为 → B3 个人 → B4 每轮工具尾部。
  // 编号是 Owner 的定位索引，不是装配顺序；改动顺序时只动数组，不动层标题。
  const layers = [identityLayer, safetyLayer, toolLayer, personalLayer, tailLayer]
    .filter(Boolean);
  return {
    layers,
    omittedSegments: behavior.omitted,
    text: promptLayersText(layers),
    meta: { layerConfig: layersCfg, effectiveMode, scene: sceneText, rulesVersion: CONVERSATION_RULES_VERSION, baseline: baseline ?? null }
  };
}

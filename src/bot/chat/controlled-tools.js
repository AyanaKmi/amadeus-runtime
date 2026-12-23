// Controlled tool subset extracted from src/bot/chat/tools.js (L3 extraction).
//
// tools.js is a 211 KB assembly with private channel/identity/media/corpus
// dependencies. This module keeps the original registration bodies of three
// showcase-safe tools that need no account, channel, or external service:
//   · tool_load   (optional-tier loader; original tools.js#registerEntryTools)
//   · finish      (session turn control; original tools.js#registerConversationTools)
//   · check_holiday (pure bundled calendar; original executeHolidayQuery)
// MA-12-04: registration and queries now require an explicit Registry instance
// (createToolRegistry) instead of the legacy module-level global registry.
import { validateToolExecutionDeclaration } from './tool-execution-policy.js';
import { toolParameterLines, toolLimitLines, toolSummary } from './tool-tiers.js';
import { noteObservation } from '../../observability/operation-context.js';
import { executeHolidayQuery } from '../content/holiday-tool.js';

export const CONTROLLED_TOOL_IDS = Object.freeze(['tool_load', 'finish', 'check_holiday']);

const REPEATABLE = Object.freeze({ effect: 'write', retryEffect: 'repeatable' });
const READ_CACHE = Object.freeze({ effect: 'read', parallel: true, dedupe: true, runCache: true, retryEffect: 'read' });

function ok(payload) {
  // 第二个参数可带结构化结果码（P0-B）：与 content 文字并列，不改变既有字符串形态。
  const extra = payload && typeof payload === 'object' && payload.__meta ? payload.__meta : null;
  const body = extra ? { ...payload } : payload;
  if (extra) delete body.__meta;
  const out = { content: typeof body === 'string' ? body : JSON.stringify(body, null, 1) };
  return extra ? { ...out, ...extra } : out;
}

function err(message, meta = null) {
  const out = { content: `错误：${message}`, isError: true };
  return meta ? { ...out, reasonCode: meta.reasonCode, ...(meta.budget ? { budget: meta.budget } : {}),
    ...(meta.deliveryState ? { deliveryState: meta.deliveryState } : {}), ...(meta.retryable !== undefined ? { retryable: meta.retryable } : {}) } : out;
}

function requireControlledRegistry(registry) {
  const required = ['registerTool', 'getTool', 'getToolAvailability'];
  if (!registry || typeof registry !== 'object' || required.some((name) => typeof registry[name] !== 'function')) {
    throw new TypeError('registerControlledTools 需要显式 Tool Registry 实例（缺少必要方法）');
  }
  return registry;
}

function trustedRegister(registry, def) {
  if (def?.execution !== undefined) validateToolExecutionDeclaration(def.execution, def.id);
  return registry.registerTool(def, { trustedExecution: true, builtinSource: true });
}

const TOOL_LOAD_MAX_IDS = 8;

function normalizeAvailability(status, id) {
  if (!status || typeof status !== 'object' || Array.isArray(status) || typeof status.enabled !== 'boolean') {
    return { id: String(id), enabled: false, code: 'availability-invalid', reason: '工具可用性解析结果无效', skillId: null };
  }
  return status;
}

function resolveEntryAvailability(registry, ctx, id, def) {
  if (typeof ctx?.toolAvailability === 'function') {
    try {
      return normalizeAvailability(ctx.toolAvailability(id, def), id);
    } catch {
      return { id: String(id), enabled: false, code: 'availability-error', reason: '可用性检查失败', skillId: def?.skillId ?? null };
    }
  }
  if (typeof ctx?.toolRuntime?.availability === 'function') {
    try {
      return normalizeAvailability(ctx.toolRuntime.availability(def ?? id), id);
    } catch {
      return { id: String(id), enabled: false, code: 'availability-error', reason: '可用性检查失败', skillId: def?.skillId ?? null };
    }
  }
  const toolsCfg = ctx?.toolsCfg ?? ctx?.cfg?.tools ?? ctx?.config?.tools;
  const context = {
    toolsCfg: toolsCfg && typeof toolsCfg === 'object' ? toolsCfg : {},
    runtimeContext: ctx?.runtimeContext ?? ctx ?? {},
    strictGuards: true
  };
  if (typeof ctx?.visionEnabled === 'boolean') context.visionEnabled = ctx.visionEnabled;
  if (typeof ctx?.searchEnabled === 'boolean') context.searchEnabled = ctx.searchEnabled;
  if (ctx?.skills !== undefined) context.skills = ctx.skills;
  try {
    return normalizeAvailability(registry.getToolAvailability(id, context), id);
  } catch {
    return { id: String(id), enabled: false, code: 'availability-error', reason: '可用性检查失败', skillId: def?.skillId ?? null };
  }
}

/**
 * 单个工具 id 的加载结果。返回固定状态码，供单 id 回执与批量聚合共用：
 * loaded / already-loaded / already-core / unavailable / unknown。
 * 可用性只在这里检查一次，执行端（executeTool）还会按当前配置再复核。
 */
function loadToolEntry(registry, ctx, id) {
  const def = registry.getTool(id);
  if (!def) return { id, status: 'unknown' };
  if (def.tier !== 'optional') {
    return { id, status: 'already-core', name: def.name, note: '该工具是核心工具，本轮已可用，无需加载。' };
  }
  const status = resolveEntryAvailability(registry, ctx, id, def);
  noteObservation('tool.disposition', { moduleId: 'tools.registry', capabilityId: id,
    outcome: status.enabled ? 'load-eligible' : 'load-rejected', eligible: status.enabled });
  if (!status.enabled) return { id, status: 'unavailable', reason: status.reason || status.code || '当前不可用' };
  ctx.loadedTools ??= new Set();
  if (ctx.loadedTools.has(id)) return { id, status: 'already-loaded', name: def.name, note: '已加载，下一轮起可用。' };
  ctx.loadedTools.add(id);
  noteObservation('tool.disposition', { moduleId: 'tools.registry', capabilityId: id, outcome: 'loaded', loaded: true });
  const limits = toolLimitLines(def);
  return { id, status: 'loaded', name: def.name, summary: toolSummary(def),
    parameters: toolParameterLines(def), ...(limits.length ? { limits } : {}) };
}

/**
 * 向显式 Registry 实例注册公开受控工具。
 * @param {{registry: object, register?: Function}} options
 * @returns {string[]} 已注册 id 列表
 */
export function registerControlledTools(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const registry = requireControlledRegistry(opts.registry);
  const register = typeof opts.register === 'function'
    ? opts.register
    : (def) => trustedRegister(registry, def);

  register({
    id: 'tool_load',
    name: '按需加载工具',
    tier: 'core',
    summary: '加载低频工具的完整参数定义，下一轮起可用；可用 ids 一次加载多个',
    category: 'system',
    icon: '🧰',
    execution: REPEATABLE,
    description: '加载低频工具参数，下一轮可用；不要猜测参数。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '工具 id' },
        ids: { type: 'array', items: { type: 'string' }, description: '工具 id 列表，最多 8 个' }
      }
    },
    limits: { scope: '仅本次运行内有效', maxIds: 8 },
    async execute(ctx, args) {
      const batchRequested = args?.ids != null;
      const rawIds = [];
      if (args?.id != null) rawIds.push(args.id);
      if (Array.isArray(args?.ids)) rawIds.push(...args.ids);
      else if (args?.ids != null) rawIds.push(args.ids);
      const ids = [...new Set(rawIds.map((value) => String(value ?? '').trim()).filter(Boolean))];
      if (!ids.length) return err('参数缺少 id 或 ids：至少给出一个工具 id。');
      if (ids.length > TOOL_LOAD_MAX_IDS) return err(`一次最多加载 ${TOOL_LOAD_MAX_IDS} 个工具，请分批调用。`);
      const entries = ids.map((id) => loadToolEntry(registry, ctx, id));
      if (!batchRequested && ids.length === 1) {
        const [entry] = entries;
        if (entry.status === 'unknown') return err(`未知工具 ${entry.id}`);
        if (entry.status === 'unavailable') return err(`工具不可用：${entry.reason}`);
        if (entry.status === 'already-core') return ok({ loaded: entry.id, alreadyCore: true, note: entry.note });
        if (entry.status === 'already-loaded') return ok({ loaded: entry.id, alreadyLoaded: true, note: entry.note });
        return ok({
          loaded: entry.id, name: entry.name, summary: entry.summary, parameters: entry.parameters,
          ...(entry.limits ? { limits: entry.limits } : {}),
          note: '已加载；从下一轮请求起出现在工具列表并可调用。参数以加载后的完整定义为准。'
        });
      }
      const failed = entries.filter((entry) => entry.status === 'unknown' || entry.status === 'unavailable');
      if (failed.length === entries.length) {
        return err(`未能加载任何工具：${entries.map((entry) => `${entry.id}（${entry.status === 'unknown' ? '未知工具' : entry.reason}）`).join('；')}`);
      }
      const loaded = entries.filter((entry) => entry.status === 'loaded');
      return ok({
        loaded: loaded.map((entry) => entry.id),
        ...(failed.length ? {
          failed: failed.map((entry) => ({ id: entry.id, error: entry.status === 'unknown' ? '未知工具' : entry.reason }))
        } : {}),
        ...(entries.some((entry) => entry.status === 'already-core')
          ? { alreadyCore: entries.filter((entry) => entry.status === 'already-core').map((entry) => entry.id) } : {}),
        ...(entries.some((entry) => entry.status === 'already-loaded')
          ? { alreadyLoaded: entries.filter((entry) => entry.status === 'already-loaded').map((entry) => entry.id) } : {}),
        tools: loaded.map((entry) => ({
          id: entry.id, name: entry.name, summary: entry.summary, parameters: entry.parameters,
          ...(entry.limits ? { limits: entry.limits } : {})
        })),
        note: loaded.length
          ? `已加载 ${loaded.length} 个工具；从下一轮请求起出现在工具列表并可调用。参数以加载后的完整定义为准。`
          : '这些工具本轮已可用，无需重复加载。'
      });
    }
  });

  register({
    id: 'finish',
    name: '结束会话',
    description: '结束本次处理（summary 写一句理由）。群聊决定不发言时必须显式调用它；活跃期判断话题结束时在 summary 写"话题结束"；不要仅靠不调用工具结束本轮。',
    category: 'system',
    icon: '✅',
    execution: REPEATABLE,
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: '一句话说明决定（只给管理端看）' },
        activeTopic: { type: 'string', description: '活跃期时概括当前话题（≤15 字）' }
      },
      required: ['summary']
    },
    async execute(ctx, args) {
      // 旧提示词曾把字段写成 reason；读取时兼容，避免模型照旧文案调用时摘要丢失。
      const summary = String(args.summary ?? args.reason ?? '').slice(0, 300);
      ctx.session.finishReason = summary;
      ctx.session.imageLimitReached = false;
      // 活跃模式（chatActive）：话题只记入本轮 Turn Outcome，
      // 由 orchestrator 在运行结束后统一应用；不再写 session.activeTopic。
      const topic = String(args.activeTopic ?? '').trim().slice(0, 60);
      ctx.session.outcome = {
        ...(ctx.session.outcome ?? {}),
        turn: {
          ...(ctx.session.outcome?.turn ?? {}),
          finish: true,
          summary,
          activeTopic: topic || null,
          endTopic: /话题(结束|终止|偏离)/.test(summary),
        },
      };
      return ok({ finished: true });
    }
  });

  register({
    id: 'check_holiday', tier: 'optional',
    name: '查询节日',
    description: '查今天/最近的中国常见节日（返回名称和一句参考祝福）。',
    category: 'system',
    icon: '🎉',
    execution: READ_CACHE,
    parameters: {
      type: 'object',
      properties: {
        days: { type: 'number', description: '往后查几天，默认 7；0=只看今天' }
      }
    },
    execute: executeHolidayQuery
  });

  return [...CONTROLLED_TOOL_IDS];
}

// Tool policy, side-effect matrix and approval port.
//
// Policy is deliberately separate from the Registry: registering a definition
// (even a trusted one) does not authorize it. The default policy allows only
// PURE / READ_ONLY tools; every write, external side effect, and UNKNOWN tool
// needs an explicit allow rule or an approval rule.
import { ToolError, TOOL_ERROR_CODE as E } from './errors.js';
import { isPlainObject, truncateText } from './util.js';

export const TOOL_SIDE_EFFECT = Object.freeze({
  PURE: 'PURE',
  READ_ONLY: 'READ_ONLY',
  IDEMPOTENT_WRITE: 'IDEMPOTENT_WRITE',
  NON_IDEMPOTENT_WRITE: 'NON_IDEMPOTENT_WRITE',
  EXTERNAL_SIDE_EFFECT: 'EXTERNAL_SIDE_EFFECT',
  UNKNOWN: 'UNKNOWN'
});

export const TOOL_SIDE_EFFECTS = Object.freeze(Object.values(TOOL_SIDE_EFFECT));
const SIDE_EFFECT_SET = new Set(TOOL_SIDE_EFFECTS);
const READ_LIKE = new Set([TOOL_SIDE_EFFECT.PURE, TOOL_SIDE_EFFECT.READ_ONLY]);
export const DEFAULT_TOOL_SIDE_EFFECT = TOOL_SIDE_EFFECT.UNKNOWN;

export const TOOL_POLICY_DECISION = Object.freeze({
  ALLOW: 'ALLOW',
  DENY: 'DENY',
  REQUIRE_APPROVAL: 'REQUIRE_APPROVAL'
});
const DECISION_SET = new Set(Object.values(TOOL_POLICY_DECISION));

const NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function isReadOnlySideEffect(sideEffect) {
  return READ_LIKE.has(sideEffect);
}

export function normalizeSideEffect(value) {
  return SIDE_EFFECT_SET.has(value) ? value : TOOL_SIDE_EFFECT.UNKNOWN;
}

/**
 * Static execution traits derived only from the trusted definition. Never from
 * the tool name, model arguments, registry metadata, or call-site hints.
 * Non-read tools cannot become parallel/dedupe/cache/retryable by declaration.
 */
export function resolveToolExecutionTraits(definition) {
  const source = definition && typeof definition === 'object' ? definition : {};
  const sideEffect = normalizeSideEffect(source.sideEffect);
  const readLike = READ_LIKE.has(sideEffect);
  return Object.freeze({
    sideEffect,
    readOnly: readLike,
    retryable: source.retryable === true && readLike,
    parallel: source.parallel === true && (readLike || sideEffect === TOOL_SIDE_EFFECT.IDEMPOTENT_WRITE),
    dedupe: source.dedupe === true && readLike,
    cache: source.cache === true && readLike,
    timeoutMs: Number.isSafeInteger(source.timeoutMs) && source.timeoutMs > 0 ? source.timeoutMs : 0,
    requiresApproval: source.requiresApproval === true
  });
}

function isNameOrWildcard(value) {
  return value === '*' || (typeof value === 'string' && NAME_RE.test(value));
}

function normalizeNameList(value, field) {
  if (value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  for (const item of list) {
    if (!isNameOrWildcard(item)) {
      throw new ToolError(E.INVALID_POLICY, `${field} contains an invalid tool name`);
    }
  }
  return [...new Set(list)];
}

function normalizeRules(rules) {
  if (rules === undefined) return [];
  if (!Array.isArray(rules)) throw new ToolError(E.INVALID_POLICY, 'rules must be an array');
  return rules.map((rule, index) => {
    if (!isPlainObject(rule)) throw new ToolError(E.INVALID_POLICY, `rules[${index}] must be an object`);
    for (const key of Object.keys(rule)) {
      if (!['tool', 'decision', 'when', 'code', 'reason'].includes(key)) {
        throw new ToolError(E.INVALID_POLICY, `rules[${index}] has an unknown field`);
      }
    }
    if (!isNameOrWildcard(rule.tool)) throw new ToolError(E.INVALID_POLICY, `rules[${index}].tool is invalid`);
    if (!DECISION_SET.has(rule.decision)) throw new ToolError(E.INVALID_POLICY, `rules[${index}].decision is invalid`);
    if (rule.when !== undefined && typeof rule.when !== 'function') {
      throw new ToolError(E.INVALID_POLICY, `rules[${index}].when must be a function`);
    }
    if (rule.code !== undefined && typeof rule.code !== 'string') throw new ToolError(E.INVALID_POLICY, `rules[${index}].code must be a string`);
    if (rule.reason !== undefined && typeof rule.reason !== 'string') throw new ToolError(E.INVALID_POLICY, `rules[${index}].reason must be a string`);
    return Object.freeze({
      tool: rule.tool,
      decision: rule.decision,
      when: rule.when,
      code: rule.code,
      reason: rule.reason
    });
  });
}

function listMatches(list, name) {
  return list.includes('*') || list.includes(name);
}

function defaultRuleCode(decision) {
  if (decision === TOOL_POLICY_DECISION.ALLOW) return 'RULE_ALLOW';
  if (decision === TOOL_POLICY_DECISION.DENY) return 'RULE_DENY';
  return 'RULE_REQUIRE_APPROVAL';
}

function defaultRuleReason(decision) {
  if (decision === TOOL_POLICY_DECISION.ALLOW) return 'allowed by policy rule';
  if (decision === TOOL_POLICY_DECISION.DENY) return 'denied by policy rule';
  return 'approval required by policy rule';
}

function policyResult(decision, code, reason, name, sideEffect) {
  return Object.freeze({
    decision,
    code: code ?? null,
    reason: reason ?? null,
    tool: name,
    sideEffect
  });
}

/**
 * Create a static, injectable policy port.
 * @param {{rules?: Array, allow?: string[], deny?: string[], approval?: string[]}} [options]
 */
export function createToolPolicy(options = {}) {
  const input = options === undefined || options === null ? {} : options;
  if (!isPlainObject(input)) throw new ToolError(E.INVALID_POLICY, 'policy options must be an object');
  const rules = normalizeRules(input.rules);
  const allow = normalizeNameList(input.allow, 'allow');
  const deny = normalizeNameList(input.deny, 'deny');
  const approval = normalizeNameList(input.approval, 'approval');

  function evaluate(request = {}) {
    const tool = request && typeof request === 'object' ? request.tool : null;
    if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string') {
      return policyResult(
        TOOL_POLICY_DECISION.DENY, E.UNTRUSTED,
        'policy requires a trusted tool definition', '', TOOL_SIDE_EFFECT.UNKNOWN
      );
    }
    const name = tool.name;
    const sideEffect = normalizeSideEffect(tool.sideEffect);
    if (tool.trusted !== true) {
      return policyResult(
        TOOL_POLICY_DECISION.DENY, E.UNTRUSTED,
        'tool definition is not trusted', name, sideEffect
      );
    }
    if (listMatches(deny, name)) {
      return policyResult(
        TOOL_POLICY_DECISION.DENY, 'POLICY_DENY_LIST',
        'tool is listed in the policy deny list', name, sideEffect
      );
    }

    let decision = null;
    let code = null;
    let reason = null;
    for (const rule of rules) {
      if (rule.tool !== '*' && rule.tool !== name) continue;
      let matched = true;
      if (rule.when) {
        let outcome;
        try {
          outcome = rule.when({
            tool,
            name,
            args: request.args,
            run: request.run ?? null,
            invocation: request.invocation ?? null,
            context: request.context
          });
        } catch {
          return policyResult(
            TOOL_POLICY_DECISION.DENY, E.POLICY_ERROR,
            'policy rule evaluation failed', name, sideEffect
          );
        }
        if (outcome && typeof outcome.then === 'function') {
          return policyResult(
            TOOL_POLICY_DECISION.DENY, E.POLICY_ERROR,
            'async policy rules are not supported', name, sideEffect
          );
        }
        matched = outcome !== false && outcome !== null && outcome !== undefined && Boolean(outcome);
      }
      if (!matched) continue;
      decision = rule.decision;
      code = rule.code ?? defaultRuleCode(decision);
      reason = rule.reason ?? defaultRuleReason(decision);
      break;
    }

    let approvalListed = listMatches(approval, name);
    if (decision === null) {
      if (listMatches(allow, name)) {
        decision = TOOL_POLICY_DECISION.ALLOW;
        code = 'POLICY_ALLOW_LIST';
        reason = 'tool is explicitly allowed';
      } else if (approvalListed) {
        // Explicitly naming a tool in `approval` is conditional authorization:
        // it is allowed only after a fresh approval decision.
        decision = TOOL_POLICY_DECISION.ALLOW;
        code = 'POLICY_APPROVAL_LIST';
        reason = 'tool is allowed only with approval';
      } else if (READ_LIKE.has(sideEffect)) {
        decision = TOOL_POLICY_DECISION.ALLOW;
        code = 'DEFAULT_READ_ONLY_ALLOW';
        reason = 'PURE/READ_ONLY tool allowed by default';
      } else {
        decision = TOOL_POLICY_DECISION.DENY;
        code = 'HIGH_RISK_DEFAULT_DENY';
        reason = 'tool requires an explicit allow rule';
      }
    }

    if (decision === TOOL_POLICY_DECISION.ALLOW) {
      if (approvalListed || tool.requiresApproval === true) {
        decision = TOOL_POLICY_DECISION.REQUIRE_APPROVAL;
        if (tool.requiresApproval === true && !approvalListed) {
          code = 'APPROVAL_REQUIRED';
          reason = 'tool requires approval before execution';
        }
      }
    }
    return policyResult(decision, code, reason, name, sideEffect);
  }

  return Object.freeze({ evaluate });
}

/** Approval port. Without `decide`, the executor reports APPROVAL_UNAVAILABLE. */
export function createApprovalPort(options = {}) {
  const input = options === undefined || options === null ? {} : options;
  if (!isPlainObject(input)) throw new ToolError(E.INVALID_ARGUMENT, 'approval options must be an object');
  const { decide } = input;
  if (decide !== undefined && typeof decide !== 'function') {
    throw new ToolError(E.INVALID_ARGUMENT, 'approval decide must be a function');
  }
  return Object.freeze({
    available: typeof decide === 'function',
    decide: typeof decide === 'function' ? decide : null
  });
}

export function normalizeApprovalDecision(response, expected = {}) {
  if (response === true) return { approved: true, approvalId: null };
  if (response === false || response === null || response === undefined) {
    return { approved: false, approvalId: null };
  }
  if (typeof response !== 'object') return { approved: false, approvalId: null };
  if (response.approved !== true) return { approved: false, approvalId: null };
  for (const field of ['callId', 'tool', 'runId', 'sessionId', 'argsHash']) {
    if (Object.prototype.hasOwnProperty.call(response, field) && response[field] !== expected[field]) {
      return { approved: false, approvalId: null, bindingMismatch: true };
    }
  }
  const approvalId = typeof response.approvalId === 'string' && response.approvalId
    ? response.approvalId
    : (typeof response.token === 'string' && response.token ? response.token : null);
  return { approved: true, approvalId };
}

export function safeTruncate(value, max = 300) {
  return truncateText(value, max);
}

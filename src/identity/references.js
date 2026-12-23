// 公共身份引用（阶段 1）：只回答「一个消息来源能否被稳定、准确、无歧义地表示」。
//
// 不回答：两个账号是否属于同一个人、当前用户拥有何种权限、资料能否跨群或跨平台
// 读取、机器人是否代表 Owner 发言、某条记忆描述的对象是谁。这些属于 Person、
// 授权和业务入口，不能用本模块的账号引用推断，也不得因这里新增字段而改变。
//
// 约定：
// - 持久化的是引用对象本身；字符串 ID 保留原值（不 trim、不改大小写、不转数字）。
// - 键（accountRefKey / chatRefKey）只在内存里做相等比较，不落库。
// - 键用 JSON 数组编码：结构不同必然不同，任意 UTF-16 字符串（含孤立代理项）无损。
// - platform 级 ID（如 平台账号）跨连接可识别；只在连接内或会话内有效的 ID 必须带 scope。
// - observedVia 是来源事实，不参与身份相等判断。

const NAMESPACES = Object.freeze(['platform', 'connection', 'chat']);

function invalid(field, value) {
  const error = new TypeError(`身份引用非法字段：${field}`);
  error.code = 'INVALID_IDENTITY_REF';
  error.detail = { field, value };
  return error;
}

function requireString(value, field) {
  if (typeof value !== 'string' || value.length === 0) throw invalid(field, value);
  return value;
}

/**
 * 外部 ID：字符串原样保留；数字只接受安全整数（String 转换无损），其余拒绝。
 * 传输层若已把大整数解析成不安全 number，精度已经丢失，这里拒绝而不是猜。
 */
function normalizeExternalId(value, field = 'id') {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  throw invalid(field, value);
}

function normalizeScope(namespace, scope) {
  if (namespace === 'platform') {
    if (scope !== undefined && scope !== null) throw invalid('scope', scope);
    return null;
  }
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) throw invalid('scope', scope);
  if (namespace === 'connection') {
    return Object.freeze({ connectionId: requireString(scope.connectionId, 'scope.connectionId') });
  }
  return Object.freeze({ chatKey: requireString(scope.chatKey, 'scope.chatKey') });
}

function normalizeObservedVia(observedVia) {
  if (observedVia === undefined || observedVia === null) return null;
  if (typeof observedVia !== 'object' || Array.isArray(observedVia)) throw invalid('observedVia', observedVia);
  return Object.freeze({ connectionId: requireString(observedVia.connectionId, 'observedVia.connectionId') });
}

/**
 * 账号引用。namespace：
 * - platform：ID 平台级稳定，跨连接算同一账号（observedVia 只记来源）。
 * - connection：ID 只在 scope.connectionId 内有效。
 * - chat：ID 只在 scope.chatKey 内有效。
 */
export function makeAccountRef({ platform, id, namespace = 'platform', scope = null, observedVia = null } = {}) {
  const normalizedPlatform = requireString(platform, 'platform');
  if (!NAMESPACES.includes(namespace)) throw invalid('namespace', namespace);
  const normalizedId = normalizeExternalId(id);
  const ref = {
    platform: normalizedPlatform,
    namespace,
    id: normalizedId,
    scope: normalizeScope(namespace, scope),
  };
  const observed = normalizeObservedVia(observedVia);
  if (observed) ref.observedVia = observed;
  return Object.freeze(ref);
}

/** 适配器用的宽松入口：非法或不可信来源返回 null，不阻断消息入库。 */
export function tryAccountRef(input) {
  try {
    return makeAccountRef(input);
  } catch {
    return null;
  }
}

export function isAccountRef(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (typeof value.platform !== 'string' || value.platform.length === 0) return false;
  if (!NAMESPACES.includes(value.namespace)) return false;
  if (typeof value.id !== 'string' || value.id.length === 0) return false;
  if (value.namespace === 'platform') return value.scope === null || value.scope === undefined;
  if (!value.scope || typeof value.scope !== 'object') return false;
  if (value.namespace === 'connection') {
    return typeof value.scope.connectionId === 'string' && value.scope.connectionId.length > 0;
  }
  return typeof value.scope.chatKey === 'string' && value.scope.chatKey.length > 0;
}

function scopeToken(ref) {
  if (ref.namespace === 'connection') return ref.scope.connectionId;
  if (ref.namespace === 'chat') return ref.scope.chatKey;
  return '';
}

/** 稳定比较键；只用于内存比较与调试，不写进消息或数据库。 */
export function accountRefKey(ref) {
  if (!isAccountRef(ref)) throw invalid('ref', ref);
  return JSON.stringify(['account', ref.namespace, ref.platform, scopeToken(ref), ref.id]);
}

export function sameAccountRef(left, right) {
  return isAccountRef(left) && isAccountRef(right) && accountRefKey(left) === accountRefKey(right);
}

/** 会话引用：平台 + 接入实例 + 会话类型 + 外部会话 ID。 */
export function makeChatRef({ platform, kind, id, connectionId = null } = {}) {
  const ref = {
    platform: requireString(platform, 'platform'),
    kind: requireString(kind, 'kind'),
    id: normalizeExternalId(id),
  };
  if (connectionId !== undefined && connectionId !== null) ref.connectionId = requireString(connectionId, 'connectionId');
  return Object.freeze(ref);
}

export function isChatRef(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (typeof value.platform !== 'string' || value.platform.length === 0) return false;
  if (typeof value.kind !== 'string' || value.kind.length === 0) return false;
  if (typeof value.id !== 'string' || value.id.length === 0) return false;
  if (value.connectionId === undefined || value.connectionId === null) return true;
  return typeof value.connectionId === 'string' && value.connectionId.length > 0;
}

export function chatRefKey(ref) {
  if (!isChatRef(ref)) throw invalid('ref', ref);
  return JSON.stringify(['chat', ref.platform, ref.connectionId ?? '', ref.kind, ref.id]);
}

function normalizeLocator(value, field) {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  throw invalid(field, value);
}

/**
 * 临时身份来源锚点：chatKey 必有；mid 或 resId 至少一个能定位原始内容；
 * nodeIndex 用于合并转发内部的节点序号（0 起）。显示名不参与定位。
 */
function normalizeSourceAnchor(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw invalid('source', source);
  const anchor = { chatKey: requireString(source.chatKey, 'source.chatKey') };
  if (source.mid !== undefined && source.mid !== null) anchor.mid = normalizeLocator(source.mid, 'source.mid');
  if (source.resId !== undefined && source.resId !== null) anchor.resId = normalizeLocator(source.resId, 'source.resId');
  if (source.nodeIndex !== undefined && source.nodeIndex !== null) {
    if (!Number.isSafeInteger(source.nodeIndex) || source.nodeIndex < 0) throw invalid('source.nodeIndex', source.nodeIndex);
    anchor.nodeIndex = source.nodeIndex;
  }
  if (anchor.mid === undefined && anchor.resId === undefined) throw invalid('source', source);
  return Object.freeze(anchor);
}

/**
 * 只有昵称或缺少可信 ID 时的临时身份。它带来源锚点、不等于任何账号引用，
 * 也不得升级成正式账号引用；来源锚点用于以后核对「当时指的是哪条内容」。
 */
export function makeProvisionalIdentity({ platform, displayName, connectionId = null, source } = {}) {
  const identity = {
    kind: 'provisional',
    platform: requireString(platform, 'platform'),
    displayName: requireString(displayName, 'displayName'),
    source: normalizeSourceAnchor(source),
  };
  if (connectionId !== undefined && connectionId !== null) identity.connectionId = requireString(connectionId, 'connectionId');
  return Object.freeze(identity);
}

export function isProvisional(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && value.kind === 'provisional'
    && typeof value.platform === 'string' && value.platform.length > 0
    && typeof value.displayName === 'string' && value.displayName.length > 0
    && Boolean(value.source) && typeof value.source === 'object'
    && typeof value.source.chatKey === 'string' && value.source.chatKey.length > 0;
}

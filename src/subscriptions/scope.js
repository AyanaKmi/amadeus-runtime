// 订阅作用域（scope）：这条订阅属于谁、谁能看见、按什么上限。
//
// 为什么 scope 是一等公民，而不是 origin.actor 字符串前缀：
//   - 归属 / 权限 / 可见性是三件事，字符串前缀把它们混进一个字段，只能靠 LIKE 和字符串比较；
//   - 「群聊里的 Owner」需要「资源属于群、动作属于人」——按 actor 计配额会把 Owner 的额度
//     算进群的上限，按 scope 计才分得清；
//   - 将来的 agent 作用域不需要再发明一套前缀规则。
//
// 本模块只做纯判断 + 生成 id；计数由 store 提供（同一事务里读，见 service.createSubscription）。

import { randomBytes } from 'node:crypto';
import { isQqIdString } from '../../shared/identity-lexical.js';

export const SCOPE_KINDS = ['owner', 'group', 'personal'];

/** 群作用的默认上限；Owner 可在 subscriptions.scope.limits 里改（service 通过 scopeLimits 注入）。 */
export const GROUP_LIMITS = Object.freeze({ perScope: 80, perActor: 20, perActorPerDay: 20 });

/** B 档下界（设计 §6.1：B=2–5min）；群作用域不许更低，避免群友把源打成高频。 */
export const GROUP_MIN_INTERVAL_SEC = 180;

/** 群作用域允许的适配器：公开内容源。
 *  steam-news-api 是 Valve 公开接口（无凭据）；bilibili-dynamic 读公开动态，
 *  可选 cookie 只用于风控（服务端凭据，不返回模型/群聊），Owner 2026-12-10 允许群使用；
 *  带 token/秘密的源（github-release 等）仍只给 Owner 私聊。 */
export const GROUP_ADAPTERS = Object.freeze(['rss', 'web-html', 'field-watch', 'live-status', 'battlefield6-matches', 'bilibili-dynamic', 'mediawiki', 'steam-news-api']);

export const OWNER_SCOPE = Object.freeze({ kind: 'owner', id: '' });

const DIRECT_NOTIFY_KINDS = ['qq-immediate', 'qq-digest', 'none'];
export const GROUP_NOTIFY_KINDS = Object.freeze(['owner-digest', ...DIRECT_NOTIFY_KINDS]);
export const NOTIFY_KINDS = Object.freeze(['immediate', ...GROUP_NOTIFY_KINDS]);

/** 订阅级通知形态（与作用域策略是两层：策略给"允许范围"，订阅选"用哪个"）。 */
export const NOTIFY_MODES = Object.freeze(['immediate', 'daily', 'weekly', 'mixed', 'silent']);

/**
 * 即时通道是否被这个作用域策略批准（2026-12-08，P1）。
 *
 * 兼容读：`qq-immediate` 视为已批准（老行为里这种群本来就能逐条发），不要求写库回填；
 * `qq-digest` 只有显式 `allow_immediate=1` 才允许逐条。缺策略行/其它值一律不许。
 */
export function policyAllowsImmediate(policy) {
  if (!policy) return false;
  const notify = String(policy.notify ?? 'none');
  if (notify === 'qq-immediate') return true;
  if (notify !== 'qq-digest') return false;
  return policy.allowImmediate === true || policy.allow_immediate === 1 || policy.allow_immediate === true;
}

/**
 * 订阅级通知形态的作用域约束（2026-12-08 更新）。
 *   - Owner：四种都允许；
 *   - 群：silent 恒可；immediate 需要即时通道（qq-immediate 或 qq-digest + allow_immediate）；
 *         daily/weekly 需要群策略已批准日报（owner-digest / qq-digest）；
 *   - 个人：`silent` 恒可；`immediate` 需要本人私聊已选逐条（qq-immediate）；
 *         `daily/weekly` 需要已批准汇总（qq-digest / owner-digest）。
 *
 * 写入前就拒绝"允许了却发不出去"的组合：qq-digest 群里的 immediate 以前能写进去，
 * 但即时车道不会认领它，用户只看到"建好了"。
 */
export function assertNotifyModeForScope(scope, mode, policy = null) {
  if (mode === undefined || mode === null || mode === '') return null;
  if (!NOTIFY_MODES.includes(mode)) throw scopeError('INVALID_NOTIFY', `未知的通知形态：${mode}`);
  if (isOwnerScope(scope)) return mode;
  if (mode === 'silent') return mode;
  const current = String(policy?.notify ?? 'none');
  if (mode === 'immediate' && !policyAllowsImmediate(policy)) {
    throw scopeError('INVALID_NOTIFY',
      scope.kind === 'group'
        ? '本群还没批准即时通道（需要 qq-immediate 或显式开启 allow_immediate）；也可以改成日报/周报或只入库'
        : '这个会话还没同意逐条通知；先切到逐条，或改成日报/只入库');
  }
  if ((mode === 'daily' || mode === 'weekly' || mode === 'mixed') && !['qq-digest', 'owner-digest'].includes(current)) {
    throw scopeError('INVALID_NOTIFY', '群聊还没批准日报/周报；先让 Owner 批准，或改成只入库');
  }
  return mode;
}

/**
 * 升级判定的唯一口径（2026-12-08，P1）。
 *   silent(0) < daily/weekly(1) < mixed/immediate(2)。
 * 同通道换节奏（weekly↔daily）不算升级；降级总是允许。
 */
const NOTIFY_MODE_TIER = Object.freeze({ silent: 0, daily: 1, weekly: 1, mixed: 2, immediate: 2 });

export function notifyModeTier(mode) {
  return Object.hasOwn(NOTIFY_MODE_TIER, String(mode ?? '')) ? NOTIFY_MODE_TIER[String(mode)] : null;
}

export function isNotifyUpgrade(beforeMode, afterMode) {
  const after = notifyModeTier(afterMode);
  if (after === null) return false;
  const before = notifyModeTier(beforeMode);
  if (before === null) return after > 0; // 从"未设置"到任何显式推送都算新增授权
  return after > before;
}

/**
 * 群级升级审批是否**需要**（纯判断，不抛错）。P2 最小版：service 用它决定是写待审记录还是直接拒绝；
 * 待审队列批准后再次 apply 时传 `approvalGranted` 跳过本判断。
 */
export function upgradeApprovalRequired({ scope, policy = null, beforeMode = null, afterMode = null } = {}) {
  if (isOwnerScope(scope) || scope.kind !== 'group') return false;
  if (String(policy?.upgradeApproval ?? policy?.upgrade_approval ?? 'none') !== 'owner') return false;
  return isNotifyUpgrade(beforeMode, afterMode);
}

/**
 * 群级升级审批。P2 最小版：需要审批时由 service 写待审记录并抛出带 `pendingRequest` 的错误；
 * 本函数只负责"该不该拦"，保留给需要只读判定的调用方。
 */
export function assertUpgradeApproval({ scope, policy = null, beforeMode = null, afterMode = null } = {}) {
  if (!upgradeApprovalRequired({ scope, policy, beforeMode, afterMode })) return;
  throw scopeError('UPGRADE_NEEDS_APPROVAL',
    '本群的订阅升级需要 Owner 批准；会在 24 小时内过期，批准后才会生效',
    { beforeMode: beforeMode ?? null, afterMode: afterMode ?? null });
}

/**
 * 作用域通道字段的写入校验：只允许有意义的组合，不接受"存了但无意义"。
 * allow_immediate 只对群、且只对 qq-immediate / qq-digest 生效；
 * upgrade_approval 只对群、只有 none / owner 两个值。
 */
export function assertScopeChannelOptions(scope, { notify = 'none', allowImmediate, upgradeApproval } = {}) {
  if (allowImmediate !== undefined && allowImmediate !== null) {
    if (scope.kind !== 'group') {
      throw scopeError('INVALID_NOTIFY', 'allow_immediate 只对群作用域生效');
    }
    if (!['qq-immediate', 'qq-digest'].includes(String(notify))) {
      throw scopeError('INVALID_NOTIFY', `allow_immediate 对 ${notify} 没有意义；只有 qq-immediate / qq-digest 可以开启`);
    }
  }
  if (upgradeApproval !== undefined && upgradeApproval !== null) {
    if (scope.kind !== 'group') {
      throw scopeError('INVALID_VALUE', 'upgrade_approval 只对群作用域生效');
    }
    if (!['none', 'owner'].includes(String(upgradeApproval))) {
      throw scopeError('INVALID_VALUE', `未知的升级审批方式：${upgradeApproval}（可用 none / owner）`);
    }
  }
}

/**
 * IANA 时区校验：空值表示"跟随宿主时区"（允许）；非法值拒绝，不静默退回宿主。
 */
export function assertTimeZone(value) {
  if (value === null || value === undefined || value === '') return null;
  const zone = String(value);
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone });
    return zone;
  } catch {
    throw scopeError('INVALID_VALUE', `未知的时区：${zone}`);
  }
}

/**
 * 订阅形态在给定作用域策略下是否仍然成立（P2 余项：策略收回后的降级判定）。
 * 只回答"能不能继续声明"，不负责写入；mixed 需要即时与汇总两半都允许。
 */
export function modeAllowedForPolicy(scope, mode, policy = null) {
  if (!mode || mode === 'silent') return true;
  if (isOwnerScope(scope)) return true;
  const notify = String(policy?.notify ?? 'none');
  if (mode === 'immediate') return policyAllowsImmediate(policy);
  if (mode === 'daily' || mode === 'weekly') return ['qq-digest', 'owner-digest'].includes(notify);
  if (mode === 'mixed') return policyAllowsImmediate(policy) && ['qq-digest', 'owner-digest'].includes(notify);
  return false;
}

/** 作用域的有效投递策略：Owner 恒为 immediate；群作用域缺省是 none（安全默认）。 */
export function resolveScopeNotify(scope, policy = null) {
  if (isOwnerScope(scope)) return 'immediate';
  const notify = String(policy?.notify ?? 'none');
  const allowed = scope.kind === 'group' ? GROUP_NOTIFY_KINDS : DIRECT_NOTIFY_KINDS;
  return allowed.includes(notify) ? notify : 'none';
}

/** 校验调用方想设置的策略（群作用域不能设 immediate）。 */
export function assertNotifyForScope(scope, notify) {
  if (!NOTIFY_KINDS.includes(notify)) throw scopeError('INVALID_NOTIFY', `未知的投递策略：${notify}`);
  if (isOwnerScope(scope)) {
    if (notify !== 'immediate') throw scopeError('INVALID_NOTIFY', 'Owner 作用域只有 immediate');
    return 'immediate';
  }
  if (resolveScopeNotify(scope, { notify }) !== notify) {
    throw scopeError('INVALID_NOTIFY', `${scope.kind === 'group' ? '群作用域' : '个人作用域'}不支持 ${notify}`);
  }
  return notify;
}

function scopeError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, status: 403, ...extra });
}

export function groupScope(groupId) {
  const id = String(groupId ?? '').trim();
  if (!isQqIdString(id)) throw scopeError('SCOPE_INVALID', `群号不合法：${id || '(空)'}`);
  return { kind: 'group', id };
}

export function personalScope(userId) {
  const id = String(userId ?? '');
  if (!isQqIdString(id)) throw scopeError('SCOPE_INVALID', '无法确认本人平台账号');
  return { kind: 'personal', id };
}

/** 接受 {kind,id} / 'owner' / 'group:123' / undefined（= Owner）。 */
export function normalizeScope(input) {
  if (input === undefined || input === null || input === '') return OWNER_SCOPE;
  if (typeof input === 'string') {
    if (input === 'owner') return OWNER_SCOPE;
    const match = /^(group|personal):(.+)$/.exec(input);
    if (match && isQqIdString(match[2])) return match[1] === 'group' ? groupScope(match[2]) : personalScope(match[2]);
    throw scopeError('SCOPE_INVALID', `未知的作用域：${input}`);
  }
  const kind = String(input.kind ?? '');
  if (kind === 'owner') return OWNER_SCOPE;
  if (kind === 'group') return groupScope(input.id);
  if (kind === 'personal') return personalScope(input.id);
  throw scopeError('SCOPE_INVALID', `未知的作用域类型：${kind || '(空)'}`);
}

export function isOwnerScope(scope) {
  return !scope || scope.kind === 'owner';
}

export function scopeLabel(scope) {
  return isOwnerScope(scope) ? 'Owner' : `${scope.kind === 'group' ? '群' : '私聊'} ${scope.id}`;
}

/** 群作用域里的归属串（写进 origin 供审计，不参与查询）。 */
export function actorForScope(scope, userId) {
  if (isOwnerScope(scope)) return 'owner';
  const uid = String(userId ?? '').trim();
  if (!isQqIdString(uid)) throw scopeError('SCOPE_INVALID', '无法确认发起人平台账号');
  if (scope.kind === 'personal') {
    if (scope.id !== uid) throw scopeError('FORBIDDEN', '只能操作本人的订阅');
    return `personal:${uid}`;
  }
  return `group:${scope.id}:${uid}`;
}

/** 生成不可猜、不冲突的订阅 id：群作用域不接受调用方指定 id（id 不是内容指纹）。 */
export function generateSubscriptionId(now = Date.now()) {
  return `sub-${Number(now).toString(36)}${randomBytes(4).toString('hex')}`;
}

function startOfLocalDay(date) {
  const day = new Date(date ?? Date.now());
  day.setHours(0, 0, 0, 0);
  return day.toISOString();
}

/**
 * 群作用域的定义约束：白名单适配器、出口白名单、不经时段窗口提高频率、间隔不低于 B 档。
 * 一律显式拒绝，不静默改参——静默降级会让人以为"群里的 60s 生效了"。
 * Owner 作用域不受这些限制（但 schema 自己的约束仍然生效）。
 *
 * 出口：默认只允许 `direct`。Owner 显式配置 `subscriptions.scope.groupNetworks`
 * （如 `["direct", "proxy-20808"]`）后，群订阅才可用这些已配置的代理档案；
 * 未列出的档案仍按原规则拒绝（不用“删除检查”来表达授权）。
 */
export function assertScopeDefinition(scope, definition, { groupNetworks = null } = {}) {
  if (isOwnerScope(scope)) return;
  const sources = definition?.sources ?? [];
  const schedule = definition?.schedule ?? {};
  const allowedNetworks = new Set(Array.isArray(groupNetworks) && groupNetworks.length
    ? groupNetworks.map(String)
    : ['direct']);
  sources.forEach((source, index) => {
    if (!GROUP_ADAPTERS.includes(source.adapter)) {
      throw scopeError('SCOPE_ADAPTER_FORBIDDEN',
        `群聊不能订阅这类源（${source.adapter}），请让 Owner 私聊建`,
        { field: `sources[${index}].adapter`, allowed: [...GROUP_ADAPTERS] });
    }
    if (!allowedNetworks.has(String(source.network ?? 'direct'))) {
      throw scopeError('SCOPE_NETWORK_FORBIDDEN',
        `群聊订阅不能用这个出口（${source.network}）；允许：${[...allowedNetworks].join(' / ')}`,
        { field: `sources[${index}].network`, allowed: [...allowedNetworks] });
    }
    if (source.intervalSec !== undefined && source.intervalSec < GROUP_MIN_INTERVAL_SEC) {
      throw scopeError('SCOPE_INTERVAL_FORBIDDEN',
        `群聊订阅的检查间隔不能低于 ${GROUP_MIN_INTERVAL_SEC} 秒`,
        { field: `sources[${index}].intervalSec`, min: GROUP_MIN_INTERVAL_SEC });
    }
  });
  if (Array.isArray(schedule.windows) && schedule.windows.length) {
    throw scopeError('SCOPE_WINDOWS_FORBIDDEN',
      '群聊订阅不支持时段窗口（窗口会把间隔压到几十秒）；需要定时段请让 Owner 私聊建',
      { field: 'schedule.windows' });
  }
  if (Number(schedule.intervalSec) < GROUP_MIN_INTERVAL_SEC) {
    throw scopeError('SCOPE_INTERVAL_FORBIDDEN',
      `群聊订阅的检查间隔不能低于 ${GROUP_MIN_INTERVAL_SEC} 秒`,
      { field: 'schedule.intervalSec', min: GROUP_MIN_INTERVAL_SEC });
  }
}

/**
 * 配额守卫：返回一个闭包，由 store.create 在 **同一个事务里** 调用。
 * 放事务里是为了让"读到还差 1 条"和"插入"之间没有并发窗口；
 * 计数直接用库里的行（重启不清零、CLI 也绕不过）。
 *
 * 三个上限的语义分开：
 *   - 每群 ≤80：资源上限（会占带宽/限频）；
 *   - 每人 ≤20：当前在这个群名下还能留几条（删除会释放）；
 *   - 每人每天 ≤20：**尝试**上限，走 scope_audit 账本，删掉也算过（否则"建了删、删了建"能无限刷）。
 * 日额度先判：否则"每人 2 条"会先挡住，日额度永远不生效。
 */
function scopeQuotaCaps(limits) {
  return {
    perScope: Math.max(1, Number(limits?.perGroup ?? limits?.perScope ?? GROUP_LIMITS.perScope) || GROUP_LIMITS.perScope),
    perActor: Math.max(1, Number(limits?.perActor ?? GROUP_LIMITS.perActor) || GROUP_LIMITS.perActor),
    perActorPerDay: Math.max(1, Number(limits?.perActorPerDay ?? GROUP_LIMITS.perActorPerDay) || GROUP_LIMITS.perActorPerDay)
  };
}

/** 恢复软删除时的容量守卫：只校验当前占用的每群/每人条数，不消耗每日“创建尝试”额度。 */
export function createScopeCapacityGuard({ store, scope, actorId, limits = null }) {
  if (isOwnerScope(scope)) return null;
  const caps = scopeQuotaCaps(limits);
  return () => {
    const used = store.countScope(scope);
    if (used >= caps.perScope) {
      throw scopeError('SCOPE_QUOTA', `本群订阅已达上限 ${caps.perScope} 条，先让 Owner 清理一条`, { limit: caps.perScope, used });
    }
    const mine = store.countScopeActor({ scope, actorId });
    if (mine >= caps.perActor) {
      throw scopeError('SCOPE_QUOTA', `你在这个群的订阅已达上限 ${caps.perActor} 条`, { limit: caps.perActor, used: mine });
    }
    return { scope: used + 1, actor: mine + 1 };
  };
}

export function createScopeQuotaGuard({ store, scope, actorId, now = () => new Date(), limits = null }) {
  if (isOwnerScope(scope)) return null;
  const caps = scopeQuotaCaps(limits);
  return () => {
    const since = startOfLocalDay(now());
    const today = store.countScopeActionsSince({ scope, actorId, action: 'create', since });
    if (today >= caps.perActorPerDay) {
      throw scopeError('SCOPE_QUOTA', `今天在本群建订阅已达上限 ${caps.perActorPerDay} 条，明天再试`, { limit: caps.perActorPerDay, used: today, window: 'day' });
    }
    const used = store.countScope(scope);
    if (used >= caps.perScope) {
      throw scopeError('SCOPE_QUOTA', `本群订阅已达上限 ${caps.perScope} 条，先让 Owner 清理一条`, { limit: caps.perScope, used });
    }
    const mine = store.countScopeActor({ scope, actorId });
    if (mine >= caps.perActor) {
      throw scopeError('SCOPE_QUOTA', `你在这个群的订阅已达上限 ${caps.perActor} 条`, { limit: caps.perActor, used: mine });
    }
    return { scope: used + 1, actor: mine + 1, actorToday: today + 1 };
  };
}

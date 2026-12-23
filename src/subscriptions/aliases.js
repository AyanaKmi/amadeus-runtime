// 订阅主体（subject）与别名（alias）。
//
// 为什么要把"主体"从订阅里拆出来：
//   - 用户嘴里说的是人或房号（示例昵称），订阅里存的是账号（bf6-player 300003…、
//     douyu:10001），两者之间缺一层映射；
//   - 别名必须按作用域隔离（同一个外号在不同群可能是不同人），而且要能持久化、可审计，
//     不能写进提示词（越用越长、跨群串号），也不能靠模型记忆。
//
// 规则（Owner 2026-11-19 定）：
//   - 群友可以加别名，先入为主：同一个作用域里同名别名只认第一个，后来的返回"已存在"；
//   - Owner 最高：Owner 可以改写已有别名指向；
//   - 完全同名（归一化后）不再入库，不做静默覆盖。

import { QQ_ID_PATTERN } from '../../shared/identity-lexical.js';

const QQ_ID_SOURCE = QQ_ID_PATTERN.source.slice(1, -1);
const QQ_SUBJECT_PATTERN = new RegExp(`^qq[:：](${QQ_ID_SOURCE})$`, 'i');
const QQ_MENTION_PATTERN = new RegExp(`\\(QQ:(${QQ_ID_SOURCE})\\)`);

export const SUBJECT_KINDS = Object.freeze(['bf6-player', 'live-room', 'member']);

export const ALIAS_LIMITS = Object.freeze({ perScope: 100, maxChars: 20, maxSubjectChars: 60 });

/** 尾缀剥除：模型可能把整句塞进来（"示例昵称的战报"），能救就救，救不了也不猜。 */
const TRAILING = ['的战报', '的直播', '的战绩', '开播了吗', '开播了', '开播', '直播', '吗', '呢', '？', '?', '。', '，', ','];

/**
 * 别名归一化：全角→半角、去前后空白、去前导 @、压空白、小写拉丁、剥常见尾缀。
 * 中文别名保持原样（不做简繁/同音转换——那会制造"看起来像"的错误匹配）。
 */
export function normalizeAlias(text) {
  let value = String(text ?? '').normalize('NFKC').trim().replace(/^[@＠]+/, '').replace(/\s+/g, ' ');
  let changed = true;
  while (changed) {
    changed = false;
    for (const suffix of TRAILING) {
      if (value.length > suffix.length && value.endsWith(suffix)) {
        value = value.slice(0, -suffix.length).trim();
        changed = true;
      }
    }
  }
  return value.toLowerCase();
}

export function aliasError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, status: 400, ...extra });
}

export function assertAlias(alias) {
  const normalized = normalizeAlias(alias);
  if (!normalized) throw aliasError('ALIAS_INVALID', '别名不能为空');
  if (normalized.length > ALIAS_LIMITS.maxChars) throw aliasError('ALIAS_INVALID', `别名最多 ${ALIAS_LIMITS.maxChars} 字`);
  return normalized;
}

/** 显式主体写法示例（编号均为合成占位）：douyu:10001 / bilibili:20002 / bf6:300003 / qq:40004。 */
export function parseSubject(input) {
  const text = String(input ?? '').trim();
  let match = /^(douyu|bilibili)[:：](\d{1,20})$/i.exec(text);
  if (match) return { kind: 'live-room', id: `${match[1].toLowerCase()}:${match[2]}` };
  match = /^(?:bf6|player)[:：](\d{6,20})$/i.exec(text);
  if (match) return { kind: 'bf6-player', id: match[1] };
  match = QQ_SUBJECT_PATTERN.exec(text);
  if (match) return { kind: 'member', id: match[1] };
  return null;
}

/** 从消息文本里认出 @昵称(QQ:xxx) 的 平台账号（message-ingress 会把 @ 补成这个形态）。 */
export function mentionQqOf(text) {
  const match = QQ_MENTION_PATTERN.exec(String(text ?? ''));
  return match ? match[1] : null;
}

export function subjectMatchesSource(subject, source = {}) {
  if (!subject || !source) return false;
  if (subject.kind === 'bf6-player') {
    return source.adapter === 'battlefield6-matches' && String(source.playerId ?? '') === String(subject.id);
  }
  if (subject.kind === 'live-room') {
    if (source.adapter !== 'live-status') return false;
    const platform = String(source.platform ?? 'bilibili').toLowerCase();
    return `${platform}:${source.roomId}` === String(subject.id);
  }
  return false;
}

/** 从订阅的源反推主体（列表里显示别名、避免重复建订阅时用）。 */
export function subjectFromSource(source = {}) {
  if (source.adapter === 'battlefield6-matches' && source.playerId) return { kind: 'bf6-player', id: String(source.playerId) };
  if (source.adapter === 'live-status' && source.roomId !== undefined) {
    return { kind: 'live-room', id: `${String(source.platform ?? 'bilibili').toLowerCase()}:${source.roomId}` };
  }
  return null;
}

export function subjectLabel(subject) {
  if (!subject) return '未知主体';
  if (subject.kind === 'bf6-player') return `BF6 玩家 ${subject.id}`;
  if (subject.kind === 'live-room') {
    const [platform, roomId] = String(subject.id).split(':');
    return `${platform === 'douyu' ? '斗鱼' : 'B站'} 房间 ${roomId}`;
  }
  if (subject.kind === 'member') return `平台账号 ${subject.id}`;
  return `${subject.kind}:${subject.id}`;
}

// 通用会话键（chatKey）解析与构造：QQ 与连接级平台（企业微信、微信桥接）共用一套形状。
//
// 形状（方案 A′，已在企微落地，微信复用）：
//   QQ：            private:<QQ号> / group:<群号>          —— 第二段纯数字（5–20 位，无前导零）
//   连接级平台：    private:<连接前缀>_<encoded 外部 ID>   —— 第二段以字母开头，永不含冒号
//
// 词法规则唯一来源是 shared/identity-lexical.js；本模块只做身份层 re-export 与
// 便捷谓词（合法 QQ / 连接 / 任意合法 ChatKey），不判断权限、不查库、不决定订阅作用域。
//
// 两条硬约束：
//   1. 第二段永不含冒号：parseChatKey 与既有调用点拿到完整标识，不会被截断；
//   2. 两个命名空间结构上不重叠：数字 vs 字母开头，不会把连接级会话误判成 QQ 私聊。

import {
  CHAT_KINDS,
  CHAT_SHAPES,
  parseChatKey,
  makeChatKey,
  isConnTag,
} from '../../shared/identity-lexical.js';

export { CHAT_KINDS, CHAT_SHAPES, parseChatKey, makeChatKey, isConnTag };

/** 连接前缀 → 连接级会话键（单聊/群聊都适用；群聊留给支持群的平台）。 */
export function makeConnectionChatKey({ kind = 'private', connTag, externalId } = {}) {
  return makeChatKey({ kind, externalId, connTag });
}

export function isQqChatKey(chatKey) {
  return parseChatKey(chatKey).shape === 'qq';
}

export function isConnectionChatKey(chatKey) {
  return parseChatKey(chatKey).shape === 'connection';
}

/**
 * 是否是本仓库认识的会话键（QQ 数字键或连接级平台键）。
 * 各域的作用域校验应统一用这一个判定，不再各写一条正则。
 */
export function isValidChatKey(chatKey) {
  return parseChatKey(chatKey).ok === true;
}

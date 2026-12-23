import { resolveOwner } from '../identity/owner-policy.js';
import { parseChatKey } from '../identity/chat-key.js';
import { isQqIdString } from '../../shared/identity-lexical.js';

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isQqIdList = value => Array.isArray(value) && value.every(isQqIdString);
const readPrivateList = (root, names) => {
  if (root === undefined) return [];
  if (!isPlainObject(root)) return null;
  for (const name of names) {
    if (Object.hasOwn(root, name) && root[name] !== undefined) return root[name];
  }
  return [];
};

// Only the trusted QQ ingress may attest the platform, chat kind and canonical
// ChatKey. Never synthesize a key from the claimed sender, and fail closed on
// malformed actors/configuration instead of coercing values.
export function createQueryPolicy(cfg, actor) {
  const config = isPlainObject(cfg) ? cfg : {};
  const { platform, kind, chatKey, chatId, senderId } = isPlainObject(actor) ? actor : {};
  const key = parseChatKey(chatKey);
  const subject = platform === 'example' && kind === 'private' && key.ok && key.shape === 'qq'
    && key.kind === 'private' && key.externalId === chatId
    && chatId === senderId && isQqIdString(senderId);
  const ownerId = resolveOwner(config);
  const senderQQ = subject ? senderId : '';
  const allow = readPrivateList(config.allow, ['private', 'privates']);
  const deny = readPrivateList(config.deny, ['private', 'privates']);
  const allowValid = isQqIdList(allow);
  const denyValid = isQqIdList(deny);
  const isOwner = subject && isQqIdString(ownerId) && senderQQ === ownerId;
  const canQuery = subject && isQqIdString(ownerId) && allowValid && denyValid
    && !deny.includes(senderQQ)
    && (allow.length ? allow.includes(senderQQ) : config.allowAllWhenEmpty === true);
  return { senderQQ, isOwner, canQuery,
    canReadTask: task => canQuery && (isOwner || task?.requesterQQ === senderQQ) };
}

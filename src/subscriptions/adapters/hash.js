import { createHash } from 'node:crypto';

/** 块级内容 hash 的唯一实现：sha1(parts joined by NUL)。 */
export function blockHash(parts) {
  return createHash('sha1').update(parts.join('\u0000')).digest('hex');
}

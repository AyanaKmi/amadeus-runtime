// Profile 内容哈希：纯函数，只负责稳定序列化与 SHA-256。
// 历史契约：调用方（resolve/merge.js）以固定字段插入顺序构造 payload，旧实现使用
// JSON.stringify(payload)，键序敏感。T06-B 曾切到 canonical-json/v1，但该切换会改变所有历史
// profileContentHash、session.promptAssembly.profile.contentHash 与 prompt snapshot payload/content_hash，
// 并对持久化文本中合法的孤立 surrogate 抛错；在版本化迁移与历史快照扫描完成前保留字节等价旧序列化。
// 本函数不是 canonical-json/v1 的第二个实现：它仅冻结 Profile 历史观测哈希契约；
// 证据与迁移依赖见 output/t06-b-r/b-canonical/CANONICAL-CONSUMERS.md。
import { createHash } from 'node:crypto';

export function profileContentHash(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

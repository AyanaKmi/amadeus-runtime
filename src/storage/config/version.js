// Config 内容版本（与 JSON 后端的 `sha256-v1-<sha256(text)>` 完全一致）。
//
// `productionVersion` 是“格式化后的配置文本”的内容身份，既有语义是：
//   内容身份可比较，但不是单调历史（managed-config / owner-write 用它锁内容）。
// SQLite 后端沿用同一算法，因此同一个配置在 JSON 与 SQLite 下得到同一个版本值，
// 也保证 `--export` 出的 config.json 能被旧读取入口算出相同版本。

import { createHash } from 'node:crypto';

export const CONFIG_VERSION_SCHEME = 'sha256-v1';

export function configFingerprint(text) {
  return `${CONFIG_VERSION_SCHEME}-${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

export function isConfigVersion(value) {
  return typeof value === 'string' && new RegExp(`^${CONFIG_VERSION_SCHEME}-[a-f0-9]{64}$`).test(value);
}

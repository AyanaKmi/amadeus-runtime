// Config 敏感字段识别、脱敏与历史摘要（S3b-C）。
//
// 边界（见 internal security review notes）：
// - 现有实现的凭据就是 config.json 里的明文字段（`api.apiKey`、`server.token`、
//   `messagingProvider.accessToken`、`taskBridge.token`、`dshProviderKeys.*`、
//   `webSearch.providers[].apiKey` …），没有任何落盘加密。本轮**不引入自制加密**，
//   `config_current.effective_json` 仍保存完整可运行配置（与 config.json 同级暴露）。
// - 历史 Revision **不复制明文**：保存去掉敏感叶子后的结构，并在 `secrets_json`
//   记录“哪些路径曾是敏感字段、当时是否有值、变更摘要”。摘要用每库随机 salt +
//   sha256，只用于判断“这次改没改”，不能反推出原值。
// - 因此历史 Revision 是**审计/对比用**，不能作为完整可回退配置；导出与恢复必须
//   显式区分（`full` vs `redacted`）。

import { createHash, randomBytes } from 'node:crypto';
import { isConfigSecretKeyName, isSecretContainerKey } from '../../../shared/redaction.js';

// 与 HTTP 脱敏层（logical:private-channels/http-handler）共用 shared/redaction.js 词表；
// `xxxFrom` 是来源标识而不是密钥本身，`hasXxx` 是派生布尔，二者都不算敏感叶子。
export const isSecretKeyName = isConfigSecretKeyName;

/**
 * 收集敏感叶子路径（`a.b[0].apiKey` 形式，不含下标歧义时用点号）。
 * 只返回路径，不返回任何值。
 */
export function collectSecretPaths(config) {
  const paths = [];
  const walk = (node, prefix) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${prefix}[${index}]`));
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (isSecretContainerKey(key) && value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [inner, innerValue] of Object.entries(value)) {
          if (innerValue === undefined) continue;
          paths.push(`${path}.${inner}`);
        }
        continue;
      }
      if (value && typeof value === 'object') { walk(value, path); continue; }
      if (isSecretKeyName(key)) paths.push(path);
    }
  };
  walk(config, '');
  return paths.sort();
}

function readPath(config, path) {
  const tokens = path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let node = config;
  for (const token of tokens) {
    if (!node || typeof node !== 'object') return undefined;
    node = node[token];
  }
  return node;
}

function deletePath(config, path) {
  const tokens = path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let node = config;
  for (let i = 0; i < tokens.length - 1; i++) {
    if (!node || typeof node !== 'object') return;
    node = node[tokens[i]];
  }
  if (node && typeof node === 'object') delete node[tokens[tokens.length - 1]];
}

export function newSecretSalt() {
  return randomBytes(16).toString('hex');
}

export function secretDigest(salt, path, value) {
  return createHash('sha256').update(`${salt}|${path}|${String(value ?? '')}`).digest('hex');
}

/**
 * 生成历史 Revision 的脱敏配置 + 敏感摘要。
 * `effective` 是完整配置（含明文），返回值里的 `redacted` 才能落库到 revisions。
 */
export function redactConfigForRevision(effective, salt) {
  const redacted = JSON.parse(JSON.stringify(effective ?? {}));
  const entries = [];
  for (const path of collectSecretPaths(effective)) {
    const value = readPath(effective, path);
    const present = value !== undefined && value !== null && String(value).trim() !== '';
    entries.push({ path, present, digest: present ? secretDigest(salt, path, value) : null });
    deletePath(redacted, path);
  }
  const byPath = Object.fromEntries(entries.map(entry => [entry.path, entry]));
  return {
    redacted,
    secrets: {
      policy: 'redacted-v1',
      // 集合摘要：只看“哪些路径有值”，不泄露任何值，也不能当凭据用。
      setDigest: createHash('sha256').update(entries.map(entry => `${entry.path}:${entry.present ? 1 : 0}`).join('\n')).digest('hex'),
      entries: byPath,
    },
  };
}

/** 配置内容摘要（历史 Revision 的去重/追溯辅助，不含明文）。 */
export function configDigest(config) {
  return createHash('sha256').update(JSON.stringify(config ?? {})).digest('hex');
}

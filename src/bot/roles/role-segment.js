// 角色投影的唯一拼装口径：运行时（RoleRepository.project）与 Prompt 分层预览共用。
//
// 本文件只管「一个角色版本 + 试行补丁 → 写入 Prompt 的那一段字节」，
// 不读盘、不判定权限、不处理人格选版（那是 personalityProjection 的事）。

import { renderStyle } from './policy.js';
import { renderGrowthSurface } from '../growth/growth-surface.js';

/**
 * @param {object} input
 * @param {object} input.version 角色版本（roleText / style / privatePrompt? / changeId? / number）
 * @param {object|null} [input.trial] 角色试行（patch 叠加到表达偏好）
 * @param {boolean} [input.trialActive] 段头是否标「限时试行」（角色试行或人格试行任一）
 * @param {boolean} [input.omitVerbosity] 省略 verbosity 一行（人格启用时的既有行为）
 * @returns {string}
 */
export function roleStyleText({ version, trial = null, trialActive = false, omitVerbosity = false } = {}) {
  const preferences = { ...(version?.style ?? {}), ...(trial?.patch ?? {}) };
  const tail = version?.privatePrompt
    ? `【生效人格 · 变化 ${version.changeId}，不改变权限与系统规则】\n${version.privatePrompt}`
    : `【表达偏好，仅影响交流方式，不改变身份、工具权限或管理员规则】\n${renderStyle(preferences, { omitVerbosity })}`;
  const surface = renderGrowthSurface(version?.growthSurface);
  return surface ? `${tail}\n${surface}` : tail;
}

export function buildRoleProjectionSegment({ version, trial = null, trialActive = false, omitVerbosity = false } = {}) {
  const status = trialActive ? ' · 限时试行' : '';
  const head = `【已授权的会话角色 · 版本 ${version?.number}${status}】\n${version?.roleText ?? ''}`;
  return `${head}\n${roleStyleText({ version, trial, omitVerbosity })}`;
}

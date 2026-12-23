// L2 文本证据读口：review / role / observation 共用同一套授权与指纹检查。
// 只从成长状态构建当前可读证据；材料删除、撤权、保留期和来源变化都会在
// materialAllowed 或 fingerprint 上体现，不静默跳过。
// ADR-0003：review / observation / roles 共用的只读回放证据；
// 不写业务状态，不替代各域的采纳或授权判定。
import { buildEvidence, subjectsAllowed } from './evidence.js';

export const REPLAY_DEFAULT_HOURS = 168;
export const REPLAY_MAX_HOURS = 720;

export function replayWindow({ from, to, hours = REPLAY_DEFAULT_HOURS, now = Date.now() } = {}) {
  const end = Number.isFinite(Number(to)) ? Number(to) : now;
  const span = Math.min(REPLAY_MAX_HOURS, Math.max(1, Number(hours) || REPLAY_DEFAULT_HOURS));
  const start = Number.isFinite(Number(from)) ? Number(from) : end - span * 3600000;
  if (!(start < end)) throw Object.assign(Error('重放时间窗无效'), { status: 400, code: 'REPLAY_WINDOW_INVALID' });
  return { from: start, to: end };
}

export function replayCandidates(state, { chatKey, kind = 'review', from, to, materialAllowed = () => true } = {}) {
  const snapshot = buildEvidence(state, { chatKey, kind, from, to, materialAllowed });
  return {
    chatKey, from, to, fingerprint: snapshot.fingerprint,
    items: snapshot.items.map(item => ({
      ref: item.ref, type: item.type, subjectId: item.subjectId ?? null,
      time: item.time ?? null, text: item.text ?? '', chars: String(item.text ?? '').length
    }))
  };
}

export function replaySnapshot(state, { chatKey, kind = 'review', from, to, refs, fingerprint, materialAllowed = () => true } = {}) {
  const chosen = Array.isArray(refs) ? [...new Set(refs.map(String))] : [];
  if (!chosen.length || chosen.length > 20) throw Object.assign(Error('请选择 1–20 条材料'), { status: 400, code: 'INVALID_MATERIAL_SELECTION' });
  const snapshot = buildEvidence(state, { chatKey, kind, from, to, materialAllowed });
  if (fingerprint && snapshot.fingerprint !== fingerprint) {
    throw Object.assign(Error('证据在读取后发生变化，请重新读取材料'), { status: 409, code: 'REPLAY_EVIDENCE_CHANGED' });
  }
  const set = new Set(chosen);
  const items = snapshot.items.filter(item => set.has(item.ref));
  if (items.length !== set.size) throw Object.assign(Error('部分材料不存在或不可读'), { status: 404, code: 'REPLAY_EVIDENCE_UNAVAILABLE' });
  const manifest = { ...snapshot.manifest, entries: snapshot.manifest.entries.filter(entry => set.has(entry.ref)) };
  if (!subjectsAllowed(state, manifest, materialAllowed)) {
    throw Object.assign(Error('材料授权已撤销'), { status: 403, code: 'REPLAY_EVIDENCE_REVOKED' });
  }
  return { ...snapshot, manifest, items };
}

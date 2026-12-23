// 凭据写入审计：只记“谁、哪个凭据、什么动作、结果、revision”。
// 禁止值、前缀、哈希、长度、剪贴板与完整配置；不依赖自由文本日志。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_BYTES = 4 * 1024 * 1024;
const KEEP = 5;

export function credentialAuditRecord(input, now = Date.now) {
  const reason = typeof input?.reasonCode === 'string' && /^[A-Z0-9_]{1,80}$/.test(input.reasonCode)
    ? input.reasonCode : null;
  return {
    ts: new Date(now()).toISOString(),
    requestId: randomUUID(),
    actor: { kind: 'owner' },
    credentialId: String(input?.credentialId || '').slice(0, 120),
    instanceId: input?.instanceId ? String(input.instanceId).slice(0, 120) : null,
    action: input?.action === 'clear' ? 'clear' : 'set',
    result: ['COMMITTED', 'REJECTED', 'UNKNOWN'].includes(input?.result) ? input.result : 'UNKNOWN',
    reasonCode: reason,
    revisionBefore: input?.revisionBefore ? String(input.revisionBefore).slice(0, 120) : null,
    revisionAfter: input?.revisionAfter ? String(input.revisionAfter).slice(0, 120) : null,
    surface: String(input?.surface || 'external-calls').slice(0, 60)
  };
}

function rotate(file, keep) {
  if (!fs.existsSync(file)) return;
  let bytes = 0;
  try { bytes = fs.statSync(file).size; } catch { return; }
  if (bytes <= MAX_BYTES) return;
  for (let index = keep; index >= 1; index -= 1) {
    const to = `${file}.${index}`;
    const from = index === 1 ? file : `${file}.${index - 1}`;
    try { fs.rmSync(to, { force: true }); } catch { /* keep best effort */ }
    try { if (fs.existsSync(from)) fs.renameSync(from, to); } catch { /* keep best effort */ }
  }
}

// 追加失败返回 false；调用方必须把“审计未写入”显性化，不能宣称可追溯。
export function appendCredentialAudit(input, { dir, now = Date.now, keep = KEEP } = {}) {
  try {
    if (!dir) return false;
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'audit.jsonl');
    rotate(file, keep);
    fs.appendFileSync(file, JSON.stringify(credentialAuditRecord(input, now)) + '\n', { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch { return false; }
}

// Session 生命周期错误类型。
// 来源类型：公开独立实现（仅依赖 Error；不依赖私有仓库或环境）。
export class SessionError extends Error {
  constructor(code = 'SESSION_INVALID_ARGUMENT', details = {}) {
    const clean = details && typeof details === 'object' ? details : {};
    const { field = null, sessionId = null, runId = null } = clean;
    super(field ? `${code}:${field}` : code);
    this.name = 'SessionError';
    this.code = code;
    if (field !== null) this.field = field;
    if (sessionId !== null) this.sessionId = sessionId;
    if (runId !== null) this.runId = runId;
  }

  toJSON() {
    const out = { name: this.name, code: this.code };
    if (this.field !== undefined) out.field = this.field;
    if (this.sessionId !== undefined) out.sessionId = this.sessionId;
    if (this.runId !== undefined) out.runId = this.runId;
    return out;
  }
}

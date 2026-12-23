// Isolated TA-01 Phase 03-D MCP client adapter prototype (labs/mcp only).
// Official SDK v2 (@modelcontextprotocol/client 2.5.0) + stdio transport.
// No production files, registries, config, or startup paths are modified.
import crypto from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import {
  resolveToolExecutionPolicy,
  CONSERVATIVE_TOOL_POLICY
} from '../../../src/bot/chat/tool-execution-policy.js';

export const SERVER_ID_RE = /^[a-z0-9_-]{1,16}$/;
export const TOOL_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const REMOTE_TOOL_NAME_RE = /^[a-zA-Z0-9_.-]{1,48}$/;
export const MAX_DESCRIPTION_CHARS = 300;
export const DEFAULT_MAX_RESULT_CHARS = 8000;

const SCHEMA_ALLOWED_KEYS = new Set([
  'type', 'description', 'title', 'properties', 'required', 'additionalProperties',
  'items', 'enum', 'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'default'
]);
const SCHEMA_UNSUPPORTED_KEYS = new Set([
  '$ref', '$defs', 'definitions', 'oneOf', 'anyOf', 'allOf', 'not', 'if', 'then', 'else',
  'dependentSchemas', 'dependentRequired', 'patternProperties', 'propertyNames',
  'unevaluatedProperties', 'unevaluatedItems', 'prefixItems', 'contains', 'contentSchema'
]);

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function namespaceToolName(serverId, toolName) {
  if (typeof serverId !== 'string' || !SERVER_ID_RE.test(serverId)) throw new Error('INVALID_SERVER_ID');
  if (typeof toolName !== 'string' || !REMOTE_TOOL_NAME_RE.test(toolName)) throw new Error('INVALID_TOOL_NAME');
  const id = `mcp__${serverId}__${toolName.replaceAll('.', '_')}`;
  if (!TOOL_ID_RE.test(id)) throw new Error('NAMESPACED_ID_TOO_LONG_OR_INVALID');
  return id;
}

export function sanitizeDescription(text, max = MAX_DESCRIPTION_CHARS) {
  const clean = String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, Math.max(1, max - 3))}...` : clean;
}

function shortSummary(description, max = 80) {
  const clean = sanitizeDescription(description);
  const first = clean.split(/(?<=[。.!?])\s*/)[0] || clean;
  return first.length > max ? `${first.slice(0, max - 3)}...` : first;
}

export function validateAndSanitizeSchema(schema, depth = 0, pathLabel = 'inputSchema') {
  if (depth > 8) throw new Error(`SCHEMA_TOO_DEEP:${pathLabel}`);
  if (!isPlainObject(schema)) throw new Error(`SCHEMA_NOT_OBJECT:${pathLabel}`);
  for (const key of Object.keys(schema)) {
    if (key === '$schema' && depth === 0 && typeof schema[key] === 'string') continue;
    if (SCHEMA_UNSUPPORTED_KEYS.has(key)) throw new Error(`SCHEMA_UNSUPPORTED_KEYWORD:${key}`);
    if (!SCHEMA_ALLOWED_KEYS.has(key)) throw new Error(`SCHEMA_UNKNOWN_KEYWORD:${key}`);
  }
  if (pathLabel === 'inputSchema' && schema.type !== 'object') throw new Error('SCHEMA_ROOT_NOT_OBJECT');
  const out = {};
  if (typeof schema.type !== 'string') throw new Error(`SCHEMA_MISSING_TYPE:${pathLabel}`);
  if (!['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'].includes(schema.type)) {
    throw new Error(`SCHEMA_TYPE_UNSUPPORTED:${schema.type}`);
  }
  out.type = schema.type;
  for (const key of ['title', 'description']) {
    if (typeof schema[key] === 'string') out[key] = sanitizeDescription(schema[key], 300);
  }
  if (schema.default !== undefined && ['string', 'number', 'boolean', 'null'].includes(typeof schema.default)) {
    out.default = schema.default;
  }
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0 || schema.enum.length > 64
      || schema.enum.some(v => !['string', 'number', 'boolean'].includes(typeof v))) {
      throw new Error(`SCHEMA_ENUM_INVALID:${pathLabel}`);
    }
    out.enum = [...schema.enum];
  }
  for (const key of ['minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems']) {
    if (schema[key] !== undefined) {
      if (typeof schema[key] !== 'number' || !Number.isFinite(schema[key])) throw new Error(`SCHEMA_RANGE_INVALID:${key}`);
      out[key] = schema[key];
    }
  }
  if (schema.type === 'object') {
    const properties = schema.properties === undefined ? {} : schema.properties;
    if (!isPlainObject(properties)) throw new Error(`SCHEMA_PROPERTIES_INVALID:${pathLabel}`);
    out.properties = {};
    for (const [name, child] of Object.entries(properties)) {
      if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(name)) throw new Error(`SCHEMA_PROPERTY_NAME_INVALID:${name}`);
      out.properties[name] = validateAndSanitizeSchema(child, depth + 1, `${pathLabel}.properties.${name}`);
    }
    if (schema.required !== undefined) {
      if (!Array.isArray(schema.required) || schema.required.some(r => typeof r !== 'string' || !(r in out.properties))) {
        throw new Error(`SCHEMA_REQUIRED_INVALID:${pathLabel}`);
      }
      out.required = [...new Set(schema.required)];
    }
    if (schema.additionalProperties !== undefined) {
      if (typeof schema.additionalProperties === 'boolean') out.additionalProperties = schema.additionalProperties;
      else if (isPlainObject(schema.additionalProperties)) {
        out.additionalProperties = validateAndSanitizeSchema(schema.additionalProperties, depth + 1, `${pathLabel}.additionalProperties`);
      } else throw new Error(`SCHEMA_ADDITIONAL_PROPERTIES_INVALID:${pathLabel}`);
    }
  }
  if (schema.type === 'array') {
    if (schema.items !== undefined) {
      if (!isPlainObject(schema.items)) throw new Error(`SCHEMA_ITEMS_INVALID:${pathLabel}`);
      out.items = validateAndSanitizeSchema(schema.items, depth + 1, `${pathLabel}.items`);
    }
  }
  return out;
}

export function toolFingerprint(tools) {
  const normalized = [...tools]
    .map(t => ({ id: t.id, description: t.description, parameters: t.parameters }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

export function toolExecutionPolicy(def, explicitId) {
  return resolveToolExecutionPolicy(def, explicitId ? { id: explicitId } : {});
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export async function waitForPidExit(pid, timeoutMs = 2000) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return !isPidAlive(pid);
}

function cleanDiagnostic(error, cwd) {
  let text = String(error?.message ?? error ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (cwd) {
    const escaped = cwd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(escaped, 'gi'), '<cwd>');
  }
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

function classifyError(error, { timedOut, callerAborted, pid }) {
  if (timedOut) return 'mcp-timeout';
  if (callerAborted) return 'mcp-cancelled';
  if (pid && !isPidAlive(pid)) return 'mcp-server-exited';
  const code = error?.code;
  const name = String(error?.name ?? '');
  const message = String(error?.message ?? error ?? '');
  if (code === 'RequestTimeout' || /timed out|timeout/i.test(message)) return 'mcp-timeout';
  if (/AbortError/i.test(name) || /\babort/i.test(message)) return 'mcp-cancelled';
  if (code === -32602 || code === 'INVALID_PARAMS' || /Input validation error|Invalid params/i.test(message)) {
    return 'mcp-invalid-arguments';
  }
  if (/Connection closed|not connected|EPIPE|closed|Connection reset/i.test(message)) return 'mcp-server-exited';
  return 'mcp-protocol-error';
}

export class McpSandboxAdapter {
  constructor(config = {}) {
    if (typeof config.serverId !== 'string' || !SERVER_ID_RE.test(config.serverId)) {
      throw new Error('INVALID_SERVER_ID');
    }
    if (!Array.isArray(config.allowlist)) throw new Error('ALLOWLIST_REQUIRED');
    this.serverId = config.serverId;
    this.config = {
      mode: 'legacy',
      connectTimeoutMs: 15000,
      callTimeoutMs: 5000,
      maxResultChars: DEFAULT_MAX_RESULT_CHARS,
      maxBufferBytes: 1024 * 1024,
      allowlist: [],
      ...config
    };
    this.allowlist = new Set(this.config.allowlist);
    this.registry = config.registry instanceof Map ? config.registry : new Map();
    this.client = null;
    this.transport = null;
    this.pid = null;
    this.stderr = '';
    this.stopped = false;
    this.lastStop = null;
    this.definitions = [];
    this.byRemoteName = new Map();
    this.ownedIds = new Set();
    this.fingerprint = null;
    this.lastDiff = null;
    this.rejected = [];
    this.connectInfo = null;
  }

  quietLog() { return { debug() {}, info() {}, warn() {}, error() {} }; }

  async connect() {
    if (this.stopped) throw new Error('ADAPTER_STOPPED');
    if (this.client) return this.connectInfo;
    const env = { ...getDefaultEnvironment(), ...(this.config.env || {}) };
    const transport = new StdioClientTransport({
      command: this.config.command || process.execPath,
      args: this.config.args || [],
      cwd: this.config.cwd,
      env,
      stderr: 'pipe',
      maxBufferSize: this.config.maxBufferBytes
    });
    this.transport = transport;
    this.stderr = '';
    transport.stderr?.on('data', chunk => {
      this.stderr = `${this.stderr}${chunk.toString('utf8')}`;
      if (this.stderr.length > 4000) this.stderr = this.stderr.slice(-4000);
    });
    const mode = this.config.mode ?? 'legacy';
    const options = {};
    if (mode !== 'legacy') options.versionNegotiation = { mode };
    const client = new Client(
      { name: 'amadeus-phase03d-mcp-lab', version: '0.1.0' },
      options
    );
    this.client = client;
    const t0 = performance.now();
    // L2 migration adaptation: remember the child pid as soon as spawn
    // reports it. On connect timeout the SDK may already have cleared
    // transport._process by the time connect() rejects, so transport.pid is
    // null in catch even though the child is still alive.
    let spawnedPid = transport.pid ?? null;
    const pidWatcher = setInterval(() => {
      if (!spawnedPid) spawnedPid = transport.pid ?? null;
    }, 10);
    try {
      await client.connect(transport, { timeout: this.config.connectTimeoutMs });
      clearInterval(pidWatcher);
    } catch (error) {
      clearInterval(pidWatcher);
      const pid = spawnedPid ?? transport.pid ?? null;
      const pidBeforeClose = pid;
      let closeError = null;
      try { await client.close(); } catch (closeFailure) { closeError = String(closeFailure?.message ?? closeFailure); }
      const aliveAfterClose = pid ? isPidAlive(pid) : false;
      let killed = false;
      if (pid && aliveAfterClose) {
        killed = await this.forceKill(pid);
      }
      this.lastConnectFailure = { pidBeforeClose, aliveAfterClose, killed, closeError, stillAlive: pid ? isPidAlive(pid) : false };
      this.client = null;
      this.transport = null;
      this.pid = null;
      throw error;
    }
    this.pid = transport.pid ?? null;
    this.connectInfo = {
      pid: this.pid,
      mode,
      protocolVersion: client.getNegotiatedProtocolVersion() ?? null,
      protocolEra: client.getProtocolEra() ?? null,
      serverInfo: client.getServerVersion() ?? null,
      capabilities: client.getServerCapabilities() ?? null,
      instructions: client.getInstructions() ?? null,
      connectMs: Number((performance.now() - t0).toFixed(2))
    };
    return this.connectInfo;
  }

  async rawListTools(timeoutMs = this.config.callTimeoutMs) {
    if (!this.client) throw new Error('NOT_CONNECTED');
    const t0 = performance.now();
    const listed = await this.client.listTools(undefined, { cacheMode: 'refresh', timeout: timeoutMs });
    return { tools: listed.tools || [], listMs: Number((performance.now() - t0).toFixed(2)) };
  }

  async refresh() {
    if (!this.client) throw new Error('NOT_CONNECTED');
    const { tools: rawTools, listMs } = await this.rawListTools();
    const candidates = [];
    const rejected = [];
    const filteredOut = [];
    for (const raw of rawTools) {
      const name = typeof raw?.name === 'string' ? raw.name : String(raw?.name ?? '');
      if (!this.allowlist.has(name)) {
        filteredOut.push(sanitizeDescription(name, 64));
        continue;
      }
      let id;
      try {
        id = namespaceToolName(this.serverId, name);
      } catch (error) {
        rejected.push({ remoteName: sanitizeDescription(name, 64), reason: error.message });
        continue;
      }
      let parameters;
      try {
        parameters = validateAndSanitizeSchema(raw.inputSchema);
      } catch (error) {
        rejected.push({ remoteName: sanitizeDescription(name, 64), reason: error.message });
        continue;
      }
      const description = sanitizeDescription(raw.description);
      candidates.push({
        id, remoteName: name, name: shortSummary(raw.description) || name,
        description, summary: shortSummary(raw.description), parameters,
        inputSchema: parameters,
        tier: 'optional', category: 'system', skillId: null,
        remoteAnnotations: isPlainObject(raw.annotations) ? Object.freeze({ ...raw.annotations }) : null
      });
    }

    // Fail-closed duplicate handling: reject every colliding remote name / local id.
    const remoteCounts = new Map();
    const localCounts = new Map();
    for (const c of candidates) {
      const nk = c.remoteName.toLowerCase();
      remoteCounts.set(nk, (remoteCounts.get(nk) || 0) + 1);
      localCounts.set(c.id, (localCounts.get(c.id) || 0) + 1);
    }
    const unique = [];
    for (const c of candidates) {
      if (remoteCounts.get(c.remoteName.toLowerCase()) > 1) {
        rejected.push({ remoteName: sanitizeDescription(c.remoteName, 64), reason: 'duplicate-remote-name' });
        continue;
      }
      if (localCounts.get(c.id) > 1) {
        rejected.push({ remoteName: sanitizeDescription(c.remoteName, 64), reason: 'local-id-collision' });
        continue;
      }
      unique.push(c);
    }

    // Reconcile owned registry entries.
    const nextById = new Map(unique.map(c => [c.id, c]));
    for (const ownedId of [...this.ownedIds]) {
      if (!nextById.has(ownedId)) {
        this.registry.delete(ownedId);
        this.ownedIds.delete(ownedId);
      }
    }
    const active = [];
    for (const def of unique) {
      const existing = this.registry.get(def.id);
      if (existing !== undefined && !this.ownedIds.has(def.id)) {
        rejected.push({ remoteName: sanitizeDescription(def.remoteName, 64), reason: 'registry-id-collision' });
        continue;
      }
      const frozen = Object.freeze({ ...def });
      this.registry.set(frozen.id, frozen);
      this.ownedIds.add(frozen.id);
      active.push(frozen);
    }
    active.sort((a, b) => a.id.localeCompare(b.id));

    const previous = new Map(this.definitions.map(d => [d.id, d]));
    const nextMap = new Map(active.map(d => [d.id, d]));
    const diff = {
      initial: this.fingerprint === null,
      added: active.filter(d => !previous.has(d.id)).map(d => d.id),
      removed: this.definitions.filter(d => !nextMap.has(d.id)).map(d => d.id),
      changed: active.filter(d => previous.has(d.id)
        && toolFingerprint([previous.get(d.id)]) !== toolFingerprint([d])).map(d => d.id)
    };
    this.definitions = active;
    this.byRemoteName = new Map(active.map(d => [d.remoteName, d]));
    this.fingerprint = toolFingerprint(active);
    this.lastDiff = diff;
    this.rejected = rejected;
    return {
      toolCount: active.length,
      rawToolCount: rawTools.length,
      filteredOut: filteredOut.length,
      listMs,
      fingerprint: this.fingerprint,
      diff,
      rejected,
      definitions: active,
      schemaChars: active.reduce((sum, d) => sum + JSON.stringify({
        name: d.id, description: d.description, parameters: d.parameters
      }).length, 0),
      indexLines: active.map(d => `- ${d.id}: ${d.summary}`),
      lastRejected: filteredOut
    };
  }

  async call(remoteName, args = {}, options = {}) {
    const started = performance.now();
    const baseResult = extra => ({
      ok: false,
      isError: true,
      code: 'mcp-error',
      remoteName: String(remoteName ?? ''),
      ms: Number((performance.now() - started).toFixed(2)),
      ...extra
    });
    if (this.stopped) return baseResult({ code: 'mcp-server-unavailable', detail: 'stopped' });
    if (!this.client) return baseResult({ code: 'mcp-server-unavailable', detail: 'not-connected' });
    if (!this.allowlist.has(remoteName)) {
      return baseResult({ code: 'mcp-tool-not-allowed', detail: 'not-in-allowlist' });
    }
    const def = this.byRemoteName.get(remoteName);
    if (!def) return baseResult({ code: 'mcp-tool-not-found', detail: 'not-registered' });
    if (this.pid && !isPidAlive(this.pid)) {
      return baseResult({ code: 'mcp-server-exited', detail: 'process-not-alive' });
    }
    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : this.config.callTimeoutMs;
    const maxResultChars = Number.isFinite(options.maxResultChars)
      ? options.maxResultChars : this.config.maxResultChars;
    const callerSignal = options.signal;
    if (callerSignal?.aborted) {
      return baseResult({ code: 'mcp-cancelled', detail: 'signal-already-aborted' });
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('mcp-timeout'));
    }, Math.max(1, timeoutMs));
    const signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal;
    try {
      const result = await this.client.callTool(
        { name: remoteName, arguments: args ?? {} },
        { signal }
      );
      const ms = Number((performance.now() - started).toFixed(2));
      const blocks = Array.isArray(result.content) ? result.content : [];
      for (const block of blocks) {
        if (block?.type !== 'text') {
          return baseResult({
            code: 'mcp-result-unsupported',
            detail: `unsupported-content:${sanitizeDescription(block?.type ?? 'unknown', 32)}`,
            ms
          });
        }
      }
      const text = blocks.map(block => String(block.text ?? '')).join('\n');
      if (result.isError) {
        return {
          ok: false,
          isError: true,
          code: 'mcp-tool-error',
          remoteName,
          text: text.length > maxResultChars ? text.slice(0, maxResultChars) : text,
          truncated: text.length > maxResultChars,
          chars: text.length,
          ms
        };
      }
      if (text.length > maxResultChars) {
        return baseResult({
          code: 'mcp-result-too-large',
          detail: `chars=${text.length},limit=${maxResultChars}`,
          chars: text.length,
          ms
        });
      }
      const hasStructured = result.structuredContent !== undefined;
      return {
        ok: true,
        isError: false,
        code: null,
        remoteName,
        text,
        chars: text.length,
        hasStructuredContent: hasStructured,
        ms
      };
    } catch (error) {
      const ms = Number((performance.now() - started).toFixed(2));
      const callerAborted = Boolean(callerSignal?.aborted);
      const code = classifyError(error, { timedOut, callerAborted, pid: this.pid });
      return baseResult({
        code,
        detail: cleanDiagnostic(error, this.config.cwd),
        rawCode: typeof error?.code === 'number' || typeof error?.code === 'string' ? error.code : null,
        errorName: error?.name ?? null,
        ms
      });
    } finally {
      clearTimeout(timer);
    }
  }

  unregisterTools() {
    let removed = 0;
    for (const id of [...this.ownedIds]) {
      if (this.registry.delete(id)) removed += 1;
      this.ownedIds.delete(id);
    }
    this.definitions = [];
    this.byRemoteName = new Map();
    this.fingerprint = null;
    this.lastDiff = null;
    return removed;
  }

  async forceKill(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid); } catch { /* already gone */ }
    const exited = await waitForPidExit(pid, 1500);
    if (exited) return true;
    try { process.kill(pid, 'SIGKILL'); } catch { /* best-effort */ }
    return waitForPidExit(pid, 1000);
  }

  async closeConnection() {
    const oldPid = this.pid;
    const client = this.client;
    this.client = null;
    this.transport = null;
    this.pid = null;
    try { await client?.close(); } catch { /* best-effort */ }
    let exited = oldPid ? await waitForPidExit(oldPid, 2000) : true;
    let forceKilled = false;
    if (oldPid && !exited) {
      forceKilled = true;
      exited = await this.forceKill(oldPid);
    }
    return { oldPid, oldProcessExited: exited, forceKilled };
  }

  async reconnect() {
    if (this.stopped) throw new Error('ADAPTER_STOPPED');
    const oldPid = this.pid;
    const closed = await this.closeConnection();
    const info = await this.connect();
    const refresh = await this.refresh();
    return {
      oldPid,
      newPid: this.pid,
      oldProcessExited: closed.oldProcessExited,
      forceKilled: closed.forceKilled,
      connect: info,
      toolCount: refresh.toolCount
    };
  }

  async stop() {
    if (this.stopped) {
      return { ...(this.lastStop || {}), alreadyStopped: true };
    }
    const closed = await this.closeConnection();
    const removedTools = this.unregisterTools();
    this.stopped = true;
    this.lastStop = {
      pid: closed.oldPid,
      newlyStopped: true,
      processExited: closed.oldPid ? !isPidAlive(closed.oldPid) : true,
      forceKilled: closed.forceKilled,
      removedTools
    };
    return this.lastStop;
  }
}

export { CONSERVATIVE_TOOL_POLICY };

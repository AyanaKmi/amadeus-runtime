// Production MCP configuration contract (TA-01 Batch 01, MCP-01).
// Defaults are fail-closed: MCP is disabled and no server process is ever spawned
// unless the caller explicitly enables MCP and a stdio server entry.
import path from 'node:path';

export const SERVER_ID_RE = /^[a-z0-9_-]{1,16}$/;
export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const STDIO_TRANSPORT = 'stdio';
export const REMOTE_TRANSPORTS = Object.freeze([
  'http',
  'https',
  'sse',
  'streamable-http',
  'streamable_http',
  'streamableHttp'
]);

export const DEFAULT_MCP_TIMEOUTS = Object.freeze({
  startupTimeoutMs: 15000,
  timeoutMs: 10000,
  idleTimeoutMs: 0
});

// Only minimal, non-secret host variables are inherited by stdio servers.
// Everything else (API keys, tokens, cookies, credentials) must be explicitly
// mapped through server.env and never leaks from the host environment.
export const MINIMAL_ENV_KEYS = Object.freeze([
  'PATH',
  'Path',
  'SystemRoot',
  'SYSTEMROOT',
  'SystemDrive',
  'SYSTEMDRIVE',
  'WINDIR',
  'windir',
  'TEMP',
  'TMP',
  'TMPDIR',
  'PATHEXT',
  'ComSpec',
  'COMSPEC',
  'HOME',
  'USERPROFILE',
  'LANG',
  'LC_ALL'
]);

export const DEFAULT_MCP_CONFIG = Object.freeze({
  enabled: false,
  servers: Object.freeze([]),
  remoteAssessment: Object.freeze([])
});

export class McpConfigError extends Error {
  constructor(code, detail = null) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'McpConfigError';
    this.code = code;
    this.detail = detail;
  }
}

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (code, detail) => { throw new McpConfigError(code, detail); };

function assertNoControlOrShellConcatenation(label, value, { arg = false } = {}) {
  if (typeof value !== 'string') fail('MCP_CONFIG_INVALID_' + label.toUpperCase(), `${label} must be a string`);
  if (value.length === 0) fail('MCP_CONFIG_INVALID_' + label.toUpperCase(), `${label} must not be empty`);
  if (value.length > 4096) fail('MCP_CONFIG_INVALID_' + label.toUpperCase(), `${label} too long`);
  if (/[\u0000\r\n]/.test(value)) {
    fail('MCP_CONFIG_SHELL_NOT_ALLOWED', `${label} contains control characters`);
  }
  // Arguments are passed as a single argv entry via spawn(..., { shell: false }).
  // Reject shell operator payloads so configuration can never smuggle in shell
  // concatenation even if a downstream layer mistakenly enables a shell.
  if (!arg && /[|&;<>`]|\$\(|\$\{/.test(value)) {
    fail('MCP_CONFIG_SHELL_NOT_ALLOWED', `${label} contains shell metacharacters`);
  }
  if (arg && /(?:\|\||&&|[|;`])|\$\(/.test(value)) {
    fail('MCP_CONFIG_SHELL_NOT_ALLOWED', `${label} contains shell concatenation operators`);
  }
}

const SHELL_COMMAND_BASENAMES = new Set([
  'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe',
  'sh', 'bash', 'dash', 'zsh', 'ksh', 'wsl', 'wsl.exe'
]);

function validateCommand(command) {
  assertNoControlOrShellConcatenation('command', command);
  if (command.trim() !== command) {
    fail('MCP_CONFIG_INVALID_COMMAND', 'command must not have leading/trailing whitespace');
  }
  const base = command.replaceAll('\\', '/').split('/').pop().toLowerCase();
  if (SHELL_COMMAND_BASENAMES.has(base)) {
    fail('MCP_CONFIG_SHELL_NOT_ALLOWED', 'shell executables are not allowed as command');
  }
}

function validateArgs(args) {
  if (args === undefined) return Object.freeze([]);
  if (!Array.isArray(args)) fail('MCP_CONFIG_INVALID_ARGS', 'args must be an array');
  if (args.length > 128) fail('MCP_CONFIG_INVALID_ARGS', 'too many args');
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const value = args[i];
    if (typeof value !== 'string') fail('MCP_CONFIG_INVALID_ARGS', `args[${i}] must be a string`);
    assertNoControlOrShellConcatenation('arg', value, { arg: true });
    out.push(value);
  }
  return Object.freeze(out);
}

function validateCwd(cwd) {
  if (cwd === undefined || cwd === null) return null;
  if (typeof cwd !== 'string' || cwd.trim().length === 0) fail('MCP_CONFIG_INVALID_CWD', 'cwd must be a non-empty string');
  if (cwd.length > 4096 || /[\u0000\r\n]/.test(cwd)) fail('MCP_CONFIG_INVALID_CWD', 'cwd contains invalid characters');
  // Resolve once so diagnostics can redact the exact working directory.
  return path.resolve(cwd);
}

function validateEnv(env) {
  if (env === undefined) return Object.freeze({});
  if (!isPlainObject(env)) fail('MCP_CONFIG_INVALID_ENV', 'env must be an explicit key/value mapping');
  const entries = Object.entries(env);
  if (entries.length > 64) fail('MCP_CONFIG_INVALID_ENV', 'too many env entries');
  const out = {};
  for (const [key, value] of entries) {
    if (!ENV_KEY_RE.test(key)) fail('MCP_CONFIG_INVALID_ENV_KEY', key);
    if (typeof value !== 'string') fail('MCP_CONFIG_INVALID_ENV', `${key} must be a string`);
    if (value.length > 4096 || /\u0000/.test(value)) fail('MCP_CONFIG_INVALID_ENV', `${key} has an invalid value`);
    out[key] = value;
  }
  return Object.freeze(out);
}

function validateTimeout(value, fallback, { min, max, label }) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    fail('MCP_CONFIG_INVALID_TIMEOUT', `${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function validateToolList(value, label) {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) fail('MCP_CONFIG_INVALID_TOOL_LIST', `${label} must be an array`);
  if (value.length > 512) fail('MCP_CONFIG_INVALID_TOOL_LIST', `${label} has too many entries`);
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0 || item.length > 128 || /[\u0000\r\n]/.test(item)) {
      fail('MCP_CONFIG_INVALID_TOOL_LIST', `${label} entries must be short non-empty strings`);
    }
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return Object.freeze(out);
}

function normalizeUrl(rawUrl) {
  if (rawUrl === undefined || rawUrl === null) return null;
  if (typeof rawUrl !== 'string' || rawUrl.length > 2048 || /[\u0000\r\n]/.test(rawUrl)) {
    fail('MCP_CONFIG_INVALID_URL', 'remote url must be a valid string');
  }
  let parsed;
  try { parsed = new URL(rawUrl); } catch { fail('MCP_CONFIG_INVALID_URL', 'remote url is not parseable'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) fail('MCP_CONFIG_INVALID_URL', 'remote url must use http or https');
  return rawUrl;
}

// M04-A: remote transports are accepted only so the configuration can surface a
// compatibility assessment. No HTTP/SSE client, OAuth/token flow or remote
// authentication is implemented in this batch.
export function evaluateRemoteTransport(entry = {}) {
  const transport = String(entry.transport ?? '').toLowerCase();
  const rawUrl = typeof entry.url === 'string' ? entry.url : null;
  let urlScheme = null;
  let urlValid = false;
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      urlScheme = parsed.protocol.replace(/:$/, '');
      urlValid = ['http', 'https'].includes(urlScheme);
    } catch { /* urlValid stays false */ }
  }
  return Object.freeze({
    assessment: 'M04-A',
    transport,
    supported: false,
    implemented: false,
    authRequired: true,
    authImplemented: false,
    remoteAuthImplemented: false,
    tlsRequired: true,
    requiresExplicitOptIn: true,
    urlConfigured: Boolean(rawUrl),
    urlValid,
    urlScheme,
    missing: Object.freeze(['remote-auth', 'remote-session-lifecycle', 'remote-transport']),
    reason: 'REMOTE_TRANSPORT_NOT_IMPLEMENTED_M04A',
    compatibility: Object.freeze({
      configAccepted: true,
      runtimeSupported: false,
      canList: false,
      canCall: false,
      note: 'Accepted for compatibility assessment only. No remote connection, OAuth/token flow, or HTTP/SSE transport is implemented.'
    })
  });
}

function normalizeServer(entry, index) {
  if (!isPlainObject(entry)) fail('MCP_CONFIG_INVALID_SERVER', `servers[${index}] must be an object`);
  if (typeof entry.id !== 'string' || !SERVER_ID_RE.test(entry.id)) {
    fail('MCP_CONFIG_INVALID_SERVER_ID', `servers[${index}].id must match ${SERVER_ID_RE}`);
  }
  const id = entry.id;
  if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
    fail('MCP_CONFIG_INVALID_ENABLED', `${id}.enabled must be boolean`);
  }
  const enabled = entry.enabled === undefined ? true : entry.enabled;
  if (entry.shell !== undefined && entry.shell !== false) {
    fail('MCP_CONFIG_SHELL_NOT_ALLOWED', `${id}.shell is not supported`);
  }
  const transport = entry.transport === undefined ? STDIO_TRANSPORT : entry.transport;
  if (typeof transport !== 'string') fail('MCP_CONFIG_INVALID_TRANSPORT', `${id}.transport must be a string`);
  const normalizedTransport = transport === STDIO_TRANSPORT ? STDIO_TRANSPORT : transport;
  if (normalizedTransport !== STDIO_TRANSPORT && !REMOTE_TRANSPORTS.includes(normalizedTransport)) {
    fail('MCP_CONFIG_INVALID_TRANSPORT', `${id}.transport is not supported: ${normalizedTransport}`);
  }

  const disabledTools = validateToolList(entry.disabledTools, `${id}.disabledTools`);
  const readOnlyTools = validateToolList(entry.readOnlyTools, `${id}.readOnlyTools`);

  if (REMOTE_TRANSPORTS.includes(normalizedTransport)) {
    const url = normalizeUrl(entry.url);
    const remoteAssessment = evaluateRemoteTransport({ transport: normalizedTransport, url });
    return Object.freeze({
      id,
      enabled,
      transport: normalizedTransport,
      command: null,
      args: Object.freeze([]),
      cwd: null,
      env: Object.freeze({}),
      url,
      startupTimeoutMs: DEFAULT_MCP_TIMEOUTS.startupTimeoutMs,
      timeoutMs: DEFAULT_MCP_TIMEOUTS.timeoutMs,
      idleTimeoutMs: DEFAULT_MCP_TIMEOUTS.idleTimeoutMs,
      disabledTools,
      readOnlyTools,
      remoteAssessment
    });
  }

  if (typeof entry.command !== 'string') fail('MCP_CONFIG_INVALID_COMMAND', `${id}.command must be a string`);
  validateCommand(entry.command);
  const args = validateArgs(entry.args);
  const cwd = validateCwd(entry.cwd);
  const env = validateEnv(entry.env);
  const startupTimeoutMs = validateTimeout(entry.startupTimeoutMs, DEFAULT_MCP_TIMEOUTS.startupTimeoutMs, {
    min: 1, max: 600000, label: `${id}.startupTimeoutMs`
  });
  const timeoutMs = validateTimeout(entry.timeoutMs, DEFAULT_MCP_TIMEOUTS.timeoutMs, {
    min: 1, max: 600000, label: `${id}.timeoutMs`
  });
  const idleTimeoutMs = validateTimeout(entry.idleTimeoutMs, DEFAULT_MCP_TIMEOUTS.idleTimeoutMs, {
    min: 0, max: 3600000, label: `${id}.idleTimeoutMs`
  });

  return Object.freeze({
    id,
    enabled,
    transport: STDIO_TRANSPORT,
    command: entry.command,
    args,
    cwd,
    env,
    url: null,
    startupTimeoutMs,
    timeoutMs,
    idleTimeoutMs,
    disabledTools,
    readOnlyTools,
    remoteAssessment: null
  });
}

function extractMcpSection(raw) {
  if (raw === undefined || raw === null) return { enabled: false, servers: [] };
  if (!isPlainObject(raw)) fail('MCP_CONFIG_INVALID', 'config must be an object');
  if (Object.hasOwn(raw, 'mcp')) {
    if (raw.mcp === undefined || raw.mcp === null) return { enabled: false, servers: [] };
    if (!isPlainObject(raw.mcp)) fail('MCP_CONFIG_INVALID', 'mcp section must be an object');
    return raw.mcp;
  }
  return raw;
}

export function normalizeMcpConfig(raw) {
  const section = extractMcpSection(raw);
  if (section.enabled !== undefined && typeof section.enabled !== 'boolean') {
    fail('MCP_CONFIG_INVALID_ENABLED', 'mcp.enabled must be boolean');
  }
  const enabled = section.enabled === undefined ? false : section.enabled;
  const rawServers = section.servers === undefined ? [] : section.servers;
  if (!Array.isArray(rawServers)) fail('MCP_CONFIG_INVALID_SERVERS', 'mcp.servers must be an array');
  if (rawServers.length > 64) fail('MCP_CONFIG_INVALID_SERVERS', 'too many MCP servers');

  const seenIds = new Set();
  const servers = [];
  const remoteAssessment = [];
  for (let i = 0; i < rawServers.length; i += 1) {
    const server = normalizeServer(rawServers[i], i);
    if (seenIds.has(server.id)) fail('MCP_CONFIG_DUPLICATE_SERVER_ID', server.id);
    seenIds.add(server.id);
    servers.push(server);
    if (server.remoteAssessment) {
      remoteAssessment.push(Object.freeze({ serverId: server.id, ...server.remoteAssessment }));
    }
  }

  return Object.freeze({
    enabled,
    servers: Object.freeze(servers),
    remoteAssessment: Object.freeze(remoteAssessment)
  });
}

export const validateMcpConfig = normalizeMcpConfig;

export function getMcpSection(raw) {
  return normalizeMcpConfig(raw);
}

export function findServerConfig(normalized, serverId) {
  if (!normalized || !Array.isArray(normalized.servers)) return null;
  return normalized.servers.find(server => server.id === serverId) ?? null;
}

export function isServerEffectivelyEnabled(normalized, server) {
  return Boolean(normalized?.enabled && server?.enabled && server.transport === STDIO_TRANSPORT);
}

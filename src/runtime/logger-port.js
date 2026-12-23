// Runtime Logger Port — 公共契约。
// 来源类型：公开独立实现（复用 src/observability/logger.js 的 formatLogArgument 有界序列化）。
//
// 为什么不让 Runtime 直接用全局 logger 单例：
//   · logger.js 的目录来自 AMADEUS_LOG_DIR / cwd，内存缓冲是模块级共享；多个 Runtime 实例
//     会互相污染。
//   · 这里每个实例拥有自己的内存缓冲、文件目录、级别与脱敏表；不修改 logger 单例状态。
// 安全边界：
//   · 任意对象/错误经 formatLogArgument 投影为白名单元数据或固定错误码；
//   · 凡通过 addSecret() 注册的凭据值，在写入内存/文件/console 前统一替换为 [redacted]；
//   · 不落 Prompt 正文/工具参数/凭据；字符串消息仍应只写运行事实（本端口提供脱敏兜底）。
import fs from 'node:fs';
import path from 'node:path';
import { formatLogArgument } from '../observability/logger.js';

const LEVELS = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40 });
const MAX_LINE = 64 * 1024;

const pad = (value, size = 2) => String(value).padStart(size, '0');

function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function timeKey(ts) {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * 创建实例级日志端口。
 * @param {{
 *   directory?: string|null,
 *   level?: 'debug'|'info'|'warn'|'error',
 *   mirrorConsole?: boolean,
 *   maxEntries?: number,
 *   now?: () => number
 * }} [options]
 */
export function createLoggerPort(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('logger-port: options must be an object');
  }
  const directory = options.directory === undefined || options.directory === null ? null : String(options.directory);
  const level = options.level === undefined ? 'info' : options.level;
  if (!Object.hasOwn(LEVELS, level)) throw new TypeError('logger-port: invalid level');
  const mirrorConsole = options.mirrorConsole === true;
  const maxEntriesRaw = Number(options.maxEntries ?? 200);
  const maxEntries = Number.isFinite(maxEntriesRaw) ? Math.min(1000, Math.max(1, Math.round(maxEntriesRaw))) : 200;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();

  const secrets = new Set();
  let sortedSecrets = [];
  let threshold = LEVELS[level];
  const memory = [];
  const listeners = new Set();
  let writeFailures = 0;
  let writing = false;

  function addSecret(value) {
    if (typeof value !== 'string' || value === '') return;
    if (secrets.has(value)) return;
    secrets.add(value);
    sortedSecrets = [...secrets].sort((a, b) => b.length - a.length);
  }

  function redact(text) {
    let out = String(text);
    for (const secret of sortedSecrets) out = out.split(secret).join('[redacted]');
    return out;
  }

  function write(levelName, module, args) {
    if (writing) return; // 防重入（监听器里再写日志）
    writing = true;
    try {
      const ts = Number(now()) || Date.now();
      const text = redact(args.map(formatLogArgument).join(' '));
      const safeModule = redact(String(module || 'runtime')).slice(0, 120);
      const entry = { ts, level: levelName, module: safeModule, text };
      memory.push(entry);
      if (memory.length > maxEntries) memory.splice(0, memory.length - maxEntries);
      for (const listener of [...listeners]) {
        try { listener(entry); } catch { /* ignore */ }
      }
      if (mirrorConsole) {
        const line = `[${safeModule}] ${text}`;
        if (levelName === 'error') console.error(line);
        else if (levelName === 'warn') console.warn(line);
        else console.log(line);
      }
      if (directory && LEVELS[levelName] >= threshold) {
        const line = `${timeKey(ts)} [${levelName.toUpperCase().padEnd(5)}] [${safeModule}] ${text}\n`;
        const capped = line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…\n` : line;
        try {
          fs.mkdirSync(directory, { recursive: true });
          fs.appendFileSync(path.join(directory, `amadeus-runtime-${dayKey(ts)}.log`), capped, 'utf8');
        } catch {
          writeFailures += 1;
        }
      }
    } catch {
      // 日志永不改变业务结果
    } finally {
      writing = false;
    }
  }

  const port = {
    addSecret,
    debug(module, ...args) { write('debug', module, args); },
    info(module, ...args) { write('info', module, args); },
    warn(module, ...args) { write('warn', module, args); },
    error(module, ...args) { write('error', module, args); },
    setLevel(next) {
      if (!Object.hasOwn(LEVELS, next)) throw new TypeError('logger-port: invalid level');
      threshold = LEVELS[next];
    },
    getLevel() { return Object.keys(LEVELS).find(key => LEVELS[key] === threshold) || 'info'; },
    recent(limit = 200) {
      const size = Math.max(1, Math.min(maxEntries, Number(limit) || 200));
      return memory.slice(-size);
    },
    entries(limit = 200) { return port.recent(limit); },
    onLog(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    clear() { memory.length = 0; },
    flush() { return { writeFailures }; },
    get writeFailures() { return writeFailures; }
  };
  return Object.freeze(port);
}

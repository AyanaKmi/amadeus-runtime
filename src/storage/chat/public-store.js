// Public host storage selection for ChatStore: explicit in-memory or formal
// SQLite ChatRepository injection. No default data directory, environment
// discovery, production config, or implicit database path is used here.
//
// - memory (default): InMemoryChatRepository, no disk state.
// - sqlite: caller must pass an explicit isolated `file` or `dataDir`; opens
//   the formal Chat SQLite storage (schema/migrations/ChatRepository/ForwardRepository)
//   and returns a closable handle. Reopening the same file restores state.

import { ChatStore } from '../../bot/chat/store.js';
import { InMemoryChatRepository } from './in-memory-repository.js';
import { openChatStorageSync } from './index.js';

export const PUBLIC_CHAT_STORE_BACKENDS = Object.freeze(['memory', 'sqlite']);

function invalidOption(field, detail = '') {
  const suffix = detail ? `: ${detail}` : '';
  return Object.assign(new Error(`INVALID: ${field}${suffix}`), {
    code: 'CHAT_STORAGE_INVALID_ARGUMENT',
    field,
  });
}

/**
 * Create a ChatStore over an explicit repository backend.
 *
 * @param {object} [options]
 * @param {'memory'|'sqlite'} [options.backend='memory']
 * @param {string|null} [options.dataDir] explicit directory for sqlite backend
 * @param {string|null} [options.file] explicit database file for sqlite backend
 * @param {object|null} [options.repository] explicit repository (overrides backend)
 * @param {object|null} [options.forwardRepository] optional explicit forward repository
 * @param {number} [options.maxPerChat=0] ChatStore max messages per chat (0 = unlimited)
 * @param {Function} [options.now] optional clock for sqlite opener
 * @param {...object} options ChatStore options (onRemove, scopeTags, resolveWriteScope, outboundVisibility)
 * @returns {{
 *   backend: string, store: object, repository: object, forwardRepository: object|null,
 *   handle: object|null, dbFile: string|null, closed: boolean,
 *   status: () => object, close: () => void
 * }}
 */
export function createPublicChatStore(options = {}) {
  if (!optionsObject(options)) throw invalidOption('options', 'expected object');
  const {
    backend = 'memory',
    dataDir = null,
    file = null,
    repository = null,
    forwardRepository = null,
    maxPerChat = 0,
    now = undefined,
    ...storeOptions
  } = options;
  const mode = String(backend ?? 'memory');
  if (!PUBLIC_CHAT_STORE_BACKENDS.includes(mode)) {
    throw invalidOption('backend', "expected 'memory' or 'sqlite'");
  }
  if (dataDir !== null && typeof dataDir !== 'string') throw invalidOption('dataDir');
  if (file !== null && typeof file !== 'string') throw invalidOption('file');

  let sqliteHandle = null;
  let activeRepository;
  let activeForwardRepository;

  if (repository !== null) {
    if (typeof repository !== 'object') throw invalidOption('repository');
    activeRepository = repository;
    activeForwardRepository = forwardRepository;
  } else if (mode === 'memory') {
    activeRepository = new InMemoryChatRepository();
    activeForwardRepository = forwardRepository;
  } else {
    // SQLite must be explicitly opted into with an isolated path. Never fall
    // back to process.env, private DATA_DIR, or a repository-default file.
    if (!dataDir && !file) {
      throw Object.assign(new Error('sqlite chat storage requires explicit dataDir or file'), {
        code: 'CHAT_STORAGE_PATH_REQUIRED',
      });
    }
    sqliteHandle = openChatStorageSync({
      dataDir: dataDir || null,
      file: file || null,
      ...(typeof now === 'function' ? { now } : {}),
    });
    activeRepository = sqliteHandle.repo;
    activeForwardRepository = forwardRepository ?? sqliteHandle.forwardRepo;
  }

  const store = new ChatStore(maxPerChat, {
    ...storeOptions,
    repository: activeRepository,
    forwardRepository: activeForwardRepository,
  });

  let closed = false;
  return {
    backend: sqliteHandle ? 'sqlite' : (activeRepository.backend ?? 'custom'),
    store,
    repository: activeRepository,
    forwardRepository: activeForwardRepository,
    handle: sqliteHandle,
    dbFile: sqliteHandle?.dbFile ?? null,
    get closed() { return closed; },
    status() {
      if (closed) return { backend: this.backend, closed: true };
      if (sqliteHandle) return { ...sqliteHandle.status(), closed: false };
      let stats = null;
      try { stats = typeof activeRepository.stats === 'function' ? activeRepository.stats() : null; } catch { stats = null; }
      return {
        backend: activeRepository.backend ?? 'custom',
        closed: false,
        stats,
        writeFailures: Number(activeRepository.writeFailures) || 0,
        lastError: activeRepository.lastError ?? null,
      };
    },
    close() {
      if (closed) return;
      closed = true;
      if (sqliteHandle) sqliteHandle.close();
    },
  };
}

function optionsObject(value) {
  return value === undefined || (value !== null && typeof value === 'object' && !Array.isArray(value));
}

export default createPublicChatStore;

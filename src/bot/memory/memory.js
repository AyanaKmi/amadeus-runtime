// Public runtime memory entry: thin host adapter over the shared memory core.
// Injects the public JSON repository (or caller-supplied repository), public
// config-backed member notes and the display-name adapter. All memory business
// rules live in the shared ./store.js core.
import { MemoryStore as CoreMemoryStore } from './store.js';
import { JsonMemoryRepository } from './json-repository.js';
import { getDataDir, getConfig, updateConfig } from '../../runtime/public-config.js';
import { confirmedPreferredName } from '../../runtime/display-name.js';

export { JsonMemoryRepository } from './json-repository.js';

export class MemoryStore extends CoreMemoryStore {
  constructor({
    repository = null, now, preferredName = null, memberNotes = null, logger = null,
  } = {}) {
    super({
      repository: repository ?? new JsonMemoryRepository({ dataDir: getDataDir(), now }),
      now,
      logger,
      preferredName: preferredName ?? confirmedPreferredName,
      memberNotes: memberNotes ?? {
        read: () => getConfig().memberNotes || {},
        write: notes => updateConfig({ memberNotes: notes }),
      },
    });
  }

  withCommitGuard(authority, scope, fn) {
    const run = () => super.withCommitGuard(authority, scope, fn);
    return typeof this.repository?.runWithCommitContext === 'function'
      ? this.repository.runWithCommitContext({ authority, scope }, run)
      : run();
  }

  replaceMember(chatKey, userId, name, contents) {
    if (typeof this.repository?.backupMember === 'function') {
      this.repository.backupMember(chatKey, userId, name);
    }
    return super.replaceMember(chatKey, userId, name, contents);
  }

  replaceConsolidated(chatKey, next) {
    if (typeof this.repository?.backupChat === 'function') {
      this.repository.backupChat(chatKey);
    }
    return super.replaceConsolidated(chatKey, next);
  }
}

// Reject plaintext writes to sealed credentials through the generic config port.
// The credential control plane writes refs + projection itself; every other
// caller must not reintroduce plaintext after migration.
import { CREDENTIAL_REGISTRY } from './registry.js';

function touched(node, pathText) {
  const keys = String(pathText).split('.');
  let cursor = node;
  for (let index = 0; index < keys.length; index += 1) {
    if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) return false;
    if (!Object.hasOwn(cursor, keys[index])) return false;
    cursor = cursor[keys[index]];
  }
  return true;
}

export function sealedCredentialPatch(patch, cfg) {
  if (cfg?.credentials?.sealed !== true) return null;
  if (!patch || typeof patch !== 'object') return null;
  for (const entry of CREDENTIAL_REGISTRY) {
    if (entry.kind === 'config-path' && touched(patch, entry.path)) return entry.credentialId;
  }
  if (patch.dshProviderKeys && typeof patch.dshProviderKeys === 'object' && Object.keys(patch.dshProviderKeys).length) return 'model.provider-key';
  if (Array.isArray(patch.providers)) return 'model.provider-key';
  if (patch.credentials && (Object.hasOwn(patch.credentials, 'sealed') || Object.hasOwn(patch.credentials, 'refs'))) return 'credentials';
  return null;
}

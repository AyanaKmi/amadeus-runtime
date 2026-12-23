import { QQ_ID_PATTERN } from '../../../shared/identity-lexical.js';

export const WORKFLOW_ID = 'chat-agent-completion';
export const DEFINITION_VERSION = 'e2-verbosity-v1';
export const SLOT_ID = 'personal.expression.verbosity';
export const VALUES = Object.freeze(['brief', 'balanced', 'detailed']);
export const OPERATIONS = Object.freeze(['CREATE', 'EDIT', 'PUBLISH', 'ACTIVATE', 'ROLLBACK', 'READ_HISTORY', 'USE']);
export const MAX_RECEIPTS = 32;
export const MAX_VERSIONS = 12;
export const MAX_WORKFLOW_PROFILES = 32;
export const MAX_GRANT_MS = 30 * 86400000;
export const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const SUBJECT_ID = QQ_ID_PATTERN;

export const hasId = value => typeof value === 'string' && ID.test(value);
export const isSubjectId = value => typeof value === 'string' && SUBJECT_ID.test(value);
export const revision = value => Number.isSafeInteger(value) && value >= 0;
export const validOperations = value => Array.isArray(value) && value.length > 0 && value.length <= OPERATIONS.length
  && new Set(value).size === value.length && Array.from(value).every(op => OPERATIONS.includes(op));
export const fields = (value, names) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === names.length && names.every(key => Object.hasOwn(value, key));
const nullableId = value => value === null || hasId(value);
const storedActions = [...OPERATIONS.filter(op => !['READ_HISTORY', 'USE'].includes(op)), 'GRANT', 'REVOKE', 'DISABLE'];

function validGrant(grant) {
  return fields(grant, ['grantId', 'grantRevision', 'issuer', 'authorityBindingEpoch', 'storeEpoch', 'allowedOperations', 'expiresAt', 'status', 'operationId'])
    && hasId(grant.grantId) && revision(grant.grantRevision) && grant.grantRevision > 0 && isSubjectId(grant.issuer)
    && hasId(grant.authorityBindingEpoch) && hasId(grant.storeEpoch) && validOperations(grant.allowedOperations)
    && revision(grant.expiresAt) && ['ACTIVE', 'REVOKED'].includes(grant.status) && nullableId(grant.operationId);
}

function validVersion(version) {
  return fields(version, ['versionId', 'draftRevision', 'definitionVersion', 'value', 'publicationOperationId'])
    && hasId(version.versionId) && revision(version.draftRevision) && version.draftRevision > 0
    && typeof version.definitionVersion === 'string' && /^[a-z0-9-]{1,40}$/.test(version.definitionVersion)
    && VALUES.includes(version.value) && hasId(version.publicationOperationId);
}

function validReceipt(receipt) {
  const names = ['operationId', 'kind', 'actorKind', 'actorId', 'fingerprint', 'grantId', 'grantRevision', 'draftRevision', 'versionId', 'controlOperationId'];
  if (typeof receipt?.unconfirmed === 'boolean') names.push('unconfirmed');
  return fields(receipt, names)
    && hasId(receipt.operationId) && storedActions.includes(receipt.kind) && ['admin', 'self'].includes(receipt.actorKind)
    && isSubjectId(receipt.actorId) && typeof receipt.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(receipt.fingerprint)
    && hasId(receipt.grantId) && revision(receipt.grantRevision) && revision(receipt.draftRevision)
    && nullableId(receipt.versionId) && nullableId(receipt.controlOperationId);
}

function validProfile(record) {
  const names = ['profileId', 'grant', 'draft', 'versions', 'activation', 'receipts'];
  if (record?.receiptHistoryPruned === true) names.push('receiptHistoryPruned');
  if (Array.isArray(record?.activatedVersionIds)) names.push('activatedVersionIds');
  return fields(record, names)
    && hasId(record.profileId) && validGrant(record.grant)
    && (record.draft === null || (fields(record.draft, ['draftRevision', 'value'])
      && revision(record.draft.draftRevision) && record.draft.draftRevision > 0 && VALUES.includes(record.draft.value)))
    && Array.isArray(record.versions) && record.versions.length <= MAX_VERSIONS && record.versions.every(validVersion)
    && new Set(record.versions.map(version => version.versionId)).size === record.versions.length
    && (record.activatedVersionIds === undefined || (
      record.activatedVersionIds.length <= MAX_VERSIONS
      && new Set(record.activatedVersionIds).size === record.activatedVersionIds.length
      && record.activatedVersionIds.every(id => record.versions.some(version => version.versionId === id))))
    && fields(record.activation, ['activeVersionId', 'controlOperationId']) && nullableId(record.activation.controlOperationId)
    && (record.activation.activeVersionId === null || (record.grant.status === 'ACTIVE' && record.activation.controlOperationId !== null
      && record.versions.some(version => version.versionId === record.activation.activeVersionId)))
    && Array.isArray(record.receipts) && record.receipts.length <= MAX_RECEIPTS && record.receipts.every(validReceipt)
    && new Set(record.receipts.map(receipt => receipt.operationId)).size === record.receipts.length;
}

export function validateWorkflowProfiles(state) {
  const records = state.workflowProfiles;
  if (records === undefined) return true;
  if (!records || typeof records !== 'object' || Array.isArray(records)) return false;
  const entries = Object.entries(records);
  if (entries.length > MAX_WORKFLOW_PROFILES || !entries.every(([subject, record]) => isSubjectId(subject) && validProfile(record))) return false;
  return fitsWorkflowProfiles(state);
}

export function fitsWorkflowProfiles(state) {
  const records = Object.values(state.workflowProfiles ?? {});
  // While a grant is live, reserve one receipt for revoke and one for an active
  // version's opt-out. The same limit applies to the JSON and SQLite document.
  const reserve = records.reduce((bytes, record) => bytes + (record.grant.status === 'ACTIVE'
    ? (record.activation.activeVersionId === null ? 1 : 2) * 1024 : 0), 0);
  return records.length === 0 || Buffer.byteLength(JSON.stringify(state)) + reserve <= 16 * 1048576;
}

export function removeWorkflowProfile(state, userId) {
  const record = state.workflowProfiles?.[userId];
  if (!record) return;
  record.grant = { ...record.grant, grantRevision: record.grant.grantRevision + 1, status: 'REVOKED', operationId: null };
  record.activation = { activeVersionId: null, controlOperationId: null };
  record.draft = null;
  record.versions = [];
  delete record.activatedVersionIds;
}

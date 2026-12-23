// Desensitization template + validation for real_desensitized queries.
// Never store raw private chat text, real user identifiers, or unredacted
// personal data in Git-tracked fixtures. Use placeholders:
//   <USER_A>, <GROUP_1>, <ORG_X>, <TOPIC_1>, <DATE>, <VALUE>, <FILE_PATH>
// Real queries require explicit human confirmation (sourceKind human_confirmed
// or real_desensitized + annotationBasis + desensitization metadata).

export const PLACEHOLDERS = ['<USER_A>', '<GROUP_1>', '<ORG_X>', '<TOPIC_1>', '<DATE>', '<VALUE>', '<FILE_PATH>'];

export const DESENSITIZATION_TEMPLATE = Object.freeze({
  id: 'real-0001',
  query: '<USER_A> 在 <GROUP_1> 里问 <TOPIC_1> 的默认值是多少？',
  corpusVersion: 'replace-with-corpus-version',
  relevantItemIds: ['replace-with-item-id'],
  relevantChunkIds: ['replace-with-chunk-id'],
  relevanceGrades: { items: { 'replace-with-item-id': 1 }, chunks: { 'replace-with-chunk-id': 1 } },
  answerable: true,
  category: 'real_query',
  source: 'deidentified_chat_log',
  split: 'test',
  annotationBasis: 'human_confirmed_desensitized',
  annotated: true,
  sourceKind: 'real_desensitized',
  desensitization: {
    method: 'placeholder_replacement',
    redactedFields: ['user identifiers', 'group names', 'private facts'],
    reviewer: '<REVIEWER_ID>',
    reviewedAt: '<DATE>',
    originalStored: false,
    consentBasis: 'internal_eval_only',
  },
});

const SUSPICIOUS_PATTERNS = [
  { name: 'email', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
  { name: 'cn_phone', re: /(?<!\d)1[3-9]\d{9}(?!\d)/ },
  { name: 'long_digit_id', re: /(?<!\d)\d{6,}(?!\d)/ },
  { name: 'url_with_query', re: /https?:\/\/\S+\?\S+/i },
];

/** Scan a single text field for obvious unredacted identifiers. Returns finding names only. */
export function scanSensitiveText(text) {
  const s = String(text ?? '');
  const findings = [];
  for (const { name, re } of SUSPICIOUS_PATTERNS) {
    if (re.test(s)) findings.push(name);
  }
  return findings;
}

/**
 * Validate desensitization/provenance fields of a query in a real corpus dataset.
 * Returns { ok, errors, warnings }. Does not print query text.
 */
export function validateDesensitization(query, path = 'query') {
  const errors = [];
  const warnings = [];
  if (!query || typeof query !== 'object') return { ok: false, errors: [`${path}: must be an object`], warnings };
  if (!['real_desensitized', 'human_confirmed'].includes(query.sourceKind)) {
    return { ok: true, errors, warnings }; // synthetic/machine_assisted validated elsewhere
  }
  if (!query.annotationBasis || typeof query.annotationBasis !== 'string') {
    errors.push(`${path}.annotationBasis: required for real data`);
  }
  if (typeof query.annotated !== 'boolean') {
    errors.push(`${path}.annotated: required boolean for real data (use false for unlabeled)`);
  }
  if (query.annotated === true && typeof query.answerable !== 'boolean') {
    errors.push(`${path}.answerable: annotated real query requires explicit boolean`);
  }
  const findings = scanSensitiveText(query.query);
  if (findings.length > 0) {
    errors.push(`${path}.query: potential unredacted identifiers detected (${findings.join(', ')})`);
  }
  if (query.sourceKind === 'real_desensitized') {
    const d = query.desensitization;
    if (!d || typeof d !== 'object' || Array.isArray(d)) {
      errors.push(`${path}.desensitization: required object for sourceKind=real_desensitized`);
    } else {
      if (!d.method || typeof d.method !== 'string') errors.push(`${path}.desensitization.method: required string`);
      if (!Array.isArray(d.redactedFields) || d.redactedFields.length === 0) {
        errors.push(`${path}.desensitization.redactedFields: required non-empty array`);
      }
      if (d.originalStored !== false) {
        errors.push(`${path}.desensitization.originalStored: must be explicitly false`);
      }
    }
  }
  for (const field of ['query', 'reason', 'annotationBasis']) {
    if (typeof query[field] === 'string') {
      // Reason strings must not embed raw private text either; caller controls content.
      if (field === 'reason' && scanSensitiveText(query[field]).length > 0) {
        warnings.push(`${path}.reason: potential identifier pattern in reason`);
      }
    }
  }
  return { ok: errors.length === 0, errors, warnings };
}

/** Annotation workflow checklist (documentation as data for Phase 03 tooling). */
export const ANNOTATION_WORKFLOW = Object.freeze([
  '1. Select query from authorized corpus/logs; never copy raw private chat text into Git.',
  '2. Replace identifiers using PLACEHOLDERS; verify scanSensitiveText finds nothing.',
  '3. Choose split before looking at test labels; dev for tuning, test frozen.',
  '4. Label relevance per item/chunk with evidence citation (annotationBasis).',
  '5. Mark answerable true/false; use annotated:false + answerable:null when unlabeled. Never equate unlabeled with unanswerable.',
  '6. Second reviewer confirms answerable, relevant ids, and desensitization metadata.',
  '7. Run scripts/retrieval-eval/run.mjs --dataset ... validation; run baseline; store only aggregate metrics.',
]);

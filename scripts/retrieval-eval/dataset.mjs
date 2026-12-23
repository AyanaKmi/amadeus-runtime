// Dataset contract validation for retrieval-dataset-1 (pure, no I/O).
//
// Contract summary (also machine-readable in test/fixtures/retrieval/schema.json):
// - schemaVersion: "retrieval-dataset-1"
// - query required: id, query, corpusVersion, split(dev|test|train),
//   category, source, sourceKind, annotated, answerable(boolean|null),
//   annotationBasis, relevantItemIds[], relevantChunkIds[],
//   optional relevanceGrades ({items:{id:grade}, chunks:{id:grade}} or flat map)
// - annotated:false (unlabeled) is NOT answerable:false (unanswerable).
//   Unknown answerability is `answerable: null` and/or `annotated: false`;
//   such queries are excluded from falseRecall/falseReject denominators.
// - sourceKind: synthetic | real_desensitized | human_confirmed | machine_assisted
// - relevanceGrades keys must exist in corpus, grades must be positive finite numbers,
//   and must be consistent with relevant id lists when both are present.

import { validateDesensitization } from './desensitize.mjs';
import { SOURCE_LAYERS, resolveSourceLayer } from './util.mjs';

export const DATASET_SCHEMA_VERSION = 'retrieval-dataset-1';
export const SPLITS = ['dev', 'test', 'train'];
export const SOURCE_KINDS = ['synthetic', 'real_desensitized', 'human_confirmed', 'machine_assisted'];
export const CORPUS_SCHEMA_VERSION = 1;
export { SOURCE_LAYERS };

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function checkIdList(errors, { value, field, path, known, knownLabel }) {
  if (!Array.isArray(value)) {
    errors.push(`${path}.${field}: must be an array of ids`);
    return [];
  }
  const out = [];
  const seen = new Set();
  value.forEach((id, idx) => {
    if (!nonEmptyString(id)) {
      errors.push(`${path}.${field}[${idx}]: id must be a non-empty string`);
      return;
    }
    if (seen.has(id)) errors.push(`${path}.${field}[${idx}]: duplicate id "${id}"`);
    seen.add(id);
    if (known && !known.has(id)) errors.push(`${path}.${field}[${idx}]: unknown ${knownLabel} id "${id}"`);
    out.push(id);
  });
  return out;
}

/** Validate corpus fixture structure. Returns { ok, errors, warnings, summary }. */
export function validateCorpus(corpus) {
  const errors = [];
  const warnings = [];
  if (!isPlainObject(corpus)) {
    return { ok: false, errors: ['corpus: must be an object'], warnings, summary: null };
  }
  if (corpus.schemaVersion !== CORPUS_SCHEMA_VERSION) {
    errors.push(`corpus.schemaVersion: expected ${CORPUS_SCHEMA_VERSION}, got ${JSON.stringify(corpus.schemaVersion)}`);
  }
  if (!nonEmptyString(corpus.datasetId)) errors.push('corpus.datasetId: must be a non-empty string');
  if (!Array.isArray(corpus.items) || corpus.items.length === 0) errors.push('corpus.items: must be a non-empty array');
  if (!Array.isArray(corpus.chunks) || corpus.chunks.length === 0) errors.push('corpus.chunks: must be a non-empty array');

  const items = Array.isArray(corpus.items) ? corpus.items : [];
  const chunks = Array.isArray(corpus.chunks) ? corpus.chunks : [];
  const itemIds = new Set();
  const chunkIds = new Set();
  const statuses = {};
  const authorities = {};
  const identities = {};

  items.forEach((item, idx) => {
    const p = `corpus.items[${idx}]`;
    if (!isPlainObject(item)) { errors.push(`${p}: must be an object`); return; }
    if (!nonEmptyString(item.itemId)) errors.push(`${p}.itemId: must be a non-empty string`);
    else if (itemIds.has(item.itemId)) errors.push(`${p}.itemId: duplicate "${item.itemId}"`);
    else itemIds.add(item.itemId);
    if (!nonEmptyString(item.docId)) errors.push(`${p}.docId: must be a non-empty string`);
    if (!nonEmptyString(item.title)) errors.push(`${p}.title: must be a non-empty string`);
    if (typeof item.text !== 'string') errors.push(`${p}.text: must be a string`);
    if (!nonEmptyString(item.status)) errors.push(`${p}.status: must be a non-empty string`);
    if (!nonEmptyString(item.authority)) errors.push(`${p}.authority: must be a non-empty string`);
    if (!nonEmptyString(item.identity)) errors.push(`${p}.identity: must be a non-empty string`);
    if (!nonEmptyString(item.category)) errors.push(`${p}.category: must be a non-empty string`);
    if (!Array.isArray(item.contradicts)) errors.push(`${p}.contradicts: must be an array`);
    if (corpus.synthetic === true && item.synthetic === false) errors.push(`${p}.synthetic: false item in synthetic corpus`);
    statuses[item.status] = (statuses[item.status] ?? 0) + 1;
    authorities[item.authority] = (authorities[item.authority] ?? 0) + 1;
    identities[item.identity] = (identities[item.identity] ?? 0) + 1;
  });

  chunks.forEach((chunk, idx) => {
    const p = `corpus.chunks[${idx}]`;
    if (!isPlainObject(chunk)) { errors.push(`${p}: must be an object`); return; }
    if (!nonEmptyString(chunk.chunkId)) errors.push(`${p}.chunkId: must be a non-empty string`);
    else if (chunkIds.has(chunk.chunkId)) errors.push(`${p}.chunkId: duplicate "${chunk.chunkId}"`);
    else chunkIds.add(chunk.chunkId);
    if (!nonEmptyString(chunk.itemId)) errors.push(`${p}.itemId: must be a non-empty string`);
    else if (!itemIds.has(chunk.itemId)) errors.push(`${p}.itemId: references unknown item "${chunk.itemId}"`);
    if (!Number.isInteger(chunk.ordinal) || chunk.ordinal < 0) errors.push(`${p}.ordinal: must be a non-negative integer`);
    if (typeof chunk.text !== 'string') errors.push(`${p}.text: must be a string`);
  });

  if (corpus.synthetic !== true && corpus.provenance?.kind !== 'self_authored_public_domain') {
    warnings.push('corpus.synthetic: fixture corpus is expected to declare synthetic: true');
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    summary: {
      datasetId: corpus.datasetId ?? null,
      schemaVersion: corpus.schemaVersion ?? null,
      synthetic: corpus.synthetic === true,
      items: items.length,
      chunks: chunks.length,
      statuses,
      authorities,
      identities,
      itemIds,
      chunkIds,
    },
  };
}

/** Validate relevanceGrades structure and consistency for one query. */
function validateGrades(errors, { query, path, itemIds, chunkIds }) {
  if (query.relevanceGrades === undefined) return;
  if (!isPlainObject(query.relevanceGrades)) {
    errors.push(`${path}.relevanceGrades: must be an object`);
    return;
  }
  const grades = query.relevanceGrades;
  const maps = [];
  if (isPlainObject(grades.items) || isPlainObject(grades.chunks)) {
    if (grades.items !== undefined) {
      if (!isPlainObject(grades.items)) errors.push(`${path}.relevanceGrades.items: must be an object`);
      else maps.push(['items', grades.items]);
    }
    if (grades.chunks !== undefined) {
      if (!isPlainObject(grades.chunks)) errors.push(`${path}.relevanceGrades.chunks: must be an object`);
      else maps.push(['chunks', grades.chunks]);
    }
    for (const key of Object.keys(grades)) {
      if (key !== 'items' && key !== 'chunks') errors.push(`${path}.relevanceGrades.${key}: unexpected key`);
    }
  } else {
    maps.push(['flat', grades]);
  }
  for (const [kind, map] of maps) {
    for (const [id, grade] of Object.entries(map)) {
      if (typeof grade !== 'number' || !Number.isFinite(grade) || grade <= 0) {
        errors.push(`${path}.relevanceGrades.${kind}.${id}: grade must be a positive finite number`);
      }
      if (kind === 'items' && itemIds && !itemIds.has(id)) errors.push(`${path}.relevanceGrades.items.${id}: unknown item id`);
      if (kind === 'chunks' && chunkIds && !chunkIds.has(id)) errors.push(`${path}.relevanceGrades.chunks.${id}: unknown chunk id`);
      if (kind === 'flat') {
        const known = (itemIds && itemIds.has(id)) || (chunkIds && chunkIds.has(id));
        if ((itemIds || chunkIds) && !known) errors.push(`${path}.relevanceGrades.${id}: unknown item/chunk id`);
      }
    }
  }
  // Consistency: explicit grades and relevant id lists must describe the same ids.
  const relevantItems = new Set(Array.isArray(query.relevantItemIds) ? query.relevantItemIds : []);
  const relevantChunks = new Set(Array.isArray(query.relevantChunkIds) ? query.relevantChunkIds : []);
  const explicitNested = isPlainObject(grades.items) || isPlainObject(grades.chunks);
  const itemMap = isPlainObject(grades.items) ? grades.items : explicitNested ? {} : grades;
  const chunkMap = isPlainObject(grades.chunks) ? grades.chunks : explicitNested ? {} : grades;
  for (const id of Object.keys(itemMap)) {
    const isChunkId = explicitNested === false && chunkIds && chunkIds.has(id) && !(itemIds && itemIds.has(id));
    if (!isChunkId && !relevantItems.has(id)) {
      errors.push(`${path}.relevanceGrades.${explicitNested ? 'items.' : ''}${id}: graded id missing from relevantItemIds`);
    }
  }
  for (const id of Object.keys(chunkMap)) {
    if (explicitNested === false) continue; // flat map chunk ids handled above
    if (!relevantChunks.has(id)) {
      errors.push(`${path}.relevanceGrades.chunks.${id}: graded id missing from relevantChunkIds`);
    }
  }
  for (const id of relevantItems) {
    if (Object.keys(itemMap).length > 0 && !(id in itemMap)) {
      errors.push(`${path}.relevantItemIds: "${id}" missing from relevanceGrades${explicitNested ? '.items' : ''}`);
    }
  }
  for (const id of relevantChunks) {
    if (Object.keys(chunkMap).length > 0 && !(id in chunkMap)) {
      errors.push(`${path}.relevantChunkIds: "${id}" missing from relevanceGrades${explicitNested ? '.chunks' : ''}`);
    }
  }
}

/**
 * Validate a dataset object (retrieval-dataset-1) against optional corpus.
 * Returns { ok, errors, warnings, summary } with one entry per error path.
 */
export function validateDataset(dataset, corpus = null) {
  const errors = [];
  const warnings = [];
  if (!isPlainObject(dataset)) {
    return { ok: false, errors: ['dataset: must be an object'], warnings, summary: null };
  }
  if (dataset.schemaVersion !== DATASET_SCHEMA_VERSION) {
    errors.push(`dataset.schemaVersion: expected "${DATASET_SCHEMA_VERSION}", got ${JSON.stringify(dataset.schemaVersion)}`);
  }
  if (!nonEmptyString(dataset.datasetId)) errors.push('dataset.datasetId: must be a non-empty string');
  if (!nonEmptyString(dataset.corpusVersion)) errors.push('dataset.corpusVersion: must be a non-empty string');
  if (!Array.isArray(dataset.queries)) errors.push('dataset.queries: must be an array');
  if (!Array.isArray(dataset.queries) || dataset.queries.length === 0) {
    errors.push('dataset.queries: must be a non-empty array');
  }

  let itemIds = null;
  let chunkIds = null;
  if (corpus) {
    const cv = validateCorpus(corpus);
    if (!cv.ok) {
      for (const e of cv.errors) errors.push(`corpus: ${e}`);
    }
    itemIds = cv.summary?.itemIds ?? new Set();
    chunkIds = cv.summary?.chunkIds ?? new Set();
    if (dataset.corpusVersion && dataset.corpusVersion !== corpus.datasetId) {
      errors.push(`dataset.corpusVersion: "${dataset.corpusVersion}" does not match corpus.datasetId "${corpus.datasetId}"`);
    }
    if (dataset.synthetic === true && corpus.synthetic !== true) {
      errors.push('dataset.synthetic: true requires corpus.synthetic true');
    }
  }

  if (dataset.sourceLayer !== undefined && !SOURCE_LAYERS.includes(dataset.sourceLayer)) {
    errors.push(`dataset.sourceLayer: must be one of ${SOURCE_LAYERS.join('|')}, got ${JSON.stringify(dataset.sourceLayer)}`);
  }

  const queryIds = new Set();
  const queries = Array.isArray(dataset.queries) ? dataset.queries : [];
  const splits = {};
  const categories = {};
  const sourceKinds = {};
  const layers = {};
  const annotationMethods = {};
  const groupSplits = new Map();
  let answerable = 0;
  let unanswerable = 0;
  let unlabeled = 0;

  const validateExtendedFields = (q, label) => {
    if (q.queryId !== undefined) {
      if (!nonEmptyString(q.queryId)) errors.push(`${label}.queryId: must be a non-empty string`);
      else if (q.queryId !== q.id) errors.push(`${label}.queryId: "${q.queryId}" must equal id "${q.id}"`);
    }
    if (q.group !== undefined) {
      if (!nonEmptyString(q.group)) {
        errors.push(`${label}.group: must be a non-empty string`);
      } else if ((q.split === 'dev' || q.split === 'test' || q.split === 'train')) {
        if (groupSplits.has(q.group) && groupSplits.get(q.group) !== q.split) {
          errors.push(`${label}.group: group "${q.group}" crosses splits (${groupSplits.get(q.group)} vs ${q.split})`);
        } else if (!groupSplits.has(q.group)) {
          groupSplits.set(q.group, q.split);
        }
      }
    }
    if (q.layer !== undefined && q.sourceLayer !== undefined && q.layer !== q.sourceLayer) {
      errors.push(`${label}.layer: "${q.layer}" differs from sourceLayer "${q.sourceLayer}"`);
    }
    const declaredLayer = q.sourceLayer ?? q.layer;
    if (declaredLayer !== undefined) {
      if (!SOURCE_LAYERS.includes(declaredLayer)) {
        errors.push(`${label}.sourceLayer: must be one of ${SOURCE_LAYERS.join('|')}, got ${JSON.stringify(declaredLayer)}`);
      } else {
        const sk = q.sourceKind;
        const layerOk = declaredLayer === 'L1' ? sk === 'human_confirmed'
          : declaredLayer === 'L2' ? (sk === 'real_desensitized' || sk === 'human_confirmed')
          : declaredLayer === 'L3' ? sk === 'machine_assisted'
          : sk === 'synthetic';
        if (!layerOk) errors.push(`${label}.sourceLayer: ${declaredLayer} is incompatible with sourceKind "${sk}"`);
      }
    }
    if (q.annotation !== undefined) {
      if (!isPlainObject(q.annotation)) {
        errors.push(`${label}.annotation: must be an object`);
      } else {
        if (!nonEmptyString(q.annotation.method)) errors.push(`${label}.annotation.method: must be a non-empty string`);
        if (typeof q.annotation.confidence !== 'number' || !Number.isFinite(q.annotation.confidence)
          || q.annotation.confidence < 0 || q.annotation.confidence > 1) {
          errors.push(`${label}.annotation.confidence: must be a number between 0 and 1`);
        }
        if (q.annotation.humanConfirmed !== undefined && typeof q.annotation.humanConfirmed !== 'boolean') {
          errors.push(`${label}.annotation.humanConfirmed: must be boolean when present`);
        }
        if (q.annotation.humanConfirmed === true && q.sourceKind !== 'human_confirmed') {
          errors.push(`${label}.annotation.humanConfirmed: true requires sourceKind "human_confirmed"`);
        }
        if (q.annotation.independentReview !== undefined && !nonEmptyString(q.annotation.independentReview)) {
          errors.push(`${label}.annotation.independentReview: must be a non-empty string when present`);
        }
        if (nonEmptyString(q.annotation.method)) annotationMethods[q.annotation.method] = (annotationMethods[q.annotation.method] ?? 0) + 1;
      }
    }
    if (q.judgments !== undefined) {
      if (!Array.isArray(q.judgments)) {
        errors.push(`${label}.judgments: must be an array`);
      } else {
        const relItems = new Set(Array.isArray(q.relevantItemIds) ? q.relevantItemIds : []);
        const relChunks = new Set(Array.isArray(q.relevantChunkIds) ? q.relevantChunkIds : []);
        const seenChunks = new Set();
        const seenItems = new Set();
        q.judgments.forEach((j, jIdx) => {
          const jp = `${label}.judgments[${jIdx}]`;
          if (!isPlainObject(j)) { errors.push(`${jp}: must be an object`); return; }
          if (j.itemId !== undefined) {
            if (!nonEmptyString(j.itemId)) errors.push(`${jp}.itemId: must be a non-empty string`);
            else {
              if (itemIds && !itemIds.has(j.itemId)) errors.push(`${jp}.itemId: unknown item id "${j.itemId}"`);
              if (q.annotated === true && !relItems.has(j.itemId)) errors.push(`${jp}.itemId: "${j.itemId}" missing from relevantItemIds`);
              seenItems.add(j.itemId);
            }
          }
          if (j.chunkId !== undefined) {
            if (!nonEmptyString(j.chunkId)) errors.push(`${jp}.chunkId: must be a non-empty string`);
            else {
              if (chunkIds && !chunkIds.has(j.chunkId)) errors.push(`${jp}.chunkId: unknown chunk id "${j.chunkId}"`);
              if (!relChunks.has(j.chunkId)) errors.push(`${jp}.chunkId: "${j.chunkId}" missing from relevantChunkIds`);
              if (seenChunks.has(j.chunkId)) errors.push(`${jp}.chunkId: duplicate judgment for "${j.chunkId}"`);
              seenChunks.add(j.chunkId);
            }
          }
          if (j.itemId === undefined && j.chunkId === undefined) errors.push(`${jp}: must include itemId and/or chunkId`);
          if (typeof j.relevance !== 'number' || !Number.isFinite(j.relevance) || j.relevance <= 0) {
            errors.push(`${jp}.relevance: must be a positive finite number`);
          }
          if (j.chunkId !== undefined && isPlainObject(q.relevanceGrades)
            && isPlainObject(q.relevanceGrades.chunks) && j.chunkId in q.relevanceGrades.chunks
            && q.relevanceGrades.chunks[j.chunkId] !== j.relevance) {
            errors.push(`${jp}.relevance: ${j.relevance} differs from relevanceGrades.chunks.${j.chunkId}`);
          }
        });
        if (q.annotated === true && q.answerable === true) {
          for (const id of relChunks) {
            if (!seenChunks.has(id)) errors.push(`${label}.judgments: relevant chunk "${id}" has no judgment`);
          }
          for (const id of relItems) {
            if (!seenItems.has(id)) errors.push(`${label}.judgments: relevant item "${id}" has no judgment`);
          }
        }
        if (q.answerable === false && relItems.size === 0 && relChunks.size === 0 && q.judgments.length > 0) {
          errors.push(`${label}.judgments: answerable=false must have no judgments`);
        }
      }
    }
  };

  queries.forEach((q, idx) => {
    const path = `queries[${idx}]`;
    if (!isPlainObject(q)) { errors.push(`${path}: must be an object`); return; }
    const label = nonEmptyString(q.id) ? `${path}("${q.id}")` : path;

    if (!nonEmptyString(q.id)) errors.push(`${label}.id: must be a non-empty string`);
    else if (queryIds.has(q.id)) errors.push(`${label}.id: duplicate query id "${q.id}"`);
    else queryIds.add(q.id);

    if (!nonEmptyString(q.query)) errors.push(`${label}.query: must be a non-empty string`);
    if (!nonEmptyString(q.corpusVersion)) errors.push(`${label}.corpusVersion: must be a non-empty string`);
    else if (dataset.corpusVersion && q.corpusVersion !== dataset.corpusVersion) {
      errors.push(`${label}.corpusVersion: "${q.corpusVersion}" differs from dataset.corpusVersion "${dataset.corpusVersion}"`);
    }
    if (!SPLITS.includes(q.split)) errors.push(`${label}.split: must be one of ${SPLITS.join('|')}, got ${JSON.stringify(q.split)}`);
    if (!nonEmptyString(q.category)) errors.push(`${label}.category: must be a non-empty string`);
    if (!nonEmptyString(q.source)) errors.push(`${label}.source: must be a non-empty string`);
    if (!SOURCE_KINDS.includes(q.sourceKind)) {
      errors.push(`${label}.sourceKind: must be one of ${SOURCE_KINDS.join('|')}, got ${JSON.stringify(q.sourceKind)}`);
    }
    if (typeof q.annotated !== 'boolean') errors.push(`${label}.annotated: must be boolean`);
    if (!(q.answerable === null || typeof q.answerable === 'boolean')) {
      errors.push(`${label}.answerable: must be boolean or null (unknown); got ${JSON.stringify(q.answerable)}`);
    }
    if (q.annotated === true) {
      if (!nonEmptyString(q.annotationBasis)) errors.push(`${label}.annotationBasis: required non-empty string when annotated=true`);
      if (typeof q.answerable !== 'boolean') {
        errors.push(`${label}.answerable: annotated=true requires explicit boolean (use annotated=false or answerable=null for unlabeled)`);
      }
    } else if (q.annotated === false) {
      if (typeof q.answerable === 'boolean') {
        warnings.push(`${label}: annotated=false with answerable=${q.answerable}; treated as unknown/unlabeled by metrics`);
      }
      if (q.annotationBasis !== undefined && !nonEmptyString(q.annotationBasis)) {
        errors.push(`${label}.annotationBasis: must be a non-empty string when present`);
      }
    }
    if (q.annotationBasis === '') errors.push(`${label}.annotationBasis: must not be empty`);

    validateExtendedFields(q, label);

    const relevantItems = checkIdList(errors, { value: q.relevantItemIds, field: 'relevantItemIds', path: label, known: itemIds, knownLabel: 'item' });
    const relevantChunks = checkIdList(errors, { value: q.relevantChunkIds, field: 'relevantChunkIds', path: label, known: chunkIds, knownLabel: 'chunk' });
    validateGrades(errors, { query: q, path: label, itemIds, chunkIds });

    if (q.answerable === true && q.annotated !== false && relevantItems.length === 0 && relevantChunks.length === 0) {
      const hasGrades = isPlainObject(q.relevanceGrades) && Object.keys(q.relevanceGrades).length > 0;
      if (!hasGrades) errors.push(`${label}: answerable=true requires non-empty relevantItemIds or relevantChunkIds`);
    }
    if (q.answerable === false && q.annotated !== false && (relevantItems.length > 0 || relevantChunks.length > 0)) {
      errors.push(`${label}: answerable=false must not list relevantItemIds/relevantChunkIds`);
    }

    for (const field of ['distractorItemIds', 'staleDistractorIds', 'conflictItemIds']) {
      if (q[field] !== undefined) {
        const list = checkIdList(errors, { value: q[field], field, path: label, known: itemIds, knownLabel: 'item' });
        for (const id of list) {
          if (field === 'staleDistractorIds' && Array.isArray(q.relevantItemIds) && q.relevantItemIds.includes(id)) {
            warnings.push(`${label}.${field}: id "${id}" is also in relevantItemIds`);
          }
        }
      }
    }

    if (dataset.synthetic === true && q.sourceKind !== 'synthetic' && q.sourceKind !== undefined) {
      warnings.push(`${label}.sourceKind: "${q.sourceKind}" inside synthetic dataset`);
    }

    // Real data provenance/desensitization gates (synthetic queries skip).
    if (q.sourceKind === 'real_desensitized' || q.sourceKind === 'human_confirmed') {
      const d = validateDesensitization(q, label);
      for (const e of d.errors) errors.push(e);
      for (const w of d.warnings) warnings.push(w);
    }

    splits[q.split] = (splits[q.split] ?? 0) + 1;
    categories[q.category] = (categories[q.category] ?? 0) + 1;
    sourceKinds[q.sourceKind] = (sourceKinds[q.sourceKind] ?? 0) + 1;
    const layer = resolveSourceLayer(q);
    layers[layer] = (layers[layer] ?? 0) + 1;
    if (q.annotated === false) unlabeled += 1;
    else if (q.answerable === true) answerable += 1;
    else if (q.answerable === false) unanswerable += 1;
    else unlabeled += 1;
  });

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    summary: {
      datasetId: dataset.datasetId ?? null,
      schemaVersion: dataset.schemaVersion ?? null,
      corpusVersion: dataset.corpusVersion ?? null,
      synthetic: dataset.synthetic === true,
      queries: queries.length,
      splits,
      categories,
      sourceKinds,
      layers,
      annotationMethods,
      groups: groupSplits.size,
      answerability: { answerable, unanswerable, unlabeled },
      queryIds,
    },
  };
}

/**
 * Migrate a legacy phase01 query record to retrieval-dataset-1.
 * Legacy fields: expectedAnswerable(boolean), source('fixture'), reason, split,
 * distractorItemIds/staleDistractorIds/conflictItemIds.
 */
export function migrateLegacyQuery(legacy, { corpusVersion, datasetSynthetic = true } = {}) {
  if (!isPlainObject(legacy)) throw new TypeError('legacy query must be an object');
  if (!nonEmptyString(corpusVersion)) throw new TypeError('corpusVersion is required');
  const relevantItemIds = Array.isArray(legacy.relevantItemIds) ? [...legacy.relevantItemIds] : [];
  const relevantChunkIds = Array.isArray(legacy.relevantChunkIds) ? [...legacy.relevantChunkIds] : [];
  const answerable = typeof legacy.answerable === 'boolean'
    ? legacy.answerable
    : typeof legacy.expectedAnswerable === 'boolean' ? legacy.expectedAnswerable : null;
  const relevanceGrades = {
    items: Object.fromEntries(relevantItemIds.map((id) => [id, 1])),
    chunks: Object.fromEntries(relevantChunkIds.map((id) => [id, 1])),
  };
  const out = {
    id: legacy.id,
    query: legacy.query,
    corpusVersion,
    relevantItemIds,
    relevantChunkIds,
    relevanceGrades,
    answerable,
    category: legacy.category,
    source: legacy.source ?? 'fixture',
    split: legacy.split,
    annotationBasis: answerable === null || legacy.annotated === false ? 'unlabeled' : 'synthetic_handcrafted',
    annotated: legacy.annotated === false ? false : answerable !== null,
    sourceKind: datasetSynthetic ? 'synthetic' : (legacy.sourceKind ?? 'real_desensitized'),
  };
  for (const field of ['reason', 'distractorItemIds', 'staleDistractorIds', 'conflictItemIds']) {
    if (legacy[field] !== undefined) out[field] = legacy[field];
  }
  return out;
}

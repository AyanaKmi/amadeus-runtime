// Deterministic low-cost query rewriting for H7 / multi-query experiments.
//
// Always retains the original query as a variant. No LLM calls, no hidden
// external model. Variants are explainable:
//   - identifier decomposition (separator/camelCase splitting)
//   - CJK/Latin/Japanese script boundary spacing
//   - existing generic abbreviation/alias expansion (small technical map)
//   - token/keyword phrase splitting
// Deduplication and deterministic ordering make results reproducible.

import { normalizeQuery, tokenizeSearch, DEFAULT_SCORING } from '../../../src/bot/corpus/query-analysis.js';
import { extractKeyIdentifiers, identifierCoverageForText } from './identifier-protection.mjs';

// Small generic technical abbreviation map (not fixture-specific answers).
export const GENERIC_ALIASES = Object.freeze({
  api: 'application programming interface',
  cli: 'command line interface',
  config: 'configuration',
  cfg: 'configuration',
  err: 'error',
  env: 'environment',
  auth: 'authentication',
  db: 'database',
  docs: 'documentation',
  min: 'minimum',
  max: 'maximum',
  sync: 'synchronization',
  auto: 'automatic',
  params: 'parameters',
  spec: 'specification',
  repo: 'repository',
  dir: 'directory',
  pkg: 'package',
  prev: 'previous',
  info: 'information',
});

function splitCamelWord(word) {
  return String(word)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase();
}

export function decomposeIdentifier(raw) {
  const text = String(raw ?? '');
  const parts = [];
  const pieces = text.split(/[._:/-]+/).filter(Boolean);
  for (const piece of pieces) {
    const camel = splitCamelWord(piece).trim();
    if (camel) parts.push(camel);
  }
  return [...new Set(parts.filter(Boolean))].join(' ');
}

function separateScripts(text) {
  return String(text ?? '')
    .replace(/([\u3400-\u9fff\u3040-\u30ff])([A-Za-z0-9])/g, '$1 $2')
    .replace(/([A-Za-z0-9])([\u3400-\u9fff\u3040-\u30ff])/g, '$1 $2')
    .replace(/([a-zA-Z])(\d)/g, '$1 $2')
    .replace(/(\d)([a-zA-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

function keyTokenVariant(query) {
  const terms = tokenizeSearch(query, DEFAULT_SCORING);
  const unique = [];
  const seen = new Set();
  for (const term of terms) {
    const t = String(term);
    if (!t || seen.has(t)) continue;
    seen.add(t);
    unique.push(t);
  }
  return unique.join(' ');
}

function expandAliases(query) {
  const tokens = String(query ?? '').match(/[A-Za-z][A-Za-z0-9_-]*/g) ?? [];
  const found = [];
  const expansions = new Map();
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(GENERIC_ALIASES, lower)) {
      const expansion = GENERIC_ALIASES[lower];
      if (!String(query).toLowerCase().includes(expansion)) {
        found.push({ token, expansion });
        expansions.set(lower, expansion);
      }
    }
  }
  if (!found.length) return { text: null, expansions: [] };
  // Append expansions rather than deleting the original token, keeping the
  // original query meaning intact.
  const suffix = found.map((f) => f.expansion).join(' ');
  return { text: `${query} ${suffix}`, expansions: found };
}

/**
 * Rewrite a query deterministically into variants including the original.
 * @returns {{original: string, variants: Array<{text:string, kind:string, order:number}>,
 *   identifiers: Array, originalRetained: boolean, drift: {variantCount:number, novelIdentifiers:string[]}}}
 */
export function rewriteQuery(query, { entities = [], maxVariants = 4, includeTokenVariant = true } = {}) {
  const original = String(query ?? '').trim();
  const identifiers = extractKeyIdentifiers(original, { entities });
  const variants = [];
  const seen = new Set();
  const add = (text, kind) => {
    const cleaned = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!cleaned) return false;
    const key = normalizeQuery(cleaned);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    variants.push({ text: cleaned, kind, order: variants.length });
    return true;
  };
  add(original, 'original');

  // 1) Identifier decomposition: replace each key identifier with its
  // separator/camel components (whole span also kept in original variant).
  if (identifiers.length) {
    let decomposed = original;
    for (const id of identifiers) {
      const parts = decomposeIdentifier(id.raw);
      if (!parts) continue;
      const pattern = new RegExp(id.raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
      decomposed = decomposed.replace(pattern, parts);
    }
    add(decomposed, 'identifier_decomposition');
  }

  // 2) Script boundary spacing + generic alias expansion.
  if (variants.length < maxVariants) {
    const spaced = separateScripts(original);
    const alias = expandAliases(spaced);
    if (alias.text) add(alias.text, 'script_alias_expansion');
    else if (spaced !== original) add(spaced, 'script_spacing');
  }

  // 3) Explainable keyword/phrase token variant (original terms only).
  if (includeTokenVariant && variants.length < maxVariants) {
    const tokens = keyTokenVariant(original);
    if (tokens && normalizeQuery(tokens) !== normalizeQuery(original)) add(tokens, 'token_phrase_split');
  }
  const limited = variants.slice(0, Math.max(1, maxVariants));
  const originalIdSet = new Set(identifiers.map((i) => i.normalized));
  const allowedTerms = new Set(tokenizeSearch(original, DEFAULT_SCORING).map((t) => String(t).toLowerCase()));
  for (const id of identifiers) {
    for (const part of decomposeIdentifier(id.raw).split(/\s+/)) if (part) allowedTerms.add(part);
  }
  const novelIdentifiers = new Set();
  for (const variant of limited) {
    for (const id of extractKeyIdentifiers(variant.text, { entities })) {
      if (!originalIdSet.has(id.normalized)) {
        // A decomposed camel fragment is only flagged if it is a genuinely new
        // technical identifier shape; ordinary split words are not drift.
        const words = id.raw.normalize('NFKC').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
        const derivedWords = words.length > 0 && words.every((w) => allowedTerms.has(w));
        if (!derivedWords && id.kind !== 'camel' && id.kind !== 'alphanumeric' && id.kind !== 'token') {
          novelIdentifiers.add(id.raw);
        }
      }
    }
  }
  for (const id of identifiers) {
    const present = limited.some((v) => identifierCoverageForText(v.text, [id]).coverage === 1);
    if (!present) novelIdentifiers.add(`missing:${id.raw}`);
  }
  return {
    original,
    variants: limited,
    identifiers,
    originalRetained: limited[0]?.kind === 'original' && limited[0]?.text === original,
    drift: {
      variantCount: limited.length,
      novelIdentifiers: [...novelIdentifiers],
      drifted: novelIdentifiers.size > 0,
    },
    aliasMapVersion: 'generic-technical-aliases-v1',
  };
}

export function rewriteStats(rewrites) {
  const counts = {};
  let totalVariants = 0;
  let drifted = 0;
  for (const r of rewrites) {
    totalVariants += r.variants.length;
    if (r.drift.drifted) drifted += 1;
    for (const v of r.variants) counts[v.kind] = (counts[v.kind] ?? 0) + 1;
  }
  return {
    queries: rewrites.length,
    totalVariants,
    meanVariantsPerQuery: rewrites.length ? totalVariants / rewrites.length : 0,
    originalRetainedRate: rewrites.length ? rewrites.filter((r) => r.originalRetained).length / rewrites.length : null,
    driftedQueries: drifted,
    driftRate: rewrites.length ? drifted / rewrites.length : null,
    variantKinds: counts,
  };
}

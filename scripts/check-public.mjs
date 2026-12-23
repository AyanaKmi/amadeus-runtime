#!/usr/bin/env node
/**
 * Public repository self-check (zero-dependency Node ESM).
 *
 * Usage: node scripts/check-public.mjs [--root <dir>] [--json]
 * (npm script: "check:public": "node scripts/check-public.mjs")
 *
 * Checks:
 * 1. Generic public safety scan of every text file in the public tree: credential
 *    shapes, non-public absolute path shapes, internal service URLs, realistic
 *    account formats and structural identity-default rules. Environment-specific
 *    exact identifier rules are enforced by the release packaging pipeline, not
 *    by this public self-check.
 * 2. Markdown relative link/image targets resolve to existing files/dirs
 *    (anchors are not validated; external URLs, anchors and mailto are skipped).
 * 3. Static relative imports (JS/TS/JSX and Vue <script> blocks) resolve to a
 *    file inside the public tree; logical: source ids may not be imported.
 * 4. Source references: real `src/...` paths resolve to a public file or are
 *    listed as registered provenance (non-public modules referenced by exported
 *    catalog metadata); unknown shape-valid paths are errors. `logical:` ids are
 *    validated and never treated as file paths.
 * 5. Required entry points exist (docs, examples, package metadata, tests dir).
 * 6. Root package.json scripts: warns when check:public itself is not wired.
 *
 * Skips .git, node_modules, dist, coverage and .vite. Reads only the target
 * public tree and never writes files. Exit 0 = pass, 1 = findings.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  if (i === -1) return null;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith('--')) throw new Error(`missing value for ${flag}`);
  return v;
}

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write('Usage: node scripts/check-public.mjs [--root <dir>] [--json]\n');
  process.exit(0);
}
const ROOT = path.resolve(argValue(argv, '--root') ?? SCRIPT_ROOT);
const JSON_OUT = argv.includes('--json');

// ---------------------------------------------------------------------------
// Generic public safety rules. These patterns must stay environment-neutral:
// no real personal names/accounts, workspace paths, project or provider names,
// environment variables, or repository/source paths. Environment-specific
// exact identifier rules belong to the release packaging pipeline.
// ---------------------------------------------------------------------------
const RULE = (id, code, re, extra = {}) => ({ id, code, re, ...extra });

const FORBIDDEN_RULES = [
  // ---- generic non-public path shapes ----
  RULE('personal-user-dir', 'PRIVATE_PATH_REFERENCE', /[A-Za-z]:[\\/]+Users[\\/]+/),
  RULE('personal-unix-home', 'PRIVATE_PATH_REFERENCE', /(?:^|[\s'"`(=])\/(?:home|Users)\/[A-Za-z0-9_.-]+\//),

  // ---- credential / token formats ----
  RULE('secret-openai-sk', 'SCAN_FORBIDDEN', /\bsk-[A-Za-z0-9_-]{20,}/),
  RULE('secret-github-token', 'SCAN_FORBIDDEN', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/),
  RULE('secret-aws-access-key', 'SCAN_FORBIDDEN', /\bAKIA[0-9A-Z]{16}\b/),
  RULE('secret-slack-token', 'SCAN_FORBIDDEN', /\bxox[baprs]-[A-Za-z0-9-]{10,}/),
  RULE('secret-google-api-key', 'SCAN_FORBIDDEN', /\bAIza[0-9A-Za-z_-]{30,}/),
  RULE('secret-private-key-block', 'SCAN_FORBIDDEN', /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/),
  RULE('secret-bearer-token', 'SCAN_FORBIDDEN', /\bBearer\s+[A-Za-z0-9._-]{20,}/),
  RULE('secret-assignment', 'SCAN_FORBIDDEN', /(?<![A-Za-z0-9_$])(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|secret|password|passwd|token)\s*[:=]\s*['"][^'"\s]{12,}['"]/i),

  // ---- internal service URLs ----
  // Localhost/127.0.0.1 development URLs are not flagged; only RFC1918 private
  // IP literals and internal-only hostnames are.
  RULE('internal-url-host', 'SCAN_FORBIDDEN', /https?:\/\/(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?::\d+)?/i),
  RULE('internal-url-domain', 'SCAN_FORBIDDEN', /https?:\/\/[A-Za-z0-9.-]+\.(?:internal|corp|lan|local)(?::\d+)?(?![A-Za-z0-9.-])/i),

  // ---- realistic account formats ----
  RULE('account-qq-number', 'SCAN_FORBIDDEN', /(?:QQ\s*(?:号|群号)?|群号?)\s*[:：=]\s*\d{5,12}/),
  RULE('account-email', 'SCAN_FORBIDDEN', /[A-Za-z0-9._%+-]+@(?!example\.|example\b|test\.|localhost|invalid\b)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/),

  // ---- sensitive identity defaults (structural, no literal identity list) ----
  RULE('sensitive-default-untrusted-uids', 'SCAN_FORBIDDEN', /\b(?:DEFAULT_UNTRUSTED_UIDS|untrustedUids)\b\s*[:=]\s*(?:Object\.freeze\s*\(\s*)?\[\s*(?:['"]\d{5,20}['"]\s*,?\s*)+\]/, { multiline: true })
];

// ---------------------------------------------------------------------------
// Source reference policy.
//
// The exported catalogs (model config / AI task / tool descriptions) reference
// modules that are not part of the public tree as static provenance metadata.
// A reference that is not a public file is only accepted when it is explicitly
// listed here as registered provenance (the release packaging pipeline
// re-checks the same refs and rejects refs that are unresolved). This list
// contains only neutral module paths and no personal, workspace, project or
// provider identifiers. Anything else that looks like a source path must
// resolve in this public tree.
// ---------------------------------------------------------------------------
const REGISTERED_SOURCE_PROVENANCE = new Set([
  'src/bot/archive/day-digest.js',
  'src/bot/chat/config-policy.js',
  'src/bot/chat/dsh-fallback-tools.js',
  'src/bot/chat/forward-summary-service.js',
  'src/bot/chat/image-search-tools.js',
  'src/bot/chat/message-ingress.js',
  'src/bot/chat/orchestrator.js',
  'src/bot/chat/personality-tools.js',
  'src/bot/chat/triggers/image-judgement.js',
  'src/bot/chat/triggers/service.js',
  'src/bot/chat/visual-tools.js',
  'src/bot/content/reminders.js',
  'src/bot/corpus/proposals.js',
  'src/bot/corpus/runtime.js',
  'src/bot/media/asset-transform.js',
  'src/bot/media/image-search.js',
  'src/bot/needs/service.js',
  'src/bot/observation/service.js',
  'src/bot/privacy/prompt-review.js',
  'src/bot/privacy/service.js',
  'src/bot/roles/personality-service.js',
  'src/bot/roles/service.js',
  'src/bot/runtime-docs/service.js',
  'src/bot/vision/executor.js',
  'src/bot/vision/provider.js',
  'src/bot/vision/result.js',
  'src/bot/vision/task.js',
  'src/capabilities/avtool/jobs.js',
  'src/capabilities/avtool/transcript-api.js',
  'src/capabilities/files/artifact-delivery.js',
  'src/capabilities/files/shared-file-intake.js',
  'src/capabilities/files/shared-file-text-reader.js',
  'src/capabilities/media/video-reader.js',
  'src/capabilities/network/bilibili-research.js',
  'src/capabilities/network/bilibili-summary.js',
  'src/capabilities/network/web-search.js',
  'src/models/deepseek-model-review.js',
  'src/models/greeting.js',
  'src/models/notification-summary.js',
  'src/models/personality-research.js',
  'src/models/prompt-catalog.js',
  'src/models/prompt-fixtures.js',
  'src/models/prompt-sample-run.js',
  'src/models/vision-scan.js',
  'src/observability/background-model.js',
  'src/runtime/app.js',
  'src/runtime/config.js',
  'src/runtime/config-descriptors.js',
  'src/runtime/dsh-fallback.js',
  'src/runtime/expression-pilot.js',
  'src/subscriptions/analysis.js',
  'src/subscriptions/index.js',
  'src/tasks/dsh-fallback/policy.js',
  'src/tasks/dsh-fallback/service.js',
  'src/tasks/notification-organizer.js',
  'src/tasks/task-bridge.js'
]);

const LOGICAL_SOURCE_RE = /^logical:[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9._-]*)*(?:#[\w.#]+)?$/;
const LOGICAL_TOKEN_RE = /(?<![A-Za-z0-9_])logical:[A-Za-z0-9_./#-]+/g;
const REF_EXT = '(?:js|mjs|cjs|ts|tsx|json|md)';
const BARE_SOURCE_REF_RE = new RegExp(`(?<![A-Za-z0-9_./-])((?:src|ui)\\/[A-Za-z0-9_./-]+\\.${REF_EXT})(?:#([\\w.#]+))?`, 'g');
const ROOT_SOURCE_REF_RE = new RegExp(`(?<![A-Za-z0-9_./-])\\/((?:src|ui)\\/[A-Za-z0-9_./-]+\\.${REF_EXT})(?:#([\\w.#]+))?`, 'g');

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'coverage', '.vite']);
const REQUIRED_FILES = [
  'package.json',
  'package-lock.json',
  'README.md',
  'ARCHITECTURE.md',
  'LICENSE',
  '.gitignore',
  'docs/README.md',
  'docs/getting-started.md',
  'examples/smoke.mjs'
];
const REQUIRED_DIRS = ['src', 'test', 'examples', 'docs', '.github'];

const errors = [];
const warnings = [];
const record = (list, code, rel, message, extra = {}) => {
  const item = { code, path: rel, message, ...extra };
  list.push(item);
};

function isBinary(buf) {
  if (buf.includes(0)) return true;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return false;
  } catch {
    return true;
  }
}

function walk(dirAbs, relDir, files, symlinks) {
  let entries;
  try {
    entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  } catch (err) {
    record(errors, 'FS_ERROR', relDir || '.', `cannot read directory (${err.code ?? 'error'})`);
    return;
  }
  for (const entry of entries) {
    if (entry.name === '.git') continue;
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    const abs = path.join(dirAbs, entry.name);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch (err) {
      record(errors, 'FS_ERROR', rel, `cannot stat entry (${err.code ?? 'error'})`);
      continue;
    }
    if (st.isSymbolicLink()) {
      symlinks.push(rel);
      record(errors, 'SYMLINK', rel, 'symbolic link or junction is not allowed in the public repository');
      continue;
    }
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(abs, rel, files, symlinks);
    } else if (st.isFile()) {
      files.push({ path: rel, abs });
    }
  }
}

const files = [];
const symlinks = [];
walk(ROOT, '', files, symlinks);
const fileSet = new Set(files.map((f) => f.path));

// ---- 1. generic public safety scan ---------------------------------------
for (const file of files) {
  let buf;
  try {
    buf = fs.readFileSync(file.abs);
  } catch (err) {
    record(errors, 'FS_ERROR', file.path, `cannot read file (${err.code ?? 'error'})`);
    continue;
  }
  if (isBinary(buf)) continue;
  const lines = buf.toString('utf8').split(/\r?\n/);
  for (const rule of FORBIDDEN_RULES) {
    if (rule.multiline) {
      const match = rule.re.exec(buf.toString('utf8'));
      if (!match) continue;
      const line = buf.toString('utf8').slice(0, match.index).split(/\r?\n/).length;
      record(errors, rule.code, file.path, `${rule.id}: forbidden public content`, { rule: rule.id, line });
      continue;
    }
    for (let i = 0; i < lines.length; i += 1) {
      if (!rule.re.test(lines[i])) continue;
      record(errors, rule.code, file.path, `${rule.id}: forbidden public content`, { rule: rule.id, line: i + 1 });
      break; // one hit per rule per file is enough for the public self-check
    }
  }
}

// ---- 2. markdown relative links ------------------------------------------
function stripMarkdownCode(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  let inFence = false;
  let fenceMarker = '';
  for (const line of lines) {
    const m = line.match(/^\s*(```+|~~~+)/);
    if (m) {
      if (!inFence) {
        inFence = true;
        fenceMarker = m[1][0];
        out.push('');
        continue;
      }
      if (m[1][0] === fenceMarker) {
        inFence = false;
        out.push('');
        continue;
      }
    }
    if (inFence) {
      out.push('');
      continue;
    }
    out.push(line.replace(/`[^`]*`/g, (s) => ' '.repeat(s.length)));
  }
  return out;
}

function checkMarkdown(rel, text) {
  const lines = stripMarkdownCode(text);
  const targets = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const linkRe = /!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
    let m;
    while ((m = linkRe.exec(line)) !== null) targets.push({ target: m[1], line: i + 1 });
    const defRe = /^\s{0,3}\[[^\]]+\]:\s*<?(\S+?)>?(?:\s|$)/;
    const d = line.match(defRe);
    if (d) targets.push({ target: d[1], line: i + 1 });
  }
  for (const { target, line } of targets) {
    let t = target.trim();
    if (!t) continue;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(t)) continue; // http:, https:, mailto:, ...
    if (t.startsWith('//')) continue;
    try {
      t = decodeURIComponent(t);
    } catch {
      // keep raw
    }
    const hashAt = t.indexOf('#');
    const pathPart = (hashAt === -1 ? t : t.slice(0, hashAt)).trim();
    if (!pathPart) continue; // anchor-only link
    const clean = pathPart.split('?')[0];
    let abs;
    if (clean.startsWith('/')) abs = path.resolve(ROOT, clean.replace(/^\/+/, ''));
    else abs = path.resolve(path.dirname(path.join(ROOT, ...rel.split('/'))), clean);
    const relToRoot = path.relative(ROOT, abs);
    if (relToRoot === '..' || relToRoot.startsWith('..' + path.sep) || path.isAbsolute(relToRoot)) {
      record(errors, 'BROKEN_LINK', rel, `markdown relative link target escapes the public tree: ${target}`, { line, target });
      continue;
    }
    let stat = null;
    try {
      stat = fs.statSync(abs);
    } catch {
      stat = null;
    }
    if (!stat) {
      record(errors, 'BROKEN_LINK', rel, `markdown relative link target does not exist: ${target}`, { line, target });
    } else if (clean.endsWith('/') && !stat.isDirectory()) {
      record(errors, 'BROKEN_LINK', rel, `markdown link expects a directory: ${target}`, { line, target });
    }
  }
}

// ---- 2a. static relative imports -----------------------------------------
function sanitizeForImportScan(source) {
  const n = source.length;
  let out = '';
  let i = 0;
  const strings = [];
  const blankUntilNewline = () => {
    while (i < n && source[i] !== '\n') { out += ' '; i += 1; }
  };
  const blankBlockComment = () => {
    while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
      out += source[i] === '\n' ? '\n' : ' ';
      i += 1;
    }
    if (i < n) { out += '  '; i += 2; }
  };
  const copyString = (quote) => {
    i += 1;
    let raw = '';
    while (i < n) {
      const ch = source[i];
      if (ch === '\\') { raw += ch + (source[i + 1] ?? ''); i += 2; continue; }
      if (ch === quote) { i += 1; break; }
      if (ch === '\n') { i += 1; break; }
      raw += ch;
      i += 1;
    }
    const token = `__STR_${strings.length}__`;
    strings.push(raw);
    out += `'${token}'`;
  };
  const codeExpression = () => {
    let depth = 1;
    while (i < n && depth > 0) {
      const c = source[i];
      const d = source[i + 1];
      if (c === '{') { depth += 1; out += c; i += 1; }
      else if (c === '}') { depth -= 1; out += c; i += 1; }
      else if (c === '/' && d === '/') { out += '  '; i += 2; blankUntilNewline(); }
      else if (c === '/' && d === '*') { out += '  '; i += 2; blankBlockComment(); }
      else if (c === "'" || c === '"') copyString(c);
      else if (c === '`') templateLiteral();
      else { out += c; i += 1; }
    }
  };
  function templateLiteral() {
    out += '`';
    i += 1;
    while (i < n) {
      const ch = source[i];
      if (ch === '\\') {
        const next = source[i + 1];
        out += ' ' + (next === '\n' ? '\n' : ' ');
        i += 2;
        continue;
      }
      if (ch === '`') { out += '`'; i += 1; break; }
      if (ch === '$' && source[i + 1] === '{') {
        out += '${'; i += 2; codeExpression(); continue;
      }
      out += ch === '\n' ? '\n' : ' ';
      i += 1;
    }
  }
  while (i < n) {
    const c = source[i];
    const d = source[i + 1];
    if (c === '/' && d === '/') { out += '  '; i += 2; blankUntilNewline(); }
    else if (c === '/' && d === '*') { out += '  '; i += 2; blankBlockComment(); }
    else if (c === "'" || c === '"') copyString(c);
    else if (c === '`') templateLiteral();
    else { out += c; i += 1; }
  }
  return { code: out, strings };
}

const IMPORT_PATTERNS = [
  { kind: 'static-import', re: /\bimport\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?(['"])([^'"]+)\1/g },
  { kind: 'static-export', re: /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^}]*\})\s+from\s*(['"])([^'"]+)\1/g },
  { kind: 'dynamic-import', re: /(?<![.\w$])import\s*\(\s*(['"])([^'"]+)\1\s*\)/g },
  { kind: 'require', re: /(?<![.\w$])require\s*\(\s*(['"])([^'"]+)\1\s*\)/g },
  { kind: 'require-resolve', re: /(?<![.\w$])require\.resolve\s*\(\s*(['"])([^'"]+)\1\s*\)/g }
];

function extractImportSpecifiers(source, baseLine = 0) {
  const { code, strings } = sanitizeForImportScan(source);
  const lineStarts = [0];
  for (let i = 0; i < code.length; i += 1) if (code[i] === '\n') lineStarts.push(i + 1);
  const lineOf = (index) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (lineStarts[mid] <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const resolveToken = (token) => {
    const m = /^__STR_(\d+)__$/.exec(token);
    return m ? (strings[Number(m[1])] ?? '') : token;
  };
  const found = [];
  const seen = new Set();
  for (const { kind, re } of IMPORT_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(code)) !== null) {
      const specifier = resolveToken(m[2]);
      const line = lineOf(m.index) + baseLine - 1;
      const key = `${kind}|${specifier}|${line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ specifier, kind, line });
    }
  }
  found.sort((a, b) => a.line - b.line || (a.specifier < b.specifier ? -1 : 1));
  return found;
}

function isRelativeSpecifier(specifier) {
  return specifier.startsWith('./') || specifier.startsWith('../');
}

const IMPORT_EXTENSIONS = ['.js', '.mjs', '.cjs', '.json', '.ts', '.mts', '.cts', '.jsx', '.tsx', '.vue', '.css'];
const IMPORT_INDEX_FILES = ['index.js', 'index.mjs', 'index.cjs', 'index.json', 'index.ts', 'index.vue', 'index.jsx', 'index.tsx'];

function resolveRelativeSpecifier(importerRel, specifier, set) {
  const raw = specifier.split(/[?#]/)[0];
  if (!raw) return { resolved: null, escaped: false };
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(importerRel), raw));
  if (base === '..' || base.startsWith('../') || base.startsWith('/')) return { resolved: null, escaped: true };
  const candidates = [];
  const push = (c) => { if (c && !candidates.includes(c)) candidates.push(c); };
  push(base);
  for (const ext of IMPORT_EXTENSIONS) push(base + ext);
  for (const idx of IMPORT_INDEX_FILES) push(path.posix.join(base, idx));
  return { resolved: candidates.find((c) => set.has(c)) ?? null, escaped: false };
}

function lineAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) if (text[i] === '\n') line += 1;
  return line;
}

function importBlocks(filePath, text) {
  if (!/\.vue$/i.test(filePath)) return [{ text, startLine: 1 }];
  const blocks = [];
  const re = /<script\b[^>]*>([\s\S]*?)<\/script[^>]*>/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const contentStart = text.indexOf('>', m.index) + 1;
    blocks.push({ text: m[1], startLine: lineAt(text, contentStart) });
  }
  return blocks;
}

for (const file of files) {
  if (!/\.(?:js|mjs|cjs|ts|tsx|jsx|vue)$/i.test(file.path)) continue;
  let text;
  try {
    text = fs.readFileSync(file.abs, 'utf8');
  } catch (err) {
    record(errors, 'FS_ERROR', file.path, `cannot read script file for import scan (${err.code ?? 'error'})`);
    continue;
  }
  for (const block of importBlocks(file.path, text)) {
    for (const imp of extractImportSpecifiers(block.text, block.startLine)) {
      const spec = imp.specifier;
      if (spec.startsWith('logical:')) {
        record(errors, 'SOURCE_REF_LOGICAL_IMPORT', file.path, `logical source id cannot be imported as a module: ${spec}`, { line: imp.line });
        continue;
      }
      if (/^(?:src|ui)\//.test(spec)) {
        record(errors, 'UNRESOLVED_IMPORT', file.path, `${imp.kind} '${spec}' uses a root-qualified source path that is not a relative import`, { line: imp.line, specifier: spec });
        continue;
      }
      if (!isRelativeSpecifier(spec)) continue;
      const { resolved, escaped } = resolveRelativeSpecifier(file.path, spec, fileSet);
      if (!resolved) {
        record(errors, 'UNRESOLVED_IMPORT', file.path, `${imp.kind} '${spec}' does not resolve to a file in the public tree${escaped ? ' (escapes the public tree)' : ''}`, { line: imp.line, specifier: spec });
      }
    }
  }
}

// ---- 2b. source references -----------------------------------------------
function nearestPackageRoot(fileRel) {
  let dir = path.posix.dirname(fileRel);
  if (dir === '.') dir = '';
  while (true) {
    const pkg = dir ? path.join(ROOT, ...dir.split('/'), 'package.json') : path.join(ROOT, 'package.json');
    if (fs.existsSync(pkg)) return dir;
    if (!dir) return '';
    dir = path.posix.dirname(dir);
    if (dir === '.') dir = '';
  }
}

function blankFencedCode(text) {
  const lines = text.split(/\r?\n/);
  let inFence = false;
  let marker = '';
  return lines.map((line) => {
    const m = line.match(/^\s*(```+|~~~+)/);
    if (m) {
      if (!inFence) { inFence = true; marker = m[1][0]; return ''; }
      if (m[1][0] === marker) { inFence = false; return ''; }
    }
    return inFence ? '' : line;
  }).join('\n');
}

function extractSourceReferences(text, filePath) {
  const source = /\.md$/i.test(filePath) ? blankFencedCode(text) : text;
  const found = [];
  const rawLine = (index) => {
    let line = 1;
    for (let i = 0; i < index; i += 1) if (source[i] === '\n') line += 1;
    return line;
  };
  for (const m of source.matchAll(BARE_SOURCE_REF_RE)) {
    found.push({ kind: 'path', raw: m[0], path: m[1], line: rawLine(m.index), rootRelative: false });
  }
  for (const m of source.matchAll(ROOT_SOURCE_REF_RE)) {
    found.push({ kind: 'path', raw: m[0], path: m[1], line: rawLine(m.index), rootRelative: true });
  }
  for (const m of source.matchAll(LOGICAL_TOKEN_RE)) {
    found.push({ kind: 'logical', raw: m[0], line: rawLine(m.index) });
  }
  return found;
}

for (const file of files) {
  let text;
  try {
    text = fs.readFileSync(file.abs, 'utf8');
  } catch (err) {
    record(errors, 'FS_ERROR', file.path, `cannot read file for source-reference scan (${err.code ?? 'error'})`);
    continue;
  }
  for (const ref of extractSourceReferences(text, file.path)) {
    if (ref.kind === 'logical') {
      if (!LOGICAL_SOURCE_RE.test(ref.raw)) {
        record(errors, 'SOURCE_REF_INVALID_LOGICAL', file.path, `malformed logical source identifier: ${ref.raw}`, { line: ref.line });
      }
      continue;
    }
    if (ref.rootRelative) {
      const base = nearestPackageRoot(file.path);
      const candidate = base ? `${base}/${ref.path}` : ref.path;
      if (!fileSet.has(candidate)) {
        record(errors, 'SOURCE_REF_UNRESOLVED', file.path, `source reference '${candidate}' does not exist in the public tree`, { line: ref.line });
      }
      continue;
    }
    if (fileSet.has(ref.path) || REGISTERED_SOURCE_PROVENANCE.has(ref.path)) continue;
    record(errors, 'SOURCE_REF_UNRESOLVED', file.path, `source reference '${ref.path}' is neither a public file nor listed registered provenance`, { line: ref.line });
  }
}

for (const file of files) {
  if (!/\.md$/i.test(file.path)) continue;
  let text;
  try {
    text = fs.readFileSync(file.abs, 'utf8');
  } catch (err) {
    record(errors, 'FS_ERROR', file.path, `cannot read markdown file (${err.code ?? 'error'})`);
    continue;
  }
  checkMarkdown(file.path, text);
}

// ---- 3. required entry points --------------------------------------------
for (const rel of REQUIRED_FILES) {
  if (!fileSet.has(rel)) record(errors, 'REQUIRED_ENTRY_MISSING', rel, 'required public entry file is missing');
}
for (const rel of REQUIRED_DIRS) {
  let ok = false;
  try {
    ok = fs.statSync(path.join(ROOT, ...rel.split('/'))).isDirectory();
  } catch {
    ok = false;
  }
  if (!ok) record(errors, 'REQUIRED_ENTRY_MISSING', rel, 'required public entry directory is missing');
}

let pkg = null;
try {
  pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
} catch {
  record(errors, 'INVALID_PACKAGE_JSON', 'package.json', 'package.json is missing or not valid JSON');
}
if (pkg && typeof pkg === 'object') {
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  if (typeof scripts.test !== 'string' || scripts.test.trim() === '') {
    record(errors, 'REQUIRED_SCRIPT_MISSING', 'package.json', 'package.json must define a non-empty "test" script');
  }
  if (typeof scripts.smoke !== 'string' || scripts.smoke.trim() === '') {
    record(warnings, 'REQUIRED_SCRIPT_MISSING', 'package.json', 'package.json does not define a "smoke" script');
  }
  if (typeof scripts['check:public'] !== 'string' || scripts['check:public'].trim() === '') {
    record(warnings, 'PACKAGE_SCRIPT_ABSENT', 'package.json', 'package.json is not wired to "check:public": "node scripts/check-public.mjs" yet');
  }
}

// ---- report ---------------------------------------------------------------
if (JSON_OUT) {
  const counts = {};
  for (const e of errors) counts[e.code] = (counts[e.code] ?? 0) + 1;
  process.stdout.write(
    JSON.stringify(
      {
        tool: 'check-public',
        ok: errors.length === 0,
        root: ROOT,
        errorCount: errors.length,
        warningCount: warnings.length,
        errorCounts: counts,
        errors,
        warnings
      },
      null,
      2
    ) + '\n'
  );
} else {
  process.stdout.write(`[check-public] ${errors.length === 0 ? 'PASS' : 'FAIL'} errors=${errors.length} warnings=${warnings.length} files=${files.length}\n`);
  for (const e of errors.slice(0, 200)) process.stderr.write(`  ERROR ${e.code} ${e.path}${e.line ? `:${e.line}` : ''} - ${e.message}\n`);
  if (errors.length > 200) process.stderr.write(`  ... ${errors.length - 200} more errors\n`);
  for (const w of warnings.slice(0, 20)) process.stdout.write(`  WARN ${w.code} ${w.path} - ${w.message}\n`);
}
process.exit(errors.length === 0 ? 0 : 1);

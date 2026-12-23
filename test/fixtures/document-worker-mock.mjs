// Mock document worker speaking amadeus-document-worker-1 over UTF-8 JSONL.
// Test-only fixture; controlled by argv mode and MOCK_COUNTER file.
import fs from 'node:fs';
import readline from 'node:readline';

const mode = process.argv[2] || 'normal';
const protocol = 'amadeus-document-worker-1';
const counterPath = process.env.MOCK_COUNTER || '';

function bumpCounter() {
  if (!counterPath) return 0;
  let current = 0;
  try { current = Number(fs.readFileSync(counterPath, 'utf8')) || 0; } catch { /* first use */ }
  fs.writeFileSync(counterPath, String(current + 1), 'utf8');
  return current;
}

function send(frame) {
  process.stdout.write(JSON.stringify(frame) + '\n');
}

const capabilities = {
  formats: {
    pdf: { available: true }, docx: { available: true },
    xlsx: { available: true }, pptx: { available: true }
  },
  markitdown: true
};
if (mode === 'unsupported-docx') {
  capabilities.formats.docx = { available: false, reason: 'extras missing' };
}

if (mode === 'startup-error') {
  const code = process.env.MOCK_ERROR_CODE || 'DEPENDENCY_MISSING';
  process.stdout.write(JSON.stringify({ event: 'error', protocol, ok: false, error: { code, message: 'mock startup failure' } }) + '\n',
    () => process.exit(1));
} else if (mode === 'startup-hang') {
  // Stay alive without ready until the client startup timeout kills us.
} else if (mode === 'garbage-startup') {
  process.stdout.write('this is not json\n');
} else if (mode === 'invalid-ready') {
  send({ event: 'ready', protocol, capabilities: null, pid: process.pid });
} else if (mode === 'stderr-flood') {
  process.stderr.write(('stderr-line ' + 'X'.repeat(200) + '\n').repeat(120));
  send({ event: 'ready', protocol, capabilities, pid: process.pid });
} else {
  send({ event: 'ready', protocol, capabilities, pid: process.pid });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  if (!line.trim()) return;
  let frame;
  try { frame = JSON.parse(line); } catch {
    send({ id: null, ok: false, error: { code: 'INVALID_JSON', message: 'bad json' } });
    return;
  }
  const { id, method, params = {} } = frame;
  if (method === 'shutdown') {
    send({ id, ok: true, result: { shutdown: true } });
    rl.close();
    process.stdin.end();
    process.exit(0);
  }
  if (method === 'health') {
    send({ id, ok: true, result: { protocol, status: 'ready', pid: process.pid } });
    return;
  }
  if (method === 'capabilities') {
    send({ id, ok: true, result: { protocol, capabilities } });
    return;
  }
  if (method !== 'convert') {
    send({ id, ok: false, error: { code: 'UNKNOWN_METHOD', message: 'unsupported method' } });
    return;
  }

  if (mode === 'crash-always') { process.exit(1); }
  if (mode === 'crash-once' && bumpCounter() === 0) { process.exit(1); }
  if (mode === 'hang-always') return;
  if (mode === 'hang-once' && bumpCounter() === 0) return;
  if (mode === 'timeout-once' && bumpCounter() === 0) return;
  if (mode === 'dependency-error') {
    send({ id, ok: false, error: { code: 'DEPENDENCY_MISSING', message: 'MarkItDown not installed' } });
    return;
  }
  if (mode === 'unsupported-docx' && params.format === 'docx') {
    send({ id, ok: false, error: { code: 'UNSUPPORTED_FORMAT', message: 'docx extra unavailable' } });
    return;
  }
  if (mode === 'too-large') {
    send({ id, ok: false, error: { code: 'TOO_LARGE', message: 'document exceeds worker limit' } });
    return;
  }
  if (mode === 'garbage-response') {
    process.stdout.write('worker garbage response\n');
    return;
  }
  if (mode === 'wrong-id') {
    send({ id: `unexpected-${id}`, ok: true, result: { format: params.format, text: 'x', truncated: false, warnings: [], metadata: {} } });
    return;
  }
  if (mode === 'invalid-result') {
    send({ id, ok: true, result: { format: params.format, text: 42, truncated: false, warnings: [], metadata: {} } });
    return;
  }
  if (mode === 'oversize-output') {
    process.stdout.write('x'.repeat(4 * 1024 * 1024 + 100) + '\n');
    return;
  }

  let inputExists = false;
  try { inputExists = fs.existsSync(params.inputPath); } catch { /* ignore */ }
  const fileName = typeof params.fileName === 'string' ? params.fileName : '';
  const metadata = {
    title: fileName,
    pages: 2,
    inputExists,
    sourcePath: params.inputPath,
    nested: { author: 'Mock', url: 'https://example.test/doc' },
    absolute: 'C:\\secret\\internal.txt'
  };
  const warnings = ['mock extraction', `path=${params.inputPath}`];
  let text = `MOCK[${params.format}] ${fileName}`.trim();
  let truncated = false;
  if (mode === 'large-text') {
    text = 'A'.repeat(Number(params.maxChars || 4000) + 500);
    truncated = false;
  }
  if (mode === 'truncated-flag') {
    text = 'B'.repeat(10);
    truncated = true;
  }
  if (mode === 'empty-text') {
    text = '';
  }
  const respond = () => send({
    id, ok: true,
    result: { format: params.format, text, truncated, warnings, metadata, chars: Array.from(text).length }
  });
  if (mode === 'slow') setTimeout(respond, 80);
  else respond();
});
rl.on('close', () => {
  if (mode !== 'startup-hang' && mode !== 'invoke-only') setTimeout(() => process.exit(0), 5);
});
if (mode === 'startup-hang' || mode === 'hang-always' || mode === 'hang-once' || mode === 'timeout-once') {
  setInterval(() => {}, 1000);
}

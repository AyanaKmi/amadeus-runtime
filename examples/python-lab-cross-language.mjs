#!/usr/bin/env node
// Node -> Python Lab worker cross-language protocol example.
// Reuses the migrated LabWorkerClient/protocol validator; spawns a fixed test
// host script (deterministic test backend) with shell:false. No real model is
// claimed: vectors here are deterministic test vectors, not semantic embeddings.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LabWorkerClient } from './ta01-node-python-lab/worker-client.mjs';
import {
  PROTOCOL_VERSION,
  validateSchema,
  cosineSimilarity,
} from './ta01-node-python-lab/protocol.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIGRATED_ROOT = path.resolve(HERE, '..');
const HOST = path.join(HERE, 'python-lab-worker-testhost.py');
const SCHEMA = JSON.parse(fs.readFileSync(
  path.join(HERE, 'ta01-node-python-lab', 'schemas', 'ta01-lab-protocol-1.schema.json'),
  'utf8',
));

function redact(value) {
  if (typeof value === 'string') {
    return value.replaceAll(MIGRATED_ROOT, '<migrated-root>').replace(/[A-Za-z]:[\\/][^\s'"<>|,;]+/g, '<local-path>');
  }
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v)]));
  return value;
}

async function main() {
  const python = process.env.LAB_PYTHON || 'python';
  const env = {
    ...process.env,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONPATH: [path.join(MIGRATED_ROOT, 'labs', 'python', 'src'), process.env.PYTHONPATH].filter(Boolean).join(path.delimiter),
  };
  const client = new LabWorkerClient({
    command: python,
    args: ['-B', HOST],
    cwd: MIGRATED_ROOT,
    env,
    readyTimeoutMs: 15000,
    requestTimeoutMs: 15000,
    shutdownTimeoutMs: 3000,
  });
  const out = {
    schemaVersion: 'phase04-e-python-lab-cross-language-1',
    chain: 'Node -> migrated LabWorkerClient (ta01-lab-protocol-1) -> Python amadeus_lab.worker.serve -> structured JSON -> Node protocol/schema validation',
    protocol: PROTOCOL_VERSION,
    backendLabel: 'deterministic hash-derived test vectors (NOT semantic embeddings)',
    ok: false,
  };
  try {
    const ready = await client.start();
    const readySchemaErrors = validateSchema(SCHEMA, ready);
    const health = await client.health();
    const healthSchemaErrors = validateSchema(SCHEMA, health);
    const embed = await client.embed(['alpha', 'beta'], { kind: 'query', batchSize: 1 });
    const embedSchemaErrors = validateSchema(SCHEMA, embed);
    const similarity = await client.similarity({ aVector: [3, 4], bVector: [6, 8] });
    const similaritySchemaErrors = validateSchema(SCHEMA, similarity);
    const cosine = cosineSimilarity(embed.vectors[0], embed.vectors[0]);
    const norms = embed.vectors.map((v) => Number(Math.hypot(...v).toFixed(6)));
    const pid = client.pid;
    const stop = await client.shutdown();
    out.ready = {
      event: ready.event,
      protocol: ready.protocol,
      dim: ready.dim,
      provider: ready.model?.provider,
      pidPositive: Number.isInteger(ready.pid) && ready.pid > 0,
      schemaValid: readySchemaErrors.length === 0,
    };
    out.health = {
      ok: health.ok,
      status: health.status,
      dim: health.dim,
      schemaValid: healthSchemaErrors.length === 0,
    };
    out.embed = {
      ok: embed.ok,
      count: embed.count,
      dim: embed.dim,
      kind: embed.kind,
      norms,
      selfCosine: Number(cosine.toFixed(6)),
      queryPrefixApplied: embed.model?.query_prefix === 'query: ',
      schemaValid: embedSchemaErrors.length === 0,
    };
    out.similarity = {
      ok: similarity.ok,
      mode: similarity.mode,
      similarity: similarity.similarity,
      schemaValid: similaritySchemaErrors.length === 0,
    };
    out.shutdown = {
      ackOk: stop.ack?.ok === true,
      exited: stop.exited,
      killed: stop.killed,
      shutdownFrame: stop.ack ? { ok: stop.ack.ok, shutting_down: stop.ack.shutting_down } : null,
    };
    out.checks = {
      protocolReady: out.ready.event === 'ready' && out.ready.protocol === PROTOCOL_VERSION && out.ready.schemaValid,
      healthValid: out.health.ok === true && out.health.status === 'ready' && out.health.schemaValid,
      embedValid: out.embed.ok === true && out.embed.count === 2 && out.embed.dim === 4 && out.embed.schemaValid,
      normalizedTestVectors: norms.every((n) => Math.abs(n - 1) < 1e-4),
      vectorSimilarityRealMath: out.similarity.ok === true && Math.abs(out.similarity.similarity - 1) < 1e-6 && out.similarity.schemaValid,
      shutdownClean: out.shutdown.ackOk && out.shutdown.exited && !out.shutdown.killed && out.shutdown.shutdownFrame?.shutting_down === true,
    };
    out.ok = Object.values(out.checks).every(Boolean);
    return out;
  } catch (error) {
    out.error = { name: error?.name ?? 'Error', code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 400) };
    return out;
  } finally {
    try { await client.terminate(); } catch { /* ignore */ }
  }
}

main().then((result) => {
  const safe = redact(result);
  const text = `${JSON.stringify(safe, null, 2)}\n`;
  const outIdx = process.argv.indexOf('--out');
  if (outIdx >= 0 && process.argv[outIdx + 1]) {
    const target = path.resolve(process.argv[outIdx + 1]);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text, 'utf8');
  }
  process.stdout.write(text);
  process.exitCode = result.ok ? 0 : 1;
}).catch((error) => {
  console.error(JSON.stringify({ ok: false, error: String(error?.stack ?? error).slice(0, 500) }));
  process.exitCode = 1;
});

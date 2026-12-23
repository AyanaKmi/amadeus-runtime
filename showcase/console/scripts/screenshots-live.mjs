#!/usr/bin/env node
/**
 * Capture screenshots of the built console in Local Mock Mode (real local
 * runtime data: shared Agent Runtime + Local Channel + deterministic Mock Model).
 *
 * Uses playwright-core + locally installed Chrome and a loopback-only server
 * started on an ephemeral 127.0.0.1 port.
 *
 * Usage: node scripts/screenshots-live.mjs --out <dir> [--dist dist] [--chrome <path>] [--manifest <json>]
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser, newConsolePage, parseArgs, resolveChrome } from './lib/browser.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = path.resolve(SCRIPT_DIR, '..');
const args = parseArgs(process.argv.slice(2));
const distDir = path.resolve(args.dist ?? path.join(CONSOLE_DIR, 'dist'));
const outDir = path.resolve(args.out ?? path.join(CONSOLE_DIR, 'screenshots-local'));
const chromePath = resolveChrome(args.chrome);
const manifestPath = path.resolve(args.manifest ?? path.join(outDir, 'manifest.json'));

if (!fs.existsSync(path.join(distDir, 'index.html'))) {
  console.error(`console dist not found at ${distDir}; run npm run build first`);
  process.exit(1);
}
fs.mkdirSync(outDir, { recursive: true });

function startServer() {
  const serverPath = path.join(CONSOLE_DIR, 'server', 'console-server.mjs');
  const child = spawn(process.execPath, [serverPath, '--port', '0', '--dist', distDir], {
    cwd: path.resolve(CONSOLE_DIR, '..', '..'),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`console server timeout\n${stdout}\n${stderr}`)), 15000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      const match = stdout.match(/AMADEUS_CONSOLE_URL=(http:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`console server exited early (${code})\n${stdout}\n${stderr}`));
    });
  });
  return { child, ready };
}

const SHOTS = [
  { name: 'playground', viewport: { width: 1440, height: 900 }, hash: '#/playground?conversation=conv-local-001', ready: '.am-pg-msg[data-role="assistant"] .am-pg-run-strip' },
  { name: 'playground', viewport: { width: 800, height: 640 }, hash: '#/playground?conversation=conv-local-001', ready: '.am-pg-msg[data-role="assistant"] .am-pg-run-strip' },
  { name: 'run-tool', viewport: { width: 1440, height: 900 }, hash: '#/interaction/sessions/run-local-001', ready: '.am-rx-panel .am-tl-node[data-kind="tool"]', scrollTo: '.am-rx-panel .am-tl-node[data-kind="tool"]' },
  { name: 'run-tool', viewport: { width: 800, height: 640 }, hash: '#/interaction/sessions/run-local-001', ready: '.am-rx-panel .am-tl-node[data-kind="tool"]', scrollTo: '.am-rx-panel .am-tl-node[data-kind="tool"]' },
  { name: 'run-evidence', viewport: { width: 1440, height: 900 }, hash: '#/interaction/sessions/run-local-002', ready: '.am-rx-panel .am-evidence-hit', scrollTo: '.am-rx-panel .am-tl-node[data-kind="retrieval"]' },
  { name: 'run-governance', viewport: { width: 1440, height: 900 }, hash: '#/interaction/sessions/run-local-004', ready: '.am-rx-panel .am-tl-node[data-status="denied"]', scrollTo: '.am-rx-panel .am-tl-node[data-status="denied"]' },
  { name: 'run-prompt', viewport: { width: 1440, height: 900 }, hash: '#/interaction/sessions/run-local-001', ready: '.am-rx-prompt', scrollTo: '.am-rx-prompt' },
  { name: 'tools', viewport: { width: 1440, height: 900 }, hash: '#/tools', ready: '.tools-item' },
  { name: 'tools', viewport: { width: 800, height: 640 }, hash: '#/tools', ready: '.tools-item' },
  { name: 'knowledge', viewport: { width: 1440, height: 900 }, hash: '#/knowledge', ready: '.kb-doc' },
  { name: 'knowledge', viewport: { width: 800, height: 640 }, hash: '#/knowledge', ready: '.kb-doc' },
  { name: 'runtime', viewport: { width: 1440, height: 900 }, hash: '#/runtime', ready: '[data-testid="runtime-mode"]' },
  { name: 'runtime', viewport: { width: 800, height: 640 }, hash: '#/runtime', ready: '[data-testid="runtime-mode"]' },
  { name: 'playground', viewport: { width: 1920, height: 1080 }, hash: '#/playground?conversation=conv-local-001', ready: '.am-pg-msg[data-role="assistant"] .am-pg-run-strip' },
  { name: 'run-tool', viewport: { width: 1920, height: 1080 }, hash: '#/interaction/sessions/run-local-001', ready: '.am-rx-panel .am-tl-node[data-kind="tool"]', scrollTo: '.am-rx-panel .am-tl-node[data-kind="tool"]' },
  { name: 'rules-demo', viewport: { width: 1440, height: 900 }, hash: '#/rules-demo', ready: '.rd-case' },
  { name: 'capability-preview', viewport: { width: 1440, height: 900 }, hash: '#/capability-preview', ready: '.cp-head' },
  { name: 'capability-preview', viewport: { width: 800, height: 640 }, hash: '#/capability-preview', ready: '.cp-head' },
];

const server = startServer();
let browser = null;
let failed = false;
try {
  const base = await server.ready;
  browser = await launchBrowser(chromePath);
  const manifest = {
    kind: 'console-local-runtime-screenshots',
    generatedAt: new Date().toISOString(),
    chrome: chromePath,
    launch: { headless: true, chromiumSandbox: true },
    context: { reducedMotion: 'reduce', deviceScaleFactor: 1, colorScheme: 'light' },
    mode: 'Local Mock Mode (real local execution; deterministic Mock Model; synthetic corpus)',
    entries: [],
  };
  for (const shot of SHOTS) {
    const { width, height } = shot.viewport;
    const file = `${shot.name}-${width}x${height}.png`;
    const filePath = path.join(outDir, file);
    const { context, page, consoleErrors, pageErrors, requests } = await newConsolePage(browser, shot.viewport);
    await page.goto(`${base}${shot.hash}`, { waitUntil: 'load' });
    await page.locator(shot.ready).first().waitFor({ state: 'visible', timeout: 12000 });
    await page.evaluate(() => document.fonts.ready);
    if (shot.scrollTo) {
      await page.evaluate((selector) => {
        const element = document.querySelector(selector);
        if (element) element.scrollIntoView({ block: 'start' });
      }, shot.scrollTo);
    }
    await page.waitForTimeout(220);
    await page.screenshot({ path: filePath, animations: 'disabled', caret: 'hide', fullPage: false });
    const buffer = fs.readFileSync(filePath);
    const external = requests.filter(
      (url) => !url.startsWith(base) && !url.startsWith('data:') && !url.startsWith('blob:') && !url.startsWith('about:'),
    );
    const entry = {
      name: shot.name,
      viewport: shot.viewport,
      hash: shot.hash,
      file,
      bytes: buffer.length,
      sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
      consoleErrors,
      pageErrors,
      externalRequests: external,
    };
    manifest.entries.push(entry);
    const bad = consoleErrors.length > 0 || pageErrors.length > 0 || external.length > 0;
    if (bad) failed = true;
    console.log(`${bad ? 'WARN' : 'OK  '} ${file} (${buffer.length} bytes)${bad ? ` console=${consoleErrors.length} page=${pageErrors.length} external=${external.length}` : ''}`);
    await context.close();
  }
  manifest.ok = !failed;
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`manifest: ${manifestPath}`);
} catch (error) {
  failed = true;
  console.error(`screenshots-live failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
} finally {
  try { await browser?.close(); } catch { /* best effort */ }
  try { server.child.kill(); } catch { /* best effort */ }
}
process.exit(failed ? 1 : 0);

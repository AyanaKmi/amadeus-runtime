#!/usr/bin/env node
/**
 * Capture deterministic viewport screenshots of the built console Demo Mode.
 *
 * Uses playwright-core + the locally installed Chrome (chromiumSandbox: true).
 * Screenshots contain only synthetic Demo Mode data.
 *
 * Usage: node scripts/screenshots.mjs --out <dir> [--dist dist] [--chrome <path>] [--manifest <json>]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  launchBrowser,
  newConsolePage,
  parseArgs,
  resolveChrome,
  startStaticServer,
} from './lib/browser.mjs';

const args = parseArgs(process.argv.slice(2));
const distDir = path.resolve(args.dist ?? 'dist');
const outDir = path.resolve(args.out ?? 'screenshots-local');
const chromePath = resolveChrome(args.chrome);
const manifestPath = path.resolve(args.manifest ?? path.join(outDir, 'manifest.json'));

fs.mkdirSync(outDir, { recursive: true });

const SHOTS = [
  { name: 'demo-playground', viewport: { width: 1440, height: 900 }, hash: '#/playground', ready: '[data-page="playground"] .am-pg-msg' },
  { name: 'demo-playground', viewport: { width: 800, height: 640 }, hash: '#/playground', ready: '[data-page="playground"] .am-pg-msg' },
  { name: 'demo-run-explorer', viewport: { width: 1440, height: 900 }, hash: '#/interaction/sessions/run-demo-success', ready: '.am-rx-panel[data-run-id="run-demo-success"] .am-tl-node' },
  { name: 'demo-run-detail', viewport: { width: 1440, height: 900 }, hash: '#/interaction/sessions/run-demo-failed', ready: '.am-rx-panel[data-run-id="run-demo-failed"] .am-tl-node' },
  { name: 'demo-runtime', viewport: { width: 1440, height: 900 }, hash: '#/runtime', ready: '[data-testid="runtime-mode"]' },
  { name: 'demo-playground', viewport: { width: 1920, height: 1080 }, hash: '#/playground', ready: '[data-page="playground"] .am-pg-msg' },
  { name: 'demo-run-explorer', viewport: { width: 1920, height: 1080 }, hash: '#/interaction/sessions/run-demo-success', ready: '.am-rx-panel[data-run-id="run-demo-success"] .am-tl-node' },
];

const server = await startStaticServer(distDir);
const browser = await launchBrowser(chromePath);
const manifest = {
  kind: 'console-demo-screenshots',
  generatedAt: new Date().toISOString(),
  chrome: chromePath,
  launch: { headless: true, chromiumSandbox: true },
  context: { reducedMotion: 'reduce', deviceScaleFactor: 1, colorScheme: 'light' },
  data: 'Demo Mode synthetic fixtures only (fixed demo clock)',
  entries: [],
};
let failed = false;

try {
  for (const shot of SHOTS) {
    const { width, height } = shot.viewport;
    const file = `${shot.name}-${width}x${height}.png`;
    const filePath = path.join(outDir, file);
    const { context, page, consoleErrors, pageErrors, requests } = await newConsolePage(browser, shot.viewport);
    await page.goto(`${server.url}${shot.hash}`, { waitUntil: 'load' });
    await page.locator(shot.ready).first().waitFor({ state: 'visible', timeout: 12000 });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(180);
    await page.screenshot({ path: filePath, animations: 'disabled', caret: 'hide', fullPage: false });
    const buffer = fs.readFileSync(filePath);
    const external = requests.filter(
      (url) => !url.startsWith(server.url) && !url.startsWith('data:') && !url.startsWith('blob:') && !url.startsWith('about:'),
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
} catch (error) {
  failed = true;
  console.error(`screenshot capture failed: ${error instanceof Error ? error.stack : String(error)}`);
}

manifest.ok = !failed;
fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`manifest: ${manifestPath}`);

await browser.close();
await server.close();
process.exit(failed ? 1 : 0);

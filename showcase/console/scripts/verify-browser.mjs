#!/usr/bin/env node
/**
 * Browser acceptance for the static console Demo Mode (no local Runtime API).
 *
 * Uses playwright-core + the locally installed Chrome (chromiumSandbox: true)
 * against the built dist/ served from a loopback-only static server.
 *
 * Usage: node scripts/verify-browser.mjs [--dist dist] [--chrome <path>] [--report <json>]
 */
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
const reportPath = args.report ? path.resolve(args.report) : null;

const checks = [];
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
async function check(name, fn) {
  try {
    const detail = await fn();
    checks.push({ name, ok: true, ...(detail !== undefined ? { detail } : {}) });
    console.log(`  PASS  ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
    return true;
  } catch (error) {
    checks.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) });
    console.log(`  FAIL  ${name} — ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

const server = await startStaticServer(distDir);
const chromePath = resolveChrome(args.chrome);
const browser = await launchBrowser(chromePath);
const { context, page, consoleErrors, pageErrors, requests } = await newConsolePage(browser, {
  width: 1440,
  height: 900,
});

const base = server.url;
const gotoHash = async (hash, readySelector) => {
  await page.goto(`${base}${hash}`, { waitUntil: 'load' });
  if (readySelector) await page.locator(readySelector).first().waitFor({ state: 'visible', timeout: 10000 });
};

let failed = false;
const mark = async (name, fn) => {
  const ok = await check(name, fn);
  if (!ok) failed = true;
  return ok;
};

try {
  console.log('Browser acceptance — Amadeus Runtime Web Console (static Demo Mode)');
  console.log(`dist: ${distDir}`);
  console.log(`chrome: ${chromePath}`);

  await gotoHash('#/playground', '[data-page="playground"]');

  await mark('shell: 7 nav entries and Demo Mode fallback label', async () => {
    const navCount = await page.locator('.am-primary-link').count();
    assert(navCount === 7, `expected 7 nav links, got ${navCount}`);
    const mode = await page.locator('.am-app').getAttribute('data-console-mode');
    assert(mode === 'demo', `expected data-console-mode=demo, got ${mode}`);
    const body = await page.locator('.am-console-topbar').innerText();
    assert(body.includes('Demo Mode'), 'topbar missing Demo Mode label');
    assert(body.includes('Amadeus Runtime'), 'topbar missing Amadeus Runtime brand');
    return { navCount };
  });

  await mark('playground: seeded synthetic conversations and composer visible', async () => {
    const convs = await page.locator('.am-pg-conv').count();
    assert(convs === 5, `expected 5 seeded synthetic conversations, got ${convs}`);
    assert(await page.locator('textarea').isVisible(), 'composer textarea not visible');
    assert(await page.locator('.am-pg-send').isDisabled(), 'send should be disabled when empty');
    assert(await page.locator('.am-pg-stop').isDisabled(), 'stop should be disabled while idle');
    return { conversations: convs };
  });

  await mark('playground: demo scenario catalog cards are visible', async () => {
    const cards = page.locator('.am-pg-scenario-card');
    assert((await cards.count()) === 5, `expected 5 demo scenario cards, got ${await cards.count()}`);
    const denied = page.locator('.am-pg-scenario-card[data-scenario="demo-policy-denied"]');
    const text = await denied.innerText();
    assert(text.includes('策略拒绝') && text.includes('Demo Mode'), 'policy denied card missing label');
    assert((await denied.getAttribute('data-mode')) === 'demo', 'scenario card mode mismatch');
    return { cards: 5 };
  });

  await mark('rules demo: public pure rules page is read-only and tabbed', async () => {
    await gotoHash('#/rules-demo', '[data-page="rules-demo"]');
    const body = await page.locator('[data-page="rules-demo"]').innerText();
    assert(body.includes('只读边界'), 'rules demo missing boundary notice');
    assert(body.includes('不连接'), 'rules demo missing host boundary text');
    const tabs = await page.locator('.rd-tab').count();
    assert(tabs === 3, `expected 3 rule tabs, got ${tabs}`);
    await page.locator('.rd-tab[data-tab="delivery"]').click();
    const partial = page.locator('[data-case="partial-batch"]');
    await partial.waitFor({ state: 'visible', timeout: 5000 });
    const partialText = await partial.innerText();
    assert(partialText.includes('partial') && partialText.includes('SEND_INVALID_INPUT'), 'delivery fixture mismatch');
    return { tabs };
  });

  await mark('playground: success scenario creates a demo run with tool steps', async () => {
    await gotoHash('#/playground', '[data-page="playground"]');
    await page.locator('textarea').fill('整理演示笔记并给出摘要');
    await page.locator('select[aria-label="模拟场景"]').selectOption('success');
    await page.locator('.am-pg-send').click();
    const link = page.locator('.am-pg-msg[data-run-id="run-pg-001"] .am-pg-run-link');
    await link.waitFor({ state: 'visible', timeout: 12000 });
    const href = await link.getAttribute('href');
    assert(href === '#/interaction/sessions/run-pg-001', `unexpected run link: ${href}`);
    const message = page.locator('.am-pg-msg[data-run-id="run-pg-001"]');
    const process = message.locator('details.am-pg-process').first();
    if ((await process.count()) > 0 && !(await process.evaluate((el) => el.open))) {
      await process.locator('.am-pg-process-summary').click();
    }
    const text = await message.innerText();
    assert(text.includes('Demo Mode'), 'message missing Demo Mode label');
    assert(text.includes('web_search'), 'tool call web_search missing');
    assert(text.includes('参数摘要'), 'args summary missing');
    assert(text.includes('执行结果'), 'tool result missing');
    assert(text.includes('已完成合成请求'), 'mock final answer missing');
    const nodes = await message.locator('.am-tl-node').count();
    assert(nodes === 6, `expected 6 timeline nodes, got ${nodes}`);
    const status = (await message.locator('.am-pg-run-strip .am-status-pill').first().innerText()).trim();
    assert(status === '成功', `expected status 成功, got ${status}`);
    return { href, nodes, status };
  });

  await mark('playground → runs: created demo run is shared and shown in detail', async () => {
    await page.locator('.am-pg-msg[data-run-id="run-pg-001"] .am-pg-run-link').click();
    await page.locator('[data-page="run-explorer"]').waitFor({ state: 'visible', timeout: 10000 });
    const panel = page.locator('.am-rx-panel[data-run-id="run-pg-001"]');
    await panel.waitFor({ state: 'visible', timeout: 10000 });
    assert((await panel.getAttribute('data-status')) === 'success', 'detail panel status mismatch');
    const selected = page.locator('.am-rx-item[aria-current="true"]');
    assert((await selected.getAttribute('data-run-id')) === 'run-pg-001', 'list selection not synced to run-pg-001');
    const modelCalls = await page.locator('.am-rx-meta > div', { hasText: '模型调用次数' }).locator('dd').innerText();
    const toolCalls = await page.locator('.am-rx-meta > div', { hasText: '工具调用次数' }).locator('dd').innerText();
    assert(modelCalls.trim() === '2', `expected 2 model calls, got ${modelCalls}`);
    assert(toolCalls.trim() === '3', `expected 3 tool calls, got ${toolCalls}`);
    const timelineText = await panel.locator('.am-tl').innerText();
    assert(timelineText.includes('summarize'), 'timeline missing summarize tool node');
    return { modelCalls: modelCalls.trim(), toolCalls: toolCalls.trim() };
  });

  await mark('runs: status filter and preset failed run error nodes work', async () => {
    await page.locator('.am-filter-btn[data-filter="failed"]').click();
    const failedItem = page.locator('.am-rx-item[data-run-id="run-demo-failed"]');
    await failedItem.waitFor({ state: 'visible', timeout: 8000 });
    await failedItem.click();
    await page.locator('.am-rx-panel[data-run-id="run-demo-failed"]').waitFor({ state: 'visible', timeout: 8000 });
    const timelineText = await page.locator('.am-rx-panel[data-run-id="run-demo-failed"] .am-tl').innerText();
    assert(timelineText.includes('DEMO_MODEL_TIMEOUT'), 'failed preset timeline missing timeout error');
    await page.locator('.am-filter-btn[data-filter="all"]').click();
    return true;
  });

  await mark('playground: stop generation records a cancelled demo run', async () => {
    await gotoHash('#/playground', '[data-page="playground"]');
    await page.locator('textarea').fill('演示取消场景');
    await page.locator('select[aria-label="模拟场景"]').selectOption('cancelled');
    await page.locator('.am-pg-send').click();
    await page.waitForFunction(() => {
      const button = document.querySelector('.am-pg-stop');
      return button && !button.disabled;
    }, null, { timeout: 5000 });
    await page.waitForTimeout(500);
    await page.locator('.am-pg-stop').click();
    const messages = page.locator('.am-pg-msg[data-role="assistant"]', { hasText: '已取消' });
    await messages.first().waitFor({ state: 'visible', timeout: 8000 });
    const text = await messages.last().innerText();
    assert(text.includes('已取消') && text.includes('Demo Mode'), 'cancelled message missing status');
    return { status: 'cancelled' };
  });

  await mark('tools page: Demo Mode shows explicit empty state (no fake tool catalog)', async () => {
    await gotoHash('#/tools', '[data-page="tools"]');
    const body = await page.locator('[data-page="tools"]').innerText();
    assert(body.includes('Demo Mode'), 'tools page missing Demo Mode notice');
    assert((await page.locator('.tools-item').count()) === 0, 'Demo Mode must not show fake tools');
    return true;
  });

  await mark('knowledge page: Demo Mode shows explicit empty state', async () => {
    await gotoHash('#/knowledge', '[data-page="knowledge"]');
    const body = await page.locator('[data-page="knowledge"]').innerText();
    assert(body.includes('Demo Mode'), 'knowledge page missing Demo Mode notice');
    assert((await page.locator('.kb-doc').count()) === 0, 'Demo Mode must not show fake knowledge docs');
    return true;
  });

  await mark('runtime page: Demo Mode clearly labelled without real prompt layers', async () => {
    await gotoHash('#/runtime', '[data-page="runtime"]');
    const mode = await page.locator('[data-testid="runtime-mode"]').innerText();
    assert(mode.includes('Demo Mode'), 'runtime mode missing Demo Mode');
    assert((await page.locator('.rt-layer').count()) === 0, 'Demo Mode must not show real prompt layers');
    return true;
  });

  await mark('no console errors, page errors or external requests', async () => {
    await page.waitForTimeout(200);
    const external = requests.filter(
      (url) => !url.startsWith(base) && !url.startsWith('data:') && !url.startsWith('blob:') && !url.startsWith('about:'),
    );
    assert(consoleErrors.length === 0, `console errors: ${consoleErrors.join(' | ')}`);
    assert(pageErrors.length === 0, `page errors: ${pageErrors.join(' | ')}`);
    assert(external.length === 0, `external requests: ${external.join(', ')}`);
    return { requests: requests.length };
  });

  console.log(`\n${failed ? 'FAILED' : 'ALL CHECKS PASSED'} (${checks.filter((item) => item.ok).length}/${checks.length})`);
  if (reportPath) {
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, `${JSON.stringify({
      kind: 'console-demo-browser-report',
      generatedAt: new Date().toISOString(),
      mode: 'demo',
      dist: distDir,
      chrome: chromePath,
      ok: !failed,
      checks,
    }, null, 2)}\n`);
  }
} catch (error) {
  failed = true;
  console.error(`verify-browser failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
} finally {
  try { await context.close(); } catch { /* best effort */ }
  try { await browser.close(); } catch { /* best effort */ }
  try { await server.close(); } catch { /* best effort */ }
}
process.exit(failed ? 1 : 0);

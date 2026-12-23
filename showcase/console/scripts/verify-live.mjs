#!/usr/bin/env node
/**
 * Browser acceptance for the local runtime console (Local Mock Mode).
 *
 * Starts the loopback console server on an ephemeral 127.0.0.1 port, drives
 * the built dist/ through playwright-core + locally installed Chrome, and
 * verifies that runs, tools, retrieval evidence, governance failures,
 * cancellation and runtime info come from real local executions.
 *
 * Usage: node scripts/verify-live.mjs [--dist dist] [--chrome <path>] [--report <json>]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser, newConsolePage, parseArgs, resolveChrome } from './lib/browser.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = path.resolve(SCRIPT_DIR, '..');
const args = parseArgs(process.argv.slice(2));
const distDir = path.resolve(args.dist ?? path.join(CONSOLE_DIR, 'dist'));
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

function startServer() {
  const serverPath = path.join(CONSOLE_DIR, 'server', 'console-server.mjs');
  const child = spawn(process.execPath, [serverPath, '--port', '0', '--dist', distDir], {
    cwd: path.resolve(CONSOLE_DIR, '..', '..'),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  });
  let stdout = '';
  let stderr = '';
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`console server start timeout\nstdout: ${stdout}\nstderr: ${stderr}`)), 15000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      const match = stdout.match(/AMADEUS_CONSOLE_URL=(http:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`console server exited early with code ${code}\nstdout: ${stdout}\nstderr: ${stderr}`));
    });
  });
  return { child, ready };
}

if (!fs.existsSync(path.join(distDir, 'index.html'))) {
  console.error(`console dist not found at ${distDir}; run npm run build first`);
  process.exit(1);
}

const server = startServer();
let browser = null;
let exitFailed = false;

try {
  const base = await server.ready;
  const chromePath = resolveChrome(args.chrome);
  browser = await launchBrowser(chromePath);
  const { context, page, consoleErrors, pageErrors, requests } = await newConsolePage(browser, {
    width: 1440,
    height: 900,
  });
  let failed = false;
  const mark = async (name, fn) => {
    const ok = await check(name, fn);
    if (!ok) failed = true;
    return ok;
  };

  console.log('Browser acceptance — Amadeus Runtime Web Console (Local Mock Mode)');
  console.log(`url: ${base}`);
  console.log(`dist: ${distDir}`);
  console.log(`chrome: ${chromePath}`);

  const gotoHash = async (hash, readySelector) => {
    await page.goto(`${base}${hash}`, { waitUntil: 'load' });
    if (readySelector) await page.locator(readySelector).first().waitFor({ state: 'visible', timeout: 12000 });
  };
  const waitForTerminalLastAssistant = async (minCount = 1, timeout = 15000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const messages = page.locator('.am-pg-msg[data-role="assistant"]');
      const count = await messages.count();
      if (count >= minCount) {
        const last = messages.nth(count - 1);
        const text = await last.innerText().catch(() => '');
        if (text.includes('成功') || text.includes('失败') || text.includes('已取消') || text.includes('部分完成')) {
          const stillPending = await last.locator('.am-pg-pending').count();
          const runLink = await last.locator('.am-pg-run-link').count();
          if (!stillPending && runLink > 0) return last;
        }
      }
      await page.waitForTimeout(120);
    }
    throw new Error('timed out waiting for a terminal run in Playground');
  };
  const assistantCount = () => page.locator('.am-pg-msg[data-role="assistant"]').count();
  const openAssistantProcess = async (message) => {
    const process = message.locator('details.am-pg-process').first();
    if ((await process.count()) > 0) {
      const isOpen = await process.evaluate((el) => el.open);
      if (!isOpen) await process.locator('.am-pg-process-summary').click();
    }
  };

  await mark('health API answers local runtime mode', async () => {
    const response = await fetch(`${base}api/console/health`);
    assert(response.ok, `health status ${response.status}`);
    const body = await response.json();
    assert(body.ok === true && body.service === 'amadeus-runtime-console', 'health payload mismatch');
    assert(body.mode === 'local-mock', `unexpected mode: ${body.mode}`);
    return { version: body.version };
  });

  await gotoHash('#/playground', '[data-page="playground"]');

  await mark('shell: 7 nav entries and Local Mock Mode indicator', async () => {
    const navCount = await page.locator('.am-primary-link').count();
    assert(navCount === 7, `expected 7 nav links, got ${navCount}`);
    const mode = await page.locator('.am-app').getAttribute('data-console-mode');
    assert(mode === 'local-runtime', `expected data-console-mode=local-runtime, got ${mode}`);
    const body = await page.locator('.am-console-topbar').innerText();
    assert(body.includes('Amadeus Runtime'), 'topbar missing brand');
    assert(/Local Mock/i.test(body), `topbar missing Local Mock Mode label: ${body}`);
    return { navCount };
  });

  await mark('playground: seeded conversations from real local runs are visible', async () => {
    const count = await page.locator('.am-pg-conv').count();
    assert(count >= 5, `expected >= 5 seeded conversations, got ${count}`);
    const text = await page.locator('.am-pg-chat').innerText();
    assert(text.length > 20, 'active conversation content missing');
    assert(await page.locator('.am-pg-send').isDisabled(), 'send should be disabled while empty');
    return { conversations: count };
  });

  await mark('playground: local scenario catalog cards resolve real seeded runs', async () => {
    const cards = page.locator('.am-pg-scenario-card');
    assert((await cards.count()) === 5, `expected 5 local scenario cards, got ${await cards.count()}`);
    const calc = page.locator('.am-pg-scenario-card[data-scenario="local-calc"]');
    const text = await calc.innerText();
    assert(text.includes('计算表达式') && text.includes('Local Mock'), 'local calc card missing label');
    assert((await calc.getAttribute('data-mode')) === 'local-runtime', 'scenario card mode mismatch');
    const hasRun = await page.locator('.am-pg-scenario-card .am-status-pill').count();
    assert(hasRun >= 5, 'seeded local scenario cards should show real run status');
    return { cards: 5 };
  });

  await mark('rules demo: public pure rules page works in Local Mock Mode', async () => {
    await gotoHash('#/rules-demo', '[data-page="rules-demo"]');
    const body = await page.locator('[data-page="rules-demo"]').innerText();
    assert(body.includes('Local Mock') && body.includes('只读边界'), 'rules demo missing local mode boundary');
    await page.locator('.rd-tab[data-tab="task"]').click();
    const closed = page.locator('[data-case="closed-policy"]');
    await closed.waitFor({ state: 'visible', timeout: 5000 });
    const text = await closed.innerText();
    assert(text.includes('false') && text.includes("''"), 'task policy fixture mismatch');
    await gotoHash('#/playground', '[data-page="playground"]');
    return true;
  });

  await mark('playground: real calculator run shows actual tool args/result', async () => {
    const preset = page.locator('.am-pg-preset[data-preset="tool_execution"]');
    if (await preset.count()) await preset.first().click();
    else await page.locator('textarea').fill('请计算 (128 + 46) * 3 / 9，并给出结果。');
    const draft = await page.locator('textarea').inputValue();
    assert(draft.includes('128 + 46'), `preset did not prefill prompt: ${draft}`);
    const beforeCount = await assistantCount();
    await page.locator('.am-pg-send').click();
    const last = await waitForTerminalLastAssistant(beforeCount + 1);
    const text = await last.innerText();
    assert(text.includes('成功'), `expected success status, got: ${text.slice(0, 200)}`);
    assert(text.includes('58'), 'final answer missing real calculator result 58');
    await openAssistantProcess(last);
    const toolNode = last.locator('.am-tl-node[data-kind="tool"][data-tool="calculator"]').first();
    await toolNode.waitFor({ state: 'visible', timeout: 10000 });
    assert((await toolNode.getAttribute('data-status')) === 'ok', 'calculator tool node not ok');
    const toolText = await toolNode.innerText();
    assert(toolText.includes('128 + 46') && toolText.includes('58'), 'tool node missing args/result facts');
    const modelNodes = await last.locator('.am-tl-node[data-kind="model"]').count();
    assert(modelNodes >= 2, `expected >= 2 model rounds, got ${modelNodes}`);
    const link = last.locator('.am-pg-run-link');
    const href = await link.getAttribute('href');
    assert(href && href.startsWith('#/interaction/sessions/run-local-'), `unexpected run link: ${href}`);
    return { href, modelNodes };
  });

  await mark('runs: created run detail links shared timeline and raw JSON', async () => {
    const last = page.locator('.am-pg-msg[data-role="assistant"]').last();
    await last.locator('.am-pg-run-link').click();
    await page.locator('[data-page="run-explorer"]').waitFor({ state: 'visible', timeout: 10000 });
    const panel = page.locator('.am-rx-panel').first();
    await panel.waitFor({ state: 'visible', timeout: 10000 });
    assert((await panel.getAttribute('data-status')) === 'success', 'run detail status mismatch');
    const text = await panel.innerText();
    assert(text.includes('calculator') && text.includes('58'), 'run detail missing calculator facts');
    assert(text.includes('Local Runtime') || text.includes('真实'), 'run detail missing real runtime label');
    assert(text.includes('Mock 估算') && text.includes('非 Provider'), 'run detail missing Mock token provenance boundary');
    assert(text.includes('终止原因'), 'run detail missing termination section');
    assert(text.includes('Prompt 安全只读预览') && text.includes('本次 Run 实际请求'), 'run detail missing run-scoped prompt preview');
    assert(text.includes('非外部投递确认'), 'run detail missing local receipt boundary');
    const toolFactText = await panel.locator('.am-tl-node[data-kind="tool"] .am-tl-fact').first().innerText();
    assert(toolFactText.includes('status ok') && toolFactText.includes('effect read'), 'tool node missing shared ToolFact projection');
    const rawButton = page.getByRole('button', { name: '查看原始 Run JSON', exact: true });
    await rawButton.click();
    const dialogText = await page.locator('.am-dialog, [role="dialog"]').first().innerText();
    assert(dialogText.includes('run-local-') && dialogText.includes('calculator'), 'raw run JSON dialog missing run data');
    await page.keyboard.press('Escape').catch(() => {});
  });

  await mark('playground: knowledge question uses injected retrieval evidence and citation', async () => {
    await gotoHash('#/playground', '[data-page="playground"]');
    const preset = page.locator('.am-pg-preset[data-preset="knowledge_evidence"]');
    if (await preset.count()) await preset.first().click();
    else await page.locator('textarea').fill('工作坊通票的退款期限是多久？');
    const beforeCount = await assistantCount();
    await page.locator('.am-pg-send').click();
    const last = await waitForTerminalLastAssistant(beforeCount + 1);
    const text = await last.innerText();
    assert(text.includes('成功'), 'knowledge run did not succeed');
    assert(text.includes('[doc-refund]'), 'answer missing evidence citation [doc-refund]');
    assert(text.includes('14 天'), 'answer missing evidence fact 14 天');
    await openAssistantProcess(last);
    const retrievalNode = last.locator('.am-tl-node[data-kind="retrieval"]').first();
    await retrievalNode.waitFor({ state: 'visible', timeout: 10000 });
    const evidenceText = await retrievalNode.innerText();
    assert(evidenceText.includes('doc-refund'), 'retrieval node missing doc-refund');
    assert(evidenceText.includes('handbook/refunds'), 'retrieval node missing source');
    return { nodes: await last.locator('.am-tl-node').count() };
  });

  await mark('playground: unknown tool is denied by shared tool runtime', async () => {
    const preset = page.locator('.am-pg-preset[data-preset="failure_governance"]');
    if (await preset.count()) await preset.first().click();
    else await page.locator('textarea').fill('请调用不存在的工具查询库存。');
    const beforeCount = await assistantCount();
    await page.locator('.am-pg-send').click();
    const last = await waitForTerminalLastAssistant(beforeCount + 1);
    const text = await last.innerText();
    assert(text.includes('未知工具或未授权'), 'final answer missing rejection reason');
    await openAssistantProcess(last);
    const toolNode = last.locator('.am-tl-node[data-kind="tool"][data-status="denied"]').first();
    await toolNode.waitFor({ state: 'visible', timeout: 10000 });
    const nodeText = await toolNode.innerText();
    assert(nodeText.includes('unknown-tool') || nodeText.includes('未授权'), 'missing policy denial detail');
    return { status: 'denied' };
  });

  await mark('playground: running task can be cancelled through real AbortSignal', async () => {
    const preset = page.locator('.am-pg-preset[data-preset="cancel_demo"]');
    if (await preset.count()) await preset.first().click();
    else await page.locator('textarea').fill('慢任务取消演示：请等待后回答。');
    const beforeCount = await assistantCount();
    await page.locator('.am-pg-send').click();
    const stop = page.locator('.am-pg-stop');
    await page.waitForFunction(() => {
      const button = document.querySelector('.am-pg-stop');
      return button && !button.disabled;
    }, null, { timeout: 5000 });
    await page.waitForTimeout(120);
    await stop.click();
    const last = await waitForTerminalLastAssistant(beforeCount + 1);
    const text = await last.innerText();
    assert(text.includes('已取消'), `expected cancelled status, got: ${text.slice(0, 200)}`);
    assert(!text.includes('58'), 'cancelled run leaked a previous answer');
    await openAssistantProcess(last);
    const cancelNode = last.locator('.am-tl-node[data-kind="cancel"]').first();
    await cancelNode.waitFor({ state: 'visible', timeout: 8000 });
    return { status: 'cancelled' };
  });

  await mark('runs page lists real runs and filters by status', async () => {
    await gotoHash('#/interaction/sessions', '[data-page="run-explorer"]');
    const count = await page.locator('.am-rx-item').count();
    assert(count >= 7, `expected >= 7 real runs after interactions, got ${count}`);
    await page.locator('.am-filter-btn[data-filter="cancelled"]').click();
    const cancelledCount = await page.locator('.am-rx-item[data-status="cancelled"]').count();
    assert(cancelledCount >= 1, 'cancelled filter shows no cancelled run');
    await page.locator('.am-filter-btn[data-filter="all"]').click();
    return { runs: count, cancelled: cancelledCount };
  });

  await mark('tools page shows 4 registered tools, execution policy and recent calls', async () => {
    await gotoHash('#/tools', '[data-page="tools"]');
    const count = await page.locator('.tools-item').count();
    assert(count === 4, `expected 4 registered tools, got ${count}`);
    const detail = await page.locator('.tools-detail').innerText();
    assert(detail.includes('calculator') && detail.includes('read'), 'tool detail missing calculator/read');
    assert(detail.includes('已显式注册于当前运行实例'), 'tool detail missing explicit registration boundary');
    assert(detail.includes('参数校验、权限与拒绝由共享工具运行时在调用时判定'), 'tool detail missing availability boundary note');
    assert(detail.includes('JSON Schema') && detail.includes('additionalProperties') && detail.includes('个字段'), 'tool detail missing schema summary');
    await page.locator('.tools-item[data-tool="save_note"]').click();
    const noteDetail = await page.locator('.tools-detail').innerText();
    assert(noteDetail.includes('write') && noteDetail.includes('non-idempotent'), 'save_note write policy missing');
    const recent = await page.locator('.tools-recent').innerText();
    assert(recent.includes('calculator'), 'recent tool calls missing calculator');
    assert(recent.includes('共享工具运行时事实'), 'recent tool calls missing shared ToolFact label');
    return { tools: count };
  });

  await mark('knowledge page shows synthetic corpus and real evidence instances', async () => {
    await gotoHash('#/knowledge', '[data-page="knowledge"]');
    const docs = await page.locator('.kb-doc').count();
    assert(docs === 6, `expected 6 synthetic docs, got ${docs}`);
    const body = await page.locator('[data-page="knowledge"]').innerText();
    assert(body.includes('doc-refund') && body.includes('14 天'), 'knowledge page missing refund document');
    const evidence = await page.locator('.kb-evidence').innerText();
    assert(evidence.includes('doc-refund'), 'knowledge evidence section missing doc-refund');
    assert(body.includes('synthetic-workshop-handbook'), 'knowledge page missing synthetic corpus metadata');
    assert(body.includes('引用定位') && body.includes('handbook/refunds · doc-refund'), 'knowledge page missing document locator');
    return { docs };
  });

  await mark('runtime page shows real mode, shared core modules, limits and prompt layers', async () => {
    await gotoHash('#/runtime', '[data-page="runtime"]');
    const mode = await page.locator('[data-testid="runtime-mode"]').innerText();
    assert(/Local Mock Mode/i.test(mode), 'runtime mode missing Local Mock Mode');
    const body = await page.locator('[data-page="runtime"]').innerText();
    assert(body.includes('mock-deterministic-v1'), 'runtime page missing mock model id');
    assert(body.includes('agent-runtime') || body.includes('createAgent'), 'runtime page missing agent runtime core');
    assert(await page.locator('[data-testid="runtime-limits"]').count() === 1, 'runtime limits section missing');
    assert(body.includes('不是某次 Run 的实际快照') && body.includes('Runs'), 'runtime page missing static-preview disclaimer');
    assert(body.includes('synthetic-workshop-handbook'), 'runtime page missing synthetic corpus metadata');
    const layers = await page.locator('.rt-layer').count();
    assert(layers >= 4, `expected >= 4 prompt layers, got ${layers}`);
    const layerHtml = await page.locator('.rt-layer').first().innerHTML();
    const layerText = await page.locator('.rt-layer').allInnerTexts();
    assert(
      layerText.join('\n').includes('Amadeus Runtime') || layerHtml.includes('Amadeus Runtime'),
      'prompt layers missing real identity content',
    );
    return { layers };
  });

  await mark('no console errors, page errors or external requests', async () => {
    await page.waitForTimeout(300);
    const external = requests.filter(
      (url) => !url.startsWith(base) && !url.startsWith('data:') && !url.startsWith('blob:') && !url.startsWith('about:'),
    );
    assert(consoleErrors.length === 0, `console errors: ${consoleErrors.join(' | ')}`);
    assert(pageErrors.length === 0, `page errors: ${pageErrors.join(' | ')}`);
    assert(external.length === 0, `external requests: ${external.join(', ')}`);
    return { requests: requests.length };
  });

  await context.close();
  if (failed) exitFailed = true;
  console.log(`\n${failed ? 'FAILED' : 'ALL CHECKS PASSED'} (${checks.filter((item) => item.ok).length}/${checks.length})`);

  if (reportPath) {
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, `${JSON.stringify({
      kind: 'console-local-runtime-browser-report',
      generatedAt: new Date().toISOString(),
      mode: 'local-mock',
      dist: distDir,
      chrome: chromePath,
      ok: !failed,
      checks,
    }, null, 2)}\n`);
  }
} catch (error) {
  exitFailed = true;
  console.error(`verify-live failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
} finally {
  try { await browser?.close(); } catch { /* best effort */ }
  try { server.child.kill(); } catch { /* best effort */ }
}
process.exit(exitFailed ? 1 : 0);

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoConsoleDataSource } from './demoSource';
import { PRESET_RUN_IDS } from './demoScenarios';
import { RuntimeConsoleDataSource, RuntimeDataSourceError, probeLocalRuntime } from './runtimeSource';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => body,
  } as unknown as Response;
}

function htmlResponse(): Response {
  return {
    ok: true,
    status: 200,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'text/html' : null) },
    json: async () => { throw new Error('not json'); },
  } as unknown as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('DemoConsoleDataSource (static Demo Mode only)', () => {
  it('seeds five synthetic scenarios with distinct statuses', async () => {
    const source = new DemoConsoleDataSource();
    expect(source.dataMode).toBe('demo');
    const runs = await source.listRuns();
    expect(runs).toHaveLength(5);
    expect(runs.map((run) => run.status).sort()).toEqual(['cancelled', 'failed', 'partial', 'policy_denied', 'success']);
    expect(runs.every((run) => run.dataMode === 'demo' && run.source === 'preset')).toBe(true);
    expect(runs.every((run) => run.provenance === 'demo-fixture')).toBe(true);
    expect(runs.every((run) => run.usage?.origin === 'demo-fixture')).toBe(true);
    expect(runs.every((run) => run.promptPreview === undefined)).toBe(true);
    expect(await source.listTools()).toEqual([]);
    expect(await source.listKnowledge()).toEqual([]);
    const info = await source.getRuntimeInfo();
    expect(info.dataMode).toBe('demo');
    expect(info.mode).toBe('demo');
    expect(info.model.online).toBe(false);
  });

  it('filters runs and shares playground-created runs with list/get', async () => {
    const source = new DemoConsoleDataSource();
    const failed = await source.listRuns({ status: 'failed' });
    expect(failed).toHaveLength(1);
    expect(failed[0].id).toBe(PRESET_RUN_IDS.failed);
    const conversation = await source.createConversation('测试会话');
    const created = await source.createRun({ conversationId: conversation.id, message: '合成请求', scenario: 'success' });
    expect(created.id).toBe('run-pg-001');
    expect((await source.getRun(created.id))?.status).toBe('success');
    expect((await source.listRuns()).some((run) => run.id === created.id)).toBe(true);
  });

  it('reveals playback step by step and cancels without faking success', async () => {
    const source = new DemoConsoleDataSource();
    const playback = source.beginPlayback({ conversationId: 'conversation-demo-a', message: '合成回放', scenario: 'success' });
    expect(playback.done).toBe(false);
    const first = playback.next();
    expect(first).not.toBeNull();
    const cancelled = await source.cancelRun(playback.runId);
    expect(cancelled?.status).toBe('cancelled');
    expect(cancelled?.finalResponse).toBeNull();
    expect(cancelled?.timeline.at(-1)?.kind).toBe('cancel');
  });

  it('resets deterministically', async () => {
    const source = new DemoConsoleDataSource();
    await source.createRun({ conversationId: 'conversation-demo-a', message: '一次性', scenario: 'partial' });
    source.resetDemo();
    expect(await source.listRuns()).toHaveLength(5);
  });
});

describe('RuntimeConsoleDataSource (loopback local runtime adapter)', () => {
  it('probes health only for JSON local runtime contract', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ok: true, service: 'amadeus-runtime-console' })));
    await expect(probeLocalRuntime('http://127.0.0.1:5187')).resolves.toBe(true);

    vi.stubGlobal('fetch', vi.fn(async () => htmlResponse()));
    await expect(probeLocalRuntime('')).resolves.toBe(false);

    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    await expect(probeLocalRuntime('')).resolves.toBe(false);
  });

  it('maps reads and writes to the documented local API endpoints', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith('/api/console/runs?status=failed')) return jsonResponse([]);
      if (url.endsWith('/api/console/runs') && init?.method === 'POST') {
        return jsonResponse({ id: 'run-local-001', status: 'running' }, 201);
      }
      if (url.endsWith('/api/console/runs/run-local-001/cancel')) return jsonResponse({ id: 'run-local-001', status: 'cancelled' });
      if (url.endsWith('/api/console/runs/missing')) return jsonResponse({ error: { code: 'RUN_NOT_FOUND', message: 'missing' } }, 404);
      if (url.endsWith('/api/console/tools')) return jsonResponse([{ name: 'calculator' }]);
      if (url.endsWith('/api/console/knowledge')) return jsonResponse([]);
      if (url.endsWith('/api/console/runtime')) return jsonResponse({ mode: 'local-mock' });
      if (url.endsWith('/api/console/conversations') && init?.method === 'POST') return jsonResponse({ id: 'conv-local-001' }, 201);
      return jsonResponse([]);
    });
    vi.stubGlobal('fetch', fetchMock);
    const source = new RuntimeConsoleDataSource({ baseUrl: 'http://127.0.0.1:5187' });
    expect(source.dataMode).toBe('local-runtime');

    await source.listRuns({ status: 'failed' });
    await source.createRun({ conversationId: 'conv-local-001', message: 'hi' });
    expect(await source.cancelRun('run-local-001')).toMatchObject({ status: 'cancelled' });
    expect(await source.getRun('missing')).toBeNull();
    expect(await source.listTools()).toHaveLength(1);
    expect(await source.listKnowledge()).toEqual([]);
    expect(await source.getRuntimeInfo()).toMatchObject({ mode: 'local-mock' });
    await source.createConversation('t');
    expect(calls.some((call) => call.url.endsWith('/api/console/runs?status=failed'))).toBe(true);
    const post = calls.find((call) => call.url.endsWith('/api/console/runs') && call.init?.method === 'POST');
    expect(JSON.parse(String(post?.init?.body))).toEqual({ conversationId: 'conv-local-001', message: 'hi' });
  });

  it('surfaces structured API errors without hiding failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: { code: 'RUN_MESSAGE_EMPTY', message: '消息不能为空' } }, 400)));
    const source = new RuntimeConsoleDataSource({ baseUrl: '' });
    await expect(source.createRun({ conversationId: 'c', message: '' })).rejects.toBeInstanceOf(RuntimeDataSourceError);
    await expect(source.createRun({ conversationId: 'c', message: '' })).rejects.toMatchObject({ status: 400, code: 'RUN_MESSAGE_EMPTY' });
  });
});

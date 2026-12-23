import { clone } from './demoSource';
import type {
  ConsoleDataSource,
  Conversation,
  CreateRunInput,
  KnowledgeDoc,
  Run,
  RunFilter,
  RuntimeInfo,
  ToolInfo,
} from './types';

/**
 * Thrown when the Runtime Data Source is selected without a configured base
 * URL or when the local Runtime API is unreachable.
 */
export class RuntimeDataSourceNotConfiguredError extends Error {
  constructor(message = 'Runtime Data Source 未配置本地 Runtime API 地址。') {
    super(message);
    this.name = 'RuntimeDataSourceNotConfiguredError';
  }
}

export class RuntimeDataSourceError extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(message: string, status: number, code: string | null = null) {
    super(message);
    this.name = 'RuntimeDataSourceError';
    this.status = status;
    this.code = code;
  }
}

export interface RuntimeConsoleConfig {
  /** Same-origin by default (empty string); e.g. http://127.0.0.1:5187 for explicit base. */
  baseUrl: string;
  timeoutMs?: number;
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Local Runtime Data Source: thin fetch adapter over the loopback console API.
 * Contract:
 *   GET  /api/console/health
 *   GET  /api/console/runtime
 *   GET  /api/console/runs?status=<status>
 *   GET  /api/console/runs/:id
 *   POST /api/console/runs
 *   POST /api/console/runs/:id/cancel
 *   GET  /api/console/conversations
 *   POST /api/console/conversations
 *   GET  /api/console/tools
 *   GET  /api/console/knowledge
 * All data is produced by the local in-memory runtime (shared Agent Runtime +
 * Local Channel + deterministic Mock Model); no production service is called.
 */
export class RuntimeConsoleDataSource implements ConsoleDataSource {
  readonly kind = 'runtime' as const;
  readonly dataMode = 'local-runtime' as const;
  readonly label = 'Local Runtime（共享 Agent Runtime + Mock Model · 本地回环）';

  constructor(private readonly config: RuntimeConsoleConfig) {}

  private get base(): string {
    const base = this.config.baseUrl.trim().replace(/\/+$/, '');
    if (!base && typeof window === 'undefined') throw new RuntimeDataSourceNotConfiguredError();
    return base;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const timeoutMs = this.config.timeoutMs ?? 10_000;
    let response: Response;
    try {
      response = await fetchWithTimeout(`${this.base}${path}`, {
        ...init,
        headers: { Accept: 'application/json', ...(init?.headers ?? {}) },
      }, timeoutMs);
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new RuntimeDataSourceError(`本地 Runtime API 请求超时：${path}`, 0, 'TIMEOUT');
      }
      throw new RuntimeDataSourceError(`无法连接本地 Runtime API：${path}`, 0, 'NETWORK');
    }
    if (!response.ok) {
      let code: string | null = null;
      let message = `本地 Runtime API 请求失败：${response.status} ${path}`;
      try {
        const body = (await response.json()) as { error?: { code?: string; message?: string } };
        if (body?.error?.code) code = body.error.code;
        if (body?.error?.message) message = `${code ? `[${code}] ` : ''}${body.error.message}`;
      } catch {
        /* non-JSON error body */
      }
      throw new RuntimeDataSourceError(message, response.status, code);
    }
    return (await response.json()) as T;
  }

  async listRuns(filter?: RunFilter): Promise<Run[]> {
    const status = filter?.status && filter.status !== 'all' ? `?status=${encodeURIComponent(filter.status)}` : '';
    return clone(await this.request<Run[]>(`/api/console/runs${status}`));
  }

  async getRun(id: string): Promise<Run | null> {
    try {
      return clone(await this.request<Run>(`/api/console/runs/${encodeURIComponent(id)}`));
    } catch (error) {
      if (error instanceof RuntimeDataSourceError && error.status === 404) return null;
      throw error;
    }
  }

  async listConversations(): Promise<Conversation[]> {
    return clone(await this.request<Conversation[]>('/api/console/conversations'));
  }

  async createConversation(title?: string): Promise<Conversation> {
    return clone(await this.request<Conversation>('/api/console/conversations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: title ?? '' }),
    }));
  }

  async createRun(input: CreateRunInput): Promise<Run> {
    return clone(await this.request<Run>('/api/console/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: input.conversationId, message: input.message }),
    }));
  }

  async cancelRun(id: string): Promise<Run | null> {
    return clone(await this.request<Run>(`/api/console/runs/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
    }));
  }

  async listTools(): Promise<ToolInfo[]> {
    return clone(await this.request<ToolInfo[]>('/api/console/tools'));
  }

  async listKnowledge(): Promise<KnowledgeDoc[]> {
    return clone(await this.request<KnowledgeDoc[]>('/api/console/knowledge'));
  }

  async getRuntimeInfo(): Promise<RuntimeInfo> {
    return clone(await this.request<RuntimeInfo>('/api/console/runtime'));
  }
}

/** Probe the same-origin local console API (short timeout, JSON contract check). */
export async function probeLocalRuntime(baseUrl = '', timeoutMs = 1200): Promise<boolean> {
  try {
    const response = await fetchWithTimeout(`${baseUrl.replace(/\/+$/, '')}/api/console/health`, {
      headers: { Accept: 'application/json' },
    }, timeoutMs);
    if (!response.ok) return false;
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('application/json')) return false;
    const body = (await response.json()) as { ok?: boolean; service?: string };
    return body?.ok === true && typeof body.service === 'string';
  } catch {
    return false;
  }
}

/**
 * Console data contracts (thin data-access layer).
 *
 * Two data sources implement the same contract:
 * - RuntimeConsoleDataSource: local loopback HTTP API backed by the shared
 *   Agent Runtime (`src/agent-runtime`), Local Channel and deterministic Mock
 *   Model. Runs, tool calls, retrieval evidence and status come from real
 *   execution.
 * - DemoConsoleDataSource: static Demo Mode fixtures (synthetic, fixed clock),
 *   used only when no local Runtime API is reachable and clearly labelled.
 */

export type ScenarioKey =
  | 'tool_execution'
  | 'knowledge_evidence'
  | 'failure_governance'
  | 'plain_qa'
  | 'cancel_demo'
  | 'success'
  | 'failed'
  | 'cancelled'
  | 'partial'
  | 'policy_denied';

export type RunStatus = 'running' | 'success' | 'failed' | 'cancelled' | 'partial' | 'policy_denied';
export type TerminalRunStatus = Exclude<RunStatus, 'running'>;
export type RunFilterStatus = RunStatus | 'all';

export type ConsoleDataMode = 'demo' | 'local-runtime';
export type RunSource = 'preset' | 'playground' | 'local-runtime';

export type TimelineNodeKind =
  | 'model'
  | 'tool'
  | 'retrieval'
  | 'result'
  | 'error'
  | 'cancel'
  | 'policy'
  | 'notice';
export type TimelineNodeStatus = 'ok' | 'failed' | 'denied' | 'cancelled' | 'partial' | 'info' | 'pending';

export interface RunErrorInfo {
  code: string;
  message: string;
  /** Formal Agent Runtime error kind (limit / cancelled / provider / contract / ...). */
  kind?: string;
  /** Formal reason-registry category when the code is registered. */
  category?: string;
  /** Formal reason-registry label when the code is registered. */
  reasonText?: string;
  phase?: string;
  status?: number;
  nodeId?: string;
  retryable?: boolean;
}

export interface PolicyInfo {
  rule: string;
  decision: 'denied';
  reason: string;
}

export interface ModelUsageInfo {
  name: string;
  inputTokens: number;
  outputTokens: number;
  finishReason?: string;
  round?: number;
}

export interface RetrievalEvidence {
  id: string;
  title?: string;
  source: string;
  text: string;
  score?: number;
  /** Optional formal query-analysis match info when the retrieval provider exposes it. */
  matchedTerms?: string[];
  /** Optional formal source locator when the retrieval provider exposes it. */
  locator?: string;
}

export interface RetrievalInfo {
  query: string;
  provider: string;
  items: RetrievalEvidence[];
  /** Optional synthetic corpus identifier / retrieval strategy metadata. */
  corpusId?: string;
  strategy?: string;
}

/** Formal ToolFact fields collected by the shared Agent Runtime tool runtime. */
export interface ToolFactInfo {
  callId: string;
  name: string;
  status: string;
  ok: boolean;
  effect: 'read' | 'write' | string;
  started?: boolean;
  deduped?: boolean;
  cancelled?: boolean;
  timedOut?: boolean;
  notStarted?: boolean;
  execMs?: number;
  reason?: string;
  truncated?: boolean;
}

export interface TimelineDetail {
  args?: Record<string, unknown>;
  result?: unknown;
  error?: RunErrorInfo;
  policy?: PolicyInfo;
  model?: ModelUsageInfo;
  retrieval?: RetrievalInfo;
  toolFact?: ToolFactInfo;
}

export interface TimelineNode {
  id: string;
  seq: number;
  kind: TimelineNodeKind;
  label: string;
  status: TimelineNodeStatus;
  /** Epoch milliseconds (real clock for local runtime; fixed synthetic base in Demo Mode). */
  at: number;
  durationMs: number;
  summary: string;
  tool?: string;
  detail?: TimelineDetail;
}

export interface RunTokens {
  input: number;
  output: number;
  total: number;
}

export interface RunStats {
  rounds: number;
  toolRounds: number;
  toolCalls: number;
  toolExecutions: number;
  historyDropped: number;
}

/** Where a token figure came from. Never presented as real provider billing. */
export type TokenOrigin = 'mock-estimate' | 'demo-fixture' | 'not-collected';

export interface RunUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  calls: number;
  /** Explicit provenance of the token figures. */
  origin?: TokenOrigin;
}

export interface RunDelivery {
  local: boolean;
  receipts: number;
  /** Local Channel is a public adapter; it never confirms external platform delivery. */
  channel?: string;
  externalConfirmed?: boolean;
  note?: string;
}

/** Read-only preview of the prompt actually sent to the model for one local run. */
export interface PromptPreviewInfo {
  /** Where the preview was captured (e.g. shared createAgent model request). */
  source: string;
  captured: boolean;
  /** Always a preview of this run's assembly; runtime static preview is a different concept. */
  scope: 'run-request' | 'static-preview' | 'not-collected';
  note: string;
  layers: PromptLayerView[];
  tools: string[];
  messageCount: number;
}

/** Terminal reason projection for a run; does not introduce a second state machine. */
export interface RunTermination {
  kind: 'completed' | 'cancelled' | 'failed' | 'running';
  code?: string;
  reasonText?: string;
  category?: string;
  phase?: string;
  finishReason?: string;
  note?: string;
}

export interface Run {
  id: string;
  title: string;
  scenario: ScenarioKey;
  status: RunStatus;
  source: RunSource;
  /** Present on runs from the local Runtime API; Demo fixtures omit it. */
  dataMode?: ConsoleDataMode;
  conversationId: string;
  model: string;
  userMessage: string;
  startedAt: number;
  endedAt: number | null;
  durationMs: number;
  modelCalls: number;
  toolCalls: number;
  tokens: RunTokens | null;
  timeline: TimelineNode[];
  finalResponse: string | null;
  error: RunErrorInfo | null;
  stats?: RunStats;
  usage?: RunUsage;
  warnings?: string[];
  delivery?: RunDelivery;
  termination?: RunTermination;
  promptPreview?: PromptPreviewInfo;
  /** Explicit provenance marker for the data source that produced this run. */
  provenance?: 'demo-fixture' | 'local-mock-runtime';
}

export interface CreateRunInput {
  conversationId: string;
  message: string;
  /** Demo Mode only; local Runtime derives behavior from the real message. */
  scenario?: ScenarioKey;
}

export interface RunFilter {
  status?: RunFilterStatus;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  at: number;
  runId?: string;
  pending?: boolean;
  outcome?: RunStatus;
}

export interface Conversation {
  id: string;
  title: string;
  preview: string;
  updatedAt: number;
  messages: ChatMessage[];
}

export interface ToolInfo {
  name: string;
  description: string;
  effect: 'read' | 'write';
  execution: {
    effect?: string;
    parallel?: boolean;
    dedupe?: boolean;
    runCache?: boolean;
    retryEffect?: string;
  };
  parameters: Record<string, unknown>;
  source: string;
  /** Present when the tool is explicitly registered on the current showcase runtime instance. */
  registered?: boolean;
  /** Optional formal registry availability projection (not yet wired on public Showcase). */
  availability?: {
    status: string;
    label?: string;
    note?: string;
    source?: string;
  };
}

export interface KnowledgeDoc {
  id: string;
  title: string;
  source: string;
  tags: string[];
  text: string;
  /** Optional synthetic corpus identifier from the formal corpus metadata. */
  corpusId?: string;
}

export interface RuntimeModuleInfo {
  id: string;
  label: string;
  kind: 'shared-core' | 'public-adapter' | 'mock' | 'lab' | 'excluded';
  status: 'enabled' | 'available-separately' | 'not-included';
  note: string;
}

export interface PromptLayerView {
  id: string;
  index: number;
  title: string;
  source: string;
  kind: string;
  chars: number;
  content: string;
}

export interface RuntimeInfo {
  name: string;
  version: string;
  mode: 'local-mock' | 'demo';
  modeLabel: string;
  dataMode: ConsoleDataMode;
  model: {
    id: string;
    provider: string;
    online: boolean;
    deterministic: boolean;
    note: string;
  };
  core: {
    agentRuntime: string;
    toolRuntime: string;
    promptCore: string;
    retrieval: string;
    localChannel: string;
    storage: string;
    network: string;
  };
  limits: Record<string, unknown>;
  modules: RuntimeModuleInfo[];
  promptLayers: PromptLayerView[];
  knowledge: {
    docs: number;
    retrievalStrategy: string;
    /** Optional synthetic corpus identity metadata when exposed by the corpus module. */
    corpusId?: string | null;
    corpusLabel?: string;
    synthetic?: boolean;
  };
  note: string;
}

export interface ConsoleDataSource {
  readonly kind: 'demo' | 'runtime';
  readonly dataMode: ConsoleDataMode;
  readonly label: string;
  listRuns(filter?: RunFilter): Promise<Run[]>;
  getRun(id: string): Promise<Run | null>;
  listConversations(): Promise<Conversation[]>;
  createConversation(title?: string): Promise<Conversation>;
  createRun(input: CreateRunInput): Promise<Run>;
  cancelRun(id: string): Promise<Run | null>;
  listTools(): Promise<ToolInfo[]>;
  listKnowledge(): Promise<KnowledgeDoc[]>;
  getRuntimeInfo(): Promise<RuntimeInfo>;
}

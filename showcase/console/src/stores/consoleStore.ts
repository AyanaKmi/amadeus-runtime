import { computed, ref } from 'vue';
import { DemoConsoleDataSource, createConsoleDataSource } from '../data';
import type {
  ConsoleDataMode,
  ConsoleDataSource,
  Conversation,
  KnowledgeDoc,
  Run,
  RunFilterStatus,
  RuntimeInfo,
  ToolInfo,
} from '../data';

/**
 * Shared console state. Both Playground and Runs read/write the same data
 * source; in Local Runtime mode every record comes from the loopback API.
 */
let dataSource: ConsoleDataSource = new DemoConsoleDataSource();

export function getDataSource(): ConsoleDataSource {
  return dataSource;
}

export function getDemoSource(): DemoConsoleDataSource | null {
  return dataSource instanceof DemoConsoleDataSource ? dataSource : null;
}

export const runs = ref<Run[]>([]);
export const conversations = ref<Conversation[]>([]);
export const tools = ref<ToolInfo[]>([]);
export const knowledgeDocs = ref<KnowledgeDoc[]>([]);
export const runtimeInfo = ref<RuntimeInfo | null>(null);
export const consoleMode = ref<ConsoleDataMode | 'loading'>('loading');
export const consoleLabel = ref('');
export const consoleLoading = ref(false);
export const consoleError = ref<string | null>(null);

export const isLocalRuntime = computed(() => consoleMode.value === 'local-runtime');

let initialized = false;
let initPromise: Promise<void> | null = null;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Reload runs from the active data source. Keeps previous data on failure. */
export async function loadRuns(status?: RunFilterStatus): Promise<void> {
  try {
    runs.value = await dataSource.listRuns(status && status !== 'all' ? { status } : undefined);
    consoleError.value = null;
  } catch (error) {
    consoleError.value = errorText(error);
  }
}

export async function loadConversations(): Promise<void> {
  try {
    conversations.value = await dataSource.listConversations();
    consoleError.value = null;
  } catch (error) {
    consoleError.value = errorText(error);
  }
}

export async function loadTools(): Promise<void> {
  try {
    tools.value = await dataSource.listTools();
    consoleError.value = null;
  } catch (error) {
    consoleError.value = errorText(error);
  }
}

export async function loadKnowledge(): Promise<void> {
  try {
    knowledgeDocs.value = await dataSource.listKnowledge();
    consoleError.value = null;
  } catch (error) {
    consoleError.value = errorText(error);
  }
}

export async function loadRuntimeInfo(): Promise<void> {
  try {
    runtimeInfo.value = await dataSource.getRuntimeInfo();
    consoleError.value = null;
  } catch (error) {
    consoleError.value = errorText(error);
  }
}

/** Replace a run in the shared list (used for live polling updates). */
export function upsertRun(run: Run): void {
  const index = runs.value.findIndex((item) => item.id === run.id);
  if (index >= 0) runs.value.splice(index, 1, run);
  else runs.value.unshift(run);
}

/** First load of the console store. Resolves the data source and loads all views. */
export async function initConsole(): Promise<void> {
  if (initialized) return;
  if (initPromise) return initPromise;
  consoleLoading.value = true;
  initPromise = (async () => {
    try {
      dataSource = await createConsoleDataSource();
      consoleMode.value = dataSource.dataMode;
      consoleLabel.value = dataSource.label;
      await Promise.all([
        loadRuns(),
        loadConversations(),
        loadTools(),
        loadKnowledge(),
        loadRuntimeInfo(),
      ]);
      initialized = consoleError.value === null;
    } catch (error) {
      consoleError.value = errorText(error);
      consoleMode.value = dataSource.dataMode;
      consoleLabel.value = dataSource.label;
    } finally {
      consoleLoading.value = false;
      initPromise = null;
    }
  })();
  return initPromise;
}

/** Restore the seeded demo state. Intended for component tests. */
export async function resetConsoleForTests(): Promise<void> {
  const demo = getDemoSource();
  if (demo) demo.resetDemo();
  initialized = false;
  initPromise = null;
  dataSource = new DemoConsoleDataSource();
  consoleMode.value = 'loading';
  consoleLabel.value = '';
  runs.value = [];
  conversations.value = [];
  tools.value = [];
  knowledgeDocs.value = [];
  runtimeInfo.value = null;
  consoleError.value = null;
  consoleLoading.value = false;
  await initConsole();
}

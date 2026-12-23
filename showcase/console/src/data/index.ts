import type { ConsoleDataSource } from './types';
import { DemoConsoleDataSource } from './demoSource';
import { RuntimeConsoleDataSource, probeLocalRuntime } from './runtimeSource';

export * from './types';
export { DemoConsoleDataSource, assistantTextForRun, clone } from './demoSource';
export type { DemoPlayback } from './demoSource';
export { RuntimeConsoleDataSource, RuntimeDataSourceNotConfiguredError, RuntimeDataSourceError, probeLocalRuntime } from './runtimeSource';
export type { RuntimeConsoleConfig } from './runtimeSource';
export {
  DEMO_BASE_MS,
  DEMO_MODEL,
  PRESET_CONVERSATION_IDS,
  PRESET_RUN_IDS,
  PRESET_START_OFFSETS,
  PRESET_TITLES,
  PRESET_USER_MESSAGES,
  buildDemoRun,
} from './demoScenarios';

/**
 * Resolve the console data source once for the app:
 * 1. `VITE_CONSOLE_DATA_SOURCE=demo` forces static Demo Mode.
 * 2. `VITE_CONSOLE_DATA_SOURCE=runtime` uses the loopback Runtime API.
 * 3. Default (auto): probe the same-origin `/api/console/health`; if a local
 *    Runtime server answers, use real runtime data, otherwise fall back to the
 *    clearly-labelled static Demo Mode.
 */
export async function createConsoleDataSource(): Promise<ConsoleDataSource> {
  const mode = import.meta.env.VITE_CONSOLE_DATA_SOURCE;
  const baseUrl = import.meta.env.VITE_RUNTIME_API_BASE ?? '';
  if (mode === 'demo') return new DemoConsoleDataSource();
  if (mode === 'runtime') return new RuntimeConsoleDataSource({ baseUrl });
  const localReachable = await probeLocalRuntime(baseUrl);
  if (localReachable) return new RuntimeConsoleDataSource({ baseUrl });
  return new DemoConsoleDataSource();
}

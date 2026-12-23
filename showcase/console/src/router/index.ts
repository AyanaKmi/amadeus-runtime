import { readonly, ref } from 'vue';

export type RouteName = 'playground' | 'run-explorer' | 'run-detail' | 'tools' | 'knowledge' | 'runtime' | 'rules-demo' | 'capability-preview';

export interface AppRoute {
  name: RouteName;
  /** Canonical in-app path (without the leading '#'). */
  path: string;
  runId: string | null;
  /** Only set for /playground?conversation=<id>. */
  conversationId: string | null;
  /** Optional prefill for /playground?prompt=<text>. */
  prompt: string | null;
}

function fallback(): AppRoute {
  return { name: 'playground', path: '/playground', runId: null, conversationId: null, prompt: null };
}

function parseLocation(): AppRoute {
  const raw = window.location.hash.replace(/^#/, '') || '/playground';
  const [rawPath, rawQuery = ''] = raw.split('?');
  const pathPart = rawPath || '/playground';
  const query = new URLSearchParams(rawQuery);

  if (pathPart === '/playground' || pathPart === '/' || pathPart === '') {
    return {
      name: 'playground',
      path: '/playground',
      runId: null,
      conversationId: query.get('conversation'),
      prompt: query.get('prompt'),
    };
  }
  if (pathPart === '/interaction/sessions') {
    return { name: 'run-explorer', path: '/interaction/sessions', runId: null, conversationId: null, prompt: null };
  }
  const detail = pathPart.match(/^\/interaction\/sessions\/([^/]+)$/);
  if (detail) {
    const runId = decodeURIComponent(detail[1]);
    return { name: 'run-detail', path: `/interaction/sessions/${runId}`, runId, conversationId: null, prompt: null };
  }
  if (pathPart === '/tools') {
    return { name: 'tools', path: '/tools', runId: null, conversationId: null, prompt: null };
  }
  if (pathPart === '/knowledge') {
    return { name: 'knowledge', path: '/knowledge', runId: null, conversationId: null, prompt: null };
  }
  if (pathPart === '/runtime') {
    return { name: 'runtime', path: '/runtime', runId: null, conversationId: null, prompt: null };
  }
  if (pathPart === '/rules-demo') {
    return { name: 'rules-demo', path: '/rules-demo', runId: null, conversationId: null, prompt: null };
  }
  if (pathPart === '/capability-preview') {
    return { name: 'capability-preview', path: '/capability-preview', runId: null, conversationId: null, prompt: null };
  }
  // Legacy Prompt Studio route now points at the real runtime information page.
  if (pathPart === '/system/prompt-map') {
    return { name: 'runtime', path: '/runtime', runId: null, conversationId: null, prompt: null };
  }
  return fallback();
}

const current = ref<AppRoute>(parseLocation());

/** Re-read the hash into the reactive route (idempotent). */
export function syncRoute(): void {
  current.value = parseLocation();
}

let initialized = false;

/** Start listening to hash changes. Safe to call more than once. */
export function initRouter(): void {
  if (initialized) return;
  initialized = true;
  window.addEventListener('hashchange', syncRoute);
  if (!window.location.hash || window.location.hash === '#' || window.location.hash === '#/') {
    window.location.hash = '#/playground';
  }
  syncRoute();
}

/** Navigate to an in-app path such as "/playground" or "/interaction/sessions/run-demo-failed". */
export function navigate(path: string): void {
  const target = `#${path}`;
  if (window.location.hash !== target) window.location.hash = target;
  syncRoute();
}

export function useRoute() {
  return readonly(current);
}

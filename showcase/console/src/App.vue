<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import NavIcon from './components/NavIcon.vue';
import PlaygroundPage from './pages/PlaygroundPage.vue';
import RunExplorerPage from './pages/RunExplorerPage.vue';
import ToolsPage from './pages/ToolsPage.vue';
import KnowledgePage from './pages/KnowledgePage.vue';
import RuntimePage from './pages/RuntimePage.vue';
import RulesDemoPage from './pages/RulesDemoPage.vue';
import CapabilityPreviewPage from './pages/CapabilityPreviewPage.vue';
import { initRouter, useRoute } from './router';
import type { RouteName } from './router';
import { consoleMode, initConsole, runtimeInfo } from './stores/consoleStore';

interface NavItem {
  label: string;
  path: string;
  icon: string;
  match: RouteName[];
}

const NAV: NavItem[] = [
  { label: 'Playground', path: '/playground', icon: 'agency', match: ['playground'] },
  { label: 'Runs', path: '/interaction/sessions', icon: 'interaction', match: ['run-explorer', 'run-detail'] },
  { label: 'Tools', path: '/tools', icon: 'workbench.modules', match: ['tools'] },
  { label: 'Knowledge', path: '/knowledge', icon: 'cognition', match: ['knowledge'] },
  { label: 'Runtime', path: '/runtime', icon: 'workbench.runtime', match: ['runtime'] },
  { label: '规则示例', path: '/rules-demo', icon: 'workbench.engineering', match: ['rules-demo'] },
  { label: '能力预览 · 未发行', path: '/capability-preview', icon: 'workbench.architecture', match: ['capability-preview'] },
];

const route = useRoute();
const activeNav = computed(() => NAV.find((item) => item.match.includes(route.value.name)));
const theme = ref<'light' | 'dark'>('light');

const isLocalRuntime = computed(() => consoleMode.value === 'local-runtime');
const isDemoMode = computed(() => consoleMode.value === 'demo');

function applyTheme(next: 'light' | 'dark'): void {
  theme.value = next;
  document.documentElement.dataset.theme = next;
}

function persistTheme(next: 'light' | 'dark'): void {
  try {
    localStorage.setItem('am-console-theme', next);
  } catch {
    /* 隐私模式 / 存储禁用：仅本页生效 */
  }
}

function toggleTheme(): void {
  const next = theme.value === 'light' ? 'dark' : 'light';
  applyTheme(next);
  persistTheme(next);
}

/** Skip link: move focus to <main> without changing the hash route. */
function focusMain(event: Event): void {
  event.preventDefault();
  const main = document.getElementById('main');
  if (!main) return;
  main.focus();
  main.scrollIntoView?.({ block: 'start' });
}

onMounted(async () => {
  initRouter();
  let initialTheme: 'light' | 'dark' = 'light';
  try {
    initialTheme = localStorage.getItem('am-console-theme') === 'dark' ? 'dark' : 'light';
  } catch {
    initialTheme = 'light';
  }
  applyTheme(initialTheme);
  await initConsole();
});

/** Reset #main only when the page or the actual run detail changes.
 *  Query-only playground updates (conversation switch, prompt prefill) and
 *  in-page polling keep their scroll position and focus. */
const routeScrollKey = computed(() => {
  const current = route.value;
  if (current.name === 'run-detail' || current.name === 'run-explorer') {
    return `${current.name}:${current.runId ?? ''}`;
  }
  return current.name;
});

watch(
  routeScrollKey,
  async () => {
    await nextTick();
    const main = document.getElementById('main');
    if (!main) return;
    main.scrollTop = 0;
    main.scrollLeft = 0;
  },
  { flush: 'post' },
);
</script>

<template>
  <div class="am-app" :data-console-mode="consoleMode">
    <a class="am-skip" href="#main" @click="focusMain">跳到主要内容</a>

    <header class="am-console-topbar">
      <a class="am-console-brand" href="#/playground" aria-label="Amadeus Runtime Agent Hub Web Console">
        <span class="am-brand-mark" aria-hidden="true">A</span>
        <span class="am-console-brand-text">
          Amadeus Runtime
          <small>Agent Hub · Web Console</small>
        </span>
      </a>
      <div class="am-top-status" aria-label="控制台运行模式" aria-live="polite">
        <span v-if="consoleMode === 'loading'" class="am-chip">检测中…</span>
        <template v-else-if="isLocalRuntime">
          <span class="am-chip" data-tone="accent">Local Mock Mode · 本地执行</span>
          <span class="am-chip">Mock Model · Token 估算</span>
          <span v-if="runtimeInfo?.version" class="am-chip">Runtime v{{ runtimeInfo.version }}</span>
        </template>
        <span v-else-if="isDemoMode" class="am-chip" data-tone="warning">Demo Mode · 静态合成数据</span>
        <button
          type="button"
          class="am-theme-toggle"
          :aria-label="theme === 'light' ? '切换到深色主题' : '切换到浅色主题'"
          @click="toggleTheme"
        >
          {{ theme === 'light' ? '深色' : '浅色' }}
        </button>
      </div>
    </header>

    <div class="am-console-body">
      <nav class="am-primary" aria-label="主导航">
        <a
          v-for="item in NAV"
          :key="item.path"
          class="am-primary-link"
          :href="'#' + item.path"
          :aria-current="activeNav === item ? 'page' : undefined"
          :data-nav="item.path"
        >
          <NavIcon :name="item.icon" />
          <span class="am-primary-label">{{ item.label }}</span>
        </a>
        <p class="am-rail-note" :data-mode="consoleMode">
          <template v-if="isLocalRuntime">
            本地回环 · 共享 Agent Runtime + Local Channel
            <br />
            确定性 Mock Model · Token 本地估算 · 状态仅存内存
          </template>
          <template v-else-if="isDemoMode">
            Demo Mode · 静态合成夹具回放
            <br />
            未连接本地 Runtime · 不调用真实模型 / 外部平台
          </template>
          <template v-else>正在检测本地 Runtime…未连接或不可达时回退 Demo Mode。</template>
        </p>
      </nav>

      <main id="main" class="am-main" tabindex="-1">
        <PlaygroundPage v-if="route.name === 'playground'" />
        <RunExplorerPage
          v-else-if="route.name === 'run-explorer' || route.name === 'run-detail'"
          :run-id="route.runId"
        />
        <ToolsPage v-else-if="route.name === 'tools'" />
        <KnowledgePage v-else-if="route.name === 'knowledge'" />
        <RuntimePage v-else-if="route.name === 'runtime'" />
        <RulesDemoPage v-else-if="route.name === 'rules-demo'" />
        <CapabilityPreviewPage v-else-if="route.name === 'capability-preview'" />
      </main>
    </div>
  </div>
</template>
